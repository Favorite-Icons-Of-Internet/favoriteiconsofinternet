import { FETCH_TIMEOUT_MS, MAX_HTML_BYTES, USER_AGENT } from './constants';
import type { PageInfo } from './types';

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** Tidies text taken from HTML source: decodes common entities, collapses whitespace, caps length. */
export function cleanText(raw: string, max: number): string | null {
  const text = raw
    .replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (match, dec, hex, name) => {
      if (name) return ENTITIES[name.toLowerCase()] ?? match;
      const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    })
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  return text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text;
}

interface IconLink {
  href: string;
  score: number;
}

function scoreLink(rel: string[], sizes: string | null, type: string | null, href: string): number {
  if (!rel.includes('icon')) return 40; // apple-touch-icon: a good image, but not what a tab shows
  if (type === 'image/svg+xml' || /\.svg(\?|#|$)/i.test(href) || sizes === 'any') return 70;
  const size = Math.max(0, ...(sizes ?? '').split(/\s+/).map((s) => parseInt(s, 10) || 0));
  if (size === 0) return 80;
  if (size >= 32) return 100 - Math.min(size, 512) / 100; // the smallest that is big enough
  return 60 + size / 100;
}

/**
 * Fetches a site's home page and returns the icon URLs worth trying, best first, always
 * ending with /favicon.ico, plus the page's title and social preview image URL when the
 * page could be read. Reads no further than the start of <body>.
 */
export async function discoverIcons(
  origin: string,
): Promise<{ candidates: string[]; pageStatus: number; page?: PageInfo; adult: boolean }> {
  const candidates: string[] = [];
  const add = (url: string) => {
    if (!candidates.includes(url)) candidates.push(url);
  };
  let pageStatus = 0;
  let page: PageInfo | undefined;
  let adult = false;
  try {
    const response = await fetch(origin + '/', {
      headers: {
        'user-agent': USER_AGENT,
        accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    pageStatus = response.status;
    let base = response.url || origin + '/';
    const type = response.headers.get('content-type') ?? '';
    if (response.ok && response.body && /html|xml/i.test(type)) {
      const links: IconLink[] = [];
      let inBody = false;
      let title = '';
      let titleDone = false;
      // og:image is what link previews show; twitter:image is the usual fallback.
      const previews: { og?: string; twitter?: string } = {};
      const rewriter = new HTMLRewriter()
        .on('base[href]', {
          element(element) {
            try {
              base = new URL(element.getAttribute('href')!, base).href;
            } catch {}
          },
        })
        .on('link[rel][href]', {
          element(element) {
            const rel = element.getAttribute('rel')!.toLowerCase().split(/\s+/);
            const isIcon = rel.includes('icon');
            if (
              !isIcon &&
              !rel.includes('apple-touch-icon') &&
              !rel.includes('apple-touch-icon-precomposed')
            )
              return;
            if (rel.includes('mask-icon')) return;
            if (/dark/i.test(element.getAttribute('media') ?? '')) return;
            const href = element.getAttribute('href')!.trim();
            if (!href || href.startsWith('data:')) return;
            const sizes = element.getAttribute('sizes')?.toLowerCase() ?? null;
            links.push({ href, score: scoreLink(rel, sizes, element.getAttribute('type'), href) });
          },
        })
        .on('title', {
          text(chunk) {
            if (titleDone) return;
            if (title.length < 2000) title += chunk.text;
            if (chunk.lastInTextNode) titleDone = true;
          },
        })
        .on('meta[content]', {
          element(element) {
            const name = (
              element.getAttribute('property') ??
              element.getAttribute('name') ??
              ''
            ).toLowerCase();
            const content = element.getAttribute('content')!.trim();
            if (!content) return;
            // The labels sites use to mark themselves for parental filters.
            if (name === 'rating' && /^(adult|mature|rta-5042-1996-1400-1577-rta)$/i.test(content))
              adult = true;
            if (name === 'og:image' || name === 'og:image:url' || name === 'og:image:secure_url')
              previews.og ??= content;
            else if (name === 'twitter:image' || name === 'twitter:image:src')
              previews.twitter ??= content;
          },
        })
        .on('body', {
          element() {
            inBody = true;
          },
        });
      const reader = rewriter.transform(response).body!.getReader();
      let read = 0;
      while (!inBody && read < MAX_HTML_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        read += value.byteLength;
      }
      await reader.cancel().catch(() => {});
      let preview: string | null = null;
      const previewHref = cleanText(previews.og ?? previews.twitter ?? '', 2000);
      if (previewHref) {
        try {
          const url = new URL(previewHref, base);
          if ((url.protocol === 'http:' || url.protocol === 'https:') && url.href.length <= 1000) {
            preview = url.href;
          }
        } catch {}
      }
      page = { title: cleanText(title, 200), preview };
      links.sort((a, b) => b.score - a.score);
      for (const link of links.slice(0, 3)) {
        try {
          const url = new URL(link.href, base);
          if (url.protocol === 'http:' || url.protocol === 'https:') add(url.href);
        } catch {}
      }
    } else {
      await response.body?.cancel().catch(() => {});
    }
    add(new URL('/favicon.ico', base).href);
  } catch {
    // Home page unreachable: /favicon.ico may still answer.
  }
  add(origin + '/favicon.ico');
  return { candidates, pageStatus, page, adult };
}
