#!/usr/bin/env bash
# L2 smoke test: builds the runtime image and runs it with the same hardening
# Kubernetes applies (read-only root, tmpfs /tmp, uid 10001, no capabilities,
# no privilege escalation, memory/CPU limits), then checks the protocol.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
image="${IMAGE:-ff-runtime-python:3.13-v4}"
prefix="ff-runtime-smoke-$$"

"$repo/hack/check-resources.sh"
docker build -q -t "$image" "$here/.." >/dev/null
echo "built $image ($(docker image inspect "$image" --format '{{.Size}}' | awk '{ printf "%d MB", $1 / 1e6 }'))"

# A function importing what boto3 imports of Python's own library, in a folder of its own.
imports="$(mktemp -d)"
trap 'docker rm -f "$prefix-hello" "$prefix-oom" "$prefix-imports" "$prefix-compiled" >/dev/null 2>&1 || true; rm -rf "$imports"' EXIT
start() { # <name> <fixture, or a folder's absolute path> [docker args...]: prints the published port
  local name="$prefix-$1" folder="$2"
  shift 2
  [[ $folder = /* ]] || folder="$here/fixtures/$folder"
  docker run -d --name "$name" \
    --read-only --tmpfs /tmp:rw,size=64m \
    --user 10001:10001 --cap-drop ALL --security-opt no-new-privileges \
    --memory 256m --cpus 0.5 \
    -e FUNCTION_NAME="$(basename "$folder")" -e FUNCTION_TIMEOUT=10000 -e FUNCTION_MEMORY_LIMIT=128 "$@" \
    -v "$folder:/var/task:ro" \
    -p 127.0.0.1::8080 "$image" >/dev/null
  docker port "$name" 8080/tcp | head -1 | sed 's/.*://'
}
wait_ready() { # <port>
  for _ in $(seq 1 50); do
    [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$1/readyz")" = 200 ] && return 0
    sleep 0.2
  done
  return 1
}

passed=0
check() { # <description> <expected> <actual>
  if [ "$2" = "$3" ]; then echo "  ok   $1"; passed=$((passed + 1)); else echo "  FAIL $1 (expected '$2', got '$3')"; exit 1; fi
}

port="$(start hello hello)"
wait_ready "$port" || true
check "readyz" 200 "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/readyz")"
# The first call: its answer tells the start too, the interpreter's own start read from /proc.
first="$(curl -s -D - -X POST -H 'content-type: application/json' -d '{"name":"container"}' "http://127.0.0.1:$port/invoke" | tr -d '\r')"
check "invoke returns the greeting" "Hello container" "$(sed '1,/^$/d' <<<"$first" | jq -r .message)"
check "the first answer tells the start: when the process started, its boot and its load" 3 \
  "$(grep -c -i -E '^x-ff-(started-at: [0-9]{13}|boot-ms: [0-9]+\.[0-9]{2}|load-ms: [0-9]+\.[0-9]{2})$' <<<"$first" || true)"
check "runs as uid 10001" 10001 "$(docker exec "$prefix-hello" id -u)"
check "has no pip: removed, with the packages it vendors" "none" \
  "$(docker exec "$prefix-hello" sh -c 'command -v pip pip3; python -c "import pip" 2>/dev/null && echo importable; ls /usr/local/lib/python3.13/ensurepip 2>/dev/null' | paste -sd, - | sed 's/^$/none/')"
check "root filesystem is read-only" denied \
  "$(docker exec "$prefix-hello" sh -c 'touch /opt/ff/probe 2>/dev/null && echo writable || echo denied')"
check "/tmp is writable" ok "$(docker exec "$prefix-hello" sh -c 'touch /tmp/probe && echo ok')"
check "user output reaches the container log" 1 "$(docker logs "$prefix-hello" 2>&1 | grep -c 'hello from user code' || true)"
check "no install at start (no pip activity in logs)" 0 "$(docker logs "$prefix-hello" 2>&1 | grep -ci 'pip' || true)"
check "speaks runtime protocol 4" 1 "$(docker logs "$prefix-hello" 2>&1 | grep -c '"protocol": 4' || true)"
check "the first call's REPORT ends with the start's Init Duration" 1 \
  "$(docker logs "$prefix-hello" 2>&1 | grep -c -E $'^REPORT RequestId: .*\tInit Duration: [0-9]+\\.[0-9]{2} ms$' || true)"
check "gives back the call's log when asked, from its START to its END" 2 \
  "$(curl -s -o /dev/null -D - -X POST -H 'x-ff-log-type: Tail' -H 'x-ff-request-id: smoke-tail' -d '{}' "http://127.0.0.1:$port/invoke" |
    tr -d '\r' | sed -n 's/^x-ff-log-result: //Ip' | base64 -d | grep -c -e '^START RequestId: smoke-tail ' -e '^END RequestId: smoke-tail$' || true)"
compiled() { # <container>: the modules its start compiled from source, and of them those beside bytecode it didn't take
  docker logs "$1" 2>&1 | grep '"msg": "function initialized"' | jq -r '"\(.modulesCompiled) \(.bytecodeIgnored)"'
}
check "the start's log line says what it compiled: hello's one module" "1 0" "$(compiled "$prefix-hello")"

# The image holds the bytecode of Python's own library, which its base hasn't: the function's module alone compiles.
cat >"$imports/function.py" <<'PYTHON'
import concurrent.futures, datetime, decimal, email.parser, hashlib, http.client, logging.handlers, ssl, urllib.request, uuid
import xml.etree.ElementTree


def handler(event, context):
    return {"message": "imported"}
PYTHON
chmod 755 "$imports" && chmod 644 "$imports/function.py"
port="$(start imports "$imports")"
wait_ready "$port" || true
check "Python's own library is compiled in the image: a function importing boto3's modules of it compiles itself alone" \
  "1 0" "$(compiled "$prefix-imports")"
# Its bytecode, made by the image's Python as ff package makes a package's, is taken.
docker run --rm --user "$(id -u):$(id -g)" -v "$imports:/build" -w /build "$image" \
  python -I -m compileall -q --invalidation-mode unchecked-hash -d /var/task . >/dev/null
chmod -R a+rX "$imports"
port="$(start compiled "$imports")"
wait_ready "$port" || true
check "a package's bytecode, as ff package compiles it, is taken: nothing compiled" "0 0" "$(compiled "$prefix-compiled")"
check "and the function runs" imported \
  "$(curl -s -X POST -d '{}' "http://127.0.0.1:$port/invoke" | jq -r .message)"

# Inside the container's 256 MB limit, a function that hoards memory gets
# Runtime.OutOfMemory from the runtime's own limit, and the container survives.
port="$(start oom oom)"
wait_ready "$port" || true
check "memory hoarding is reported as Runtime.OutOfMemory" Runtime.OutOfMemory \
  "$(curl -s -X POST -d '{}' "http://127.0.0.1:$port/invoke" | jq -r .errorType)"
wait_ready "$port" || true
check "a fresh worker is ready afterwards" 200 "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/readyz")"
check "the container was not OOM-killed" "false 0" \
  "$(docker inspect "$prefix-oom" --format '{{.State.OOMKilled}} {{.RestartCount}}')"

echo "container smoke: $passed passed"
