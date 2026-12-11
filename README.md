# Catalonia LiDAR: point-cloud viewers and flight sim

Browser apps (three.js, WebGL2, TypeScript, Vite) built around the ICGC's open LiDAR data for
Catalonia. Each app is a separate npm project with its own README.

| App | Port | What it is |
|---|---|---|
| [`viewer/`](viewer/README.md) | 5173 | COPC point-cloud viewer: streams a COPC file with HTTP Range requests and decodes LAZ in Web Workers (laz-perf). LOD streaming, eye-dome lighting, colour modes, picking, measuring. Data: 12 tiles around Pedraforca (228.6 M points). |
| [`viewer2/`](viewer2/README.md) | 5175 | Copy of the viewer for a single tile (393563, Vilanova i la Geltrú, 16.1 M points). |
| [`viewer3/`](viewer3/README.md) | 5176 | Copy of the viewer for 64 older ICGC "lidarcat v01" 2 km tiles (2015, no RGB). |
| [`flightsim/`](flightsim/README.md) | 5174 | Arcade flight over all of Catalonia: streamed elevation and orthophotos, LiDAR detail regions (Pedraforca, Vilanova), ICGC 3D city models for 30 towns, guided routes, minimap. |

## Live demo

The flight sim is published with GitHub Pages from the `docs/` folder:
**https://rrafols.github.io/cat_flight_sim/** (once Pages is enabled; see below).
The web build has the 3D cities and the Pedraforca LiDAR elevation model, but no LiDAR point clouds
(too large for GitHub Pages).

## Quick start

```sh
cd flightsim          # or viewer, viewer2, viewer3
npm install
npm run dev
```

The flight sim works straight after cloning: elevation, imagery and 3D cities stream from public
servers. Its LiDAR detail regions and the viewers need local data (see below).

Requirements: Node 20+ and a WebGL2 browser. Building data also needs PDAL and GDAL
(`brew install pdal gdal`).

### GitHub Pages

`docs/` is a build of `flightsim/`, committed so GitHub Pages can serve it. Rebuild it after
changing the sim:

```sh
cd flightsim && npm run build:pages    # → ../docs
```

The build uses relative paths, copies the 3D city index, and keeps only LiDAR elevation models
under 50 MB (point clouds are left out). To publish: repository **Settings → Pages → Build and
deployment → Deploy from a branch → `main` / `/docs`**.

## Data that is not in the repository

LiDAR tiles and everything derived from them are several GB, so `.gitignore` keeps them out:

| Missing after a clone | Rebuild with |
|---|---|
| ICGC LiDAR tiles `*.laz` in the repository root (Pedraforca) and in `vilanova/` | Download from ICGC (`datacloud.icgc.cat`), or `flightsim/scripts/build-region.sh … --download` |
| `viewer/public/data/cloud.copc.laz` (and viewer2/viewer3) | `npm run build:copc` in each viewer |
| `flightsim/public/regions/*.copc.laz`, `*.dem.bin` | `flightsim/scripts/build-region.sh` (commands in flightsim's README) |
| `flightsim/.cache/` | Recreated by `build-region.sh` |

`flightsim/public/cities/` (the baked index of ICGC's 3D city tilesets) is committed; regenerate it
with `node flightsim/scripts/build-cities.mjs` if ICGC updates the models.

Coordinates throughout are ETRS89 / UTM zone 31N (EPSG:25831), the CRS of the ICGC LiDAR.

## Repository layout

```
.
├── README.md, LICENSE, NOTICE, .gitignore
├── docs/                 GitHub Pages build of flightsim (npm run build:pages)
├── *.laz                 ICGC LiDAR tiles, Pedraforca (ignored)
├── vilanova/             ICGC LiDAR tiles, Vilanova i la Geltrú (ignored)
├── viewer/  viewer2/  viewer3/
│   ├── src/              COPC reader, decoder worker, LOD, shaders, UI
│   ├── scripts/          build-copc.sh (PDAL)
│   └── public/data/      cloud.copc.laz (ignored)
└── flightsim/
    ├── src/              terrain, LiDAR regions, 3D cities, aircraft, routes, minimap
    ├── scripts/          build-region.sh (LiDAR regions), build-cities.mjs (3D city index)
    └── public/           regions/ (ignored data + regions.json), cities/ (baked index)
```

## Data sources, licences and attribution

ICGC states that its geoinformation is licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), "with some exceptions, such as the orthophotos
of American flights, certain topographic maps 1:1,000, etc."
([Re-use of the information](https://www.icgc.cat/en/ICGC/Public-Information/Transparency/Re-use-information)).
CC BY 4.0 allows any use, including commercial, if you credit the source, link the licence and say
what you changed. ICGC's page does not mention the 3D city models specifically, nor terms for its
web services beyond warning that exceptionally heavy use may be slowed or blocked.

| Data | Source | Used by |
|---|---|---|
| LiDAR territorial v3r1 (2021–2023), lidarcat v01 (2015) | ICGC, `datacloud.icgc.cat` | viewers; flightsim LiDAR regions |
| Orthophotos, topographic map tiles | ICGC WMTS, `geoserveis.icgc.cat` | flightsim terrain and minimap |
| Photo-textured 3D city models (3D Tiles) | ICGC, `geoserveis.icgc.cat/servei/catalunya/ciutats/3dtiles` | flightsim |
| Global elevation (Terrarium) | [AWS Terrain Tiles](https://registry.opendata.aws/terrain-tiles/), several sources | flightsim terrain |

Credit lines, following the format on ICGC's page:

> LiDAR territorial v3r1, Orthophoto of Catalonia and 3D city models of the Institut Cartogràfic i
> Geològic de Catalunya (ICGC), used under a CC BY 4.0 license. Point clouds converted to COPC;
> 3D city tileset indexes merged; meshes reprojected to ETRS89 / UTM 31N in the browser.

The derived data (`flightsim/public/cities/` in this repository, and the COPC files and DEM grids the
scripts build) needs the same credit. The 3D city models are assumed to fall under ICGC's general
CC BY 4.0 terms; ICGC does not state this for them explicitly, so confirm with ICGC before publishing. For the Terrain Tiles, follow
the attribution listed on the AWS registry page. The apps show © ICGC on screen.

## License

The code is licensed under the [Apache License 2.0](LICENSE). The ICGC-derived data
(`flightsim/public/cities/` and anything the scripts build from ICGC LiDAR) stays under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) and needs the credit above; see [NOTICE](NOTICE).
