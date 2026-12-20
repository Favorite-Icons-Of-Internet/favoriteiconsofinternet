import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import worker from '../src/index';
import type { CellDetails, Env, MapInfo, SiteInfo, WorkMessage } from '../src/types';

const testEnv = env as unknown as Env;

// ---- A small fake web -----------------------------------------------------------------

interface FakeSite {
  rank: number;
  /** Icon colour; undefined means the site has no icon at all. */
  fill?: string;
  title?: string;
  down?: boolean;
  /** Labels itself adult with a rating meta tag. */
  rated?: boolean;
  /** Refused by the family DNS filter. */
  blocked?: boolean;
}

let sites: Map<string, FakeSite>;
/** Hosts the family DNS filter was asked about, one entry per lookup. */
let lookups: string[] = [];

const iconSvg = (fill: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="${fill}"/><circle cx="16" cy="16" r="8" fill="#fff"/></svg>`;

function colour(n: number): string {
  const part = (shift: number) =>
    (((n * 2654435761) >>> shift) & 0xff).toString(16).padStart(2, '0');
  return `#${part(0)}${part(8)}${part(16)}`;
}

async function gzip(text: string): Promise<ArrayBuffer> {
  return new Response(
    new Response(text).body!.pipeThrough(new CompressionStream('gzip')),
  ).arrayBuffer();
}

async function fakeFetch(input: RequestInfo | URL): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.href === testEnv.CRUX_LIST_URL) {
    const rows = [...sites].map(([host, site]) => `https://${host},${site.rank}`);
    return new Response(await gzip(['origin,rank', ...rows].join('\n')));
  }
  if (url.host === 'family.cloudflare-dns.com') {
    const name = url.searchParams.get('name')!;
    lookups.push(name);
    if (name === 'noicon.test') return new Response('Slow down', { status: 429 });
    const data = sites.get(name)?.blocked ? '0.0.0.0' : '192.0.2.1';
    return Response.json({ Status: 0, Answer: [{ name, type: 1, TTL: 60, data }] });
  }
  const site = sites.get(url.host);
  if (!site || site.down) throw new TypeError('fetch failed');
  if (site.blocked) throw new Error(`${url.host} is filtered and must not be fetched`);
  const respond = (body: string, type: string, status = 200) => {
    const response = new Response(body, { status, headers: { 'content-type': type } });
    Object.defineProperty(response, 'url', { value: url.href });
    return response;
  };
  if (url.pathname === '/') {
    return respond(
      `<!doctype html><html><head><title> ${site.title ?? url.host} &amp; friends </title>
       ${site.rated ? '<meta name="RATING" content="RTA-5042-1996-1400-1577-RTA">' : ''}
       ${site.fill ? '<meta property="og:image" content="/social.png">' : ''}
       ${site.fill ? '<link rel="icon" href="/icon.svg">' : ''}</head><body><p>Hello</p></body></html>`,
      'text/html',
    );
  }
  if (url.pathname === '/icon.svg' && site.rated)
    throw new Error(`${url.host} is labelled adult; its icon must not be fetched`);
  if (url.pathname === '/icon.svg' && site.fill)
    return respond(iconSvg(site.fill), 'image/svg+xml');
  return respond('Not found', 'text/html', 404);
}

// ---- Driving the queue by hand ----------------------------------------------------------

