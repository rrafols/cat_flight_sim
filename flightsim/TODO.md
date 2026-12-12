# TODO

## 3D city models: follow-ups

Done 2026-12-11 (`src/cities.ts`, see README). Possible improvements:

- Coverage is approximated by each town's bounding circle (minimap, terrain depth bias, and the
  tie-break between equally detailed overlapping meshes; finer tiles always win, see cities.ts).
  The terrain additionally uses a top-down coverage mask of the loaded tiles (±4 km around the
  camera, ~4 m/texel) and is pushed behind the mesh wherever the mask is set; beyond the mask only
  the circle bias applies, so grazing views of a town more than 4 km away can still show terrain.
- `public/cities/` is baked by `node scripts/build-cities.mjs` (60 MB); rerun if ICGC updates.
- Where the mesh ends, the terrain shows a step of a few metres.
- The 2014–2016 captures (Girona, Lleida, Tarragona…) are coarse; the 2019–2020 ones
  (Olot, Figueres, Reus…) are much sharper.
- Barcelona's blocks are 3D Tiles 1.1, so the library logs a "limited support" warning;
  they render fine.

## Loading

- Elevation tiles come from AWS us-east-1 (~0.6 s each); terrain settle time after a teleport is
  ~4–6 s and is limited by orthophoto requests to ICGC (HTTP/1.1, 6 connections) and the level-by-level
  refinement. Ideas: prefetch tiles ahead of the aircraft, drop stale requests when flying fast.

## Smaller items

- Boats and other objects over water show as spikes in surface models: consider masking
  water cells (low z + no ground return) to sea level.
- Test in a real browser (only headless Chrome so far) and with a gamepad.
