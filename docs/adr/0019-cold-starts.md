# ADR 0019: Cold starts: where the time goes, and what FF does about each part

| | |
|---|---|
| **Status** | Accepted: the cold start plan's decisions, confirmed on 2026-12-21 (the decision log's 101 to 112), amended here where its five spikes of 2026-12-22 measured otherwise, by the plan's own rules: a call sent to a starting pod only for 300 ms or more, a change to a runtime's or the sandbox's start only for 100 ms or more at 128 MB in gVisor. Built so far: the stages and the benchmark, the pod view and the waits on it, the stages as a metric, the raise from zero, the runtimes' protocol 4, the early call, the probe each second. The rest is to build |
| **Date** | 2026-12-22 |
| **Implementation** | The cold start plan's tasks Z-00 to Z-15, on the branch `feat/cold-start`. Built: the stages (`BE/src/orchestrator/kubernetes/cold-start-stages.ts`), the benchmark (`hack/k8s/cold-start-benchmark.sh`, `BE/scripts/cold-start-benchmark.ts`), the pod view (`BE/src/orchestrator/kubernetes/pod-view.ts`, `kube-watch.ts`), the waits on it, and `ff_cold_start_stage_seconds`; the raise from zero made on the Deployment's version as read (`kubernetes.orchestrator.ts`); the runtimes' protocol 4, the images `ff-runtime-nodejs:24-v4` and `ff-runtime-python:3.13-v4` (`runtimes/`); the backend reading it: each pod labelled with its runtime's protocol from the image's tag (`ff.dev/runtime-protocol`, `BE/src/orchestrator/runtime-protocol.ts`), which the pod view keeps, and a cold start's container start, boot and load taken from the runtime's answer, to the millisecond; the early call: a cold start's call sent to its pod as soon as the view shows the pod's address and protocol 4, held by the runtime for its load, a refused connection tried again every 50 ms, the calls of a burst spread over the starting pods, the fewest held first (`K8S_EARLY_CALL`, `kubernetes.orchestrator.ts` `callAsItStarts()`); the readiness probe each second, six failures in a row allowed, the 6 s it allowed before (`manifests.ts`), and a call that reached no ready pod through the Service first tried again after 25 ms, where it waited 100; the boost: a pod's CPU limit apart from its request and the account's quota with room for it (`manifests.ts`), its end in place (`start-cpu.ts`, `K8S_START_CPU_MILLICORES`, `K8S_START_CPU_SECONDS`), the right to resize and its limit (`deploy/k8s/base/20-clusterrole.yaml`, `40-admission-policy.yaml`), `ff_start_cpu_resizes_total`, `ff_start_cpu_overdue_pods` and `FFStartCpuNotLowered` |
| **Related** | [ADR 0020](0020-snapshots.md) (snapshots, not taken); [ADR 0003](0003-code-delivery.md) (the code's image, which gains a layer of FF's own); [ADR 0006](0006-operator-monitoring.md) (the operator's metrics); [ADR 0015](0015-versions-and-aliases.md) (a version's pods, made at its first call); the spikes: [`cpu-resize`](../../hack/spikes/cpu-resize/README.md), [`start-by-cpu`](../../hack/spikes/start-by-cpu/README.md), [`early-call`](../../hack/spikes/early-call/README.md), [`gvisor-start`](../../hack/spikes/gvisor-start/README.md), [`prepared-code`](../../hack/spikes/prepared-code/README.md) |

## Context

A function nobody has called for a while has no pod: FF scales it to zero. Its next call waits while the backend asks Kubernetes for a pod, the pod starts, its runtime boots and loads the code. That wait is the call's cold start, and FF reports it as `init_ms`. Its target, from the parent plan: under 3 s at the 95th percentile and under 2 s at the median, at 128 MB, in gVisor, on the development server, for a function as the console makes one in each runtime.

### The stages

The benchmark splits each cold start into five stages, each from the end of the one before:

| Stage | From, to |
|---|---|
| Asked | the call's arrival at the backend's driver, to the pod asked of Kubernetes |
| Placed | to the container's start: the controllers, the scheduler, the sandbox, the pod's network, the code's volume |
| Booted | to the runtime listening |
| Loaded | to the code loaded |
| Seen | to the call given to the function |

