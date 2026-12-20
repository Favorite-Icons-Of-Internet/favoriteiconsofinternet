import type { Catalog } from './catalog';

export interface Env {
  CATALOG: DurableObjectNamespace<Catalog>;
  BUCKET: R2Bucket;
  QUEUE: Queue<WorkMessage>;
  CRAWL_LIMIT: string;
  CRUX_LIST_URL: string;
  SITE_HOSTNAME: string;
  /** The site's Cloudflare zone, whose edge cache holds the map page. */
  ZONE_ID?: string;
  /** Secret: an API token that may purge that zone's cache. Without it nothing is purged. */
  CACHE_PURGE_TOKEN?: string;
  TILE_BASE_URL: string;
  /** Secret shared with the StartupAPI Worker; proves a request came through it. */
  ORIGIN_SECRET?: string;
  /** System admins: comma-separated StartupAPI user ids. Same list as in startup-api/. */
  ADMIN_IDS?: string;
}

/** One site to crawl. `domain` is the host without a leading "www." and is the catalog key. */
export interface Target {
  domain: string;
  origin: string;
  rank: number;
}

/** What the catalog remembers about a domain from earlier crawls. */
export interface PrevState {
  domain: string;
  icon: string | null;
  source_hash: string | null;
  icon_url: string | null;
  etag: string | null;
  last_modified: string | null;
  fail_count: number;
  checked_at: number | null;
  /** When the family DNS filter last answered for this domain, and whether it refused it. */
  family_checked_at: number | null;
  family_refused: number;
  /** Every icon this domain has ever shown, for matching rotating or re-encoded files. */
  known: { icon: string; fingerprint: string; hue: number }[];
}

export interface HistoryEntry {
  icon: string;
  /** When the site was first seen with this icon. */
  first_seen: number;
  last_seen: number;
  current: boolean;
}

/** What the home page says about itself. Only the image's URL is kept, never the file. */
export interface PageInfo {
  title: string | null;
  preview: string | null;
}

/** Everything the popover shows about one site. */
export interface SiteInfo extends PageInfo {
  /** Every distinct icon the site has had, oldest first. */
  history: HistoryEntry[];
}

/**
 * `filtered`: an adult site, left off the map. `error` says how it was recognised; see
 * FILTER_REASONS in constants.ts.
 * `kept`: known already and not fetched, in a crawl of new sites only.
 */
export type CrawlStatus =
  'updated' | 'unchanged' | 'not_modified' | 'failed' | 'skipped' | 'filtered' | 'kept';

export interface CrawlResult extends Target {
  status: CrawlStatus;
  http_status?: number;
  error?: string;
  /** Key of the normalised 32×32 icon, whose pixels the catalog keeps. */
  icon?: string;
  /** The icon's normalised pixels, sent when this site has not shown this icon before. */
  rgba?: Uint8Array;
  /** True when `icon` differs from the one the catalog had. */
  changed?: boolean;
  hue?: number;
  /** Perceptual signature of `icon`; see image.ts. */
  fingerprint?: string;
  source_hash?: string;
  icon_url?: string;
  etag?: string | null;
  last_modified?: string | null;
  /**
   * The family DNS filter lookup made this time: `answered`, or `failed` when it could not
   * be asked and the site was crawled unchecked. Absent when an earlier answer was reused.
   */
  family?: 'answered' | 'failed';
  /** Present when the home page was read this time; absent leaves the stored values alone. */
  page?: PageInfo;
}

/** `[host, icon key]` for one cell of a tile. */
export type TileEntry = [host: string, icon: string];

export type WorkMessage =
  | { type: 'ingest'; run: number; limit: number; onlyNew?: boolean }
  /** `onlyNew`: sites the catalog already knows are kept as they are, not fetched. */
  | { type: 'crawl'; run: number; targets: Target[]; onlyNew?: boolean }
  | { type: 'tile'; run: number; idx: number; sig: string; entries: (TileEntry | null)[] }
  | { type: 'og'; run: number }
  | { type: 'page' }
  | { type: 'gc'; keys: string[] };

export type RunState = 'ingesting' | 'crawling' | 'building' | 'published' | 'failed';

export interface RunInfo {
  id: number;
  state: RunState;
  limit: number;
  started_at: number;
  finished_at: number | null;
  /** When each later phase began; null until it has, and on crawls from before these were kept. */
  crawl_started_at: number | null;
  build_started_at: number | null;
  /** When the map's layout was settled and only tiles were left to draw. */
  layout_done_at: number | null;
  total: number | null;
  processed: number;
  updated: number;
  unchanged: number;
  failed: number;
  skipped: number;
  /** Adult sites left off the map. */
  filtered: number;
  /** Sites crawled without an answer from the family DNS filter, which could not be asked. */
  unchecked: number;
  /** Sites left as the catalog had them, in a crawl of new sites only. */
  kept: number;
  tiles_total: number;
  tiles_ready: number;
  note: string | null;
}

export interface RunStats {
  icons: number;
  unique_icons: number;
  by_status: Record<string, number>;
  by_http_status: Record<string, number>;
  top_errors: { error: string; count: number }[];
  /** Adult sites left off the map, by how each was recognised. Absent on older runs. */
  filtered?: { reason: string; count: number }[];
}

/** A run with the breakdown recorded when it was published (null for runs that never were). */
export type RunRecord = RunInfo & { stats: RunStats | null };

export interface Snapshot {
  /** The newest run, whatever its state. */
  run: RunInfo | null;
  /** The run whose map is live. */
  published: RunRecord | null;
}

export interface TileRef {
  idx: number;
  /** Names the tile's image and host list: tiles/<sig>.avif and tiles/<sig>.json. */
  sig: string;
  /** Names the tile's popover details: details/<dsig>.json. */
  dsig: string;
  n: number;
}

/**
 * What the popover shows for one cell, as stored in a tile's details file:
 * `[title, preview image URL, [[icon, introduced, last seen or null if current], …]]`.
 */
export type CellDetails = [
  title: string | null,
  preview: string | null,
  icons: [string, number, number | null][],
];

export interface SearchResult {
  domain: string;
  /** As listed in the tile's host list. */
  host: string;
  /** The tile's position on the map (0 is the centre) and its file names. */
  idx: number;
  sig: string;
  dsig: string;
}

export interface MapInfo {
  run: number | null;
  finished_at: number | null;
  icons: number;
  /** Ordered by rank bucket; the page shows them left to right, top to bottom. */
  tiles: TileRef[];
}

/** Sites that failed in the newest crawl but still hold an icon from an earlier one. */
export interface LostSites {
  run: number;
  reasons: { reason: string; count: number }[];
  /** The sites for the reason asked about; empty when none was. */
  sites: { domain: string; origin: string; http_status: number | null }[];
}
