#!/usr/bin/env bash
# The moves of the development server's PostgreSQL data and of k3s's store to the server's own disk
# (deploy/dev-server/data-folder.sh), against stand-ins for Docker and systemctl. For each: a new server; the move, its
# files, their modes and what is left where they were; a second run; the folder gone since; a copy cut short; a folder
# with someone's files. PostgreSQL: Docker not answering; a stop that isn't clean. k3s: a stop that fails; a move cut
# short between its last two steps. No Docker and no network; in a second.
#   hack/test-data-folder.sh
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work="$(mktemp -d)"
source "$repo/hack/lib/checks.sh"
on_exit 'rm -rf "$work"'
volume="$work/volume" folder="$work/disk/ff/postgres" record="$work/record"
mkdir -p "$work/bin"

# Docker: the volumes that exist, where ff_postgres is, and the service's stop and start, written in record. Stopped
# as PostgreSQL stops, it takes postmaster.pid away, unless a case has it killed.
cat >"$work/bin/docker" <<'SH'
#!/usr/bin/env bash
case "$*" in
  "volume ls -q") [ ! -e "$FF_TEST_WORK/docker-down" ] || exit 1; echo another_postgres; if [ -d "$FF_TEST_WORK/volume" ]; then echo ff_postgres; fi ;;
  "volume inspect"*) echo "$FF_TEST_WORK/volume" ;;
  *stop*) echo "stop $*" | sed 's/stop .* stop/stop/' >>"$FF_TEST_WORK/record"; [ -e "$FF_TEST_WORK/killed" ] || rm -f "$FF_TEST_WORK/volume/postmaster.pid" ;;
  *start*) echo "start ${*: -1}" >>"$FF_TEST_WORK/record"; touch "$FF_TEST_WORK/volume/postmaster.pid" ;;
esac
SH
# systemctl: k3s runs while its file k3s-runs is there; a case has its stop fail.
cat >"$work/bin/systemctl" <<'SH'
#!/usr/bin/env bash
case "$1" in
  stop) echo "stop $2" >>"$FF_TEST_WORK/record"; [ ! -e "$FF_TEST_WORK/stop-fails" ] && rm -f "$FF_TEST_WORK/k3s-runs" ;;
  start) echo "start $2" >>"$FF_TEST_WORK/record"; touch "$FF_TEST_WORK/k3s-runs" ;;
  is-active) [ -e "$FF_TEST_WORK/k3s-runs" ] ;;
