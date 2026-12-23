# CPU resize spike

Whether a pod's CPU can be raised for its start and lowered again in place, under gVisor: the cold start plan's question for its CPU boost (a pod starts on a whole CPU, then is held to its size's own once its code has loaded). One script, on the dev cluster:

```bash
hack/spikes/cpu-resize/run.sh              # gVisor and no sandbox, about 4 minutes
hack/spikes/cpu-resize/run.sh gvisor       # one of them
```

It works in a namespace of its own (`ff-spike-cpu-resize`), with a ResourceQuota on requests and limits and a LimitRange as an account's namespace has them, deleted at the end. Its results go to `hack/.spikes/cpu-resize/results.md`, which git ignores.

- **The loop:** each pod runs a loop on the Node.js runtime's image that prints how much it did in each fifth of a second, so the CPU the sandbox gives it is read from inside. Its rate is the median of its fifths of a second.
- **Measured:** a Guaranteed pod at 100m and one at a CPU, whether the limit holds in the sandbox at all; a Burstable pod made at a CPU with its request at 99m, lowered to 100m through the pod's `resize` subresource, then raised again: its rate, how soon after the write each took, what the pod's status says; the quota's use while it is at a CPU; a resize that would make the pod Guaranteed; the container restarted in place after the limit was lowered.
- **The resize** is a strategic merge patch of the `resize` subresource, which merges containers by name: a JSON merge patch replaces the list whole, drops the container's requests and memory, and Kubernetes then refuses it because the pod's class would change.

## Findings, 2026-12-22

k3s v1.37.1, gVisor `20260928.0` (systrap), 8 CPUs (i5-1135G7). The loop's rate, in rounds of work per millisecond:

| | gVisor | No sandbox |
|---|---|---|
| A Guaranteed pod at 100m | 61,200 | 24,100 |
| ... at a CPU | 546,900 | 542,100 |
| A Burstable pod at a CPU, its request 99m | 565,300 | 519,500 |
| ... lowered to 100m in place | 20,700 | 50,100 |
| ... from the write's answer to the first slow fifth of a second | 686 ms | 434 ms |
| ... raised to a CPU again: to the first fast fifth of a second | 299 ms | 460 ms |
| The pod's status after each | 100m, then 1 | 100m, then 1 |
| The container restarted in place at 100m | 19,500, still at 100m | 49,700, still at 100m |

1. **gVisor holds a pod's CPU limit, and follows a resize in place**, down and up, within a second of the write's answer, the pod's status saying the new limit. The boost can be built on the `resize` subresource.
2. **A resize may not change a pod's class.** Kubernetes refuses one that would make a Burstable pod Guaranteed ("Pod QOS Class may not change as a result of resizing"). A boosted pod stays Burstable for its whole life, its CPU request a millicore under its size's limit, and is made Burstable from the start.
3. **The quota counts the boost.** While the pod is at a CPU, the namespace's quota counts its whole CPU against `limits.cpu` (1,025m with gVisor's pod overhead, against 124m of requests). An account's CPU limit then caps how many of its pods can start at once: the boost needs room for that in the plans' quotas, or a quota on requests only.
4. **A container restarted in place keeps the lowered limit:** no boost for a restart, only for a new pod.
5. **Once lowered, the loop ran slower than in a Guaranteed pod of the same limit** (20,700 against 61,200 in gVisor; without the sandbox the other way round, 50,100 against 24,100). Why is not known: at a tenth of a CPU a fifth of a second holds two of the kernel's 100 ms quota periods, so these rates are coarse. To measure again over longer windows before the plan says what a boosted pod gets once lowered.
