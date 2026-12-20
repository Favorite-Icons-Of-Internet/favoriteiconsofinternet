import { PhotonImage, resize, SamplingFilter } from '@cf-wasm/photon';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import resvgWasm from '@resvg/resvg-wasm/index_bg.wasm';
import { ICON_BYTES, ICON_SIZE, MAX_ICON_DIMENSION } from './constants';
import { imageSize } from './imagesize';

export interface Thumbnail {
  /** ICON_SIZE × ICON_SIZE straight-alpha RGBA. */
  rgba: Uint8Array;
  /** Sort key: 0–359 for colourful icons (hue), 400–500 for greys (dark to light). */
  hue: number;
  /** Perceptual signature, for recognising the same icon in a slightly different file. */
  fingerprint: string;
}

let resvgReady: Promise<void> | undefined;

function looksLikeSvg(bytes: Uint8Array): boolean {
  const head = new TextDecoder().decode(bytes.subarray(0, 2048)).trimStart();
  return head.startsWith('<') && /<svg[\s>]/i.test(head);
}

async function renderSvg(
  bytes: Uint8Array,
): Promise<{ rgba: Uint8Array; width: number; height: number }> {
  resvgReady ??= initWasm(resvgWasm);
  await resvgReady;
  const svg = new Resvg(bytes, { font: { loadSystemFonts: false } });
  const wide = svg.width >= svg.height;
  svg.free();
  const sized = new Resvg(bytes, {
    fitTo: { mode: wide ? 'width' : 'height', value: ICON_SIZE },
    font: { loadSystemFonts: false },
  });
  const image = sized.render();
  const rgba = new Uint8Array(image.pixels); // premultiplied alpha
  const { width, height } = image;
  image.free();
  sized.free();
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3];
    if (a > 0 && a < 255) {
      rgba[i] = Math.min(255, Math.round((rgba[i] * 255) / a));
      rgba[i + 1] = Math.min(255, Math.round((rgba[i + 1] * 255) / a));
      rgba[i + 2] = Math.min(255, Math.round((rgba[i + 2] * 255) / a));
    }
  }
  return { rgba, width, height };
}

function decodeRaster(bytes: Uint8Array): { rgba: Uint8Array; width: number; height: number } {
  // Refuse a huge image by the size its header declares, before decoding: decoding is
  // what uses the memory, and one such icon would take the whole Worker down.
  const declared = imageSize(bytes);
  if (declared && (declared.width > MAX_ICON_DIMENSION || declared.height > MAX_ICON_DIMENSION))
    throw new Error('too large');
  // Handles PNG, JPEG, GIF, WebP, BMP and ICO (largest entry).
  const image = PhotonImage.new_from_byteslice(bytes);
  try {
    const width = image.get_width();
    const height = image.get_height();
    if (width > MAX_ICON_DIMENSION || height > MAX_ICON_DIMENSION) throw new Error('too large');
    return { rgba: image.get_raw_pixels(), width, height };
  } finally {
    image.free();
  }
}

/** Scales to fit ICON_SIZE and centres on a transparent square. */
function fit(rgba: Uint8Array, width: number, height: number): Uint8Array {
  if (width === ICON_SIZE && height === ICON_SIZE) return rgba;
  const scale = ICON_SIZE / Math.max(width, height);
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  let pixels = rgba;
  if (w !== width || h !== height) {
    const source = new PhotonImage(rgba, width, height);
    // Small pixel-art icons stay crisp when enlarged; large ones are smoothed down.
    const scaled = resize(
      source,
      w,
      h,
      scale > 1 ? SamplingFilter.Nearest : SamplingFilter.Lanczos3,
    );
    pixels = scaled.get_raw_pixels();
    source.free();
    scaled.free();
  }
  if (w === ICON_SIZE && h === ICON_SIZE) return pixels;
  const out = new Uint8Array(ICON_BYTES);
  const left = (ICON_SIZE - w) >> 1;
  const top = (ICON_SIZE - h) >> 1;
  for (let y = 0; y < h; y++) {
    out.set(pixels.subarray(y * w * 4, (y + 1) * w * 4), ((top + y) * ICON_SIZE + left) * 4);
  }
  return out;
}

