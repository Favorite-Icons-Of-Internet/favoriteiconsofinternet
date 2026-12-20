import { PhotonImage } from '@cf-wasm/photon';
import avifWasm from '@jsquash/avif/codec/enc/avif_enc.wasm';
import encodeAvif, { init as initAvif } from '@jsquash/avif/encode.js';
import {
  BORDER_SIZE,
  CELL_SIZE,
  FETCH_CONCURRENCY,
  GRID_SIZE,
  ICON_BYTES,
  ICON_SIZE,
  OG_HEIGHT,
  OG_WIDTH,
  TILE_SIZE,
} from './constants';
import { mapConcurrent } from './concurrent';
import type { Timing } from './timing';
import type { Env, TileEntry } from './types';

let avifReady: Promise<unknown> | undefined;

const IMMUTABLE = 'public, max-age=31536000, immutable';

/** One icon's pixels from R2, where a copy of each is kept for serving. */
async function storedIcon(env: Env, key: string): Promise<Uint8Array | null> {
  const object = await env.BUCKET.get(`icons/${key}`);
  if (!object) return null;
  const bytes = new Uint8Array(await object.arrayBuffer());
  return bytes.byteLength === ICON_BYTES ? bytes : null;
}

/**
 * The pixels of many icons, in one call to the catalog. An icon from before the catalog
 * kept pixels is read from R2 instead, and handed to the catalog for next time.
 */
async function loadIcons(
  env: Env,
  keys: (string | null)[],
  timing?: Timing,
): Promise<(Uint8Array | null)[]> {
  const time = <T>(name: string, work: () => Promise<T>) =>
    timing ? timing.step(name, work) : work();
  const catalog = env.CATALOG.getByName('catalog');
  const icons = await time('icon_batch', () => catalog.getIcons(keys));
  const missing = keys.flatMap((key, index) => (key && !icons[index] ? [{ key, index }] : []));
  if (missing.length === 0) return icons;
  const found: [string, Uint8Array][] = [];
  await mapConcurrent(missing, FETCH_CONCURRENCY, async ({ key, index }) => {
    const bytes = await time('icon_read', () => storedIcon(env, key));
    if (!bytes) return;
    icons[index] = bytes;
    found.push([key, bytes]);
  });
  if (found.length > 0) await time('icon_keep', () => catalog.putIcons(found));
  return icons;
}

/** Copies one normalised icon into a larger RGBA canvas. */
function blit(
  canvas: Uint8Array | Uint8ClampedArray,
  canvasWidth: number,
  icon: Uint8Array,
  left: number,
  top: number,
) {
  const row = ICON_SIZE * 4;
  for (let y = 0; y < ICON_SIZE; y++) {
    canvas.set(icon.subarray(y * row, (y + 1) * row), ((top + y) * canvasWidth + left) * 4);
  }
}

/**
 * Renders one map tile: a GRID_SIZE × GRID_SIZE sheet of icons on a transparent background,
 * stored as AVIF beside a JSON list of the hosts in it (null for an empty cell). Both are named after the tile's
 * signature, so they can be cached forever and reused by later runs.
 */
export async function renderTile(
  env: Env,
  sig: string,
  entries: (TileEntry | null)[],
  timing?: Timing,
): Promise<void> {
  const time = <T>(name: string, work: () => Promise<T>) =>
    timing ? timing.step(name, work) : work();
  const icons = await time('icons', () =>
    loadIcons(
      env,
      entries.map((entry) => entry?.[1] ?? null),
      timing,
    ),
  );
  const canvas = new Uint8ClampedArray(TILE_SIZE * TILE_SIZE * 4);
  icons.forEach((icon, index) => {
    if (!icon) return;
    const left = (index % GRID_SIZE) * CELL_SIZE + BORDER_SIZE;
    const top = Math.floor(index / GRID_SIZE) * CELL_SIZE + BORDER_SIZE;
    blit(canvas, TILE_SIZE, icon, left, top);
  });
  avifReady ??= initAvif(avifWasm);
  const avif = await time('encode', async () => {
    await avifReady;
    return encodeAvif({ data: canvas, width: TILE_SIZE, height: TILE_SIZE } as any, {
      quality: 60,
      qualityAlpha: 70,
      speed: 8,
    });
  });
  await time('write', () =>
    Promise.all([
      env.BUCKET.put(`tiles/${sig}.avif`, avif, {
        httpMetadata: { contentType: 'image/avif', cacheControl: IMMUTABLE },
      }),
      env.BUCKET.put(
        `tiles/${sig}.json`,
        JSON.stringify(entries.map((entry) => entry?.[0] ?? null)),
        {
          httpMetadata: { contentType: 'application/json', cacheControl: IMMUTABLE },
        },
      ),
    ]),
  );
}

/** A stored icon as a PNG, for showing a site's past icons individually. */
export async function iconPng(env: Env, key: string): Promise<Uint8Array | null> {
  let icon = await storedIcon(env, key);
  if (!icon) {
    // The copy for serving is written after the catalog's; if that write was lost, make it now.
    [icon] = await env.CATALOG.getByName('catalog').getIcons([key]);
    if (!icon) return null;
    await env.BUCKET.put(`icons/${key}`, icon);
  }
  const image = new PhotonImage(icon, ICON_SIZE, ICON_SIZE);
  const png = image.get_bytes();
  image.free();
  return png;
}

/** Renders the social preview image from the top-ranked icons. */
export async function renderOgImage(env: Env, iconKeys: string[]): Promise<void> {
  const columns = Math.floor(OG_WIDTH / CELL_SIZE);
  const rows = Math.floor(OG_HEIGHT / CELL_SIZE);
  const offsetX = (OG_WIDTH - columns * CELL_SIZE) >> 1;
  const offsetY = (OG_HEIGHT - rows * CELL_SIZE) >> 1;
  const icons = await loadIcons(env, iconKeys.slice(0, columns * rows));
  const canvas = new Uint8Array(OG_WIDTH * OG_HEIGHT * 4).fill(255);
  icons.forEach((icon, index) => {
    if (!icon) return;
    // JPEG has no transparency: flatten the icon onto white first.
    const flat = new Uint8Array(ICON_BYTES);
    for (let i = 0; i < ICON_BYTES; i += 4) {
      const a = icon[i + 3] / 255;
      flat[i] = Math.round(icon[i] * a + 255 * (1 - a));
      flat[i + 1] = Math.round(icon[i + 1] * a + 255 * (1 - a));
      flat[i + 2] = Math.round(icon[i + 2] * a + 255 * (1 - a));
      flat[i + 3] = 255;
    }
    const left = offsetX + (index % columns) * CELL_SIZE + BORDER_SIZE;
    const top = offsetY + Math.floor(index / columns) * CELL_SIZE + BORDER_SIZE;
    blit(canvas, OG_WIDTH, flat, left, top);
  });
  const image = new PhotonImage(canvas, OG_WIDTH, OG_HEIGHT);
  const jpeg = image.get_bytes_jpeg(82);
  image.free();
  await env.BUCKET.put('og/image.jpg', jpeg, {
    httpMetadata: {
      contentType: 'image/jpeg',
      cacheControl: 'public, max-age=86400, stale-while-revalidate=604800',
    },
  });
}
