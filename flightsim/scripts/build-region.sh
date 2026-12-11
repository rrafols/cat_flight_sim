#!/usr/bin/env bash
# Build a high-detail LiDAR region for the flight sim from ICGC "LiDAR territorial v3r1" tiles:
#   - an elevation model as raw Float32 (north-up rows, -9999 = no data):
#       default: the ground (classes 2, 8, 75), gaps filled;
#       --surface: the highest return per cell (buildings, trees, palms…), noise excluded,
#                  only small gaps filled so open water falls back to the global terrain
#   - a COPC point cloud (all classes; the sim only draws what stands above ground)
# and register it in public/regions/regions.json.
#
# Usage: scripts/build-region.sh <name> <minE_km> <minN_km> <maxE_km> <maxN_km> [--download] [--copc <existing.copc.laz>] [--surface] [--res <m>]
#   Bounds are in km, EPSG:25831 (ETRS89 / UTM 31N); max is exclusive.
#   Tiles are read from $LAZ_DIR (default ~/Downloads/laz). With --download, missing tiles are
#   fetched from datacloud.icgc.cat (avg ~370 MB per km²!). Without it, missing tiles are listed.
set -euo pipefail

NAME="$1"; MINE="$2"; MINN="$3"; MAXE="$4"; MAXN="$5"; shift 5
DOWNLOAD=0; COPC_SRC=""; SURFACE=0; RES=2
while [ $# -gt 0 ]; do
  case "$1" in
    --download) DOWNLOAD=1 ;;
    --surface) SURFACE=1 ;;
    --res) RES="$2"; shift ;;
    --copc) COPC_SRC="$2"; shift ;;
    *) echo "Unknown option $1" >&2; exit 1 ;;
  esac
  shift
done

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/public/regions"
CACHE="$ROOT/.cache"
LAZ_DIR="${LAZ_DIR:-$HOME/Downloads/laz}"
BASE="https://datacloud.icgc.cat/datacloud/lidar-territorial"
mkdir -p "$OUT" "$CACHE"

INDEX="$CACHE/icgc-lidar-index.json"
[ -f "$INDEX" ] || curl -sf -o "$INDEX" "$BASE/json_EPSG25831/lidar-territorial-v3r1-tall-2021-2023.json"

# Tiles in the box that exist in ICGC's index -> "<file> <url>" lines
TILES=$(python3 -I - "$INDEX" "$MINE" "$MINN" "$MAXE" "$MAXN" <<'PY'
import json, sys
idx, e0, n0, e1, n1 = sys.argv[1], *map(int, sys.argv[2:])
have = {f["properties"]["ID1K"] for f in json.load(open(idx))["features"]}
for e in range(e0, e1):
    for n in range(n0, n1):
        id1k = f"{e}{n % 1000:03d}"
        if id1k not in have:
            continue
        name = f"lidar-territorial-v3r1-full1km{id1k}-2021-2023.laz"
        print(name, f"https://datacloud.icgc.cat/datacloud/lidar-territorial/laz_unzip/full10km{e // 10}{(n // 10) % 100:02d}/{name}")
PY
)
[ -n "$TILES" ] || { echo "No ICGC LiDAR tiles in that box" >&2; exit 1; }
echo "$(echo "$TILES" | wc -l | tr -d ' ') tiles in region $NAME"

MISSING=$(echo "$TILES" | while read -r f u; do [ -f "$LAZ_DIR/$f" ] || echo "$f $u"; done)
if [ -n "$MISSING" ]; then
  if [ "$DOWNLOAD" = 1 ]; then
    echo "$MISSING" | while read -r f u; do
      echo "Downloading $f"
      curl -f -C - -o "$LAZ_DIR/$f.part" "$u" && mv "$LAZ_DIR/$f.part" "$LAZ_DIR/$f"
    done
  else
    echo "Missing $(echo "$MISSING" | wc -l | tr -d ' ') tiles in $LAZ_DIR (re-run with --download):" >&2
    echo "$MISSING" | awk '{print "  " $2}' >&2
    exit 1
  fi
fi
FILES_JSON=$(echo "$TILES" | awk -v d="$LAZ_DIR" '{printf "%s\"%s/%s\"", (NR>1?",":""), d, $1}')

