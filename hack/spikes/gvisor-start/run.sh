#!/usr/bin/env bash
# The cold start plan's spike of gVisor's settings, on the dev cluster: runsc handlers of the spike's own beside FF's,
# each with one setting changed, each behind a RuntimeClass gvisor-spike-<name>, and both inline cases timed from
# zero under each by the cold start benchmark at 128 MB, beside FF's own gvisor class, for the sandbox's boot and a
# start's other stages. The settings, gVisor's release 20260928.0:
#   exclusive      file-access-mounts = "exclusive": the sandbox caches every mount's files as its own, the code's
#                  image, /tmp and the database CA's Secret alike, and sees no change made from outside
#   overlay-memory overlay2 = "root:memory": the root file system's upper layer in the sandbox's memory, not in a file
#   overlay-none   overlay2 = "none": no overlay, the root file system through the gofer
#   kvm            platform = "kvm": the sandbox's system calls by the processor's virtualisation, not systrap
# Loading the handlers restarts the cluster's node once, and taking them away once more, about 30 s each, so the
# spike refuses to start while another FF suite or benchmark has pods in the cluster. What it found lands in
# hack/.spikes/gvisor-start; its README lists a function pod's mounts, and who may change each.
#   hack/spikes/gvisor-start/run.sh [--calls 5] [--cpu 1] [--keep]   # about 30 minutes at five calls; --cpu sets the
#   pods' CPU, as the boost would give it at start; --keep leaves the handlers
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../../k8s/env.sh"
repo="$FF_REPO_ROOT"
source "$repo/hack/lib/spikes.sh"
spike_work gvisor-start
calls=5
cpu=()
keep=false
while [ $# -gt 0 ]; do
  case "$1" in
    --calls) calls="${2:?--calls takes a number}"; shift 2 ;;
    --cpu) cpu=(--cpu "${2:?--cpu takes a CPU, such as 1 or 500m}"); shift 2 ;;
    --keep) keep=true; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
node="k3d-$FF_CLUSTER_NAME-server-0"
dropin=/var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.d/20-gvisor-spike.toml
configs=/etc/gvisor-spike
declare -A settings=(
  [exclusive]='file-access-mounts = "exclusive"'
  [overlay-memory]='overlay2 = "root:memory"'
  [overlay-none]='overlay2 = "none"'
  [kvm]='platform = "kvm"'
)

"$repo/hack/check-resources.sh"
# Another run's pods are running or starting: a pod whose image can't be pulled, as an old account's can be, is
# no one's run.
busy="$(kubectl get pods -A -l ff.dev/function-id -o json | jq '[.items[] | select(.status.phase == "Running" or
  (.status.phase == "Pending" and ([.status.containerStatuses[]?.state.waiting.reason] |
    any(. == "ErrImagePull" or . == "ImagePullBackOff") | not)))] | length')"
if [ "$busy" -gt 0 ]; then
  echo "the cluster runs $busy function pod(s): another suite or benchmark is at work; run this when it ends" >&2
  exit 1
fi

restart() {
  echo "restarting $FF_CLUSTER_NAME to load containerd's configuration"
  k3d cluster stop "$FF_CLUSTER_NAME" >/dev/null
  k3d cluster start "$FF_CLUSTER_NAME" >/dev/null
  kubectl wait --for=condition=Ready node --all --timeout=180s >/dev/null
}
remove() {
  for name in "${!settings[@]}"; do kubectl delete runtimeclass "gvisor-spike-$name" --ignore-not-found >/dev/null; done
  if docker exec "$node" test -e "$dropin"; then
    docker exec "$node" rm -rf "$dropin" "$configs"
    restart
  fi
}
$keep || trap remove EXIT

# The handlers, each reading its own settings file, as containerd's runsc shim takes one.
text="version = 3"
docker exec "$node" mkdir -p "$configs"
for name in "${!settings[@]}"; do
  printf '[runsc_config]\n  %s\n' "${settings[$name]}" | docker exec -i "$node" sh -c "cat > $configs/$name.toml"
  text+="
[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runsc-spike-$name]
  runtime_type = \"io.containerd.runsc.v1\"
[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runsc-spike-$name.options]
  TypeUrl = \"io.containerd.runsc.v1.options\"
  ConfigPath = \"$configs/$name.toml\""
done
if [ "$(docker exec "$node" cat "$dropin" 2>/dev/null || true)" != "$text" ]; then
  printf '%s\n' "$text" | docker exec -i "$node" sh -c "cat > $dropin"
  restart
fi
classes=gvisor
for name in "${!settings[@]}"; do
  kubectl apply -f - >/dev/null <<YAML
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata: { name: gvisor-spike-$name }
handler: runsc-spike-$name
overhead: { podFixed: { memory: 40Mi, cpu: 25m } }
scheduling: { nodeSelector: { ff.dev/gvisor: "true" } }
YAML
  classes+=",gvisor-spike-$name"
done

"$repo/hack/k8s/cold-start-benchmark.sh" --case inline-ts,inline-python --memory 128 --sandbox "$classes" --calls "$calls" "${cpu[@]}" \
  --out "$work" | tee "$work/benchmark.log"
