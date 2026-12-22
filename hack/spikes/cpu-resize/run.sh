#!/usr/bin/env bash
# The cold start plan's spike of a pod's CPU resized in place, on the dev cluster (k3s, gVisor): whether a pod's CPU
# limit holds the sandbox at all, and whether a limit lowered by the pod's resize subresource holds it from then on,
# how soon, and what the pod's status says; the same raised again; a resize Kubernetes must refuse; what an account's
# quota counts while a pod's limit is above its request; and the limit a container restarted in place starts with.
# Each pod runs a loop on the Node.js runtime's image that prints how much it did in each fifth of a second, so the
# CPU it was given is read from inside the sandbox. All of it once in gVisor and once without, as cases of one table.
# It works in a namespace of its own, deleted at the end; what it found lands in hack/.spikes/cpu-resize/results.md.
#   hack/spikes/cpu-resize/run.sh [gvisor|none ...]      # both by default, about 4 minutes
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../../k8s/env.sh"
repo="$FF_REPO_ROOT"
source "$repo/hack/lib/spikes.sh"
spike_work cpu-resize
results="$work/results.md"
ns="ff-spike-cpu-resize"
image="${K8S_RUNTIME_IMAGE_NODEJS:-ff-runtime-nodejs:24-v3}"
sandboxes=("$@")
[ "${#sandboxes[@]}" -gt 0 ] || sandboxes=(gvisor none)

"$repo/hack/check-resources.sh"
"$repo/hack/k8s/load-images.sh" >/dev/null
trap 'kubectl delete namespace "$ns" --ignore-not-found --wait=false >/dev/null 2>&1 || true' EXIT
kubectl create namespace "$ns" >/dev/null
# As an account's namespace has them: a quota on requests and limits alike, and a LimitRange.
kubectl -n "$ns" apply -f - >/dev/null <<EOF
apiVersion: v1
kind: ResourceQuota
metadata: { name: quota }
spec: { hard: { pods: "20", requests.cpu: "8", limits.cpu: "8", requests.memory: 8Gi, limits.memory: 8Gi } }
---
apiVersion: v1
kind: LimitRange
metadata: { name: limits }
spec: { limits: [ { type: Container, max: { cpu: "6", memory: 10Gi } } ] }
EOF

now_ms() { date +%s%3N; }
# The loop: how many rounds of work it did per millisecond, in each fifth of a second, with the time it ends. It exits
# when /tmp/exit appears, for the container's restart in place: a signal to a container's first process is ignored.
loop='const fs = require("fs");
let start = Date.now(), n = 0;
for (;;) {
  for (let i = 0; i < 20000; i++) n++;
  const now = Date.now();
  if (now - start >= 200) {
    console.log(JSON.stringify({ t: now, rate: Math.round(n / (now - start)) }));
    if (fs.existsSync("/tmp/exit")) process.exit(1);
    n = 0;
    start = now;
  }
}'

# pod <name> <sandbox> <cpu request> <cpu limit>: a pod running the loop, its memory requested in full.
pod() {
  local class=""
  [ "$2" = none ] || class="runtimeClassName: $2"
  kubectl -n "$ns" apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Pod
metadata: { name: $1 }
spec:
  $class
  restartPolicy: Always
  containers:
    - name: loop
      image: $image
      imagePullPolicy: IfNotPresent
      command: [node, -e, $(jq -Rn --arg s "$loop" '$s')]
      resources:
        requests: { cpu: $3, memory: 128Mi }
        limits: { cpu: $4, memory: 128Mi }
EOF
  kubectl -n "$ns" wait --for=condition=Ready "pod/$1" --timeout=120s >/dev/null
}

# rates <pod> <from ms> <to ms>: the loop's rates printed between two moments, one a line.
rates() {
  kubectl -n "$ns" logs "$1" 2>/dev/null | jq -r --argjson from "$2" --argjson to "$3" 'select(.t >= $from and .t < $to) | .rate'
}
median() { sort -n | awk '{a[NR] = $1} END {if (NR == 0) print "?"; else print a[int((NR + 1) / 2)]}'; }
# settle <seconds>: the loop's rate over the next seconds, its median.
settle() { local from to; from="$(now_ms)"; sleep "$2"; to="$(now_ms)"; rates "$1" "$from" "$to" | median; }
# resize <pod> <cpu limit>: the pod's limit set through its resize subresource; prints the moment the write was answered.
resize() {
  kubectl -n "$ns" patch pod "$1" --subresource resize --type strategic \
    -p "{\"spec\":{\"containers\":[{\"name\":\"loop\",\"resources\":{\"limits\":{\"cpu\":\"$2\"}}}]}}" >/dev/null
  now_ms
}
# first_below <pod> <since ms> <rate>: milliseconds from <since> to the end of the first fifth of a second under <rate>.
first_below() {
  kubectl -n "$ns" logs "$1" 2>/dev/null |
    jq -r --argjson since "$2" --argjson rate "$3" 'select(.t > $since and .rate < $rate) | .t' | head -1 |
    awk -v since="$2" '{print $1 - since} END {if (NR == 0) print "never"}'
}
first_above() {
  kubectl -n "$ns" logs "$1" 2>/dev/null |
    jq -r --argjson since "$2" --argjson rate "$3" 'select(.t > $since and .rate > $rate) | .t' | head -1 |
    awk -v since="$2" '{print $1 - since} END {if (NR == 0) print "never"}'
}
status_cpu() { kubectl -n "$ns" get pod "$1" -o jsonpath='{.status.containerStatuses[0].resources.limits.cpu}'; }
qos() { kubectl -n "$ns" get pod "$1" -o jsonpath='{.status.qosClass}'; }

