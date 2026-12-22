#!/usr/bin/env bash
# The cold start plan's spike of code prepared before its pod starts, on the dev cluster, each package timed from
# zero by the cold start benchmark at 128 MB in gVisor (hack/k8s/cold-start-benchmark.sh --package), which splits
# each wait into its stages; the load is the stage that changes.
#   Python, the boto3 case (hack/k8s/cold-start/zip-python-boto3), as ff package makes it today, and with bytecode
#   compiled by the runtime's own Python at /var/task, where the code runs: time-stamped from its files as they
#   are, time-stamped from files dated at the epoch, as the code image dates every file, checked against a hash of
#   its source, and unchecked.
#   Node.js, the inline TypeScript case, as today (function.ts alone, the runtime loads its compiler), and with the
#   function.js the runtime's own transpile makes beside it, which the runtime takes first: its source map inline,
#   and without one.
# Its tables, and the packages' sizes, land in hack/.spikes/prepared-code.
#   hack/spikes/prepared-code/run.sh [--calls 5] [--cpu 1]   # about 25 minutes at five calls a package; --cpu sets the
#   pods' CPU, as the boost would give it at start
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../../k8s/env.sh"
repo="$FF_REPO_ROOT"
source "$repo/hack/lib/spikes.sh"
spike_work prepared-code
calls=5
cpu=()
while [ $# -gt 0 ]; do
  case "$1" in
    --calls) calls="${2:?--calls takes a number}"; shift 2 ;;
    --cpu) cpu=(--cpu "${2:?--cpu takes a CPU, such as 1 or 500m}"); shift 2 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
ff="${FF_BIN:-$repo/cli/target/release/ff}"
python_image="${K8S_RUNTIME_IMAGE_PYTHON:-ff-runtime-python:3.13-v3}"
node_image="${K8S_RUNTIME_IMAGE_NODEJS:-ff-runtime-nodejs:24-v3}"
user="$(id -u):$(id -g)"

"$repo/hack/check-resources.sh"
# Zips by Python's zipfile, which every machine here has where zip and unzip may be missing. A file dated before 1980,
# as the epoch, is stored at 1980, the format's first day: the code's image dates every file at the epoch anyway.
unzip_to() { python3 -I -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$1" "$2"; }
zip_dir() { # <folder> <zip>: the folder's files, named from inside it
  python3 -I - "$1" "$2" <<'PY'
import os, sys, zipfile
root, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, strict_timestamps=False) as z:
    for top, dirs, files in sorted(os.walk(root)):
        dirs.sort()
        for name in sorted(files):
            path = os.path.join(top, name)
            z.write(path, os.path.relpath(path, root))
PY
}
zip_count() { python3 -I -c 'import sys, zipfile; print(len(zipfile.ZipFile(sys.argv[1]).namelist()))' "$1"; }
rm -rf "$work/py" "$work/js" "$work"/*.zip
mkdir -p "$work/py" "$work/js"

# Python: the package as ff package makes it, then each kind of bytecode beside its sources.
"$ff" package "$repo/hack/k8s/cold-start/zip-python-boto3" --handler app.handler --zip "$work/py-none.zip" >/dev/null
compile() { # <name> <touch to the epoch first: yes|no> [compileall's options]
  local dir="$work/py/$1"
  mkdir -p "$dir"
  unzip_to "$work/py-none.zip" "$dir"
  [ "$2" = yes ] && find "$dir" -exec touch -h -d @0 {} +
  docker run --rm --network none --user "$user" -v "$dir:/var/task" --entrypoint python3 "$python_image" \
    -m compileall -q -j 0 "${@:3}" /var/task >/dev/null
  zip_dir "$dir" "$work/py-$1.zip"
}
compile timestamp no
compile timestamp-epoch yes
compile checked-hash no --invalidation-mode checked-hash
compile unchecked-hash no --invalidation-mode unchecked-hash

# Node.js: the inline case's function.ts, alone and with the runtime's own transpile of it beside it.
mkdir -p "$work/js/ts" "$work/js/js-map" "$work/js/js"
printf '%s\n' 'export const handler = async (event: unknown) => ({ ok: true, event });' >"$work/js/ts/function.ts"
cp "$work/js/ts/function.ts" "$work/js/js-map/"
docker run --rm --network none --user "$user" -v "$work/js/js-map:/var/task" --entrypoint node "$node_image" -e '
  const fs = require("node:fs");
  const { transpile } = require("/opt/ff/dist/ts-hook");
  const source = fs.readFileSync("/var/task/function.ts", "utf8");
  fs.writeFileSync("/var/task/function.js", transpile(require("/opt/ff/node_modules/typescript"), source, "/var/task/function.ts"));'
cp "$work/js/js-map/function.ts" "$work/js/js/"
grep -v '^//# sourceMappingURL=' "$work/js/js-map/function.js" >"$work/js/js/function.js"
for name in ts js-map js; do zip_dir "$work/js/$name" "$work/js-$name.zip"; done

{
  echo "| package | bytes | files |"
  echo "|---|---|---|"
  for zip in "$work"/*.zip; do
    echo "| $(basename "$zip" .zip) | $(stat -c %s "$zip") | $(zip_count "$zip") |"
  done
} | tee "$work/sizes.md"

packages=()
for mode in none timestamp timestamp-epoch checked-hash unchecked-hash; do packages+=("$work/py-$mode.zip:python:app.handler"); done
for name in ts js-map js; do packages+=("$work/js-$name.zip:nodejs:function.handler"); done
"$repo/hack/k8s/cold-start-benchmark.sh" --package "$(IFS=,; echo "${packages[*]}")" --memory 128 --sandbox gvisor \
  --calls "$calls" "${cpu[@]}" --out "$work"
