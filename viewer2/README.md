# LAZ / COPC point cloud viewer 2 — single tile 393563

Copy of `../viewer` showing only ICGC tile `lidar-territorial-v3r1-full1km393563-2021-2023.laz`
(E 393–394 km, N 4563–4564 km, EPSG:25831; 16.1 M points, a coastal town with a marina, −0.3–48 m).
The source tile is in `source/` (downloaded from datacloud.icgc.cat); `npm run build:copc` rebuilds
`public/data/cloud.copc.laz` from it. Dev server: http://localhost:5175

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