Kubernetes gives a container's start in whole seconds, so *placed* and *booted* share up to a second between them: their sum is the figure to compare. The benchmark runs on the development cluster (k3s v1.37.1, gVisor `20260928.0`, 8 CPUs, an i5-1135G7, bare metal) through the driver itself, and through FF's API for the development server.

### The baseline, 2026-12-21

128 MB in gVisor, 100m of CPU, `$LATEST` from zero, 20 calls a cell, medians in milliseconds:

| | Asked | Placed | Booted | Loaded | Seen | Waited | 95th percentile |
|---|---|---|---|---|---|---|---|
| Inline TypeScript | 5 | 2,035 | 1,412 | 2,651 | 939 | 7,057 | 8,070 |
| Inline Python | 5 | 1,916 | 2,400 | 898 | 1,188 | 7,045 | 7,063 |

A Python zip with boto3 never started at 128 MB, in gVisor or without: its load passed the 10 s start-up limit. Of the 125 cold calls that answered, 124 ended within 300 ms after a whole second, the driver reading the Deployment once a second. A version's first call of a run spent 1.06 s before its pod was asked for.

### Where the time goes, by the spikes

1. **Seen is timers.** The driver's read of the Deployment each second, then the kubelet's readiness probe every 2 s. The probe's ticks are set before the runtime listens (the kubelet's prober starts its ticker on the first sync that sees the pod), so a load that ends just after a tick waits up to a whole period. The waits on the pod view took the driver's read away: TypeScript's *seen* from 1,032 to 534 ms at the median, Python's from 1,532 to 1,350, the probe deciding the rest. A call sent to the starting pod (`early-call`) is answered 4 ms after Python's code loads, where a probe each second leaves 412 ms: against such a probe, Python gains 628 ms and TypeScript 253 ms at the median, 555 and 145 ms through the API server's proxy. The watch shows a pod 7 ms after the scale's write.
2. **Loaded is CPU, and the code's preparation.** At a tenth of a CPU TypeScript's load takes 2.3 to 3.0 s, its compiler run with its code cache, and Python's 0.9 s; at a whole CPU, 165 and 96 ms (`start-by-cpu`). Beyond a CPU it hardly falls: from one CPU to two, TypeScript's code is loaded 99 ms sooner, against 291 ms from half a CPU to one. Prepared code (`prepared-code`): a `.js` beside the `.ts` loads in 953 ms against 2,902 at 100m, 74 against 184 at a CPU; boto3 without bytecode never loads at 100m and loads in 852 ms at a CPU, 540 with bytecode.
3. **Booted is the runtime's start, and most of it the platform's.** At a whole CPU the Node.js runtime takes 50 ms from its process's start to listening and 112 ms to a handler loaded; at 100m, 1 and 2 s (`prepared-code`, in gVisor). Python's runtime boots 0.1 to 0.3 s slower than Node.js's at a CPU, by the spikes' *placed* and *booted* together.
4. **Placed is about 2 s at any CPU,** and an empty container takes as long from its write to Ready: 1,981 ms at a CPU in gVisor, 1,806 without (`start-by-cpu`). None of gVisor's settings moved a start by 100 ms at a CPU: file access `exclusive`, the root's overlay in memory or none, the KVM platform (`gvisor-start`). This is the platform's part: scheduling, the sandbox and its network, the code's image volume, the kubelet's status.
5. **Asked is a few milliseconds,** but for a version's first call, whose Deployment, Service and Secret the driver makes at the call.

### The resize, under gVisor

The boost rests on an in-place resize of a pod's CPU (`cpu-resize`):
- gVisor holds a pod's CPU limit, and follows a resize, down 686 ms after the write's answer and up 299 ms, the pod's status saying each.
- Kubernetes refuses a resize that would change a pod's class, so a pod boosted at its start is Burstable for its life.
- The namespace's quota counts the boosted CPU against `limits.cpu`: 1,025m while boosted (a CPU and gVisor's pod overhead), against 124m of requests.
- A container restarted in place keeps the lowered limit.

