/**
 * Position of the n-th tile on a square spiral: 0 is the centre, 1 is to its right, and
 * the path winds clockwise on screen (y grows downward), ring by ring.
 * public/icon-map.js carries the same function for the browser.
 */
export function spiral(n: number): [x: number, y: number] {
  if (n === 0) return [0, 0];
  const ring = Math.ceil((Math.sqrt(n + 1) - 1) / 2);
  const side = ring * 2;
  const offset = n - (side - 1) ** 2; // 0-based position along this ring
  const leg = Math.floor(offset / side);
  const step = offset % side;
  switch (leg) {
    case 0:
      return [ring, -ring + 1 + step]; // down the right edge
    case 1:
      return [ring - 1 - step, ring]; // left along the bottom
    case 2:
      return [-ring, ring - 1 - step]; // up the left edge
    default:
      return [-ring + 1 + step, -ring]; // right along the top
  }
}

/** Number of rings around the centre tile needed to hold `count` tiles. */
export function spiralRadius(count: number): number {
  return count <= 1 ? 0 : Math.ceil((Math.sqrt(count) - 1) / 2);
}
