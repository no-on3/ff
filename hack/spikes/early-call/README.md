# Early call spike

How long the kubelet takes to report a started pod, and what a function's first call gains when it's sent to the pod before the pod is Ready: the cold start plan's question for its early call, built only if it gains 300 ms or more over a watch of the pods with a readiness probe each second. One script, on the dev cluster:

```bash
hack/spikes/early-call/run.sh                  # about 20 minutes at five calls a way
hack/spikes/early-call/run.sh --calls 20       # about 80 minutes
hack/spikes/early-call/run.sh --sandbox none
```

- **The functions:** both inline cases, TypeScript on the Node.js runtime and Python, at 128 MB, deployed by the backend's driver and scaled from zero by it, as a cold start does. A watch follows the pod, as the backend's view of the pods does.
- **Four ways to send the first call** (`early-call.ts`):
  - *inside*: posted to the pod's address as soon as the watch shows it, from a pod in the cluster (`client.mjs`), as a backend in the cluster would. A refused connection is retried every 50 ms.
  - *outside*: the same through the API server's proxy to the pod, as a backend outside the cluster would.
  - *ready-2s*: through the function's Service once the watch shows the pod Ready, with today's readiness probe every 2 s.
  - *ready-1s*: the same with the probe every second, which is what the early call is measured against.
- **Each trial's moments**, in milliseconds from the scale's write:
  - from the watch: when it first sees the pod, its address, its container running, and the pod Ready;
  - from the runtime's log lines as the node stamped them: listening, code loaded, the call's START;
  - from the client: when the runtime took the call, and its answer.
- The tables, a table per way and every trial's moments as JSON, go to `hack/.spikes/early-call/`, which git ignores.

## Findings, 2026-12-22

Commit `40be606`, k3s v1.37.1, gVisor `20260928.0`, 8 CPUs (i5-1135G7), 128 MB in gVisor (100m of CPU), 20 calls a way, all 160 answered 200. Medians in milliseconds from the scale's write. *Wait* is the time from the code loaded to the answer.

| | inside | outside | ready-2s | ready-1s |
|---|---|---|---|---|
| Python: answered | 5,188 | 5,261 | 6,366 | 5,816 |
| Python: 90th percentile | 6,296 | 5,688 | 6,988 | 6,052 |
| Python: code loaded | 5,159 | 5,166 | 5,198 | 5,118 |
| Python: wait | 4 | 64 | 976 | 412 |
| TypeScript: answered | 6,782 | 6,890 | 7,023 | 7,035 |
| TypeScript: 90th percentile | 7,556 | 7,336 | 8,917 | 8,040 |
| TypeScript: code loaded | 6,583 | 6,741 | 6,702 | 6,644 |
| TypeScript: wait | 196 | 197 | 593 | 590 |

1. **Against a probe each second, a call sent early gains 628 ms for Python and 253 ms for TypeScript** at the median. Through the API server's proxy it gains 555 ms and 145 ms. Against today's 2 s probe it gains 1,178 ms and 241 ms.
2. **The early call takes the wait after the code loads away, for both runtimes.**
   - Python's call is answered 4 ms after its code loads.
   - With a probe each second, a Python call waits 412 ms after the load, and a TypeScript call 590 ms.
   - With a probe every 2 s, the wait is 976 ms for Python and 593 ms for TypeScript.
   - The totals differ less than the waits do because the load's own time varies by more than a second between its 10th and 90th percentiles: 6.1 to 7.3 s for TypeScript, 4.6 to 5.7 s for Python.
3. **A TypeScript call sent early is answered about 200 ms after the code loads,** from inside the cluster and through the proxy alike (196 and 197 ms at the median, 201 and 202 ms at the 90th percentile). The runtime dispatches a waiting call at once once the code is loaded (`runtimes/nodejs/src/main.ts`). The handler itself then takes 106 ms from inside and 152 ms through the proxy (the medians), against 3 ms when the call arrives later. The likely cause, not checked yet: just after the load, the pod has used up its CPU share, a tenth of a CPU, and each piece of work waits for the next 100 ms period. The CPU boost while a pod starts is expected to remove it, and its measurements are to check that.
4. **The probe's ticks fall at the same place in each second after the scale's write.** 119 of the 160 trials turned Ready between 0.85 s and 1 s past a whole second, with the probe each second or every 2 s.
   - The kubelet's prober (`pkg/kubelet/prober/worker.go` and `prober_manager.go`, read on Kubernetes' main branch) makes a probe's worker, and starts its ticker, on the first sync that sees the pod, before the container runs.
   - Its ticks probe nothing until the container has started.
   - When the kubelet's status update sees the container running and not yet ready, it probes at once and restarts the ticker from there.
   - Either way, the grid is set before the runtime listens, so a load that ends just after a tick waits up to a whole period.
   - Why the fractions cluster where they do isn't explained by those two files.
5. **The kubelet reports a pod soon enough for an early call.**
   - The watch sees a pod 7 ms after the scale's write (the median), and its address and its container running in the same event.
   - The runtime then listens 0.5 to 2.2 s later, which is the sandbox's and the runtime's boot, with the container's start in whole seconds.
   - The early call tried its connection 5 to 34 times, every 50 ms, before the runtime listened, and the runtime took it within about 100 ms of its "listening" line, either side, as the node stamps the line.
6. **At five calls a way, the first run** (commit `40be606` too) seemed to show TypeScript's code loading 300 ms later when called early. At 20 calls it doesn't (6,583 ms against 6,644). The five-call medians differ from these by up to 635 ms, so five calls don't settle a difference of a few hundred milliseconds.

**The plan's rule says to build the early call.**
- Python gains 628 ms over a probe each second, beyond the 300 ms threshold, from inside the cluster and through the proxy alike.
- TypeScript's gain falls short at 253 ms. It's held back by the 200 ms after its load (finding 3), which the boost addresses.
- The wait it removes, about 400 ms against a probe each second, is the same for both runtimes.