esac
SH
# cp: the system's, but where a case has the disk full: it copies one file, then fails.
cat >"$work/bin/cp" <<'SH'
#!/usr/bin/env bash
if [ -e "$FF_TEST_WORK/disk-full" ]; then mkdir -p "${*: -1}" && echo 15 >"${*: -1}/PG_VERSION"; exit 1; fi
PATH="${PATH#*:}" exec cp "$@"
SH
chmod +x "$work"/bin/*

running() { # the volume, as a PostgreSQL that runs keeps it
  rm -rf "$volume" "$work/disk"
  mkdir -p "$volume/base/5" "$volume/pg_wal" && chmod 0700 "$volume"
  echo 15 >"$volume/PG_VERSION" && echo accounts >"$volume/base/5/1259" && echo 1 >"$volume/postmaster.pid" && chmod 0600 "$volume/base/5/1259"
}
# <function> <its arguments>, as server.sh calls it; its status printed, its output in out, the stand-ins' record in record
called() {
  local status=0
  : >"$record"
  PATH="$work/bin:$PATH" FF_TEST_WORK="$work" bash -euo pipefail -c '
    compose=(docker compose --project-directory /data/ff)
    source "$1"
    "${@:2}"' - "$repo/deploy/dev-server/data-folder.sh" "$@" >"$work/out" 2>&1 || status=$?
  echo "$status"
}
run() { called postgres_in_folder postgres ff_postgres "$folder"; }
recorded() { paste -sd';' "$record"; }
said() { grep -cF -- "$1" "$work/out" || true; }
in_folder() { if [ -d "$folder" ]; then (cd "$folder" && find . -type f | sort | paste -sd' '); else echo "no folder"; fi; }

check "a new server: the folder made, empty, root's alone; nothing stopped" "0  700 " "$(run) $(in_folder) $(stat -c %a "$folder") $(recorded)"

running
check "the volume's data moved: PostgreSQL stopped first, with two minutes to end, and left for Compose to start" \
  "0 ./PG_VERSION ./base/5/1259 stop -t 120 postgres" "$(run) $(in_folder) $(recorded)"
check "  ... each file as it was, its mode too, empty folders with them" "accounts 600 700 yes" \
  "$(cat "$folder/base/5/1259") $(stat -c %a "$folder/base/5/1259") $(stat -c %a "$folder") $([ -d "$folder/pg_wal" ] && echo yes)"
check "  ... the volume's kept, marked with where they went, and no PostgreSQL starts on them: no PG_VERSION in a folder with files" \
  "accounts 1 15 none" "$(cat "$volume/base/5/1259") $(grep -cF "$folder on 20" "$volume/MOVED") $(cat "$volume/PG_VERSION.moved") $([ -e "$volume/PG_VERSION" ] || echo none)"
echo changed >"$folder/base/5/1259"
check "a second run: nothing stopped, nothing copied over what was written since" "0 changed " "$(run) $(cat "$folder/base/5/1259") $(recorded)"

rm -rf "$work/disk"
check "the folder gone since: refused, never the volume's old data nor an empty folder" "1 no folder 1 " \
  "$(run) $(in_folder) $(said "restore it from a backup") $(recorded)"

running
touch "$work/docker-down"
check "Docker not answering: refused, no empty folder made" "1 no folder 1 " "$(run) $(in_folder) $(said "doesn't say whether ff_postgres exists") $(recorded)"
rm "$work/docker-down"

touch "$work/killed"
check "PostgreSQL killed before its last checkpoint: nothing copied, started again on the volume" \
  "1 no folder 1 stop -t 120 postgres;start postgres" "$(run) $(in_folder) $(said "didn't stop cleanly") $(recorded)"
rm "$work/killed"

touch "$work/disk-full"
check "a copy cut short: none of it left, started again on the volume, the volume not marked" \
  "1 no folder no copy left not marked stop -t 120 postgres;start postgres" \
  "$(run) $(in_folder) $([ -e "$folder.new" ] || echo no copy left) $([ -e "$volume/MOVED" ] || echo not marked) $(recorded)"
rm "$work/disk-full"
check "  ... and moved whole at the next run" "0 ./PG_VERSION ./base/5/1259" "$(run) $(in_folder)"

running
mkdir -p "$folder" && echo mine >"$folder/notes"
check "a folder with files that aren't PostgreSQL's: left as it is, and PostgreSQL never stopped" "1 ./notes start postgres" "$(run) $(in_folder) $(recorded)"

# k3s's store: server/db in its data folder.
data="$work/kubernetes" folder="$work/disk/ff/k3s-store"
store="$data/server/db"
move() { called k3s_store_in_folder "$data" "$folder"; }
clustered() { # k3s's data folder, as a k3s that runs keeps it, its store on the shared disk
  rm -rf "$data" "$work/disk"
  mkdir -p "$store" "$data/server/tls" && chmod 0700 "$store"
  echo pods >"$store/state.db" && echo wal >"$store/state.db-wal" && touch "$work/k3s-runs"
}
at_store() { if [ -L "$store" ]; then echo "link to $(basename "$(readlink "$store")"): $(cat "$store/state.db" 2>/dev/null || echo nothing)"; elif [ -d "$store" ]; then echo "folder: $(cat "$store/state.db")"; else echo none; fi; }
runs() { if [ -e "$work/k3s-runs" ]; then echo runs; else echo stopped; fi; }

rm -rf "$work/disk"
check "k3s's store, a new server: the folder made, empty, root's alone, and the link to it, for k3s's first start" \
  "0 link to k3s-store: nothing 700 " "$(move) $(at_store) $(stat -c %a "$folder") $(recorded)"
check "  ... and again, where k3s's installation failed before that start" "0 link to k3s-store: nothing" "$(move) $(at_store)"

clustered
check "its store moved: k3s stopped first, and left for server.sh to start" "0 link to k3s-store: pods stop k3s stopped" "$(move) $(at_store) $(recorded) $(runs)"
check "  ... each file, the folder root's alone, what was there kept" "pods wal 700 pods" \
  "$(cat "$folder/state.db" "$folder/state.db-wal" | paste -sd' ') $(stat -c %a "$folder") $(cat "$store.moved/state.db")"
echo changed >"$folder/state.db" && touch "$work/k3s-runs"
check "a second run: k3s not stopped, nothing copied over what was written since" "0 link to k3s-store: changed  runs" "$(move) $(at_store) $(recorded) $(runs)"

rm "$store"
check "a move cut short before the link: the link made, never an empty store" "0 link to k3s-store: changed " "$(move) $(at_store) $(recorded)"

rm -rf "$folder"
check "the folder gone since: refused, neither the old store nor an empty one" "1 link to k3s-store: nothing 1 " \
  "$(move) $(at_store) $(said "restore it from a backup") $(recorded)"
rm "$store"
check "  ... and with the link gone too" "1 none 1" "$(move) $(at_store) $(said "restore it from a backup")"

clustered
touch "$work/stop-fails"
check "k3s not stopped: nothing copied, the store where it was" "1 folder: pods 1 stop k3s;start k3s runs" \
  "$(move) $(at_store) $(said "couldn't be copied") $(recorded) $(runs)"
rm "$work/stop-fails"

sed -i 's/PG_VERSION/state.db/g' "$work/bin/cp"
touch "$work/disk-full"
check "a copy cut short: none of it left, k3s started again on the store where it was" "1 folder: pods no copy left stop k3s;start k3s runs" \
  "$(move) $(at_store) $([ -e "$folder.new" ] || [ -e "$folder" ] || echo no copy left) $(recorded) $(runs)"
rm "$work/disk-full"
check "  ... and moved whole at the next run" "0 link to k3s-store: pods" "$(move) $(at_store)"

clustered
mkdir -p "$folder" && echo mine >"$folder/notes"
check "a folder with someone's files: left as it is, k3s never stopped" "1 folder: pods mine start k3s runs" "$(move) $(at_store) $(cat "$folder/notes") $(recorded) $(runs)"

checks_done data-folder
