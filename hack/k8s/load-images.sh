#!/usr/bin/env bash
# Imports locally built FF runtime images into the dev cluster, so no registry
# is needed. With no arguments, imports every local ff-runtime-* image.
#   hack/k8s/load-images.sh [image:tag ...]
# An image the node holds already as this very build is left as it is, 16 s saved a run: one built again, or one the
# node's kubelet removed to make room, is imported again.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"

images=("$@")
if [ "${#images[@]}" -eq 0 ]; then
  mapfile -t images < <(docker image ls --format '{{.Repository}}:{{.Tag}}' | grep '^ff-runtime-' || true)
fi
if [ "${#images[@]}" -eq 0 ]; then
  echo "no ff-runtime-* images found; build them first (e.g. runtimes/nodejs/test/container-smoke.sh)" >&2
  exit 1
fi

node="k3d-$FF_CLUSTER_NAME-server-0" # the cluster's one node (cluster-up.sh)

# on_node <image> [id]: the node holds an image by that name, and, given Docker's ID for it, as that build: Docker's
# classic image store and containerd both take the ID from the image's configuration.
on_node() {
  local held
  held="$(docker exec "$node" crictl inspecti -o go-template --template '{{.status.id}}' "$1" 2>/dev/null)" &&
    [ -n "$held" ] && [ "${2:-$held}" = "$held" ]
}

# absent <image…>: those the node holds by no such name.
absent() {
  local image
  for image in "$@"; do on_node "$image" || echo "$image"; done
}

wanted=()
for image in "${images[@]}"; do
  id="$(docker image inspect -f '{{.Id}}' "$image" 2>/dev/null)" && on_node "$image" "$id" || wanted+=("$image")
done
if [ "${#wanted[@]}" -eq 0 ]; then
  echo "$FF_CLUSTER_NAME's node holds these builds already: ${images[*]}"
  exit 0
fi

"$FF_REPO_ROOT/hack/check-resources.sh"
k3d image import "${wanted[@]}" --cluster "$FF_CLUSTER_NAME"
# k3d's import, in its default mode (through its tools node), logs a node's failed import and exits 0 all the same: a
# function's pod would then wait on an image no registry has. So the node is asked, by each image's name (with Docker's
# containerd image store, Docker's ID is the image index's, which the node's never is), and the import tried once more.
mapfile -t missing < <(absent "${wanted[@]}")
if [ "${#missing[@]}" -gt 0 ]; then
  echo "load-images: $node lacks ${missing[*]} after k3d's import, which reported no failure: importing again" >&2
  k3d image import "${missing[@]}" --cluster "$FF_CLUSTER_NAME"
  mapfile -t missing < <(absent "${missing[@]}")
  if [ "${#missing[@]}" -gt 0 ]; then
    echo "load-images: $node still lacks ${missing[*]}: k3d's lines above say why" >&2
    exit 1
  fi
fi
echo "imported into $FF_CLUSTER_NAME: ${wanted[*]}"
