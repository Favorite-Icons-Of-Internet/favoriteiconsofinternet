/** Icons are normalised to this many pixels square. */
export const ICON_SIZE = 32;
/** Transparent gap around every icon in a tile. */
export const BORDER_SIZE = 2;
/** Icons per tile row and column. */
export const GRID_SIZE = 10;
export const CELL_SIZE = ICON_SIZE + BORDER_SIZE * 2;
export const TILE_SIZE = CELL_SIZE * GRID_SIZE;
export const ICONS_PER_TILE = GRID_SIZE * GRID_SIZE;
export const ICON_BYTES = ICON_SIZE * ICON_SIZE * 4;

/** Queue messages are billed per message, so each one carries a batch of origins. */
export const ORIGINS_PER_MESSAGE = 50;
/** Where the queue puts a message it has given up on; see wrangler.jsonc. */
export const LOST_QUEUE = 'favoriteiconsofinternet-lost';
/** A lost list of sites is cut into this many smaller lists and tried again. */
export const LOST_SPLIT = 3;
/** Workers allow six simultaneous outbound connections per invocation. */
export const FETCH_CONCURRENCY = 6;
/**
 * How long one site gets for its home page and its icon together. A site that does not
 * answer used to wait this long twice: once for the page, then again for /favicon.ico.
 */
export const SITE_TIMEOUT_MS = 10_000;
export const MAX_HTML_BYTES = 512 * 1024;
export const MAX_ICON_BYTES = 1024 * 1024;
export const MAX_ICON_DIMENSION = 2048;
/** After this many consecutive failures a domain is only retried every third month. */
export const MAX_FAILURES = 3;
export const FAILURE_RETRY_SECONDS = 80 * 24 * 3600;
/** A failure adds to the count only this long after the previous check, so several crawls
 *  in one day count as one failure. */
export const FAILURE_COUNT_SECONDS = 20 * 3600;

/** Tiles rendered into the HTML (the centre 11×11); the rest are added by the web component. */
export const SSR_TILES = 121;
export const EAGER_TILES = 9;
export const HIGH_PRIORITY_TILES = 4;

export const OG_WIDTH = 1200;
export const OG_HEIGHT = 630;

/** How the crawler names itself; public/bot.html, which it points to, quotes it. */
export const USER_AGENT =
  'Mozilla/5.0 (compatible; FavoriteIconsOfInternet/2.0; +https://favoriteiconsofinternet.com/bot)';

/** Domains matching any of these are left out of the map. */
/**
 * Cloudflare's family resolver (1.1.1.3) over HTTPS. It answers 0.0.0.0 for adult (and
 * malware) domains; those are not crawled.
 */
export const FAMILY_DNS_URL = 'https://family.cloudflare-dns.com/dns-query';
/**
 * The resolver publishes no rate limit but may throttle bulk lookups, so an answer is
 * remembered and a domain is asked about again only after 80 to 160 days (spread by
 * domain, so the repeat lookups do not all land in one crawl).
 */
export const FAMILY_RECHECK_SECONDS = 80 * 24 * 3600;
/** A lookup that fails is tried once more after about this long. */
export const FAMILY_RETRY_MS = 1000;
/** How an adult site was recognised; stored as the site's `error` and shown in the stats. */
export const FILTER_REASONS = {
  dns: "refused by Cloudflare's family DNS filter",
  rating: 'labelled adult by its own page',
} as const;

export const EXCLUDE_PATTERNS = [/\.weebly\.com$/];
