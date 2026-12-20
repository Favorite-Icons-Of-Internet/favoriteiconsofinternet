# Favorite Icons Of Internet

A map of the favorite icons of the most visited sites on the internet.
See https://favoriteiconsofinternet.com/

Everything runs on Cloudflare: one Worker, one SQLite-backed Durable Object, one Queue and
one R2 bucket. Once a month the Worker crawls the top sites from the
[Chrome UX Report](https://developer.chrome.com/docs/crux) (CrUX), records which icons
changed, and re-renders the parts of the map that changed.

> **Preview.** The home page is still the original static map (`public/index.html` and
> its `tile_*` files). The new, crawled map described below is at **`/new`** until it is
> confirmed; `/stats` shows its crawl progress.

## How it works

```
Cron (monthly) ─► Catalog DO ─► Queue ─► Worker (queue consumer)
                   startRun               ingest : stream the CrUX list, 50 sites per message
                                          crawl  : home page → icon URL, title, preview image
                                                   → download icon → 32×32 → R2
                                          tile   : 100 icons → one AVIF tile → R2
                                          ▲
Browser ─► Worker (SSR) ─► Catalog DO ────┘  results, slots, history, run state (SQLite)
              └─► R2 (tiles, icons)          live progress over a hibernatable WebSocket
```

| Piece                             | Role                                                                               |
| --------------------------------- | ---------------------------------------------------------------------------------- |
| `src/index.ts`                    | Worker entry: HTTP, the monthly cron, the queue consumer                           |
| `src/catalog.ts`                  | `Catalog` Durable Object: every site's state, icon history, map layout, runs       |
| `src/ingest.ts`, `src/crux.ts`    | Reads the CrUX top list and fans it out to the queue                               |
| `src/crawl.ts`, `src/discover.ts` | Finds and fetches each site's icon; reads its title and preview image URL          |
| `src/image.ts`                    | Decodes ICO/PNG/JPEG/GIF/WebP/SVG, normalises to 32×32, fingerprints               |
| `src/tiles.ts`                    | Renders tiles (AVIF) and the social preview image                                  |
| `src/site.ts`                     | Server-rendered map and statistics pages, tile/icon/API routes                     |
| `startup-api/`                    | StartupAPI Worker in front of the app: login, and the rule that `/admin` needs one |
| `public/icon-map.js`              | `<icon-map>` web component: links, popover, loading tiles beyond the centre        |
| `public/crawl-progress.js`        | `<crawl-progress>` web component: live run progress                                |

### The list

CrUX publishes rank _buckets_ (top 1,000, top 5,000, top 10,000, …), not exact positions.
The top million is read from the monthly CSV mirrored at
[zakird/crux-top-lists](https://github.com/zakird/crux-top-lists). `www.` and bare origins
of the same domain count once.

### The map

- Every icon is the same size. Tiles hold 10 × 10 icons and run in rank order, left to
  right and top to bottom, as many across as the window is wide: the top sites are at
  the top of the page and rank falls as you scroll down.
- **Sites keep their place, and the map has no gaps.** The map is one long line of
  cells, 100 to a tile. Each rank bucket has one unbroken stretch of it, as long as the
  number of its sites that have an icon, so a tile at a boundary holds sites from two
  buckets and only the map's last tile can be part-filled. A site keeps its cell while
  that cell is inside its bucket's stretch. When a site leaves the list or loses its icon
  its cell is freed for a newcomer; when it changes bucket it moves to the new stretch.
  As buckets grow and shrink the boundaries shift, and the few sites left outside their
  stretch move to its free cells. On real monthly lists that is a few hundred sites in a
  million.
- Within a bucket, newcomers are placed in a fixed mixed-up order (a hash of the domain),
  so a tile is not a block of one colour or one letter. Each icon's hue is stored too, for
  colour-sorted maps later. "Give every site a new place" on `/admin` lays the whole map
  out again with the next crawl.
- A tile is named after a hash of its contents, so it is re-rendered only when one of its
  own cells changes, and is cached forever. If nothing in a tile changed, nothing is
  rendered or uploaded for it.
- **The map is a set of finished files.** When a crawl is published, the Worker writes the
  page (`site/index.html`), its tile list (`site/map.json`) and, for each tile, a details
  file (`details/<hash>.json`: every site's title, preview image and icon history) to R2.
  Viewing the map and opening popovers reads only those files; the Durable Object is
  used by search, the stats page and the crawl itself. After a deploy that changes the
  page's HTML, press "Rewrite the map page" on `/admin`.
- **Adult and unsafe sites are left out.** A site is not crawled if Cloudflare's family DNS resolver
  (1.1.1.3) refuses its host, and is dropped if its home page labels itself adult (the
  `rating` meta tag). Nothing is kept for such a site, including icons stored before it
  was recognised; `/stats` counts how many were left out and why. The DNS filter also
  refuses piracy, gambling and malware domains (about a tenth of what it refuses in the
  top 1,000), which are left out and counted with them. The resolver has no published
  rate limit, so its answer for a domain is remembered for 80 to 160 days and a failed
  lookup is tried once more. A site it could not be asked about is crawled anyway and
  counted on `/stats` as not checked.
- Sites with no usable icon are not on the map. Cells freed mid-tile stay empty until a
  newcomer arrives, and the last tile of each bucket is usually part-filled.

### Icons and history

- Original files are never stored: only the 32×32 normalised copy and metadata. The
  pixels live in the catalog's database beside the sites that use them (one row per
  distinct icon), so a tile's hundred icons are read in one call.
- Each site has a history of every distinct icon it has shown, with the date each was
  introduced. The popover shows them all, along with the page title and the social
  preview image (loaded from the site itself; only its URL is stored).
- Sites that rotate between a few files, or serve a slightly different encoding of the
  same artwork, do not create new history entries: a new download is first compared with
  every icon the site has had, by exact pixels and then by a perceptual fingerprint
  (`similar()` in `src/image.ts`). A match is treated as that earlier icon.
- Unchanged icons cost almost nothing: conditional requests (`ETag`/`Last-Modified`) and a
  hash of the downloaded bytes skip decoding, storage and rendering.

## Setup

Two Workers: the app (this directory) and [StartupAPI Cloudflare](https://github.com/StartupAPI/startup-api-cloudflare)
in `startup-api/`, which stands in front of it and handles login.

```sh
npm install
npx wrangler r2 bucket create favoriteiconsofinternet
npx wrangler queues create favoriteiconsofinternet-work
npx wrangler queues create favoriteiconsofinternet-lost
npx wrangler secret put ORIGIN_SECRET   # any long random string
npm run deploy

cd startup-api
npm install
npx wrangler r2 bucket create favoriteiconsofinternet-com-images
npx wrangler secret put SESSION_SECRET  # another long random string
npx wrangler secret put ORIGIN_SECRET   # the same value as on the app
npx wrangler deploy
```

With Workers Builds, each Worker is its own project on the repository: the app with root
directory `/`, StartupAPI with root directory `startup-api` (build command `npm run build`,
deploy command `npx wrangler deploy`).

### Admin access

The site is public; only `/admin` needs a login. StartupAPI (`startup-api/src/index.ts`)
passes everything else straight through, and for `/admin` requires a signed-in user
(Bluesky / AT Protocol login). The app then admits only the users listed in `ADMIN_IDS`
and answers 403 to anyone else. It believes the user id only on requests that carry the
shared `ORIGIN_SECRET`. The app Worker has no public address of its own (`workers_dev` is
off), so the only way to it is through StartupAPI.

To become an admin: open `/admin`, sign in, read your
id at `/users/api/me`, put it in `ADMIN_IDS` in both `wrangler.jsonc` and
`startup-api/wrangler.jsonc`, and deploy both.

`/admin` starts a crawl without waiting for the cron (the 16th of each month) and rewrites
the map page.

### Switching over

- To make the new map the home page, delete `public/index.html`, `public/_headers`,
  `public/og_image.webp` and `public/tile_*`, and set `MAP_PATH` in `src/site.ts` to `/`.

Progress is live at `/stats`, which also lists every crawl ever run with its own breakdown
(`/api/runs` has the same as JSON). To grow the map, raise `CRAWL_LIMIT` in `wrangler.jsonc`
(1000 → 10000 → 100000 → 1000000) and deploy; existing sites keep their places.

`TILE_BASE_URL` can point at a public custom domain on the R2 bucket, so tiles are served
by the CDN without invoking the Worker (the bucket then needs a CORS rule for the site).

## Development

```sh
npm run dev         # local Worker, Durable Object, Queue and R2
npm test            # unit tests and an end-to-end crawl against a fake web
npm run typecheck
```

## Cost

Designed so that a million sites fit inside the $5/month Workers Paid plan:

- Crawling runs in stateless queue consumers, which bill CPU time, not the time spent
  waiting on other sites. The Durable Object only takes short batched reads and writes.
- 50 sites travel in each queue message (queues bill per message). A message the queue
  gives up on (the Worker ran out of memory, say) lands in a second queue, is cut into
  three smaller lists and tried again; a site that still fails alone is recorded as failed.
- Icons are stored once per distinct image; tiles once per distinct contents.
- The map page, tile list, tiles and popover details are static files in R2, cached at
  the edge: visitors cost no Durable Object requests unless they search.

## Known limits

- One Durable Object holds the whole catalog (10 GB limit: comfortable for several million
  sites). Beyond that it needs sharding.
- The CSV mirror stops at one million; larger lists need the CrUX BigQuery dataset.
- Some sites block requests from Workers; they show up under failures on `/stats`. A site
  that fails three crawls running is retried only every third month. Crawls within a day of
  each other count as one failure, and the crawl form on `/admin` can clear the counts so
  every skipped site is tried again.
- Icons no site uses any more are left in R2 (4 KB each).