## Decision

### 1. Every cold start timed, by stage

The five stages, from the pod view and the runtime's lines, in `ff_cold_start_stage_seconds` beside `ff_cold_start_seconds`; the benchmark for every change, before and after, on the same machine, and through FF's API for the server's figures. The runtimes' protocol 4 says their own start in milliseconds: the process's start, its boot and its load, and `Init Duration` in the first call's `REPORT` line, as Lambda writes it.

### 2. No timer in a call's path

- **The waits follow a watch of the pods** (built): one watch of the pods with FF's function label, a view in memory by workload, the poll kept for while the watch is down.
- **The first call goes to the starting pod,** posted as soon as the view shows its address and its label says protocol 4, a connection not made tried again on a new one 50 ms after, for the start-up limit at most: refused, the runtime not listening yet, or out of reach or not made within a second, the pod's network not up yet, as under gVisor, whose sandbox answers for the pod's address only once it has started (left to the wait for a ready pod instead, the call waited 0.5 to 4 s more after its code had loaded, 9 of 40 cold starts on the development server on 2026-12-24); the runtime holds it until its code has loaded. A call that finds the pod's code loaded already, the kubelet not yet saying it is ready, counts no cold start: the runtime's answer tells its start only to the calls that waited for it. Nor does a call that comes once the view shows the pod ready, before the Deployment's status counts it, a moment after: it goes to the Service as a warm call (on the development server on 2026-12-25, one warm call in each of three cells of 20, 0.3 s after its cold call's answer, had been counted as a cold start of 2 to 4 ms). Python's gain, 628 ms, passes the plan's 300 ms; TypeScript's 253 ms falls short by the 200 ms its handler then waits for its tenth of a CPU, which the boost gives. It is built.
- **A call the Service doesn't take goes to a ready pod,** at once, on a connection of its own, as the first call goes to its starting pod: refused, or its connection never made, by a Service whose endpoints follow the pod's ready a moment later on each node, and a longer moment on a busy server, or that its node doesn't know yet, a version's at its first call. The view gives the pod, one of the ready ones at random, none told to stop; refused there too, the call goes back to the Service after the pause, and one a runtime refused as never run, its pod stopping, goes to the Service as before. On the development server warm calls right after a cold start had waited for the Service, tried again with a pause doubling to 1 s: 21 of 132 over 0.9 s after `$LATEST`'s cold starts on 2026-12-25 at night, 11 of 40 after a version's first call that evening; on the development cluster none over 50 ms. On the development server since 2026-12-26: the warm call right after each cold start, 20 a cell at 128 MB, none over 0.9 s, `$LATEST`'s median 188 ms and slowest 768, a version's first call's 200 and 402. Ten of those 40 calls took this path, answered within 402 ms; 29 reached their pod before the view had it ready, by the first call's own path.
- **A cold start at its account's quota makes room first,** before its pod is asked for: the driver reads the account's quota and counts what the pod would add, its memory and CPU with what its RuntimeClass adds, gVisor's 40 MiB and 25m, which the pod view reads off a pod of the account's. Where the quota lacks it, beside the room another cold start found a moment ago for a pod the quota doesn't count yet, the account's instances that run no call are stopped, the longest idle first, as many as give it back and no more, `$LATEST` down to its `minInstances` and a version's last one with its objects, as the idle sweep does; the call waits for their pods to go, about 6 s, as a pod told to stop answers for 5 s and the quota counts it until it has gone. Where none can give it, the call is refused at once, 429 `TooManyRequestsException`, Lambda's `ConcurrentInvocationLimitExceeded`, unbilled; so is a pod the quota refuses though the check found room, which the waits now see in the Deployment's `ReplicaFailure`. Before, a pod asked for without room was refused by the quota, and the ReplicaSet's controller tried again after a pause doubling at each refusal, whatever room came meanwhile: in the final measure on the development server, 84,508 and 42,428 ms for the eighth 1024 MB function in a row, the idle sweep stopping the seven before it once a minute. An account's checks run one at a time; one read of the quota per cold start, none in an account with no other pod. Built; on the development cluster (L3, 2026-12-25, 128 MB in gVisor, a quota of 350 MiB), the room came 6 s after the check and the call was answered within 11 s of it, and each refusal within the second. On the development server on 2026-12-26, ten 1024 MB functions called one after another, it gave room, not always in time: Python's last three made room in 4.8 to 6.6 s and answered in 7.9 to 12.1 s, where 42.4 s before; TypeScript's tenth was refused after 15.5 s, where 84.5 s before, the pod stopped for it still counted by the quota when the wait ended, 15 s (the stop's delay and 10), its sandbox still there 19 s after its runtime was told to stop, the cause not found, the server's disk busy. How long the wait should be is open.
- **The probe each second,** its failures allowed raised so that its tolerance stays 6 s, for the pods still on protocol 3 and for the calls that follow.
- **The scale from zero is one conditional write,** refused when the count is no longer zero, so that a cold start never takes back a burst's instances.

