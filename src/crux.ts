import { EXCLUDE_PATTERNS } from './constants';
import { HashSet64 } from './hash';
import type { Target } from './types';

/** The host of an origin without a leading "www.", or null if it cannot be parsed. */
export function domainOf(origin: string): string | null {
  try {
    return new URL(origin).host.replace(/^www\./, '');
  } catch {
    return null;
  }
}

/** Text shown and stored for an origin: the bare host for https, the full origin otherwise. */
export function hostOf(origin: string): string {
  return origin.startsWith('https://') ? origin.slice(8) : origin;
}

async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream
    .pipeThrough(new TextDecoderStream() as any)
    .getReader() as ReadableStreamDefaultReader<string>;
  let rest = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += value;
      let end: number;
      let start = 0;
      while ((end = rest.indexOf('\n', start)) !== -1) {
        yield rest.slice(start, end);
        start = end + 1;
      }
      rest = rest.slice(start);
    }
    if (rest) yield rest;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/**
 * Reads the CrUX top list (`origin,rank` CSV, ordered by rank) and yields one target per
 * domain with rank <= limit. CrUX ranks are magnitude buckets (1000, 5000, 10000, …), not
 * positions. "www." and bare origins of the same domain collapse to whichever comes first.
 */
export async function* readCruxList(
  body: ReadableStream<Uint8Array>,
  limit: number,
  gzip: boolean,
): AsyncGenerator<Target> {
  const stream = gzip ? body.pipeThrough(new DecompressionStream('gzip') as any) : body;
  const seen = new HashSet64(limit);
  for await (const line of lines(stream as ReadableStream<Uint8Array>)) {
    const comma = line.lastIndexOf(',');
    if (comma === -1) continue;
    const rank = Number(line.slice(comma + 1));
    if (!Number.isInteger(rank) || rank <= 0) continue; // header or junk
    if (rank > limit) break; // the list is ordered by rank
    const origin = line.slice(0, comma).trim();
    const domain = domainOf(origin);
    if (!domain || EXCLUDE_PATTERNS.some((pattern) => pattern.test(domain))) continue;
    if (!seen.add(domain)) continue;
    yield { domain, origin, rank };
  }
}
