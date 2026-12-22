# gVisor start spike

Which of gVisor's settings shorten a function's start: the cold start plan's question about the sandbox's own boot, which the baseline put at about 1.4 s for the Node.js runtime and 2.4 s for Python's under gVisor, against well under a second without it. One script, on the dev cluster:

```bash
hack/spikes/gvisor-start/run.sh              # about 30 minutes at five calls a cell
hack/spikes/gvisor-start/run.sh --keep       # leaves the spike's handlers in the cluster
```

Each setting gets a runsc handler of its own beside FF's, through a containerd drop-in file, `20-gvisor-spike.toml`, each with its own runsc configuration file, and a RuntimeClass `gvisor-spike-<name>`. Both inline cases are then timed from zero under each, and under FF's own `gvisor`, by the cold start benchmark at 128 MB. Loading the handlers restarts the cluster's node, and taking them away restarts it again, about 30 s each, so the script refuses to start while another suite or benchmark has function pods in the cluster. Its tables go to `hack/.spikes/gvisor-start/`, which git ignores.

| Handler | The one setting changed | What it would change |
|---|---|---|
| `exclusive` | `file-access-mounts = "exclusive"` | The sandbox caches every mount's files as its own, and sees no change made from outside it |
| `overlay-memory` | `overlay2 = "root:memory"` | The root file system's upper layer in the sandbox's memory, not in a file |
| `overlay-none` | `overlay2 = "none"` | No overlay: the root file system through the gofer |
| `kvm` | `platform = "kvm"` | System calls through the processor's virtualisation, not systrap; `/dev/kvm` is in the dev cluster's node |

## A function pod's mounts, and who may change each

Whether a setting such as `exclusive` is safe depends on whether anything outside the sandbox changes a mount while the pod runs:

| Mount | What it is | Changed from outside while the pod runs? |
|---|---|---|
| `/` | The runtime's image, `readOnlyRootFilesystem` | No: read-only, so the overlay settings should matter little; the spike checks |
| `/var/task` | The code, an image volume, read-only | No: an image volume doesn't change once mounted |
| `/tmp` | An `emptyDir` on the node's disk, 512Mi at most | No: only the function writes to it |
| `/etc/ff/data-db` | The customers' database server's CA, a Secret, read-only, optional | **Yes:** the kubelet updates it when the Secret changes, as when the CA is renewed. Under `exclusive` the function would keep reading the old CA |
| `/etc/hosts`, `/etc/hostname`, `/etc/resolv.conf`, `/dev/termination-log` | The kubelet's own files | Not after the pod starts |

The function's service account token is not mounted (`automountServiceAccountToken: false`).

## Findings, 2026-12-22

Commit `edb04da`, k3s v1.37.1, gVisor `20260928.0`, 8 CPUs (i5-1135G7), bare metal, 128 MB. Medians in milliseconds. *To loaded* is each call's asked, placed, booted and loaded together: from the call's arrival to the code loaded, the part a setting can change. The totals add the readiness probe's wait, on a 2 s grid, which turns a small difference into a large one or none. Each difference to FF's own `gvisor` comes with a 90% interval, bootstrapped from the calls. An interval that holds zero means the difference isn't shown.

### At 128 MB's own CPU, 100m, 20 calls a setting

| Setting | TypeScript: to loaded | difference | its load | difference | Python: to loaded | difference | its load | difference |
|---|---|---|---|---|---|---|---|---|
| FF's `gvisor` | 6,555 | | 3,100 | | 5,178 | | 1,016 | |
| `exclusive` | 6,146 | −409 [−742, +72] | 2,800 | −300 [−506, +2] | 5,281 | +102 [−154, +302] | 1,062 | +46 [−94, +196] |
| `overlay-memory` | 6,454 | −100 [−400, +220] | 2,954 | −146 [−396, +196] | 5,328 | +149 [−154, +400] | 912 | −103 [−194, +100] |
| `overlay-none` | 6,180 | −376 [−650, −16] | 2,757 | −342 [−590, −48] | 5,154 | −24 [−360, +139] | 900 | −115 [−198, −8] |
| `kvm` | 6,731 | +176 [−180, +512] | 3,357 | +258 [+7, +594] | 4,816 | −363 [−724, −184] | 794 | −222 [−389, −116] |

