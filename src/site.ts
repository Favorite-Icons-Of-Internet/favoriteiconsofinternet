import {
  BORDER_SIZE,
  EAGER_TILES,
  GRID_SIZE,
  HIGH_PRIORITY_TILES,
  ICON_SIZE,
  SSR_TILES,
  TILE_SIZE,
} from './constants';
import { PHASES, runPhases, span, type Phase } from './phases';
import { iconPng } from './tiles';
import type { Env, LostSites, MapInfo, RunInfo, RunRecord, Snapshot, TileRef } from './types';

/** Where the map lives. */
const MAP_PATH = '/';
/**
 * Part of the script and stylesheet addresses. Raise it when a page's HTML only works
 * with the new script or styles, so a browser never pairs it with older copies it holds.
 */
const ASSETS_VERSION = 8;

const HTML = { 'content-type': 'text/html; charset=utf-8' };
/**
 * Pages change once a month; a short edge cache keeps almost all traffic off the Durable
 * Object. A browser may show its copy for a day past the first minute while it fetches a
 * new one in the background, so a repeat visit never waits on the network.
 */
const PAGE_CACHE = 'public, max-age=60, s-maxage=300, stale-while-revalidate=86400';
/** Crawl figures move while a crawl runs, so a browser may reuse an old copy only briefly. */
const STATUS_CACHE = 'public, max-age=30, stale-while-revalidate=600';
const IMAGE_CACHE = 'public, max-age=86400, stale-while-revalidate=604800';
/** Carries a response's own cache-control through the edge cache; see cached(). */
const OWN_CACHE_CONTROL = 'x-own-cache-control';

