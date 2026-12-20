import { DurableObject } from 'cloudflare:workers';
import { mapConcurrent } from './concurrent';
import {
  FAILURE_COUNT_SECONDS,
  FETCH_CONCURRENCY,
  FILTER_REASONS,
  ICON_BYTES,
  ICONS_PER_TILE,
} from './constants';
import { hostOf } from './crux';
import { hash64, hex64 } from './hash';
import type {
  LostSites,
  CellDetails,
  CrawlResult,
  Env,
  SiteInfo,
  MapInfo,
  PrevState,
  RunInfo,
  RunRecord,
  RunState,
  RunStats,
  SearchResult,
  Snapshot,
  TileEntry,
  TileRef,
  WorkMessage,
} from './types';

/** A run that reports nothing for this long is pushed along or failed by the alarm. */
const STALL_MS = 20 * 60 * 1000;
/** Work per alarm tick while building; keeps each tick's memory and CPU small. */
const ASSIGN_PER_STEP = 20_000;
const EMIT_PER_STEP = 200;
/** Taken cells read at a time while looking for free ones. */
const FREE_SCAN = 5000;
const MAX_BUILD_ATTEMPTS = 3;
/** Bump to re-render every tile after changing how tiles are drawn. */
const TILE_FORMAT = 'v1';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS origins (
  domain TEXT PRIMARY KEY,
  origin TEXT NOT NULL,
  rank INTEGER NOT NULL,
  run INTEGER NOT NULL,
  status TEXT NOT NULL,
  http_status INTEGER,
  error TEXT,
  icon TEXT,
  hue INTEGER,
  shuffle INTEGER,
  source_hash TEXT,
  icon_url TEXT,
  etag TEXT,
  last_modified TEXT,
  fail_count INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER,
  changed_at INTEGER,
  title TEXT,
  preview TEXT,
  slot_tile INTEGER,
  slot_cell INTEGER
) WITHOUT ROWID;
CREATE UNIQUE INDEX IF NOT EXISTS origins_slot ON origins (slot_tile, slot_cell) WHERE slot_tile IS NOT NULL;
-- No longer used: tiles once had ids of their own here. Rows left in it mark slots made that way.
CREATE TABLE IF NOT EXISTS map_tiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bucket INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS map_tiles_order ON map_tiles (bucket, id);
CREATE TABLE IF NOT EXISTS history (
  domain TEXT NOT NULL,
  icon TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  hue INTEGER NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  PRIMARY KEY (domain, icon)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  state TEXT NOT NULL,
  lim INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  progress_at INTEGER NOT NULL,
  total INTEGER,
  processed INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL DEFAULT 0,
  unchanged INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  filtered INTEGER NOT NULL DEFAULT 0,
  tiles_total INTEGER NOT NULL DEFAULT 0,
  tiles_ready INTEGER NOT NULL DEFAULT 0,
  layout_done INTEGER NOT NULL DEFAULT 0,
  cursor TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  stats TEXT,
  relayout INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS tiles (
  run INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  sig TEXT NOT NULL,
  n INTEGER NOT NULL,
  ready INTEGER NOT NULL DEFAULT 0,
  tile_id INTEGER NOT NULL,
  dsig TEXT NOT NULL,
  PRIMARY KEY (run, idx)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS tiles_sig ON tiles (sig);
CREATE INDEX IF NOT EXISTS tiles_dsig ON tiles (dsig);
CREATE INDEX IF NOT EXISTS tiles_tile ON tiles (tile_id, run);
-- The normalised 32x32 pixels of every icon, beside the sites that use them, so a tile's
-- hundred icons come back in one call. Keyed by the hash of the pixels: sites share rows.
CREATE TABLE IF NOT EXISTS icons (
  icon TEXT PRIMARY KEY,
  rgba BLOB NOT NULL
) WITHOUT ROWID;
`;

/** Columns added after the first deploy; each fails harmlessly where it already exists. */
const ADDED_COLUMNS = [
  'ALTER TABLE origins ADD COLUMN shuffle INTEGER',
  'ALTER TABLE runs ADD COLUMN relayout INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE runs ADD COLUMN filtered INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE origins ADD COLUMN family_checked_at INTEGER',
  'ALTER TABLE runs ADD COLUMN unchecked INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE runs ADD COLUMN crawl_started_at INTEGER',
  'ALTER TABLE runs ADD COLUMN build_started_at INTEGER',
  'ALTER TABLE runs ADD COLUMN layout_done_at INTEGER',
  'ALTER TABLE runs ADD COLUMN kept INTEGER NOT NULL DEFAULT 0',
];

/**
 * Indexes on those columns. New sites are placed in a fixed, mixed-up order within their
 * rank bucket (`shuffle`, a hash of the domain), so a tile is not a block of one colour.
 * `hue` is kept for colour-sorted maps later.
 */
const INDEXES = `
DROP INDEX IF EXISTS origins_unplaced;
CREATE INDEX IF NOT EXISTS origins_unplaced_mixed ON origins (run, rank, shuffle, domain)
  WHERE icon IS NOT NULL AND slot_tile IS NULL;
CREATE INDEX IF NOT EXISTS origins_unshuffled ON origins (domain)
  WHERE icon IS NOT NULL AND shuffle IS NULL;
CREATE INDEX IF NOT EXISTS history_icon ON history (icon);
`;

interface RunRow {
  id: number;
  state: RunState;
  lim: number;
  started_at: number;
  finished_at: number | null;
  crawl_started_at: number | null;
  build_started_at: number | null;
  layout_done_at: number | null;
  progress_at: number;
  total: number | null;
  processed: number;
  updated: number;
  unchanged: number;
  failed: number;
  skipped: number;
  tiles_total: number;
  tiles_ready: number;
  layout_done: number;
  relayout: number;
  filtered: number;
  unchecked: number;
  kept: number;
  cursor: string | null;
  attempts: number;
  note: string | null;
  stats: string | null;
}

interface BuildCursor {
  phase: 'release' | 'assign' | 'emit';
  /** Each rank bucket's stretch of cells for this map: `start` up to, not including, `end`. */
  runs: { rank: number; start: number; end: number }[];
  /** Per bucket, the cell from which free cells are still to be looked for. */
  from: Record<string, number>;
  /** The next tile to emit; tiles are numbered in map order. */
  idx: number;
}

/** For INSERT … ON CONFLICT: binds (title, preview) as the last values, then page-was-read twice. */
const PAGE_ON_CONFLICT = `
               title = CASE WHEN ? THEN excluded.title ELSE origins.title END,
               preview = CASE WHEN ? THEN excluded.preview ELSE origins.preview END,`;
/** For UPDATE: binds (page-was-read, title, page-was-read, preview). */
const PAGE_SET =
  'title = CASE WHEN ? THEN ? ELSE title END, preview = CASE WHEN ? THEN ? ELSE preview END';

const now = () => Math.floor(Date.now() / 1000);

function toInfo(row: RunRow): RunInfo {
  return {
    id: row.id,
    state: row.state,
    limit: row.lim,
    started_at: row.started_at,
    finished_at: row.finished_at,
    crawl_started_at: row.crawl_started_at,
    build_started_at: row.build_started_at,
    layout_done_at: row.layout_done_at,
    total: row.total,
    processed: row.processed,
    updated: row.updated,
    unchanged: row.unchanged,
    failed: row.failed,
    skipped: row.skipped,
    filtered: row.filtered,
    unchecked: row.unchecked,
    kept: row.kept,
    tiles_total: row.tiles_total,
    tiles_ready: row.tiles_ready,
    note: row.note,
  };
}

/**
 * The single source of truth: every domain's icon and crawl state, the state of each
 * monthly run, and the tile layout of the published map. Crawling and rendering happen in
 * stateless queue consumers; this object only takes short, batched reads and writes, so
 * it is awake (and billed) for a tiny fraction of a run.
 */
export class Catalog extends DurableObject<Env> {
  #sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#sql = ctx.storage.sql;
    this.#sql.exec(SCHEMA);
    for (const statement of ADDED_COLUMNS) {
      try {
        this.#sql.exec(statement);
      } catch {
        // the column is already there
      }
    }
    this.#sql.exec(INDEXES);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  #one<T>(query: string, ...bindings: unknown[]): T | undefined {
    return this.#sql.exec(query, ...bindings).toArray()[0] as T | undefined;
  }

  #all<T>(query: string, ...bindings: unknown[]): T[] {
    return this.#sql.exec(query, ...bindings).toArray() as T[];
  }

  #run(id: number): RunRow | undefined {
    return this.#one<RunRow>('SELECT * FROM runs WHERE id = ?', id);
  }

  #newestRun(): RunRow | undefined {
    return this.#one<RunRow>('SELECT * FROM runs ORDER BY id DESC LIMIT 1');
  }

  #publishedRun(): RunRow | undefined {
    return this.#one<RunRow>(
      "SELECT * FROM runs WHERE state = 'published' ORDER BY id DESC LIMIT 1",
    );
  }

  async #enqueue(messages: WorkMessage[], perBatch: number): Promise<void> {
    for (let i = 0; i < messages.length; i += perBatch) {
      await this.env.QUEUE.sendBatch(messages.slice(i, i + perBatch).map((body) => ({ body })));
    }
  }

  // ---- Run lifecycle ----------------------------------------------------------------

  /** Starts a crawl of the top `limit` origins, or returns the run already in progress. */
  /**
   * `relayout` gives every site a new place when this run builds its map, instead of
   * keeping the places sites already have. Every tile is then rendered again.
   * `onlyNew` fetches only sites the catalog has never seen; the rest of the list keeps
   * what the catalog holds and goes on the map as it is.
   * `retry` forgets past failures, so sites being skipped after repeated failures are
   * tried again in this run.
   */
  async startRun(
    limit: number,
    force = false,
    relayout = false,
    retry = false,
    onlyNew = false,
  ): Promise<RunInfo> {
    const newest = this.#newestRun();
    if (newest && newest.state !== 'published' && newest.state !== 'failed') {
      if (!force) return toInfo(newest);
      this.#fail(newest.id, 'superseded by a newer run');
    }
    if (retry) this.#sql.exec('UPDATE origins SET fail_count = 0 WHERE fail_count > 0');
    const time = now();
    const row = this.#one<{ id: number }>(
      "INSERT INTO runs (state, lim, started_at, progress_at, relayout) VALUES ('ingesting', ?, ?, ?, ?) RETURNING id",
      limit,
      time,
      time,
      relayout ? 1 : 0,
    )!;
    await this.env.QUEUE.send({ type: 'ingest', run: row.id, limit, ...(onlyNew && { onlyNew }) });
    await this.ctx.storage.setAlarm(Date.now() + STALL_MS);
    this.#broadcast();
    return toInfo(this.#run(row.id)!);
  }

  /**
   * Builds a new map of the top `limit` sites from what the catalog already holds, without
   * crawling: every site in those rank buckets that has an icon, as its last crawl left it.
   * `force` and `relayout` mean what they do for `startRun`.
   */
  async rebuildMap(limit: number, force = false, relayout = false): Promise<RunInfo> {
    const newest = this.#newestRun();
    if (newest && newest.state !== 'published' && newest.state !== 'failed') {
      if (!force) return toInfo(newest);
      this.#fail(newest.id, 'superseded by a newer run');
    }
    const time = now();
    const { id } = this.#one<{ id: number }>(
      `INSERT INTO runs (state, lim, started_at, crawl_started_at, progress_at, relayout, total, note)
       VALUES ('building', ?, ?, ?, ?, ?, 0, ?) RETURNING id`,
      limit,
      time,
      time,
      time,
      relayout ? 1 : 0,
      'map rebuilt from the icons already collected; no site was crawled',
    )!;
    // The map is built from the sites that belong to its run.
    this.#sql.exec('UPDATE origins SET run = ? WHERE rank <= ?', id, limit);
    await this.#startBuild(id);
    this.#broadcast();
    return toInfo(this.#run(id)!);
  }

  /**
   * Stops the crawl in progress, if there is one, without starting another. The published
   * map stays as it is. Work already queued for the crawl finds it stopped and does nothing.
   */
  async cancelRun(): Promise<boolean> {
    const newest = this.#newestRun();
    if (!newest || newest.state === 'published' || newest.state === 'failed') return false;
    this.#fail(newest.id, 'cancelled');
    await this.ctx.storage.deleteAlarm();
    return true;
  }

  /** Called once the whole list has been queued: `total` sites are on their way. */
  async ingestDone(runId: number, total: number): Promise<void> {
    const run = this.#run(runId);
    if (!run || run.state !== 'ingesting') return;
    this.#sql.exec(
      "UPDATE runs SET state = 'crawling', total = ?, crawl_started_at = ?, progress_at = ? WHERE id = ?",
      total,
      now(),
      now(),
      runId,
    );
    await this.#maybeFinishCrawl(runId);
    this.#broadcast();
  }

  #fail(runId: number, note: string): void {
    this.#sql.exec(
      "UPDATE runs SET state = 'failed', finished_at = ?, note = ? WHERE id = ?",
      now(),
      note,
      runId,
    );
    this.#broadcast();
  }

  async #maybeFinishCrawl(runId: number): Promise<void> {
    const run = this.#run(runId)!;
    if (run.state === 'crawling' && run.total !== null && run.processed >= run.total)
      await this.#startBuild(runId);
  }

  async #startBuild(runId: number): Promise<void> {
    this.#sql.exec(
      `UPDATE runs SET state = 'building', layout_done = 0, cursor = NULL, tiles_total = 0, tiles_ready = 0,
         build_started_at = COALESCE(build_started_at, ?), layout_done_at = NULL, progress_at = ?
       WHERE id = ?`,
      now(),
      now(),
      runId,
    );
    await this.ctx.storage.setAlarm(Date.now());
  }

  // ---- Crawl state ------------------------------------------------------------------

  getStates(domains: string[]): PrevState[] {
    if (domains.length === 0) return [];
    const marks = domains.map(() => '?').join(',');
    const states = this.#all<PrevState>(
      `SELECT domain, icon, source_hash, icon_url, etag, last_modified, fail_count, checked_at,
              family_checked_at, (status = 'filtered' AND error = ?) AS family_refused
         FROM origins WHERE domain IN (${marks})`,
      FILTER_REASONS.dns,
      ...domains,
    );
    const byDomain = new Map(states.map((state) => [state.domain, state]));
    for (const state of states) state.known = [];
    const known = this.#all<{ domain: string; icon: string; fingerprint: string; hue: number }>(
      `SELECT domain, icon, fingerprint, hue FROM history WHERE domain IN (${marks})`,
      ...domains,
    );
    for (const { domain, ...entry } of known) byDomain.get(domain)?.known.push(entry);
    return states;
  }

  /**
   * What the popover shows for a site: its title, its preview image URL, and every distinct
   * icon it has had with the date each was introduced, oldest first. An icon that comes
   * back (sites that rotate between a few files) keeps its entry instead of adding one.
   */
  getSite(domain: string): SiteInfo | null {
    const origin = this.#one<{
      icon: string | null;
      checked_at: number | null;
      title: string | null;
      preview: string | null;
    }>('SELECT icon, checked_at, title, preview FROM origins WHERE domain = ?', domain);
    if (!origin) return null;
    const history = this.#all<{ icon: string; first_seen: number; last_seen: number }>(
      'SELECT icon, first_seen, last_seen FROM history WHERE domain = ? ORDER BY first_seen, icon',
      domain,
    ).map((entry) => {
      const current = entry.icon === origin.icon;
      // The current icon's row is not rewritten on every crawl; it was last seen at the last check.
      return {
        ...entry,
        last_seen: current ? (origin.checked_at ?? entry.last_seen) : entry.last_seen,
        current,
      };
    });
    return { title: origin.title, preview: origin.preview, history };
  }

  async saveResults(runId: number, results: CrawlResult[]): Promise<void> {
    const run = this.#run(runId);
    if (!run || run.state === 'failed' || run.state === 'published') return;
    this.putIcons(
      results.flatMap((r) => (r.icon && r.rgba ? [[r.icon, r.rgba] as [string, Uint8Array]] : [])),
    );
    const time = now();
    const counts = {
      updated: 0,
      unchanged: 0,
      failed: 0,
      skipped: 0,
      filtered: 0,
      unchecked: 0,
      kept: 0,
    };
    const dropped: string[] = []; // icons of adult sites, to delete if no other site has them
    for (const r of results) {
      // Title and preview are replaced only when the home page was actually read this time.
      const pageValues = [
        r.page?.title ?? null,
        r.page?.preview ?? null,
        r.page ? 1 : 0,
        r.page ? 1 : 0,
      ];
      const pageUpdate = [
        r.page ? 1 : 0,
        r.page?.title ?? null,
        r.page ? 1 : 0,
        r.page?.preview ?? null,
      ];
      switch (r.status) {
        case 'updated':
          counts.updated++;
          if (r.changed) {
            // Close the outgoing icon's period, then open (or reopen) the incoming one's.
            this.#sql.exec(
              `UPDATE history SET last_seen = COALESCE((SELECT checked_at FROM origins WHERE domain = ?1), last_seen)
                WHERE domain = ?1 AND icon = (SELECT icon FROM origins WHERE domain = ?1)`,
              r.domain,
            );
          }
          this.#sql.exec(
            `INSERT INTO history (domain, icon, fingerprint, hue, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (domain, icon) DO UPDATE SET last_seen = excluded.last_seen`,
            r.domain,
            r.icon!,
            r.fingerprint ?? '',
            r.hue ?? 0,
            time,
            time,
          );
          this.#sql.exec(
            `INSERT INTO origins (domain, origin, rank, run, status, http_status, icon, hue, source_hash,
               icon_url, etag, last_modified, fail_count, checked_at, changed_at, title, preview)
             VALUES (?, ?, ?, ?, 'updated', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
             ON CONFLICT (domain) DO UPDATE SET ${PAGE_ON_CONFLICT}
               origin = excluded.origin, rank = excluded.rank, run = excluded.run, status = excluded.status,
               http_status = excluded.http_status, error = NULL, icon = excluded.icon, hue = excluded.hue,
               source_hash = excluded.source_hash, icon_url = excluded.icon_url, etag = excluded.etag,
               last_modified = excluded.last_modified, fail_count = 0, checked_at = excluded.checked_at,
               changed_at = CASE WHEN origins.icon IS excluded.icon THEN origins.changed_at ELSE excluded.changed_at END`,
            r.domain,
            r.origin,
            r.rank,
            runId,
            r.http_status ?? null,
            r.icon!,
            r.hue ?? 0,
            r.source_hash ?? null,
            r.icon_url ?? null,
            r.etag ?? null,
            r.last_modified ?? null,
            time,
            time,
            ...pageValues,
          );
          break;
        case 'unchanged':
          counts.unchanged++;
          this.#sql.exec(
            `UPDATE origins SET origin = ?, rank = ?, run = ?, status = 'unchanged', http_status = ?, error = NULL,
               fail_count = 0, checked_at = ?, source_hash = COALESCE(?, source_hash), icon_url = ?, etag = ?,
               last_modified = ?, ${PAGE_SET} WHERE domain = ?`,
            r.origin,
            r.rank,
            runId,
            r.http_status ?? null,
            time,
            r.source_hash ?? null,
            r.icon_url ?? null,
            r.etag ?? null,
            r.last_modified ?? null,
            ...pageUpdate,
            r.domain,
          );
          break;
        case 'not_modified':
          counts.unchanged++;
          this.#sql.exec(
            `UPDATE origins SET origin = ?, rank = ?, run = ?, status = 'not_modified', http_status = 304,
               error = NULL, fail_count = 0, checked_at = ?, ${PAGE_SET} WHERE domain = ?`,
            r.origin,
            r.rank,
            runId,
            time,
            ...pageUpdate,
            r.domain,
          );
          break;
        case 'failed':
          counts.failed++;
          this.#sql.exec(
            `INSERT INTO origins (domain, origin, rank, run, status, http_status, error, fail_count, checked_at,
               title, preview)
             VALUES (?, ?, ?, ?, 'failed', ?, ?, 1, ?, ?, ?)
             ON CONFLICT (domain) DO UPDATE SET ${PAGE_ON_CONFLICT}
               origin = excluded.origin, rank = excluded.rank, run = excluded.run, status = 'failed',
               http_status = excluded.http_status, error = excluded.error,
               fail_count = origins.fail_count + (CASE WHEN origins.fail_count = 0
                 OR origins.checked_at IS NULL
                 OR excluded.checked_at - origins.checked_at >= ${FAILURE_COUNT_SECONDS}
                 THEN 1 ELSE 0 END),
               checked_at = excluded.checked_at`,
            r.domain,
            r.origin,
            r.rank,
            runId,
            r.http_status ?? null,
            r.error ?? 'unknown',
            time,
            ...pageValues,
          );
          break;
        case 'filtered': {
          counts.filtered++;
          // An adult site: nothing about it is kept except that it was left out, and why.
          // With no icon it loses its place on the map when the map is next built.
          dropped.push(
            ...this.#all<{ icon: string }>(
              'SELECT icon FROM history WHERE domain = ?',
              r.domain,
            ).map((row) => row.icon),
          );
          this.#sql.exec('DELETE FROM history WHERE domain = ?', r.domain);
          this.#sql.exec(
            `INSERT INTO origins (domain, origin, rank, run, status, error, checked_at)
             VALUES (?, ?, ?, ?, 'filtered', ?, ?)
             ON CONFLICT (domain) DO UPDATE SET
               origin = excluded.origin, rank = excluded.rank, run = excluded.run, status = 'filtered',
               http_status = NULL, error = excluded.error, icon = NULL, hue = NULL, source_hash = NULL,
               icon_url = NULL, etag = NULL, last_modified = NULL, fail_count = 0,
               checked_at = excluded.checked_at, changed_at = NULL, title = NULL, preview = NULL`,
            r.domain,
            r.origin,
            r.rank,
            runId,
            r.error ?? 'adult',
            time,
          );
          break;
        }
        case 'skipped':
          counts.skipped++;
          // Still listed this month, so any icon we already hold stays on the map.
          this.#sql.exec(
            "UPDATE origins SET origin = ?, rank = ?, run = ?, status = 'skipped' WHERE domain = ?",
            r.origin,
            r.rank,
            runId,
            r.domain,
          );
          break;
        case 'kept':
          counts.kept++;
          // Known already and not fetched: it joins this run with everything as it was.
          this.#sql.exec(
            'UPDATE origins SET origin = ?, rank = ?, run = ? WHERE domain = ?',
            r.origin,
            r.rank,
            runId,
            r.domain,
          );
          break;
      }
    }
    for (const r of results) {
      // Remember that the family filter answered, so it is not asked again for a while.
      if (r.family === 'failed') counts.unchecked++;
      else if (r.family === 'answered')
        this.#sql.exec('UPDATE origins SET family_checked_at = ? WHERE domain = ?', time, r.domain);
    }
    const unused = [...new Set(dropped)].filter(
      (icon) => !this.#one('SELECT 1 FROM history WHERE icon = ? LIMIT 1', icon),
    );
    for (const icon of unused) this.#sql.exec('DELETE FROM icons WHERE icon = ?', icon);
    if (run.state === 'building') return; // late arrivals: stored, but the count is closed
    this.#sql.exec(
      `UPDATE runs SET processed = processed + ?, updated = updated + ?, unchanged = unchanged + ?,
         failed = failed + ?, skipped = skipped + ?, filtered = filtered + ?,
         unchecked = unchecked + ?, kept = kept + ?, progress_at = ?
       WHERE id = ?`,
      results.length,
      counts.updated,
      counts.unchanged,
      counts.failed,
      counts.skipped,
      counts.filtered,
      counts.unchecked,
      counts.kept,
      time,
      runId,
    );
    await this.#maybeFinishCrawl(runId);
    this.#broadcast();
  }

  // ---- Icon pixels ------------------------------------------------------------------

  /** Stores icons the catalog does not hold yet. */
  putIcons(icons: [icon: string, rgba: Uint8Array][]): void {
    for (const [icon, rgba] of icons) {
      if (rgba.byteLength !== ICON_BYTES) continue;
      this.#sql.exec(
        'INSERT INTO icons (icon, rgba) VALUES (?, ?) ON CONFLICT DO NOTHING',
        icon,
        // A copy: the bytes may be a view into a larger buffer.
        rgba.slice().buffer,
      );
    }
  }

  /** The pixels of each icon asked for, in the same order; null for one not held. */
  getIcons(icons: (string | null)[]): (Uint8Array | null)[] {
    return icons.map((icon) => {
      if (!icon) return null;
      const row = this.#one<{ rgba: ArrayBuffer }>('SELECT rgba FROM icons WHERE icon = ?', icon);
      return row ? new Uint8Array(row.rgba) : null;
    });
  }

  // ---- Map layout -------------------------------------------------------------------
  //
  // The map is one long line of cells, 100 to a tile, tiles in map order. Each CrUX rank
  // bucket has one unbroken stretch of that line, as long as the number of its sites that
  // have an icon, so the top sites come first and every cell but the last tile's is used.
  //
  // A site's slot is (slot_tile, slot_cell): the tile's number in map order and the cell in
  // it. A site keeps its slot for as long as that cell is inside its bucket's stretch. The
  // stretches shift a little from crawl to crawl as buckets grow and shrink; the few sites
  // left outside their stretch, and all newcomers, fill the cells that are free.

  async #buildStep(run: RunRow): Promise<void> {
    const cursor: BuildCursor = run.cursor
      ? JSON.parse(run.cursor)
      : { phase: 'release', runs: [], from: {}, idx: 0 };
    let done = false;
    if (cursor.phase === 'release') {
      cursor.runs = this.#releaseSlots(run.id, run.relayout === 1);
      cursor.phase = 'assign';
    } else if (cursor.phase === 'assign') {
      if (this.#assignSlots(run.id, cursor) === 0) cursor.phase = 'emit';
    } else {
      done = await this.#emitTiles(run.id, cursor);
    }
    if (done) this.#sql.exec('DELETE FROM tiles WHERE run = ? AND idx >= ?', run.id, cursor.idx);
    this.#sql.exec(
      `UPDATE runs SET cursor = ?, layout_done = ?, layout_done_at = ?, tiles_total = ?, progress_at = ?,
         tiles_ready = (SELECT COUNT(*) FROM tiles WHERE run = ? AND idx < ? AND ready = 1) WHERE id = ?`,
      JSON.stringify(cursor),
      done ? 1 : 0,
      done ? now() : null,
      cursor.idx,
      now(),
      run.id,
      cursor.idx,
      run.id,
    );
    if (!done) {
      await this.ctx.storage.setAlarm(Date.now());
    } else if (cursor.idx === 0) {
      this.#fail(run.id, 'no icons to lay out');
    } else {
      await this.ctx.storage.setAlarm(Date.now() + STALL_MS);
      await this.#maybePublish(run.id);
    }
    this.#broadcast();
  }

  /**
   * Works out each bucket's stretch of cells for this map and frees the slot of every site
   * that is not inside its own: sites that left the list or lost their icon, sites that
   * changed bucket, and the few a shifted boundary left outside. Returns the stretches.
   */
  #releaseSlots(runId: number, everything: boolean): BuildCursor['runs'] {
    // Slots made before buckets shared tiles name a tile by an id, not by its place on the
    // map, so they cannot be carried over: the first map under this scheme starts afresh.
    const legacy = this.#one('SELECT 1 FROM map_tiles LIMIT 1') !== undefined;
    if (legacy) this.#sql.exec('DELETE FROM map_tiles');
    if (everything) {
      // A new place means a new turn in the mixed order too: handing the freed cells out
      // in the old order would put every site back where it was.
      this.#sql.exec('UPDATE origins SET shuffle = random() WHERE icon IS NOT NULL');
    }
    if (everything || legacy) {
      // Every place is freed, including those of sites that have just lost their icon.
      this.#sql.exec(
        'UPDATE origins SET slot_tile = NULL, slot_cell = NULL WHERE slot_tile IS NOT NULL',
      );
    } else {
      this.#sql.exec(
        `UPDATE origins SET slot_tile = NULL, slot_cell = NULL
          WHERE slot_tile IS NOT NULL AND (run <> ? OR icon IS NULL)`,
        runId,
      );
    }
    const runs: BuildCursor['runs'] = [];
    let start = 0;
    for (const { rank, n } of this.#all<{ rank: number; n: number }>(
      'SELECT rank, COUNT(*) AS n FROM origins WHERE run = ? AND icon IS NOT NULL GROUP BY rank ORDER BY rank',
      runId,
    )) {
      runs.push({ rank, start, end: start + n });
      this.#sql.exec(
        `UPDATE origins SET slot_tile = NULL, slot_cell = NULL
          WHERE run = ? AND rank = ? AND slot_tile IS NOT NULL
            AND (slot_tile * ${ICONS_PER_TILE} + slot_cell < ? OR slot_tile * ${ICONS_PER_TILE} + slot_cell >= ?)`,
        runId,
        rank,
        start,
        start + n,
      );
      start += n;
    }
    return runs;
  }

  /** The next `count` free cells of a stretch, lowest first, looking from `from` onward. */
  #freeCells(from: number, end: number, count: number): number[] {
    const free: number[] = [];
    let next = from;
    while (free.length < count && next < end) {
      // Taken cells from `next` on, in order; the gaps between them are free.
      const taken = this.#all<{ cell: number }>(
        `SELECT slot_tile * ${ICONS_PER_TILE} + slot_cell AS cell FROM origins
          WHERE (slot_tile, slot_cell) >= (?, ?) AND slot_tile IS NOT NULL
          ORDER BY slot_tile, slot_cell LIMIT ?`,
        Math.floor(next / ICONS_PER_TILE),
        next % ICONS_PER_TILE,
        FREE_SCAN,
      );
      for (const { cell } of taken) {
        for (; next < Math.min(cell, end) && free.length < count; next++) free.push(next);
        if (free.length === count || cell >= end) return free;
        next = cell + 1;
      }
      if (taken.length < FREE_SCAN) {
        for (; next < end && free.length < count; next++) free.push(next);
      }
    }
    return free;
  }

  /**
   * Gives a slot to the next batch of sites that have an icon but no place: the free cells
   * of their bucket's stretch, lowest first. Sites are taken in a fixed mixed-up order, so
   * a tile is not a block of one colour. Returns how many were placed.
   */
  #assignSlots(runId: number, cursor: BuildCursor): number {
    // First give sites that have none their place in the mixed order.
    const unshuffled = this.#all<{ domain: string }>(
      'SELECT domain FROM origins WHERE icon IS NOT NULL AND shuffle IS NULL LIMIT ?',
      ASSIGN_PER_STEP,
    );
    for (const { domain } of unshuffled) {
      this.#sql.exec('UPDATE origins SET shuffle = ? WHERE domain = ?', hash64(domain)[0], domain);
    }
    if (unshuffled.length > 0) return unshuffled.length;

    const rows = this.#all<{ domain: string; rank: number }>(
      `SELECT domain, rank FROM origins
        WHERE run = ? AND icon IS NOT NULL AND slot_tile IS NULL
        ORDER BY run, rank, shuffle, domain LIMIT ?`,
      runId,
      ASSIGN_PER_STEP,
    );
    for (let i = 0; i < rows.length;) {
      const rank = rows[i].rank;
      let j = i;
      while (j < rows.length && rows[j].rank === rank) j++;
      const stretch = cursor.runs.find((run) => run.rank === rank);
      if (!stretch) throw new Error(`no stretch of cells for rank ${rank}`);
      const cells = this.#freeCells(cursor.from[rank] ?? stretch.start, stretch.end, j - i);
      if (cells.length < j - i) throw new Error(`rank ${rank} has more sites than free cells`);
      for (let k = 0; k < cells.length; k++) {
        this.#sql.exec(
          'UPDATE origins SET slot_tile = ?, slot_cell = ? WHERE domain = ?',
          Math.floor(cells[k] / ICONS_PER_TILE),
          cells[k] % ICONS_PER_TILE,
          rows[i + k].domain,
        );
      }
      cursor.from[rank] = cells[cells.length - 1] + 1;
      i = j;
    }
    return rows.length;
  }

  /**
   * Walks the next slice of tiles in map order, records each one's signature, and queues a
   * render for any whose contents have never been rendered. Returns true at the end.
   */
  async #emitTiles(runId: number, cursor: BuildCursor): Promise<boolean> {
    const total = Math.ceil((cursor.runs.at(-1)?.end ?? 0) / ICONS_PER_TILE);
    const last = Math.min(cursor.idx + EMIT_PER_STEP, total);
    const messages: WorkMessage[] = [];
    const uploads: { key: string; body: string }[] = [];
    const rowsToInsert: (string | number)[][] = [];
    for (; cursor.idx < last; cursor.idx++) {
      const tile = { id: cursor.idx };
      const rows = this.#all<{
        cell: number;
        domain: string;
        origin: string;
        icon: string;
        title: string | null;
        preview: string | null;
      }>(
        'SELECT slot_cell AS cell, domain, origin, icon, title, preview FROM origins WHERE slot_tile = ?',
        tile.id,
      );
      const history = new Map<string, [string, number, number][]>();
      for (const h of this.#all<{
        domain: string;
        icon: string;
        first_seen: number;
        last_seen: number;
      }>(
        `SELECT history.domain, history.icon, history.first_seen, history.last_seen
           FROM history JOIN origins ON origins.domain = history.domain
          WHERE origins.slot_tile = ? ORDER BY history.first_seen, history.icon`,
        tile.id,
      )) {
        if (!history.has(h.domain)) history.set(h.domain, []);
        history.get(h.domain)!.push([h.icon, h.first_seen, h.last_seen]);
      }
      const entries: (TileEntry | null)[] = new Array(ICONS_PER_TILE).fill(null);
      const details: (CellDetails | null)[] = new Array(ICONS_PER_TILE).fill(null);
      for (const row of rows) {
        entries[row.cell] = [hostOf(row.origin), row.icon];
        // The icon in use has no end date, so an unchanged site gives an unchanged file.
        const icons = (history.get(row.domain) ?? []).map(
          ([icon, first, last]): [string, number, number | null] => [
            icon,
            first,
            icon === row.icon ? null : last,
          ],
        );
        details[row.cell] = [row.title, row.preview, icons];
      }
      const sig = hex64(TILE_FORMAT + JSON.stringify(entries));
      const detailsJson = JSON.stringify(details);
      const dsig = hex64(TILE_FORMAT + detailsJson);
      const ready = this.#one('SELECT 1 FROM tiles WHERE sig = ? AND ready = 1 LIMIT 1', sig)
        ? 1
        : 0;
      if (!this.#one('SELECT 1 FROM tiles WHERE dsig = ? LIMIT 1', dsig)) {
        uploads.push({ key: `details/${dsig}.json`, body: detailsJson });
      }
      rowsToInsert.push([runId, cursor.idx, sig, rows.length, ready, tile.id, dsig]);
      if (!ready) messages.push({ type: 'tile', run: runId, idx: cursor.idx, sig, entries });
    }
    // Details are small and change rarely, so they are written here, not queued. A tile's
    // row is recorded only once its details file exists.
    await mapConcurrent(uploads, FETCH_CONCURRENCY, ({ key, body }) =>
      this.env.BUCKET.put(key, body, {
        httpMetadata: {
          contentType: 'application/json',
          cacheControl: 'public, max-age=31536000, immutable',
        },
      }),
    );
    for (const row of rowsToInsert) {
      this.#sql.exec(
        'INSERT OR REPLACE INTO tiles (run, idx, sig, n, ready, tile_id, dsig) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ...row,
      );
    }
    await this.#enqueue(messages, 20);
    return cursor.idx >= total;
  }

  async tileDone(runId: number, idx: number): Promise<void> {
    const changed = this.#all(
      'UPDATE tiles SET ready = 1 WHERE run = ? AND idx = ? AND ready = 0 RETURNING idx',
      runId,
      idx,
    );
    if (changed.length === 0) return;
    this.#sql.exec(
      'UPDATE runs SET tiles_ready = tiles_ready + 1, progress_at = ? WHERE id = ?',
      now(),
      runId,
    );
    await this.#maybePublish(runId);
    this.#broadcast();
  }

  async #maybePublish(runId: number): Promise<void> {
    const run = this.#run(runId)!;
    if (run.state !== 'building' || !run.layout_done || run.tiles_ready < run.tiles_total) return;

    const stats = this.#computeStats(runId);
    this.#sql.exec(
      "UPDATE runs SET state = 'published', finished_at = ?, stats = ? WHERE id = ?",
      now(),
      JSON.stringify(stats),
      runId,
    );
    await this.ctx.storage.deleteAlarm();

    // Keep the tiles of the two newest published maps (pages cached at the edge may still
    // point at the previous one); delete everything older that neither of them uses.
    const kept = this.#all<{ id: number }>(
      "SELECT id FROM runs WHERE state = 'published' ORDER BY id DESC LIMIT 2",
    ).map((row) => row.id);
    const keptList = kept.join(',');
    const stale = this.#all<{ sig: string }>(
      `SELECT DISTINCT sig FROM tiles WHERE run NOT IN (${keptList})
         AND sig NOT IN (SELECT sig FROM tiles WHERE run IN (${keptList}))`,
    );
    const staleDetails = this.#all<{ dsig: string }>(
      `SELECT DISTINCT dsig FROM tiles WHERE run NOT IN (${keptList})
         AND dsig NOT IN (SELECT dsig FROM tiles WHERE run IN (${keptList}))`,
    );
    this.#sql.exec(`DELETE FROM tiles WHERE run NOT IN (${keptList})`);
    // The static page is written last, once everything it points at exists.
    const messages: WorkMessage[] = [{ type: 'og', run: runId }, { type: 'page' }];
    const keys = [
      ...stale.flatMap(({ sig }) => [`tiles/${sig}.avif`, `tiles/${sig}.json`]),
      ...staleDetails.map(({ dsig }) => `details/${dsig}.json`),
    ];
    for (let i = 0; i < keys.length; i += 500)
      messages.push({ type: 'gc', keys: keys.slice(i, i + 500) });
    await this.#enqueue(messages, 10);
  }

  #computeStats(runId: number): RunStats {
    const group = (column: string, extra = '') =>
      this.#all<{ key: string | number | null; count: number }>(
        `SELECT ${column} AS key, COUNT(*) AS count FROM origins WHERE run = ? ${extra} GROUP BY ${column} ORDER BY count DESC`,
        runId,
      );
    const icons = this.#one<{ icons: number; unique_icons: number }>(
      'SELECT COUNT(icon) AS icons, COUNT(DISTINCT icon) AS unique_icons FROM origins WHERE run = ?',
      runId,
    )!;
    return {
      icons: icons.icons,
      unique_icons: icons.unique_icons,
      by_status: Object.fromEntries(group('status').map((row) => [String(row.key), row.count])),
      by_http_status: Object.fromEntries(
        group('http_status', 'AND http_status IS NOT NULL').map((row) => [
          String(row.key),
          row.count,
        ]),
      ),
      top_errors: group('error', "AND status = 'failed'")
        .slice(0, 20)
        .map((row) => ({ error: String(row.key), count: row.count })),
      filtered: group('error', "AND status = 'filtered'").map((row) => ({
        reason: String(row.key),
        count: row.count,
      })),
    };
  }

  /** Watchdog and layout driver. */
  async alarm(): Promise<void> {
    const run = this.#newestRun();
    if (!run || run.state === 'published' || run.state === 'failed') return;
    if (run.state === 'building' && !run.layout_done) return this.#buildStep(run);

    const idleMs = Date.now() - run.progress_at * 1000;
    if (idleMs < STALL_MS) {
      await this.ctx.storage.setAlarm(run.progress_at * 1000 + STALL_MS);
      return;
    }
    if (run.state === 'crawling' && run.processed > 0) {
      // Some batches were lost for good; publish what we have.
      this.#sql.exec(
        'UPDATE runs SET note = ? WHERE id = ?',
        'crawl stalled; built from partial results',
        run.id,
      );
      await this.#startBuild(run.id);
    } else if (run.state === 'building' && run.attempts < MAX_BUILD_ATTEMPTS) {
      // Tiles went missing: lay out again. Tiles that did render are found and reused.
      this.#sql.exec('UPDATE runs SET attempts = attempts + 1 WHERE id = ?', run.id);
      await this.#startBuild(run.id);
    } else {
      this.#fail(run.id, `stalled while ${run.state}`);
    }
    this.#broadcast();
  }

  // ---- Reads for the site -----------------------------------------------------------

  snapshot(): Snapshot {
    const newest = this.#newestRun();
    const published = this.#publishedRun();
    return {
      run: newest ? toInfo(newest) : null,
      published: published
        ? {
            ...toInfo(published),
            stats: published.stats ? (JSON.parse(published.stats) as RunStats) : null,
          }
        : null,
    };
  }

  /**
   * Sites that failed in the newest crawl although an earlier crawl got their icon: how
   * many for each reason, and up to `limit` of the sites for one reason, top-ranked first.
   */
  lostSites(reason: string | null, limit = 500): LostSites {
    const run = this.#newestRun()?.id ?? 0;
    const where = "run = ? AND status = 'failed' AND icon IS NOT NULL";
    return {
      run,
      reasons: this.#all<{ reason: string; count: number }>(
        `SELECT error AS reason, COUNT(*) AS count FROM origins WHERE ${where}
          GROUP BY error ORDER BY count DESC`,
        run,
      ),
      sites:
        reason === null
          ? []
          : this.#all<{ domain: string; origin: string; http_status: number | null }>(
              `SELECT domain, origin, http_status FROM origins WHERE ${where} AND error = ?
                ORDER BY rank, domain LIMIT ?`,
              run,
              reason,
              limit,
            ),
    };
  }

  /** How much storage the catalog's database takes right now, in bytes. */
  databaseSize(): number {
    return this.#sql.databaseSize;
  }

  /** Every crawl ever started, newest first. Runs are never deleted. */
  listRuns(limit = 200): RunRecord[] {
    return this.#all<RunRow>('SELECT * FROM runs ORDER BY id DESC LIMIT ?', limit).map((row) => ({
      ...toInfo(row),
      stats: row.stats ? (JSON.parse(row.stats) as RunStats) : null,
    }));
  }

  getMap(): MapInfo {
    const published = this.#publishedRun();
    if (!published) return { run: null, finished_at: null, icons: 0, tiles: [] };
    const tiles = this.#all<TileRef>(
      'SELECT idx, sig, dsig, n FROM tiles WHERE run = ? ORDER BY idx',
      published.id,
    );
    return {
      run: published.id,
      finished_at: published.finished_at,
      icons: tiles.reduce((sum, tile) => sum + tile.n, 0),
      tiles,
    };
  }

  /**
   * Sites on the published map whose domain starts with `query`: an exact match first, then
   * by rank. Each result says which tile holds the site; the tile's own host list gives the
   * cell, so a result stays right even while the next map is being built.
   */
  search(query: string, limit = 8): SearchResult[] {
    const published = this.#publishedRun();
    const prefix = query
      .trim()
      .toLowerCase()
      .replace(/^[a-z]+:\/\//, '')
      .replace(/^www\./, '')
      .replace(/\/.*$/, '');
    if (!published || !prefix) return [];
    return this.#all<{ domain: string; origin: string; idx: number; sig: string; dsig: string }>(
      `SELECT origins.domain, origins.origin, tiles.idx, tiles.sig, tiles.dsig
         FROM origins JOIN tiles ON tiles.tile_id = origins.slot_tile AND tiles.run = ?
        WHERE origins.domain >= ? AND origins.domain < ?
        ORDER BY origins.domain <> ?, origins.rank, origins.domain LIMIT ?`,
      published.id,
      prefix,
      prefix + '\uffff',
      prefix,
      limit,
    ).map((row) => ({
      domain: row.domain,
      host: hostOf(row.origin),
      idx: row.idx,
      sig: row.sig,
      dsig: row.dsig,
    }));
  }

  /** Icon keys of the top-ranked sites, in map order. */
  topIcons(count: number): string[] {
    const tiles = Math.ceil(count / ICONS_PER_TILE) + 1;
    return this.#all<{ icon: string }>(
      `SELECT icon FROM origins WHERE slot_tile IS NOT NULL AND slot_tile < ?
        ORDER BY slot_tile, slot_cell LIMIT ?`,
      tiles,
      count,
    ).map((row) => row.icon);
  }

  // ---- Live progress over hibernatable WebSockets -----------------------------------

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected a WebSocket', { status: 426 });
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].send(JSON.stringify(this.snapshot()));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  webSocketMessage(): void {
    // Clients only listen; "ping" is answered without waking the object.
  }

  webSocketClose(socket: WebSocket): void {
    try {
      socket.close();
    } catch {}
  }

  #broadcast(): void {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;
    const message = JSON.stringify(this.snapshot());
    for (const socket of sockets) {
      try {
        socket.send(message);
      } catch {}
    }
  }
}
