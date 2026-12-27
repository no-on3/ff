# shellcheck shell=bash
# FF's PostgreSQL and k3s's store keep their data in folders of the server's own disk. Both were on /data, the disk
# every project of the server shares: when it is busy, a write waits for seconds. A call to a function, which FF writes
# down, waited with it; k3s, whose store is SQLite, ends itself when a write waits too long, and FF stops with it
# (README.md, "On the server's own disk"). Each is moved once, with its program stopped; the copy is compared with what
# it was made from, file by file, before it takes the folder's name, so that a copy cut short is made again. What was
# there is kept, and nothing starts on it: a folder gone since is an accident, never a reason to go back to data that
# stopped being written that day. server.sh and hack/test-data-folder.sh source it; `compose` is server.sh's Compose
# command.

# postgres_in_folder <Compose service> <the Docker volume that held its data> <the folder>: the folder holds the
# service's PostgreSQL data, moved from the volume, or is made empty on a new server. A move leaves the service stopped,
# for Compose to start on the folder; one that fails starts it again where it was. The volume's PG_VERSION is renamed,
# so that an older release of FF, which knows the volume alone, can't start on it.
postgres_in_folder() {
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
  if ! { place_for "$folder" && postgres_stopped "$service" "$old" && copied "$old" "$folder"; }; then
    "${compose[@]}" start "$service" >/dev/null 2>&1 || echo "data-folder: $service didn't start again either" >&2
    echo "data-folder: $service's data couldn't be copied to $folder: it stays in the volume $volume" >&2
    return 1
  fi
  echo "$folder on $(date -u +%Y-%m-%dT%H:%MZ)" >"$old/MOVED" && mv "$old/PG_VERSION" "$old/PG_VERSION.moved" || return 1
  echo "  $service's data moved from the volume $volume to $folder; the volume is kept, and nothing starts on it"
}

# <service> <its data>: stopped, its last checkpoint done, which can take a while on a busy disk; killed before its
# end, it leaves its postmaster.pid.
postgres_stopped() {
  "${compose[@]}" stop -t 120 "$1" >/dev/null 2>&1 || return 1
  [ ! -e "$2/postmaster.pid" ] || { echo "data-folder: $1 didn't stop cleanly" >&2; return 1; }
}

# k3s_store_in_folder <k3s's data folder> <the folder>: k3s's store, server/db in its data folder, is a link to the
# folder, its files moved there, or none yet on a new server. k3s itself refuses to start on a link to nothing, where it
# would make an empty cluster in an empty place. A move leaves k3s stopped, for server.sh to start, its pods running;
# one that fails starts it again where it was.
k3s_store_in_folder() {
  local store="$1/server/db" folder=$2
  if [ -d "$store" ] && [ ! -L "$store" ]; then
    if ! { place_for "$folder" && systemctl stop k3s && ! systemctl is-active --quiet k3s && copied "$store" "$folder"; }; then
      systemctl start k3s || echo "data-folder: k3s didn't start again either" >&2
      echo "data-folder: k3s's store couldn't be copied to $folder: it stays in $store" >&2
      return 1
    fi
    mv "$store" "$store.moved" && ln -s "$folder" "$store" || return 1
    echo "  k3s's store moved from $store to $folder; what was there is kept in $store.moved"
  elif [ -s "$folder/state.db" ]; then
    # In place; or a move cut short between its last two steps, or a store restored into the folder, its link missing.
    [ -L "$store" ] || ln -s "$folder" "$store"
  elif [ -e "$store.moved" ] || { [ -L "$store" ] && [ ! -d "$store" ]; }; then
    echo "data-folder: k3s's store was moved to $folder, which has none: restore it from a backup" >&2
    return 1
  else
    install -d -m 0700 "$folder" "$1/server" && ln -sfn "$folder" "$store"
  fi
}

# <folder>: nothing there, and the folder above it made. One that holds files stays, for someone to look at.
place_for() {
  if [ -d "$1" ]; then rmdir "$1" || return 1; fi
  rm -rf "${1:?}.new" && install -d -m 0700 "$(dirname "$1")"
}

# <from> <folder>: copied whole, compared, on the disk, then in place; nothing left of a copy that fails.
copied() {
  cp -a "$1" "$2.new" && diff -r "$1" "$2.new" >&2 && sync -f "$2.new" && mv "$2.new" "$2" && sync -f "$2" && return 0
  rm -rf "${2:?}.new"
  return 1
}
