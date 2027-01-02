# Kubernetes development guide

FF runs functions on Kubernetes ([ADR 0001](adr/0001-orchestrator-kubernetes.md)). This guide covers the local development cluster. New to the project? Start with [Getting started](getting-started.md), which takes you from a fresh clone to a working setup and shows the everyday commands.

## Requirements

| Resource | Needed | Why |
|---|---|---|
| Docker | 24+ | k3d runs the k3s node as a container |
| Node.js | 24.15 or newer | Backend (NestJS 12), Node.js runtime tests |
| Python | 3.11+ | Python runtime tests (`python -P`) |
| `curl`, `jq` | any | Smoke tests, e2e |
| `zstd`, `sha512sum` | any | Only for `hack/k8s/gvisor-up.sh` |
| Free memory | ≥ 3 GB to create the cluster or run L3, ≥ 3.5 GB for e2e | The node is capped at 2 GB (`FF_NODE_MEMORY`) and idles at about 370 MiB. Each function pod takes its memory setting (128 MB minimum). |
| Free disk (Docker filesystem) | ≥ 6 GB | The k3s image, the runtime images (198 MB Node.js, 123 MB Python) and their copies imported into the node, plus about 150 MB of gVisor in the node if installed |
| Free disk (repository) | about 1 GB | `node_modules`, `hack/bin` (tools; gVisor adds about 200 MB) |
| Ports | `127.0.0.1:6550` | Kubernetes API |

Every script runs `hack/check-resources.sh` first and stops if the machine is too low on disk, memory, or CPU headroom. Run it yourself before anything heavy. On GitHub's runners, each a machine of its own for one job, the workflow sets `MAX_LOAD_FACTOR=off`: the load is reported, not refused, since it is the job's own; the disk and the memory are checked there too.

```bash
hack/check-resources.sh            # thresholds: MIN_DOCKER_DISK_GB, MIN_REPO_DISK_GB, MIN_MEM_AVAILABLE_MB, MAX_LOAD_FACTOR
```

## Tools

```bash
hack/install-tools.sh              # kubectl v1.37.1 + k3d v5.9.0 into hack/bin/, SHA-256 verified, and the ff command's Rust
hack/install-tools.sh aws          # OpenTofu 1.13.1, Terraform 1.16.6, its AWS provider 6.69.1 and the SAM CLI 1.169.0 (cfn-lint
                                   # 1.53.3 inside it), for the tests of AWS's way in and out: about 330 MB, SHA-256 verified
```

Nothing is installed system-wide, and `~/.kube/config` is never touched. To use the tools and the cluster in your shell (bash or zsh):

```bash
source hack/k8s/env.sh             # PATH=hack/bin:…, KUBECONFIG=hack/.kube/ff-dev.kubeconfig
kubectl get pods -A
```

## Cluster lifecycle

```bash
hack/k8s/cluster-up.sh             # create (or start) the cluster, apply deploy/k8s/dev, install the log pipeline, mint credentials
hack/k8s/cluster-up.sh --monitoring    # the same, and the operator's monitoring (below)
hack/k8s/test-rbac.sh              # verify RBAC, the production manifests and the admission policy (49 checks)
hack/k8s/registry-up.sh            # the code registry, for a cluster made before it (cluster-up.sh runs it)
hack/k8s/cluster-down.sh           # delete the cluster, its registry's container, and the local credentials
```

`cluster-up.sh` creates k3s v1.37.1 with:
- one server node, no agents, and no load balancer container;
- the API on `127.0.0.1:6550`;
- a 2 GB node memory cap;
- Traefik and metrics-server disabled;
- the log pipeline (below), unless `--no-logging`;
- the operator's monitoring (below), with `--monitoring` only;
- the registry of functions' code images ([ADR 0003](adr/0003-code-delivery.md)), `ff-dev-registry` (`registry:3.1.2`), on the cluster's Docker network: the backend pushes to `127.0.0.1:5056`, and the node pulls from `ff-dev-registry:5000` over HTTP. `registry-up.sh` tells the node's containerd so in a `hosts.toml`, which containerd reads at each pull, and in `/etc/rancher/k3s/registries.yaml`, which has k3s write it again when it starts: a cluster made before the registry gets it without a restart. Its images are in the volume `ff-dev-registry`, which `cluster-down.sh` keeps; the backend makes an image again when the registry has lost it, at a deploy, and for every function's every hour and at its start. It takes deletes (`REGISTRY_STORAGE_DELETE_ENABLED=true`), as production's registry does, so that the purge of unused packages deletes their images too: `registry-up.sh` makes a container from before without them again, its volume kept.
- outside it, when `hack/k8s/data-db-up.sh` runs, the server of customers' databases ([ADR 0008](adr/0008-customer-databases.md)): `docker-compose.yml`'s `data-db` at 10.199.0.10, on a Docker network of its own that the node joins with `--gw-priority -1`, so that its default route stays the cluster's network. Docker picks a container's default gateway by the networks' names at equal priority, and `ff_data` sorts before `k3d-ff-dev`: without it, the node's traffic would leave through the data network. The script checks the route after joining, and `down` takes the node off the network first.

It is safe to re-run.

## Runtime images and integration tests

Function pods use the FF runtime images `ff-runtime-nodejs:24-v4` and `ff-runtime-python:3.13-v4` (protocol and handler contracts in [`runtimes/nodejs`](../runtimes/nodejs/README.md) and [`runtimes/python`](../runtimes/python/README.md)). In development they are built locally and imported into the cluster, so no registry is needed:

```bash
runtimes/nodejs/test/container-smoke.sh    # builds ff-runtime-nodejs:24-v4 and checks it hardened
runtimes/python/tests/container-smoke.sh   # builds ff-runtime-python:3.13-v4 and checks it hardened
hack/k8s/load-images.sh                    # imports each local ff-runtime-* image ff-dev's node lacks, then checks it's there
hack/k8s/test-it.sh                        # L3: imports the images the node lacks, then runs BE `npm run test:it` (~6 min)
hack/k8s/test-it.sh functions.lifecycle    # only the suites whose path matches
```

