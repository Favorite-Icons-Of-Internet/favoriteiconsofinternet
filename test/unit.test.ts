import { describe, expect, it } from 'vitest';
import { readCruxList } from '../src/crux';
import { cleanText } from '../src/discover';
import { HashSet64, hex64 } from '../src/hash';
import { fingerprint, similar, toThumbnail } from '../src/image';
import { arc, arcBounds, arcOf } from '../src/layout';
import { runPhases, span } from '../src/phases';
import type { RunInfo } from '../src/types';

const text = (value: string) => new TextEncoder().encode(value);
const stream = (value: string) => new Response(value).body!;

function svg(fill: string, extra = ''): Uint8Array {
  return text(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="${fill}"/><circle cx="16" cy="16" r="8" fill="#fff"/>${extra}</svg>`,
  );
}

describe('map layout', () => {
  it('starts at the top centre and wraps arcs around it without gaps or overlaps', () => {
    expect(arc(0)).toEqual([0, 0]);
    // The first arc: left, right, down both sides, then the bottom centre.
    expect([1, 2, 3, 4, 5].map(arc)).toEqual([
      [-1, 0],
      [1, 0],
      [-1, 1],
      [1, 1],
      [0, 1],
    ]);
    const seen = new Set<string>();
    for (let n = 0; n < 45; n++) {
      const [x, y] = arc(n);
      expect(y).toBeGreaterThanOrEqual(0); // nothing above the first tile
      expect(Math.max(Math.abs(x), y)).toBe(arcOf(n));
      seen.add(`${x},${y}`);
    }
    expect(seen.size).toBe(45); // exactly a block 9 wide and 5 tall
    for (const n of [0, 1, 5, 6, 14, 15, 9999, 123456, 2 ** 40]) {
      expect(arcOf(n + 1) - arcOf(n)).toBeGreaterThanOrEqual(0);
    }
  });
});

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

it('sizes the map to the tiles in use', () => {
  expect(arcBounds(1)).toEqual({ left: 0, top: 0, cols: 1, rows: 1 });
  expect(arcBounds(2)).toEqual({ left: 1, top: 0, cols: 2, rows: 1 });
  // Six tiles complete the first arc: three across, two down.
  expect(arcBounds(6)).toEqual({ left: 1, top: 0, cols: 3, rows: 2 });
  expect(arcBounds(8)).toEqual({ left: 2, top: 0, cols: 5, rows: 2 });
  for (const count of [2, 7, 10, 26, 400, 10000]) {
    const { left, top, cols, rows } = arcBounds(count);
    const used = new Set<string>();
    for (let n = 0; n < count; n++) {
      const [x, y] = arc(n);
      expect(x + left).toBeGreaterThanOrEqual(0);
      expect(x + left).toBeLessThan(cols);
      expect(y + top).toBeGreaterThanOrEqual(0);
      expect(y + top).toBeLessThan(rows);
      used.add(`col${x + left}`).add(`row${y + top}`);
    }
    expect(used.size).toBe(cols + rows); // every row and column holds a tile
  }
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
