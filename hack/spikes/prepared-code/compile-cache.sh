#!/usr/bin/env bash
# The prepared-code spike's last question: what Node.js's compile cache for the runtime's own code does to a start in
# gVisor, the cache built ahead and read-only. The cache is filled once, by the runtime's image under Docker, as the
# user the pods run as, from a warm-up handler that isn't the one timed, so that only the runtime's own files are in
# it, as an image would carry them. Node.js writes its cache when the process ends, so the runtime is stopped by a
# signal it answers, not killed. Then a pod a start, in gVisor at 128 MB, each mounting the cache read-only from a
# ConfigMap, half with NODE_COMPILE_CACHE pointing at it and half without, alternating: from the start of the
# container's first process to "runtime listening" and to "function initialized", read from the runtime's log, on
# the sandbox's clock. Once more with Node.js's own report of the cache's hits.
# It works in a namespace of its own, deleted at the end; the times land in hack/.spikes/prepared-code/compile-cache.
#   hack/spikes/prepared-code/compile-cache.sh [--starts 12] [--cpu 100m ...]   # about 6 minutes at 12 a way, 2 CPUs
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../../k8s/env.sh"
repo="$FF_REPO_ROOT"
source "$repo/hack/lib/spikes.sh"
spike_work prepared-code
out="$work/compile-cache"
ns="ff-spike-compile-cache"
image="${K8S_RUNTIME_IMAGE_NODEJS:-ff-runtime-nodejs:24-v3}"
starts=12
cpus=()
while [ $# -gt 0 ]; do
  case "$1" in
    --starts) starts="${2:?--starts takes a number}"; shift 2 ;;
    --cpu) cpus+=("${2:?--cpu takes a CPU, such as 1 or 100m}"); shift 2 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
[ "${#cpus[@]}" -gt 0 ] || cpus=(100m 1)

"$repo/hack/check-resources.sh"
rm -rf "$out"
mkdir -p "$out/warm" "$out/task"
printf '%s\n' 'exports.handler = async () => "warm";' >"$out/warm/function.js"
printf '%s\n' 'exports.handler = async (event) => ({ ok: true, event });' >"$out/task/function.js"

# The cache, filled under Docker in the container's own /tmp and copied out once the runtime has ended.
fill="ff-spike-compile-cache-fill"
docker rm -f "$fill" >/dev/null 2>&1 || true
docker create --name "$fill" --network none -e NODE_COMPILE_CACHE=/tmp/cache -e LAMBDA_TASK_ROOT=/tmp/warm \
  "$image" >/dev/null
docker cp "$out/warm/." "$fill:/tmp/warm"
docker start "$fill" >/dev/null
for _ in $(seq 1 60); do
  docker logs "$fill" 2>&1 | grep 'function initialized' >/dev/null && break
  sleep 0.5
done
docker stop -t 10 "$fill" >/dev/null
docker cp "$fill:/tmp/cache" "$out/cache"
docker rm "$fill" >/dev/null
folder="$(cd "$out/cache" && ls)"
echo "cache: $folder, $(find "$out/cache" -type f | wc -l) entries, $(du -sk "$out/cache" | cut -f1) KB"

trap 'kubectl delete namespace "$ns" --ignore-not-found --wait=false >/dev/null 2>&1 || true' EXIT
kubectl create namespace "$ns" >/dev/null
kubectl -n "$ns" create configmap task --from-file="$out/task/function.js" >/dev/null
kubectl -n "$ns" create configmap cache --from-file="$out/cache/$folder" >/dev/null
# The ConfigMap's keys back in their folder, as Node.js looks for them: <cache>/<version folder>/<entry>.
items="$(cd "$out/cache/$folder" && for f in *; do printf '{"key":"%s","path":"%s/%s"},' "$f" "$folder" "$f"; done)"
items="[${items%,}]"