/** Hue of the alpha-weighted average colour, or a grey key when there is little colour. */
export function hueKey(rgba: Uint8Array): number {
  let r = 0;
  let g = 0;
  let b = 0;
  let weight = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3];
    r += rgba[i] * a;
    g += rgba[i + 1] * a;
    b += rgba[i + 2] * a;
    weight += a;
  }
  if (weight === 0) return -1;
  r /= weight * 255;
  g /= weight * 255;
  b /= weight * 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  const delta = max - min;
  const saturation = delta === 0 ? 0 : delta / (1 - Math.abs(2 * lightness - 1));
  if (saturation < 0.15) return 400 + Math.round(lightness * 100);
  let hue: number;
  if (max === r) hue = ((g - b) / delta) % 6;
  else if (max === g) hue = (b - r) / delta + 2;
  else hue = (r - g) / delta + 4;
  return (Math.round(hue * 60) + 360) % 360;
}

const CELLS = 8;
const CELL_PIXELS = ICON_SIZE / CELLS;

/**
 * A 35-byte perceptual signature as hex: the icon's brightness on an 8×8 grid (over mid
 * grey, so transparency counts) followed by its average colour. Two encodings of the same
 * artwork give nearly the same signature even when their bytes and pixels differ.
 */
export function fingerprint(rgba: Uint8Array): string {
  const out = new Uint8Array(CELLS * CELLS + 3);
  let r = 0;
  let g = 0;
  let b = 0;
  for (let cy = 0; cy < CELLS; cy++) {
    for (let cx = 0; cx < CELLS; cx++) {
      let luma = 0;
      for (let y = 0; y < CELL_PIXELS; y++) {
        for (let x = 0; x < CELL_PIXELS; x++) {
          const i = ((cy * CELL_PIXELS + y) * ICON_SIZE + cx * CELL_PIXELS + x) * 4;
          const a = rgba[i + 3] / 255;
          const pr = rgba[i] * a + 128 * (1 - a);
          const pg = rgba[i + 1] * a + 128 * (1 - a);
          const pb = rgba[i + 2] * a + 128 * (1 - a);
          luma += 0.299 * pr + 0.587 * pg + 0.114 * pb;
          r += pr;
          g += pg;
          b += pb;
        }
      }
      out[cy * CELLS + cx] = Math.round(luma / (CELL_PIXELS * CELL_PIXELS));
    }
  }
  const pixels = ICON_SIZE * ICON_SIZE;
  out[CELLS * CELLS] = Math.round(r / pixels);
  out[CELLS * CELLS + 1] = Math.round(g / pixels);
  out[CELLS * CELLS + 2] = Math.round(b / pixels);
  return Array.from(out, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** True when two fingerprints describe what a person would call the same icon. */
export function similar(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length !== b.length || a.length !== (CELLS * CELLS + 3) * 2) return false;
  const byte = (text: string, index: number) => parseInt(text.slice(index * 2, index * 2 + 2), 16);
  let difference = 0;
  let worst = 0;
  for (let i = 0; i < CELLS * CELLS; i++) {
    const d = Math.abs(byte(a, i) - byte(b, i));
    difference += d;
    if (d > worst) worst = d;
  }
  // Brightness within ~3% on average and no cell far off; average colour within ~8%.
  if (difference / (CELLS * CELLS) > 8 || worst > 48) return false;
  for (let i = CELLS * CELLS; i < CELLS * CELLS + 3; i++) {
    if (Math.abs(byte(a, i) - byte(b, i)) > 20) return false;
  }
  return true;
}

/** Decodes any favicon format and normalises it. Throws a short message on failure. */
export async function toThumbnail(bytes: Uint8Array): Promise<Thumbnail> {
  let decoded: { rgba: Uint8Array; width: number; height: number };
  try {
    decoded = looksLikeSvg(bytes) ? await renderSvg(bytes) : decodeRaster(bytes);
  } catch (error) {
    if (error instanceof Error && error.message === 'too large') throw new Error('image too large');
    throw new Error('not a decodable image');
  }
  if (!decoded.width || !decoded.height) throw new Error('not a decodable image');
  const rgba = fit(decoded.rgba, decoded.width, decoded.height);
  const hue = hueKey(rgba);
  if (hue === -1) throw new Error('blank image');
  return { rgba, hue, fingerprint: fingerprint(rgba) };
}
