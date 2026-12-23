#!/usr/bin/env bash
# The cold start plan's spike of the kubelet's delay and of a call sent early, on the dev cluster: a function of each
# runtime deployed and scaled from zero by the backend's driver, its pod followed by a watch, and its first call sent
# four ways (early-call.ts says which), from a client pod inside the cluster and through the API server's proxy. What
# it found lands in hack/.spikes/early-call: a table a way, and every trial's moments as JSON.
#   hack/spikes/early-call/run.sh [--calls 5] [--sandbox gvisor|none]      # about 20 minutes at five calls a way
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../../k8s/env.sh"
repo="$FF_REPO_ROOT"
source "$repo/hack/lib/spikes.sh"
spike_work early-call

"$repo/hack/check-resources.sh"
"$repo/hack/k8s/load-images.sh" >/dev/null
"$repo/hack/k8s/registry-up.sh" >/dev/null
# The API server's proxy to a pod, and the pods' logs, with the cluster's admin credentials: the backend's role may
# reach a Service through the proxy, not yet a pod.
port="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
kubectl proxy --port="$port" >"$work/proxy.log" 2>&1 &
proxy_pid=$!
trap 'kill "$proxy_pid" 2>/dev/null || true' EXIT
for _ in $(seq 1 50); do
  curl -fsS "http://127.0.0.1:$port/version" >/dev/null 2>&1 && break
  sleep 0.2
done
cd "$repo/BE"
npx ts-node --project tsconfig.json ../hack/spikes/early-call/early-call.ts --proxy "http://127.0.0.1:$port" --out "$work" "$@"
