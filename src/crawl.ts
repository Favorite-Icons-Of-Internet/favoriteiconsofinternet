import {
  FAILURE_RETRY_SECONDS,
  FAMILY_DNS_URL,
  FAMILY_RECHECK_SECONDS,
  FAMILY_RETRY_MS,
  FETCH_CONCURRENCY,
  FILTER_REASONS,
  MAX_FAILURES,
  MAX_ICON_BYTES,
  SITE_TIMEOUT_MS,
  USER_AGENT,
} from './constants';
import { mapConcurrent } from './concurrent';
import { discoverIcons } from './discover';
import { sha256Hex } from './hash';
import { similar, toThumbnail } from './image';
import { Timing } from './timing';
import type { CrawlResult, Env, PrevState, Target } from './types';

async function readCapped(response: Response, max: number): Promise<Uint8Array> {
  const reader = response.body!.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new Error('icon file too large');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Keeps error text to a small vocabulary so the stats page can group it. */
function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/timed? ?out|aborted/i.test(message)) return 'timeout';
  if (/too large|decodable|blank/.test(message)) return message;
  return 'fetch failed';
}

/** Finds, downloads and normalises one site's icon, and notes its title and preview image. */
/**
 * Asks Cloudflare's family resolver about the site's host: whether it refuses it, or
 * `null` when it gave no answer (throttled, down, timed out).
 */
