#!/usr/bin/env bash
# The FIFO store's spike, on a PostgreSQL 15 of its own, the version FF's database runs, in a container that it removes
# with its data: check.mjs tries to break a group's order, bench.mjs measures (each says what it takes from the
# environment). Needs Docker, and Node.js 21 or later with pg: the host's, or an image's that has both.
#   MODULES=BE hack/spikes/queues-fifo/run.sh check
#   MODULES=BE WAYS=rows hack/spikes/queues-fifo/run.sh bench
#   NODE_IMAGE=ff-backend:<commit> DATA_DIR=/var/lib/ff-bench/fifo ./run.sh bench     # on a server, from a copy of this folder
# DATA_DIR puts PostgreSQL's data in that new, empty folder, so on that folder's disk, and not in a volume of Docker's.
# The check keeps it in memory: it is about order, not speed, and no test of it stops PostgreSQL itself.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
what="${1:?check or bench}"
docker="${DOCKER:-docker}"
name="ff-spike-queues-fifo-$$"
image="${PG_IMAGE:-postgres:15.20-alpine3.24}"

mount=()
[ "$what" != check ] || mount=(--tmpfs /var/lib/postgresql/data)
if [ -n "${DATA_DIR:-}" ]; then
  # The image's own user writes there: it makes the folder, which must not be there yet, and takes it away again.
  [ ! -e "$DATA_DIR" ] || { echo "$DATA_DIR is there already: give a folder that isn't" >&2; exit 2; }
  mount=(-v "$DATA_DIR:/var/lib/postgresql/data")
fi
cleanup() {
  $docker rm -fv "$name" >/dev/null 2>&1 || true
  $docker network rm "$name" >/dev/null 2>&1 || true
  if [ -n "${DATA_DIR:-}" ]; then
    $docker run --rm -v "$(dirname "$DATA_DIR"):/parent" --entrypoint rm "$image" -rf "/parent/$(basename "$DATA_DIR")"
  fi
}
trap cleanup EXIT

$docker network create "$name" >/dev/null
$docker run -d --name "$name" --network "$name" --network-alias pg -e POSTGRES_PASSWORD=spike -p 127.0.0.1::5432 "${mount[@]}" "$image" >/dev/null
# Over TCP: the image's first start answers on the socket alone, then stops to start again.
for _ in $(seq 120); do $docker exec "$name" pg_isready -h 127.0.0.1 -U postgres -q 2>/dev/null && break; sleep 0.5; done

# None of them a name bash keeps for itself, as SECONDS and GROUPS are.
settings=(WAYS SECTIONS TRIGGERS RUN_SECONDS BACKLOG MANY WORKERS GROUP_COUNTS WAITING)
if [ -n "${NODE_IMAGE:-}" ]; then
  given=()
  for setting in "${settings[@]}"; do [ -z "${!setting:-}" ] || given+=(-e "$setting=${!setting}"); done
  $docker run --rm --network "$name" -v "$here:/spike:ro" -e MODULES="${IMAGE_MODULES:-/app}" -e DATABASE_URL=postgres://postgres:spike@pg:5432/postgres "${given[@]}" --entrypoint node "$NODE_IMAGE" "/spike/$what.mjs"
else
  port="$($docker port "$name" 5432 | head -1 | cut -d: -f2)"
  MODULES="$(cd "${MODULES:?a folder whose node_modules has pg, such as BE}" && pwd)" DATABASE_URL="postgres://postgres:spike@127.0.0.1:$port/postgres" node "$here/$what.mjs"
fi
