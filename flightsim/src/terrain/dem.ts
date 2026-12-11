// LiDAR elevation grids (ground or surface models) shared by the main thread and the mesh workers.

export interface DemRegion {
  name: string;
  originE: number; // top-left corner
  originN: number;
  resolution: number;
  width: number;
  height: number;
  data: Float32Array;
  surface?: boolean; // highest returns (buildings, trees) rather than bare ground
  nodata?: number;
}

/** Bilinear sample of a region grid at an easting/northing; null outside it or next to a no-data cell. */
export function sampleRegion(r: DemRegion, E: number, N: number): number | null {
  // Cell centres sit half a cell in from the corner.
  const fx = (E - r.originE) / r.resolution - 0.5;
  const fy = (r.originN - N) / r.resolution - 0.5;
  if (fx < 0 || fy < 0 || fx > r.width - 1 || fy > r.height - 1) return null;
  const w = r.width, d = r.data;
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, r.height - 1);
  const a = d[y0 * w + x0], b = d[y0 * w + x1], c = d[y1 * w + x0], e = d[y1 * w + x1];
  if (a < -9000 || b < -9000 || c < -9000 || e < -9000) return null; // no data (e.g. open water)
  const tx = fx - x0, ty = fy - y0;
  return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + e * tx) * ty;
}