function esc(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const number = (value: number) => value.toLocaleString('en-US');
const date = (seconds: number | null) =>
  seconds ? new Date(seconds * 1000).toISOString().slice(0, 10) : '—';
const dateTime = (seconds: number | null) =>
  seconds ? new Date(seconds * 1000).toISOString().slice(0, 19).replace('T', ' ') : '—';
const took = (seconds: number | null) => (seconds == null ? '—' : span(seconds));

/**
 * A crawl's phases as one thin bar, each part as wide as the phase was long. `share` is
 * the bar's own width as a percentage, for comparing crawls of different lengths.
 */
function phaseBar(phases: Phase[], share = 100): string {
  const timed = phases.filter((phase) => phase.seconds); // a phase of no length draws nothing
  if (timed.length === 0) return '';
  const parts = timed
    .map(
      (phase) =>
        `<span data-phase="${phase.key}" style="flex-grow:${phase.seconds}" title="${esc(phase.label)}: ${took(phase.seconds)}"></span>`,
    )
    .join('');
  const name = timed.map((phase) => `${phase.label} ${took(phase.seconds)}`).join(', ');
  return `<span class="phase-bar" role="img" aria-label="${esc(name)}" style="width:${share.toFixed(1)}%">${parts}</span>`;
}

/** The live display: one progress bar per phase, each with its own time. */
function stages(run: RunInfo): string {
  const items = runPhases(run, Math.floor(Date.now() / 1000))
    .map((phase) => {
      // No value: the browser shows a bar that is busy but cannot say how far along.
      const bar =
        phase.state === 'waiting'
          ? 'max="1" value="0"'
          : phase.state === 'done'
            ? 'max="1" value="1"'
            : phase.progress
              ? `max="${phase.progress.max}" value="${phase.progress.value}"`
              : phase.state === 'stopped'
                ? 'max="1" value="0"'
                : '';
      return `<li data-stage="${phase.key}" data-state="${phase.state}"><span class="name">${esc(phase.label)}</span>
<progress ${bar} aria-label="${esc(phase.label)}"></progress><span class="time">${took(phase.seconds)}</span></li>`;
    })
    .join('\n');
  return `<ol class="stages">\n${items}\n</ol>`;
}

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
<link rel="stylesheet" href="/site.css?v=${ASSETS_VERSION}">
${head}
</head>
<body>
${body}
</body>
</html>`;
}

function tileImg(env: Env, tile: TileRef): string {
  const attributes = [
    `src="${esc(tileUrl(env, tile.sig, 'avif'))}"`,
    `data-tile="${esc(tile.sig)}"`,
    `data-details="${esc(tile.dsig)}"`,
    `width="${TILE_SIZE}" height="${TILE_SIZE}"`,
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
  // Tiles are listed in rank order and flow left to right, top to bottom, as many across
  // as the window is wide; the page script adds the rest as they scroll into view.
  const images = map.tiles
    .slice(0, SSR_TILES)
    .map((tile) => tileImg(env, tile))
    .join('\n');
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
<icon-map grid="${GRID_SIZE}" icon="${ICON_SIZE}" border="${BORDER_SIZE}" tiles="${map.tiles.length}" crawl="${map.run}"
  ${map.tiles.length > SSR_TILES ? 'manifest="/map.json"' : ''} tile-base="${esc(env.TILE_BASE_URL.replace(/\/$/, ''))}/tiles/" details-base="${esc(env.TILE_BASE_URL.replace(/\/$/, ''))}/details/"
  style="--tile:${TILE_SIZE}px">
${images}
</icon-map>
<a class="about" href="/stats">${number(map.icons)} icons · crawled ${date(map.finished_at)}</a>`;
  return layout(
    env,
    'Favorite Icons of Internet',
    `<base target="_blank">\n<script type="module" src="/icon-map.js?v=${ASSETS_VERSION}"></script>`,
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
${field('state', 'State')}${field('limit', 'Sites requested')}${field('processed', 'Sites processed')}
${field('updated', 'New or changed icons')}${field('unchanged', 'Unchanged')}${field('failed', 'Failed')}
${field('skipped', 'Skipped')}${field('kept', 'Not crawled again')}${field('filtered', 'Left out by the content filter')}${field('unchecked', 'Not checked by the content filter')}${field('tiles_ready', 'Tiles rendered')}
</div>
<p>Started <time data-field="started" datetime="${new Date(run.started_at * 1000).toISOString()}">${dateTime(run.started_at)} UTC</time></p>
${stages(run)}
<p class="note" data-field="note">${esc(run.note ?? '')}</p>`;
}

function table(caption: string, rows: [string, number][]): string {
  if (rows.length === 0) return '';
  return `<table><caption>${esc(caption)}</caption><tbody>
${rows.map(([key, count]) => `<tr><th scope="row">${esc(key)}</th><td>${number(count)}</td></tr>`).join('\n')}
</tbody></table>`;
}

const LIMITS = [1000, 5000, 10000, 50000, 100000, 500000, 1000000];

const duration = (run: RunRecord) =>
  took(run.finished_at ? run.finished_at - run.started_at : null);

/** A crawl's phases for the table of all crawls: the bar, then each phase's time. */
function phasesCell(run: RunRecord, longest: number): string {
  const phases = runPhases(run, run.finished_at ?? Math.floor(Date.now() / 1000));
  if (!phases.some((phase) => phase.start != null && phase.key !== 'list')) return '<td>—</td>';
  const total = phases.reduce((sum, phase) => sum + (phase.seconds ?? 0), 0);
  const times = phases.map((phase) => took(phase.seconds)).join(' · ');
  return `<td class="phases">${phaseBar(phases, longest ? Math.max((total / longest) * 100, 4) : 100)}<span>${times}</span></td>`;
}

/** When each phase of one crawl began and how long it took. */
function timings(run: RunRecord): string {
  const phases = runPhases(run, run.finished_at ?? Math.floor(Date.now() / 1000));
  const rows = phases
    .map(
      (phase) =>
        `<tr><th scope="row"><span class="swatch" data-phase="${phase.key}"></span>${esc(phase.label)}${phase.state === 'stopped' ? ' (failed here)' : ''}</th><td>${dateTime(phase.start)}</td><td>${took(phase.seconds)}</td></tr>`,
    )
    .join('\n');
  return `<table class="timings"><caption>Timings</caption>
<thead><tr><th scope="col">Phase</th><th scope="col">Started (UTC)</th><th scope="col">Took</th></tr></thead>
<tbody>
${rows}
<tr><th scope="row">Whole crawl</th><td>${dateTime(run.started_at)}</td><td>${duration(run)}</td></tr>
</tbody></table>
${phaseBar(phases)}`;
}

function runsTable(runs: RunRecord[], selected: number | undefined): string {
  if (runs.length === 0) return '<p>No crawl has been started yet.</p>';
  const cell = (value: number | null | undefined) =>
    `<td>${value == null ? '—' : number(value)}</td>`;
  // Bars are drawn against the longest crawl listed, so their lengths compare.
  const longest = Math.max(
    ...runs.map((run) => (run.finished_at ? run.finished_at - run.started_at : 0)),
  );
  const legend = PHASES.map(
    (phase) => `<span class="swatch" data-phase="${phase.key}"></span>${phase.short.toLowerCase()}`,
  ).join(' · ');
  const rows = runs
    .map(
      (run) => `<tr${run.id === selected ? ' aria-current="true"' : ''}>
<th scope="row"><a href="/stats?run=${run.id}">#${run.id}</a></th>
<td>${date(run.started_at)}</td><td>${esc(run.state)}</td><td>${duration(run)}</td>${phasesCell(run, longest)}
${cell(run.limit)}${cell(run.processed)}${cell(run.updated)}${cell(run.unchanged)}${cell(run.failed)}${cell(run.skipped)}${cell(run.kept)}${cell(run.filtered)}${cell(run.unchecked)}
${cell(run.stats?.icons)}${cell(run.stats?.unique_icons)}${cell(run.tiles_total)}
</tr>`,
    )
    .join('\n');
  return `<div class="scroll"><table class="runs">
<thead><tr><th scope="col">Crawl</th><th scope="col">Started</th><th scope="col">State</th><th scope="col">Took</th><th scope="col">Phases <small>${legend}</small></th>
<th scope="col">Requested</th><th scope="col">Processed</th><th scope="col">New or changed</th><th scope="col">Unchanged</th>
<th scope="col">Failed</th><th scope="col">Skipped</th><th scope="col">Not crawled again</th><th scope="col">Filtered out</th><th scope="col">Filter check failed</th><th scope="col">Icons on map</th><th scope="col">Distinct icons</th>
<th scope="col">Tiles</th></tr></thead>
<tbody>
${rows}
</tbody></table></div>`;
}

function runDetails(run: RunRecord | undefined): string {
  if (!run) return '';
  const stats = run.stats;
  const heading = `<h2>Crawl #${run.id} in detail</h2>\n${timings(run)}`;
  if (!stats) {
    return `${heading}<p>${
      run.state === 'failed'
        ? `This crawl failed: ${esc(run.note ?? 'no reason recorded')}.`
        : 'This crawl has not finished yet.'
    }</p>`;
  }
  return `${heading}
${run.note ? `<p class="note">${esc(run.note)}</p>` : ''}
<div class="tables">
${table('Result', Object.entries(stats.by_status))}
${table('HTTP status', Object.entries(stats.by_http_status))}
${table(
  'Most common failures',
  stats.top_errors.map(({ error, count }): [string, number] => [error, count]),
)}
${
  stats.filtered?.length
    ? table(
        'Sites left off the map by the content filter',
        stats.filtered.map(({ reason, count }): [string, number] => [reason, count]),
      )
    : ''
}
</div>`;
}

const ADMIN_MESSAGES: Record<string, string> = {
  started: 'The crawl has started; follow it on the statistics page.',
  rebuilding: 'The map is being rebuilt without a crawl; follow it on the statistics page.',
  limit: 'Choose how many sites to crawl.',
  busy: 'A crawl is already in progress; it was left running.',
  page: 'The map page is being rewritten from the published crawl.',
  cancelled: 'The crawl was cancelled. The map is unchanged.',
  idle: 'No crawl is in progress.',
};

/** The admin page: reached only by a system admin signed in through StartupAPI. */
/** A size in bytes, in the unit that reads best. */
function size(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  return `${Math.ceil(bytes / 1e3)} kB`;
}

function adminPage(env: Env, snapshot: Snapshot, databaseBytes: number, url: URL): string {
  const preferred = Number(env.CRAWL_LIMIT);
  const message = ADMIN_MESSAGES[url.searchParams.get('done') ?? ''];
  const body = `<main class="page">
<h1>Admin</h1>
<p><a href="/stats">Crawl statistics</a> · <a href="${MAP_PATH}">The map</a> · <a href="/users/admin/">Users</a></p>
${message ? `<p class="note" role="status">${esc(message)}</p>` : ''}
<h2>Latest crawl</h2>
<crawl-progress>${runSummary(snapshot.run)}</crawl-progress>
${
  snapshot.run && snapshot.run.state !== 'published' && snapshot.run.state !== 'failed'
    ? `<form class="start" method="post" action="/admin/cancel"><button>Cancel this crawl</button></form>`
    : ''
}
<h2>Start a crawl</h2>
<p>A crawl also starts by itself on the 16th of each month.</p>
<form class="start" method="post" action="/admin/run">
<label>Sites to crawl
<select name="limit">
${LIMITS.map((limit) => `<option value="${limit}"${limit === preferred ? ' selected' : ''}>Top ${number(limit)}</option>`).join('')}
</select></label>
<label class="check"><input type="checkbox" name="force" value="1"> Abandon a crawl already in progress</label>
<label class="check"><input type="checkbox" name="relayout" value="1"> Give every site a new place on the map (all tiles are drawn again)</label>
<label class="check"><input type="checkbox" name="retry" value="1"> Try again the sites being skipped after repeated failures</label>
<label class="check"><input type="checkbox" name="new" value="1"> Crawl only sites never crawled before; the others stay as they are</label>
<label class="check"><input type="checkbox" name="rebuild" value="1"> Skip the crawl: only rebuild the map, from the icons already collected for the top sites chosen above</label>
<button>Start crawl</button>
</form>
<h2>Storage</h2>
<p>The catalog database (sites, their history and every icon) takes <strong>${size(databaseBytes)}</strong> right now.</p>
<h2>Failures</h2>
<p><a href="/admin/lost">Sites that failed in the latest crawl although they have an icon</a>, by reason.</p>
<h2>Map page</h2>
<p>The map page is a file written when a crawl is published. Rewrite it after a deploy that changes its HTML.</p>
<form class="start" method="post" action="/admin/page"><button>Rewrite the map page</button></form>
</main>`;
  return layout(
    env,
    'Admin · Favorite Icons of Internet',
    `<script type="module" src="/crawl-progress.js?v=${ASSETS_VERSION}"></script>`,
    body,
  );
}

/** Admin only: which sites failed in the newest crawl although they have an icon. */
function lostPage(env: Env, lost: LostSites, reason: string | null): string {
  const total = lost.reasons.reduce((sum, row) => sum + row.count, 0);
  const body = `<main class="page">
<h1>Sites that stopped working</h1>
<p><a href="/admin">Admin</a></p>
<p>In crawl #${lost.run}, ${number(total)} sites failed although an earlier crawl got their icon. Their icons stay on the map. Sites that never had an icon are not counted here.</p>
<table>
<thead><tr><th scope="col">Reason</th><th scope="col">Sites</th></tr></thead>
<tbody>
${lost.reasons.map((row) => `<tr><th scope="row"><a href="/admin/lost?reason=${encodeURIComponent(row.reason)}">${esc(row.reason)}</a></th><td>${number(row.count)}</td></tr>`).join('\n')}
</tbody>
</table>
${
  reason === null
    ? ''
    : `<h2>${esc(reason)}</h2>
<p>The first ${number(lost.sites.length)}, most visited first.</p>
<ol>
${lost.sites.map((site) => `<li><a href="${esc(site.origin)}" rel="noreferrer">${esc(site.domain)}</a></li>`).join('\n')}
</ol>`
}
</main>`;
  return layout(env, 'Sites that stopped working · Favorite Icons of Internet', '', body);
}

function statsPage(env: Env, snapshot: Snapshot, runs: RunRecord[], url: URL): string {
  const requested = Number(url.searchParams.get('run'));
  const selected =
    runs.find((run) => run.id === requested) ??
    runs.find((run) => run.id === snapshot.published?.id);
  const body = `<main class="page">
<h1>Crawl statistics</h1>
<p><a href="${MAP_PATH}">Back to the map</a> · <a href="/bot">About the crawler</a></p>
<h2>Latest crawl</h2>
<crawl-progress>${runSummary(snapshot.run)}</crawl-progress>
<h2>All crawls</h2>
${runsTable(runs, selected?.id)}
${runDetails(selected)}
</main>`;
  return layout(
    env,
    'Crawl statistics · Favorite Icons of Internet',
    `<script type="module" src="/crawl-progress.js?v=${ASSETS_VERSION}"></script>`,
    body,
  );
}

/**
 * Writes the map page and its tile list to R2 as finished files. Runs once per published
 * crawl (and on request from /admin), so viewing the map never touches the Durable Object.
 */
export async function publishPage(env: Env): Promise<void> {
  const map = (await env.CATALOG.getByName('catalog').getMap()) as MapInfo;
  if (map.tiles.length === 0) return;
  const preload = map.tiles
    .slice(0, HIGH_PRIORITY_TILES)
    .map((tile) => `<${tileUrl(env, tile.sig, 'avif')}>; rel=preload; as=image; fetchpriority=high`)
    .join(', ');
  await Promise.all([
    env.BUCKET.put('site/index.html', mapPage(env, map), {
      httpMetadata: { contentType: HTML['content-type'], cacheControl: PAGE_CACHE },
      customMetadata: { link: preload },
    }),
    env.BUCKET.put(
      'site/map.json',
      JSON.stringify({
        run: map.run,
        icons: map.icons,
        tiles: map.tiles.map((tile) => [tile.sig, tile.dsig]),
      }),
      { httpMetadata: { contentType: 'application/json', cacheControl: PAGE_CACHE } },
    ),
  ]);
  await purgeEdge(env, [MAP_PATH, '/map.json', '/og_image.jpg']);
}

/**
 * Removes pages from the edge cache everywhere, so a newly published map is seen at once.
 * (The Worker's own cache.delete() only reaches the data centre it runs in.) Returns
 * whether Cloudflare accepted the purge; without a token it does nothing.
 */
async function purgeEdge(env: Env, paths: string[]): Promise<boolean> {
  if (!env.CACHE_PURGE_TOKEN || !env.ZONE_ID) return false;
  const files = [...new Set(paths)].map((path) => `https://${env.SITE_HOSTNAME}${path}`);
  try {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/zones/${env.ZONE_ID}/purge_cache`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.CACHE_PURGE_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ files }),
      },
    );
    if (!response.ok) console.error('edge purge refused', response.status, await response.text());
    else console.log('edge purge accepted', files.join(' '));
    return response.ok;
  } catch (error) {
    console.error('edge purge failed', String(error));
    return false;
  }
}

async function serveObject(env: Env, key: string, cacheControl?: string): Promise<Response> {
  const object = await env.BUCKET.get(key);
  if (!object) return new Response('Not found', { status: 404 });
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  if (cacheControl) headers.set('cache-control', cacheControl);
  // A weak tag: Cloudflare drops a strong one whenever it compresses or rewrites the body.
  headers.set('etag', `W/${object.httpEtag}`);
  if (object.customMetadata?.link) headers.set('link', object.customMetadata.link);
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
  if (hit) {
    // The zone's "Browser Cache TTL" setting rewrites max-age on what the edge cache
    // returns (to 4 hours, as it stands), which left browsers showing an old map long
    // after a crawl. Send the header the page was stored with instead.
    const own = hit.headers.get(OWN_CACHE_CONTROL);
    if (!own) return hit;
    const response = new Response(hit.body, hit);
    response.headers.set('cache-control', own);
    response.headers.delete(OWN_CACHE_CONTROL);
    return response;
  }
  const response = await produce();
  if (response.ok) {
    const stored = new Response(response.clone().body, response);
    stored.headers.set(OWN_CACHE_CONTROL, response.headers.get('cache-control') ?? '');
    ctx.waitUntil(cache.put(key, stored));
  }
  return response;
}

async function sameText(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [x, y] = await Promise.all(
    [a, b].map((text) => crypto.subtle.digest('SHA-256', encoder.encode(text))),
  );
  return crypto.subtle.timingSafeEqual(x, y);
}

/**
 * Whether the request comes from a system admin. Login is StartupAPI's job (the Worker in
 * startup-api/ stands in front of this one): it removes any X-StartupAPI-* header a visitor
 * sends and sets its own, along with the shared ORIGIN_SECRET. Without that secret the
 * headers prove nothing, so nobody is an admin.
 */
async function isAdmin(request: Request, env: Env): Promise<boolean> {
  if (!env.ORIGIN_SECRET) return false;
  const secret = request.headers.get('x-startupapi-origin-secret') ?? '';
  if (!(await sameText(secret, env.ORIGIN_SECRET))) return false;
  const user = request.headers.get('x-startupapi-user-id');
  const admins = (env.ADMIN_IDS ?? '').split(',').map((id) => id.trim());
  return !!user && admins.includes(user);
}

/** /admin and everything under it. */
async function handleAdmin(request: Request, env: Env, url: URL): Promise<Response> {
  if (!(await isAdmin(request, env))) {
    return new Response('Only an administrator can use this page.', { status: 403 });
  }
  const catalog = env.CATALOG.getByName('catalog');
  const back = (done: string) => Response.redirect(`${url.origin}/admin?done=${done}`, 303);

  if (request.method === 'GET' && url.pathname === '/admin') {
    const [snapshot, databaseBytes] = await Promise.all([
      catalog.snapshot(),
      catalog.databaseSize(),
    ]);
    return new Response(adminPage(env, snapshot, databaseBytes, url), {
      headers: { ...HTML, 'cache-control': 'private, no-store' },
    });
  }
  if (request.method === 'GET' && url.pathname === '/admin/lost') {
    const reason = url.searchParams.get('reason');
    return new Response(lostPage(env, await catalog.lostSites(reason), reason), {
      headers: { ...HTML, 'cache-control': 'private, no-store' },
    });
  }
  if (request.method !== 'POST') return new Response('Not found', { status: 404 });
  // The session is a cookie, so a form on another site must not be able to act with it.
  const origin = request.headers.get('origin');
  if (!origin || new URL(origin).host !== url.host) {
    return new Response('Cross-site request refused', { status: 403 });
  }

  if (url.pathname === '/admin/run') {
    const form = await request.formData();
    const limit = Number(form.get('limit') ?? env.CRAWL_LIMIT);
    if (!Number.isInteger(limit) || limit < 1) return back('limit');
    const before = (await catalog.snapshot()).run?.id;
    const run =
      form.get('rebuild') !== null
        ? await catalog.rebuildMap(limit, form.get('force') !== null, form.get('relayout') !== null)
        : await catalog.startRun(
            limit,
            form.get('force') !== null,
            form.get('relayout') !== null,
            form.get('retry') !== null,
            form.get('new') !== null,
          );
    if (run.id === before) return back('busy');
    return back(form.get('rebuild') !== null ? 'rebuilding' : 'started');
  }
  if (url.pathname === '/admin/cancel') {
    return back((await catalog.cancelRun()) ? 'cancelled' : 'idle');
  }
  if (url.pathname === '/admin/page') {
    await env.QUEUE.send({ type: 'page' });
    return back('page');
  }
  return new Response('Not found', { status: 404 });
}

export async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  return notModified(request, await route(request, env, ctx));
}

/** Answers with an empty 304 when the browser already holds this version of the response. */
function notModified(request: Request, response: Response): Response {
  const etag = response.headers.get('etag');
  const held = request.headers.get('if-none-match');
  if (response.status !== 200 || !etag || !held) return response;
  const bare = (tag: string) => tag.trim().replace(/^W\//, '');
  if (held.trim() !== '*' && !held.split(',').some((tag) => bare(tag) === bare(etag))) {
    return response;
  }
  const headers = new Headers();
  for (const name of ['etag', 'cache-control', 'link', 'vary']) {
    const value = response.headers.get(name);
    if (value) headers.set(name, value);
  }
  void response.body?.cancel();
  return new Response(null, { status: 304, headers });
}

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const here = url.origin + url.pathname;
  const catalog = env.CATALOG.getByName('catalog');

  if (url.pathname === '/admin' || url.pathname.startsWith('/admin/'))
    return handleAdmin(request, env, url);
  if (url.pathname === '/ws') return catalog.fetch(request);
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405 });
  }

  switch (url.pathname) {
    case '/new':
      // Where the map lived before it became the home page.
      return Response.redirect(`${url.origin}/${url.search}`, 301);
    case '/':
      // A finished file from R2; before the first crawl is published, a placeholder.
      return cached(here, ctx, async () => {
        const page = await serveObject(env, 'site/index.html', PAGE_CACHE);
        if (page.ok) return page;
        const empty: MapInfo = { run: null, finished_at: null, icons: 0, tiles: [] };
        return new Response(mapPage(env, empty), {
          headers: { ...HTML, 'cache-control': PAGE_CACHE },
        });
      });
    case '/map.json':
      return cached(here, ctx, () => serveObject(env, 'site/map.json', PAGE_CACHE));
    case '/stats': {
      const [snapshot, runs] = await Promise.all([catalog.snapshot(), catalog.listRuns()]);
      return new Response(statsPage(env, snapshot, runs, url), {
        headers: { ...HTML, 'cache-control': STATUS_CACHE },
      });
    }
    case '/api/runs':
      return Response.json(await catalog.listRuns(), {
        headers: { 'cache-control': STATUS_CACHE },
      });
    case '/api/status':
      return Response.json(await catalog.snapshot(), {
        headers: { 'cache-control': STATUS_CACHE },
      });
    case '/og_image.jpg':
      return cached(here, ctx, () => serveObject(env, 'og/image.jpg', IMAGE_CACHE));
  }
  if (url.pathname === '/api/search') {
    const query = (url.searchParams.get('q') ?? '').trim().toLowerCase().slice(0, 100);
    if (!query) return Response.json([]);
    // The page names the crawl it shows, so a new map never reads answers cached for an old one.
    const crawl = /^\d{1,9}$/.exec(url.searchParams.get('crawl') ?? '')?.[0] ?? '';
    return cached(`${here}?q=${encodeURIComponent(query)}&crawl=${crawl}`, ctx, async () =>
      Response.json(await catalog.search(query), { headers: { 'cache-control': PAGE_CACHE } }),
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
  if (/^\/(tiles\/[0-9a-f]{16}\.(avif|json)|details\/[0-9a-f]{16}\.json)$/.test(url.pathname)) {
    return cached(here, ctx, () => serveObject(env, url.pathname.slice(1)));
  }
  return new Response('Not found', { status: 404 });
}
