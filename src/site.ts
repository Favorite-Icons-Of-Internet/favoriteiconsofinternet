import {
  BORDER_SIZE,
  EAGER_TILES,
  GRID_SIZE,
  HIGH_PRIORITY_TILES,
  ICON_SIZE,
  SSR_TILES,
  TILE_SIZE,
} from './constants';
import { domainOf } from './crux';
import { spiral, spiralRadius } from './spiral';
import { iconPng } from './tiles';
import type { Env, MapInfo, RunInfo, Snapshot, TileRef } from './types';

/**
 * Where the new map lives while the original static page (public/index.html and its
 * tile_*.avif files) still serves "/". To switch over, delete those files and set this
 * to "/": the Worker already answers both paths.
 */
const MAP_PATH = '/new';

const HTML = { 'content-type': 'text/html; charset=utf-8' };
/** Pages change once a month; a short edge cache keeps almost all traffic off the Durable Object. */
const PAGE_CACHE = 'public, max-age=60, s-maxage=300';

function esc(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const number = (value: number) => value.toLocaleString('en-US');
const date = (seconds: number | null) =>
  seconds ? new Date(seconds * 1000).toISOString().slice(0, 10) : '—';

function tileUrl(env: Env, sig: string, extension: 'avif' | 'json'): string {
  return `${env.TILE_BASE_URL.replace(/\/$/, '')}/tiles/${sig}.${extension}`;
}

function layout(env: Env, title: string, head: string, body: string): string {
  const host = env.SITE_HOSTNAME;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="A map of the favorite icons of the most visited sites on the internet.">
<meta property="og:title" content="Favorite Icons of Internet">
<meta property="og:url" content="https://${esc(host)}${MAP_PATH}">
<meta property="og:description" content="Favorite icons map of internet">
<meta property="og:type" content="website">
<meta property="og:image" content="https://${esc(host)}/og_image.jpg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="color-scheme" content="light dark">
<link rel="icon" href="/favicon.ico">
<link rel="stylesheet" href="/site.css">
${head}
</head>
<body>
${body}
</body>
</html>`;
}

function tileImg(env: Env, tile: TileRef, radius: number): string {
  const [x, y] = spiral(tile.idx);
  const attributes = [
    `src="${esc(tileUrl(env, tile.sig, 'avif'))}"`,
    `data-tile="${esc(tile.sig)}"`,
    `width="${TILE_SIZE}" height="${TILE_SIZE}"`,
    `style="grid-area:${y + radius + 1}/${x + radius + 1}"`,
    `alt="${tile.n} site icons, tile ${tile.idx + 1}"`,
  ];
  if (tile.idx >= EAGER_TILES) attributes.push('loading="lazy"');
  if (tile.idx < HIGH_PRIORITY_TILES) attributes.push('fetchpriority="high"');
  return `<img ${attributes.join(' ')}>`;
}

function mapPage(env: Env, map: MapInfo): string {
  if (map.tiles.length === 0) {
    return layout(
      env,
      'Favorite Icons of Internet',
      '',
      `<main class="page"><h1>Favorite Icons of Internet</h1>
<p>The first crawl has not been published yet. <a href="/stats">Follow its progress</a>.</p></main>`,
    );
  }
  const radius = spiralRadius(map.tiles.length);
  const side = radius * 2 + 1;
  const images = map.tiles
    .slice(0, SSR_TILES)
    .map((tile) => tileImg(env, tile, radius))
    .join('\n');
  // The map is larger than the screen and grows outward from its centre, so start there.
  // Inline and before first paint: no flash of the top-left corner.
  const centre = `<script>scrollTo((document.documentElement.scrollWidth-innerWidth)/2,(document.documentElement.scrollHeight-innerHeight)/2)</script>`;
  const body = `<h1 class="visually-hidden">Favorite Icons of Internet</h1>
<site-search hidden>
<form role="search">
<label class="visually-hidden" for="site-search-input">Find a site on the map</label>
<input id="site-search-input" type="search" name="q" list="site-search-options" placeholder="Find a site…"
  autocomplete="off" autocapitalize="none" spellcheck="false" enterkeyhint="search">
<datalist id="site-search-options"></datalist>
<output class="visually-hidden" aria-live="polite"></output>
</form>
</site-search>
<icon-map grid="${GRID_SIZE}" icon="${ICON_SIZE}" border="${BORDER_SIZE}" tiles="${map.tiles.length}"
  ${map.tiles.length > SSR_TILES ? 'manifest="/map.json"' : ''} tile-base="${esc(env.TILE_BASE_URL.replace(/\/$/, ''))}/tiles/"
  style="--side:${side};--tile:${TILE_SIZE}px">
${images}
</icon-map>
${centre}
<a class="about" href="/stats">${number(map.icons)} icons · crawled ${date(map.finished_at)}</a>`;
  return layout(
    env,
    'Favorite Icons of Internet',
    '<base target="_blank">\n<script type="module" src="/icon-map.js"></script>',
    body,
  );
}

function runSummary(run: RunInfo | null): string {
  if (!run) return '<p>No crawl has been started yet.</p>';
  const field = (name: keyof RunInfo, label: string) =>
    `<div class="card"><h3>${label}</h3><span class="value" data-field="${name}">${esc(
      typeof run[name] === 'number' ? number(run[name] as number) : (run[name] ?? '—'),
    )}</span></div>`;
  return `<div class="cards">
${field('state', 'State')}${field('limit', 'Sites requested')}${field('processed', 'Sites crawled')}
${field('updated', 'New or changed icons')}${field('unchanged', 'Unchanged')}${field('failed', 'Failed')}
${field('skipped', 'Skipped')}${field('tiles_ready', 'Tiles rendered')}
</div>
<p><progress data-field="progress" max="${run.total ?? run.limit}" value="${run.processed}"></progress></p>
<p class="note" data-field="note">${esc(run.note ?? '')}</p>`;
}

function table(caption: string, rows: [string, number][]): string {
  if (rows.length === 0) return '';
  return `<table><caption>${esc(caption)}</caption><tbody>
${rows.map(([key, count]) => `<tr><th scope="row">${esc(key)}</th><td>${number(count)}</td></tr>`).join('\n')}
</tbody></table>`;
}

function statsPage(env: Env, snapshot: Snapshot): string {
  const published = snapshot.published;
  const stats = published?.stats;
  const publishedHtml =
    published && stats
      ? `<div class="cards">
<div class="card"><h3>Published</h3><span class="value">${date(published.finished_at)}</span></div>
<div class="card"><h3>Sites crawled</h3><span class="value">${number(published.processed)}</span></div>
<div class="card"><h3>Icons on the map</h3><span class="value">${number(stats.icons)}</span></div>
<div class="card"><h3>Distinct icons</h3><span class="value">${number(stats.unique_icons)}</span></div>
</div>
<div class="tables">
${table('Result', Object.entries(stats.by_status))}
${table('HTTP status', Object.entries(stats.by_http_status))}
${table(
  'Most common failures',
  stats.top_errors.map(({ error, count }): [string, number] => [error, count]),
)}
</div>`
      : '<p>Nothing has been published yet.</p>';
  const body = `<main class="page">
<h1>Crawl statistics</h1>
<p><a href="${MAP_PATH}">Back to the map</a></p>
<h2>Latest run</h2>
<crawl-progress>${runSummary(snapshot.run)}</crawl-progress>
<h2>Published map</h2>
${publishedHtml}
</main>`;
  return layout(
    env,
    'Crawl statistics · Favorite Icons of Internet',
    '<script type="module" src="/crawl-progress.js"></script>',
    body,
  );
}

async function serveObject(env: Env, key: string): Promise<Response> {
  const object = await env.BUCKET.get(key);
  if (!object) return new Response('Not found', { status: 404 });
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  return new Response(object.body, { headers });
}

/**
 * Serves a GET from the edge cache when possible. Tiles are immutable, pages short-lived.
 * `cacheUrl` is the canonical URL to cache under, so stray query strings cannot bypass it.
 */
async function cached(
  cacheUrl: string,
  ctx: ExecutionContext,
  produce: () => Promise<Response>,
): Promise<Response> {
  const cache = caches.default;
  const key = new Request(cacheUrl, { method: 'GET' });
  const hit = await cache.match(key);
  if (hit) return hit;
  const response = await produce();
  if (response.ok) ctx.waitUntil(cache.put(key, response.clone()));
  return response;
}

async function authorised(request: Request, env: Env): Promise<boolean> {
  if (!env.ADMIN_TOKEN) return false;
  const encoder = new TextEncoder();
  const [given, wanted] = await Promise.all(
    [request.headers.get('authorization') ?? '', `Bearer ${env.ADMIN_TOKEN}`].map((text) =>
      crypto.subtle.digest('SHA-256', encoder.encode(text)),
    ),
  );
  return crypto.subtle.timingSafeEqual(given, wanted);
}

export async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const here = url.origin + url.pathname;
  const catalog = env.CATALOG.getByName('catalog');

  if (url.pathname === '/admin/run' && request.method === 'POST') {
    if (!(await authorised(request, env))) return new Response('Forbidden', { status: 403 });
    const limit = Number(url.searchParams.get('limit') ?? env.CRAWL_LIMIT);
    if (!Number.isInteger(limit) || limit < 1) return new Response('Bad limit', { status: 400 });
    return Response.json(await catalog.startRun(limit, url.searchParams.has('force')));
  }
  if (url.pathname === '/ws') return catalog.fetch(request);
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405 });
  }

  switch (url.pathname) {
    case '/':
    case '/new':
      return cached(here, ctx, async () => {
        const map = await catalog.getMap();
        const headers = new Headers({ ...HTML, 'cache-control': PAGE_CACHE });
        for (const tile of map.tiles.slice(0, HIGH_PRIORITY_TILES)) {
          headers.append(
            'link',
            `<${tileUrl(env, tile.sig, 'avif')}>; rel=preload; as=image; fetchpriority=high`,
          );
        }
        return new Response(mapPage(env, map), { headers });
      });
    case '/map.json':
      return cached(here, ctx, async () => {
        const map = await catalog.getMap();
        return Response.json(
          { run: map.run, icons: map.icons, tiles: map.tiles.map((tile) => tile.sig) },
          { headers: { 'cache-control': PAGE_CACHE } },
        );
      });
    case '/stats':
      return new Response(statsPage(env, await catalog.snapshot()), {
        headers: { ...HTML, 'cache-control': 'public, max-age=30' },
      });
    case '/api/status':
      return Response.json(await catalog.snapshot(), {
        headers: { 'cache-control': 'public, max-age=30' },
      });
    case '/og_image.jpg':
      return cached(here, ctx, () => serveObject(env, 'og/image.jpg'));
  }
  if (url.pathname === '/api/search') {
    const query = (url.searchParams.get('q') ?? '').trim().toLowerCase().slice(0, 100);
    if (!query) return Response.json([]);
    return cached(`${here}?q=${encodeURIComponent(query)}`, ctx, async () =>
      Response.json(await catalog.search(query), { headers: { 'cache-control': PAGE_CACHE } }),
    );
  }
  if (url.pathname === '/api/site') {
    // Title, preview image URL and icon history for one site; fetched when its popover opens.
    const host = url.searchParams.get('host') ?? '';
    const domain = domainOf(host.includes('://') ? host : `https://${host}`);
    if (!domain) return new Response('Bad host', { status: 400 });
    return cached(`${here}?host=${encodeURIComponent(domain)}`, ctx, async () =>
      Response.json(await catalog.getSite(domain), {
        headers: { 'cache-control': 'public, max-age=3600' },
      }),
    );
  }
  const icon = /^\/icons\/([0-9a-f]{32})\.png$/.exec(url.pathname);
  if (icon) {
    return cached(here, ctx, async () => {
      const png = await iconPng(env, icon[1]);
      if (!png) return new Response('Not found', { status: 404 });
      return new Response(png, {
        headers: {
          'content-type': 'image/png',
          'cache-control': 'public, max-age=31536000, immutable',
        },
      });
    });
  }
  if (/^\/tiles\/[0-9a-f]{16}\.(avif|json)$/.test(url.pathname)) {
    return cached(here, ctx, () => serveObject(env, url.pathname.slice(1)));
  }
  return new Response('Not found', { status: 404 });
}
