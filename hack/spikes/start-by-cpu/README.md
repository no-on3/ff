# Start by CPU spike

How a function's start shortens with the CPU its pod gets: the cold start plan's question for its CPU boost, how much CPU a pod should start on. One script, on the dev cluster:

```bash
hack/spikes/start-by-cpu/run.sh              # about 50 minutes at five calls a cell
hack/spikes/start-by-cpu/run.sh --calls 3
```

- **The functions:** both inline cases, TypeScript on the Node.js runtime and Python, at 128 MB, their pods set to 100m (a 128 MB function's own share), 250m, 500m, one and two CPUs, in gVisor and without. Each is called from zero by the cold start benchmark (`hack/k8s/cold-start-benchmark.sh --cpu`), which splits each wait into its stages.
- **An empty container beside them:** the node's own pause image, which does nothing, from the pod's write to its readiness, at 100m and at a CPU, in gVisor and without. This is what the scheduler, the sandbox and the kubelet take before any runtime starts. It is timed from before `kubectl apply` to after `kubectl wait`, so it includes the start of two kubectl processes.
- Its tables go to `hack/.spikes/start-by-cpu/`, which git ignores.

## Findings, 2026-12-22

Commit `256b695`, k3s v1.37.1, gVisor `20260928.0`, 8 CPUs (i5-1135G7), five calls a cell, the medians in milliseconds. Kubernetes gives a container's start in whole seconds, so *placed* and *booted* share up to a second between them: their sum is the figure to compare.

| CPU | TypeScript, gVisor: total | placed + booted | loaded | TypeScript, no sandbox: total | placed + booted | loaded |
|---|---|---|---|---|---|---|
| 100m | 7,050 | 3,262 | 2,300 | 7,056 | 3,110 | 3,004 |
| 250m | 5,040 | 2,848 | 807 | 5,046 | 2,235 | 923 |
| 500m | 3,027 | 2,063 | 399 | 3,024 | 2,050 | 244 |
| 1 | 3,025 | 1,960 | 165 | 3,027 | 2,176 | 109 |
| 2 | 3,028 | 1,873 | 122 | 4,031 | 1,871 | 82 |

| CPU | Python, gVisor: total | placed + booted | loaded | Python, no sandbox: total | placed + booted | loaded |
|---|---|---|---|---|---|---|
| 100m | 6,043 | 4,466 | 899 | 6,043 | 4,201 | 800 |
| 250m | 5,045 | 2,717 | 319 | 3,024 | 2,433 | 215 |
| 500m | 3,029 | 2,034 | 139 | 3,032 | 2,035 | 80 |
| 1 | 3,025 | 2,084 | 96 | 3,022 | 2,046 | 29 |
| 2 | 3,028 | 2,082 | 63 | 3,024 | 1,943 | 28 |

| Empty container, write to Ready | gVisor | No sandbox |
|---|---|---|
| 100m | 2,474 | 2,273 |
| 1 CPU | 1,992 | 1,990 |

1. **CPU shortens the start up to half a CPU, then the totals stop falling.** From 100m to 500m a TypeScript function's start goes from 7 s to 3 s and Python's from 6 s to 3 s, in gVisor and without. From 500m to two CPUs every total stays at about 3 s.
2. **The totals land on whole seconds:** all 100 within 300 ms past one. The backend's wait reads the Deployment once a second, so a start is rounded up to the next read. Differences under a second, such as TypeScript's loading at 399 ms at 500m against 165 ms at a CPU, cannot show in the totals. This spike is to run again once the wait follows the pods' changes.
3. **Loading the code is what the CPU buys.** TypeScript's compile, with its code cache, takes 2.3 s at 100m and 165 ms at a CPU; Python's 0.9 s and 0.1 s. Two CPUs add little beyond one.
4. **About 2 s goes from the pod's write to its runtime listening, whatever the CPU from half a CPU on,** and most of it is not the runtime's. Placed and booted together (the runtime's own boot included, up to its line "runtime listening") stay at 1.9 to 2.1 s, with gVisor and without. An empty container, which boots nothing, takes about 2 s from its write to its readiness at a CPU (kubectl's own two starts included), and gVisor adds little to it. That part is the platform's: scheduling, the sandbox and its network, the code's image volume, the kubelet's status. No CPU boost shortens it.
5. **One disturbed call:** the fourth TypeScript call at 100m in gVisor (placed 4,299 ms, about twice its neighbours' time) ran while a type check of the backend ran beside the benchmark. It is kept in the tables: without it, the cell's median total would differ by 7 ms at most.

## Second run, 2026-12-22, the waits following the pods

Commit `d4ac7f8`: the benchmark's waits follow its view of the pods, as the backend's do since `678cc91`, so the totals are no longer rounded up to the backend's next read. The machine, the versions and the cells as above, five calls a cell. *To loaded* is the median of each call's asked, placed, booted and loaded together: the time from the call's arrival to the code loaded, which a call sent to the starting pod would wait, and which the CPU changes. *Total* still includes the readiness probe's wait, every 2 s.

| CPU | TypeScript, gVisor: to loaded | loaded | total | Python, gVisor: to loaded | loaded | total |
|---|---|---|---|---|---|---|
| 100m | 6,570 | 3,004 | 7,877 | 5,098 | 1,016 | 6,808 |
| 250m | 3,224 | 906 | 4,919 | 2,898 | 294 | 3,852 |
| 500m | 2,406 | 394 | 3,001 | 2,214 | 133 | 2,975 |
| 1 | 2,115 | 169 | 2,960 | 2,303 | 80 | 2,773 |
| 2 | 2,016 | 126 | 2,949 | 2,151 | 67 | 2,808 |

| CPU | TypeScript, no sandbox: to loaded | loaded | total | Python, no sandbox: to loaded | loaded | total |
|---|---|---|---|---|---|---|
| 100m | 6,750 | 2,956 | 7,108 | 4,944 | 895 | 5,102 |
| 250m | 3,180 | 901 | 4,923 | 2,483 | 279 | 2,796 |
| 500m | 2,210 | 290 | 2,969 | 2,233 | 61 | 2,950 |
| 1 | 2,161 | 100 | 3,000 | 2,127 | 30 | 2,862 |
| 2 | 1,985 | 85 | 2,964 | 2,086 | 28 | 2,561 |

| Empty container, write to Ready | gVisor | No sandbox |
|---|---|---|
| 100m | 2,627 | 2,267 |
| 1 CPU | 1,981 | 1,806 |

1. **The totals no longer land on whole seconds:** 24 of 100 within 300 ms past one, against all 100 in the first run. What is left of the wait after the load is the readiness probe's: from 500m on, every total is 2.6 to 3.0 s, of which 0.5 to 1 s follows the load.
2. **A whole CPU is where the curve flattens.** From 500m to a CPU, TypeScript's code reaches loaded 291 ms sooner in gVisor (its load 394 ms against 169 ms); from one CPU to two, 99 ms sooner (126 ms). Python's load is short from 500m on (133, 80 and 67 ms), and its time to loaded stays at 2.2 to 2.3 s, the platform's part.
3. **At 100m the load itself varies by a second between runs:** TypeScript's from 1.7 to 2.8 s in the first run and from 2.7 to 3.1 s in this one. The view changes the wait, not the load; five calls of a start this short of CPU don't give one figure.