# Ground DEM
BOUNDS="([$((MINE * 1000)),$((MAXE * 1000))],[$((MINN * 1000)),$((MAXN * 1000))])"
TMP="$CACHE/$NAME"; mkdir -p "$TMP"
if [ "$SURFACE" = 1 ]; then
  FILTER='{ "type": "filters.expression", "expression": "Classification != 7 && Classification != 18" }'
  GRID="\"output_type\": \"max\", \"window_size\": 1"
  FILL_MD=6
else
  FILTER='{ "type": "filters.range", "limits": "Classification[2:2],Classification[8:8],Classification[75:75]" }'
  GRID="\"output_type\": \"idw\", \"radius\": $(python3 -c "print($RES * 2)"), \"window_size\": 4"
  FILL_MD=100
fi
cat > "$TMP/dem.json" <<JSON
[ $FILES_JSON,
  $FILTER,
  { "type": "writers.gdal", "filename": "$TMP/dem-raw.tif", "resolution": $RES, $GRID,
    "bounds": "$BOUNDS", "nodata": -9999, "data_type": "float32" } ]
JSON
echo "Building ${RES} m $([ "$SURFACE" = 1 ] && echo surface || echo ground) model…"
time pdal pipeline "$TMP/dem.json"
gdal_fillnodata -q -md $FILL_MD "$TMP/dem-raw.tif" "$TMP/dem-filled.tif"
gdal_translate -q -of ENVI -ot Float32 "$TMP/dem-filled.tif" "$OUT/$NAME.dem.bin"
rm -f "$OUT/$NAME.dem.hdr" "$OUT/$NAME.dem.bin.aux.xml"
read -r W H < <(gdalinfo "$TMP/dem-filled.tif" | awk '/^Size is/ {gsub(",", ""); print $3, $4}')
if [ "$SURFACE" = 1 ]; then
  # 3x3 median: drops masts, poles and wires (1-2 cells wide) but keeps roofs, edges and crowns.
  python3 -I - "$OUT/$NAME.dem.bin" "$W" "$H" <<'PY'
import sys, numpy as np
path, w, h = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
d = np.fromfile(path, dtype="<f4").reshape(h, w)
v = np.where(d < -9000, np.nan, d)
p = np.pad(v, 1, mode="edge")
stack = np.stack([p[y:y + h, x:x + w] for y in range(3) for x in range(3)])
with np.errstate(all="ignore"):
    m = np.nanmedian(stack, axis=0)
out = np.where(np.isnan(v), -9999, m).astype("<f4")
out.tofile(path)
print(f"median filtered {w}x{h}")
PY
fi
read -r OX OY < <(gdalinfo "$TMP/dem-filled.tif" | awk -F"[(,)]" '/^Origin/ {print $2+0, $3+0}')

# Point cloud
COPC="$OUT/$NAME.copc.laz"
if [ -n "$COPC_SRC" ]; then
  ln -sf "$COPC_SRC" "$COPC"
elif [ ! -e "$COPC" ]; then
  echo "Building COPC…"
  cat > "$TMP/copc.json" <<JSON
[ $FILES_JSON, { "type": "filters.merge" },
  { "type": "writers.copc", "filename": "$COPC", "forward": "header,scale",
    "offset_x": "auto", "offset_y": "auto", "offset_z": "auto", "a_srs": "EPSG:25831" } ]
JSON
  time pdal pipeline "$TMP/copc.json"
fi

# Register
python3 -I - "$OUT/regions.json" "$NAME" "$MINE" "$MINN" "$MAXE" "$MAXN" "$W" "$H" "$RES" "$OX" "$OY" "$SURFACE" <<'PY'
import json, os, sys
path, name = sys.argv[1], sys.argv[2]
e0, n0, e1, n1, w, h, res, ox, oy, surface = map(float, sys.argv[3:])
regions = json.load(open(path)) if os.path.exists(path) else []
regions = [r for r in regions if r["name"] != name]
regions.append({
    "name": name,
    "bounds": [e0 * 1000, n0 * 1000, e1 * 1000, n1 * 1000],
    "dem": {"url": f"regions/{name}.dem.bin", "width": int(w), "height": int(h), "resolution": res,
            "surface": bool(surface), "nodata": -9999,
            "originE": ox, "originN": oy},  # top-left corner; rows run north to south
    "copc": f"regions/{name}.copc.laz",
})
json.dump(regions, open(path, "w"), indent=2)
print(f"Registered {name}: DEM {int(w)}x{int(h)} @ {res} m")
PY
