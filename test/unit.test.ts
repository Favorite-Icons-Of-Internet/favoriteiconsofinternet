import { afterEach, describe, expect, it, vi } from 'vitest';
import botPage from '../public/bot.html?raw';
import { USER_AGENT } from '../src/constants';
import { crawlOrigin } from '../src/crawl';
import { readCruxList } from '../src/crux';
import { cleanText, discoverIcons, sniffEncoding } from '../src/discover';
import { HashSet64, hex64 } from '../src/hash';
import { fingerprint, similar, toThumbnail } from '../src/image';
import { imageSize } from '../src/imagesize';
import { runPhases, span } from '../src/phases';
import type { RunInfo } from '../src/types';

const text = (value: string) => new TextEncoder().encode(value);
const stream = (value: string) => new Response(value).body!;

function svg(fill: string, extra = ''): Uint8Array {
  return text(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="${fill}"/><circle cx="16" cy="16" r="8" fill="#fff"/>${extra}</svg>`,
  );
}

describe('CrUX list', () => {
  it('stops at the limit, merges www and bare origins, and applies exclusions', async () => {
    const csv = [
      'origin,rank',
      'https://www.example.com,1000',
      'https://example.com,1000',
      'https://shop.weebly.com,1000',
      'https://en.wikipedia.org,1000',
      'https://later.example,5000',
      'https://too-far.example,10000',
    ].join('\n');
    const targets = [];
    for await (const target of readCruxList(stream(csv), 5000, false)) targets.push(target);
    expect(targets).toEqual([
      { domain: 'example.com', origin: 'https://www.example.com', rank: 1000 },
      { domain: 'en.wikipedia.org', origin: 'https://en.wikipedia.org', rank: 1000 },
      { domain: 'later.example', origin: 'https://later.example', rank: 5000 },
    ]);
  });
});

describe('hashing', () => {
  it('HashSet64 reports duplicates', () => {
    const set = new HashSet64(10);
    expect(set.add('a.com')).toBe(true);
    expect(set.add('b.com')).toBe(true);
    expect(set.add('a.com')).toBe(false);
    expect(hex64('a.com')).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('page text', () => {
  it('decodes entities, collapses whitespace and truncates', () => {
    expect(cleanText('  Tom &amp; Jerry&#39;s\n  &lt;site&gt; ', 200)).toBe("Tom & Jerry's <site>");
    expect(cleanText('x'.repeat(50), 10)).toHaveLength(10);
    expect(cleanText('   ', 10)).toBeNull();
  });
});

describe('icons', () => {
  it('normalises SVG, GIF and ICO to 32×32 RGBA', async () => {
    const fromSvg = await toThumbnail(svg('#00aa00'));
    expect(fromSvg.rgba).toHaveLength(32 * 32 * 4);
    expect([...fromSvg.rgba.subarray(0, 4)]).toEqual([0, 170, 0, 255]);
    expect(fromSvg.hue).toBe(120);

    const gif = Uint8Array.from(atob('R0lGODlhAQABAIAAAP8AAP///ywAAAAAAQABAAACAkQBADs='), (c) =>
      c.charCodeAt(0),
    );
    const fromGif = await toThumbnail(gif);
    expect([...fromGif.rgba.subarray(0, 4)]).toEqual([255, 0, 0, 255]);

    // A 1×1 32-bit BMP-style ICO: blue, opaque.
    const ico = new Uint8Array(6 + 16 + 40 + 4 + 4);
    const view = new DataView(ico.buffer);
    view.setUint16(2, 1, true); // type: icon
    view.setUint16(4, 1, true); // one image
    ico.set([1, 1, 0, 0], 6); // 1×1
    view.setUint16(10, 1, true);
    view.setUint16(12, 32, true);
    view.setUint32(14, 48, true); // bytes of image data
    view.setUint32(18, 22, true); // offset
    view.setUint32(22, 40, true); // BITMAPINFOHEADER
    view.setInt32(26, 1, true);
    view.setInt32(30, 2, true); // height counts the mask too
    view.setUint16(34, 1, true);
    view.setUint16(36, 32, true);
    ico.set([255, 0, 0, 255], 62); // BGRA
    const fromIco = await toThumbnail(ico);
    expect([...fromIco.rgba.subarray(0, 4)]).toEqual([0, 0, 255, 255]);
  });

  it('rejects files that are not images and images with nothing in them', async () => {
    await expect(toThumbnail(text('<html>Not found</html>'))).rejects.toThrow(
      'not a decodable image',
    );
    await expect(
      toThumbnail(text('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"></svg>')),
    ).rejects.toThrow('blank image');
  });

  it('recognises a slightly different file as the same icon, and a redesign as a new one', async () => {
    const original = await toThumbnail(svg('#00aa00'));
    const reencoded = await toThumbnail(
      svg('#02a803', '<rect x="30" y="30" width="2" height="2" fill="#00a000"/>'),
    );
    const redesigned = await toThumbnail(svg('#aa0000'));
    const reshaped = await toThumbnail(
      svg('#00aa00', '<rect x="0" y="0" width="16" height="32" fill="#fff"/>'),
    );
    expect(reencoded.rgba).not.toEqual(original.rgba);
    expect(similar(original.fingerprint, reencoded.fingerprint)).toBe(true);
    expect(similar(original.fingerprint, redesigned.fingerprint)).toBe(false);
    expect(similar(original.fingerprint, reshaped.fingerprint)).toBe(false);
    expect(fingerprint(original.rgba)).toBe(original.fingerprint);
  });
});

describe('crawl phases', () => {
  const run = {
    id: 1,
    state: 'published',
    limit: 1000,
    started_at: 1000,
    crawl_started_at: 1008,
    build_started_at: 1133,
    layout_done_at: 1136,
    finished_at: 1176,
    total: 999,
    processed: 999,
    tiles_total: 6,
    tiles_ready: 6,
  } as RunInfo;

  it('times each phase of a finished crawl', () => {
    const phases = runPhases(run, 5000);
    expect(phases.map((phase) => phase.seconds)).toEqual([8, 125, 3, 40]);
    expect(phases.every((phase) => phase.state === 'done')).toBe(true);
    expect(span(8)).toBe('8 s');
    expect(span(125)).toBe('2 min 5 s');
    expect(span(4500)).toBe('1 h 15 min');
  });

  it('follows a crawl in progress and one that failed', () => {
    const crawling = {
      ...run,
      state: 'crawling',
      build_started_at: null,
      layout_done_at: null,
      finished_at: null,
      processed: 400,
    } as RunInfo;
    const phases = runPhases(crawling, 1050);
    expect(phases.map((phase) => phase.state)).toEqual(['done', 'active', 'waiting', 'waiting']);
    expect(phases.map((phase) => phase.seconds)).toEqual([8, 42, null, null]);
    expect(phases[1].progress).toEqual({ value: 400, max: 999 });
    const failed = { ...crawling, state: 'failed', finished_at: 1100 } as RunInfo;
    expect(runPhases(failed, 5000).map((phase) => phase.state)).toEqual([
      'done',
      'stopped',
      'waiting',
      'waiting',
    ]);
    expect(runPhases(failed, 5000)[1].seconds).toBe(92);
  });

  it('shows no times for a crawl from before phases were timed', () => {
    const old = {
      ...run,
      crawl_started_at: null,
      build_started_at: null,
      layout_done_at: null,
    } as RunInfo;
    const phases = runPhases(old, 5000);
    expect(phases.every((phase) => phase.state === 'done')).toBe(true);
    expect(phases.slice(1).map((phase) => phase.seconds)).toEqual([null, null, null]);
  });
});

describe('page encodings', () => {
  afterEach(() => vi.unstubAllGlobals());
  const bytes = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));
  // "シネマ" in Shift_JIS and in EUC-JP, "Привет" in windows-1251.
  const sjis = '\x83\x56\x83\x6c\x83\x7d';
  const eucjp = '\xa5\xb7\xa5\xcd\xa5\xde';
  const cp1251 = '\xcf\xf0\xe8\xe2\xe5\xf2';

  it('finds the encoding the way browsers do', () => {
    const meta = bytes('<!doctype html><html><head><meta charset="Shift_JIS"><title>');
    expect(sniffEncoding(meta, 'text/html')).toBe('shift_jis');
    expect(sniffEncoding(meta, 'text/html; charset=EUC-JP')).toBe('euc-jp'); // the header wins
    expect(sniffEncoding(meta, 'text/html; charset=nonsense')).toBe('shift_jis');
    const old = bytes(
      '<meta http-equiv="Content-Type" content="text/html; charset=windows-1251" />',
    );
    expect(sniffEncoding(old, 'text/html')).toBe('windows-1251');
    expect(sniffEncoding(bytes('<title>plain</title>'), 'text/html')).toBe('utf-8');
    expect(sniffEncoding(bytes('<meta charset="utf-16">'), 'text/html')).toBe('utf-8');
    expect(
      sniffEncoding(Uint8Array.of(0xef, 0xbb, 0xbf, 0x3c), 'text/html; charset=shift_jis'),
    ).toBe('utf-8');
    expect(
      sniffEncoding(
        bytes('<meta name="charset-note" content="x">'),
        'text/html; charset=ISO-8859-1',
      ),
    ).toBe('windows-1252');
  });

  const titleOf = async (body: Uint8Array, type: string, pieces = 1) => {
    vi.stubGlobal('fetch', async () => {
      const step = Math.ceil(body.byteLength / pieces);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let at = 0; at < body.byteLength; at += step)
            controller.enqueue(body.subarray(at, at + step));
          controller.close();
        },
      });
      return new Response(stream, { headers: { 'content-type': type } });
    });
    return (await discoverIcons('https://example.test')).page?.title;
  };
  const page = (head: string, title: string) =>
    bytes(
      `<!doctype html><html><head>${head}<title>${title}</title><link rel="icon" href="/i.png"></head><body>x</body></html>`,
    );

  it('reads titles in the encoding the page declares', async () => {
    expect(await titleOf(page('<meta charset="Shift_JIS">', `TOHO${sjis}`), 'text/html')).toBe(
      'TOHOシネマ',
    );
    expect(await titleOf(page('', eucjp), 'text/html; charset=euc-jp')).toBe('シネマ');
    expect(
      await titleOf(
        page('<meta http-equiv="Content-Type" content="text/html; charset=windows-1251">', cp1251),
        'text/html',
      ),
    ).toBe('Привет');
    // A two-byte character split across network chunks still decodes.
    expect(
      await titleOf(page('<meta charset="Shift_JIS">', sjis.repeat(20)), 'text/html', 37),
    ).toBe('シネマ'.repeat(20));
    // UTF-8, declared or not, passes through untouched.
    const utf8 = new TextEncoder().encode(
      '<html><head><title>Яндекс — シネマ</title></head><body></body></html>',
    );
    expect(await titleOf(utf8, 'text/html')).toBe('Яндекс — シネマ');
    expect(await titleOf(utf8, 'text/html; charset=UTF-8', 9)).toBe('Яндекс — シネマ');
  });
});

describe('image size, read without decoding', () => {
  const hex = (text: string) =>
    Uint8Array.from(text.replace(/\s/g, '').match(/../g)!, (pair) => parseInt(pair, 16));
  // The first 173 bytes of a real "144px" site icon: a JPEG that is 5000 × 5000. Decoding
  // the whole file took over 250 MB and killed the Worker, taking other batches with it.
  const hugeJpeg = hex(
    'ffd8ffe000104a46494600010102007600760000ffdb008400070707070707080808080b0b0a0b0b100e0d0d0e101811121112111824161a16161a162420261f1d1f2620392d27272d3942373437424f47474f645f648383b001070707070707080808080b0b0a0b0b100e0d0d0e101811121112111824161a16161a162420261f1d1f2620392d27272d3942373437424f47474f645f648383b0ffc20011081388138803012200021101031101',
  );

  it('reads the size each format declares', () => {
    expect(imageSize(hugeJpeg)).toEqual({ width: 5000, height: 5000 });
    const png = hex('89504e470d0a1a0a 0000000d 49484452 00001388 00000020 0806000000');
    expect(imageSize(png)).toEqual({ width: 5000, height: 32 });
    expect(imageSize(hex('474946383961 1027 2000 f70000'))).toEqual({ width: 10000, height: 32 });
    const bmp = hex('424d' + '00'.repeat(16) + '00100000' + '00f0ffff' + '0100200000000000');
    expect(imageSize(bmp)).toEqual({ width: 4096, height: 4096 }); // a negative height: top-down
    const webp = (chunk: string) => hex('52494646 00000000 57454250' + chunk);
    expect(imageSize(webp('56503858 0a000000 10000000 871300 1f0000' + '00'.repeat(4)))).toEqual({
      width: 5000,
      height: 32,
    });
    expect(imageSize(webp('56503820 00000000 000000 9d012a 8813 2000' + '00'.repeat(4)))).toEqual({
      width: 5000,
      height: 32,
    });
    expect(imageSize(webp('5650384c 00000000 2f 87d30700' + '00'.repeat(8)))).toEqual({
      width: 5000,
      height: 32,
    });
    // An .ico whose one entry is a PNG far larger than the 256 pixels its directory can say.
    const ico = hex('00000100 0100 00 00 0000 0100 2000 18000000 16000000');
    const withPng = new Uint8Array(ico.length + png.length);
    withPng.set(ico);
    withPng.set(png, ico.length);
    expect(imageSize(withPng)).toEqual({ width: 5000, height: 32 });
    expect(imageSize(hex('00000100 0100 30 30 0000 0100 2000 00100000 16000000'))).toEqual({
      width: 48,
      height: 48,
    });
    expect(imageSize(hex('3c68746d6c3e'))).toBeNull();
    expect(imageSize(hex('ffd8ffd9'))).toBeNull();
    expect(imageSize(new Uint8Array(0))).toBeNull();
  });

  it('turns a huge image away before decoding it', async () => {
    // Only the header is here, so a decoder would call it broken; the size check comes first.
    await expect(toThumbnail(hugeJpeg)).rejects.toThrow('image too large');
    await expect(
      toThumbnail(hex('89504e470d0a1a0a 0000000d 49484452 00001388 00001388 0806000000')),
    ).rejects.toThrow('image too large');
    // A truncated image of ordinary size is still just undecodable.
    await expect(
      toThumbnail(hex('89504e470d0a1a0a 0000000d 49484452 00000020 00000020 0806000000')),
    ).rejects.toThrow('not a decodable image');
  });
});

describe('time limit for one site', () => {
  afterEach(() => vi.unstubAllGlobals());

  const target = { domain: 'slow.test', origin: 'https://slow.test', rank: 1 };
  /** Answers the family filter, then hands the site's own requests to `site`. */
  function stub(site: (url: string) => Promise<Response>): string[] {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('dns-query')) return Response.json({});
      asked.push(url);
      return site(url);
    });
    return asked;
  }
  const never = () => new Promise<Response>(() => {});

  it('gives up on a site that never answers, without waiting again for its icon', async () => {
    const asked = stub(never);
    const from = Date.now();
    const result = await crawlOrigin({} as never, target as never, undefined, undefined, 200);
    expect(result).toMatchObject({ status: 'failed', error: 'timeout' });
    expect(Date.now() - from).toBeLessThan(1000);
    expect(asked).toEqual(['https://slow.test/']);
  });

  it('keeps what the page said when only the icon is too slow', async () => {
    const asked = stub((url) =>
      url.endsWith('/')
        ? Promise.resolve(
            new Response('<title>Slow icon</title><body>', {
              headers: { 'content-type': 'text/html' },
            }),
          )
        : never(),
    );
    const result = await crawlOrigin({} as never, target as never, undefined, undefined, 200);
    expect(result).toMatchObject({
      status: 'failed',
      error: 'timeout',
      http_status: 200,
      page: { title: 'Slow icon' },
    });
    // The first icon address used up the time; no other was tried.
    expect(asked).toHaveLength(2);
  });
});

describe('the page about the crawler', () => {
  it('quotes the user agent the crawler really sends, which points back at the page', () => {
    expect(botPage).toContain(`<code>${USER_AGENT}</code>`);
    expect(USER_AGENT).toContain('+https://favoriteiconsofinternet.com/bot)');
  });
});