### 3. A whole CPU while a pod starts

- **A pod is made with a CPU limit of one CPU** where its size's is less, and its limit set to its size's by an in-place resize when its code has loaded or 10 s after its container started, whichever comes first. One CPU is where the curve flattens. A size of a CPU or more, 1,769 MB and up, is made as before.
- **Its CPU request is its size's CPU less a millicore, for good,** since a resize may not change the pod's class; memory is requested in full, as today.
- **The backend lowers it** (`StartCpu`), told of each pod by its watch of the pods. The pod's template says the CPU it is lowered to, in the annotation `ff.dev/cpu-after-start`. The resize is a strategic merge patch of the pod's `resize` subresource, which merges the containers by name; a JSON merge patch would replace the list, and the API server refuses it. A resize that fails is tried again 2 s later; a sweep each minute lowers any pod missed, a backend restarted among them. Every backend lowers every pod: a second resize to the same limit changes nothing, so no backend leads.
- **The account's quota's `limits.cpu` is set apart from `requests.cpu`:** the plan's CPU and the boost again for each of its pods, 28 CPUs for the beta plan's 8 CPUs and 20 pods. A pod's limit is at most its request and the boost, gVisor's overhead in both, so its pods' limits never pass that sum while their requests fit the plan: a burst of starts is never refused by it. The plan's pods times the boost and gVisor's overhead, as first written, would refuse one: a 10 GB pod (5,814m with gVisor's overhead) and 17 boosted ones fit the plan's requests, 7,922m, but not those limits: 23,239m against 20,500m, so the 15th boosted start would be refused. A key's renewal and a version's first call, which write a pod's template without the plan, first give an older quota that room, from the plan's values it holds.
- **The right and its limit:** the backend's role may `get` and `patch` `pods/resize` (kubectl reads the subresource before it patches). The admission policy holds it to the accounts' namespaces and to the CPU limit of the function's container, which stays set: a resize of memory or of a request, or one that removes the limit, is refused.
- **Watched:** `ff_start_cpu_resizes_total{result}`, both results' series there from the start at zero, and `ff_start_cpu_overdue_pods`, the pods still at their start's CPU a minute after their container started, which the alert `FFStartCpuNotLowered` names after 5 minutes; the dashboard "FF platform" shows both beside the cold starts' stages.
- **Its settings:** `K8S_START_CPU_MILLICORES`, 1,000 by default, 0 making pods as before; `K8S_START_CPU_SECONDS`, 10. The resize needs Kubernetes 1.33 or later.
- **A container restarted in place starts at its size's CPU,** since it keeps the lowered limit.
- The init phase stays unbilled.

### 4. The pods' class, and the order in which a node out of memory stops pods

Function pods are Guaranteed today, and Burstable once boosted. What changes is the order in which a node short of memory stops pods. The rules are Kubernetes' ([node-pressure eviction](https://kubernetes.io/docs/concepts/scheduling-eviction/node-pressure-eviction/), [pod quality of service](https://kubernetes.io/docs/concepts/workloads/pods/pod-qos/)); the scores were read on the development cluster's node:

