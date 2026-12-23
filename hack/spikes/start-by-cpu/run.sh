#!/usr/bin/env bash
# The cold start plan's spike of a start's time by CPU, on the dev cluster: both inline cases at 128 MB, their pods set
# to 100m, 250m, 500m, one and two CPUs, in gVisor and without, each called from zero by the cold start benchmark
# (hack/k8s/cold-start-benchmark.sh --cpu), which splits each wait into its stages. Beside them, an empty container's
# start, the node's own pause image, from the pod's write to its readiness as a watch sees it, at 100m and at a CPU:
# what the scheduler, the sandbox and the kubelet take before any runtime. The curve sizes the plan's boost: how much
# of a start each CPU takes away, and what no CPU shortens. Its tables land in hack/.spikes/start-by-cpu.
#   hack/spikes/start-by-cpu/run.sh [--calls 5]      # about 50 minutes at five calls a cell
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../../k8s/env.sh"
repo="$FF_REPO_ROOT"
source "$repo/hack/lib/spikes.sh"
spike_work start-by-cpu
calls=5
[ "${1:-}" = --calls ] && calls="${2:?--calls takes a number}"
ns=ff-spike-start-by-cpu
pause_image=docker.io/rancher/mirrored-pause:3.10.2

"$repo/hack/k8s/cold-start-benchmark.sh" --case inline-ts,inline-python --memory 128 --sandbox gvisor,none \
  --cpu 100m,250m,500m,1,2 --calls "$calls" --out "$work"

# The empty container: a pod's write to Ready, in milliseconds on this machine's clock, as kubectl's watch sees it.
trap 'kubectl delete namespace "$ns" --ignore-not-found --wait=false >/dev/null 2>&1 || true' EXIT
kubectl create namespace "$ns" >/dev/null
{
  echo "| empty container | cpu | write to Ready, ms, each call | median |"
  echo "|---|---|---|---|"
} >"$work/empty.md"
for sandbox in gvisor none; do
  for cpu in 100m 1; do
    times=()
    for i in $(seq 1 "$calls"); do
      name="empty-$sandbox-${cpu}-$i"
      class=""
      [ "$sandbox" = none ] || class="runtimeClassName: $sandbox"
      start="$(date +%s%3N)"
      kubectl -n "$ns" apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Pod
metadata: { name: $name }
spec:
  $class
  containers:
    - name: empty
      image: $pause_image
      imagePullPolicy: IfNotPresent
      resources: { requests: { cpu: $cpu, memory: 32Mi }, limits: { cpu: $cpu, memory: 32Mi } }
YAML
      kubectl -n "$ns" wait --for=condition=Ready "pod/$name" --timeout=60s >/dev/null
      times+=("$(($(date +%s%3N) - start))")
      kubectl -n "$ns" delete pod "$name" --wait=true >/dev/null
    done
    median="$(printf '%s\n' "${times[@]}" | sort -n | awk '{a[NR] = $1} END {print (NR % 2 ? a[(NR + 1) / 2] : (a[NR / 2] + a[NR / 2 + 1]) / 2)}')"
    echo "| ${sandbox} | $cpu | ${times[*]} | $median |" >>"$work/empty.md"
  done
done
cat "$work/empty.md"