`npm run test:it` deploys real functions with the `ff-controller` token into a throw-away `ff-t-*` namespace. It checks:
- deploy and invoke;
- a code rollout;
- scale to zero and cold start, the call sent to its pod as the pod starts: answered before the kubelet's probe says the pod is ready (its first check put a minute off); three calls at once, all answered from the one pod they start, each held for its load; and code that fails to load, its error answered by the runtime at once, not read from the log store;
- a pod on the last release's Node.js runtime, of the protocol before this one's, beside one on this checkout's, as during an upgrade: each labelled with its protocol, each served from zero, and only the newer one telling its start (only where the cluster's node can pull the release's image, `ghcr.io/no-on3/ff-runtime-nodejs:24-v3-ff-0.1.0`, which it does with no credentials);
- the tenant network policy (DNS allowed, the API server blocked);
- internet egress per account: a function can't reach the internet until its account's egress is on, can then, and can't again once it is off, the API server blocked throughout (only where this machine reaches the internet: `test-it.sh` checks first);
- init-failure diagnostics, and a missing RuntimeClass explained;
- a Python function (deploy, invoke, and Lambda error names);
- a Node.js function in `/var/task` that reads a file next to its code through a relative path;
- a Python and a Node.js memory hog: each gets `Runtime.OutOfMemory`, the next invocation works, and the container is never restarted;
- functions of both runtimes inside gVisor, with the network policy still enforced (only where the `gvisor` RuntimeClass exists; see [Sandboxing with gVisor](#sandboxing-with-gvisor));
- customers' database server (only where `hack/k8s/data-db-up.sh` runs it): a function reaches it on its port with its account's internet access off, and trusts its certificate through `NODE_EXTRA_CA_CERTS` and the CA FF mounts; once the platform's rule leaves the account's policy, it reaches it no more;
- scaling on concurrency (`functions.scaling.it.spec.ts`): a burst of slow calls takes a function to two instances without a failed call, later calls are spread over both, and a quiet minute steps it back to one;
- the function lifecycle, through `FunctionsService` (`functions.lifecycle.it.spec.ts`): a broken create is released and then repaired by an update; a broken update of a working function is rolled back, so the next cold start runs the old code; an update of a function scaled to zero is checked on a real pod; a call that a hung runtime never answers is recorded as `TIMEOUT` through the API server proxy, as in direct mode;
- clean-up.

It deletes everything it creates. The default `npm test` skips these suites.

## Running the backend against the cluster

```bash
docker compose up -d --wait               # PostgreSQL (127.0.0.1:5432) + SeaweedFS S3 (127.0.0.1:9003)
hack/k8s/cluster-up.sh                    # prints the K8S_* settings
hack/k8s/load-images.sh
cp BE/.env.example BE/.env                # first time only; the defaults match the steps above
cd BE && npm run migration:run && npm run start:dev
```

- **The database schema comes from migrations.** `npm run migration:run` applies the pending ones, and the backend refuses to start while any is pending. A database created before 2026-10-17 must be reset once; see [Getting started](getting-started.md), step 7.

- **Every variable is checked at boot.** A missing or bad value stops the backend with a message that names the variable (`BE/src/config/configuration.ts`).
- **Nothing runs without an account.** With Keycloak (`FF_AUTH_MODE=oidc`, client-readiness plan P-11 to P-14), each request acts for the logged-in user's account. Without a login, development uses `FF_AUTH_MODE=dev`, which acts as the account `FF_DEV_ACCOUNT_ID`, as `.env.example` does, or as the one an `X-FF-Dev-Account` header names. Every query is scoped to that account: another account's function answers 404. Those development accounts are real rows, created active the first time they are used (P-12). Production refuses this mode. `FF_DEV_USER_ID`, used before 2026-10-17, is no longer read, and the backend says so.
- **Platform failures stay generic.** An answer only shows the function's own errors and the caller's mistakes. Anything else is 500 with `… failed because of an internal error (request <id>)`; the backend's log has the details under that request ID, which every answer carries in `x-ff-request-id`.
- **What `docker compose up` starts.** Only PostgreSQL and S3. The backend and the console run on the host (`npm run start:dev`, `npm run dev`; the console on port 5199). `--profile auth` adds Keycloak (http://localhost:8180, about 600 MB, the development realm `ff`) and Mailpit (http://localhost:58025, SMTP on 51025, not FF's other project's 1025/8025).
- **S3 storage.** SeaweedFS replaces the MinIO community image, which is no longer published. Its dev credentials are in `infrastructure/seaweedfs/s3.json` (local use only).

## End-to-end test

```bash
hack/e2e.sh                # L4: the whole stack through the REST API (about 20 min; 25 with Docker's data on a spinning disk)
hack/e2e.sh --teardown     # … and delete the cluster afterwards
hack/e2e.sh --list         # its sections: each one's id, its seconds on the last run, its title, what it needs
hack/e2e.sh --only queues  # one section, after what it needs: the stack, the backend, buckets (about 6 min)
hack/e2e.sh --from usage   # a section and every one after it, each after what it needs
hack/e2e.sh --only queues --keep           # … and the stack left up after it, the run's backend and namespaces with it
hack/e2e.sh --only queues --reuse --keep   # again, against the stack kept, and kept again
hack/e2e-tenancy.sh        # L5: every route as another account and anonymously, a function's logs, then the operator's routes, bank transfers, invoices and credit grants, and last, closing an account and deleting its data (about 7 min)
```

The script starts its own compose project (`ff-e2e`, ports 25432 and 29003, which `FF_E2E_PG_PORT` and `FF_E2E_S3_PORT` move when another program holds one: the suite names it before compose starts; L5 has 25433, 29004, 28180, 21026 and 28026, the `ff` suite 25436 and 29007, each under Linux's range for outgoing connections, 32768 to 60999, where a connection of the machine's can hold a port for a moment and Docker then refuses to publish it, as it once refused L5's Mailpit; a start that fails says compose's own words; its PostgreSQL, thrown away after the run, commits without waiting for the disk: `hack/lib/e2e-compose.yml`, on top of `docker-compose.yml`, whose database for development keeps every commit), ensures the cluster and runtime images are ready, builds the backend, and starts it on a free port. It then runs:
1. create (waits for ACTIVE);
2. invoke;
3. history (with duration);
4. update (new code live);
5. delete (Deployment gone, record gone);
6. the same create, invoke, and delete for a Python function;
7. customers' buckets (ADR 0009): made through the API, a name once across FF, the plan's five, access keys two at most; then AWS's SDK for JavaScript v3, boto3 and the AWS CLI through the S3 front door, only their endpoint changed (uploads, downloads, ranges, listings, 100 MB in parts, presigned URLs, a wrong signature, an expired URL, another account's bucket); a read-only key, a revoked one, a suspended account and one whose storage is off refused; two functions, the SDK in a Node.js one and boto3 in a Python one, with no setting at all, writing to the account's bucket with keys of their own, through this machine at the gateway of the cluster's Docker network, and refused another's, a function's key revoked with it; the bucket measured within a minute; another account on a plan of 1 MB, its buckets past it together, its uploads refused with `AccountProblem` while it reads and deletes, then let in again within a minute of a delete; the requests counted by the minute; the bucket's metrics against its counts and its hour's measure, and an alarm on its 4xx errors firing, then going with the bucket. The first run fetches the SDK (3.1156.0, with its presigner and `lib-storage`) and boto3 (1.43.118, for this machine and for the Python function's package) into `hack/.cache/s3-clients`, with npm and pip; it takes the AWS CLI from this machine, or its image `amazon/aws-cli:2.34.32`;
8. plans and rate limits (P-15): an account on a small plan, its limits, its namespace's quota, and its rates;
9. usage records (P-20): one per invocation, with the invocation's ID as the runtime's request ID, for a success, an error, a timeout and a cold start; then the backend is killed during a call, restarted, and marks the call `LOST`, unbilled, within about a minute;
10. capacity samples (P-21): the warm function sampled each minute, and `npm run capacity:report` showing the account's day;
11. the usage API (P-22): `GET /usage` against the raw records, the deleted function's usage, the deleted database's month from its hourly sample and the deleted bucket's from its samples and its request counts, CSV with them all, an empty month, a malformed one;
12. usage priced (P-30): the month in TND with the first price book, a function's cost from the book's prices in SQL, the free tier covering the month, the CSV's costs, and no estimate before the first book;
13. the hourly rating (P-32): every hour from the first book rated as the backend started, once and in order, in shadow mode; the balance and the transactions, nothing debited; `npm run billing:reconcile` against the stack's database;
14. the balance check (P-33): shadow mode off, no buffer and no grace period; a wallet run below zero, an invoke refused with 402 and nothing recorded; a top-up, and invokes accepted again at once.

It checks the Kubernetes side at each step. On exit it removes its compose project, including its volumes, and its tenant namespace, and stops the backend. Other projects' containers and volumes are never touched.

### A section alone

The sections of L4, L5 (`hack/e2e-tenancy.sh`), the `ff` suite (`hack/cli-e2e.sh`), AWS's tools' (`hack/e2e-aws-tools.sh`) and the order test's (`hack/e2e-order.sh`) are functions that `hack/lib/sections.sh` runs in order, the same options in each, each in a subshell of its own, so that one that stops stops alone. What a section leaves, its variables and the functions it defines, reaches the sections after it as if they had run in one shell, and each names the sections it needs after its function (`section_def mappings section_mappings queues`): `--only` and `--from` run those first, so that a section run alone counts the checks it counts in the whole run. A section that needs one that stopped is listed as not run, and the others run; with `FF_FAIL_FAST=1`, the run ends at the first that stops. `--list` reads each section's seconds from the suite's work directory (`hack/.e2e/section-times` for L4), which every run updates. A helper more than one section calls is defined before the first, so that a failure in it is reported at its line in the suite. Each section names its budget last, the seconds a whole run should take in it (`section_def mappings section_mappings queues budget=45`): a whole run that takes longer in one says so after its last section, "sections over their budget, a flag", and in `hack/ci.sh`'s report, GitHub's summary; it fails nothing, and a section run alone, which waits its minutes out, is never flagged. The budgets were set on 2026-10-31 at half as much again as the longer of a whole run here and on GitHub's public runners, at least 5 s; a new section names one, as `--list` shows them, so that the suites stay the size they are as sections come. `hack/test-sections.sh` tests the runner on suites of its own, in `hack/ci.sh static`, and that every section of the four suites names a budget.

### A wait on the clock

What the product does on its own clock is started in its section and read a few sections on, in a section of its own that needs it: a schedule's runs, a sample taken each minute, counts written a minute at a time, the reaper's minute. In L4 those are `schedules` and `schedules_ran`, `async` and `async_metrics`, `databases` and `databases_sampled`, `caches` and `caches_sampled`, `sites` and `sites_counted`, `versions` and `versions_idle` (a version's objects removed by the idle sweep of the minute), and `usage_records` and `usage_lost`, the alarms' section between those last two; in the `ff` suite, `schedules_ran`, `databases_used`, `buckets_used`, `sites_counted` and `queues_counted`. The minute passes while the sections between run, so the waits overlap instead of adding up. The product's intervals stay as they are, and a late section run alone waits as long as its section did. A late section reads what the minute did, not the clock: the schedules' runs of their first minute, by their start (`createdAt`), since they run every minute after; and where a check says "within a minute", a sample's time from the backend's log, which in development has each query with its time (`written_within`). L4's late sections come before `usage_records`, which kills the backend, since its counts of the minute are in its memory until written. A new section that waits on the clock does the same.

### A stack kept up

`--keep` removes nothing at the end: the compose project, the run's backends, its namespaces and the containers it started stay up, for a look at what a failed check saw (the backend's log, the pods) and for the next run, which `--reuse` runs against. A reused stack keeps what takes long to make and holds nothing a check reads: FF's PostgreSQL and S3 servers, its database made new, Keycloak (L5), whose users each run makes its own, and the cluster. What the kept run made beside them goes first, its backends, namespaces and containers, and the services that hold what a run left are made anew, their volumes with them: the customers' database server, the cache, the mail server and its stand-in receiver, and Mailpit (L5). A run without `--reuse` removes a kept stack whole before it starts, and `--keep` is refused on GitHub, whose runner goes, its stack with it (`hack/lib/e2e-stack.sh`). Any run, kept or not, imports the runtime images into the cluster only when its node lacks these very ones, by their IDs, and builds the backend only when what it is built from changed since its last build, the `static` stage's among them, which records what it built from too (`hack/lib/backend-build.sh`): 16 s and 12 s off each run on this machine, and the 44 s of a build off the first suite after `static`. The `ff` suite builds `ff` with `cli/Cargo.toml`'s `e2e` profile, release's optimizations without its link-time ones, which take most of a build after a commit, the commit being built in: 40 s after one here against 126, the binary in `cli/target/e2e/`; a release (`hack/build-cli.sh`) keeps them.

### When a run fails

Every suite goes on after a failed check and lists each one at its end, with its section and the time it failed (UTC): one run reports all its failures, not the first. A failure later in the same section is marked as after the one above, since it often follows from it. A failure that leaves nothing after it able to pass, such as the backend not starting, stops its section in L4, L5 and the `ff` suite (see [A section alone](#a-section-alone)), and the run in a suite without sections; so does a command that fails under `set -e`, with its line. The list says where, and names each section not run for it. `FF_FAIL_FAST=1 hack/e2e.sh` stops at the first failed check instead. A check never pipes into `grep -q`: the suites run under `pipefail`, and `grep -q`'s exit at its first match fails a writer still writing, so a match reads as none on some runs only (the images' test failed 2 nights of 4 that way); `… | grep pattern >/dev/null` reads everything, and `hack/ci.sh static` refuses the pipe. A suite waits for a fresh PostgreSQL over TCP (`pg_isready -h 127.0.0.1`): its image's first start runs a server on the socket alone, then restarts it, and a check on the socket can pass in between; `static` refuses that too. Every suite shares this, through `hack/lib/checks.sh`, which `hack/test-checks.sh` tests. `hack/ci.sh` does the same with its steps: a failed one is named and the next one runs, but for a step the ones after it need, such as the dev cluster's start (`hack/lib/ci-steps.sh`).

A failed suite leaves behind, in `hack/.ci/failure/<suite>/` (`hack/lib/evidence.sh`):

- `pods.txt` and `events.txt`: every pod of the cluster at the moment of the failure, and its recent events: probes failing, containers restarted, killed or out of memory;
- `namespaces/<namespace>/`: the run's namespaces' pods described, and each one's log, with the log before a restart;
- `containers/`: the k3d node's own log since the run started (the kubelet's and k3s's lines), and the run's other containers';
- `compose.log` and `logs/`: the compose services', and the suite's own logs, the backend's whole.

Read the backend's log at the failed check's time. `hack/.ci/report.md` lists the pipeline's steps with their seconds, then the failed checks. On GitHub the report is the job's summary, and both are the job's artifact `failure-<job>`, each of the cluster's stages by its own name and the images' test in `failure-security`, after the scans, kept 7 days: `gh run download <run id> -n failure-l4`.

To run what a GitHub runner runs, nothing of this machine's own left over (`hack/bin`, `hack/.kube`, a cluster made before), check out the commit beside this one and run the job's stages there: `git worktree add /tmp/ff-fresh HEAD && cd /tmp/ff-fresh && hack/ci.sh deps platform`. Remove it after with `git worktree remove --force /tmp/ff-fresh`.

## Sandboxing with gVisor

Optional in development, required in production. With `K8S_RUNTIME_CLASS=gvisor`, every function pod runs in [gVisor](https://gvisor.dev), a user-space kernel that answers the pod's system calls. Tenant code then never talks to the node's kernel directly. This adds a layer on top of the default isolation (non-root, read-only root filesystem, no capabilities, seccomp `RuntimeDefault`, a NetworkPolicy and quota per tenant), for untrusted code. To switch it off in development, unset the variable. Functions pick up the change at their next deploy or update.

With `NODE_ENV=production` the backend refuses to start without `K8S_RUNTIME_CLASS`. Only a cluster that tries the platform's manifests, never with customers' code, may set `K8S_ALLOW_UNSANDBOXED=true` instead. `deploy/k8s/platform/deploy.sh` refuses to deploy when the cluster lacks the RuntimeClass, or a node with the label it schedules on. `hack/e2e-platform.sh` installs gVisor in its own cluster, and checks that the customer's function answers from gVisor's kernel.

### In the dev cluster

```bash
hack/k8s/gvisor-up.sh                      # first run about 80 s: downloads 130 MB, restarts the cluster once
hack/k8s/test-it.sh                        # now also runs the sandboxed case
K8S_RUNTIME_CLASS=gvisor hack/e2e.sh       # the whole stack, every function in gVisor
```

The script:
- installs the pinned release (20260928.0, SHA-512 checked) into the k3d node;
- registers `runsc` with containerd;
- applies `deploy/k8s/optional/runtimeclass-gvisor.yaml` and labels the node `ff.dev/gvisor=true`;
- checks the result with a pod that must report gVisor's kernel (`4.19.0-gvisor`).

It works nested because k3d nodes are privileged containers, and gVisor's default `systrap` platform needs no KVM. A recreated cluster needs the script again.

### On real nodes (k3s, RKE2, containerd)

On every node that should run sandboxed functions:
1. **Install the binaries.** Download `https://storage.googleapis.com/gvisor/releases/release/<release>/<arch>/gvisor.tar.zstd` and its `.sha512`, then check it with `sha512sum -c`. Extract `runsc`, `containerd-shim-runsc-v1`, and the `gvisor-bin/` directory into `/usr/local/bin`. `runsc` looks for the `gvisor-bin/` helpers next to itself and refuses to start a sandbox without them.
2. **Register the runtime** with containerd (containerd 2, configuration version 3): `[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runsc]` with `runtime_type = "io.containerd.runsc.v1"`.
   - k3s: put it, with `version = 3` on top, in `/var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.d/10-gvisor.toml`. k3s imports that directory. Then restart k3s.
   - RKE2 generates its containerd configuration the same way, under `/var/lib/rancher/rke2/agent/etc/containerd/`. Check that the generated `config.toml` has an `imports` line for `config-v3.toml.d`. If it does not, use `config-v3.toml.tmpl`.
   - Plain containerd: add the section to `/etc/containerd/config.toml` and restart containerd.
3. **Label the node:** `kubectl label node <node> ff.dev/gvisor=true`.

Then, once for the cluster, run `kubectl apply -f deploy/k8s/optional/runtimeclass-gvisor.yaml` and set `K8S_RUNTIME_CLASS=gvisor` for the backend.

**Verification checklist:**
- A test pod with `runtimeClassName: gvisor` reports a `-gvisor` kernel (`uname -r`, or `os.release()` in Node.js).
- `hack/k8s/test-it.sh`, pointed at the cluster, passes the sandboxed case. That case also checks that the tenant NetworkPolicy still applies inside gVisor.
- After the switch, the Deployments of new and updated functions show `runtimeClassName: gvisor`. `hack/e2e.sh` checks this when `K8S_RUNTIME_CLASS` is set.
- If the RuntimeClass is missing, no pod can be created, and the backend reports the reason: `no pods were created: … RuntimeClass "gvisor" not found`.

### Costs and differences (measured on k3d)

| | runc | gVisor |
|---|---|---|
| Memory of an idle pod | 48 MiB (Node.js), 21 MiB (Python) | +29 MiB, +36 MiB. The RuntimeClass declares 40 Mi of overhead, so this is not taken from the function's memory. |
| Idle CPU | 0 | about 2m |
| A call from zero at 128 MB, inline TypeScript, the caller's wait at the median (2026-12-25) | 2,121 ms (5 calls) | 1,994 ms (20 calls; see "Cold starts" below) |

- gVisor reports its own kernel version (4.19.0-gvisor) and implements most, but not all, Linux system calls. Code that inspects kernel features can behave differently.
- The Python runtime's memory budget relies on `RLIMIT_DATA`, which gVisor does not enforce (verified). Under gVisor, a function that outgrows its memory meets the sandbox's limit instead.
- A pod starts at a whole CPU and is lowered in place to its size's once its code has loaded, or 10 s after its container started ([ADR 0019](adr/0019-cold-starts.md), section 3; `K8S_START_CPU_MILLICORES`, `K8S_START_CPU_SECONDS`): at the smallest size's 100m, every step of a start took about ten times as long. `K8S_START_CPU_MILLICORES=0` makes the pods at their size's CPU throughout, as before.

### Cold starts

`hack/k8s/cold-start-benchmark.sh` times what a caller waits for a function at zero, through the backend's own Kubernetes driver: each function is deployed, then for each call scaled to zero (a version's objects removed, for a version's first call) and called. Each call's wait is split into five stages, in milliseconds: *asked*, from the call's arrival to the driver's write that asks for a pod; *placed*, to the container's start; *booted*, to the runtime listening; *loaded*, to the function's code loaded; *seen*, to the call given to the function. As the backend's does, the driver sends the call to its pod as soon as a view of the pods shows the pod's address, its runtime holding it while the code loads (protocol 4), so that *seen* is zero when the call came before the load's end; with `--early-call off` it waits for a ready pod, which the readiness probe holds up, and *seen* counts that wait. The wait follows the view, and ends as the view sees a pod ready; with `--view off`, which also turns the early call off, it reads the Deployment each second, as it did before the view, and each wait is rounded up to the next read. Then a warm call, for the floor. The container's start, the runtime's listening and its code loaded come from the runtime's `function initialized` line, which says them to the millisecond since protocol 4; with an image before it, the container's start comes from Kubernetes in whole seconds, so *placed* and *booted* share up to a second between them, and the runtime's lines are as the node stamped them. The other moments are this machine's clock. Each table gives each stage's median and slowest, and its 95th percentile from twenty calls on, and goes with the machine, the commit and the images into `hack/.cold-start/`, as JSON and Markdown. The functions go in a namespace of their own, deleted at the end. Loading the code must fit in the runtime's start-up limit, 10 s at the smallest sizes; a call that fails is timed as it fails.

Each pod starts at a whole CPU and is lowered to its size's once its code has loaded, as the backend's do: the benchmark runs the backend's `StartCpu` on its view of the pods. `--start-cpu` takes the CPUs a pod starts with, in millicores, each a cell of its own; 0 makes them at their size's CPU throughout, as every run before 2026-12-24 measured. `--cpu`'s cells start at their CPU, and `--view off` boosts none.

Its cases are the functions as the console makes one, `inline-ts` and `inline-python` (the default), and as `ff package` makes a zip, from `hack/k8s/cold-start/`: `zip-js`, `zip-js-s3` with the AWS SDK's S3 client, and `zip-python-boto3`, built with `--container`, so that its bytecode is the runtime's Python's whatever this machine's is. The packaged cases need `ff` (`cli/target/release/ff`, or `FF_BIN`), and the Python one Docker. The dev node's memory (`FF_NODE_MEMORY`) may not hold the larger sizes several at once.

```bash
hack/k8s/cold-start-benchmark.sh                                             # both inline cases, 128 MB, gVisor, 5 calls
hack/k8s/cold-start-benchmark.sh --case all --memory 128,512,1024 --sandbox gvisor,none --calls 5
hack/k8s/cold-start-benchmark.sh --case inline-ts --target latest,version --calls 20 --at-once 3
K8S_RUNTIME_IMAGE_NODEJS=ff-runtime-nodejs:other hack/k8s/cold-start-benchmark.sh --case inline-ts   # another image
hack/k8s/cold-start-benchmark.sh --case inline-ts --cpu 100m,500m,1           # the pods at these CPUs, not their size's share
hack/k8s/cold-start-benchmark.sh --start-cpu 0,1000                          # at their size's CPU throughout, then starting at a whole CPU
hack/k8s/cold-start-benchmark.sh --package ./my.zip:nodejs:index.handler      # a zip of your own, alone unless --case is given
hack/k8s/cold-start-benchmark.sh --early-call off                             # each call sent once a pod is ready
hack/k8s/cold-start-benchmark.sh --view off                                   # the driver's waits as before the view
```

With `--api`, it measures an FF it doesn't run beside, such as the development server, through its API as a customer calls a function: one inline case, in an account of its own whose plan's idle window is a few seconds, its API key read from `--key-file` and never printed. Each size of `--memory` and each target of `--target` is a cell of its own, in turn. It makes `--calls` copies of the function, for `version` each published as its version 1, leaves them to go idle together (`--idle-wait`, then until the function's metrics show no instance for two minutes), calls each once, `--at-once` of them together and the next ones after, then once more warm, and counts a call only if the function's metrics count its cold start, of what it ran. `latest` calls `$LATEST` from zero; `version` calls the version, whose pods its first call makes. Its code carries the run's moment in a comment, so that the FF makes its package and its image for the run, as for code new to it. The FF's own settings stay its own: `--cpu`, `--sandbox`, `--start-cpu`, `--view` and `--early-call` are refused. A warm call that fails is written in the table beside its cold call, which still counts, and the run goes on; it then exits with the failure named. The API gives no stages: each call's whole wait, from the request to its answer, beside the warm call's. The functions are deleted at the end. L4 runs it with one call for each target, side by side (`cold_start_api_read`); L3 runs the cluster's smallest case after a whole run.

```bash
hack/k8s/cold-start-benchmark.sh --api https://api.dev.ffunc.cloud --key-file ~/.config/ff-dev/cold-start.key --case inline-ts --calls 20
hack/k8s/cold-start-benchmark.sh --api https://api.dev.ffunc.cloud --key-file ~/.config/ff-dev/cold-start.key --case inline-ts \
  --memory 128,512,1024 --target latest,version --calls 10 --at-once 2
```

Measured on the dev cluster on 2026-12-21, before the cold start work, commit `049eca8` (8 × i5-1135G7, 15 GiB; k3s v1.37.1, gVisor `20260928.0`), each function's `$LATEST` called from zero, in milliseconds. At 128 MB in gVisor, 20 calls each, the stages' medians:

| | asked | placed | booted | loaded | seen | waited, median | 95th percentile | slowest |
|---|---|---|---|---|---|---|---|---|
| Inline TypeScript | 5 | 2,035 | 1,412 | 2,651 | 939 | 7,057 | 8,070 | 8,217 |
| Inline Python | 5 | 1,916 | 2,400 | 898 | 1,188 | 7,045 | 7,063 | 7,064 |

Elsewhere 5 calls a cell, the caller's wait, median (slowest):

| At 128 MB | gVisor | No sandbox |
|---|---|---|
| Inline TypeScript | 7,067 (10,071) | 8,064 (14,073) |
| A JavaScript zip | 5,039 (6,088) | 6,058 (6,065) |
| A JavaScript zip with the S3 client | 12,095 (12,176) | 8,072 (10,088) |
| Inline Python | 8,067 (9,074) | 6,052 (7,058) |
| A Python zip with boto3 | never starts: its load passes the 10 s start-up limit, and the caller has the error after about 18 s | the same |

| In gVisor | 128 MB (100m CPU) | 512 MB (289m) | 1024 MB (579m) |
|---|---|---|---|
| Inline TypeScript | 7,057 (8,217) | 5,059 (6,060) | 3,038 (4,052) |
| Inline Python | 7,045 (7,064) | 5,062 (6,058) | 3,037 (4,051) |

A version's first call, at 128 MB in gVisor: TypeScript 10,170 (12,180), Python 8,096 (9,122), its driver's work before the pod up to a second. Three functions at once: inline TypeScript 9,202 (11,218), each pod placed in 3.8 s rather than 2.0.

What they show: nearly every wait ends just past a whole second, because the backend reads the Deployment once a second, and *seen* also counts the readiness probe's 2 s period; *placed* is about 2 s at any size; at 128 MB the rest is mostly CPU, a tenth of one, which boto3's import doesn't get through in 10 s with or without the sandbox; gVisor's cost is in starting Python (about 1.5 s more to boot) and in opening many files (the S3 client's load, 5.5 s against 3.7). The Node.js image keeps a V8 code cache of the TypeScript compiler, written at its build after a transpile ([runtimes/nodejs](../runtimes/nodejs/README.md#start-up)): compiling the compiler took most of the start-up limit inside gVisor, and a `.ts` handler's load was then mostly the compiler's.

Measured again on 2026-12-25, after the cold start work (commit `fbe3645`: the waits on a view of the pods, the call sent to its pod as it starts, the pod started at a whole CPU, TypeScript's JavaScript and Python's bytecode made at deploy; [ADR 0019](adr/0019-cold-starts.md)), the same five runs on the same machine, images `24-v4` and `3.13-v4`. At 128 MB in gVisor, 20 calls each:

| | asked | placed | booted | loaded | seen | waited, median | 95th percentile | slowest |
|---|---|---|---|---|---|---|---|---|
| Inline TypeScript | 4 | 1,864 | 39 | 82 | 1 | 1,994 | 2,163 | 2,163 |
| Inline Python | 6 | 1,864 | 130 | 75 | 0 | 2,099 | 2,362 | 2,535 |

Elsewhere 5 calls a cell, the caller's wait, median (slowest), before → after:

| At 128 MB | gVisor | No sandbox |
|---|---|---|
| Inline TypeScript | 7,067 → 1,981 (2,098) | 8,064 → 2,121 (2,229) |
| A JavaScript zip | 5,039 → 2,053 (2,202) | 6,058 → 2,179 (2,750) |
| A JavaScript zip with the S3 client | 12,095 → 2,277 (2,428) | 8,072 → 2,049 (2,783) |
| Inline Python | 8,067 → 2,062 (2,178) | 6,052 → 1,945 (3,049) |
| A Python zip with boto3 | never started → 2,544 (2,626) | never started → 2,109 (2,199) |

| In gVisor, starting at a whole CPU | 128 MB | 512 MB | 1024 MB |
|---|---|---|---|
| Inline TypeScript | 1,994 (2,163) | 2,008 (2,577) | 1,935 (2,227) |
| Inline Python | 2,099 (2,535) | 2,069 (2,319) | 2,131 (2,263) |

A version's first call, at 128 MB in gVisor: TypeScript 2,120 (3,236), Python 2,071 (3,839), each function's first one about a second longer in this run, as the benchmark then moved `$LATEST` onto its label at the call, which a publish does beforehand on the platform and the benchmark now does too. Three functions at once: inline TypeScript 3,951 (4,226), *placed* 3.7 s, three pods placed together on the one node.

What they show: every cell of one call at a time is 1.9 to 2.5 s, from 3 to 18 s, whatever its size, as each pod starts at a whole CPU. What is left is *placed*, 1.8 to 2.0 s in every cell, Kubernetes and gVisor making the pod; the runtime starts in 30 to 135 ms and the code loads in 31 to 486 ms (the AWS SDKs the slowest). *seen* is a few milliseconds, the call reaching the starting pod as its code loads. The sandbox's cost at a cold start is within what five calls vary by, but for boto3, about 0.4 s. *seen* is unknown on calls where the other stages add up to a fraction of a millisecond more than the whole wait, the runtime's clock and the driver's rounding apart.

Measured on the development server on 2026-12-22, through its API with `--api`, before any of the cold start work was installed there (commit `5d53f89`; a KVM virtual machine of 8 vCPUs and 22 GiB, shared with other projects; the same k3s and gVisor), in an account whose plan's idle window was 5 s. 20 calls a cell, at 128 MB in gVisor, from a machine across the internet; *init_ms* is the backend's own measure, from the usage records. The version's first call came from a short script on the same API, as `--api` calls `$LATEST` only.

| At 128 MB, 20 calls | waited, median | 95th percentile | slowest | *init_ms*, median | 95th percentile | the warm call after |
|---|---|---|---|---|---|---|
| Inline TypeScript | 9,356 | 19,523 | 27,427 | 8,891 | 15,107 | 579 |
| Inline Python | 9,341 | 13,623 | 23,607 | 8,056 | 13,093 | 444 |
| Inline TypeScript, a version's first call | 11,305 | 31,269 | 70,965 | 9,965 | 30,188 | 708 |

The warm call is the path there and back, about half a second, in every call. The `$LATEST` calls' *init_ms* again end just past a whole second, from the once-a-second read of the Deployment; their medians are 1 to 2 s above the dev cluster's waits, and the slow calls much slower, as the server's load varied from 1.4 to 18 on its 8 CPUs during the runs, with I/O wait up to 69%.

Measured again on 2026-12-25, at night, after the cold start work was installed there (commit `9a3fffd`), with the same account and `--api`, which now measures sizes, a version's first call and calls at once (`--memory`, `--target`, `--at-once`); the server's load around 3, its tasks waiting for the disk 3 to 40 % of the time:

| At 128 MB, 20 calls | waited, median, before → after | 95th percentile | *init_ms*, median | 95th percentile |
|---|---|---|---|---|
| Inline TypeScript | 9,356 → 2,373 | 19,523 → 7,530 | 8,891 → 1,932 | 15,107 → 7,334 |
| Inline Python | 9,341 → 2,162 | 13,623 → 2,982 | 8,056 → 1,810 | 13,093 → 2,770 |
| Inline TypeScript, a version's first call | 11,305 → 3,297 | 31,269 → 5,580 | 9,965 → 3,075 | 30,188 → 5,396 |
| Inline Python, a version's first call | 2,960 | 4,043 | 2,780 | 3,850 |

At 512 and 1024 MB, 10 calls each, *init_ms* at the median: TypeScript 1,647 and 1,824, Python 1,578 and 1,718. Three functions at once, TypeScript, 12 calls: 4,013. The warm call after is about 0.2 s, the path there and back.

Python meets the target there, under 2 s at the median and 3 s at the 95th percentile; TypeScript its median, its slow starts in *placed* while the disk was busy (3 of 20 over 4 s). A version's first call spent 1.74 s (TypeScript) and 0.97 s (Python) on average before its pod was asked, its record, its image's check in the registry and the driver's writes one after another; since done at once where nothing waits on another step, and measured again that evening: 1.25 and 0.74 s, a quarter less, the whole call's median 3,130 and 2,203 ms under a busier server (its load up to 11). Three things this measure met: ten functions of 1024 MB called one after another fill this plan's 8 GiB, as the idle sweep scales them down once a minute, and the eighth pod waited for room and for the ReplicaSet controller's back-off, 42 and 84 s, so that a cold start at its account's quota now makes room first or is refused at once ([ADR 0019](adr/0019-cold-starts.md), section 2), measured there on 2026-12-26 after its install: Python's last three answered in 7.9 to 12.1 s, and TypeScript's tenth was refused after 15.5 s, the pod stopped for it still counted by the quota when the wait ended; a warm call right after a cold start sometimes waited for the Service, which reaches a new pod a moment after it is ready (21 of 132 over 0.9 s there, 11 of 40 after a version's first call, none on the dev cluster), so that such a call now goes to the ready pod the backend's view of the pods shows ([ADR 0019](adr/0019-cold-starts.md), section 2), measured there on 2026-12-26 after its install: none of the 40 over 0.9 s at 128 MB, the median 188 and 200 ms, the slowest 768 and 402; and k3s stopped once, its store's fatal error, its first exit there since 2026-12-20, failing one run, run again.

Measured on the dev cluster on 2026-12-24 with the boost, commit `ee93fe7`, `--start-cpu 0,1000,0`: each case at its size's CPU, starting at a whole CPU, then at its size's again. At 128 MB in gVisor, 20 calls each, the stages' medians, in milliseconds:

| | asked | placed | booted | loaded | seen | total, median | 95th percentile | slowest |
|---|---|---|---|---|---|---|---|---|
| Inline TypeScript at 100m | 4 | 2,647 | 801 | 1,295 | 1 | 4,732 | 5,087 | 5,264 |
| ... starting at a whole CPU | 4 | 1,856 | 39 | 75 | 1 | 1,978 | 2,422 | 2,475 |
| ... at 100m again | 6 | 2,568 | 708 | 1,198 | 1 | 4,582 | 4,992 | 5,157 |
| Inline Python at 100m | 7 | 2,317 | 1,676 | 1,101 | 1 | 5,126 | 5,467 | 5,618 |
| ... starting at a whole CPU | 4 | 1,852 | 130 | 73 | 0 | 2,071 | 2,225 | 2,231 |

The runtime's start and the code's load take under 0.2 s together at a whole CPU, and *placed* is about 0.5 to 0.8 s shorter too, as gVisor's sandbox starts under the pod's CPU limit: what is left is Kubernetes and gVisor making the pod. Python's run at 100m again stopped after 6 calls (5.1 to 5.9 s), when one pod was still there 180 s after its scale to zero, cause unknown.

## The log pipeline

Fluent Bit reads every function container's log on the node, and VictoriaLogs keeps the lines for 31 days ([ADR 0005](adr/0005-log-pipeline.md), client-readiness plan P-42). `GET /functions/:id/logs` reads it, and so does the diagnosis of a deploy that fails, for the load error the runtime logged (P-43): the backend no longer reads pod logs. `cluster-up.sh` installs it, unless `--no-logging`; without it, the logs API answers 503 and a failed deploy doesn't name its load error.

```bash
hack/k8s/logging-up.sh                  # install it on a cluster made without it, about 30 s
hack/k8s/test-logging-filter.sh         # L1: the collector's configuration and Lua filter, in its image; Docker only
hack/k8s/test-it.sh log-pipeline        # L3: what functions print reaches the store, limited, and an account's lines deleted (about 2 min)
hack/k8s/log-store-key.sh               # copy the store's delete key to hack/.kube, for a development backend (logging-up.sh does)
hack/k8s/logging-down.sh                # remove it, with every stored line and the delete key
```

Closing an account deletes its log lines with the store's delete key (P-45). A development backend reads it from `hack/.kube/victoria-logs-delete-key` (`K8S_LOG_STORE_DELETE_KEY_FILE` in `BE/.env`); a cluster made before P-45 gets the file from `hack/k8s/log-store-key.sh`.

Running `logging-up.sh` again changes nothing. kubectl still reports the StatefulSet `configured`, because the API server fills in defaults in its volume template; VictoriaLogs isn't restarted.

What it installs is in [`deploy/k8s/README.md`](../deploy/k8s/README.md#logging): VictoriaLogs in `ff-system` with its volume, Fluent Bit in `ff-logging` on every node, and NetworkPolicies that let only Fluent Bit and the backend's pods reach the store.

**Each line** keeps its namespace (the account), its function ID, its pod, its stream (`stdout` or `stderr`), and the request ID of its call: the lines from its pod's `START` line to its `REPORT`. The runtimes write a call's output before its `END` (P-42 part 1), so every line the handler writes before it returns has its call. The namespace and the function ID are the stream fields, which every query names. They come from the pod's metadata, or, when the collector can't get it, from the log file's name and the pod's name (`fn-<function ID>-…`).

**The limit:** each account's namespace keeps 2,000 lines and 1 MiB a second, counted by the lines' own time, so a backlog read after a restart keeps each second's budget, and to the nanosecond: the collector gets each line's time as its seconds and nanoseconds apart (`time_as_table`), so it counts each line in the second the store files it in. Past it, lines are dropped. Once that second is two seconds past, the store gets one line per function, with `stream` `ff`, saying how many:

```
FF dropped 23412 of this function's log lines written at 2026-10-17 21:30:05 UTC: its account wrote more than 2000 lines, or 1048576 bytes, in that second.
```

2,000 lines let an account at the Starter plan's 100 calls a second write 17 lines of its own per call, besides `START`, `END` and `REPORT`; 1 MiB stops a loop of long lines that the line count alone would let through. `FF_LOG_LINES_PER_SECOND` and `FF_LOG_BYTES_PER_SECOND` in `deploy/k8s/logging/30-fluent-bit.yaml` change them.

**A long line** is cut at 16,384 bytes, at the start of a character, and ends with ` …[truncated]`.

**Querying it** with LogsQL, in development:

```bash
source hack/k8s/env.sh
kubectl -n ff-system port-forward svc/victoria-logs 9428:9428 &
curl -s http://127.0.0.1:9428/select/logsql/query --data-urlencode 'query={namespace="ff-t-…"} request_id:="<invocation id>"'
curl -s http://127.0.0.1:9428/select/logsql/query --data-urlencode 'query={namespace="ff-t-…", function_id="<function id>"} _time:15m'
```

The L3 suite (`log-pipeline.it.spec.ts`, run where the pipeline is installed) deploys functions in two throw-away accounts and checks:
- a Node.js call's lines (stdout and stderr) and a Python call's, with their namespace, function, pod, stream and request ID, all queryable within 15 s, the live tail's bound (under 5 s on a laptop; GitHub's shared runners took up to 9.5 s);
- pages read as the logs API reads them: a call's lines, a phrase, pages of 3 back with the cursor giving the same lines once each, and a phrase written as LogsQL finding nothing;
- the live tail, opened before two calls and narrowed to one: that call's five lines, in order, within 15 s;
- a call printing 30,000 lines: at most 2,000 of them stored per second, every other one counted in a notice, so that stored and counted add up to the call's 30,003 lines; and another account calling meanwhile keeps all its lines;
- a 120,000-byte line of euro signs, cut to 5,461 of them;
- the store refusing a function pod and an unlabelled pod in `ff-system`, and accepting one labelled as the backend;
- the collector's permissions: pods and namespaces read, nothing else.

## The operator's monitoring

VictoriaMetrics scrapes the backend's metrics and the platform's: kube-state-metrics, the kubelet, VictoriaLogs, Fluent Bit and itself. vmalert evaluates the alert rules, Alertmanager e-mails them (to a Mailpit in the cluster, in development), and Grafana shows two dashboards ([ADR 0006](adr/0006-operator-monitoring.md), client-readiness plan P-53). The backend doesn't need any of it, so it is not installed by default: its pods use about 200 MiB of the 2 GB node.

**Grafana runs on this machine** in development, not in the cluster: it needs about 250 MiB of its own, which the node doesn't have beside k3s, the log pipeline and the functions. Squeezed in, it made the node read its files from disk again and again (500 MB a second, the machine's load at 13 to 18) until it was stopped. `hack/k8s/grafana.sh` runs the cluster's Grafana otherwise: the same image, the settings read from its Deployment, the same data source and dashboards, on the cluster's store through a port-forward. Its Deployment stays in the overlay at no replica.

```bash
hack/k8s/monitoring-up.sh               # install it, its Secrets made for you; safe to re-run
hack/k8s/grafana.sh                     # Grafana on this machine, on the cluster's store: http://localhost:3001 until Ctrl-C
hack/k8s/test-monitoring-rules.sh       # the alert rules' unit tests and the dashboards' queries, in the VictoriaMetrics images; Docker only, seconds
hack/k8s/test-monitoring.sh             # L3: L4's run scraped, every panel with data, the rules loaded, an alert's e-mail (about 12 min)
hack/k8s/monitoring-down.sh             # remove it, with every stored series
```

**The backend on the host** is scraped at this machine's address on the k3d network, which `hack/k8s/host-address.sh` prints (172.18.0.1 here), port 9464. Start it listening there:

```bash
cd BE && FF_METRICS_HOST="$(../hack/k8s/host-address.sh)" npm run start:dev    # or set FF_METRICS_HOST in BE/.env
```

Without it, the backend's panels are empty and the alert "FFBackendDown" fires, which is true: the store can't reach a backend.

**Looking at it:**

```bash
source hack/k8s/env.sh
hack/k8s/grafana.sh &                                                  # http://localhost:3001, admin, the password in hack/.kube/grafana-admin-password
kubectl -n ff-monitoring port-forward svc/mailpit 8026:8025 &          # http://localhost:8026: the alerts' e-mails
kubectl -n ff-monitoring port-forward svc/vmalert 8880:8880 &          # http://localhost:8880: each rule, and what fires
kubectl -n ff-monitoring port-forward svc/victoria-metrics 8428:8428 & # http://localhost:8428/vmui: any query
```

**The dashboards and the rules are in git** (`deploy/k8s/monitoring/base/dashboards/`, `rules/`), read-only in Grafana: change the JSON or the YAML, run `hack/k8s/test-monitoring-rules.sh`, then `monitoring-up.sh` again. The ConfigMaps' names carry their content's hash, so Grafana or vmalert restarts with the change. A new rule needs its unit test in `rules/tests/`: series written as the store would have them, and the alert expected when it must fire and when it must not.

**The L3 test** checks the stack's permissions (`kubectl auth can-i` as its ServiceAccounts) and its NetworkPolicies (a pod in a throw-away namespace reaches the API server, and neither the store, Alertmanager nor Mailpit). It then runs L4 with its backend's metrics on the scraped address, so stop a development backend listening there first, and starts Grafana as `grafana.sh` does. After the run, it checks:
- the run's backend scraped, and every other target up;
- its values: the calls by outcome (the lost one included), the refusals, its alarm;
- every query of both dashboards answering with data through Grafana's API;
- both rule groups loaded and evaluated without error;
- "FFBackendDown" firing once the run's backend has stopped, and its e-mail in Mailpit, addressed to the operator.

## The platform on a cluster of its own

`hack/e2e-platform.sh` is L4 for `deploy/k8s` (client-readiness plan P-60): it deploys FF on a new k3d cluster, `ff-platform-e2e` (3 GB, ports 58443 and 58080 on this machine), from the manifests alone, and takes a customer's path through the edge. It doesn't touch the dev cluster, and removes everything it made on exit; it needs about 5 GB free, and 15 minutes.

1. It builds the four images (`ff-backend`, `ff-console`, `ff-admin`, `ff-edge`, tagged `e2e`) and imports them with the code registry's (Zot, as the platform pins it), and installs gVisor in the cluster with `hack/k8s/gvisor-up.sh`, as production requires it for functions. The cluster is made with its node told where code images are, as an operator tells each node (`registries.yaml`: `registry.ff.internal` at the registry's fixed address, as `ff-node`).
2. PostgreSQL, S3 and Mailpit run as containers on the cluster's Docker network, outside it, as in production. Their passwords are made for the run; the backend gets none of development's.
3. It applies `deploy/k8s/base` and `logging`. `deploy.sh` must first refuse a sandbox the cluster lacks, and one no node is labelled to run; then it runs `deploy/k8s/platform/deploy.sh hack/k8s/platform-e2e`. That overlay holds hostnames under `ff.test`, function URLs under `fn.ff.test` with their certificates on demand, TLS from Caddy's own authority, and the development realm for its test client.
4. It checks:
   - TLS and HSTS on the four hostnames, verified against the edge's root, and plain HTTP sent to HTTPS with a 308;
   - `/readyz`, and the login's public issuer;
   - the admin app and Keycloak's administration refused, then admitted once this machine's address is allowed;
   - a customer made, signed in, asking for an account; the operator told by e-mail through the cluster's SMTP, then approving;
   - the backend's token for the cluster's API, read in its pod, lasting an hour;
   - a function deployed and invoked in direct mode, its inline code an image from the platform's registry, answering from gVisor's kernel, and its logs;
   - a function made from a package, its code image pushed to the platform's registry and pulled by the node under the name it maps, answering from its package; a second from the same package, whose own code can't reach the registry;
   - a bucket made at the S3 endpoint behind the edge, and a function from a package with AWS's SDK for JavaScript v3 and no setting writing to it and reading it back with its own key, at the Service `ff-storage`'s fixed address, as production's functions do; a bucket nobody has, `NoSuchBucket`;
   - the audit log naming the caller's address, not the edge's;
   - a function URL over HTTPS through the edge, its certificate made on demand once the backend said yes, the function told the caller's address; no certificate for a host that is no URL;
   - an ordinary pod reaching the edge, and not the backend, its port for function URLs, Keycloak, the console, the code registry, buckets' address for functions or a function;
   - `deploy.sh` run again changing nothing.

```bash
hack/e2e-platform.sh
```

## Credentials

Everything lives in `hack/.kube/` (git-ignored, mode 0700, files 0600):

| File | Identity | Use |
|---|---|---|
| `ff-dev.kubeconfig` | cluster admin | Setup and debugging only |
| `ff-controller.token`, `ca.crt` | ServiceAccount `ff-system/ff-controller` | **What the backend uses** (`K8S_TOKEN_FILE`, `K8S_CA_FILE`) |
| `ff-controller.kubeconfig` | the same ServiceAccount | Run kubectl with exactly the backend's permissions: `kubectl --kubeconfig hack/.kube/ff-controller.kubeconfig …` |

The token is valid for 24 hours. Renew it with `hack/k8s/mint-token.sh`, which also prints the `K8S_*` settings for `BE/.env`.

## What the backend may do

See [`deploy/k8s/README.md`](../deploy/k8s/README.md). In short:
- RBAC grants only what function lifecycle needs: no secrets, no pod exec, no role management. Its reads reach across the cluster, so credentials live in Secrets only, and the backend's token in the platform lasts an hour.
- An admission policy confines every write to `ff-t-*` namespaces labelled `app.kubernetes.io/managed-by=ff-controller`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `resources: FAIL …` | Free memory or disk first. Don't override the thresholds to push through. |
| `port 6550 already in use` | Set `FF_API_PORT=6551` (also exported by `env.sh`), then re-run `cluster-up.sh` and `mint-token.sh`. |
| `kubectl: command not found` after `source` | Source from the repository root: `source hack/k8s/env.sh`. |
| `Unauthorized` from the backend after a day | The token expired: run `hack/k8s/mint-token.sh`. |
| System pods stuck in `ContainerCreating` | Images are still being pulled inside the node; `kubectl -n kube-system get events` shows progress. |
| `hack/e2e.sh`: `FAIL backend answers on …` with an empty backend log | The backend was still loading its modules. On a spinning disk with a cold page cache that alone took 23 s. The script waits up to 180 s; raise it with `FF_E2E_BACKEND_START_SECONDS`. |
| `GET /functions/:id/logs` answers 503, and the backend logs `The logs of function … could not be read` | The log store isn't running or reachable. `kubectl -n ff-system get pods -l app.kubernetes.io/name=victoria-logs`; on a cluster made with `--no-logging` or before P-43, run `hack/k8s/logging-up.sh`. A failed deploy then names its load error again too. |
| Fluent Bit logs `no upstream connections available to victoria-logs…` right after `logging-up.sh` | It started before VictoriaLogs was ready. It retries each chunk (10 times, for an hour or two in all), and the chunks wait on the node's disk: nothing is lost. |
| Grafana's backend panels are empty, and "FFBackendDown" fires | No backend listens where the store scrapes it: start the backend with `FF_METRICS_HOST="$(hack/k8s/host-address.sh)"`. On the cluster's side, `kubectl -n ff-monitoring get endpointslice ff-backend-dev` must hold that address; `monitoring-up.sh` writes it. |
| "FFNodeMemoryHigh" fires in development | It is true: the 2 GB node holds k3s, the log pipeline, the monitoring and the functions. Remove the monitoring when you don't need it (`monitoring-down.sh`), or make the cluster with more (`FF_NODE_MEMORY=3g`, before `cluster-up.sh` creates it). Don't scale Grafana up in it: run `hack/k8s/grafana.sh`. |
| The machine slows down, and `docker stats` shows the k3d node reading hundreds of MB a second | The node is at its memory cap and reads its programs' files from disk again and again. Find the largest pods (`hack/k8s/grafana.sh` runs Grafana outside it) and remove what you don't need: the monitoring, or old functions. |
| `hack/k8s/test-monitoring.sh`: `something already listens on …:9464` | A development backend listens where L3's run must: stop it, or give the test another port with `FF_DEV_METRICS_PORT` and `monitoring-up.sh` the same. |
| Function pods in `ImagePullBackOff` for `ff-runtime-*` | kubelet's image GC deleted the imported image; it has no registry to re-pull from. GC runs when the disk passes the high threshold, which this cluster raises from 85% to 95% (`FF_IMAGE_GC_HIGH_THRESHOLD`). Re-import with `hack/k8s/load-images.sh`; `hack/k8s/test-it.sh` does this automatically. |
