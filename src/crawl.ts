import {
  FAILURE_RETRY_SECONDS,
  FAMILY_DNS_URL,
  FETCH_CONCURRENCY,
  FETCH_TIMEOUT_MS,
  FILTER_REASONS,
  MAX_FAILURES,
  MAX_ICON_BYTES,
  USER_AGENT,
} from './constants';
import { mapConcurrent } from './concurrent';
import { discoverIcons } from './discover';
import { sha256Hex } from './hash';
import { similar, toThumbnail } from './image';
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
 * Whether Cloudflare's family resolver refuses the site's host. Any trouble asking counts
 * as "no": the page's own rating label is checked afterwards.
 */
async function refusedByFamilyDns(origin: string): Promise<boolean> {
  try {
    const host = new URL(origin).hostname;
    const response = await fetch(`${FAMILY_DNS_URL}?name=${encodeURIComponent(host)}&type=A`, {
      headers: { accept: 'application/dns-json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return false;
    const { Answer } = (await response.json()) as { Answer?: { type: number; data: string }[] };
    return (Answer ?? []).some((answer) => answer.type === 1 && answer.data === '0.0.0.0');
  } catch {
    return false;
  }
}

export async function crawlOrigin(
  env: Env,
  target: Target,
  prev: PrevState | undefined,
): Promise<CrawlResult> {
  // Adult sites are not crawled at all.
  if (await refusedByFamilyDns(target.origin))
    return { ...target, status: 'filtered', error: FILTER_REASONS.dns };
  if (prev && prev.fail_count >= MAX_FAILURES && prev.checked_at) {
    if (Date.now() / 1000 - prev.checked_at < FAILURE_RETRY_SECONDS)
      return { ...target, status: 'skipped' };
  }
  const { candidates, pageStatus, page, adult } = await discoverIcons(target.origin);
  // A site that labels itself adult: its icon is not fetched.
  if (adult) return { ...target, status: 'filtered', error: FILTER_REASONS.rating };
  return { ...(await fetchIcon(env, target, prev, candidates, pageStatus)), page };
}

async function fetchIcon(
  env: Env,
  target: Target,
  prev: PrevState | undefined,
  candidates: string[],
  pageStatus: number,
): Promise<CrawlResult> {
  let httpStatus = pageStatus;
  let lastError = 'no icon found';

  for (const url of candidates) {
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
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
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
      } else {
        const key = `icons/${icon}`;
        if (!(await env.BUCKET.head(key))) await env.BUCKET.put(key, thumbnail.rgba);
      }
      return {
        ...target,
        status: 'updated',
        http_status: 200,
        icon,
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
export async function crawlBatch(env: Env, run: number, targets: Target[]): Promise<void> {
  const catalog = env.CATALOG.getByName('catalog');
  const states = await catalog.getStates(targets.map((target) => target.domain));
  const byDomain = new Map(states.map((state) => [state.domain, state]));
  const results = await mapConcurrent(targets, FETCH_CONCURRENCY, async (target) => {
    try {
      return await crawlOrigin(env, target, byDomain.get(target.domain));
    } catch (error) {
      return { ...target, status: 'failed' as const, error: describe(error) };
    }
  });
  await catalog.saveResults(run, results);
}
