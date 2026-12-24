#!/usr/bin/env bash
# The cold start benchmark (BE/scripts/cold-start-benchmark.ts) against the dev cluster: each function scaled to zero,
# then called through the backend's own driver, each call's wait timed stage by stage. Re-imports the runtime images
# first, and makes sure the development registry runs, as test-it.sh does. The packaged cases' zips are made by
# ff package from hack/k8s/cold-start/<case>, with $FF_BIN (cli/target/release/ff by default). Its functions go in a
# namespace of their own, deleted at the end; its tables go to hack/.cold-start, or --out.
#   hack/k8s/cold-start-benchmark.sh [--case inline-ts,inline-python|all] [--memory 128,512,1024]
#     [--sandbox gvisor,none] [--target latest,version] [--calls 5] [--at-once 1] [--out <folder>]
#     [--start-cpu 0,1000]
# Each pod starts at a whole CPU and is lowered to its size's once its code has loaded, as the backend's: --start-cpu 0
# makes them at their size's CPU throughout, as before.
# The cases: inline-ts and inline-python, as the console makes a function; zip-js, zip-js-s3 (the AWS SDK's S3
# client) and zip-python-boto3, as ff package makes a zip. The dev node's memory (FF_NODE_MEMORY) may not hold the
# larger sizes several at once.
# With --api, through an FF's API instead, which it doesn't run beside: one inline case, each call's whole wait, in an
# account whose plan's idle window is a few seconds; its API key read from --key-file, never printed.
#   hack/k8s/cold-start-benchmark.sh --api https://api.example --key-file <file> [--case inline-ts] [--calls 20]
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"
# The paths given are the caller's: the benchmark runs from BE/.
export FF_CALLER_DIR="$PWD"

for arg in "$@"; do
  if [ "$arg" = --api ]; then
    cd "$FF_REPO_ROOT/BE"
    exec npx ts-node scripts/cold-start-benchmark.ts "$@"
  fi
done

MIN_MEM_AVAILABLE_MB="${MIN_MEM_AVAILABLE_MB:-3000}" "$FF_REPO_ROOT/hack/check-resources.sh"
"$FF_REPO_ROOT/hack/k8s/load-images.sh" >/dev/null
# Functions' code reaches their pods as images (ADR 0003): the benchmark pushes its own to the development registry.
"$FF_REPO_ROOT/hack/k8s/registry-up.sh" >/dev/null

# The packaged cases asked for, made by ff package as a customer makes one; Python's with --container, which compiles
# its bytecode with the runtime's Python, 3.13, whatever this machine's is, as ff's documents advise.
cases=inline-ts,inline-python
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  if [ "${args[$i]}" = --case ] && [ $((i + 1)) -lt ${#args[@]} ]; then cases="${args[$((i + 1))]}"; fi
done
packages="$FF_REPO_ROOT/hack/.cold-start/packages"
for packaged in zip-js:index.handler zip-js-s3:index.handler zip-python-boto3:app.handler; do
  name="${packaged%%:*}"
  case ",$cases," in
    *",$name,"* | *",all,"*) ;;
    *) continue ;;
  esac
  ff="${FF_BIN:-$FF_REPO_ROOT/cli/target/release/ff}"
  if [ ! -x "$ff" ]; then
    echo "the case $name is made by ff package, and $ff is missing: build it (cd cli && cargo build --release), or set FF_BIN" >&2
    exit 1
  fi
  mkdir -p "$packages"
  built=()
  [[ $name = zip-python-* ]] && built=(--container)
  "$ff" package "$FF_REPO_ROOT/hack/k8s/cold-start/$name" "${built[@]}" --handler "${packaged#*:}" --zip "$packages/$name.zip" >/dev/null
done

cd "$FF_REPO_ROOT/BE"
npx ts-node scripts/cold-start-benchmark.ts --packages "$packages" "$@"
