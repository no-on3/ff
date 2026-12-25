# ADR 0020: Snapshots: not taken, as a new pod's own start leaves a restore little to save

| | |
|---|---|
| **Status** | Accepted: no-go, decided on 2026-12-24 from the figures already measured, without the live spike the cold start plan had planned (the decision log's 118) |
| **Date** | 2026-12-24 |
| **Implementation** | Nothing to build. Lambda's `SnapStart` stays refused as it is: `SnapStart.ApplyOn` other than `None` answers `InvalidParameterValueException` (`BE/src/lambda/lambda-function-requests.ts`), a function's configuration shows it off, as `ff local`'s does, and `ff`'s SAM templates leave it out, saying FF starts a function's instances without snapshots |
| **Related** | [ADR 0019](0019-cold-starts.md) (where a cold start's time goes, measured); the spike [`start-by-cpu`](../../hack/spikes/start-by-cpu/README.md) (an empty container's start, with gVisor and without) |

## Context

A snapshot would save a function whose code has loaded, its whole gVisor sandbox with its memory, and restore it into a new pod at its next cold start, in place of booting the runtime and loading the code again. Lambda does this for Java, Python and .NET on published versions, as `SnapStart`. gVisor saves and restores a sandbox (`runsc checkpoint`, `runsc restore`); nothing reaches it through Kubernetes or containerd's standard calls, so FF would run an agent of its own on every node to drive gVisor's shim, with a gVisor newer than FF's.

The cold start plan asked a spike to say go or no-go, after its first three phases, "when the figures say what is left to gain". Go needed all of five conditions, the first a cold start answered from a snapshot within 1.5 s at the 95th percentile, at 128 MB, in gVisor.

The first three phases are built, and measured on the development cluster and on the development server. Their figures already bound what a snapshot could gain.

## What a restore could replace

A cold start's five stages are ADR 0019's: *asked*, the backend's work before it asks for a pod; *placed*, to the container's start; *booted*, to the runtime listening; *loaded*, to the code loaded; *seen*, to the call given to the function.

A restore replaces *booted* and *loaded*, and gVisor's own part of *placed*: the sandbox, made from a saved one rather than started. It doesn't replace the rest of *placed*, which every new pod pays: the scheduler, the kubelet, containerd, the pod's network and its volumes. An empty container, which starts nothing, takes 1,981 ms from its write to ready with gVisor and 1,806 ms without, at a whole CPU on the development cluster (`start-by-cpu`): gVisor's own part is about 0.18 s.

So the most a restore could take off a cold start is the runtime's start, the code's load and those 0.18 s, counting the restore itself as free. Taken off the measured medians, 128 MB in gVisor, with the boost:

| The median, in ms | Cold start (`init_ms`) | The runtime's start and the code's load | Less these and 0.18 s |
|---|---|---|---|
| TypeScript, development cluster | 1,978 | 114 (39 and 75) | about 1,690 |
| Python, development cluster | 2,071 | 203 (130 and 73) | about 1,690 |
| TypeScript, development server | 3,164 | 249 (111 and 138) | about 2,740 |
| Python, development server | 2,998 | 392 (256 and 136) | about 2,430 |

The server's cold starts were measured while its disk was busy, its tasks waiting for it 39 to 40 % of the time; its *placed* averaged 4.97 s (TypeScript) and 4.12 s (Python). Its sandbox's part isn't measured apart: the cluster's 0.18 s is taken for it.

Measured again there on 2026-12-25, at night, the disk quieter (its tasks waiting for it 3 to 24 % of the time): TypeScript 1,932 ms less 268 (111 and 157) and 0.18 s, about 1,480; Python 1,810 less 384 (248 and 136) and 0.18 s, about 1,250. The medians would then be under 1.5 s on that server, but the condition is the 95th percentile's, and it was 7,334 and 2,770 ms without a restore, its tail in *placed* (3 of TypeScript's 20 over 4 s there), which a restore doesn't shorten. The gain is the same half second.

The restore itself takes time too. gVisor's own benchmark, in the commit that gave its sandbox's start and restore CPU limits of their own (`a49825f`), restored an empty sandbox in 201 ms and nginx in 254 ms under a whole CPU, 381 and 488 ms under a quarter of one; with those limits raised, a 256 MiB application was restored and ready in 83 to 108 ms at a CPU. gVisor's article of 2026-11-12 restores a 2 GiB sandbox in 71 ms with its saved image in the host's page cache and in 939 ms from a slow disk. On a k3s node, 224 ms at the median from claim to response, 140 ms in its best setting ([gVisor's issue 15803](https://github.com/gvisor/gvisor/issues/15803), preliminary). So a restore costs from about 0.07 s to 0.5 s, against the 0.3 to 0.6 s it would replace: the gain is half a second at the very best, and nothing at the worst.

## Decision

**No-go.** The five conditions, each:

1. **A cold start from a snapshot within 1.5 s at the 95th percentile:** not reachable. Even with a restore that took no time at all, the median would be about 1.69 s on the development cluster and 2.4 to 2.7 s on the server while its disk was busy, 1.25 to 1.48 s on a quiet night; the 95th percentile is longer still (2,422 and 2,225 ms on the cluster, 7,334 and 2,770 ms on the server that night, without a restore), and a restore doesn't shorten what makes it long.
2. **Kubernetes' own objects for everything but the restore, no privilege given to a function:** not tested, and not needed: condition 1 already fails.
3. **An agent on the node whose rights can be stated and bound:** not tested. It would be the first component of FF's running on every node with the right to drive gVisor's shim, for a gain of half a second at most.
4. **A snapshot kept as a secret is kept, and deleted with its version:** not tested. It would hold the function's memory, its variables and its key.
5. **An answer for what must differ after a restore** (randomness, open connections, the clock): not tested. gVisor resets connections and the clocks jump; Lambda's runtimes give hooks for it.

The live spike, about a week on a cluster of its own with a newer gVisor, would measure a gain that these figures already put at half a second or less, against a condition that the new pod's own start already fails.

## Consequences

- **`SnapStart` stays refused,** by name, as today.
- **The time left is the pod's,** not the runtime's: *placed*, 1,856 ms (TypeScript) and 1,852 ms (Python) at the median on the development cluster, and 4 to 5 s on average on the busy server. What would shorten it is a pod made before the call, not a restored one: an instance kept warm (`minInstances`, billed as AWS bills provisioned concurrency, there today), or a pool of empty pods each node keeps ready, a plan of its own. Splitting *placed* into its parts, from the kubelet's own events, comes first.
- **To ask again** if a pod's own start falls well under 1.5 s, or if a runtime's start grows again (a larger runtime, or one FF adds): a restore's gain is then larger, and these figures are measured again.
