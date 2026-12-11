# Catalonia flight · exploration mode

Arcade flight over real terrain in three.js (WebGL2). No crashes: you skim over the ground.

```sh
npm install
npm run dev      # http://localhost:5174
npm run build:pages   # static build for GitHub Pages → ../docs (no LiDAR point clouds)
```

## Controls

| Input | Action |
|---|---|
| ↑ / ↓ | pitch (↑ = nose down, flight-stick style; "Invert pitch" in the menu) |
| ← / → or A / D | bank and turn (wings level when released) |
| Q / E | rudder |
| W / S | throttle |
| Shift (hold) | turbo ×4 for fast travel |
| Space (hold) | super turbo ×32 |
| C | camera: chase · cockpit · cinematic (scroll = chase distance) |
| click the view | mouse flight (Esc releases) |
| 1–9 / "Go to" menu | jump to a place |
| R / "Guided route" menu | start or stop route 1; follow the orange arrow and pillar |
| N | skip to the next route waypoint |
| F | save a screenshot (PNG) of the view, without the aircraft, route markers or panels |
| L | copy the current position as a `places.ts` line (also `where()` in the browser console) |
| P / H | pause / help |

A gamepad also works: left stick pitch/roll, right stick yaw, triggers throttle, A turbo, B super turbo.

## Data layers

1. **Everywhere** (streamed live, no preprocessing):
   - elevation from [AWS Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) (Terrarium, ~30 m here);
   - imagery from the ICGC orthophoto tiles (`geoserveis.icgc.cat/.../mapa-base/wmts/orto/MON3857NW`, zoom up to 19).
2. **LiDAR regions** (`public/regions/`, built offline):
   - a LiDAR elevation model replaces the 30 m elevation there. Built with `--surface` (both bundled regions), it is the highest return per cell, so buildings, trees and palms have real height in the textured terrain; a 3×3 median removes masts and wires;
   - cells with no returns (open sea) fall back to the global elevation;
   - terrain tiles refine one zoom level further (two for 1 m models), with 64×64 grids.
3. **LiDAR points:** vegetation and buildings from the region's COPC file, streamed with the viewer's LOD code. Ground and noise classes are hidden. Points fade out after ~0.9 km so the photo texture takes over.

4. **3D city models** (streamed live): ICGC's photo-textured meshes
   (`geoserveis.icgc.cat/servei/catalunya/ciutats/3dtiles/v1/tilesetV1.0.json`, 3D Tiles) for 29 towns,
   with Barcelona split into its 7 blocks (`src/cities.ts`, `3d-tiles-renderer`):
   - each town gets its own loader when the camera is within 9 km of it (dropped beyond 13 km);
   - every tile is placed with an ECEF → UTM transform linearised at its own centre, and heights go
     from ellipsoidal to sea level with an EGM2008 grid (`src/geoid.ts`, ~46–54 m here);
   - under loaded towns the terrain's depth is pushed back 30 m+ so the mesh's own ground wins;
   - the visible ground (camera clamp, skimming) is the city mesh where there is one;
   - the "Detail" slider also sets their screen-space error (6 px at the default);
   - coverage shows as blue circles on the minimap. Vilanova i la Geltrú is not covered.

The world frame is ETRS89 / UTM 31N metres (`src/geo.ts`), the LiDAR's own CRS. Web Mercator tile vertices are projected into it.

## Adding a LiDAR region

```sh
scripts/build-region.sh <name> <minE_km> <minN_km> <maxE_km> <maxN_km> [--download] [--copc existing.copc.laz] [--surface] [--res m]
# the bundled ones:
scripts/build-region.sh pedraforca 391 4675 395 4678 --surface --res 2 --copc ../viewer/public/data/cloud.copc.laz
LAZ_DIR=~/Downloads/laz/vilanova scripts/build-region.sh vilanova 391 4562 396 4567 --surface --res 1
```

How the script works:
- It finds the 1 km tiles in ICGC's index and looks for them in `$LAZ_DIR` (default `~/Downloads/laz`). It lists any that are missing; `--download` fetches them from `datacloud.icgc.cat` (~370 MB per km²).
- It builds the DEM and COPC files with PDAL and GDAL, and registers the region in `public/regions/regions.json`.

ICGC server layout, for reference:
- file pattern: `laz_unzip/full10km{E//10}{(N//10)%100}/lidar-territorial-v3r1-full1km{E}{N%1000}-2021-2023.laz`;
- 33,122 tiles, 12.3 TB in total;
- no CORS headers, so the files can't be streamed into the browser directly.

## Guided routes

`src/route.ts` holds the routes. Route 1 runs Lleida → Balaguer → Pedraforca → Figueres → Girona →
Barcelona → Vilanova i la Geltrú → Reus → Tarragona. An arrow in the upper view points at the next waypoint
(tilted towards a suggested altitude), a light pillar marks it, the compass shows ◆ at its bearing, and the
minimap draws the route. Flying within 1.5 km (2.5 km at Pedraforca) ticks it off.
