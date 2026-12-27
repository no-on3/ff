#!/usr/bin/env bash
# The move of the development server's PostgreSQL data out of its Docker volume (deploy/dev-server/data-folder.sh),
# against a stand-in for Docker: a new server; the move, its files, their modes and the volume left; a second run; the
# folder gone since; Docker not answering; a service that doesn't stop cleanly; a copy cut short; a folder with
# someone's files. No Docker and no network; in a second.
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
# cp: the system's, but where a case has the disk full: it copies one file, then fails.
cat >"$work/bin/cp" <<'SH'
#!/usr/bin/env bash
if [ -e "$FF_TEST_WORK/disk-full" ]; then mkdir -p "${*: -1}" && echo 15 >"${*: -1}/PG_VERSION"; exit 1; fi
PATH="${PATH#*:}" exec cp "$@"
SH
chmod +x "$work/bin/docker" "$work/bin/cp"

running() { # the volume, as a PostgreSQL that runs keeps it
  rm -rf "$volume" "$work/disk"
  mkdir -p "$volume/base/5" "$volume/pg_wal" && chmod 0700 "$volume"
  echo 15 >"$volume/PG_VERSION" && echo accounts >"$volume/base/5/1259" && echo 1 >"$volume/postmaster.pid" && chmod 0600 "$volume/base/5/1259"
}
run() { # data_in_folder, as server.sh calls it; its status printed, its output in out, the stand-in's record in record
  local status=0
  : >"$record"
  PATH="$work/bin:$PATH" FF_TEST_WORK="$work" bash -euo pipefail -c '
    compose=(docker compose --project-directory /data/ff)
    source "$1"
    data_in_folder postgres ff_postgres "$2"' - "$repo/deploy/dev-server/data-folder.sh" "$folder" >"$work/out" 2>&1 || status=$?
  echo "$status"
}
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

checks_done data-folder