1. **At a tenth of a CPU, no setting gains for both runtimes.**
   - `kvm` shortens Python's start by 363 ms and lengthens TypeScript's load by 258 ms.
   - `overlay-none` shortens TypeScript's by 376 ms and leaves Python's where it was.
   - For `exclusive` and `overlay-memory`, every interval holds zero.
2. **The noise at 100m is as large as the effects.**
   - The cells ran one after another, FF's own `gvisor` first. Its TypeScript cell's first ten calls had a median of 6,329 ms and its last ten 6,795 ms.
   - Five calls a setting, the first run (`hack/.spikes/gvisor-start/`, commit `edb04da` too), put `kvm`'s gain for Python at 1,042 ms, and 20 calls at 363 ms.
   - At this CPU the start is the CPU's, and a setting's effect on it is within what one run varies by.
3. **What happens before the code loads, the sandbox's own start among it, hardly moves.** Placed and booted together differ from FF's `gvisor` by 216 ms at most, for any setting.

### At a whole CPU, as the boost would start a pod, 10 calls a setting

`run.sh --cpu 1 --calls 10`, commit `2319fcb`.

| Setting | TypeScript: to loaded | difference | placed + booted | its load | Python: to loaded | difference | placed + booted | its load |
|---|---|---|---|---|---|---|---|---|
| FF's `gvisor` | 2,093 | | 1,909 | 165 | 2,172 | | 2,031 | 86 |
| `exclusive` | 2,222 | +129 [−8, +289] | 2,046 | 176 | 2,132 | −41 [−137, +150] | 2,047 | 86 |
| `overlay-memory` | 2,178 | +84 [−52, +193] | 1,993 | 174 | 2,086 | −86 [−133, +261] | 2,002 | 84 |
| `overlay-none` | 2,155 | +62 [−79, +285] | 1,972 | 190 | 2,104 | −68 [−149, +102] | 1,998 | 79 |
| `kvm` | 2,158 | +66 [−43, +158] | 1,962 | 204 | 2,150 | −22 [−95, +132] | 2,078 | 62 |

4. **At a whole CPU no setting shortens a start by 100 ms,** for either runtime, and every interval in the table holds zero. FF's own cells are steady: the medians of their first and last five calls are within 8 ms of each other.
5. **The two seconds before the code loads are not gVisor's settings' to change.** Placed and booted together stay at 1.9 to 2.1 s under every setting. An empty container takes as long from its write to its readiness at a CPU (`hack/spikes/start-by-cpu/`), so most of it is the platform's: scheduling, the sandbox and its network, the code's image volume, the kubelet's status.
6. **The loads hardly differ once they have a CPU:** TypeScript's 165 to 204 ms, Python's 62 to 86 ms. Under `kvm`, Python's load is 25 ms shorter and TypeScript's 38 ms longer, the same directions as at 100m, much smaller.

**None is kept.** The plan keeps a setting only for 100 ms or more at 128 MB in gVisor. With the boost, a 128 MB pod starts at a whole CPU, where none comes near. At 100m, the gains are one runtime's, and within what one run varies by. Three of them also come at a price:
- `exclusive`: the database CA's Secret would no longer follow its renewal (the mounts' table above).
- `kvm`: the gain needs bare metal. gVisor's own guide recommends `systrap` inside a virtual machine.
- `overlay-none`: it sends the root file system to the gofer without the overlay that isolates the host's files. FF's root is read-only, but nothing is gained to pay for that.

### Settings never to be taken

gVisor's documents name these as weakening the sandbox:
- `network = "host"`: the host's network stack in place of gVisor's own, which "decreases the isolation to the host";
- `nvproxy` and its driver flags, which pass a GPU driver's calls through to the host's kernel module.

`directfs`, on by default, is gVisor's "reasonable security"; turning it off is stricter and slower, not weaker.
