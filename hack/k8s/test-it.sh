#!/usr/bin/env bash
# Runs the L3 integration suites (BE: npm run test:it) against the dev cluster.
# Imports the runtime images the node lacks first: in development they have no
# registry, so anything kubelet's image GC removed could not be pulled back. Functions' code
# goes to the development registry, which it makes sure runs.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"
started_at="$(date -u +%FT%TZ)"

MIN_MEM_AVAILABLE_MB="${MIN_MEM_AVAILABLE_MB:-3000}" "$FF_REPO_ROOT/hack/check-resources.sh"
"$FF_REPO_ROOT/hack/k8s/load-images.sh"
# Functions' code reaches their pods as images (ADR 0003): the suites push them to the development registry.
"$FF_REPO_ROOT/hack/k8s/registry-up.sh"
# The sandboxed case runs where the gvisor RuntimeClass exists (hack/k8s/gvisor-up.sh).
if kubectl get runtimeclass gvisor >/dev/null 2>&1; then
  export K8S_IT_RUNTIME_CLASS="${K8S_IT_RUNTIME_CLASS:-gvisor}"
  echo "gvisor RuntimeClass found: the sandboxed case runs"
else
  echo "no gvisor RuntimeClass: the sandboxed case is skipped (hack/k8s/gvisor-up.sh installs it)"
fi
# The internet egress case needs the internet, which the cluster's pods reach through this machine.
if curl -s -m 5 -o /dev/null https://1.1.1.1; then
  export K8S_IT_INTERNET=1
  echo "internet reachable: the egress case runs"
else
  echo "no internet: the egress case is skipped"
fi
# The protocols' case runs a pod on the last release's Node.js runtime beside one on this checkout's, as during an
# upgrade: the release's public image, which the cluster's node pulls itself, with no credentials, as it pulls any
# image a pod lacks; pulled before the case, so that its wait for a ready pod doesn't include the download. Its tag
# says its protocol, which the case checks.
previous_nodejs=ghcr.io/no-on3/ff-runtime-nodejs:24-v3-ff-0.1.0
if docker exec "k3d-$FF_CLUSTER_NAME-server-0" crictl pull "$previous_nodejs" >/dev/null; then
  export K8S_IT_PREVIOUS_NODEJS="$previous_nodejs"
  echo "the last release's Node.js runtime on the node: the protocols' case runs"
else
  echo "the node couldn't pull the last release's Node.js runtime, $previous_nodejs: the protocols' case is skipped"
fi
# Customers' database server's case runs where the development one runs (hack/k8s/data-db-up.sh), the node joined.
data_db="$(docker compose --project-directory "$FF_REPO_ROOT" -f "$FF_REPO_ROOT/docker-compose.yml" --profile data ps -q data-db 2>/dev/null || true)"
if [ -n "$data_db" ] && [ -f "$FF_REPO_ROOT/hack/.data-db/ca.crt" ]; then
  export K8S_IT_DATA_DB="${FF_DATA_DB_ADDRESS:-10.199.0.10}" K8S_IT_DATA_DB_CA="$FF_REPO_ROOT/hack/.data-db/ca.crt"
  echo "customers' database server found: its case runs"
else
  echo "no customers' database server: its case is skipped (hack/k8s/data-db-up.sh starts it)"
fi
# The log pipeline's suite runs where the pipeline is installed (hack/k8s/logging-up.sh).
if kubectl -n ff-system get statefulset victoria-logs >/dev/null 2>&1; then
  export K8S_IT_LOGGING=1
  # Its last case deletes an account's lines with the store's key (P-45).
  "$FF_REPO_ROOT/hack/k8s/log-store-key.sh" >/dev/null
  export K8S_LOG_STORE_DELETE_KEY_FILE="$FF_LOG_STORE_DELETE_KEY_FILE"
  echo "log pipeline found: its suite runs"
else
  echo "no log pipeline: its suite is skipped (hack/k8s/logging-up.sh installs it)"
fi
cd "$FF_REPO_ROOT/BE"
status=0
npm run test:it -- "$@" || status=$?
# The cold start benchmark's smallest case, after a whole run, so that it can't stop working unseen: one call from zero.
if [ "$status" -eq 0 ] && [ "$#" -eq 0 ]; then
  "$FF_REPO_ROOT/hack/k8s/cold-start-benchmark.sh" --case inline-ts --calls 1 --sandbox "${K8S_IT_RUNTIME_CLASS:-none}" \
    --out "$FF_REPO_ROOT/hack/.cold-start/l3" || status=$?
fi
if [ "$status" -ne 0 ]; then
  source "$FF_REPO_ROOT/hack/lib/evidence.sh"
  evidence_started_at="$started_at"
  evidence="$(evidence_start l3)"
  evidence_cluster "$evidence" ff-system ff-logging
  evidence_containers "$evidence" "k3d-$FF_CLUSTER_NAME-server-0"
  evidence_done "$evidence" "L3 (hack/k8s/test-it.sh)"
fi
exit "$status"