/** Delivers queued messages to the consumer, and runs alarms, until the run settles. */
async function drain(queued: WorkMessage[]): Promise<void> {
  const catalog = testEnv.CATALOG.getByName('catalog');
  for (let guard = 0; guard < 2000; guard++) {
    const body = queued.shift();
    if (body) {
      const message = {
        body,
        timestamp: new Date(),
        attempts: 1,
        ack() {},
        retry() {
          throw new Error(`message ${body.type} failed`);
        },
      };
      await worker.queue({ messages: [message] } as any, testEnv);
      continue;
    }
    const state = (await catalog.snapshot()).run?.state;
    if (state === 'published' || state === 'failed') return;
    // Alarms may also fire on their own; either way, give the build a moment to queue work.
    if (!(await runDurableObjectAlarm(catalog)))
      await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('pipeline did not settle');
}

async function crawl(queued: WorkMessage[], relayout = false): Promise<MapInfo> {
  const catalog = testEnv.CATALOG.getByName('catalog');
  await catalog.startRun(5000, false, relayout);
  await drain(queued);
  await drain(queued); // the social image and clean-up queued on publish
  const snapshot = await catalog.snapshot();
  expect(snapshot.run?.state).toBe('published');
  return (await catalog.getMap()) as MapInfo;
}

const tileHosts = async (sig: string): Promise<(string | null)[]> =>
  (await testEnv.BUCKET.get(`tiles/${sig}.json`))!.json();

let queued: WorkMessage[];

beforeEach(() => {
  queued = [];
  vi.stubGlobal('fetch', fakeFetch);
  vi.spyOn(testEnv.QUEUE, 'send').mockImplementation(async (body) => {
    queued.push(body);
    return {} as any;
  });
  vi.spyOn(testEnv.QUEUE, 'sendBatch').mockImplementation(async (messages) => {
    for (const { body } of messages) queued.push(body);
    return {} as any;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('crawls, builds a stable map, and keeps icon history', async () => {
  sites = new Map();
  for (let n = 0; n < 150; n++) sites.set(`top${n}.test`, { rank: 1000, fill: colour(n) });
  for (let n = 0; n < 80; n++) sites.set(`next${n}.test`, { rank: 5000, fill: colour(1000 + n) });
  sites.set('www.top0.test', { rank: 1000, fill: '#123456' }); // same domain as top0.test
  sites.set('noicon.test', { rank: 1000 });
  sites.set('down.test', { rank: 1000, fill: '#000000', down: true });
  sites.set('adult-dns.test', { rank: 1000, fill: '#ff00ff', blocked: true });
  sites.set('adult-label.test', { rank: 1000, fill: '#ff00aa', rated: true });
  sites.get('top5.test')!.fill = '#00aa00';
  sites.get('top6.test')!.fill = '#0000cc';

  // ---- First crawl ----
  const first = await crawl(queued);
  const catalog = testEnv.CATALOG.getByName('catalog');
  let snapshot = await catalog.snapshot();
  expect(snapshot.run).toMatchObject({
    total: 234,
    processed: 234,
    updated: 230,
    failed: 2,
    filtered: 2,
    unchecked: 1,
  });
  // Each phase's start is kept, in order, from the crawl's start to its end.
  const timed = snapshot.run!;
  const marks = [
    timed.started_at,
    timed.crawl_started_at,
    timed.build_started_at,
    timed.layout_done_at,
    timed.finished_at,
  ];
  expect(marks.every((mark) => typeof mark === 'number')).toBe(true);
  expect([...marks].sort()).toEqual(marks);
  // Every site is looked up once; the one whose lookup is refused is tried a second time.
  expect(lookups).toHaveLength(235);
  expect(lookups.filter((name) => name === 'noicon.test')).toHaveLength(2);
  // Adult sites are left out, by the DNS filter or by their own label, and counted.
  expect(snapshot.published?.stats?.filtered).toEqual(
    expect.arrayContaining([
      { reason: "refused by Cloudflare's family DNS filter", count: 1 },
      { reason: 'labelled adult by its own page', count: 1 },
    ]),
  );
  expect(await catalog.getSite('adult-dns.test')).toMatchObject({ title: null, history: [] });
  expect(await catalog.getSite('adult-label.test')).toMatchObject({ title: null, history: [] });
  expect(snapshot.published?.stats?.top_errors).toEqual(
    expect.arrayContaining([
      { error: 'HTTP 404', count: 1 },
      { error: 'fetch failed', count: 1 },
    ]),
  );
  // 150 top sites fill a tile and half of the next; the 80 that follow carry straight on
  // in that same tile, so only the last tile has empty cells.
  expect(first.icons).toBe(230);
  expect(first.tiles.map((tile) => tile.n)).toEqual([100, 100, 30]);
  const firstHosts = await Promise.all(first.tiles.map((tile) => tileHosts(tile.sig)));
  expect(firstHosts[0]).toHaveLength(100);
  expect(firstHosts.flat().filter(Boolean)).toHaveLength(230);
  const group = (host: string | null) => host?.replace(/^www\./, '').replace(/\d+\.test$/, '');
  expect(firstHosts[0].every((host) => group(host) === 'top')).toBe(true);
  expect(firstHosts[1].map(group)).toEqual([...Array(50).fill('top'), ...Array(50).fill('next')]);
  expect(firstHosts[2]!.every((host) => host === null || host.startsWith('next'))).toBe(true);
  expect(await testEnv.BUCKET.head(`tiles/${first.tiles[0].sig}.avif`)).not.toBeNull();
  expect(await testEnv.BUCKET.head('og/image.jpg')).not.toBeNull();

  // A page that names no preview image has none; its title is kept even without an icon.
  expect(await catalog.getSite('noicon.test')).toMatchObject({
    title: 'noicon.test & friends',
    preview: null,
  });
  let top5 = (await catalog.getSite('top5.test')) as SiteInfo;
  expect(top5.title).toBe('top5.test & friends');
  expect(top5.preview).toBe('https://top5.test/social.png');
  expect(top5.history).toHaveLength(1);
  expect(top5.history[0].current).toBe(true);

  // ---- Second crawl: nothing changed, so nothing is rendered ----
  const puts = vi.spyOn(testEnv.BUCKET, 'put');
  lookups = [];
  const second = await crawl(queued);
  // The filter's answers are remembered: only the site it never answered for is asked about,
  // and the site it refused stays left out without being asked again.
  expect(new Set(lookups)).toEqual(new Set(['noicon.test']));
  expect((await catalog.snapshot()).run).toMatchObject({ filtered: 2, unchecked: 1 });
  expect(second.tiles).toEqual(first.tiles);
  expect(puts.mock.calls.filter(([key]) => key.startsWith('tiles/'))).toHaveLength(0);
  expect(puts.mock.calls.filter(([key]) => key.startsWith('icons/'))).toHaveLength(0);
  snapshot = await catalog.snapshot();
  expect(snapshot.run).toMatchObject({
    processed: 234,
    updated: 0,
    unchanged: 230,
    failed: 2,
    filtered: 2,
  });

  // ---- Third crawl: a redesign, a re-encode, a departure and an arrival ----
  const where = (host: string) => {
    const tile = firstHosts.findIndex((hosts) => hosts.includes(host));
    return { tile, cell: firstHosts[tile].indexOf(host) };
  };
  const top5At = where('top5.test');
  const goneAt = where('next3.test');
  sites.get('top5.test')!.fill = '#cc0000'; // new artwork
  sites.get('top6.test')!.fill = '#0200cd'; // the same artwork, slightly different file
  sites.get('top5.test')!.title = 'Renamed';
  sites.delete('next3.test');
  sites.set('newcomer.test', { rank: 5000, fill: '#777700' });

  const third = await crawl(queued);
  const thirdHosts = await Promise.all(third.tiles.map((tile) => tileHosts(tile.sig)));
  const changed = third.tiles.map((tile, index) => tile.sig !== first.tiles[index].sig);
  // Only the tiles holding top5 and the departed/arrived site were re-rendered.
  expect(changed).toEqual([0, 1, 2].map((index) => index === top5At.tile || index === goneAt.tile));
  // Everyone else is exactly where they were, and the newcomer took the freed cell.
  expect(thirdHosts[top5At.tile][top5At.cell]).toBe('top5.test');
  expect(thirdHosts[goneAt.tile][goneAt.cell]).toBe('newcomer.test');
  expect(thirdHosts.flat().includes('next3.test')).toBe(false);

  top5 = (await catalog.getSite('top5.test')) as SiteInfo;
  expect(top5.title).toBe('Renamed & friends');
  expect(top5.history.map((entry) => entry.current)).toEqual([false, true]);
  const top6 = (await catalog.getSite('top6.test')) as SiteInfo;
  expect(top6.history).toHaveLength(1); // the near-identical file did not add an entry

  // ---- Fourth crawl: the site flips back to an icon it has used before ----
  sites.get('top5.test')!.fill = '#00aa00';
  const fourth = await crawl(queued);
  top5 = (await catalog.getSite('top5.test')) as SiteInfo;
  expect(top5.history).toHaveLength(2);
  expect(top5.history.map((entry) => entry.current)).toEqual([true, false]);

  // ---- The site ----
  const get = (path: string) =>
    worker.fetch(new Request(`https://example.test${path}`) as any, testEnv, {
      waitUntil() {},
    } as any);
  const moved = await worker.fetch(
    new Request('https://example.test/new?crawl=3', { redirect: 'manual' }) as any,
    testEnv,
    { waitUntil() {} } as any,
  );
  expect(moved.status).toBe(301);
  expect(moved.headers.get('location')).toBe('https://example.test/?crawl=3');
  const page = await get('/');
  expect(page.headers.get('cache-control')).toContain('stale-while-revalidate');
  const etag = page.headers.get('etag')!;
  expect(etag).toMatch(/^W\//);
  const recheck = (tag: string) =>
    worker.fetch(
      new Request('https://example.test/', { headers: { 'if-none-match': tag } }) as any,
      testEnv,
      { waitUntil() {} } as any,
    );
  const unchanged = await recheck(etag.replace(/^W\//, '')); // browsers may send either form
  expect(unchanged.status).toBe(304);
  expect(await unchanged.text()).toBe('');
  expect(unchanged.headers.get('cache-control')).toBe(page.headers.get('cache-control'));
  expect((await recheck('"something-else"')).status).toBe(200);
  const home = await page.text();
  expect(home).toContain(`/tiles/${third.tiles[1].sig}.avif`);
  expect(home.match(/<img /g)).toHaveLength(3);
  // Tiles are listed in rank order and left to flow; the page fixes no columns or places.
  const listed = [...home.matchAll(/data-tile="([^"]+)"/g)].map((match) => match[1]);
  const current = (await testEnv.CATALOG.getByName('catalog').getMap()) as MapInfo;
  expect(listed).toEqual(current.tiles.map((tile) => tile.sig));
  expect(home).not.toContain('grid-area');
  const icon = await get(`/icons/${top5.history[0].icon}.png`);
  expect(icon.headers.get('content-type')).toBe('image/png');
  expect(new Uint8Array(await icon.arrayBuffer()).subarray(1, 4)).toEqual(
    new TextEncoder().encode('PNG'),
  );
  // The page, its tile list and the popover details are finished files: no catalog needed.
  expect(home).toContain(`data-details="${fourth.tiles[1].dsig}"`);
  const tileList = (await (await get('/map.json')).json()) as { tiles: [string, string][] };
  expect(tileList.tiles).toEqual(fourth.tiles.map((tile) => [tile.sig, tile.dsig]));
  const details = (await (
    await get(`/details/${fourth.tiles[top5At.tile].dsig}.json`)
  ).json()) as CellDetails[];
  const [title, , icons] = details[top5At.cell];
  expect(title).toBe(top5.title);
  expect(icons.map(([icon]) => icon)).toEqual(top5.history.map((entry) => entry.icon));
  expect(icons.map(([, , last]) => last === null)).toEqual([true, false]); // back on its first icon
  const found = (await (await get('/api/search?q=TOP5')).json()) as {
    domain: string;
    host: string;
    idx: number;
    sig: string;
  }[];
  expect(found[0]).toMatchObject({ domain: 'top5.test', host: 'top5.test', idx: top5At.tile });
  expect(found.length).toBeGreaterThan(1); // top50.test, top51.test, …
  expect((await tileHosts(found[0].sig))[top5At.cell]).toBe('top5.test');
  expect(await (await get('/api/search?q=next3.test')).json()).toEqual([]); // no longer on the map
  expect(home).toContain('<site-search hidden>');
  expect(home).toMatch(/icon-map\.js\?v=\d+"/);
  expect((await get('/stats')).status).toBe(200);
  expect(await (await get('/stats')).text()).toMatch(/crawl-progress\.js\?v=\d+"/);
  // Every crawl is kept, newest first, with its own breakdown.
  const runs = (await (await get('/api/runs')).json()) as {
    id: number;
    state: string;
    stats: { icons: number };
  }[];
  expect(runs.map((run) => run.id)).toEqual([4, 3, 2, 1]);
  expect(runs.every((run) => run.state === 'published' && run.stats.icons === 230)).toBe(true);
  const statsHtml = await (await get('/stats?run=1')).text();
  expect(statsHtml).toContain('Crawl #1 in detail');
  expect(statsHtml).toContain('<a href="/stats?run=4">#4</a>');

  // The admin page: only for a system admin, as vouched for by StartupAPI in front.
  const admins = { ...testEnv, ORIGIN_SECRET: 'shared', ADMIN_IDS: 'someone, the-admin' } as Env;
  const asUser = (user: string, secret = 'shared') => ({
    'x-startupapi-origin-secret': secret,
    'x-startupapi-user-id': user,
  });
  const admin = (path: string, headers: Record<string, string>, init: RequestInit = {}) =>
    worker.fetch(new Request(`https://example.test${path}`, { ...init, headers }) as any, admins, {
      waitUntil() {},
    } as any);
  expect((await admin('/admin', {})).status).toBe(403); // reached without StartupAPI
  expect((await admin('/admin', asUser('a-visitor'))).status).toBe(403); // signed in, not an admin
  expect((await admin('/admin', asUser('the-admin', 'guess'))).status).toBe(403); // forged headers
  const adminHtml = await admin('/admin', asUser('the-admin'));
  const adminText = await adminHtml.clone().text();
  expect(adminText).toMatch(/catalog database .* takes <strong>[\d.]+ (kB|MB)<\/strong>/);
  expect(adminHtml.status).toBe(200);
  expect(await adminHtml.text()).toContain('action="/admin/run"');
  // Without the shared secret configured, nobody is an admin.
  const open = new Request('https://example.test/admin', { headers: asUser('the-admin') });
  expect((await worker.fetch(open as any, testEnv, { waitUntil() {} } as any)).status).toBe(403);

  const submit = (headers: Record<string, string>, origin = 'https://example.test') =>
    admin(
      '/admin/run',
      { ...headers, origin, 'content-type': 'application/x-www-form-urlencoded' },
      { method: 'POST', body: new URLSearchParams({ limit: '5000' }) },
    );
  expect((await submit(asUser('a-visitor'))).status).toBe(403);
  expect((await submit(asUser('the-admin'), 'https://elsewhere.test')).status).toBe(403);
  expect((await catalog.snapshot()).run?.id).toBe(4);
  expect((await submit(asUser('the-admin'))).headers.get('location')).toBe(
    'https://example.test/admin?done=started',
  );
  expect((await catalog.snapshot()).run).toMatchObject({ id: 5, state: 'ingesting', limit: 5000 });
  expect((await submit(asUser('the-admin'))).headers.get('location')).toBe(
    'https://example.test/admin?done=busy',
  );
  expect(statsHtml).not.toContain('<form');

  // ---- Cancelling the crawl in progress, without starting another ----
  const cancel = (headers: Record<string, string>) =>
    admin('/admin/cancel', { ...headers, origin: 'https://example.test' }, { method: 'POST' });
  expect(await (await admin('/admin', asUser('the-admin'))).text()).toContain(
    'action="/admin/cancel"',
  );
  expect((await cancel(asUser('a-visitor'))).status).toBe(403);
  expect((await catalog.snapshot()).run?.state).toBe('ingesting');
  expect((await cancel(asUser('the-admin'))).headers.get('location')).toBe(
    'https://example.test/admin?done=cancelled',
  );
  expect((await catalog.snapshot()).run).toMatchObject({ id: 5, state: 'failed' });
  expect((await catalog.snapshot()).published?.id).toBe(4); // the map is untouched
  expect((await cancel(asUser('the-admin'))).headers.get('location')).toBe(
    'https://example.test/admin?done=idle',
  );
  expect(await (await admin('/admin', asUser('the-admin'))).text()).not.toContain(
    'action="/admin/cancel"',
  );

  // ---- A crawl that gives every site a new place ----
  await drain(queued); // what the cancelled crawl had queued does nothing
  await drain(queued);
  const before = (await catalog.getMap()) as MapInfo;
  const again = await crawl(queued, true);
  const placed = async (map: MapInfo) =>
    (await Promise.all(map.tiles.map((tile) => tileHosts(tile.sig)))).map((hosts) =>
      hosts.filter((host) => host !== null),
    );
  const [was, now] = [await placed(before), await placed(again)];
  expect(now.flat().sort()).toEqual(was.flat().sort()); // the same sites, nobody lost
  expect(again.icons).toBe(before.icons);
  // Tiles are full: only the last tile of the map may have empty cells.
  expect(now.filter((hosts) => hosts.length < 100).length).toBeLessThanOrEqual(1);
  // Within a bucket sites are mixed, not grouped by colour or name.
  const firstTile = now[0].map((host) => host.replace(/^www\./, ''));
  expect(firstTile).not.toEqual([...firstTile].sort());
  // Asking again moves the sites again: the order is drawn afresh each time.
  // A site that loses its icon in that same crawl gives its place up like the rest.
  sites.get('top8.test')!.rated = true;
  const redone = await crawl(queued, true);
  const redonePlaces = await placed(redone);
  expect(redonePlaces.flat().sort()).toEqual(
    now
      .flat()
      .filter((h) => h !== 'top8.test')
      .sort(),
  );
  expect(redonePlaces).not.toEqual(now);

  // ---- The admin's report of sites that have an icon but failed this time ----
  sites.get('top7.test')!.down = true;
  await crawl(queued);
  sites.get('top7.test')!.down = false;
  const lost = await catalog.lostSites('fetch failed');
  expect(lost.reasons).toContainEqual({ reason: 'fetch failed', count: 1 });
  expect(lost.sites.map((site) => site.domain)).toEqual(['top7.test']);
  expect((await admin('/admin/lost', asUser('a-visitor'))).status).toBe(403);
  const lostHtml = await (
    await admin('/admin/lost?reason=fetch%20failed', asUser('the-admin'))
  ).text();
  expect(lostHtml).toContain('>top7.test</a>');

  // ---- A site already on the map starts labelling itself adult ----
  const gone = (await catalog.getSite('top9.test')) as SiteInfo;
  expect((await catalog.getIcons([gone.history[0].icon]))[0]).not.toBeNull();
  sites.get('top9.test')!.rated = true;
  const cleaned = await crawl(queued);
  expect(cleaned.icons).toBe(redone.icons - 1);
  expect((await placed(cleaned)).flat()).not.toContain('top9.test');
  // Nothing of it is kept: no title, no history, and its icon is deleted.
  expect(await catalog.getSite('top9.test')).toEqual({ title: null, preview: null, history: [] });
  expect((await catalog.getIcons([gone.history[0].icon]))[0]).toBeNull();
  expect((await get(`/icons/${gone.history[0].icon}.png`)).status).toBe(404);
  expect(await (await get('/api/search?q=top9.test')).json()).toEqual([]);
  expect(await (await get('/stats')).text()).toContain(
    'Sites left off the map by the content filter',
  );

  // ---- Buckets grow and shrink: boundaries shift, almost nobody moves ----
  const line = async (map: MapInfo) =>
    (await Promise.all(map.tiles.map((tile) => tileHosts(tile.sig)))).flat();
  const rankOf = (host: string) => sites.get(host)!.rank;
  const check = (cells: (string | null)[], was: (string | null)[]) => {
    const hosts = cells.filter((host): host is string => host !== null);
    // No gaps before the end, and every top site comes before every other.
    expect(cells.indexOf(null) === -1 || cells.indexOf(null) === hosts.length).toBe(true);
    expect(hosts.map(rankOf)).toEqual(hosts.map(rankOf).sort((a, b) => a - b));
    // Sites on the map both times that are not where they were
    return hosts.filter((host) => was.includes(host) && was.indexOf(host) !== cells.indexOf(host));
  };
  const settled = await line(cleaned);
  const boundary = settled.findIndex((host) => host !== null && rankOf(host) === 5000);

  // A new top site: it takes the first cell past the top sites, and the one site that was
  // there moves to the end of its own stretch.
  sites.set('riser.test', { rank: 1000, fill: '#345678' });
  const grown = await line(await crawl(queued));
  expect(grown[boundary]).toBe('riser.test');
  expect(check(grown, settled)).toEqual([settled[boundary]]);
  expect(grown.indexOf(settled[boundary])).toBe(grown.filter(Boolean).length - 1);

  // A top site leaves the list: the hole is filled from the end of its stretch, and the
  // freed boundary cell from the end of the next. Two sites move at most.
  sites.delete('top20.test');
  const shrunk = await line(await crawl(queued));
  expect(shrunk).not.toContain('top20.test');
  expect(check(shrunk, grown).length).toBeLessThanOrEqual(2);

  // A site that changes bucket moves into its new stretch.
  sites.get('next40.test')!.rank = 1000;
  const promoted = await line(await crawl(queued));
  expect(promoted.indexOf('next40.test')).toBeLessThan(
    promoted.findIndex((host) => host !== null && rankOf(host) === 5000),
  );
  expect(check(promoted, shrunk).length).toBeLessThanOrEqual(3);

  // ---- Slots from before buckets shared tiles are discarded once ----
  await runInDurableObject(catalog, (_instance, state) => {
    state.storage.sql.exec('INSERT INTO map_tiles (bucket, used) VALUES (1000, 100)');
    state.storage.sql.exec(
      'UPDATE origins SET slot_tile = slot_tile + 500 WHERE slot_tile IS NOT NULL',
    );
  });
  const migrated = await line(await crawl(queued));
  check(migrated, promoted);
  expect(migrated.filter(Boolean).sort()).toEqual(promoted.filter(Boolean).sort());
  // The marker is gone, so the next crawl keeps everyone where they are.
  expect(check(await line(await crawl(queued)), migrated)).toEqual([]);
}, 60_000);

it('cuts a lost list of sites in three, and fails a site that is lost alone', async () => {
  sites = new Map();
  for (let n = 0; n < 50; n++) sites.set(`lost${n}.test`, { rank: 1000, fill: colour(n) });
  const catalog = testEnv.CATALOG.getByName('catalog');
  await catalog.startRun(5000);
  // Read the list, then take the crawl message as if the queue had given up on it.
  const deliver = (queue: string, body: WorkMessage) =>
    worker.queue(
      {
        queue,
        messages: [
          {
            body,
            timestamp: new Date(Date.now() - 1500),
            attempts: 1,
            ack() {},
            retry() {
              throw new Error('retried');
            },
          },
        ],
      } as any,
      testEnv,
    );
  await deliver('favoriteiconsofinternet-work', queued.shift()!);
  const whole = queued.shift()!;
  if (whole.type !== 'crawl') throw new Error('expected a crawl message');
  expect(whole.targets.length).toBe(50);
  expect(queued).toEqual([]);

  await deliver('favoriteiconsofinternet-lost', whole);
  const sizes = queued.map((m) => (m.type === 'crawl' ? m.targets.length : -1));
  expect(sizes).toEqual([17, 17, 16]);
  expect(queued.flatMap((m) => (m.type === 'crawl' ? m.targets : []))).toEqual(whole.targets);

  // Two of the three get through; the third keeps being lost until one site is left.
  let stuck = queued.pop()!;
  for (const expected of [
    [6, 6, 4],
    [2, 2],
    [1, 1],
  ]) {
    await deliver('favoriteiconsofinternet-lost', stuck);
    const parts = queued.splice(-expected.length);
    expect(parts.map((m) => (m.type === 'crawl' ? m.targets.length : -1))).toEqual(expected);
    stuck = parts.pop()!;
    queued.push(...parts);
  }
  if (stuck.type !== 'crawl') throw new Error('expected a crawl message');
  expect((await catalog.snapshot()).run).toMatchObject({ state: 'crawling', processed: 0 });
  await deliver('favoriteiconsofinternet-lost', stuck);
  expect((await catalog.snapshot()).run).toMatchObject({ processed: 1, failed: 1 });

  // Each job writes one line saying where its time went.
  const logged = vi.spyOn(console, 'log');
  await deliver('favoriteiconsofinternet-work', queued.shift()!);
  const job = JSON.parse(String(logged.mock.calls.at(-1)![0]));
  expect(job).toMatchObject({ event: 'job', type: 'crawl', size: 17, attempt: 1 });
  expect(job.queued_ms).toBeGreaterThanOrEqual(1500);
  expect(Object.keys(job.steps).sort()).toEqual(
    ['filter', 'icon', 'page', 'save', 'site', 'sites', 'states'].sort(),
  );
  expect(job.steps.site.n).toBe(17);

  await drain(queued);
  await drain(queued);
  const tileJob = logged.mock.calls
    .map(([line]) => JSON.parse(String(line)))
    .find((line) => line.event === 'job' && line.type === 'tile');
  expect(Object.keys(tileJob.steps).sort()).toEqual(
    ['done', 'encode', 'icon_batch', 'icons', 'write'].sort(), // no icon read one by one
  );
  expect(tileJob.steps.icon_batch.n).toBe(1);
  const run = (await catalog.snapshot()).run!;
  expect(run).toMatchObject({ state: 'published', processed: 50, failed: 1, note: null });
  const site = (await catalog.getSite(stuck.targets[0].domain)) as SiteInfo | null;
  expect(site?.history ?? []).toEqual([]);
});

it('keeps icon pixels in the catalog, with nothing for icons in R2', async () => {
  sites = new Map();
  for (let n = 0; n < 30; n++) sites.set(`px${n}.test`, { rank: 1000, fill: colour(500 + n) });
  const catalog = testEnv.CATALOG.getByName('catalog');
  const reads = vi.spyOn(testEnv.BUCKET, 'get');
  const writes = vi.spyOn(testEnv.BUCKET, 'put');
  const iconCalls = (spy: typeof reads | typeof writes) =>
    spy.mock.calls.filter(([key]) => String(key).startsWith('icons/')).length;
  const png = (icon: string) =>
    worker.fetch(new Request(`https://example.test/icons/${icon}.png`), testEnv, {
      waitUntil() {},
      passThroughOnException() {},
    } as any);

  await crawl(queued);
  const iconOf = async (domain: string) =>
    ((await catalog.getSite(domain)) as SiteInfo).history[0].icon;
  const icon = await iconOf('px3.test');
  expect((await catalog.getIcons([icon, null, 'f'.repeat(32)])).map((i) => i?.byteLength)).toEqual([
    4096,
    undefined,
    undefined,
  ]);
  // Icons live in the catalog only: R2 is neither written nor read for them,
  // by the crawl, the tiles, the social image or the page that shows one icon.
  expect((await png(icon)).status).toBe(200);
  expect(iconCalls(writes)).toBe(0);
  expect(iconCalls(reads)).toBe(0);
  expect(await testEnv.BUCKET.head(`icons/${icon}`)).toBeNull();
});

it('counts one failure a day, skips a site after three, and tries it again when asked', async () => {
  sites = new Map([
    ['up.test', { rank: 1000, fill: colour(1) }],
    ['down.test', { rank: 1000, down: true }],
  ]);
  const catalog = testEnv.CATALOG.getByName('catalog');
  const real = Date.now;
  let ahead = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => real() + ahead);
  const run = async (retry = false) => {
    await catalog.startRun(5000, false, false, retry);
    await drain(queued);
    await drain(queued);
    const { run } = await catalog.snapshot();
    expect(run?.state).toBe('published');
    return { failed: run!.failed, skipped: run!.skipped };
  };
  const failures = async () => (await catalog.getStates(['down.test']))[0].fail_count;

  // Several crawls on one day count as a single failure.
  for (let n = 0; n < 4; n++) expect(await run()).toEqual({ failed: 1, skipped: 0 });
  expect(await failures()).toBe(1);

  // A failure on each of three days, and the site is left alone.
  for (let day = 0; day < 2; day++) {
    ahead += 24 * 3600 * 1000;
    expect(await run()).toEqual({ failed: 1, skipped: 0 });
  }
  expect(await failures()).toBe(3);
  ahead += 24 * 3600 * 1000;
  expect(await run()).toEqual({ failed: 0, skipped: 1 });

  // Asking for another try clears the count, and the site is fetched again.
  expect(await run(true)).toEqual({ failed: 1, skipped: 0 });
  expect(await failures()).toBe(1);
}, 60_000);

it('rebuilds the map for a chosen number of sites without crawling', async () => {
  sites = new Map();
  // Buckets of their own, so sites left in the catalog by other tests stay out of it.
  for (let n = 0; n < 12; n++) sites.set(`first${n}.test`, { rank: 10, fill: colour(700 + n) });
  for (let n = 0; n < 9; n++) sites.set(`second${n}.test`, { rank: 20, fill: colour(800 + n) });
  const catalog = testEnv.CATALOG.getByName('catalog');
  const hostsOf = async (map: MapInfo) =>
    (await Promise.all(map.tiles.map((tile) => tileHosts(tile.sig))))
      .flat()
      .filter((host) => host !== null)
      .sort();
  const firsts = [...sites.keys()].filter((host) => host.startsWith('first')).sort();
  await crawl(queued);

  const fetched = vi.fn(fakeFetch);
  vi.stubGlobal('fetch', fetched);
  const rebuild = async (limit: number, relayout = false) => {
    const run = await catalog.rebuildMap(limit, false, relayout);
    await drain(queued);
    await drain(queued);
    expect((await catalog.snapshot()).run).toMatchObject({ id: run.id, state: 'published', limit });
    return (await catalog.getMap()) as MapInfo;
  };
  const small = await rebuild(10);
  expect(await hostsOf(small)).toEqual(firsts);
  expect(small.icons).toBe(12);
  const larger = await rebuild(20, true);
  expect(await hostsOf(larger)).toEqual([...sites.keys()].sort());
  // Nothing was asked of any site, the site list or the family filter.
  expect(fetched).not.toHaveBeenCalled();

  // A crawl in progress is left alone unless it is to be abandoned.
  const running = await catalog.startRun(5000);
  expect((await catalog.rebuildMap(10)).id).toBe(running.id);
  expect((await catalog.rebuildMap(10, true)).id).toBe(running.id + 1);
  expect(queued.some((message) => message.type === 'crawl')).toBe(false);
  // Let it finish, so the next test does not find a run in progress.
  await drain(queued);
  await drain(queued);
});

it('crawls only the sites it has never seen, when asked, and keeps the rest', async () => {
  sites = new Map();
  for (let n = 0; n < 8; n++) sites.set(`known${n}.test`, { rank: 30, fill: colour(900 + n) });
  sites.set('known-down.test', { rank: 30, fill: '#101010', down: true });
  const catalog = testEnv.CATALOG.getByName('catalog');
  await crawl(queued);
  expect((await catalog.snapshot()).run).toMatchObject({ processed: 9, kept: 0, failed: 1 });
  const iconOf = async (domain: string) =>
    ((await catalog.getSite(domain)) as SiteInfo | null)?.history[0]?.icon;
  const before = await iconOf('known3.test');

  // The list grows; meanwhile a known site changes its icon and a failed one comes back.
  for (let n = 0; n < 5; n++) sites.set(`fresh${n}.test`, { rank: 40, fill: colour(950 + n) });
  sites.get('known3.test')!.fill = '#abcdef';
  sites.get('known-down.test')!.down = false;
  const fetched = vi.fn(fakeFetch);
  vi.stubGlobal('fetch', fetched);
  const run = await catalog.startRun(5000, false, false, false, true);
  await drain(queued);
  await drain(queued);
  expect((await catalog.snapshot()).run).toMatchObject({
    id: run.id,
    state: 'published',
    processed: 14,
    kept: 9,
    updated: 5,
    failed: 0,
  });
  // Only the newcomers were asked for anything.
  const asked = new Set(
    fetched.mock.calls
      .map(([input]) => new URL(input instanceof Request ? input.url : String(input)).host)
      .filter((host) => host.endsWith('.test')),
  );
  expect([...asked].sort()).toEqual([0, 1, 2, 3, 4].map((n) => `fresh${n}.test`));
  // Known sites are on the map as they were: the old icon, and no icon for the failed one.
  expect(await iconOf('known3.test')).toBe(before);
  expect(await iconOf('known-down.test')).toBeUndefined();
  const map = (await catalog.getMap()) as MapInfo;
  const onMap = (await Promise.all(map.tiles.map((tile) => tileHosts(tile.sig)))).flat();
  expect(onMap).toEqual(expect.arrayContaining(['known3.test', 'fresh0.test', 'fresh4.test']));
  expect(onMap).not.toContain('known-down.test');

  // An ordinary crawl afterwards sees the changes.
  await crawl(queued);
  expect(((await catalog.getSite('known3.test')) as SiteInfo).history).toHaveLength(2);
  expect(await iconOf('known-down.test')).toBeDefined();
});