{
  echo "# A pod's CPU resized in place: results"
  echo
  echo "On $(date -u +%F), k3s $(kubectl version -o json | jq -r .serverVersion.gitVersion), gVisor ${GVISOR_RELEASE:-20260928.0}, the loop on \`$image\`, $(nproc) CPUs. The loop's rate is its rounds of work per millisecond, the median of its fifths of a second."
  echo
  echo "| | gVisor | no sandbox |"
  echo "|---|---|---|"
} >"$results"

declare -A found
for sandbox in "${sandboxes[@]}"; do
  s="$sandbox"
  echo "== $s: a pod's limit, at 100m and at a CPU, Guaranteed"
  pod "small-$s" "$s" 100m 100m
  pod "whole-$s" "$s" 1 1
  sleep 2
  small="$(settle "small-$s" 6)"
  whole="$(settle "whole-$s" 6)"
  found["$s,small"]="$small"
  found["$s,whole"]="$whole"
  found["$s,ratio"]="$(awk -v a="$whole" -v b="$small" 'BEGIN {if (b > 0) printf "%.1f", a / b; else print "?"}')"
  kubectl -n "$ns" delete pod "small-$s" "whole-$s" --wait=false >/dev/null

  echo "== $s: a Burstable pod made at a CPU, its request 99m, lowered to 100m in place, then raised again"
  pod "boost-$s" "$s" 99m 1
  found["$s,boost_qos"]="$(qos "boost-$s")"
  sleep 2
  before="$(settle "boost-$s" 4)"
  down_at="$(resize "boost-$s" 100m)"
  sleep 6
  after="$(rates "boost-$s" "$((down_at + 3000))" "$(now_ms)" | median)"
  threshold="$(( (before + after) / 2 ))"
  found["$s,before"]="$before"
  found["$s,after"]="$after"
  found["$s,down_ms"]="$(first_below "boost-$s" "$down_at" "$threshold")"
  found["$s,status_after_down"]="$(status_cpu "boost-$s")"
  up_at="$(resize "boost-$s" 1)"
  sleep 5
  found["$s,up_ms"]="$(first_above "boost-$s" "$up_at" "$threshold")"
  found["$s,status_after_up"]="$(status_cpu "boost-$s")"
  found["$s,quota_while_boosted"]="$(kubectl -n "$ns" get resourcequota quota -o jsonpath='{.status.used.limits\.cpu} of limits, {.status.used.requests\.cpu} of requests')"

  echo "== $s: a resize that would make the pod Guaranteed, refused?"
  if out="$(kubectl -n "$ns" patch pod "boost-$s" --subresource resize --type strategic \
    -p '{"spec":{"containers":[{"name":"loop","resources":{"limits":{"cpu":"99m"}}}]}}' 2>&1)"; then
    found["$s,equal"]="taken: $(qos "boost-$s"), the limit $(status_cpu "boost-$s")"
  else
    found["$s,equal"]="refused: $(grep -oE 'Forbidden: [^"]*|is invalid: [^"]*' <<<"$out" | head -1 | cut -c1-160)"
  fi

  echo "== $s: the container restarted in place, after the limit was lowered"
  resize "boost-$s" 100m >/dev/null
  sleep 3
  restarts_before="$(kubectl -n "$ns" get pod "boost-$s" -o jsonpath='{.status.containerStatuses[0].restartCount}')"
  kubectl -n "$ns" exec "boost-$s" -- node -e 'require("fs").writeFileSync("/tmp/exit", "")' >/dev/null 2>&1 || true
  for _ in $(seq 1 60); do
    [ "$(kubectl -n "$ns" get pod "boost-$s" -o jsonpath='{.status.containerStatuses[0].restartCount}')" != "$restarts_before" ] && break
    sleep 1
  done
  kubectl -n "$ns" wait --for=condition=Ready "pod/boost-$s" --timeout=60s >/dev/null || true
  sleep 1
  found["$s,restarted"]="$(settle "boost-$s" 4) (restarts $(kubectl -n "$ns" get pod "boost-$s" -o jsonpath='{.status.containerStatuses[0].restartCount}'), the limit $(status_cpu "boost-$s"))"
  kubectl -n "$ns" delete pod "boost-$s" --wait=false >/dev/null
done

cell() { local g="${found[gvisor,$1]:-not run}" n="${found[none,$1]:-not run}"; echo "| $2 | $g | $n |"; }
{
  cell small "The loop's rate, a Guaranteed pod at 100m"
  cell whole "  ... at a CPU"
  cell ratio "  ... the second over the first: about 10 if the limit holds"
  cell boost_qos "A pod at a CPU, its request 99m: its class"
  cell before "  ... its rate at a CPU"
  cell after "  ... its rate once lowered to 100m in place"
  cell down_ms "  ... ms from the write's answer to the first fifth of a second under the midpoint"
  cell status_after_down "  ... the limit the pod's status gives then"
  cell up_ms "  ... raised to a CPU again: ms to the first fifth of a second over the midpoint"
  cell status_after_up "  ... the limit the pod's status gives then"
  cell quota_while_boosted "The quota's use with the pod at a CPU"
  cell equal "A resize to a limit equal to the request, memory's equal too"
  cell restarted "The container restarted in place at 100m: its rate"
} >>"$results"
echo
cat "$results"
