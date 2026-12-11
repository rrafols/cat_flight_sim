/// <reference lib="webworker" />
// Builds terrain tile meshes off the main thread. Heights come from a high-detail LiDAR DEM
// where one covers the vertex, otherwise from global Terrarium elevation tiles.

import { toUTM, tileLat, tileLon } from '../geo';
import { ELEV_MAX_Z, edgeRing, gridVertexCount, vertexCount } from './mesh';
import { sampleRegion, type DemRegion } from './dem';

export type { DemRegion };

export type TerrainWorkerMsg =
  | { type: 'regions'; regions: DemRegion[] }
  | { type: 'build'; id: number; z: number; x: number; y: number; seg: number; origin: [number, number] };

export interface BuiltTile {
  id: number;
  center: [number, number]; // world-frame centre the vertices are relative to
  position: Float32Array;
  normal: Float32Array;
  uv: Float32Array;
  minH: number;
  maxH: number;
  usedLidar: boolean;
}

// The bucket answers on several hostnames; each is a separate pool of 6 HTTP/1.1 connections
// in the browser, and every request crosses the Atlantic (~0.6 s), so spread them out.
const ELEV_HOSTS = [
  'https://s3.amazonaws.com/elevation-tiles-prod/terrarium',
  'https://elevation-tiles-prod.s3.amazonaws.com/terrarium',
  'https://elevation-tiles-prod.s3.us-east-1.amazonaws.com/terrarium',
];

let regions: DemRegion[] = [];
const elevCache = new Map<string, Promise<Float32Array>>();

function elevationTile(z: number, x: number, y: number): Promise<Float32Array> {
  const key = `${z}/${x}/${y}`;
  let p = elevCache.get(key);
  if (!p) {
    p = (async () => {
      const res = await fetch(`${ELEV_HOSTS[(x * 31 + y) % ELEV_HOSTS.length]}/${key}.png`);
      if (!res.ok) throw new Error(`elevation ${key}: HTTP ${res.status}`);
      const bmp = await createImageBitmap(await res.blob());
      const ctx = new OffscreenCanvas(256, 256).getContext('2d', { willReadFrequently: true })!;
      ctx.drawImage(bmp, 0, 0);
      const px = ctx.getImageData(0, 0, 256, 256).data;
      const h = new Float32Array(256 * 256);
      for (let i = 0; i < h.length; i++) {
        // Terrarium: (R*256 + G + B/256) - 32768. Clamp bathymetry to sea level.
        h[i] = Math.max(0, px[i * 4] * 256 + px[i * 4 + 1] + px[i * 4 + 2] / 256 - 32768);
      }
      return h;
    })();
    p.catch(() => elevCache.delete(key));
    elevCache.set(key, p);
    if (elevCache.size > 160) elevCache.delete(elevCache.keys().next().value!);
  }
  return p;
}

function bilinear(data: Float32Array, w: number, h: number, fx: number, fy: number): number {
  fx = Math.min(Math.max(fx, 0), w - 1);
  fy = Math.min(Math.max(fy, 0), h - 1);
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, h - 1);
  const tx = fx - x0, ty = fy - y0;
  const a = data[y0 * w + x0], b = data[y0 * w + x1], c = data[y1 * w + x0], d = data[y1 * w + x1];
  return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
}

function demHeight(E: number, N: number): number | null {
  for (const r of regions) {
    const h = sampleRegion(r, E, N);
    if (h !== null) return h;
  }
  return null;
}

