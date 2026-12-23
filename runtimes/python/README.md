# ff-runtime-python (runtime protocol v4)

The image that runs every Python function on FF. It speaks the same HTTP protocol as [ff-runtime-nodejs](../nodejs/README.md), so the backend treats both runtimes alike. User code is mounted read-only at `/var/task`. Nothing is installed when a function starts.

| | |
|---|---|
| Image | `ff-runtime-python:3.13-v4` (`3.13` = Python 3.13, as in Lambda's `python3.13`; `v4` = runtime protocol, see [What changed in v4](#what-changed-in-v4)) |
| Base | `python:3.13-slim` (Debian, glibc 2.41). First built 2026-10-16 from `sha256:70729b46c69b4f1e97c4822c1af3df53a1476cf5ddc6c087c0c10bc3a5678c2f` (Python 3.13.16); `3.13-v2` was built on 2026-10-17, and last rebuilt on 2026-10-20 (pip removed), still on Python 3.13.16; `3.13-v4` on 2026-10-21, on the same base, and rebuilt the same day to refuse a built-in module as the handler's, as Lambda does. The tag is deliberately not pinned to a digest, so rebuilds pick up security patches; rebuild regularly. Since 2026-12-17 each build also upgrades the base's packages from Debian's archive, with the fixes Debian published after the base image was made. |
| Size | about 160 MB. pip is removed: functions ship their dependencies, nothing can be installed on a read-only root, and the packages pip vendors had advisories. Python's own library is compiled in it, 8 MB of bytecode that its base image hasn't: [Bytecode](#bytecode) |
| User | `10001:10001` (numeric, so Kubernetes `runAsNonRoot` can verify it) |
| Dependencies | None: the runtime uses only the standard library |
| Footprint | About 22 MB resident for the main process and 15 MB for an idle worker |

glibc rather than Alpine's musl, so `manylinux` wheels built for AWS Lambda also work here.

## How it works

```
main process (main.py)                        worker process (worker.py)
 HTTP :8080  /healthz /readyz /invoke ──────▶ imports the handler's module once
 one invocation at a time (lock + queue)        runs handler(event, context)
 deadline per invocation ── timeout/OOM/exit ─▶ kill + start a fresh worker
```

User code never runs in the main process. A Python thread cannot be stopped from outside, so the worker is a separate process: `python -P -m ff_runtime.worker`, connected to the main process by a socket pair that carries length-prefixed JSON messages (`protocol.py`). A CPU-bound infinite loop, a memory blow-up, or `sys.exit()` only ends the worker. The main process answers probes, reports a Lambda-style error, and starts a new worker. Starting a worker takes about 80 ms plus the import time of the user's module.

If a replacement worker can't load code that loaded before, the environment is broken, not the code (a reload that times out at 0.1 CPU, for example). The runtime then answers the waiting invocations with the error, logs `function reload failed; exiting so the container restarts`, and exits with status 1, so Kubernetes restarts the container. A failure of the very first load is the code's fault: it stays reported on `/readyz`.

Each connection gets its own thread, started with the low-level `_thread` call. `threading.Thread.start()` waits, with no timeout, for the new thread to report that it is running, so a thread that dies first under memory pressure would freeze the accept loop. That was seen under gVisor. If the runtime cannot start the worker or a thread it needs, it exits, and Kubernetes restarts the container.

`multiprocessing` is not used: its spawn mode starts an extra resource-tracker process in every container and re-imports the main module in the child. A plain subprocess avoids both and exposes the worker's exit status directly.

### Stopping

Kubernetes stops the runtime to replace or remove its pod: at a deploy's rollout, a scale-down, a key's renewal. It takes the pod out of its Service first, and waits 5 seconds (the pod's `preStop`) while each node's rules follow, a new connection still reaching it meanwhile, which the runtime answers as before; then it sends `SIGTERM`. The runtime stops accepting connections, once its accept loop has seen the signal (within half a second), and answers the call it is running. Every other call, one waiting its turn or one that comes on a connection still open, it refuses with `503 Runtime is shutting down` and `X-FF-Not-Run: shutting-down`: the call never ran, and the backend sends it to another instance. Each answer closes its connection (`Connection: close`), so that the caller's next call opens a new one, which the Service gives a ready pod. The runtime closes no other connection itself, since a call could be on its way on it and would be lost: the callers close them, the backend each one it hasn't used for 5 seconds. The runtime exits with status 0 once nothing runs and no connection is open, or, at the latest, a second after the function's timeout or those 5 seconds, whichever is longer; the pod's grace period is those first 5 seconds, the timeout and 5 more. Through the cluster API's proxy, development's path, connections stay open 90 seconds, so there the runtime waits until its limit.

## HTTP protocol

| Request | Response |
|---|---|
| `GET /healthz` | `200 {"status": "ok"}` while the main process is alive (liveness probe) |
| `GET /readyz` | `200 {"status": "ready"}` once user code is loaded. Otherwise `503 {"status": "starting"}`, or `503 {"status": "failed", "error": {"errorType": …, "errorMessage": …}}` (readiness probe) |
| `POST /invoke` | Body = JSON payload (empty means `{}`; `Content-Length` or chunked). Optional headers: `X-FF-Request-Id`; `X-FF-Trace-Id`, the call's trace, which the handler gets in `_X_AMZN_TRACE_ID` (see [Environment](#environment)); `X-FF-Log-Type: Tail`, for the call's log (see [Logs](#logs)); `X-FF-Client-Context`, Lambda's `ClientContext`, the base64 of a JSON object, which the handler gets as `context.client_context`. Returns `200` with the handler's return value as JSON (`null` for `None`). A call that comes while the code loads is held until it has loaded, then run. |

**Response headers:** `X-FF-Request-Id`, `X-FF-Duration-Ms`, `X-FF-Max-Memory-Used-Mb`, `X-FF-Log-Result` when the call's log was asked for, and `X-FF-Function-Error: Unhandled` on function errors, with `X-FF-Load-Failed: true` too when the error is a load's that failed: the call never ran, and the backend counts a cold start that failed rather than the function's error. Every answer to a call the runtime took, run or not, has `X-FF-Queued-Ms`: how long the call waited inside the runtime, for the load and for its turn. The first such answer also says what the start took, and so does the answer to every call that came while the code first loaded, as each waited for that load: `X-FF-Started-At`, when the process started, in milliseconds since 1970; `X-FF-Boot-Ms`, from then to the server listening; `X-FF-Load-Ms`, from listening to the code loaded, or to its load's failure. The first call's `REPORT` line ends with their sum (see [Logs](#logs)).

**Error responses** (body `{"errorType": …, "errorMessage": …}`):

| Status | `errorType` | When |
|---|---|---|
| 500 | The exception's class name (e.g. `ValueError`) | The handler raised |
| 504 | `Sandbox.Timedout` | `Task timed out after X.XX seconds`; the worker is recycled |
| 500 | `Runtime.OutOfMemory` | The worker exceeded its memory limit (see [Memory](#memory)); recycled |
| 500 | `Runtime.ExitError` | User code exited (`sys.exit`, `os._exit`) or crashed the worker: `Runtime exited with error: exit status 3`; recycled |
| 500 | `Runtime.MarshalError` | The return value is not JSON-serializable (a `set`, an object, `NaN`) |
| 500 | `Function.ResponseSizeTooLarge` | Return value above 6 MB |
| 500 | `Runtime.ImportModuleError`, `Runtime.UserCodeSyntaxError`, `Runtime.HandlerNotFound`, `Runtime.MalformedHandlerName`, `Runtime.BuiltInModuleConflict`, `Sandbox.Timedout` (init) | User code can't be loaded; `/readyz` stays 503, so Kubernetes never routes to the pod. The calls held for the load, and any that reach the pod after, get the load's error, with `X-FF-Load-Failed: true` |
| 400 | `InvalidRequestContentException` | Body is not JSON; or `X-FF-Client-Context` is not the base64 of a JSON object: `Client context must be a valid Base64-encoded JSON object.`, as Lambda says |
| 413 | `RequestEntityTooLargeException` | Body above 6 MB |
| 429 | `TooManyRequestsException` | More than `FF_MAX_QUEUE` invocations waiting behind the one running, or held for the load: `Rate exceeded`; or one waited longer than `FF_MAX_QUEUE_WAIT_MS` for its turn, counted from when the code had loaded: `Rate exceeded: no instance was free within X.XX seconds` |
| 503 | `ServiceUnavailableException` | The runtime is stopping, and refused the call before it ran: `Runtime is shutting down`, with `X-FF-Not-Run: shutting-down`, so that the caller may send it to another instance, as the backend does (see [Stopping](#stopping)) |

The error names and messages follow AWS Lambda's (for example `Unable to import module 'function': No module named 'requests'`), so code and tooling port across.

## Handler contract

AWS Lambda's signature:

```python
def handler(event, context):
    ...
# event:   the payload of POST /invoke itself, any JSON value, as on AWS Lambda; or, with
#          FF_EVENT_FORMAT=wrapped, {"body", "headers", "method", "query", "path"}, body = the payload
# context: function_name, function_version, invoked_function_arn (""),
#          memory_limit_in_mb (a string, as on Lambda), aws_request_id,
#          log_group_name (""), log_stream_name (""), identity (None),
#          client_context, get_remaining_time_in_millis()
```

- **`context.client_context` is what the caller said of itself,** as Lambda passes it on for a synchronous `Invoke`: `None` without one, or an object whose attributes are its `custom`, `env` and `client`, `client` one with `installation_id`, `app_title`, `app_version_name`, `app_version_code` and `app_package_name`, each `None` when the caller left it out, as Lambda's Python runtime gives them.
- **The event is the payload,** as on Lambda: `POST /invoke` with `{"name": "Sfax"}` calls the handler with `event["name"] == "Sfax"`. FF's backend builds every event a function gets ([ADR 0007](../../docs/adr/0007-function-events.md)). A function made before protocol 3 keeps FF's original wrapper, which the runtime builds when `FF_EVENT_FORMAT=wrapped`.
- `get_remaining_time_in_millis()` counts down from the start of *this* invocation, not from process start.
- The working directory is the task root (`/var/task`), as on Lambda, so relative paths such as `open("config.json")` work.
- Module-level code runs once per worker, so clients created at import time (database pools, SDK clients) are reused across invocations.
- Return values are serialized with `json.dumps`. `decimal.Decimal` becomes a JSON number (boto3 returns DynamoDB numbers as `Decimal`), and non-ASCII text is sent as UTF-8.
- **Differences from Lambda.** `NaN` and `Infinity` are refused with `Runtime.MarshalError`; Lambda sends them, which is not valid JSON. `async def` handlers are not supported, the same as on Lambda: the coroutine is not JSON-serializable.
- **Code size.** Inline code is one `function.py` of up to 3 MiB, as AWS Lambda's console takes; a package, below, may have 250 MB unpacked.

### Packages

A function made from a package, a zip as AWS Lambda takes one (`ff deploy <folder>`, or the API's `codeSha256`), has its files at `/var/task`, read-only: an image of them that its pod mounts on this image, as inline code has its one `function.py` there, from an image of its own ([ADR 0003](../../docs/adr/0003-code-delivery.md)).
- **The handler's module** is a file at the root or in folders, as `FF_HANDLER` names it: `lambda_function.lambda_handler` is `lambda_function.py`, `app/handlers.create` and `app.handlers.create` are `app/handlers.py`, a folder with or without `__init__.py`.
- **Libraries at the root:** `/var/task` comes first on `sys.path`, so the packages `pip install -t` puts at the package's root import, before the image's own; `ff package` installs them so.
- **Compiled extensions** load when built for CPython 3.13 on Linux x86_64, glibc 2.41 or older (`*.cpython-313-x86_64-linux-gnu.so`): manylinux wheels, as Lambda's are; numpy's `manylinux_2_28` wheels import and compute (`hack/cli-e2e.sh` checks it).
- **Read-only:** a function writes to `/tmp`, 512 MiB, as on Lambda.

### Bytecode

The root filesystem and `/var/task` are read-only, and `PYTHONDONTWRITEBYTECODE` is set, so Python keeps nothing it compiles: a module without bytecode it can take is compiled at every start, at a tenth of a CPU for 128 MB.
- **Python's own library** is compiled in the image, with the runtime's code, as its base image holds none of its bytecode. At 128 MB in gVisor, a tenth of a CPU, that took 370 ms off the runtime's own start (median 1,652 ms against 2,021 and 2,025), and boto3's package, with its own bytecode, loaded within the 10 s limit in 19 calls of 20, against 8 of 20 in the two runs around it without the library's: the 24 modules of it that boto3 imports compiled at each start. Under Docker, at the same CPU, its load was 1.5 s shorter.
- **A package's modules** are compiled by `ff package`, with Python 3.13, as unchecked hash-based bytecode (PEP 552), which Python takes without reading the source: a code image dates every file at 1970-01-01, where a time-stamped `.pyc` would never match its source.
- **The start's log line says what it compiled:** `modulesCompiled`, the modules compiled from source while the handler's module loaded, and of them `bytecodeIgnored`, those whose `__pycache__` held a `.pyc` that Python didn't take, another Python's, or one time-stamped from a source whose date changed: `ff package --container` makes the bytecode this runtime takes. Inline code compiles its one module, `function.py`.

### Buckets, with boto3

A function's pods get a key to its account's buckets in their environment, as AWS Lambda gives a function its role's credentials: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` and `AWS_DEFAULT_REGION`, and `AWS_ENDPOINT_URL_S3`, FF's S3 endpoint inside the cluster, an IP address. boto3 reads all of them, so `boto3.client("s3")` reaches the account's buckets as it is, path-style, as boto3 addresses an IP address by itself ([ADR 0009](../../docs/adr/0009-buckets.md)). The key is the function's own, made at its first deploy (an older function gets its own the next time an update rolls it out) and revoked when it is deleted; it reaches every bucket of the account, read-write, and its requests are checked as any key's. FF sets these names: a function's own variables can't.

boto3 isn't in the image, as it is in Lambda's Python runtimes: name it in the package's `requirements.txt`, which `ff deploy <folder>` installs.

### Queues, with boto3

With the same key, the pods get `AWS_ENDPOINT_URL_SQS`, FF's SQS endpoint inside the cluster, so `boto3.client("sqs")` reaches the account's queues as it is ([ADR 0010](../../docs/adr/0010-queue.md)). boto3 sends every request to that endpoint, whatever the host of a queue's URL: a URL from outside (`https://sqs.<domain>/…`, as clients outside the cluster get it) works as it is, FF reading a queue's URL by its path.

### Functions, with boto3

With the same key, the pods get `AWS_ENDPOINT_URL_LAMBDA`, FF's Lambda endpoint inside the cluster, so `boto3.client("lambda")` sends there as it is ([ADR 0014](../../docs/adr/0014-lambda-api.md)). A function's own key invokes its account's functions, as a role allowed to invoke them does, and does nothing else; an operation FF doesn't offer yet is refused in Lambda's words (`UnknownOperationException`).

## Memory

On Kubernetes the container's memory limit equals the function's memory, as on Lambda. A container that reaches it is killed by the kernel, all processes together (`memory.oom.group = 1`, verified on k3s v1.37.1), and repeated kills put the pod into CrashLoopBackOff. So the runtime stops the worker first:

- **Budget.** Once user code is loaded, the worker may use the function's memory (or the container limit, if lower), minus what the container already uses, minus 32 MB for the main process. The main process can hold a 6 MB request and reply more than once. The worker enforces this with `RLIMIT_DATA` = its current data size + the budget. Allocations beyond it raise `MemoryError`. The runtime reports `Runtime.OutOfMemory`, replaces the worker in about 0.1 to 1 s, and the container keeps running. Data the imports already reserved, such as numpy's buffers, is not charged twice.
- **Thread stacks.** `RLIMIT_DATA` also counts thread stacks, so Python threads get 2 MB stacks instead of 8 MB. Ten threads, the size of boto3's transfer pool, then take 20 MB of the budget rather than 80 MB.
- **Verified** on k3d through the API server proxy, with a 128 MB function: a hoarding handler got `Runtime.OutOfMemory` 5 times out of 5, the next invocation always succeeded, and the container restarted 0 times. With numpy 2.5.4 in a 128 MB container, 1000×1000 matrix products run and 2000×2000 gets `Runtime.OutOfMemory`; 2000×2000 runs in 256 MB.
- **What the budget misses** (memory that C extensions allocate in other ways, or a fork) still reaches the container limit. The worker's `oom_score_adj` of 1000 makes it the kernel's first choice of victim, but Kubernetes' group kill takes the whole container anyway.
- **Under gVisor** (K-11), `RLIMIT_DATA` is not enforced (verified), so the budget does not apply. A function that outgrows its memory meets the sandbox's limit instead.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `LAMBDA_TASK_ROOT` | `/var/task` | Where the user code lives; also the worker's working directory |
| `FF_HANDLER` | `function.handler` | `<module>.<function>`, as AWS Lambda's handler. Subdirectories are allowed: `src/app.handler` imports `src.app`. A module compiled into Python, such as `sys` or `time`, is refused with `Runtime.BuiltInModuleConflict`, as on Lambda: it would be imported instead of the function's |
| `FUNCTION_TIMEOUT` | `30000` | Invocation timeout in **ms** |
| `FUNCTION_MEMORY_LIMIT` | `128` | MB; sizes the worker's memory limit and sets `context.memory_limit_in_mb` |
| `FUNCTION_NAME`, `FUNCTION_VERSION` | `unknown`, `$LATEST` | Reported in `context` and the logs |
| `FF_INIT_TIMEOUT_MS` | `max(10000, FUNCTION_TIMEOUT)` | Limit for loading user code |
| `FF_MAX_QUEUE` | `32` | Invocations allowed to wait behind the running one, or behind the one held while the code loads |
| `FF_MAX_QUEUE_WAIT_MS` | `FUNCTION_TIMEOUT` | How long an invocation may wait for its turn before it gets 429, from its arrival, or from the code loaded for one that came while it loaded. The backend's own timeout covers this wait plus the run, so it never gives up on a call that is only waiting |
| `PORT` | `8080` | HTTP port (all IPv6 and IPv4 addresses) |
| `FF_EVENT_FORMAT` | `lambda` | `lambda`: the payload is the event; `wrapped`: FF's original wrapper around it. Anything else stops the runtime at start, with `unknown FF_EVENT_FORMAT` |

The function's own environment variables reach user code unchanged.

**A call's trace.** Each call runs with `_X_AMZN_TRACE_ID` set, as Lambda sets it: `Root=<the trace>;Parent=<16 hex digits of the call's own>;Sampled=0`, the trace the backend sends in `X-FF-Trace-Id`, else a new one, in AWS X-Ray's format (`1-<the time, 8 hex digits>-<24 random ones>`), for a call that came without, as `ff local`'s do. The worker sets it in `os.environ` before the handler runs; the worker runs one call at a time. AWS's SDKs pass the whole of it on in `X-Amzn-Trace-Id` when told to, so that the call the function makes joins its trace. Each JSON line of a call names its `traceId` after its `requestId`.

`os.cpu_count()` reports the node's CPUs, not the function's CPU share (8 in a container limited to half a CPU). Libraries that size thread pools from it, such as numpy's OpenBLAS, then start more threads than the function can use. Set `OPENBLAS_NUM_THREADS` or `OMP_NUM_THREADS` in the function's environment.

## Logs

The user's `print` and `logging` output goes to stdout unchanged. Each invocation adds Lambda-format lines:

```
START RequestId: <id> Version: $LATEST
END RequestId: <id>
REPORT RequestId: <id>	Duration: 12.34 ms	Billed Duration: 13 ms	Memory Size: 128 MB	Max Memory Used: 38 MB
```

The first call to run also reports what the start took, as Lambda's first call after its init phase does: its `REPORT` ends with `Init Duration: 812.40 ms`, from the process's start to the code loaded, the sum of `X-FF-Boot-Ms` and `X-FF-Load-Ms`. The start's log line, `function initialized`, carries the same three times: `startedAt`, `bootMs` and `loadMs`; and what the load compiled, `modulesCompiled` and `bytecodeIgnored` ([Bytecode](#bytecode)).

`Max Memory Used` is the peak resident memory of the main process plus the worker. Platform events (start, initialization, timeouts, restarts) are one-line JSON, written by `json.dumps`, so with a space after each `:` and `,`. An exception from the handler is also logged as one JSON line, the same as the Node.js runtime writes:

```json
{"time": "…", "level": "error", "msg": "function error", "requestId": "…", "traceId": "1-…", "errorType": "ValueError", "errorMessage": "…", "stackTrace": ["  File \"/var/task/function.py\", line 3, in handler\n    raise ValueError(\"…\")"]}
```

A worker replaced after `Runtime.OutOfMemory` is logged as `function worker crashed; restarting`, with the request ID, as on the Node.js runtime. **Environment variables are never logged.**

**A call's output comes before its `END`,** as the log collector needs it to give each line its call's request ID ([ADR 0005](../../docs/adr/0005-log-pipeline.md)). The worker's stdout and stderr are pipes that the main process reads, each on a thread of its own, and forwards line by line (`ff_runtime/output.py`), as the Node.js runtime's main thread forwards its worker's:
- **The end of a call's output is marked.** Before it sends a call's result, the worker flushes `sys.stdout` and `sys.stderr` and writes an end-of-call marker to each, with the call's request ID; the main process takes the markers out of what it forwards, and writes `END` and `REPORT` once both have come.
- **It waits a second at most,** for markers that a blocked or closed stream holds up, and, when the worker is stopped at a timeout or has died, for its streams to end: what the call wrote before comes ahead of the timeout's line and `END`. `Duration` stops when the result comes, so the wait is never billed.
- **Both streams merged line by line.** The worker runs unbuffered, so a line can come in parts, a `print`'s text before its newline: a line a stream left open is held until its end, so that the other stream's lines never split it in a log that reads both, and written as it is past 16 KB, as the container's runtime splits a longer line too.
- **A line left open,** by `sys.stdout.write` without a newline, is ended before the runtime's next line, or when the worker's stream ends, so that `START`, `END`, `REPORT` and the JSON lines always start a line.
- **Lines written after the handler returned,** by a thread it left running, come after `END`, as on Lambda.

**A call's log, given back.** With `X-FF-Log-Type: Tail`, the answer carries `X-FF-Log-Result`: the base64 of the call's last 4 KB of log, from its `START` to its `REPORT`, which the backend gives back as Lambda's `X-Amz-Log-Result` for `Invoke` with `LogType` `Tail`; the log store has a line only seconds after it is written. The runtime keeps what it writes while the call runs, its own lines and the call's on both streams, merged line by line as above.

## What changed in v4

Protocol v4 (2026-12-22, [ADR 0019](../../docs/adr/0019-cold-starts.md)) is for cold starts, as for Node.js: a call can reach a pod before its code has loaded, and the runtime tells what its start took. Handlers, events, errors and v3's headers are as they were, so a backend that knows only v3 works with v4's pods as with v3's.

| | v3 | v4 |
|---|---|---|
| Calls that come during the load | the first held for the load; each one behind it counted the load in its wait for its turn, from its arrival | each one's wait counted from the code loaded |
| What the start took | in the log lines' times only | `X-FF-Started-At`, `X-FF-Boot-Ms` and `X-FF-Load-Ms` on the first answer, and on that of every call held for the load, and in the `function initialized` line; `Init Duration` at the end of the first call's `REPORT` |
| How long a call waited | not said | `X-FF-Queued-Ms` on every answer to a call the runtime took |
| A failed load's answer | `X-FF-Function-Error: Unhandled`, as the function's own error | `X-FF-Load-Failed: true` too |
| The startup line, the server header | `"protocol": 3`, `ff-runtime-python/3` | `"protocol": 4`, `ff-runtime-python/4` |

The process's start is read from `/proc/self/stat`, in steps of 10 ms, so the boot includes the interpreter's own start, before the runtime's first line runs. In a pod that is the container's start: a shell started as a pod's command was 10 ms old at its first command under runc, and 10 to 100 ms under gVisor, which loads the program itself. Under Docker alone, as `ff local` runs it, the process is made before Docker starts the container, so the boot there also counts that wait, 0.4 s on the development machine. Where `/proc` says nothing, the boot starts when the runtime's module is imported. The server already listened before the worker started, as Node.js's now does.

## What changed in v3

Protocol v3 (2026-10-21, step-1 plan U-03, [ADR 0007](../../docs/adr/0007-function-events.md)) changes the event, as for Node.js, and nothing else: the handler gets the payload itself, any JSON value, unless `FF_EVENT_FORMAT=wrapped`, which every function made before v3 has, and which builds v2's wrapper. The startup line says `"protocol": 3`, with `"eventFormat"`, and the server header `ff-runtime-python/3`.

Two optional headers came later in v3 (2026-11-03), for Lambda's `Invoke`: `X-FF-Log-Type: Tail`, answered with `X-FF-Log-Result`, and `X-FF-Client-Context`. A runtime built before them ignores both, and gives back no log.

`X-FF-Trace-Id` came later still in v3 (2026-11-10): the call's trace, which the function gets in `_X_AMZN_TRACE_ID`. A runtime built before it ignores it, and sets no `_X_AMZN_TRACE_ID`.

## What changed in v2

Protocol v2 (2026-10-17, client-readiness plan P-04) keeps v1's HTTP interface, so the backend works with both; a function moves to v2 at its next update. For Python, three things changed, as for Node.js: the out-of-memory replacement is logged; a reload that fails after a crash makes the runtime exit, so that Kubernetes restarts the container, instead of leaving the pod unready for good; and a call waits at most `FF_MAX_QUEUE_WAIT_MS` (one timeout by default) for its turn, then gets 429. The startup line says `"protocol": 2`, and the server header `ff-runtime-python/2`.

## Developing and testing

```bash
cd runtimes/python
python3 -m unittest discover -s tests -v   # L1: 57 protocol tests on real processes, ~25 s, no Docker, no packages
tests/container-smoke.sh                   # L2: builds the image and runs it hardened (read-only, uid 10001, no capabilities)
```

The L1 tests need Python 3.11 or later on the host (for `python -P`).