async function askFamilyDns(host: string): Promise<boolean | null> {
  try {
    const response = await fetch(`${FAMILY_DNS_URL}?name=${encodeURIComponent(host)}&type=A`, {
      headers: { accept: 'application/dns-json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const { Answer } = (await response.json()) as { Answer?: { type: number; data: string }[] };
    return (Answer ?? []).some((answer) => answer.type === 1 && answer.data === '0.0.0.0');
  } catch {
    return null;
  }
}

/** Days-apart spread of repeat lookups: a fixed fraction between 0 and 1 for each domain. */
function spread(domain: string): number {
  let hash = 0;
  for (let i = 0; i < domain.length; i++) hash = (hash * 31 + domain.charCodeAt(i)) >>> 0;
  return hash / 2 ** 32;
}

/**
 * Whether the family filter refuses the site. A recent answer is reused; otherwise the
 * resolver is asked, twice if need be. With no answer the site counts as not refused (its
 * page's own rating label is still checked) and the lookup is reported as failed.
 */
async function familyVerdict(
  target: Target,
  prev: PrevState | undefined,
): Promise<{ refused: boolean; family?: 'answered' | 'failed' }> {
  if (prev?.family_checked_at) {
    const age = Date.now() / 1000 - prev.family_checked_at;
    if (age < FAMILY_RECHECK_SECONDS * (1 + spread(target.domain)))
      return { refused: Boolean(prev.family_refused) };
  }
  const host = new URL(target.origin).hostname;
  let refused = await askFamilyDns(host);
  if (refused === null) {
    await new Promise((resolve) => setTimeout(resolve, FAMILY_RETRY_MS * (0.5 + Math.random())));
    refused = await askFamilyDns(host);
  }
  return refused === null ? { refused: false, family: 'failed' } : { refused, family: 'answered' };
}

export async function crawlOrigin(
  env: Env,
  target: Target,
  prev: PrevState | undefined,
  timing?: Timing,
  limitMs = SITE_TIMEOUT_MS,
): Promise<CrawlResult> {
  const time = <T>(name: string, work: () => Promise<T>) =>
    timing ? timing.step(name, work) : work();
  // Adult sites are not crawled at all.
  const { refused, family } = await time('filter', () => familyVerdict(target, prev));
  if (refused) return { ...target, status: 'filtered', error: FILTER_REASONS.dns, family };
  if (prev && prev.fail_count >= MAX_FAILURES && prev.checked_at) {
    if (Date.now() / 1000 - prev.checked_at < FAILURE_RETRY_SECONDS)
      return { ...target, status: 'skipped', family };
  }
  // One clock for the whole site: its page and its icon share the time.
  const signal = AbortSignal.timeout(limitMs);
  const expired = new Promise<never>((_, reject) =>
    signal.addEventListener('abort', () => reject(new Error('timed out'))),
  );
  expired.catch(() => {});
  let pageStatus = 0;
  let page: CrawlResult['page'];
  try {
    const found = await time('page', () =>
      Promise.race([discoverIcons(target.origin, signal), expired]),
    );
    pageStatus = found.pageStatus;
    page = found.page;
    // A site that labels itself adult: its icon is not fetched.
    if (found.adult) return { ...target, status: 'filtered', error: FILTER_REASONS.rating, family };
    const result = await time('icon', () =>
      Promise.race([fetchIcon(target, prev, found.candidates, pageStatus, signal), expired]),
    );
    return { ...result, page, family };
  } catch (error) {
    return {
      ...target,
      status: 'failed',
      http_status: pageStatus || undefined,
      error: describe(error),
      page,
      family,
    };
  }
}

async function fetchIcon(
  target: Target,
  prev: PrevState | undefined,
  candidates: string[],
  pageStatus: number,
  signal: AbortSignal,
): Promise<CrawlResult> {
  let httpStatus = pageStatus;
  let lastError = 'no icon found';

  for (const url of candidates) {
    if (signal.aborted) {
      lastError = 'timeout';
      break;
    }
    try {
      const headers: Record<string, string> = {
        'user-agent': USER_AGENT,
        accept: 'image/*,*/*;q=0.5',
      };
      // Only ask "has it changed?" when we still hold the icon this URL gave us last time.
      if (prev?.icon && prev.icon_url === url) {
        if (prev.etag) headers['if-none-match'] = prev.etag;
        if (prev.last_modified) headers['if-modified-since'] = prev.last_modified;
      }
      const response = await fetch(url, {
        headers,
        redirect: 'follow',
        signal,
      });
      httpStatus = response.status;
      if (response.status === 304) {
        return { ...target, status: 'not_modified', http_status: 304 };
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => {});
        lastError = `HTTP ${response.status}`;
        continue;
      }
      const bytes = await readCapped(response, MAX_ICON_BYTES);
      if (bytes.byteLength === 0) {
        lastError = 'empty response';
        continue;
      }
      const etag = response.headers.get('etag');
      const lastModified = response.headers.get('last-modified');
      const sourceHash = await sha256Hex(bytes, 16);
      if (prev?.icon && prev.source_hash === sourceHash) {
        return {
          ...target,
          status: 'unchanged',
          http_status: 200,
          icon_url: url,
          etag,
          last_modified: lastModified,
        };
      }
      // Only the normalised 32×32 copy is kept; the original file is dropped here.
      const thumbnail = await toThumbnail(bytes);
      // Keyed by the normalised pixels, so the same icon served by many sites is stored once.
      let icon = await sha256Hex(thumbnail.rgba, 32);
      // Some sites rotate between a few files, or re-encode the same artwork. If this looks
      // like an icon the site has shown before, it IS that icon: no new copy, no new history.
      const known = prev?.known ?? [];
      const match =
        known.find((entry) => entry.icon === icon) ??
        known.find((entry) => similar(entry.fingerprint, thumbnail.fingerprint));
      if (match) {
        icon = match.icon;
        if (icon === prev?.icon) {
          return {
            ...target,
            status: 'unchanged',
            http_status: 200,
            source_hash: sourceHash,
            icon_url: url,
            etag,
            last_modified: lastModified,
          };
        }
      }
      return {
        ...target,
        status: 'updated',
        http_status: 200,
        icon,
        // New to this site: the catalog keeps the pixels, with the site's record.
        rgba: match ? undefined : thumbnail.rgba,
        changed: icon !== prev?.icon,
        hue: match ? match.hue : thumbnail.hue,
        fingerprint: thumbnail.fingerprint,
        source_hash: sourceHash,
        icon_url: url,
        etag,
        last_modified: lastModified,
      };
    } catch (error) {
      lastError = describe(error);
    }
  }
  return { ...target, status: 'failed', http_status: httpStatus || undefined, error: lastError };
}

/** Crawls one queue message's worth of sites and hands the results to the catalog. */
export async function crawlBatch(
  env: Env,
  run: number,
  targets: Target[],
  timing = new Timing(),
  onlyNew = false,
): Promise<void> {
  const catalog = env.CATALOG.getByName('catalog');
  const states = await timing.step('states', () =>
    catalog.getStates(targets.map((target) => target.domain)),
  );
  const byDomain = new Map(states.map((state) => [state.domain, state]));
  const results = await timing.step('sites', () =>
    mapConcurrent(targets, FETCH_CONCURRENCY, async (target): Promise<CrawlResult> => {
      // In a crawl of new sites only, a site the catalog knows is left as it is.
      if (onlyNew && byDomain.has(target.domain)) return { ...target, status: 'kept' };
      try {
        return await timing.step('site', () =>
          crawlOrigin(env, target, byDomain.get(target.domain), timing),
        );
      } catch (error) {
        return { ...target, status: 'failed' as const, error: describe(error) };
      }
    }),
  );
  await timing.step('save', () => catalog.saveResults(run, results));
}
