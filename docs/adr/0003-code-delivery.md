# ADR 0003: How a function's code reaches its pods

| | |
|---|---|
| **Status** | Accepted on 2026-10-21: proposed after the spike, and confirmed by you the same day, with the registry it adds to the platform (the CLI plan's question 2) |
| **Supersedes** | The code ConfigMap of the Kubernetes migration (K-03): for packages since the CLI plan's C-23, for inline code since its C-24 |
| **Implementation** | The CLI plan's C-21 to C-28, the step-1 plan's U-08: as built in development by C-23, in production's manifests by C-28, for inline code by C-24 (below), and lost images made again by C-29 |
| **Evidence** | The spike `hack/spikes/code-delivery/run.sh` (the CLI plan's C-20), measured on 2026-10-21 |
| **Related** | [ADR 0001](0001-orchestrator-kubernetes.md) (Kubernetes), [ADR 0002](0002-cli.md) (the CLI and Lambda's packaging rules), the parent plan's §6.1 (packaging; customers' own images later) |

## Context

A function is one file today, at most 900 KiB, kept in an immutable ConfigMap that its pods mount at `/var/task`. A real function needs libraries: a database driver, an SDK, numpy. Packaged as AWS Lambda packages them (a zip, the handler at its root, `node_modules/` or the Python packages beside it), that is often 10 to 100 MB, up to Lambda's 250 MB unzipped: far past a ConfigMap's 1 MiB.

What the answer must keep:
- **Pods start, and start again, at any time:** scaled from zero, moved, a node restarted. A pod made months after its version must find its code.
- **Tenant pods reach nothing private:** their namespace's default-deny policy blocks every private address, FF's object store among them (client-readiness plan, D5).
- **Production's pod settings:** uid 10001, a read-only root, no capability, and gVisor.
- **Native code must load:** numpy's `.so` files, a Node.js module's `.node`.
- **The backend's rights stay small:** it writes a tenant's Deployments, Services, ConfigMaps and Secrets, and nothing on the nodes.

The CLI plan named four ways (its D4):
- **A.** The runtime's image with the code as one more layer, one image per version, run by digest from a registry in the cluster.
- **B.** An init container that fetches the zip from the object store into an `emptyDir`.
- **C.** The code alone as an image, mounted at `/var/task` with Kubernetes' `image` volume. The plan expected such a volume to be mounted `noexec`, so that native code couldn't load.
- **D.** Several ConfigMaps.

## What the spike measured

On a k3d cluster of its own, k3s v1.37.1, with a registry of its own: a Python hello, a Python function using numpy 2.5.4 (manylinux_2_28 wheels: 20 MB compressed, 69 MB unpacked), a Node.js function using bcrypt 5.1.1, built on Alpine as the Node.js runtime is (672 KB, 4.3 MB). Each as A and as C, in pods with production's settings, under runc and under gVisor. Seconds from the pod's creation to its readiness, the probe asking every second; each first start after the node lost the function's image, its runtime's image kept:

| Way | runc: first | runc: then (5 runs) | gVisor: first | gVisor: then (5 runs) |
|---|---|---|---|---|
| The ConfigMap, today | | 2.0 2.3 2.0 1.0 1.0 | | 1.6 1.0 1.0 2.0 1.0 |
| A: the function's image | 1.8 | 1.0 1.7 1.0 1.0 1.7 | 1.8 | 1.0 1.0 1.0 1.0 1.0 |
| C: the code as an image volume | 1.9 | 2.0 2.0 2.0 2.0 2.0 | 1.8 | 1.0 1.0 1.0 1.0 1.9 |

| Native code, first start | A, runc | C, runc | A, gVisor | C, gVisor |
|---|---|---|---|---|
| numpy: `numpy.trace(a @ a)` answers 180.0 | 2.7 s | 3.0 s | 2.4 s | 3.0 s |
| bcrypt: a hash made and checked | 2.8 s | 3.9 s | 3.0 s | 2.0 s |

- **Every way starts within the probe's grain of today's,** once the node has the code; a new version's first start, which pulls only its code, adds about a second, or two for 20 MB of numpy. A node that has none of FF's images pulled a function's image, its runtime's 120-odd MB with it, in 4 to 6 s.
- **Native code loads** both ways, under both runtimes, with a read-only root, uid 10001 and no capability.
- **An image volume is mounted read-only, not `noexec`:** `overlay … ro,relatime` under runc, `9p ro,trans=fd` under gVisor. The plan's worry about C was unfounded on the Kubernetes FF runs: k3s v1.37.1 took the volume with no setting, its containerd mounting it.
- **A lost image comes back:** both images removed from the node (`crictl rmi`, as image garbage collection does), the pods made again pulled them and answered, in 2 to 2.3 s.
- **Calls under gVisor** go over the cluster's network, as the backend's do: a `kubectl port-forward` into a gVisor pod finds nothing listening, since the sandbox has a network stack of its own.

## Decision

**C: each version of a function's code is an image of its own, in a registry in the cluster, mounted read-only at `/var/task` on its runtime's image.**

- **The code image:** one layer, the package's files at its root, owned by root, read-only (executables keep their `x`), in a fixed order and time, so that the same package makes the same layer; a minimal configuration. The backend builds it from the validated zip (C-22) and pushes it (C-23); its digest is the version's.
- **The pod:** the runtime's image, as today, and an `image` volume by digest at `/var/task`, in place of the code ConfigMap. The kubelet pulls it over the node's network, so no tenant policy opens.
- **The registry:** Zot in production (one binary, garbage collection built in); in development, k3d's registry, which `hack/k8s/cluster-up.sh` makes and the cluster uses. The backend alone writes to it.
- **What is kept:** each function's current and previous versions; older manifests are deleted, and the registry collects their blobs. The zips stay in the object store, from which an image can be made again.
- **Inline code follows** (C-24): a one-file package, the same path, so that code ConfigMaps go, and their 900 KiB with them; the API's `code` field stays for the console and quick edits.

## Consequences

- **A runtime's update reaches every function without rebuilding its code:** the Deployment's runtime image changes, its code image doesn't, and the rollout is today's. With A, each function's image would have to be made again on every runtime release.
- **The push is small:** one layer and a manifest, no base to mount, no configuration to edit; content-addressed, so a package sent twice is pushed once.
- **A registry joins the platform,** to run, back up (or rebuild from the zips) and keep within its disk; its address in the cluster's containerd configuration.
- **Kubernetes must take image volumes:** k3s v1.37.1 does, as it comes. A cluster without them can't run any function, since C-24 inline ones too.
- **Every function needs the registry** since C-24, where only packages did: to deploy, and for a pod to start on a node that hasn't its code's image. A running pod keeps its code; a lost image is made again from its zip (below).
- **Customers' own images** (the parent plan's §6.1) can come later through the same registry, as A-like images.
- **Runtime versions to choose from** stay open, as AWS Lambda offers them (`nodejs22.x`, `nodejs24.x`, `python3.12`): which you'd like later. A code image depends on no runtime's build, so a function moves to another version with an update and its package as it is, the Deployment's runtime image the only change; but for native libraries built for one version (a CPython 3.13 wheel, a Node.js addon), which the package then needs built again, as on Lambda.
- **The CLI's packages** (C-26) fetch Python wheels for the runtime's glibc, `manylinux_2_28` (the image has 2.41), not `manylinux2014`, which holds numpy to 2.2.

## Alternatives considered

- **A, one image per version.** Measured as good as C. But every runtime release means making every function's image again, and the push must mount the runtime's layers and rewrite its configuration; the version ties its code to one build of its runtime.
- **B, an init container fetching the zip.** A presigned URL in the pod's spec expires within 7 days, so a pod made later can't fetch its code, unless the tenant holds object-store credentials, which the backend deliberately can't manage; the tenant's policy would need an exception to reach the store; and every start copies the package to an `emptyDir`. Not measured: each of these rules it out.
- **D, several ConfigMaps.** A ConfigMap holds 1 MiB, so a 100 MB package is a hundred objects in etcd, which isn't a file store. Not measured.

## As built (C-23, 2026-10-21)

- **Images per account and package:** repository `ff-code/<account>`, tagged with the package's SHA-256 in hex, so that two functions of an account running one package share its image, and nothing crosses accounts. The configuration names the account and the package in its labels; no time and no history, so the same package makes the same digest.
- **Made when needed:** the first create or update that names a package makes its image, from the zip in object storage, and keeps its digest with the package. Each later one asks the registry for it, and makes it again when the registry has lost it: the zip stays the source.
- **What is kept:** a package's image goes with the package, which the retention job deletes an hour after its upload or its last use once no function names it. A function's previous package is still named while an update rolls out, and while a failed one rolls back, so the image a rollback needs is there.
- **In development:** not `k3d registry create` but a `registry:3.1.2` container on the cluster's network (`hack/k8s/registry-up.sh`). k3d connects its own registries to a cluster only when it creates the cluster; this one is told to the node through containerd's `hosts.toml`, which containerd reads at each pull, so the developer's cluster takes it without being made again or restarted.
- **The production registry** (Zot in `deploy/k8s/platform`, and the nodes' containerd told where it is) waited for this ADR's confirmation: until then, a production backend without `FF_CODE_REGISTRY` refuses a function naming a package with 503, saying so.

## As built in production's manifests (C-28, 2026-10-21)

- **Zot 2.1.22, its minimal build** (the registry alone, 104 MB, without its user interface, search or mirroring), in `ff-system`: `deploy/k8s/platform/70-code-registry.yaml`, its settings `code-registry/config.json`. User 10001, a read-only root, no capability; its images on a volume of their own; one replica.
- **Two users** from the Secret `ff-code-registry`: `ff-backend` pushes and deletes, `ff-node` only pulls; nobody reads without a login. The backend pushes to the Service by its name.
- **The nodes pull from a fixed address,** `10.43.0.250:5000`, the Service's, in the band of k3s's Service range that Kubernetes keeps for fixed addresses; each node's containerd maps `registry.ff.internal`, the name images carry, to it, with `ff-node`'s login (k3s's `registries.yaml`). A node's containerd can't resolve the cluster's names, so the address is fixed rather than found; the name in the images stays, wherever the registry goes.
- **Who reaches it:** the backend, from a pod; the nodes, from themselves, which k3s lets through. Tenants' pods reach no private address, and `ff-system` denies the rest.
- **Its blobs** that no manifest names go a day later (`gc`, an hour's grace for an upload under way); the backend deletes a manifest with its package. No backup: the zips in object storage make the images again.
- **Found on the way:** the backend streamed a layer without stating its length, so its upload went chunked, which the development registry took and Zot refuses; it states the length now, as the distribution spec has a monolithic upload.
- **Checked:** `deploy.sh` refuses to deploy without the two users and the backend's password, then says where the nodes pull from; `hack/k8s/test-platform-manifests.sh` checks Zot's settings with Zot's own `verify`, the address the backend's settings name, and that the backend alone reaches it; `hack/e2e-platform.sh` makes a function from a package on a cluster of its own, the node pulling its image from Zot as an operator's node would, and a function's own code finding the registry out of reach.

## As built for inline code (C-24, 2026-10-21)

- **A one-file package:** the backend makes a zip of inline code itself (`BE/src/functions/inline-package.ts`), its one file `function.ts` or `function.py` stored, not compressed, dated 1980-01-01, a regular file 0644, its name in UTF-8. No compression library's version changes a byte, so the same code makes the same zip, the same SHA-256 and the same image. The upload's own checks read it back (L1).
- **Kept as an upload is,** marked `inline`: its zip in object storage under the package's key, its row in `packages`. The account's list (`GET /packages`) leaves it out, and so does its limit of 20 unused packages: it is no upload. A function's record names the package its pods run (`functions.package_sha256`), its own for a package function, the one-file package for inline code; the hourly purge keeps what a record names, and deletes the rest an hour after its last use, image included.
- **Before anything changes:** a create makes the image before it saves the function, an update before it rolls out, so a registry out of reach answers 503 with nothing saved or changed. A failed update rolls back to the previous version's image, which the record still names.
- **No code ConfigMap:** the backend writes none. A function deployed before keeps its own until its next rollout, which mounts the image; the ConfigMap stays during that rollout, for a rollback, and goes at the one after, or with the function. Kept, though the backend no longer makes ConfigMaps: its rights over them, which deleting the old ones needs.
- **3 MiB of inline code,** as AWS Lambda's console takes in its editor, where a ConfigMap held 900 KiB; more comes as a package. A request's body stays at 7 MB.
- **Production requires the registry:** the backend refuses to start with `NODE_ENV=production` and no `FF_CODE_REGISTRY`; a development backend without one answers 503 to every create and update, saying where the development registry is.
- **The migration** (`InlineCodePackages`): `functions.package_sha256`, filled in for package functions at once and for inline ones at their next rollout, and `packages.inline`. Down, both go; a backend from before then writes ConfigMaps again at each function's next rollout.
- **A lost image** is made again from the zip that object storage keeps, with the same digest when the same backend makes it: at its function's next create or update, and, since the CLI plan's C-29, by the backend's retention job, every hour and at its start, which also rolls out the working functions whose pods mount an image the registry no longer has, one made again with another digest by a later backend, or, since 2026-12-24, an older image of their package (below). Until then a pod that starts on a node without it can't pull it: running pods keep their code, and so does a node that has the image. The zips themselves are copied to the second site hourly, with the legal records, and a one-file package's zip is made again of its function's code, which FF's database keeps.

## As built for TypeScript: its JavaScript in a second layer (2026-12-23)

- **Why:** FF's Node.js runtime transpiled a `.ts` file as the pod started, loading the compiler first, the longest step of a cold start at the smallest sizes ([ADR 0019](0019-cold-starts.md)). Inline code is always stored as `function.ts`, so every inline Node.js function paid for it.
- **What:** when the backend makes a package's image, it gives each `.ts` file the runtime would transpile a `.js` file beside it, the JavaScript the runtime would make of it: the runtime's compiler, to the version, its options, and an inline source map that names the `.ts` file as the pod sees it. They go in a second layer, above the package's, read-only and dated at the epoch like the first. The runtime finds the `.js` file first, as Node.js does, and never loads the compiler for it.
- **Which files:** those outside `node_modules`, no declaration (`.d.ts`), with nothing Node.js would take before them (a file or folder of the bare name, or of the name with `.js`, `.mjs`, `.cjs`, `.json` or `.node`), and under no `package.json` that would make their `.js` an ES module or that Node.js would refuse. A file that doesn't transpile, or whose JavaScript Node.js wouldn't compile as CommonJS (a top-level `await`), is left to the runtime, which reports its error as before.
- **Bounded:** in a worker thread, one at a time in a backend, its heap 256 MB; at most `FF_CODE_JAVASCRIPT_MAX_FILES` files (1,000) and `FF_CODE_JAVASCRIPT_MAX_BYTES` of TypeScript (16 MiB), taken in the order of their names, within `FF_CODE_JAVASCRIPT_TIMEOUT_SECONDS` (30), the compiler's load included. Past a limit, the runtime transpiles the rest as it starts. 0 files: none is made. The backend's log says, for each image, how many `.js` files it made and which `.ts` files it left, and why.
- **What stays:** the first layer is the customer's files, byte for byte; the zip, `CodeSha256`, `CodeSize`, the export and Lambda's `GetFunction` read the zip and don't change. The same package makes the same image, unless the time limit cut its transpile short. A package without such TypeScript keeps one layer, and its image is the one it had.
- **Images made before** got the second layer only when made again, because the registry lost them, or with new code; since 2026-12-24 an update reaches them all (below).
- **What the code sees:** a module loaded from its `.js` file has a `__filename` that ends in `.js`, as on AWS Lambda, where code is transpiled before it is sent; and an import of `./greet.js` where the package has only `greet.ts`, which failed before, now loads.
- **One compiler:** the backend installs the runtime's TypeScript apart from its own, under `BE/runtime-typescript`, so that npm never links its `tsc` in place of the backend's; the export to Lambda and the image share one helper (`BE/src/packages/runtime-transpile.ts`). A table of sources and their JavaScript (`runtimes/nodejs/test/fixtures/transpile/cases.json`), read by the runtime's suite and the backend's, holds both to the same output, and a test fails when the two versions differ.
- **Checked:** the backend's suite (`code-javascript.spec.ts`, `code-layer.spec.ts`, `code-images.service.spec.ts`); `hack/test-images.sh` runs the worker from the backend's image, from its compiled files and production dependencies.

## As built: an update reaches every image (2026-12-24)

- **Why:** a package's image was made once and used again while the registry had it, so what a later backend puts in an image reached only the code deployed after the update. On the development server, a function deployed before the JavaScript's layer kept loading the TypeScript compiler at each start, 20 starts of 20, until its code was deployed again (the cold start plan's measure of 2026-12-24).
- **What:** the backend counts what it puts in an image, `CODE_IMAGE_FORMAT` in `BE/src/packages/code-images.service.ts`: 1, the package's files; 2, their JavaScript too. A package's record keeps the count its image was made with, `packages.image_format`, none for an image made before, which counts as 1. An image of a smaller count is made again wherever an image is asked for: a create or an update, a start from zero that renews the function's key, a version's first call; and by the retention job, every hour and at the backend's start, so once just after an update. One of a larger count, made by a later backend while two run side by side, is kept, so the two don't make it in turn.
- **Functions moved onto it:** the same job then rolls out each working function whose pods mount an older image of its package, which the image's own labels name (`ff.dev/code-sha256`), as it rolls out one whose pods mount a lost image. Pods mounting another package's image, as an update under way does, stay. A version's pods take the new image at their next first call. A rollout that fails is logged and tried again the next hour, its pods still naming the older image.
- **What it costs:** after an update that raises the count, the job makes every package's image once and rolls every working function out once, one at a time, in one backend; a rollout loses no call ([ADR 0014](0014-lambda-api.md)). The older image loses its tag to the new one, and goes with the registry's collection once nothing mounts it. An update that leaves the count as it is changes nothing.
- **To raise it:** whenever the backend puts more in an image, `CODE_IMAGE_FORMAT` grows by one in the same change.
- **Checked:** the backend's suite (`code-images.service.spec.ts`, `registry.spec.ts`, `functions.service.spec.ts`); L4's restore section, where an image of one layer, made as before, its record with no count, is made again with two at the backend's restart, and its function rolled out onto it and answering.