async function build(msg: Extract<TerrainWorkerMsg, { type: 'build' }>): Promise<BuiltTile> {
  const { z, x, y, seg, origin } = msg;
  const ez = Math.min(z, ELEV_MAX_Z);
  const scale = 2 ** (z - ez);
  const ex = Math.floor(x / scale), ey = Math.floor(y / scale);
  const elev = await elevationTile(ez, ex, ey);

  const s = seg + 1;
  const nGrid = gridVertexCount(seg);
  const E = new Float64Array(nGrid), N = new Float64Array(nGrid), H = new Float32Array(nGrid);
  let usedLidar = false;
  for (let j = 0; j <= seg; j++) {
    const ty = y + j / seg;
    const lat = tileLat(ty, z);
    for (let i = 0; i <= seg; i++) {
      const tx = x + i / seg;
      const k = j * s + i;
      [E[k], N[k]] = toUTM(lat, tileLon(tx, z));
      const d = demHeight(E[k], N[k]);
      if (d !== null) {
        H[k] = d;
        usedLidar = true;
      } else {
        // Terrarium pixel centres are at +0.5.
        H[k] = bilinear(elev, 256, 256, (tx / scale - ex) * 256 - 0.5, (ty / scale - ey) * 256 - 0.5);
      }
    }
  }

  const mid = Math.floor(nGrid / 2);
  const cE = E[mid] - origin[0], cN = N[mid] - origin[1];
  const nv = vertexCount(seg);
  const position = new Float32Array(nv * 3);
  const uv = new Float32Array(nv * 2);
  let minH = Infinity, maxH = -Infinity;
  for (let k = 0; k < nGrid; k++) {
    position[k * 3] = E[k] - origin[0] - cE;
    position[k * 3 + 1] = N[k] - origin[1] - cN;
    position[k * 3 + 2] = H[k];
    uv[k * 2] = (k % s) / seg;
    uv[k * 2 + 1] = Math.floor(k / s) / seg; // image rows run north -> south (flipY = false)
    minH = Math.min(minH, H[k]);
    maxH = Math.max(maxH, H[k]);
  }

  // Normals from grid neighbours (central differences).
  const normal = new Float32Array(nv * 3);
  for (let j = 0; j <= seg; j++) {
    for (let i = 0; i <= seg; i++) {
      const k = j * s + i;
      const l = j * s + Math.max(i - 1, 0), r = j * s + Math.min(i + 1, seg);
      const u = Math.max(j - 1, 0) * s + i, d = Math.min(j + 1, seg) * s + i;
      const dxE = position[r * 3] - position[l * 3], dxH = H[r] - H[l];
      const dyN = position[u * 3 + 1] - position[d * 3 + 1], dyH = H[u] - H[d];
      // n = (-dH/dE, -dH/dN, 1)
      const nx = -dxH / (dxE || 1), ny = -dyH / (dyN || 1);
      const len = Math.hypot(nx, ny, 1);
      normal[k * 3] = nx / len;
      normal[k * 3 + 1] = ny / len;
      normal[k * 3 + 2] = 1 / len;
    }
  }

  // Skirts: copies of the edge vertices dropped below the surface.
  const tileSize = Math.hypot(position[seg * 3] - position[0], position[seg * 3 + 1] - position[1]);
  const skirt = Math.max(5, tileSize * 0.04);
  edgeRing(seg).forEach((src, k) => {
    const dst = nGrid + k;
    position[dst * 3] = position[src * 3];
    position[dst * 3 + 1] = position[src * 3 + 1];
    position[dst * 3 + 2] = position[src * 3 + 2] - skirt;
    normal.copyWithin(dst * 3, src * 3, src * 3 + 3);
    uv[dst * 2] = uv[src * 2];
    uv[dst * 2 + 1] = uv[src * 2 + 1];
  });

  return { id: msg.id, center: [cE, cN], position, normal, uv, minH, maxH, usedLidar };
}

self.onmessage = async (ev: MessageEvent<TerrainWorkerMsg>) => {
  const msg = ev.data;
  if (msg.type === 'regions') {
    regions = msg.regions;
    return;
  }
  try {
    const t = await build(msg);
    self.postMessage(t, [t.position.buffer, t.normal.buffer, t.uv.buffer]);
  } catch (err) {
    self.postMessage({ id: msg.id, error: String(err) });
  }
};
