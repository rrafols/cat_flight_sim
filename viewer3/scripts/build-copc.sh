#!/usr/bin/env bash
# Merge the ICGC LAZ tiles into a single COPC (Cloud Optimized Point Cloud) file.
# Noise (classes 7 and 18) is dropped: in this older dataset it spans ±600 m and would
# otherwise fill the coarse octree levels.
# Usage: scripts/build-copc.sh [input_dir] [output_file]
set -euo pipefail
IN_DIR="${1:-$(cd "$(dirname "$0")/../.." && pwd)}"
OUT="${2:-$(cd "$(dirname "$0")/.." && pwd)/public/data/cloud.copc.laz}"
mkdir -p "$(dirname "$OUT")"

FILES=$(ls "$IN_DIR"/*.laz | grep -v '\.copc\.laz$' | sed 's/.*/"&"/' | paste -sd, -)
PIPE=$(mktemp -t copc).json
cat > "$PIPE" <<JSON
[
  $FILES,
  { "type": "filters.merge" },
  { "type": "filters.expression", "expression": "Classification != 7 && Classification != 18" },
  {
    "type": "writers.copc",
    "filename": "$OUT",
    "forward": "header,scale",
    "offset_x": "auto", "offset_y": "auto", "offset_z": "auto",
    "a_srs": "EPSG:25831"
  }
]
JSON
echo "Pipeline: $PIPE"
time pdal pipeline "$PIPE" --verbose 4 2>&1 | grep -vE '^\(PDAL Debug\)' | tail -20
ls -lh "$OUT"
pdal info --summary "$OUT" | head -60