# start <name> <cpu> <cache: on|off> [debug]: one pod, as a function's pod at 128 MB, until its code is loaded; prints
# its two times, or its log with Node.js's report of the cache when asked for it.
start() {
  local env='[]'
  [ "$3" = on ] && env='[{"name":"NODE_COMPILE_CACHE","value":"/cache"}]'
  [ "${4:-}" = debug ] && env="$(jq -c '. + [{"name":"NODE_DEBUG_NATIVE","value":"COMPILE_CACHE"}]' <<<"$env")"
  kubectl -n "$ns" apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Pod
metadata: { name: $1 }
spec:
  runtimeClassName: gvisor
  restartPolicy: Never
  automountServiceAccountToken: false
  securityContext: { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001, seccompProfile: { type: RuntimeDefault } }
  containers:
    - name: function
      image: $image
      imagePullPolicy: IfNotPresent
      command: [sh, -c, 'echo "T0 \$(date +%s%3N)"; exec node /opt/ff/dist/main.js']
      env: $env
      resources:
        requests: { cpu: "$2", memory: 128Mi }
        limits: { cpu: "$2", memory: 128Mi }
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: [ALL] } }
      volumeMounts:
        - { name: code, mountPath: /var/task, readOnly: true }
        - { name: cache, mountPath: /cache, readOnly: true }
        - { name: tmp, mountPath: /tmp }
  volumes:
    - { name: code, configMap: { name: task } }
    - { name: cache, configMap: { name: cache, items: $items } }
    - { name: tmp, emptyDir: { sizeLimit: 512Mi } }
EOF
  local log=""
  for _ in $(seq 1 120); do
    log="$(kubectl -n "$ns" logs "$1" 2>/dev/null || true)"
    grep 'function initialized' >/dev/null <<<"$log" && break
    sleep 0.5
  done
  kubectl -n "$ns" delete pod "$1" --wait=true >/dev/null
  if [ "${4:-}" = debug ]; then
    printf '%s\n' "$log"
    return
  fi
  python3 -I -c '
import sys, json, datetime
t0, out = None, {}
for line in sys.stdin:
    if line.startswith("T0 "):
        t0 = int(line.split()[1])
    elif line.startswith("{"):
        entry = json.loads(line)
        at = datetime.datetime.fromisoformat(entry["time"].replace("Z", "+00:00")).timestamp() * 1000
        out[entry["msg"]] = round(at - t0)
print(out.get("runtime listening", "?"), out.get("function initialized", "?"))' <<<"$log"
}

for cpu in "${cpus[@]}"; do
  start "debug-$RANDOM" "$cpu" on debug >"$out/debug-$cpu.log"
  : >"$out/times-$cpu.txt"
  for i in $(seq 1 "$starts"); do
    echo "off $(start "off-$i" "$cpu" off)" >>"$out/times-$cpu.txt"
    echo "on $(start "on-$i" "$cpu" on)" >>"$out/times-$cpu.txt"
  done
done

# The medians, and a bootstrap's 90% interval for the difference, the cache's starts less the others.
python3 -I - "$out" "${cpus[@]}" <<'PY' | tee "$out/results.md"
import random, statistics, sys
random.seed(7)
out, cpus = sys.argv[1], sys.argv[2:]
print("| CPU | starts a way | to listening, without | with | difference [90%] | to loaded, without | with | difference [90%] |")
print("|---|---|---|---|---|---|---|---|")
for cpu in cpus:
    times = {"on": [], "off": []}
    for line in open(f"{out}/times-{cpu}.txt"):
        way, listening, loaded = line.split()
        if listening != "?" and loaded != "?":
            times[way].append((int(listening), int(loaded)))
    cells = [cpu, str(min(len(times["on"]), len(times["off"])))]
    for j in (0, 1):
        on = [t[j] for t in times["on"]]
        off = [t[j] for t in times["off"]]
        diffs = sorted(statistics.median(random.choices(on, k=len(on))) - statistics.median(random.choices(off, k=len(off)))
                       for _ in range(4000))
        cells += [f"{statistics.median(off):.0f}", f"{statistics.median(on):.0f}",
                  f"{statistics.median(on) - statistics.median(off):+.0f} [{diffs[200]:+.0f}, {diffs[3800]:+.0f}]"]
    print("| " + " | ".join(cells) + " |")
PY
