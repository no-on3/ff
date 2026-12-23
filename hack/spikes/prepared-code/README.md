# Prepared code spike

What code prepared before its pod starts does to a cold start: the cold start plan's question about the load, the stage that a tenth of a CPU makes longest. Python's bytecode compiled ahead, a `.js` beside a TypeScript handler, and Node.js's compile cache for the runtime's own files. Two scripts, on the dev cluster:

```bash
FF_BIN=cli/target/debug/ff hack/spikes/prepared-code/run.sh --calls 20            # about 2½ hours at 100m, boto3's calls time out
FF_BIN=cli/target/debug/ff hack/spikes/prepared-code/run.sh --calls 10 --cpu 1    # about 35 minutes, as the boost would start a pod
hack/spikes/prepared-code/compile-cache.sh                                         # about 6 minutes
```

`run.sh` makes eight packages and times each from zero with the cold start benchmark at 128 MB in gVisor (`hack/k8s/cold-start-benchmark.sh --package`), which splits each wait into its stages. `FF_BIN` names an `ff` to package with, the release build by default. Its tables and the packages' sizes go to `hack/.spikes/prepared-code/`, which git ignores.

| Package | What it holds | Bytes | Files |
|---|---|---|---|
| `py-none` | The baseline's boto3 case (`hack/k8s/cold-start/zip-python-boto3`), as `ff package` makes it today | 16,882,396 | 2,205 |
| `py-timestamp` | The same, with bytecode compiled by the runtime's own Python 3.13 at `/var/task`, where the code runs, time-stamped from its files as they are | 18,257,393 | 2,402 |
| `py-timestamp-epoch` | Time-stamped from files first dated at the epoch, as the code's image dates every file | 18,256,648 | 2,402 |
| `py-checked-hash` | Checked against a hash of its source (`--invalidation-mode checked-hash`) | 18,258,056 | 2,402 |
| `py-unchecked-hash` | Never checked (`--invalidation-mode unchecked-hash`) | 18,258,035 | 2,402 |
| `js-ts` | The inline TypeScript case's `function.ts` alone: the runtime loads its compiler to transpile it | 191 | 1 |
| `js-js-map` | With the `function.js` the runtime's own transpile makes beside it, its source map inline; the runtime takes the `.js` first | 761 | 2 |
| `js-js` | The same `.js` without its source map | 419 | 2 |

The machine has no `zip` or `unzip`: the script zips with Python's `zipfile`, which stores a file dated before 1980, as the epoch, at 1980, the format's first day. The code's image dates every file at the epoch anyway.

## Findings, 2026-12-22

Commit `f28ac07`, k3s v1.37.1, gVisor `20260928.0`, 8 CPUs (i5-1135G7), bare metal, 128 MB, one call at a time. Medians in milliseconds. *Loaded* is the stage from the runtime listening to the code loaded. A call that passes the 10 s start-up limit fails, and counts as the slowest in the loaded median. Each difference comes with a 95% interval, bootstrapped from the calls; an interval that holds zero means the difference isn't shown.

### At 128 MB's own CPU, 100m, 20 calls a package

The run was cut once, by the dev cluster's node restarting under the machine's load; `py-timestamp` had 14 calls by then, and the six other packages were timed again from the beginning.

| Package | Calls | Timed out | Loaded | Total, of the calls answered |
|---|---|---|---|---|
| `py-none` | 20 | **20** | over the limit | none answered |
| `py-timestamp` | 14 | **13** | over the limit | 1 answered |
| `py-timestamp-epoch` | 20 | 3 | 9,297 | 14,577 |
| `py-checked-hash` | 20 | **10** | over the limit | 14,924 |
| `py-unchecked-hash` | 20 | 2 | 8,147 | 13,019 |
| `js-ts` | 20 | 0 | 2,902 | 7,064 |
| `js-js-map` | 20 | 0 | 953 | 4,983 |
| `js-js` | 20 | 0 | 899 | 5,111 |

1. **Today, boto3 doesn't start at 128 MB.** Without bytecode, Python compiles every module it imports, at a tenth of a CPU, through the sandbox's file system, and no call of 20 loads within the limit.
2. **Bytecode time-stamped from the files as they are does nothing.** A time-stamped `.pyc` records its source's modification time and size, and Python takes it as stale when they differ. The code's image dates every file at the epoch, so no recorded time matches: Python compiles each module again, and can't write the result to the read-only code. `python -m compileall` on a package as it is, the obvious fix, gains nothing here.
3. **Bytecode compiled from files dated at the epoch is read,** and 17 of 20 calls load, in 9.3 s.
4. **Checked-hash bytecode is slower than time-stamped:** each import reads its source as well as its `.pyc`, and hashes the source, to check the `.pyc`. Half the calls passed the limit.
5. **Unchecked-hash bytecode is the fastest,** 1,151 ms [−2,299, −345] under the time-stamped from the epoch: each import reads its `.pyc` alone. The code can't change under a deployed version, its image is immutable, so the check guards nothing.
6. **Even so, at a tenth of a CPU boto3 still loads in 8 s,** 2 calls of 20 over the limit: bytecode alone doesn't make it fit at 128 MB.
7. **A `.js` beside the TypeScript saves 2 s:** the load goes from 2,902 to 953 ms, −1,949 [−2,193, −1,754], as the runtime finds the `.js` first and never loads its compiler.
8. **The inline source map costs nothing measurable:** without it, −54 ms [−296, +96].

### The error's trace, a prepared `.js` against today's transpile

The runtime's image under Docker, a handler that throws on line 10 of a 15-line `function.ts`, with an interface and a type above it:

| Code | The trace the runtime logs |
|---|---|
| `function.ts` alone, transpiled by the runtime | `at totalOf (/var/task/function.ts:10:11)`, `at handler (/var/task/function.ts:15:64)` |
| `function.js` beside it, its source map inline | the same two lines |
| `function.js` beside it, no source map | `at totalOf (/var/task/function.js:6:15)`, `at handler (/var/task/function.js:10:34)` |

9. **With its map inline, a prepared `.js` keeps the trace on the TypeScript's lines,** as the runtime turns source maps on for the code it loads. Without it, the trace names lines the user never wrote.
10. **A prepared `.js` also gives back memory:** the first call's `REPORT` line said `Max Memory Used: 105 MB` with the compiler loaded, in a 128 MB function, and 72 to 73 MB with a `.js` beside it.

### At a whole CPU, as the boost would start a pod, 10 calls a package

`run.sh --cpu 1 --calls 10`, commit `f28ac07`. Every call answered. *To loaded* is each call's asked, placed, booted and loaded together: from the call's arrival to the code loaded.

| Package | Placed + booted | Loaded | Difference | To loaded | Total |
|---|---|---|---|---|---|
| `py-none` | 2,176 | 852 | | 3,086 | 4,816 |
| `py-timestamp` | 2,082 | 846 | −6 [−60, +40] | 2,942 | 4,585 |
| `py-timestamp-epoch` | 2,084 | 538 | −314 [−346, −266] | 2,662 | 3,016 |
| `py-checked-hash` | 2,126 | 564 | −288 [−335, −237] | 2,700 | 2,977 |
| `py-unchecked-hash` | 2,036 | 542 | −310 [−348, −268] | 2,584 | 2,974 |
| `js-ts` | 2,007 | 184 | | 2,200 | 2,956 |
| `js-js-map` | 1,994 | 71 | −112 [−135, −94] | 2,078 | 2,908 |
| `js-js` | 1,884 | 74 | −110 [−131, −93] | 1,970 | 2,976 |

The differences are to `py-none` and to `js-ts`, today's packages.

11. **A whole CPU alone makes boto3 start:** without bytecode, it loads in 852 ms, and every call answers.
12. **Bytecode then takes 310 ms off the load,** 500 off *to loaded*, for each of the three kinds Python reads. They are equal at a CPU: every difference between them is within 30 ms, and every interval holds zero. The time-stamped kind from the files as they are still gains nothing, −6 ms.
13. **The totals make it look larger:** 4.8 s against 3.0 s, for a load 310 ms longer. The readiness probe ticks every 2 s from the container's start, and a start a little longer can miss a tick and wait for the next. A call that doesn't wait for the probe ends with the load.
14. **A `.js` beside the TypeScript saves 110 ms of load at a CPU,** against 2 s at 100m, and the source map still costs nothing, +2 ms [−19, +24].

### Node.js's compile cache for the runtime's own files

`compile-cache.sh`, Node.js 24.22.2. The runtime's own code is 8 files, 76 KB; the TypeScript compiler already has a V8 cache of its own (`runtimes/nodejs/src/typescript-cache.ts`). The script fills Node.js's compile cache once, under Docker, from the runtime's image and a warm-up handler that isn't the one timed. It then starts one pod at a time in gVisor at 128 MB, as a function's pod, the cache mounted read-only from a ConfigMap, alternating with `NODE_COMPILE_CACHE` pointing at it and without. The times are from the start of the container's first process to the runtime's log lines, on the sandbox's clock. 12 starts a way, 90% intervals:

| CPU | To listening, without | With | Difference | To the code loaded, without | With | Difference |
|---|---|---|---|---|---|---|
| 100m | 1,049 | 895 | −154 [−302, −7] | 1,950 | 1,797 | −152 [−454, −4] |
| 1 | 50 | 51 | +0 [−3, +4] | 112 | 124 | +12 [−6, +26] |

15. **The cache is read inside gVisor,** built under Docker: Node.js's own report (`NODE_DEBUG_NATIVE=COMPILE_CACHE`, `debug-*.log`) says V8 accepted the entry of each of the runtime's 8 files. A read-only cache doesn't stop the start: the handler's own file finds no entry, and Node.js goes on without one. Node.js 24 has no switch to say the cache is read-only; 26.8 adds one.
16. **Three things the cache's build must get right:**
   - Node.js writes its cache when the process ends, so the runtime that fills it has to stop on a signal it answers. A process killed leaves the folder empty.
   - The cache's folder is named after Node.js's version, its build and the user's ID (`v24.22.2-x64-964aae3f-10001`), so it must be built as the user the pods run as, 10001.
   - It must be filled from a handler that isn't a customer's, so that only the runtime's own files are in it.
17. **It saves 150 ms at a tenth of a CPU, and nothing at a whole CPU.** At a CPU the runtime takes 50 ms to listen and 112 ms to load a handler. At 100m it takes a second to listen, and another second for the worker thread to start and load a 1-line `.js`.

**Not kept.** The plan keeps a change only for 100 ms or more at 128 MB in gVisor. With the boost, a 128 MB pod starts at a whole CPU, where the cache changes nothing. It would matter only if pods started at their size's CPU.

## What the plan does with it

- **Python:** `ff package` compiles unchecked hash-based bytecode, in the runtime's own image, at `/var/task`. It's the fastest at 100m, equal to the other valid kinds at a CPU, and it doesn't depend on the image's dates. The check that the other kinds make guards nothing, since a version's code can't change.
- **TypeScript:** a `.js` beside each `.ts`, transpiled as the runtime transpiles it, its source map inline. The source map costs nothing measurable, keeps the trace on the TypeScript's lines, and the compiler's 33 MB stays unloaded.
- **Node.js's compile cache:** left out while the boost starts every pod at a whole CPU.
