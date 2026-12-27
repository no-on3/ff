# shellcheck shell=bash
# FF's PostgreSQL keeps its data in a folder of the server's own disk. It was a Docker volume on /data, the disk every
# project of the server shares: when their databases keep that disk busy, a write waits for seconds, and with it every
# call to a function, which FF writes down (README.md, "FF's database"). server.sh and hack/test-data-folder.sh source
# it; `compose` is server.sh's Compose command.

# data_in_folder <Compose service> <the Docker volume that held its data> <the folder>: the folder holds the service's
# PostgreSQL data, copied once from the volume with the service stopped, or is made empty on a new server. The copy is
# compared with the volume, file by file, before it takes the folder's name, so that a copy cut short is made again;
# the service is started again where it was when one fails. The volume is kept, marked, its PG_VERSION renamed: a folder
# gone since is an accident, never a reason to go back to a volume that stopped being written that day, and an older
# release of FF, which knows the volume alone, can't start on it.
data_in_folder() {
  local service=$1 volume=$2 folder=$3 volumes old moved
  [ -s "$folder/PG_VERSION" ] && return 0
  # Docker not answering must not read as no volume, which would start the service on an empty folder.
  volumes="$(docker volume ls -q)" || { echo "data-folder: Docker doesn't say whether $volume exists" >&2; return 1; }
  if ! grep -Fx -- "$volume" <<<"$volumes" >/dev/null; then
    install -d -m 0700 "$folder"
    return 0
  fi
  old="$(docker volume inspect -f '{{.Mountpoint}}' "$volume")" || return 1
  moved="$(cat "$old/MOVED" 2>/dev/null || true)"
  [ -z "$moved" ] ||
    { echo "data-folder: $service's data was moved from the volume $volume to $moved, and $folder has none: restore it from a backup" >&2; return 1; }
  [ -s "$old/PG_VERSION" ] || { echo "data-folder: the volume $volume holds no PostgreSQL data, nor does $folder" >&2; return 1; }
  # Read once while the service runs, so that the copy, with the service stopped, reads memory more than the disk.
  find "$old" -type f -exec cat {} + >/dev/null 2>&1 || true
  if ! copied "$service" "$old" "$folder"; then
    rm -rf "${folder:?}.new"
    "${compose[@]}" start "$service" >/dev/null 2>&1 || echo "data-folder: $service didn't start again either" >&2
    echo "data-folder: $service's data couldn't be copied to $folder: it stays in the volume $volume" >&2
    return 1
  fi
  echo "$folder on $(date -u +%Y-%m-%dT%H:%MZ)" >"$old/MOVED" && mv "$old/PG_VERSION" "$old/PG_VERSION.moved" || return 1
  echo "  $service's data moved from the volume $volume to $folder; the volume is kept, and nothing starts on it"
}

# <service> <the volume's folder> <the folder>: the service stopped, its data copied whole, on the disk, and in place.
copied() {
  local service=$1 old=$2 folder=$3
  if [ -d "$folder" ]; then rmdir "$folder" || return 1; fi # one with files that aren't PostgreSQL's stays, for someone to look at
  rm -rf "${folder:?}.new" && install -d -m 0700 "$(dirname "$folder")" || return 1
  # Its last checkpoint can take a while on a busy disk; killed before its end, it leaves its postmaster.pid.
  "${compose[@]}" stop -t 120 "$service" >/dev/null 2>&1 || return 1
  if [ -e "$old/postmaster.pid" ]; then echo "data-folder: $service didn't stop cleanly" >&2; return 1; fi
  cp -a "$old" "$folder.new" && diff -r "$old" "$folder.new" >&2 && sync -f "$folder.new" && mv "$folder.new" "$folder" && sync -f "$folder"
}
