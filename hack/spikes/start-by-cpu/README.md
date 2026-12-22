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