- **The kubelet's eviction, which acts first,** ranks pods by whether they use more memory than they requested, then by priority, then by how far over their request they are. A function pod requests its whole size, and its limit is the same, so it never uses more than it requested: it ranks with Guaranteed pods, last, as it does today.
- **The kernel's out-of-memory killer, when the node runs out before the kubelet acts,** kills the process with the highest score: its share of the node's memory, plus an adjustment the kubelet sets by class. A Guaranteed pod's is −997. A Burstable pod's is 1000 less 1000 times its memory request over the node's memory, between 2 and 999. On the development cluster's 2 GiB node, gVisor's sandbox process for a Guaranteed function pod at 128 MB had −997, and for a boosted one 939. On a node of 64 GiB, a boosted 128 MB pod's would be about 998.
- **So once boosted, a function pod is no longer the kernel's last choice.** It ranks with the platform's own Burstable pods, the log collector and CoreDNS among them, which request 32 to 70 Mi on the development cluster, each then by its memory's use. Today the kernel kills every one of those before any function.
- **A function that passes its own size is killed by its own limit,** in either class, as today.

### 5. The code prepared before its pod starts

- **TypeScript is transpiled when the code's image is made,** into a layer of FF's own after the customer's: a `.js` beside each `.ts` the runtime would otherwise transpile, its source map inline. The runtime finds the `.js` first and never loads its compiler. The inline map costs nothing measurable: without it, the `.js` loads 54 ms sooner at 100m [−296, +96] and 2 ms later at a CPU [−19, +24]. It keeps an error's trace on the `.ts` lines: `function.ts:10:11` with it, `function.js:6:15` without. A 128 MB function also uses 73 MB in place of 105, the compiler unloaded.
- **`ff package` compiles Python's bytecode, unchecked and hash-based,** in the runtime's own image, at `/var/task`. The code's image dates every file at the epoch, so bytecode time-stamped from the files as they are never matches them: Python compiles each module again, and boto3's package still fails every call at 100m. Bytecode time-stamped from files first dated at the epoch matches, and so does a checked hash; at a CPU the three load alike (538 to 564 ms). At 100m unchecked is the fastest, 1.15 s under the time-stamped, where checked hash reads and hashes each source and half its calls passed the limit. A version's code can't change, so the check guards nothing.

### 6. The runtimes' and the sandbox's own start

