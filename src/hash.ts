/** Fast, synchronous 64-bit string hash (cyrb53 with both halves kept). Not cryptographic. */
export function hash64(text: string): [number, number] {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return [h1 >>> 0, h2 >>> 0];
}

export function hex64(text: string): string {
  const [a, b] = hash64(text);
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

export async function sha256Hex(bytes: Uint8Array, hexLength = 32): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (let i = 0; i < hexLength / 2; i++) hex += digest[i].toString(16).padStart(2, '0');
  return hex;
}

/**
 * A set of strings that stores only their 64-bit hashes: 8 bytes per slot instead of a
 * full string, so a million domains fit comfortably in a Worker's memory.
 */
export class HashSet64 {
  #slots: Uint32Array;
  #mask: number;

  constructor(expected: number) {
    let capacity = 1024;
    while (capacity < expected * 2) capacity *= 2;
    this.#slots = new Uint32Array(capacity * 2);
    this.#mask = capacity - 1;
  }

  /** Adds `text`; returns false if it was already present. */
  add(text: string): boolean {
    let [a, b] = hash64(text);
    if (a === 0 && b === 0) a = 1;
    let i = a & this.#mask;
    for (;;) {
      const x = this.#slots[i * 2];
      const y = this.#slots[i * 2 + 1];
      if (x === 0 && y === 0) {
        this.#slots[i * 2] = a;
        this.#slots[i * 2 + 1] = b;
        return true;
      }
      if (x === a && y === b) return false;
      i = (i + 1) & this.#mask;
    }
  }
}
