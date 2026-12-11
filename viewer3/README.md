# LAZ / COPC point cloud viewer 3 — lidarcat v01 (2 km tiles)

Copy of `../viewer` for the 64 older ICGC LiDAR files in `~/Downloads/lidarzt1796862773287`
(`lidarcatv01ls12f…ed03.laz`: LAS 1.2, point format 1, processed 2015, ~0.7 pts/m², no RGB).
They cover E 384–402 km, N 4560–4576 km. The files carry no CRS, so ETRS89 / UTM 31N
(EPSG:25831) is assumed. `npm run build:copc` rebuilds `public/data/cloud.copc.laz` from them,
dropping noise classes 7 and 18. Dev server: http://localhost:5176

Differences from `../viewer`:
- Opens in elevation colouring when the data has no RGB.
- Sets the elevation ramp and intensity range from the points loaded (1st–99th percentile),
  since the header extents include ±600 m noise.

---

Real-time WebGL2 viewer (three.js) for large LiDAR point clouds. It streams a COPC file
with HTTP Range requests and decodes LAZ chunks in Web Workers using laz-perf (WASM).

## Data

`public/data/cloud.copc.laz` is all ICGC "LiDAR territorial v3r1" tiles in `../` merged into one COPC file.
Currently 12 tiles: 228.6 M points, 3.3 GB, EPSG:25831, 4×3 km (E 391–395 km, N 4675–4678 km)
around the Pedraforca massif (1184–2506 m). Add tiles to `../` and re-run the build to extend it.

Rebuild it (needs PDAL: `brew install pdal`):

```sh
npm run build:copc            # defaults: ../*.laz -> public/data/cloud.copc.laz (~3.5 min for 12 tiles)
scripts/build-copc.sh <dir-with-laz> <out.copc.laz>
```

## Run

```sh
npm install
npm run dev                   # http://localhost:5173
```

Load any other COPC file: `http://localhost:5173/?url=<url-to-file.copc.laz>` (the server must
support HTTP Range requests and, if cross-origin, CORS).

## Architecture

| File | Role |
|---|---|
| `src/copc.ts` | Minimal COPC reader: LAS 1.4 header, COPC info VLR, hierarchy pages (lazy) |
| `src/decoder.worker.ts` | Fetches a node's byte range, decompresses with laz-perf, emits typed arrays |
| `src/workerPool.ts` | Pool of decoder workers (cores − 1, max 8) |
| `src/pointcloud.ts` | LOD: best-first octree traversal by screen-space size, point budget, LRU cache, picking |
| `src/material.ts` | Point shader: adaptive size, colour modes, class/elevation filters |
| `src/edl.ts` | Eye-dome lighting post pass and background |
| `src/measure.ts` | Two-point distance / height / slope measurement |
| `src/main.ts` | Renderer, camera, controls, GUI, interaction loop |

Notes:
- Positions are rebased to the data centre so float32 keeps sub-millimetre precision.
- Children are only refined below loaded nodes, so coarse levels always arrive first.
- Adaptive point size uses the deepest visible level in each octant of a node.
- The app only renders when something changes (camera, settings, new data).

## Production build

`npm run build` writes `dist/`. Vite copies `public/` into it, including the 3.3 GB data
file; for real hosting put the COPC file on a CDN/S3 and pass `?url=`.
