// Shared layout of a terrain tile mesh: a (seg+1)² grid plus a skirt ring that hangs
// below the edges to hide cracks between neighbouring tiles of different LOD.

export const gridVertexCount = (seg: number) => (seg + 1) * (seg + 1);
export const skirtVertexCount = (seg: number) => 4 * seg;
export const vertexCount = (seg: number) => gridVertexCount(seg) + skirtVertexCount(seg);

/** Edge vertices of the grid, walked once around (clockwise from top-left). */
export function edgeRing(seg: number): number[] {
  const s = seg + 1;
  const ring: number[] = [];
  for (let i = 0; i < seg; i++) ring.push(i); // top, left -> right
  for (let j = 0; j < seg; j++) ring.push(j * s + seg); // right, top -> bottom
  for (let i = seg; i > 0; i--) ring.push(seg * s + i); // bottom, right -> left
  for (let j = seg; j > 0; j--) ring.push(j * s); // left, bottom -> top
  return ring;
}

const indexCache = new Map<number, Uint32Array>();

export function tileIndices(seg: number): Uint32Array {
  let idx = indexCache.get(seg);
  if (idx) return idx;
  const s = seg + 1;
  const out: number[] = [];
  for (let j = 0; j < seg; j++) {
    for (let i = 0; i < seg; i++) {
      const a = j * s + i, b = a + 1, c = a + s, d = c + 1;
      // Rows run north -> south, columns west -> east: keep triangles counter-clockwise from above.
      out.push(a, c, b, b, c, d);
    }
  }
  const ring = edgeRing(seg);
  const base = gridVertexCount(seg);
  for (let k = 0; k < ring.length; k++) {
    const a = ring[k], b = ring[(k + 1) % ring.length];
    const sa = base + k, sb = base + ((k + 1) % ring.length);
    out.push(a, b, sa, b, sb, sa);
  }
  idx = new Uint32Array(out);
  indexCache.set(seg, idx);
  return idx;
}

/** Finest Terrarium zoom used: ~30 m data here, finer elevation tiles add nothing. */
export const ELEV_MAX_Z = 12;