- **No setting of gVisor's is taken:** none moves a start by 100 ms at a CPU, and at 100m their effects are within what one run varies by. `exclusive` would stop the database CA's Secret following its renewal, and KVM needs bare metal. The settings gVisor's documents say weaken the sandbox, `network = "host"` and `nvproxy`, are never taken.
- **Node.js's compile cache for the runtime's own files is not taken:** built under Docker and mounted read-only, gVisor takes it, and it saves 150 ms at 100m and nothing at a CPU.
- **The Node.js runtime's own start is left as it is:** at a CPU it takes 112 ms from its process's start to a handler loaded, so no change to it can gain 100 ms.
- **Python's runtime start is left as it is too:** with the boost it boots in 130 ms, from its process's start to listening, and loads a handler in 73 ms (the development cluster's median, 128 MB in gVisor). Python's interpreter alone starts in 32 to 36 ms, measured in Docker without gVisor, which only adds to it, so the runtime's own code holds at most 98 ms of the boot, and no change to it can gain 100 ms.

### 7. A version's first call, and snapshots

The work before a version's pod is done at once where nothing waits on it. On the development server on 2026-12-25 a version's first call spent 1.74 s (TypeScript) and 0.97 s (Python) on average before its pod was asked, where `$LATEST`'s spent under 50 ms: about thirteen round trips one after another, its record, its package's record, its image checked in the registry (the manifest, then its three blobs), and the driver's seven reads and writes to an API server whose store is on a slow disk. Now its record and its image's check go together, the blobs' checks all at once; then the driver's reads, `$LATEST`'s move onto its label and the quota's room together, the version's Secret and Service together once the move is done, so that a move that fails still makes nothing of the version, and the Deployment last: about seven round trips deep. On the server on 2026-12-25 in the evening, *asked* went down to 1.25 s (TypeScript) and 0.74 s (Python) on average, a quarter less, not half; the steps left are mostly writes, three one after another to the API server, whose store is on the slow disk, which would be most of it (not measured step by step); the whole call's median, 3,130 and 2,203 ms, came under a busier server than the night before's. Snapshots, a function restored from its sandbox's checkpoint, are not taken ([ADR 0020](0020-snapshots.md)): a restore goes into a new pod, whose own start already takes more than the 1.5 s a cold start from a snapshot had to answer in, and it could save half a second at most.

## The plan, amended

- **The first call to the starting pod (D3) is built:** its rule is met for Python.
- **The boost (D5) is built:** gVisor follows a resize. Its size is one CPU. The quota's CPU limits are the plan's CPU and the boost for each pod, not the plan's pods times the boost and gVisor's overhead (section 3).
- **TypeScript transpiled at the image (D6)** and **Python's bytecode (D7)** stand as planned, and D7's reason is the one above.
- **The runtimes' and the sandbox's own start (D8):** no gVisor setting and no compile cache are taken; neither runtime's own start is changed, as with the boost no change to either can gain 100 ms.

## Consequences

- **The watch, the early call and the boost remove the waiting; the 2 s before the runtime listens stay.** At a whole CPU, on the development cluster, a call's arrival to its code loaded is 2.1 s for TypeScript and 2.3 s for Python at the median (`start-by-cpu`'s second run), nearly all of it *placed* and *booted*. With the call sent to the starting pod, a cold start ends close to that. The 95th percentile under 3 s looks within reach; the median under 2 s doesn't on this machine, unless *placed* shrinks. The development server's baseline says whether the target is changed, with its reason.
- **Measured with the boost, on the development cluster (2026-12-24), 128 MB in gVisor, 20 calls each, at the median:** inline TypeScript 4,732 ms at 100m and 1,978 ms starting at a whole CPU, its 95th percentile 5,087 and 2,422; inline Python 5,126 and 2,071, 5,467 and 2,225. The runtime's start and the code's load fall under 0.2 s together; *placed* shrinks too, 2.6 to 1.9 s for TypeScript, as the sandbox's own start runs under the pod's CPU limit, and is what is left.
- **What is in the 2 s isn't broken down yet:** the scheduler, the sandbox's creation, the pod's network and the code's image volume each take a part, which the kubelet's own events can split.
- **A boosted pod is Burstable for life,** and a node that runs out of memory may kill it before the platform's own pods with a larger request. Function pods never use more than they requested, so the kubelet's eviction ranks them as today.
- **An account's starts at once are capped by its quota's `limits.cpu`,** which grows with the boost.
- **Once lowered, a pod runs at its size's speed.** The spike had read a pod lowered to 100m at a third of a Guaranteed pod's speed at the same limit, in fifths of a second, which hold two of the kernel's 100 ms quota periods. Over 2 s it doesn't hold: the boost's L3 case (`start-cpu.it.spec.ts`, in gVisor, 2026-12-24) read a loop at 9.1 rounds a millisecond in a 128 MB pod lowered to 100m, 10.1 in one made at 100m, and 204.5 at the boost's whole CPU; the resize applied a second after its write.
- **At a whole CPU a 128 MB handler does about twenty times what it does at 100m,** not ten. Why isn't measured.
- **Customers' Python packages grow** by their bytecode (boto3's from 16.9 to 18.3 MB); `--no-bytecode` leaves it out.

## Alternatives considered

- **A CPU limit above the request for good:** Lambda's CPU by size would be lost, and a call's duration, and its bill, would depend on its neighbours.
- **The boost's request raised with its limit,** which keeps the class: each start would ask the node, and the quota, for a free CPU.
- **Two CPUs at start:** TypeScript's code loaded 99 ms sooner, for twice the quota.
- **Time-stamped bytecode built from epoch-dated files:** it loads as fast at a CPU, but depends on how the code's image dates its files, and is slower at 100m.
- **The source map in a file of its own, or none:** the same start either way, and an error's trace without one names the `.js`.
- **gVisor's `exclusive`, an overlay in memory or none, KVM:** none moves a start by 100 ms at the boost's CPU (section 6).
- **Node.js's compile cache, built with the runtime's image:** 150 ms at 100m, nothing at the boost's CPU.
