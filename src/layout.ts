/**
 * Where tiles sit on the map. Tile 0 is at the top centre and later tiles wrap around it
 * in arcs, like the bands of a rainbow: each arc runs down both sides and along the
 * bottom of everything before it. So rank falls as you move away from the top centre,
 * and the map only ever grows sideways and downward.
 *
 * An arc is filled from its two top ends towards the bottom centre, a tile on the left
 * then a tile on the right, so a part-filled arc is even on both sides and its gap is at
 * the bottom of the page.
 *
 * public/icon-map.js carries the same functions for the browser.
 */

/** Tiles before arc `r`: arcs 0 to r-1 fill a block 2r-1 wide and r tall. */
const before = (r: number) => r * (2 * r - 1);

/** Which arc holds the n-th tile; arc 0 is the single tile at the top centre. */
export function arcOf(n: number): number {
  let r = Math.ceil((Math.sqrt(9 + 8 * n) - 3) / 4);
  while (before(r) > n) r--; // guard the square root's rounding
  while (before(r + 1) <= n) r++;
  return r;
}

/** Position of the n-th tile: x is columns right of the centre column, y is rows down. */
export function arc(n: number): [x: number, y: number] {
  const r = arcOf(n);
  const k = n - before(r); // 0-based position along this arc, of 4r + 1
  if (k === 4 * r) return [0, r]; // the bottom centre closes the arc
  const side = k % 2 === 0 ? -1 : 1;
  const step = Math.floor(k / 2);
  // Down the side to the corner, then inward along the bottom
  return step <= r ? [side * r, step] : [side * (2 * r - step), r];
}

/** The rectangle that `count` tiles occupy: only rows and columns that hold a tile. */
export function arcBounds(count: number): {
  left: number;
  top: number;
  cols: number;
  rows: number;
} {
  if (count <= 0) return { left: 0, top: 0, cols: 0, rows: 0 };
  const r = arcOf(count - 1);
  let [minX, maxX, maxY] = r === 0 ? [0, 0, 0] : [1 - r, r - 1, r - 1]; // the complete arcs
  for (let n = before(r); n < count; n++) {
    const [x, y] = arc(n);
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return { left: 0 - minX, top: 0, cols: maxX - minX + 1, rows: maxY + 1 };
}
