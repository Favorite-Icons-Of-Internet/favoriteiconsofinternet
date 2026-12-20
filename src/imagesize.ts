/**
 * The width and height an image file declares, read from its first bytes without decoding
 * it. Decoding is what costs memory: a 229 KB JPEG that says it is 5000 × 5000 needs over
 * 250 MB to decode, twice what a Worker has, so the size is checked first.
 *
 * Returns null for a format it does not know, or a file too damaged to tell.
 */
export function imageSize(bytes: Uint8Array): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number, text: string) =>
    at + text.length <= bytes.length &&
    [...text].every((char, i) => bytes[at + i] === char.charCodeAt(0));
  const has = (length: number) => bytes.length >= length;

  // PNG: signature, then the IHDR chunk.
  if (has(24) && view.getUint32(0) === 0x89504e47 && tag(12, 'IHDR'))
    return { width: view.getUint32(16), height: view.getUint32(20) };

  if (has(10) && tag(0, 'GIF8'))
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) };

  if (has(26) && tag(0, 'BM'))
    return { width: Math.abs(view.getInt32(18, true)), height: Math.abs(view.getInt32(22, true)) };

  // JPEG: walk the segments to the frame header (SOF), which carries the size.
  if (has(4) && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let at = 2;
    while (at + 9 < bytes.length) {
      if (bytes[at] !== 0xff) return null;
      const marker = bytes[at + 1];
      if (marker === 0xff) {
        at++; // padding
        continue;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        at += 2; // markers with no length
        continue;
      }
      const isFrame =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isFrame) return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) };
      if (marker === 0xd9 || marker === 0xda) return null; // image data before any frame header
      at += 2 + view.getUint16(at + 2);
    }
    return null;
  }

  // WebP: three kinds of first chunk.
  if (has(30) && tag(0, 'RIFF') && tag(8, 'WEBP')) {
    const u24 = (at: number) => bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
    if (tag(12, 'VP8X')) return { width: u24(24) + 1, height: u24(27) + 1 };
    if (tag(12, 'VP8 '))
      return {
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
      };
    if (tag(12, 'VP8L') && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    return null;
  }

  // ICO: a list of images; the largest is what gets decoded. An entry holds either a
  // bitmap of at most 256 pixels or a whole PNG, which can be any size.
  if (has(6) && view.getUint16(0, true) === 0 && view.getUint16(2, true) === 1) {
    const count = view.getUint16(4, true);
    let width = 0;
    let height = 0;
    for (let i = 0; i < count && has(6 + (i + 1) * 16); i++) {
      const entry = 6 + i * 16;
      const offset = view.getUint32(entry + 12, true);
      const inner =
        offset + 24 <= bytes.length ? imageSize(bytes.subarray(offset, offset + 24)) : null;
      width = Math.max(width, inner?.width ?? (bytes[entry] || 256));
      height = Math.max(height, inner?.height ?? (bytes[entry + 1] || 256));
    }
    return count > 0 ? { width, height } : null;
  }

  return null;
}
