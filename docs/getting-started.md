# Getting started: run FF locally and use it

This guide takes a developer from a fresh clone to a working FF on their own machine, then shows the everyday commands. At the end you will have:

```
curl, Swagger UI, console ──▶ backend API (localhost:3000) ──▶ PostgreSQL + S3 (docker compose)
                                    │
                                    └──▶ local Kubernetes (k3d) ──▶ one namespace per tenant ──▶ function pods
```

The commands were checked on a Linux machine, against a running stack. `git clone` needs your repository's URL, and the commands that would overwrite `BE/.env` or delete data were not run there. More detail on the cluster, runtimes, and tests is in the [Kubernetes dev guide](kubernetes-dev-guide.md). To see what happens inside FF at each step, open [How FF works](how-it-works.html) in a browser: it simulates every feature, request by request.

## 1. Before you start

**Platform.** Linux on x86_64 (tested on Manjaro with kernel 6.12). The scripts read `/proc` and use GNU tools, so they need Linux. Windows with WSL 2 should work but is untested. macOS is not supported by the scripts yet.

**Tools:**

| Tool | Version | Used for |
|---|---|---|
| Docker, with the compose plugin | 24+ | PostgreSQL, S3, and the k3d cluster node |
| Node.js and npm | 24.15 or newer | Backend (NestJS 12: its tests need 24.9, its CLI 24.15), console, Node.js runtime tests |
| Python | 3.11+ | Python runtime tests |
| git, curl, jq | jq 1.6+ | Getting the code; the commands in this guide |
| zstd, sha512sum | any | Only for the optional gVisor sandbox |

`kubectl` and `k3d` are installed into the repository by a script (step 3); nothing goes system-wide.

**Machine.**
- At least 3.5 GB of free memory and 6 GB free on Docker's disk, plus about 1 GB for the repository.
- These ports free on 127.0.0.1: 5432 (PostgreSQL), 9003 (S3), 6550 (Kubernetes API), 3000 (backend), and 5199 (console). Section 6 shows how to move them.
- The first run downloads several hundred MB of container images and npm packages.

## 2. Set up (once)

Run everything from the repository root unless a step says otherwise.

**1. Get the code.** `master` has everything this guide uses.

```bash
git clone <repository-url> ff && cd ff
```

**2. Check the machine.** Every heavy script runs this check first and stops when memory, disk, or CPU headroom is too low.

```bash
hack/check-resources.sh
```

**3. Install kubectl and k3d** into `hack/bin/`, with checksums verified. `hack/install-tools.sh aws` adds the AWS tools the tests of AWS's way in and out drive (OpenTofu, Terraform's CLI and its AWS provider, the SAM CLI with cfn-lint): about 330 MB, needed only for those tests.

```bash
hack/install-tools.sh
```

**4. Start PostgreSQL and S3** (SeaweedFS). The data lives in Docker volumes and survives restarts.

```bash
docker compose up -d --wait
```

**5. Create the local Kubernetes cluster.** The script:
- creates a one-node k3s cluster with k3d;
- caps it at 2 GB of memory;
- installs FF's RBAC and admission policy, with the Service proxy that a backend outside the cluster needs (`deploy/k8s/dev`);
- installs the log pipeline (`deploy/k8s/logging`): Fluent Bit, which collects every function's output, and VictoriaLogs, which keeps it. The logs API reads it, and so do the load errors a deploy reports. `--no-logging` leaves it out, and those two with it;
- writes credentials to `hack/.kube/`.

It prints the `K8S_*` settings, which match the defaults in `BE/.env.example`.

```bash
hack/k8s/cluster-up.sh
```

**6. Build the function runtimes and load them into the cluster.** Each smoke test builds its image and checks that it runs hardened.

```bash
runtimes/nodejs/test/container-smoke.sh
runtimes/python/tests/container-smoke.sh
hack/k8s/load-images.sh
```

**7. Configure the backend, create the database schema, and start the backend.**

```bash
cp BE/.env.example BE/.env
cd BE && npm install
npm run migration:run
npm run start:dev
```

- The defaults in `.env.example` match the steps above. In development the backend acts as one account, `FF_DEV_ACCOUNT_ID` (`FF_AUTH_MODE=dev`), without a login; section 5 shows how to log in with Keycloak instead. To act as another account, send the header `X-FF-Dev-Account: <12 digits>`: each account sees only its own functions, and another account's answer 404, as functions that don't exist.
- **Every variable is checked when the backend starts.** A missing or bad value stops it with a message that names the variable and what it expects. `NODE_ENV=production` also refuses the development settings: the dev account, and the default database and storage credentials.
- A `BE/.env` from before 2026-10-17 sets `FF_DEV_USER_ID`, which is no longer read: copy `BE/.env.example` again. The backend says so if you forget.
- **Every function's code runs as an image** in the registry that `hack/k8s/cluster-up.sh` runs next to the cluster ([ADR 0003](adr/0003-code-delivery.md)). `BE/.env` names it as `.env.example` does: `FF_CODE_REGISTRY=http://127.0.0.1:5056` and `FF_CODE_REGISTRY_PULL=ff-dev-registry:5000`. A `BE/.env` from before 2026-10-21 lacks them: add those two lines, or every create and update answers 503 `This FF has no code registry`.
- **The schema comes from migrations,** in development as in production. `npm run migration:run` applies the ones your database hasn't had yet. Run it again whenever you pull changes that add a migration (`BE/src/migrations/`). The backend refuses to start while a migration is pending, and says so.
- Leave this terminal running, and run the remaining commands from a second terminal at the repository root. Check that the backend answers: `curl -s localhost:3000/functions` prints `[]`, and the Swagger UI is at http://localhost:3000/api.

**A database created before 2026-10-17 must be reset once, or replaced by a new one.** Until then, the backend created its tables itself, with other column names: `npm run migration:run` stops with `relation "functions" already exists`, and the backend, which finds every migration pending, doesn't start. Resetting deletes your development functions and their history. Their Deployments in the cluster go with the old dev tenant's namespace (tenant `1`):

```bash
docker compose exec postgres psql -U postgres -c 'DROP DATABASE serverless_platform WITH (FORCE)' -c 'CREATE DATABASE serverless_platform'
source hack/k8s/env.sh && kubectl delete namespace "ff-t-$(printf %s 1 | sha256sum | cut -c1-12)" --ignore-not-found
(cd BE && npm run migration:run)
```

To keep the old database as it is, give the backend a new one instead, and its name in `BE/.env`:

```bash
docker compose exec postgres createdb -U postgres ff_dev
sed -i 's/^DB_NAME=.*/DB_NAME=ff_dev/' BE/.env
(cd BE && npm run migration:run)
```

**8. The console (optional)**, in its own terminal:

```bash
cd FE && npm install && npm run dev
```

It runs on http://localhost:5199 and calls the API on localhost:3000. Without a login, as here, it acts as the backend's development account: its functions, with their history, logs, metrics and alarms; the account's usage, notifications and billing. "Log in with Keycloak" in section 5 adds the login, sign-up, accounts, members and API keys.

**9. The gVisor sandbox (optional here, required in production).** This runs every function in gVisor, an extra isolation layer: customers' code never talks to the node's kernel. In production the backend refuses to start without it. Restart the backend afterwards.

```bash
hack/k8s/gvisor-up.sh                                       # about 80 s the first time
sed -i 's/^K8S_RUNTIME_CLASS=.*/K8S_RUNTIME_CLASS=gvisor/' BE/.env
```

**10. Customers' databases (optional).** Customers' PostgreSQL databases live on a server of their own, apart from FF's ([ADR 0008](adr/0008-customer-databases.md)). In development it is `docker-compose.yml`'s `data-db`, PostgreSQL 18 with TLS only, on a Docker network of its own (10.199.0.0/24) that the cluster's node joins, so that functions reach it at its address there, as the backend and `psql` on this machine do. The script builds and starts it, joins the node, copies the CA of its certificate to `hack/.data-db/ca.crt`, and prints four lines for `BE/.env`; restart the backend after adding them. Without them, FF has no databases.

```bash
hack/k8s/data-db-up.sh            # about 2 minutes the first time: it builds its image
```

- Functions reach it whatever their account's internet access: their NetworkPolicy opens its address on port 5432, and nothing else of that network. Node.js functions trust its certificate through `NODE_EXTRA_CA_CERTS`, which FF sets to the CA it mounts in their pods; a Python driver finds the CA at `/etc/ff/data-db/ca.crt`.
- `hack/k8s/data-db-up.sh psql` opens `psql` in it as its superuser; `hack/k8s/data-db-up.sh down` stops it, and `down --volumes` deletes its data too, as `docker compose down -v` does.

**11. Customers' caches (optional).** Each cache is a Valkey process of its own, on a server of customers' caches apart from FF's ([ADR 0013](adr/0013-caches.md)). In development it is `docker-compose.yml`'s `cache`, Valkey 9.1 with FF's agent, on the database server's network (at 10.199.0.11), which the cluster's node joins. The script builds and starts it, copies the CA of its certificate to `hack/.cache-server/ca.crt`, and prints the `FF_CACHE_*` lines for `BE/.env`; restart the backend after adding them. Without them, FF has no caches.

```bash
hack/k8s/cache-up.sh              # down stops it, its caches kept; down --volumes deletes them
```

**12. Customers' mail (optional).** Customers' mail goes out through a Postfix of their own, never FF's ([ADR 0012](adr/0012-customer-mail.md)). In development it is `docker-compose.yml`'s `mail`, with FF's agent, on the same network, which hands every message to Mailpit (http://localhost:58025) instead of its recipients' servers, so that nothing leaves this machine. The script builds and starts both, copies the CA of the server's certificate to `hack/.mail-server/ca.crt`, and prints the `FF_EMAIL_*` lines for `BE/.env`; restart the backend after adding them. Without them, the SES endpoint takes identities and keeps the suppression list, but sends nothing: `SendEmail` answers `SendingPausedException`, saying why.

```bash
hack/k8s/mail-up.sh               # down stops it; down --volumes deletes what came back unread
```

**Check the whole setup** with the end-to-end test. It uses its own compose project, ports, and backend, so it can run next to your dev stack. It takes about 3 minutes and needs 3.5 GB of free memory.

```bash
hack/e2e.sh
```

## 3. Use FF

The commands below assume the backend from step 7 and use the example functions in [`examples/`](../examples). They work in bash and zsh.

```bash
FF=http://localhost:3000
```

**Create a Node.js function** from a file. The call returns once the function is running (`"status": "ACTIVE"`):

```bash
ID=$(jq -n --rawfile code examples/hello.ts \
       '{name: "hello", runtime: "nodejs", memory: 128, timeout: 5, code: $code}' \
     | curl -s "$FF/functions" -H 'content-type: application/json' -d @- | jq -r .id)
echo "$ID"
```

**A name belongs to one function of the account.** It follows AWS Lambda's rule: 1 to 64 letters, digits, hyphens or underscores, compared exactly, so `Hello` and `hello` are two names. A name outside the rule answers 400, `name must be 1 to 64 letters, digits, hyphens or underscores, as an AWS Lambda function's name`; one given before 2026-10-21 that breaks it is kept until the function is renamed. Another create or rename with a name in use answers 409, `A function named "hello" already exists in this account: choose another name, or change that function`, and changes nothing: run the command above twice and the second `ID` is `null`. Delete the first one (`curl -s -X DELETE "$FF/functions/$ID"`), or choose another name. Names weren't unique before 2026-10-21 either: the migration that made them so kept the name of the oldest of an account's functions with one name, and added the first 8 characters of their ID to the others' (`hello-3f9c2a1e`). The account's audit log records each of these renames, as FF's.

**Invoke it.** `input` is the handler's event, as a payload is on AWS Lambda: any JSON value, `{}` when there is none. `duration` is the execution time in milliseconds, as the runtime measured it:

```bash
curl -s -X POST "$FF/functions/$ID/invoke" -H 'content-type: application/json' \
  -d '{"input": {"name": "Tunis"}}' | jq '{id, status, output, duration}'
# {"id": "6f1c…", "status": "COMPLETED", "output": {"message": "Hello Tunis", "requestId": "6f1c…"}, "duration": 1.09}
```

The invocation's `id` is also the call's request ID: the handler gets it as `context.awsRequestId`, the function's log names the call by it (`START RequestId: 6f1c…`), and so does its usage record (section 5).

**A Python function**, the same way:

```bash
PY=$(jq -n --rawfile code examples/hello.py \
       '{name: "hello-py", runtime: "python", memory: 128, timeout: 5, code: $code}' \
     | curl -s "$FF/functions" -H 'content-type: application/json' -d @- | jq -r .id)
curl -s -X POST "$FF/functions/$PY/invoke" -H 'content-type: application/json' -d '{"input": {"name": "Sfax"}}' | jq .output
```

**Errors and timeouts.** A function that raises, or runs past its timeout, answers HTTP 400 with the error, and with the call as the history keeps it: `invocation`, its `id` (the request ID of its log lines), `status` `ERROR` or `TIMEOUT`, `duration` and `memoryUsed`. `examples/hello.py` raises for the name `error`, and `examples/slow.py` sleeps:

```bash
curl -s -X POST "$FF/functions/$PY/invoke" -H 'content-type: application/json' -d '{"input": {"name": "error"}}' | jq -c '{message, invocation}'
# {"message":"ValueError: this name is not allowed","invocation":{"id":"9b2e…","status":"ERROR","duration":2,"memoryUsed":36}}

SLOW=$(jq -n --rawfile code examples/slow.py \
         '{name: "slow", runtime: "python", memory: 128, timeout: 2, code: $code}' \
       | curl -s "$FF/functions" -H 'content-type: application/json' -d @- | jq -r .id)
curl -s -X POST "$FF/functions/$SLOW/invoke" -H 'content-type: application/json' -d '{"input": {"seconds": 5}}' | jq .message
# "Sandbox.Timedout: Task timed out after 2.00 seconds"
```

**List and inspect:**

```bash
curl -s "$FF/functions" | jq '.[] | {id, name, runtime, status}'
curl -s "$FF/functions/$ID" | jq '{name, runtime, memory, timeout, status}'
curl -s "$FF/functions/$ID/invocations?limit=5" | jq '{total, invocations: [.invocations[] | {status, duration, createdAt}]}'
curl -s "$FF/functions/$ID/scaling-config" | jq -c .
```

**Versions, as Lambda's.** `POST /functions/<id>/versions` publishes the function as it is: its code, runtime, handler, memory, timeout, event format, endpoints and environment, frozen as version 1, then 2, 3…, a number never given twice, even once its version is deleted. A publish with nothing changed since the last version answers with that version, as Lambda's `PublishVersion` does, whatever its `description` says. `codeSha256` and `revisionId`, both optional, publish only if the function still has that code (400 otherwise) or that revision (412 otherwise): `GET /functions/<id>` gives its `revisionId`, which every change of its code, settings or environment replaces. A function still being deployed, or failed, isn't published (409). `GET /functions/<id>/versions` lists them, oldest first; `GET …/versions/<n>` gives one with its variables as it was published, never its secrets, which stay sealed for that version alone; `DELETE …/versions/<n>` deletes it, and they all go with their function. A version keeps its code's package, which the purge of unused packages leaves while the version is there.

**Aliases, as Lambda's.** `POST /functions/<id>/aliases` names a version, or `$LATEST`, the function as it is: `{"name": "live", "functionVersion": "3"}`, the name 1 to 128 letters, digits, `-` and `_`, not digits alone, which name versions, and its function's once (409 for a second). `routingConfig.additionalVersionWeights` gives one more version a share of its calls, from 0 to 1, as Lambda's weighted aliases do: `{"4": 0.1}`; never beside `$LATEST`, nor beside the alias's own version (400). `GET /functions/<id>/aliases` lists them by name, `GET …/aliases/<name>` gives one, `PUT …/aliases/<name>` changes what its body names and keeps the rest (`"routingConfig": {"additionalVersionWeights": {}}` removes the share), with `revisionId` checked when given (412), and `DELETE` deletes it, the versions it named staying. A version an alias names isn't deleted (409, naming the aliases) until the alias points elsewhere or goes.

**Calling a version or an alias.** `POST /functions/<id>/invoke` takes Lambda's `qualifier`: `$LATEST`, the function as it is and the default; a version's number, `"qualifier": "3"`; or an alias's name, `"qualifier": "live"`, whose other version, if it has one, gets its share of the calls, drawn for each. A version runs as it was published, its code, settings and environment, in pods of its own: its first call, or its first since it went idle, is a cold start, as `$LATEST`'s is, and it runs whatever `$LATEST`'s state, so that an alias pointed back at it is a rollback. Each version is scaled on its own calls, as `$LATEST` is, their instances counting together against the function's `maxInstances`; warm instances (`minInstances`) are `$LATEST`'s alone. Idle for the plan's idle window, where `$LATEST` scales to zero, a version's pods and the Service and Secret beside them are removed, so that versions no one calls hold nothing. A version or an alias the function hasn't is 404. The answer and the history say what ran each call: `version`, null for `$LATEST`, and `alias`, the one the call named, if any; its usage record is billed at the memory of what ran. A call that doesn't wait takes it too: each attempt of an `Event` runs what it named, an alias's share drawn again for each, and a `DryRun` checks that the function has it ("Calls that don't wait", below). An alias can have a URL of its own, which runs what it names ("A web address for a function", below); schedules, queue readers, and the destinations of calls that don't wait and of buckets' notifications name a version or an alias too, each in its own section below.

**The history and the metrics by version and alias,** as CloudWatch's `Resource` and `ExecutedVersion` dimensions pick Lambda's: `GET /functions/<id>/invocations` and `GET /functions/<id>/metrics` take `resource`, the calls that named an alias or a version (`$LATEST` for those that named neither), and `executedVersion`, the calls a version ran, or `$LATEST`, through an alias or not; both together compare an alias's two versions, `?resource=live&executedVersion=2`. A version or an alias deleted since still has its calls. The metrics of some calls are what each call's record measures: `Invocations`, `Errors`, `Throttles`, `ColdStarts` and `Duration`. By `executedVersion` alone, they have the `Instances` of the pods that ran them, the version's or `$LATEST`'s, sampled apart each minute; by `resource`, none, as a version's pods run the calls of every alias that names it. They have none of the four of calls that don't wait, which FF counts by function alone, and their `Throttles` leave out the account's rate limit's refusals, which come before a call chooses what it runs.

**Code storage, as Lambda's.** The packages an account's functions and versions name may hold the plan's `codeStorageMb` together, 5 GB on the Starter plan, as Lambda's code storage holds 75 GB a region: each package once, however many functions and versions name it, inline code as the one-file package its pods run. A create or an update whose new code would take the account past it answers 400 `CodeStorageExceededException`, with the total it would make; deleting the versions and functions no longer needed makes room. A publish adds nothing, as a version names its function's package, where Lambda copies each version's code; an upload isn't refused, as it often replaces a package that stops being named, and the packages no one names stay at most 20 and go after an hour. A change of settings alone is never refused, so a function on a plan made smaller keeps working; two changes at once may pass the limit by one package.

```bash
curl -s -X POST "$FF/functions/$ID/versions" -H 'content-type: application/json' -d '{"description": "First release"}' | jq -c '{version, functionArn}'
# {"version":"1","functionArn":"arn:aws:lambda:tn-tunis-1:…:function:hello:1"}
curl -s "$FF/functions/$ID/versions" | jq -c 'map({version, description, codeSha256})'
curl -s -X POST "$FF/functions/$ID/aliases" -H 'content-type: application/json' -d '{"name": "live", "functionVersion": "1"}' | jq -c '{aliasArn, functionVersion}'
# {"aliasArn":"arn:aws:lambda:tn-tunis-1:…:function:hello:live","functionVersion":"1"}
curl -s -X POST "$FF/functions/$ID/invoke" -H 'content-type: application/json' -d '{"input": {}, "qualifier": "live"}' | jq -c '{status, version, alias}'
# {"status":"COMPLETED","version":1,"alias":"live"}
curl -s "$FF/functions/$ID/invocations?resource=live" | jq -c '{total, ran: [.invocations[] | .version]}'
# {"total":1,"ran":[1]}
curl -s "$FF/functions/$ID/metrics?resource=live&executedVersion=1" | jq -c '{calls: [.metrics.Invocations[]] | add, series: .metrics | keys}'
# {"calls":1,"series":["ColdStarts","Duration","Errors","InitDuration","Invocations","Throttles"]}
curl -s "$FF/functions/$ID/metrics?executedVersion=1" | jq -c '{most: [.metrics.Instances.Maximum[]] | max}' # a minute on, once sampled
# {"most":1}
```

**In the console,** a function's Versions tab lists its versions, newest first, each with when it was published, its runtime, memory and timeout, the start of its code's SHA-256, and the aliases whose calls reach it, with their part of them when they share them (`live, 90%`); then its aliases, each with where its calls go (`Version 3; 10% of its calls to version 4`) and its URL, if it has one, the URL tab showing `$LATEST`'s. Owners and developers publish a version with a description (a publish with nothing changed says it is the last version again), make an alias or point one elsewhere, with a share of its calls to a second version, and roll an alias back in one move: every call to the newest version before its own that is still there, its share gone, refused if another change came between. They delete a version no alias names, and an alias, after a word that its URL and the URL's domains go with it. The Schedules tab and "Queues it reads" choose in their forms what runs, `$LATEST`, an alias or a version, and say it beside each one that names a version or an alias. The Metrics tab's "Its calls" shows some of them once the function has a version or an alias: those through an alias, those naming a version or neither, or those a version ran; an alias's calls have no instances, and the tab says to pick the version that ran them. In the admin app, a function's support page lists its aliases, each with where its calls go and its URL with that URL's domains, then its versions, newest first, with what each froze (runtime, memory, timeout, its code's SHA-256 and size), never its code or its variables; each schedule says what it runs when not `$LATEST`. An account's page says what the packages its functions and their versions name hold, each once, against the plan's code storage.

**With `ff`,** `ff publish hello --description 'First release'` publishes a version, and `ff deploy <file|folder> --publish --alias live` deploys, publishes and points the alias at the new version, as SAM's `AutoPublishAlias` does; `ff versions hello` lists them, newest first, with the aliases whose calls reach each, and `--delete 1` deletes one no alias names, after asking. `ff alias set hello live 2 --also 1 10%` makes an alias or points it elsewhere, `--also` sending a share of its calls to a second version, a change going with the alias's revision; `ff alias set hello live 1` rolls it back, and says what it was and is. `ff alias list hello` says where each one's calls go and its URL; `ff alias remove hello live` removes one, its URL with it. Where a call names a function, `hello:live` names an alias and `hello:2` a version: `ff invoke hello:live`, `--async` and `--http` (through the alias's URL) included, and `ff event-sources add orders orders-worker:live`; `--alias live` gives every `ff url` and `ff domains` command the alias's own URL, and `--qualifier` says what a schedule or a queue reader runs (`ff schedule set orders-nightly "cron(0 2 * * ? *)" --qualifier live`).

**The invocation history** keeps each call for the account's plan's `historyRetentionDays`, 30 days on the Starter plan: a job deletes older calls every hour, while their usage records stay for billing. It keeps at most 64 KiB of each input, output and error. Of a longer one, it keeps the start of its JSON text, as a string, and sets `inputTruncated`, `outputTruncated` or `errorTruncated`; the invoke's own answer has the input and output whole. A character PostgreSQL can't store, NUL or a lone surrogate (half of an emoji, from a string cut in two), is kept as U+FFFD; the function gets it as sent.

```bash
curl -s "$FF/functions/$ID/invocations?limit=1" | jq -c '.invocations[0] | {status, inputTruncated, outputTruncated, errorTruncated}'
# {"status":"COMPLETED","inputTruncated":false,"outputTruncated":false,"errorTruncated":false}
```

**Metrics.** `GET /functions/<id>/metrics` gives a function's figures, a point per period, under the names CloudWatch gives Lambda's:
- `Invocations`: every call that reached the function, failed or not;
- `Errors`: its errors and timeouts, and the calls FF failed or lost;
- `Throttles`: the calls refused, because no instance was free in time or the plan's rate limit was reached;
- `ColdStarts`: the calls that waited for an instance to load the code;
- `InitDuration`: how long those calls waited, from their arrival until the instance had loaded the code, its `p50`, `p95` and `Maximum` in milliseconds, `null` in a period without a cold start. The wait is recorded, not billed;
- `Duration`: the `Average`, `Maximum`, `p50`, `p95` and `p99` in milliseconds, `null` in a period without a measured call;
- `Instances`: the `Maximum` ready in one minute of the period, and the `Average` over its minutes.

`GET /metrics` gives the same for the whole account, deleted functions included. Both are worked out from the usage records the bill is made of, so they agree with it, and with the history. `period` is 60 (the default), 300 or 3600 seconds. `start` and `end` are RFC 3339 times, rounded out to whole periods of UTC time; by default the window starts 60 periods before now. An answer has at most 1,440 points: a longer window answers 400 and says so. An API key needs the `metrics:read` scope.

`GET /databases/<id>/metrics` gives a customer's database's, a point an hour from its hourly measures (below), under the names CloudWatch gives RDS's and Aurora's: `DatabaseConnections`, its sessions, and `VolumeBytesUsed`, the bytes it uses, each with its `Maximum` and `Average` over the hour, `null` for an hour it wasn't measured in. Its period is an hour; by default the window starts 60 hours before now.

```bash
curl -s "$FF/functions/$PY/metrics?period=300" \
  | jq -c '{period, points: (.timestamps | length), calls: (.metrics.Invocations | add), errors: (.metrics.Errors | add), slowest: ([.metrics.Duration.Maximum[] | values] | max)}'
# {"period":300,"points":61,"calls":2,"errors":1,"slowest":103.4}
curl -s "$FF/metrics?period=3600&start=$(date -u -d '-1 day' +%FT%TZ)" | jq -c '.metrics | {calls: (.Invocations | add), throttles: (.Throttles | add)}'
# {"calls":4,"throttles":0}
```

**Notifications.** FF tells an account what happens by e-mail to its owners, each in their language, and by webhooks: a POST of JSON to a URL of yours. Alarms send theirs this way (below); a test shows how it arrives. Each webhook is signed with the account's secret, which owners read at `GET /notifications/webhook-secret`: `FF-Signature: t=<Unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, keyed with the secret as written. A receiver checks the signature, that `t` is recent, and drops an `FF-Event-Id` it already has, as [`examples/webhook-receiver.mjs`](../examples/webhook-receiver.mjs) does. It answers 2xx within 5 seconds, or FF tries again 1, 2, 4, 8 and 16 minutes later, then gives up; a redirect is never followed. FF never sends a webhook to a private or reserved address. A receiver on your own machine needs `FF_WEBHOOK_ALLOW_PRIVATE=true` in `BE/.env`, as `.env.example` sets it; production refuses that setting.

```bash
FF_WEBHOOK_SECRET=$(curl -s "$FF/notifications/webhook-secret" | jq -r .secret) node examples/webhook-receiver.mjs &   # on :8090
curl -s -X POST "$FF/notifications/test" -H 'content-type: application/json' -d '{"webhookUrl": "http://localhost:8090/ff"}' \
  | jq -c '[.deliveries[] | {channel, status}]'
# [{"channel":"webhook","status":"pending"}]
sleep 11; curl -s "$FF/notifications/deliveries?limit=1" | jq -c '.[0] | {status, attempts, responseStatus}'
# {"status":"delivered","attempts":1,"responseStatus":204}; the receiver printed the test's body
```

The body is `{"id", "type", "account", "createdAt", "data"}`; `id` is also the `FF-Event-Id`, the same for each try. `"email": true` sends the test to the owners' e-mail too; development mode's account has no owner, so it answers 400 there. `POST /notifications/webhook-secret/rotate` makes a new secret: for 24 hours after, each webhook carries a `v1` by the old one too, while your receivers change over. Owners read and rotate the secret; owners and developers send tests; every member reads the deliveries, kept 30 days. API keys can't call these routes. The console's Notifications page does all of it: the secret, a test, and how each delivery went, read again while one is still to be sent.

**Alarms**, as CloudWatch's: a metric of a function, or of the whole account without one, its statistic over a period, compared with a threshold, and "M out of N" periods breaching. Every minute FF judges the last N whole periods, each once it has been over a minute, so that a call ending then still counts. M or more breaching is `ALARM`, fewer is `OK`. A period without a datapoint (a duration with no call) is left out by default, and all N missing is `INSUFFICIENT_DATA`; `treatMissingData` makes it `notBreaching`, `breaching`, or `ignore`. Going into `ALARM`, and out of it, the alarm tells its actions: the owners' e-mail and up to 5 webhooks, signed as above, with `"kind": "alarm"` and the alarm, the states it left and entered, why, and the datapoints. Two alarms watch the account's money as it is: `Balance` and `MonthToDateCharges`, with the statistic `Latest` and one datapoint. An alarm with a `databaseId` watches a customer's database's `DatabaseConnections` or `VolumeBytesUsed`, hours at a time (`period` 3600), each hour judged once it is over; it goes with its database, as a function's alarm goes with its function. So do those that name a bucket, a queue, a cache or a topic, each by its name (`bucketName`, `queueName`, `cacheName`, `topicName`), on that kind's own metrics.

```bash
curl -s -X POST "$FF/alarms" -H 'content-type: application/json' -d "{\"name\": \"py errors\", \"functionId\": \"$PY\",
  \"metric\": \"Errors\", \"statistic\": \"Sum\", \"period\": 60, \"comparison\": \"GreaterThanThreshold\", \"threshold\": 0,
  \"evaluationPeriods\": 1, \"datapointsToAlarm\": 1, \"actions\": {\"email\": false, \"webhookUrls\": [\"http://localhost:8090/ff\"]}}" | jq -c '{id, state}'
# {"id":"…","state":"INSUFFICIENT_DATA"}; within a minute "OK", and "ALARM" the minute after one of its calls fails
curl -s "$FF/alarms" | jq -c '.[] | {name, state, stateReason}'
```

The metrics take their statistics: `Sum` for `Invocations`, `Errors`, `Throttles` and `ColdStarts`, and for `AsyncEventsReceived`, `AsyncEventsDropped` and `DestinationDeliveryFailures`; `Average`, `Maximum`, `p50`, `p95` or `p99` for `Duration`; `Maximum` or `Average` for `Instances`, and `Average` or `Maximum` for `AsyncEventAge`. A function's alarm may watch some of its calls, as CloudWatch's alarms on Lambda take its `Resource` and `ExecutedVersion` dimensions: `"resource": "live"` those through the alias `live` (a version's number those naming it, `$LATEST` those naming neither), `"executedVersion": "3"` those version 3 ran, however they were named, or both. Those calls have `Invocations`, `Errors`, `Throttles`, `ColdStarts` and `Duration`, and by `executedVersion` alone `Instances`; the calls that don't wait are counted by function alone. An alias or a version is checked when the alarm names it (`resource: the function has no alias beta`), and one deleted since leaves the alarm watching calls there are no more of. The e-mail names the function as `checkout:live`, and the webhook's alarm carries both fields. A bucket's and a queue's metrics have theirs, below. A period is 60, 300 or 3600 seconds, N up to 60 periods and a day at most, and an account has up to 50 alarms. Every member reads them; owners and developers change them, and API keys with the scopes `alarms:read` and `alarms:write`. A function's alarms go with it. The evaluation's pace is `FF_ALARM_INTERVAL_SECONDS` (60) and `FF_ALARM_SETTLE_SECONDS` (60), which tests shorten. In the console, the Alarms page lists them with their state and why, and creates, changes and deletes them, a function's with a choice of its calls once it has a version or an alias; a function's page shows its alarms' states.

**Scaling.** Each instance serves one call at a time, as on Lambda. Calls that arrive together get more instances at once, one per call in flight, up to `maxInstances`. Each quiet minute takes one instance away, and 15 idle minutes take the function to zero, unless `minInstances` is above 0. A call waits at most one timeout for a free instance. Change the limits like this:

```bash
curl -s -X PUT "$FF/functions/$ID/scaling-config" -H 'content-type: application/json' -d '{"maxInstances": 5}' | jq -c .
# {"minInstances":0,"maxInstances":5,"scaleToZero":true}
```

Lambda's reserved concurrency is the same limit: `aws lambda put-function-concurrency --function-name hello --reserved-concurrent-executions 5` sets `maxInstances` to 5, within the plan's instances and no fewer than `minInstances`, and `get-function-concurrency` reads it back. FF's default of 3 reads as no reservation, and `delete-function-concurrency` puts it back. A reservation of 0 stops every call of the function, its versions' and aliases' too, as on Lambda: each is throttled, `TooManyRequestsException` through Lambda's endpoint and 429 through FF's API and its URL, kept in its history as `THROTTLED`; a call that doesn't wait is tried again as a throttled one is, and a queue the function reads waits. `GET /functions/<id>` shows it as `"callsStopped": true`, and `maxInstances` stays as it was meanwhile; a reservation above 0, or `delete-function-concurrency`, starts them again.

**Environment variables**, as AWS Lambda's: names and string values your code reads as `process.env.NAME` in Node.js, `os.environ["NAME"]` in Python. Set them on create, or replace them all with an update, which rolls out a new version as a change of code does; `{}` removes them. A name starts with a letter, then letters, digits or underscores, two characters at least. The names Lambda sets itself (`AWS_REGION`, `AWS_LAMBDA_FUNCTION_NAME` and the rest of its list) and FF's runtimes' (`FUNCTION_TIMEOUT`, `PORT`, `PATH`, every `FF_` name) are refused, and all of them together take at most 4 KB as JSON text, as Lambda counts it. `TZ` is yours: the runtimes run in UTC otherwise.

```bash
curl -s -X PUT "$FF/functions/$ID" -H 'content-type: application/json' \
  -d '{"environment": {"GREETING": "Ahlan", "TZ": "Africa/Tunis"}}' | jq -c .environment
# {"GREETING":"Ahlan","TZ":"Africa/Tunis"}
```

They are configuration: whoever reads the function reads them, as on Lambda, and `GET /functions/<id>` answers with them (the list doesn't). The database keeps them encrypted, with the keys of `FF_ENCRYPTION_KEYS_FILE`: development has a key of its own, which production refuses. The cluster gives them to the function's pods through a Kubernetes Secret, and the audit log names the variables an update added, changed or removed, never their values. The console's Environment tab edits them. A value nobody should read back, such as a database password, belongs in a secret.

**Secrets** are variables whose values nobody reads back: not the console, not the API, not the audit log. The function reads them as its other variables, so its code is the same on AWS, where they become variables or Secrets Manager entries. They follow the variables' name rule, a name being a variable or a secret but not both, and count in the same 4 KB. Give them on create (`"secrets": {"DB_PASSWORD": "…"}`), or set and remove them later, `null` removing one; the others stay. A change rolls out a new version, as a change of variables does, and answers once it is live, with each secret's name and when it was set:

```bash
curl -s -X PATCH "$FF/functions/$ID/secrets" -H 'content-type: application/json' \
  -d '{"secrets": {"DB_PASSWORD": "correct-horse-battery-staple", "OLD_TOKEN": null}}' | jq -c .
# {"secrets":[{"name":"DB_PASSWORD","updatedAt":"2026-10-21T08:00:00.000Z"}]}
curl -s "$FF/functions/$ID/secrets" | jq -c '[.secrets[].name]'
```

Every member lists their names; owners and developers change them, and API keys with `functions:read` and `functions:write`. A value set again unchanged, or a name already gone, changes nothing. The console's Environment tab lists them under the variables, sets one (the value typed once, never shown again) and removes one.

**A web address for a function.** A function URL makes the function a web endpoint, as on AWS Lambda: every request to it, any method and any path, calls the function, and what the function returns is the response.

```bash
URL=$(curl -s -X POST "$FF/functions/$ID/url" -H 'content-type: application/json' -d '{"authType": "NONE"}' | jq -r .functionUrl)
echo "$URL"                        # http://<32 letters and digits>.fn.localhost:3001/
curl -si "${URL}hello?name=Amira"  # the function's answer, with x-amzn-RequestId
```

The backend answers URLs on a port of its own, `FF_FUNCTION_URL_PORT` (3001), at `FF_FUNCTION_URL_BASE` (`http://fn.localhost:3001`): browsers and curl take every name under `.localhost` to your machine. The address is random and stays the same until you delete the URL; a new URL gets a new address. The function gets AWS Lambda's event for function URLs, API Gateway's payload format 2.0: `rawPath`, `rawQueryString`, `queryStringParameters`, `headers` (names in lower case), `cookies`, `body` (text for text, JSON and XML; otherwise base64, with `isBase64Encoded`), and `requestContext` with `http.method`, `http.sourceIp` and `requestId`. It answers with `statusCode`, `headers`, `cookies`, `body` and `isBase64Encoded`; any other value is sent as JSON with 200. A handler written for a Lambda function URL runs unchanged:

```ts
export async function handler(event: { queryStringParameters?: Record<string, string> }) {
  const name = event.queryStringParameters?.name ?? 'world';
  return { statusCode: 200, headers: { 'content-type': 'text/plain' }, body: `Ahlan ${name}` };
}
```

- **Who may call it.** `"authType": "NONE"`: anyone, on the account's bill. `"AWS_IAM"`: only the account's callers, as on Lambda: a request signed for `lambda` (SigV4) by an access key of the account that may invoke the function (`invoke` or `write`, naming it or all; a function's own key may invoke them all), as AWS's tools sign one, `curl --aws-sigv4 "aws:amz:tn-tunis-1:lambda" --user "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" <url>` too; or an API key of the account that has `functions:invoke`, made by an owner or a developer, sent as `Authorization: Bearer ffk_…`, which AWS doesn't take. The function never sees either; the event's `requestContext.authorizer.iam` names the caller, an access key by its ID and its name.
- **Browsers on other sites.** `"cors"` takes AWS Lambda's six fields: `allowOrigins`, `allowMethods`, `allowHeaders`, `exposeHeaders`, `allowCredentials` and `maxAge`. With them, the URL answers browsers' preflights itself and puts its CORS headers on every answer; without them, the function answers preflights like any request.
- **A call like any other.** It counts against the plan's invocations per second together with the API's invokes, needs the account's credit, has its usage record and its price, and is in the history with `"source": "url"`. The history keeps the request with the values of `authorization`, `proxy-authorization` and `x-api-key` as `***`, and without its cookies.
- **When FF answers instead of the function**, with `{"Message": …}`: `404` for an address that is no URL, `403` without the account's credentials, `429` past the plan's rate, `402` without credit, `503` while the function isn't `ACTIVE`, `413` for a request over 6 MB, as on Lambda. A function that throws, times out, or returns something that can't be an HTTP response gets `502`, never its error's text: the history has that for you, and the backend's log says why a response couldn't be sent. Every answer carries `x-amzn-RequestId`, the call's request ID in the history and the logs.
- **Your own domain.** The URL can answer at a domain of yours too, such as `shop.example.tn`: add it, make the DNS record it asks for, and check it. A subdomain needs a CNAME to the URL's host; a domain apex, which can't have one, a TXT record `_ff-verify.<domain>` with the token FF gives, and an A record to FF's edge. Once the DNS proves the domain is yours, the URL answers there over HTTPS, its certificate made at the first request; the event's `requestContext.domainName` is your domain.

  ```bash
  curl -s -X POST "$FF/functions/$ID/url/domains" -H 'content-type: application/json' -d '{"domain": "shop.example.tn"}' | jq -c '{status, records}'
  # {"status":"pending","records":{"cname":[{"type":"CNAME","name":"shop.example.tn","value":"<id>.fn.localhost"}],"txt":[…]}}
  curl -s -X POST "$FF/functions/$ID/url/domains/shop.example.tn/verify" | jq -r '.status, .checkError'   # once the record is made
  ```

  A domain is checked again on each `…/verify`: if its records are gone, it goes back to pending and the URL stops answering there. An account adds a domain once; several accounts may add the same one, but only the first whose DNS proves it has it. The plan limits how many an account has (5 on the Starter plan). `GET …/url/domains` lists them, `DELETE …/url/domains/<domain>` removes one, and deleting the URL removes them all. In development, the backend asks the DNS servers `FF_DOMAIN_RESOLVERS` names, for a test zone (`hack/e2e.sh` runs one), or the system's.
- **In the console**, a function's URL tab does it all: create the URL, copy its address, see who may call it and how, change the auth type and CORS, delete it. The Invocations tab says which way each call came, and reads the history again each time it opens.
- **The rest.** `GET /functions/<id>/url` reads it; `PUT` changes what you send and keeps the rest (`"cors": null` removes CORS); `DELETE` stops the address at once. Every member reads it; owners and developers change it, and API keys with `functions:read` and `functions:write`. Only functions with AWS Lambda's event can have a URL, and a function with a URL can't go back to FF's original wrapped event until the URL is deleted, nor while an alias naming `$LATEST` has one.
- **A URL for an alias.** As on Lambda, each alias can have a URL of its own beside `$LATEST`'s, at another address: every route above takes `?qualifier=<alias>`, such as `POST /functions/<id>/url?qualifier=live`, and a request to that URL runs the version the alias names, its other version's share drawn for each, as a call through the alias does. A version has none of its own: name it through an alias, as Lambda does (`?qualifier=3` is refused). `GET /functions/<id>/urls` lists the function's URLs, `$LATEST`'s first, each with its `alias` (null for `$LATEST`'s). An alias's URL has domains of its own, by `…/url/domains?qualifier=live`, proved by a CNAME to its own host; deleting the alias deletes its URL and those domains. An alias with a URL can't name a version, its other one included, published with FF's original wrapped event, nor `$LATEST` while it takes it. The console's URL tab shows `$LATEST`'s URL; the admin app's support page shows it, and each alias's with its domains.
- **In a cluster**, the edge sends every host under the function domain, `*.fn.<your domain>`, to that port over HTTPS, with one wildcard certificate that it gets through your DNS, or one per URL at its first request; and customers' own domains, each with a certificate made at its first request once the backend says the domain is verified: [deploy/k8s/README.md](../deploy/k8s/README.md), "Function URLs".

**Run a function on a schedule.** A schedule calls the function at the times its expression names, as an EventBridge rule's schedule does, the one SAM's `Schedule` event declares:

```bash
curl -s -X POST "$FF/functions/$ID/schedules" -H 'content-type: application/json' \
  -d '{"name": "nightly-report", "expression": "cron(0 2 * * ? *)"}' | jq -c '{name, nextRunAt}'
# {"name":"nightly-report","nextRunAt":"2026-10-22T02:00:00.000Z"}
curl -s "$FF/schedules/next-runs?expression=rate(15%20minutes)" | jq -c .runs   # a preview: the next five runs
```

- **Expressions** are EventBridge's, in UTC. `rate(1 minute)`, `rate(5 minutes)`, `rate(1 hour)`, `rate(2 days)`: the unit is singular for 1 and plural above, and the first run comes one interval after the schedule starts. `cron(minutes hours day-of-month month day-of-week year)`: six fields, one of the two days `?`, with `,` `-` `*` `/`, `L` (the month's last day, or `5L` its last Thursday), `W` (`15W`, the weekday nearest the 15th; `LW`, the last weekday), `#` (`2#1`, the first Monday), the names `JAN`–`DEC` and `SUN`–`SAT` (`1` is Sunday), and years from 1970 to 2199. Nothing runs more often than once a minute. A wrong expression is refused with what is wrong in it.
- **The event** is EventBridge's Scheduled Event: `{"version": "0", "id", "detail-type": "Scheduled Event", "source": "aws.events", "account", "time", "region", "resources": [the rule's ARN], "detail": {}}`, `time` when the run was due and `region` FF's (`FF_REGION`, `tn-tunis-1`). A schedule with an `input` sends that instead, any JSON value, as SAM's `Input` does.
- **A version or an alias.** `"qualifier": "live"` (or a version's number) runs what it names, as an EventBridge rule whose target is a qualified ARN: an alias's share is drawn for each run, and the history names the version and the alias. It must be there when the schedule is made or names it; one deleted since skips the runs, `lastOutcome` saying `skipped: the function has no alias live`. `$LATEST`, or none, runs the function as it is; a change that leaves `qualifier` out keeps it. What a schedule runs must take AWS Lambda's event: a version published with FF's original one is refused, so is an alias sending calls to one, and an alias with schedules can't be pointed at one; while an alias naming `$LATEST` has a schedule, the function keeps Lambda's event.
- **Each run is a call like any other:** the plan's invocations per second, the account's credit, the history with `"source": "schedule"`, the usage record and its price. A run that can't be made (the function not `ACTIVE`, the account suspended or without credit, the plan's rate or its room for messages) is skipped, and the schedule's `lastOutcome` says why; otherwise it says `running`, then each attempt's outcome, `success`, `error`, `timeout` or `throttled`, and `lastRequestId` names the run in the history and the logs.
- **Kept, then retried as an asynchronous call.** Every few seconds (`FF_SCHEDULER_INTERVAL_SECONDS`, 5), the backend takes the schedules due, and in one transaction moves each to its next run and keeps its run in the function's queue, as EventBridge Scheduler hands its runs to Lambda: several backends never take one twice, and a backend stopped later loses nothing. The run is then an asynchronous call ("Call a function without waiting", below): within seconds, retried a minute, then two minutes after a failure, by the function's own settings, else Lambda's, each attempt the schedule's call in the history. A schedule late by any amount runs once, then follows its expression from now: missed runs aren't made up.
- **In the console**, a function's Schedules tab lists its schedules, with when each runs next and how its last run went, in your time and in UTC, the last run's request ID, and what it runs when it names a version or an alias (`Runs alias live`). It makes one, choosing what it runs once the function has a version or an alias, showing the next five runs as you type the expression, or what is wrong in it, with a few examples to start from; it changes one, disables and enables it, and deletes it. Every member sees them; owners and developers change them. With `ff`, `ff schedule set … --qualifier live` (a version's number, or `latest` for the function as it is) says what one runs, a change without it keeping it, and `ff schedule list` says what each runs.
- **The rest.** `GET /functions/<id>/schedules` lists them with their next run; `PUT …/schedules/<scheduleId>` changes what you send (`"enabled": false` stops the runs, `true` starts them again from now); `DELETE` removes one, and deleting the function removes them all. Names are unique within a function: letters, digits, `.`, `-` and `_`, as EventBridge rules'. The plan limits how many an account has (20 on the Starter plan). Only functions with AWS Lambda's event can have schedules.

**Follow one request.** Every call is part of a trace, as AWS X-Ray names one, `1-<the time in 8 hex digits>-<24 random hex digits>`: the trace its caller's `X-Amzn-Trace-Id` names (`Root=1-…`), as the AWS SDKs send it from inside a Lambda function, else a new one. FF's invoke, Lambda's `Invoke` and a function's URL give it back in that header on every answer, and an `Event`'s 202 names it as `traceId`. A schedule's run and a bucket's notification start a trace each; a queue's batch joins the trace of its first message that carries one in `AWSTraceHeader`, as Lambda's does, a message sent through the SQS endpoint without its own taking the request's `X-Amzn-Trace-Id`, as SQS keeps it; an asynchronous call's attempts keep its trace, and so do its record, the call of a destination function or the message of a destination queue (in its `AWSTraceHeader`), and its dead letter. `GET /traces/<id>` gives the account's calls in a trace, in time order:

```bash
TRACE="1-$(printf '%08x' "$(date +%s)")-$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')"
curl -s -X POST "$FF/functions/$ID/invoke" -H 'content-type: application/json' -H "X-Amzn-Trace-Id: Root=$TRACE" \
  -d '{"input": {"name": "trace"}}' -D - -o /dev/null | grep -i '^x-amzn-trace-id'   # x-amzn-trace-id: Root=1-…, the same
curl -s "$FF/traces/$TRACE" | jq -c '.calls[] | {functionName, source, trigger, status, duration}'
# {"functionName":"hello","source":"api","trigger":null,"status":"COMPLETED","duration":12}
```

- **Each call** in it says how it came (`source`), what brought it beyond that (`trigger`: a schedule's name; a queue, and the message whose trace the batch joined, else its first; a bucket; the call whose record it is), its function, the version and the alias that ran, its attempt, its status and its duration. The history's rows have `traceId` and `trigger` too; a call made before traces has none. A trace's answer holds its first 1,000 calls, `truncated` saying when there are more, and keeps them as long as the history does.
- **Inside the function.** The call runs with `_X_AMZN_TRACE_ID` set, as Lambda sets it: `Root=<the trace>;Parent=<16 hex digits>;Sampled=0`, so that code and tools that read it there read it here. AWS's SDKs pass it on in `X-Amzn-Trace-Id` when told to, so that a call the function makes joins the trace: [Following one request](#following-one-request-ff-trace), below, shows the two lines. The runtime's JSON lines of a call, an error or a timeout, name its `traceId` beside its `requestId`.
- **Who reads it.** Every member, and API keys with `logs:read`. A trace's ID is its caller's to choose, so two accounts' calls can share one: each reads its own, and a trace with none of the account's calls is a 404. The ID can be given as the header gives it, `Root=1-…`.

**Update.** Edit `examples/hello.ts` and send the new code, or change settings. A change of code, runtime, handler, memory, or timeout rolls out a new version. The call returns once the new version is live (a few seconds), and the old one keeps serving until then. The new version is always checked on a running instance, even when the function was scaled to zero. If it can't start, the call answers 400 with the reason, and the previous version is put back: the function keeps working, and nothing changes.

```bash
jq -n --rawfile code examples/hello.ts '{code: $code}' \
  | curl -s -X PUT "$FF/functions/$ID" -H 'content-type: application/json' -d @- | jq '{status, updatedAt}'
curl -s -X PUT "$FF/functions/$ID" -H 'content-type: application/json' -d '{"memory": 256, "timeout": 10}' | jq '{memory, timeout}'
```

**Delete.** This removes the function's pods, Service, and code everywhere. To look inside the cluster first (section 4), keep the functions until then:

```bash
for f in "$ID" "$PY" "$SLOW"; do curl -s -o /dev/null -w "%{http_code}\n" -X DELETE "$FF/functions/$f"; done
```

**Functions made before 2026-10-21** get FF's original event: the input in `event.body`, inside the request FF sent them (`{ body, headers, method, query, path }`). Each keeps it until its owner moves it, with an update that changes its handler to read `event` and sets `"eventFormat": "lambda"` together; the console's edit form offers the choice on such a function's page. Only functions with AWS Lambda's event can have a web address or a schedule ([ADR 0007](adr/0007-function-events.md)). A function's `eventFormat` says which it has, and `"eventFormat": "wrapped"` on a create makes a new one the old way, for code not moved yet.

**What a function can be, today:**
- one file, inline (`function.ts` for Node.js, `function.py` for Python), up to 3 MiB of code (3,145,728 bytes of UTF-8), as AWS Lambda's console takes in its editor; more answers 400, saying how many bytes it has, and comes as a package;
- or a package with its libraries, a zip as AWS Lambda takes one: 50 MB, 250 MB and 20,000 files unpacked (below);
- with an input of up to 6 MB as JSON, as AWS Lambda's synchronous calls take, and a request to its URL up to 6 MB; a larger input answers 413 `RequestEntityTooLargeException`, in Lambda's words. A request's body may have 7 MB for a function's create, update and invoke, 100 KB elsewhere, and a larger one answers 413, saying which limit;
- within the account's plan: on the Starter plan, 25 functions, each with 128–1024 MB of memory and a timeout of 1–300 s;
- with environment variables and secrets, 4 KB at most together, as on Lambda (above);
- up to 3 instances by default, and at most the plan's `instancesPerFunction` (10 on the Starter plan) with `maxInstances`; `minInstances` from 0 up to the same limit keeps instances running when idle.

A request beyond the plan gets 400 with the plan's limit, for example `memory must be at most 1024 MB on the Starter plan`. "Plans and limits" in section 5 lists them all.

The handler is AWS Lambda's `handler(event, context)`, and the [Node.js](../runtimes/nodejs/README.md) and [Python](../runtimes/python/README.md) runtime READMEs describe `event`, `context`, and the error names. The code must define it: `exports.handler = async (event, context) => { … }` in Node.js, `def handler(event, context):` in Python. Code without one, such as a lone `console.log('hi');`, fails to load with `Runtime.HandlerNotFound: function.handler is undefined or not exported`.

**Another name for it.** A function's `handler` says which one its runtime calls, as AWS Lambda's handler does: `function.handler` unless you name another on a create or an update, such as `"handler": "function.lambda_handler"` for Python code written for Lambda. The code you send is the file `function` (`function.ts` or `function.py`), so its handler is `function.<name>`; another file, `lambda_function.lambda_handler` for example, answers 400. A function also says how its code came, `packageType` (`inline`: the one file you send), and gives its code's SHA-256 in base64 and its size in bytes, `codeSha256` and `codeSize`, in the form of Lambda's `CodeSha256` and `CodeSize`, which describe a package: for code sent inline, they are its text's.

**Functions with dependencies.** A real function needs libraries: a database driver, an SDK. It comes as a package, a zip as AWS Lambda takes one: the handler's file, in a folder if need be, and its libraries, `node_modules/` beside it for Node.js, the packages at its root for Python (`pip install -t`). `ff deploy <folder>` makes it from the function's folder, its libraries installed, and deploys it, once `ff` is set up ("With the `ff` command", below):

```bash
mkdir -p orders/lib && cd orders
echo '{ "name": "orders", "private": true, "dependencies": { "ms": "2.1.3" } }' > package.json
echo 'module.exports = (name) => `Hello ${name}`;' > lib/greet.js
cat > index.js <<'EOF'
const ms = require('ms');
const greet = require('./lib/greet');
exports.handler = async (event) => ({ message: greet(event.name ?? 'world'), in: ms(event.ms ?? 90000) });
EOF
ff deploy .                       # npm installs ms in a copy of the folder; "created orders (nodejs, 128 MB, 5 s): ACTIVE …"
ff invoke orders --data '{"name": "Tunis"}'    # {"message": "Hello Tunis", "in": "2m"}
ff deploy .                       # "orders: no changes": the same files make the same zip, the same SHA-256
cd .. && mkdir report && cd report
echo 'requests==2.32.5' > requirements.txt     # or pyproject.toml's [project] dependencies
printf 'import requests\n\n\ndef lambda_handler(event, context):\n    return {"requests": requests.__version__}\n' > lambda_function.py
ff deploy .                       # pip's wheels for the runtime; the handler is AWS Lambda's default
```

- **The handler** is `--handler` if you name one (`--handler src/handlers/orders.create`), else the function's while the package has its file, else `function.handler` where ff's own `function.*` is, then AWS Lambda's defaults, `index.handler` for Node.js and `lambda_function.lambda_handler` for Python. The Node.js runtime loads `.js`, `.mjs` (an ES module), `.cjs` or `.ts`, and a `.js` as an ES module where its `package.json` says `"type": "module"`, as Lambda's does.
- **ff builds in a copy of the folder,** never in it: `npm ci` (`npm install` without a lockfile), the `build` script if there is one, then `npm prune --omit=dev`; for Python, pip's wheels for the runtimes' platform, Linux x86_64 with glibc 2.28 or older and CPython 3.13, whatever your machine is. npm 11.19 doesn't run the install scripts of dependencies that `package.json`'s `allowScripts` doesn't allow, and ff says which it skipped: `npm install-scripts approve <package>` in the folder allows one.
- **Native libraries** (bcrypt, numpy) need the runtimes' platform: Linux x86_64 with glibc 2.41, Debian 13's, for both runtimes. Built as AWS Lambda's builds are, they load: npm's prebuilt `linux-x64-glibc` binaries, pip's manylinux wheels. npm installs your machine's binaries, the right ones on Linux x86_64; elsewhere, or for a Python library published as source alone, `--container` builds in the runtime's base image, in Docker: on macOS and Windows, Docker Desktop, which `ff local` needs too. `ff init --template image-resize`, whose sharp and Pillow are native, deploys with `--container` for that reason, and its README installs npm's Linux builds for `ff local` with `npm ci --os=linux --cpu=x64 --libc=glibc`.
- **Left out of the package:** version control, `__pycache__`, `.env` files, which usually hold secrets (ff says so: `ff secrets set` gives a function its secrets), and what a `.ffignore` names, in `.gitignore`'s syntax without `!`. `--no-build` packages the folder as it is, its `node_modules` included.
- **For AWS Lambda too:** `ff package` writes the same zip to the folder's `.ff/<name>.zip` and prints its SHA-256, Lambda's `CodeSha256`; `aws lambda create-function --zip-file fileb://.ff/orders.zip --handler index.handler --runtime nodejs24.x …` takes it. FF runs `.ts` files as they are, Lambda doesn't: `ff package --compile` runs the project's own `tsc` and leaves the TypeScript out. [`cli/README.md`](../cli/README.md#packages) has the details.

**Packages through the API.** Upload the zip, then name it by the SHA-256 the upload answers, in place of `code`, with the handler it holds; `ff deploy` does the same:

```bash
mkdir -p greet/lib && cd greet
printf 'exports.handler = async (event) => require("./lib/greet")(event.name ?? "world");\n' > index.js
printf 'module.exports = (name) => "Hello " + name;\n' > lib/greet.js
python3 -c 'import shutil; shutil.make_archive("../greet", "zip", ".")' && cd ..
SHA=$(curl -s -X POST "$FF/packages" -H 'content-type: application/zip' --data-binary @greet.zip | jq -r .codeSha256)
jq -n --arg sha "$SHA" '{name: "greet", runtime: "nodejs", codeSha256: $sha, handler: "index.handler", memory: 128, timeout: 5}' \
  | curl -s -X POST "$FF/functions" -H 'content-type: application/json' -d @- | jq '{status, packageType, codeSha256, codeSize}'
```

- **The upload** is checked entry by entry: a name that leaves the zip, a link, an encrypted file, a size or a checksum that lies are refused, saying which entry. The answer is 201 for a new package, 200 for one the account has already, which is stored once; `GET /packages?codeSha256=<SHA, URL-encoded>` says whether to upload at all.
- **The handler** names a file of the package, which the create or update looks for: one the package lacks answers 400, saying which file.
- **An update** names another package, with the settings that change, in one rollout; `code` makes the function inline again. A package that no function names is deleted an hour after its upload or its last use; an account keeps 20 unused at most.
- **It runs as an image:** FF makes one from the package, once, pushes it to the cluster's registry, and the function's pods mount it at `/var/task` on their runtime's image, read-only ([ADR 0003](adr/0003-code-delivery.md)). Inline code takes the same path: FF makes a one-file package of it, the same bytes for the same code, which `GET /packages` doesn't list, and which goes an hour after no function names it. When the package has TypeScript that the Node.js runtime would transpile as it starts, inline code's `function.ts` among it, the image holds its JavaScript too, in a second layer, so that the runtime finds it and never loads the compiler; the package's own layer stays its files (ADR 0003, "As built for TypeScript"), and `FF_CODE_JAVASCRIPT_MAX_FILES`, `_MAX_BYTES` and `_TIMEOUT_SECONDS` bound the work. In development the registry runs next to the cluster (`hack/k8s/registry-up.sh`, which `cluster-up.sh` runs), and `BE/.env` names it, as `BE/.env.example` does: `FF_CODE_REGISTRY=http://127.0.0.1:5056` and `FF_CODE_REGISTRY_PULL=ff-dev-registry:5000`. Without them, every create and update answers 503. In production it is Zot, in the platform's manifests (`deploy/k8s/README.md`, "The code registry").

**If a function cannot load** (a syntax error, a missing handler, an exception at import), the create call answers 400 as soon as the runtime has said why, in about 10 s: the runtime logs it at start, and the backend reads it in the log store, which has it about 5 s later. Without the log pipeline (`--no-logging`), the backend can't read it, and waits for the readiness timeout instead (90 s, `FF_READY_TIMEOUT_SECONDS` in `BE/.env`). The answer gives the runtime's reason, for example `The function failed to load: Runtime.UserCodeSyntaxError: SyntaxError: function.ts:2:11 Property assignment expected.`, and `functionId`: the function is saved all the same, listed with status `ERROR` and that reason, and its pod is released. Creating it again would only answer 409, since the name is taken: the console opens the saved function's page instead of keeping its form. **Fix it with an update:** send the corrected code (`PUT /functions/<id>`), and the function becomes `ACTIVE`, keeping its ID. An update of an `ERROR` function always rolls out, even without changes, so `PUT` with `{}` retries the same code after a passing failure such as a full quota. Without the log pipeline, a lower timeout such as 30 gives faster feedback.

**With the `ff` command.** Everything above has its command in `ff`, FF's command-line tool ([`cli/`](../cli/README.md), [ADR 0002](adr/0002-cli.md)): one Rust binary that talks to the API only. Build it once, point it at the backend, and say whom it acts as: in development mode, the account the backend acts as stands in for a token.

```bash
(cd cli && cargo build --release --locked) && export PATH="$PWD/cli/target/release:$PATH"
ff config set endpoint "$FF"
ff config set dev_account "$(curl -s "$FF/me" | jq -r '.accounts[0].id')"   # development mode only
ff whoami                                         # Development mode, as the owner of account …
ff deploy examples/hello.ts                       # creates "hello", or updates it with what changed
ff invoke hello --data '{"name": "Tunis"}'        # the answer, then its request ID, duration and memory
ff invoke hello --async --data '{"name": "Later"}' # kept and run without waiting: its request ID at once
ff logs hello --follow                            # its log lines as they come; Ctrl-C stops
ff deploy examples/hello.py --name hello-py --memory 256
ff history hello                                  # its calls, newest first, by request ID, an asynchronous call's attempts numbered
ff scale hello --min 1 --max 5
ff list
ff delete hello --yes
ff local invoke examples/hello.py --data '{"name": "here"}'   # on this machine, in Docker, as FF runs it
ff init orders --runtime python                   # a new function's folder: its handler and an event
ff init shop --template terraform --runtime nodejs   # an app's Terraform project, for FF and, its provider changed, AWS
ff init items --template rest-api --runtime python  # a REST API at a function's URL, its items in PostgreSQL
ff init daily --template cron-job --runtime nodejs  # a job on a schedule, its bucket, a queue of its failed runs
ff init jobs --template queue-worker --runtime python  # a URL taking jobs into a queue, its worker, a dead-letter queue
ff init shop --template fan-out --runtime nodejs  # a topic, a queue for each function its messages reach, a filter
ff init guests --template site-with-api --runtime nodejs  # a page on a bucket's site, its API at a URL, a guestbook
ff init photos --template image-resize --runtime python  # an image put in a bucket makes its thumbnail beside it
ff init shop --template webhook --runtime nodejs  # orders paid through Konnect, its notifications received right
ff init --list                                    # the templates, each with what it makes
ff deploy ./orders                                # a folder: packaged with its libraries, uploaded when new
ff package ./orders                               # the same zip, for AWS Lambda too: ./orders/.ff/orders.zip
ff account                                        # its plan's limits, and whether functions reach the internet
ff usage                                          # this month's calls per function, and their estimated cost
ff metrics hello --since 6h                       # its invocations, errors, durations, a row a minute
```

**The developer's tools, in one place:** installing `ff`, logging in and `ff` in your CI, just below; [the whole app on your laptop](#the-whole-app-on-your-laptop-ff-local), with `ff local`; [the templates](#templates), with `ff init`; [FF from your AI coding agent](#ff-from-your-ai-coding-agent-ff-mcp), with `ff mcp`; [following one request](#following-one-request-ff-trace), with `ff trace`; and the status page, in section 6's "Is it FF?". [`cli/README.md`](../cli/README.md) has every command, and [Les outils du développeur](fr/outils.md) says the same in French, for customers.

**Installing `ff`.** Here it is built from the checkout, as above. Elsewhere, it installs from the downloads site, where each release is published ("A release of `ff`", below), `https://get.dev.ffunc.cloud` for FF's development server: the script picks the build for the system and the processor, checks its SHA-256 against the site's `latest.json` and, when [minisign](https://jedisct1.github.io/minisign/) is on the machine, its signature against the release's key, and installs nothing when a check fails.

```bash
curl -fsSL https://get.<domain>/install.sh | sh   # Linux and macOS, into ~/.local/bin; sh -s -- --prefix <folder> elsewhere
irm https://get.<domain>/install.ps1 | iex        # Windows, in PowerShell
ff version --verbose                              # … release key 76C3DA51D8F8D047: FF's, as on the downloads page
```

The release key's ID, `76C3DA51D8F8D047`, is on the downloads page too, and `ff version --verbose` prints the one the build trusts. A release's `ff local` runs the release's runtime images, pinned by digest: pulled from `ghcr.io`, or, when Docker can't reach it, loaded from the downloads site once their signature is checked; a build from the checkout runs the images built here. Once a day at most, after a command that reached the API, a release's `ff` says on stderr when a newer one is out, with the line that installs it; `FF_NO_UPDATE_CHECK=1` or `ff config set update_check false` turns it off ([`cli/README.md`](../cli/README.md)'s "Install").

**Logging in.** On an FF with logins, name the API, then log in with your browser: `ff login` asks the API where its login is, prints an address and the code it shows, opens the browser when there is one, and waits while you sign in and approve this device. The login lasts while `ff` is used, renewed by each command, and `ff logout` revokes it where it was made, so that a copy of its token stops working too. With several accounts, `ff` lists them with your role in each and stops until one is named, by `--account` or `ff config set account <ID>`. A script or a CI calls with an API key instead, which an owner makes with the scopes it needs: `functions:read`, `functions:write`, `functions:invoke`, `logs:read`; `usage:read` for `ff usage` and `ff balance`, `metrics:read` for `ff metrics`. The key is printed once; the CI's `FF_TOKEN` holds it, or `ff config set-token` saves it without showing it, and it comes before a login. A development backend started with `FF_AUTH_MODE=oidc` logs in at the local Keycloak the same way, as a user the console's sign-up made.

```bash
ff config set endpoint https://api.<domain>
ff login                                          # open the address it prints, check the code, sign in, approve
ff whoami                                         # you, and your accounts, your role in each
ff api-keys create --name ci --expires 90d --scopes functions:read,functions:write,functions:invoke,logs:read
ff api-keys list                                  # each key's scopes, whether it works, when it was last used
ff logout                                         # the login revoked, its tokens removed from this machine
```

A script reads `--output json`, and the exit codes: 4 a deploy that never became ready, 5 a call that failed, 6 the account refusing (credit, scopes, the plan's rate). [`cli/README.md`](../cli/README.md) has every command, setting and code; `hack/build-cli.sh [<target>]` builds it for Linux, Windows or, on a Mac, macOS, with its SHA-256.

**`ff` in your CI.** [`examples/ci/`](../examples/ci/), which the downloads site serves under `ci/` too, holds a job for GitHub Actions (`github-actions.yml`, for `.github/workflows/`) and one for GitLab CI (`gitlab-ci.yml`, as `.gitlab-ci.yml`), each deploying a repository's `template.yaml` at each push to its main branch. Each installs `ff` from the downloads site, its SHA-256 checked (and its signature where minisign is, as GitLab's job installs it), then runs `ff deploy template.yaml --yes --output json` with three settings: `FF_ENDPOINT`, the API; `FF_DOWNLOADS_URL`, the site; `FF_TOKEN`, a secret, an API key an owner makes for it with a deploy's scopes. The job fails with `ff`'s exit code and its message as the job's error, so that a 6, the account refusing, reads as such rather than as the application's fault; GitHub's job lists the stack's outputs, its functions' URLs among them, in its summary. The `ff` suite's `ci` section runs both jobs' own lines against the development stack, a release of `ff` on a site FF serves, with a deploy's key and then with a reader's, which is refused.

```bash
ff api-keys create --name github --expires 90d --scopes stacks:read,stacks:write,functions:read,functions:write
gh secret set FF_TOKEN                                        # in the application's repository: asks for the key
gh variable set FF_ENDPOINT --body https://api.<domain>
gh variable set FF_DOWNLOADS_URL --body https://get.<domain>
curl -fsSL --create-dirs -o .github/workflows/deploy-to-ff.yml https://get.<domain>/ci/github-actions.yml
```

A template with buckets or queues needs `storage:read` and `storage:write`, or `queues:read` and `queues:write`, beside them.

**A template's whole app on this machine:** `ff local start template.yaml` runs it in Docker, as FF runs it, its functions, queues, buckets, sites, schedules and mail, and a database and a cache when asked: [The whole app on your laptop](#the-whole-app-on-your-laptop-ff-local), below.

### A database

An account's functions keep their data in PostgreSQL databases that FF gives, as AWS RDS gives instances ([ADR 0008](adr/0008-customer-databases.md)): PostgreSQL 18, on a server of customers' databases apart from FF's own, a database and its user each, both named `ff_` and 24 random hexadecimal characters, which say nothing of whose it is; your name for it is the account's. TLS only. The plan sets how many, their storage and their sessions: one database on the Starter plan, 1,024 MB, 10 sessions at once. In development, setup's step 10 starts the server.

```bash
ff db create orders --secret-for orders-api              # the console's Databases page does the same
# orders made: its connection string, shown this once (FF keeps no copy; `ff db password orders` makes a new one):
# postgresql://ff_3f9c2a1e8b7d4c6a9e5f1a2b:Xq3v…@10.199.0.10:5432/ff_3f9c2a1e8b7d4c6a9e5f1a2b?sslmode=require
# DATABASE_URL set on orders-api
curl -s -X POST "$FF/databases" -H 'content-type: application/json' -d '{"name": "shop"}' | jq -r .connectionString
```

**Its password** is 32 random bytes, in that answer only: FF keeps no copy, and the server got only its SCRAM verifier, so the password is in no log. `ff db password orders` (`POST /databases/<id>/password`) makes a new one, shown once too; the old one opens no new session, those under way keep theirs. `--secret-for` sets the string as a secret of the functions named, `DATABASE_URL` unless `--secret-name` says otherwise, as an app written for Lambda and RDS reads its own.

**Functions reach it whatever their account's internet access:** each account's network policy opens the server, on its port only. node-postgres reads `sslmode=require` as a full check of the certificate: in production the server's comes from a public CA; in development FF gives functions' pods the server's own CA, in `NODE_EXTRA_CA_CERTS`. From your machine, `psql "<the string>"` encrypts and doesn't check the certificate, as libpq reads `require`; add `&sslmode=verify-full&sslrootcert=hack/.data-db/ca.crt` to check it in development.

**What it is now:** `ff db list` and `ff db get orders` (`GET /databases`, `GET /databases/<id>`): its status (`active`; `read_only` past the plan's storage, below; `suspended` with its account), its size and sessions as the server counts them, the plan's limits. Every hour the backend measures it, and its storage is billed by the GB-month, as RDS bills it: section 5, "Customers' databases, measured every hour" and "Prices". `GET /databases/<id>/metrics` gives its `DatabaseConnections` and `VolumeBytesUsed` an hour a point, which alarms watch.

**Deleting it** (`ff db delete orders`, `DELETE /databases/<id>`) ends its sessions and drops it and its user, with its data. A suspended account's users can't log in until it is active again; a closed account's databases go at its data deletion date, with the rest of its data. Every member reads the account's databases; owners and developers make, change and delete them; an API key needs `databases:read` and `databases:write`. The audit log names each `database.create`, `database.password` and `database.delete`.

**Backups and the way out:** the server is backed up as FF's own is, to a second site, 7 days of point-in-time recovery. An owner asks FF for a database as it was at a moment of those 7 days, from the e-mail address FF knows them by; it comes back as a new database of the account's, as RDS restores to a new instance, by the runbook in [`deploy/backup`](../deploy/backup/README.md), which the monthly drill runs. To move a database to AWS RDS, `pg_dump` and `pg_restore`, the writes stopped for the copy: [`cli/templates/export/data/postgres.md`](../cli/templates/export/data/postgres.md), which `ff export` puts in its kit, the account's databases named at its top. Logical replication, which moves one without stopping them, needs what the server doesn't give customers today: a user with `REPLICATION`, and `wal_level` at `logical`. In French: [Bases de données](fr/bases-de-donnees.md).

### Files in buckets

Buckets for files come as AWS S3 gives them ([ADR 0009](adr/0009-buckets.md)): AWS's SDKs and CLI work with only their endpoint changed. The backend answers their requests on a port of its own, `FF_STORAGE_PORT` (3002), at `FF_STORAGE_BASE` (`http://s3.localhost:3002`): path-style there (`http://s3.localhost:3002/photos/a.jpg`, as boto3 and the CLI address it, and every SDK an IP address), and virtual-hosted under it (`http://photos.s3.localhost:3002/a.jpg`, as the SDK for JavaScript addresses a host name). In front of the store, SeaweedFS in development (`FF_OBJECT_STORE_*`), it:
- checks each request's AWS Signature Version 4, in its `Authorization` header or as a presigned URL (up to 7 days), with one of the account's access keys; nothing anonymous;
- lets a key into its own account's buckets only, those it names if it names some, and writes only with a read-write key: AWS's errors otherwise (`SignatureDoesNotMatch`, `InvalidAccessKeyId`, `AccessDenied`, `NoSuchBucket`), in S3's XML;
- serves `PutObject`, `GetObject` with ranges, `HeadObject`, `DeleteObject`, `DeleteObjects`, `CopyObject`, `ListObjectsV2` and `ListObjects`, the multipart upload's steps, `HeadBucket`, `GetBucketLocation` (`tn-tunis-1`) and `ListBuckets`, `CreateBucket` and `DeleteBucket`, a bucket's tags, and its policy and public access block (below); reads a bucket's settings FF's buckets don't have as S3 answers a bucket without them, as Terraform reads them at each plan: `GetBucketCors`, `GetBucketLifecycleConfiguration`, `GetBucketReplication`, `GetBucketEncryption` and `GetObjectLockConfiguration` answer S3's `404` for none (`NoSuchCORSConfiguration`, …), `GetBucketVersioning`, `GetBucketAccelerateConfiguration` and `GetBucketLogging` never turned on, `GetBucketRequestPayment` the owner paying, `GetBucketAcl` the owner's full control alone and `GetBucketOwnershipControls` `BucketOwnerEnforced`; anything else, setting them among it, answers `NotImplemented`;
- checks a body as it streams to the store: its signed SHA-256, each chunk of the SDKs' `aws-chunked` uploads and its trailer, the checksum it carries (CRC-32, CRC-32C, CRC-64/NVME, SHA-1, SHA-256); a body that fails never completes in the store, which gets FF's own signature, the bucket's name there (`ff-` and 24 characters), and no checksum;
- counts each request let into a bucket in its minute, by AWS's two classes of request (deletes free), with its bytes in and out, written once a minute to `storage_request_counts`.

Buckets are made on the console's Buckets page, and the account's access keys to them on its Access keys page ("In the console", below); the Buckets page lists each bucket with what it held at its last measure and warns when the account's buckets near or reach the plan's storage; a bucket's own page has its addresses, the AWS CLI's command for it, its last hours (what it held, its requests and those that failed) and its alarms; the Usage page has each bucket's month. Or through FF's API:

```bash
curl -s -X POST "$FF/buckets" -H 'content-type: application/json' -d '{"name": "photos"}'   # 201, its endpoint and address
curl -s -X POST "$FF/storage-keys" -H 'content-type: application/json' -d '{}' | jq -r '"export AWS_ACCESS_KEY_ID=\(.id) AWS_SECRET_ACCESS_KEY=\(.secretAccessKey) AWS_REGION=\(.region)"'
# then, with those three, any of AWS's tools, only the endpoint given:
aws --endpoint-url http://s3.localhost:3002 s3 cp ./cat.jpg s3://photos/2026/cat.jpg
aws --endpoint-url http://s3.localhost:3002 s3 ls s3://photos --recursive
```

Or with `ff`, whose key's secret comes as the variables AWS's tools read, `AWS_ENDPOINT_URL_S3` among them, so that the CLI needs no `--endpoint-url`:

```bash
ff buckets create photos
eval "$(ff keys create --bucket photos | grep '^export ')"
aws s3 cp ./cat.jpg s3://photos/2026/cat.jpg
ff buckets get photos          # what it held at its last hourly measure
ff usage                       # its month: GB-months, its requests by S3's two classes, what it sent out
```

`GET /buckets` and `GET /buckets/<name>` give each bucket's last measure too (`sizeBytes`, `objects`, `measuredAt`), and `GET /me` how full the account's buckets are together (`bucketStorageNotice`: 80, 100, or null under 80%).

**Or through S3 itself,** as Terraform and `aws s3 mb s3://photos` make them, with a read-write key that reaches the name (one that names no bucket, or names that one). `CreateBucket` has the API's checks, in S3's words: the name's rules (`InvalidBucketName`), the plan's buckets (`TooManyBuckets`), a name once across FF (`BucketAlreadyExists`, or `BucketAlreadyOwnedByYou` for one the account has), and FF's region, `tn-tunis-1`, as its `LocationConstraint`, or none (another answers `IllegalLocationConstraintException`). The bucket's owner owns every object, as S3's new buckets do, so an ACL other than `private` is refused (`InvalidBucketAclWithObjectOwnership`), and Object Lock answers `NotImplemented`. `DeleteBucket` deletes an empty bucket, and answers `409 BucketNotEmpty` otherwise, as S3's; `aws s3 rb --force` deletes its files first. **A bucket's tags,** as Terraform's `default_tags` puts them, are kept as S3 keeps them, 50 at most: `PutBucketTagging` replaces them all (`aws s3api put-bucket-tagging --bucket photos --tagging 'TagSet=[{Key=team,Value=web}]'`), `GetBucketTagging` reads them, `404 NoSuchTagSet` when there are none, `DeleteBucketTagging` removes them, and `CreateBucket`'s configuration may give them; a tag AWS would refuse, as for a function's, answers `InvalidTag`. **A bucket's policy and public access block,** which a site's bucket needs on AWS, are kept as S3 keeps them, without effect on FF, so that one Terraform module for a site applies on both: on FF a bucket's website configuration alone makes it public, and its S3 API stays signed whatever its policy says. `PutBucketPolicy` keeps the JSON as sent (a `Statement`, 20 KB at most, else `MalformedPolicy`), `GetBucketPolicy` reads it back, `404 NoSuchBucketPolicy` when there is none, and `DeleteBucketPolicy` removes it; `PutPublicAccessBlock`, `GetPublicAccessBlock` (`404 NoSuchPublicAccessBlockConfiguration` for none) and `DeletePublicAccessBlock` keep, read and remove its four switches. The audit log names the key for each `bucket.create`, `bucket.delete`, `bucket.tag`, `bucket.untag`, `bucket.policy` and `bucket.public_access_block`.

**A bucket's name** is AWS's, without dots (3 to 63 lower-case letters, digits and hyphens), and unique across FF, as on AWS: whoever has `photos`, nobody else may, until it is deleted. In the store it is a name of FF's, `ff-` and 24 characters, which says nothing of whose it is. The plan sets how many an account has (five on the Starter plan), what they hold together (5 GB), the requests a second (100) and the largest file in one `PutObject` (5 GB; a multipart upload sends more). `GET /buckets` and `GET /buckets/<name>` show them, a bucket's own answer with its tags; `POST /buckets` takes its tags too (`{"name": "photos", "tags": {"team": "shop"}}`), as `CreateBucket` does, and `PATCH /buckets/<name>` replaces them all (`{"tags": {}}` removing them), as `PutBucketTagging` does; `DELETE /buckets/<name>` deletes an empty one, as S3 does, and `?force=true` deletes its files first, and the uploads under way.

**An access key** (`POST /storage-keys`) is an ID like AWS's, `AKFF` and 16 characters, and a secret of 40, in that answer only: FF keeps it sealed, as the front door needs it to check signatures. It has a `name`, as an IAM user has, 1 to 64 letters, digits and `+=,.@_-`, once among the account's working keys (its ID when none is given). Naming nothing, it reaches all the account's buckets, queues and topics and its mail, and no function; naming `buckets`, `queues`, `topics` or `functions`, those alone ("Queues, as Amazon SQS", below), read-write or, with `readOnly`, reading and listing only. `functions` names the account's functions, or `["*"]` for all of them, at one `functionAccess`, as IAM groups Lambda's actions: `read` (its List and Read actions), `invoke` (those, and `InvokeFunction`, and so its `AWS_IAM` URL: "A web address for a function", above) or `write` (every operation); a function's own key may invoke every function of its account, and change none; a key made before reaches none, and a key stays as it was made: another reach is another key. An account has as many as its plan's `accessKeys`, 10 on the Starter plan; `DELETE /storage-keys/<id>` revokes one, at once. Only owners see, make and revoke them; an API key makes one that reaches functions only with the scope of its level, `functions:read`, `functions:invoke` or `functions:write`; owners and developers make and delete buckets; every member lists them. An API key needs `storage:read` and `storage:write`. The audit log names each `bucket.create`, `bucket.delete`, `storage_key.create` and `storage_key.delete`.

**In the console,** owners have an Access keys page, under the account in the menu, which the Buckets and Queues pages link to: each key with its name and ID, what it reaches in words ("Buckets photos, read-only; functions thumbnails, to invoke"), when it was last used and made, and its revocation; and a new key's form, its name, its buckets, queues and topics (every one and the mail, or those picked, read-only or not) and its functions (none, all the account's, or those picked, at a level), saying what the key will reach before it is made. A key naming functions names its buckets, queues and topics too, or none, so "every bucket, queue and topic" goes with no function. A key just made shows its secret once, with its variables and a command to try it with; at the plan's limit the form gives way to a note to revoke one first. Developers and viewers see that only owners make keys.

**With `ff`,** `ff keys create` makes one: `--name`, `--bucket` and `--queue` again for each, `--read-only`, and `--function` again for each, or `'*'` alone, with `--function-access read`, `invoke` (when none is said) or `write`; `ff` holds each to the API's rules before it calls, and prints the key's variables. `ff keys list` lists them with their names and what each reaches, `ff keys revoke <ID or name> [--yes]` revokes one, and `ff buckets keys` is another name for all three, for the scripts written before. FF's operators see an account's keys on its page in the admin app (`GET /admin/accounts/<id>`'s `accessKeys`), each with its name, ID, what it reaches and when it was last used and made, never a secret.

**Every request is checked the same way:** the key's account must be active and its storage on, or the front door answers `AccountProblem`, saying why; past the plan's requests a second, `SlowDown`; out of credit, uploads wait for credit, while reading and deleting go on. A closed account's buckets are emptied and deleted with the rest of its data, at its data deletion date, and its keys revoked.

**Measured every hour, billed by what they hold and by their requests:** each bucket's listing is measured once an hour, its objects' sizes summed and counted (`bucket_samples`), and each hour of it is rated from that and from its requests by S3's two classes, PUT, COPY, POST and LIST, then GET and the others, deletes free. The price book has a price per GB-month, the same however much is stored, and one for each class of request; none of it is free. `GET /usage` lists each bucket's month (its GB-months, what it held last, each class's requests, its estimated cost, and the bytes its requests sent out and brought in, `bytesDownloaded` and `bytesUploaded`, counted, not billed, as decision 12 has it), its CSV a line each, and the month's statement a table of them; the console's Usage page and `ff usage` show what each sent out. The plan's storage, 5 GB on the Starter plan, counts the account's buckets together: its owners are told at 80% and at 100%, and from 100% uploads answer `AccountProblem`, saying why, until the buckets hold less; reading and deleting go on, and once files are deleted, uploads go in again within a minute.

**Metrics and alarms, as CloudWatch has S3's:** `GET /buckets/<name>/metrics?period=60|300|3600` gives `BucketSizeBytes` and `NumberOfObjects` (their `Average`: each period of an hour carries that hour's measure, `null` in an hour not measured) and the requests, each period's `Sum`: `AllRequests`, `GetRequests`, `PutRequests`, `4xxErrors`, `5xxErrors`, `BytesDownloaded` and `BytesUploaded`, from the front door's counts by the minute. An alarm watches any of them with `bucketName` (`POST /alarms`), as CloudWatch's alarms on S3 name a `BucketName`, and goes with its bucket. The admin app's account page lists the account's buckets, their names in the store, what each held at its last measure, and how full they are together.

**A function reaches its account's buckets with no setting at all,** as on AWS Lambda with a role: `new S3Client({})` and `boto3.client("s3")` work as they are. Its pods get a key of its own in their environment, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, with `AWS_REGION`, `AWS_DEFAULT_REGION` and `AWS_ENDPOINT_URL_S3`, the front door's address inside the cluster: an IP address, where AWS's SDKs go path-style by themselves. The key is made at the function's first deploy (an older function gets its own the next time an update rolls it out), reaches every bucket of the account, read-write, is checked as any key is, and is revoked when the function is deleted; it is neither listed with the account's own keys nor counted against them. It lasts 12 hours, as a role's session can: past half its life the backend gives the function a new one, its pods replaced one at a time, each new pod ready before an old one goes, so that no call is lost, and revokes the old key once no pod holds it; a function scaled to zero starts on a fresh key. The backend looks for the keys due every minute (`FF_KEY_RENEWAL_INTERVAL_SECONDS`). A key past its end is refused in its service's words, which AWS's SDKs show as they are: S3's and SQS's `ExpiredToken`, SES's `ExpiredTokenException`, a URL's `403 Forbidden: The security token included in the request is expired.` A key copied out of a function stops working within 12 hours. A function's key from before keys had an end is replaced at the renewal's first turn after the backend's upgrade, a function scaled to zero too, its pods' template rewritten with none started, and revoked at the next. FF sets these names, so a function's variables can't, `AWS_ENDPOINT_URL_S3` included. The SDK isn't in the runtimes' images: name `@aws-sdk/client-s3`, or `boto3`, in the function's package ([Node.js](../runtimes/nodejs/README.md#buckets-with-awss-sdk), [Python](../runtimes/python/README.md#buckets-with-boto3)). The backend gives functions keys only when it knows where they reach the front door: `FF_STORAGE_FUNCTION_ENDPOINT`, and `FF_STORAGE_FUNCTION_CIDRS`, the addresses their NetworkPolicy opens on its port. With the development cluster, this machine as its pods see it, the gateway of its Docker network (`BE/.env.example` says how to find it):

```bash
FF_STORAGE_FUNCTION_ENDPOINT=http://172.18.0.1:3002
FF_STORAGE_FUNCTION_CIDRS=172.18.0.1/32
```

In production the backend runs in the cluster, and functions reach its pods through the Service `ff-storage`, at a fixed address, `10.43.0.251` ([deploy/k8s/README.md](../deploy/k8s/README.md), "Buckets from functions").

**One service at a time to AWS:** a function's `awsEndpoints` lists the services FF gives it the endpoint of, `s3`, `sqs`, `sesv2`, `lambda` and `sns`, every one unless it says otherwise. One left out (`PUT /functions/<id>` with `{"awsEndpoints": ["sqs", "sesv2", "lambda", "sns"]}`) loses its variable, here `AWS_ENDPOINT_URL_S3`, at the rollout the change makes, so that the function can reach AWS's S3 while FF still serves the others, as a move to AWS goes. The function keeps FF's key and region for those, so its code gives the client of the service at AWS an AWS key of its own, kept as a secret, and AWS's region: `new S3Client({ region: 'eu-west-3', credentials: { accessKeyId: process.env.S3_KEY_ID, secretAccessKey: process.env.S3_SECRET } })`, or `boto3.client("s3", region_name="eu-west-3", aws_access_key_id=..., aws_secret_access_key=...)`. FF's names stay FF's, so a variable can't set the endpoint left out either.

**What each key uses:** the S3 front door, the SQS endpoint and the SES endpoint note, once a day, which bucket, queue or e-mail identity each key reached and by which of the service's operations (`GetObject`, `SendMessage`, `SendEmail`), with the first and the last day it did, a function's keys under the function. The export to AWS, `ff export`, makes each function's IAM role of these, allowing what the function used alone: SAM's policy templates where it did what one is for, each on its one bucket or queue, such as `SQSSendMessagePolicy` for a queue it sends to, which can't read it, and statements for the rest; a closed account's go with its data.

**Backups and the way out:** no bucket is copied to the second site (decision 11). The store's own redundancy keeps the files through a failed disk, as S3's does, but not through a file deleted or replaced by mistake, since FF keeps no versions of them, nor through the loss of the store. Keep your own copy of the files that matter: `aws s3 sync s3://photos ./photos`, with one of the account's keys in the environment, which is what the first half of [`cli/templates/export/data/s3-sync.sh`](../cli/templates/export/data/s3-sync.sh) does. To move a bucket to AWS S3, the same script then copies that folder to a bucket on S3 with the AWS CLI's own settings, FF's variables dropped first; run again, it copies only what changed, and `--delete-gone` deletes what FF no longer has. `ff export` puts it in its kit, `data/s3-sync.sh`. Then point the code at S3 (on AWS Lambda, a role and no endpoint) and delete the bucket on FF. In French: [Fichiers dans des compartiments](fr/compartiments.md).

```bash
eval "$(ff keys create --read-only | grep '^export ')"
cli/templates/export/data/s3-sync.sh photos my-photos-on-s3     # my-photos-on-s3 made on S3 first
```

### Background work

Work that runs later, as AWS runs it ([ADR 0010](adr/0010-queue.md)). All of it waits in one table of FF's own PostgreSQL until it is handled: through retries, and whatever backend stops.

| Work | On AWS | On FF |
|---|---|---|
| A call that doesn't wait for its answer, retried when it fails | Lambda's asynchronous invoke, its retries, `EventInvokeConfig` and destinations | "Call a function without waiting", below |
| Messages sent from anywhere, kept until read | Amazon SQS's standard queues, through AWS's SDKs and CLI | "Queues, as Amazon SQS", below |
| A function that reads a queue in batches | Lambda's event source mappings for SQS | "A function reading a queue", below |
| A function that runs when a file lands, or a queue that hears of it | S3's event notifications | "A bucket's notifications, as S3's", below |
| A function at set times | EventBridge's schedules, as SAM's `Schedule` event declares one | "Run a function on a schedule", above |

**Which one:**

1. Work that one call starts and nobody waits for, such as an e-mail after a sign-up: call the function without waiting. Recommended for most apps' first background job: nothing to create.
2. Work that many senders make, or that code outside FF sends (a phone app, a server elsewhere), or that should go at its own pace: a queue, which a function reads.
3. Work that follows a file: the bucket's notification, to a function or to a queue.
4. Work at set times: a schedule.

**What they share:**

- **At least once.** A call or a message waits in FF's database until it is handled, and comes back when an attempt fails or a backend stops during it. So code should do its work once per request ID (`context.awsRequestId`) or message ID: a repeat then changes nothing.
- **Retries, then a place for what failed.** A call that doesn't wait is retried twice, as Lambda retries it, then goes to its function's `onFailure` destination when it names one, a function, a queue or a topic; a queue's message comes back after its visibility timeout, and moves to the queue's dead-letter queue past `maxReceiveCount`. An alarm on a dead-letter queue's `ApproximateNumberOfMessagesVisible` says that something failed for good.
- **One room for what waits.** The plan's `queueStorageMb` (100 MB on the Starter plan) holds an account's queues' messages and its calls waiting, together; past it, a send answers `OverLimit`, and a call that doesn't wait 429, until some are handled.
- **Billed as AWS bills them.** Each attempt is a call, billed as any call; a queue's requests as SQS bills them. What waits isn't billed.
- **Watched as CloudWatch watches them:** Lambda's metrics for the calls that don't wait, SQS's for queues, and alarms on both.

**What differs from AWS, today:**

- FIFO queues need a plan whose `fifoQueues` is above 0: a new installation's plans have none until its operator gives some, in the admin app. On a standard queue, a message's group (`MessageGroupId`), which SQS takes there too, is kept and given back, and does nothing else: FF doesn't order the queue by it, and doesn't share receives fairly between groups, as SQS's fair queues do.
- A FIFO queue or topic is the destination of no bucket's events and of none of a function's, as on AWS: both send without a group.
- A bucket's event is sent at most once: a backend that stops between the store's answer and the event's write loses it, where S3 promises at least once.
- Every backend reads every mapping, so with two backends a queue's batches may be twice as many at once.
- Destinations and notifications reach a function, a queue or a topic: EventBridge comes later.

**The way out:** the export kit's [`data/sqs.md`](../cli/templates/export/data/sqs.md) says how queues, mappings, a function's settings for these calls and a bucket's notifications become their AWS resources, and how to empty what waits before the move.

**Call a function without waiting.** As AWS Lambda's asynchronous invoke: the invocation type `Event`, in the header `X-Amz-Invocation-Type` or as `invocationType` in the body, keeps the call and answers at once, 202, with its request ID, the answer's `x-ff-request-id` too; FF runs it within seconds:

```bash
curl -s -X POST "$FF/functions/$ID/invoke" -H 'content-type: application/json' -H 'X-Amz-Invocation-Type: Event' \
  -d '{"input": {"name": "Tunis"}}' -w ' %{http_code}\n'
# {"requestId":"5f0c2b9e-…"} 202
curl -s "$FF/functions/$ID/invocations?limit=3" | jq -c '.invocations[] | {requestId, attempt, source, status}'
# {"requestId":"5f0c2b9e-…","attempt":1,"source":"async","status":"COMPLETED"}
```

- **Retried as Lambda retries it.** A failure of the function (it threw, timed out, or couldn't load) is retried a minute after, and a second one two minutes after; after the third attempt the call is dropped, which the backend's log says. A call that found no free instance, or that FF couldn't make (the function not `ACTIVE`, the account suspended or out of credit), is tried again after 1, 2, 4… seconds, up to five minutes apart, until it is six hours old. Each attempt is a call of its own in the history, its `source` `async` and its `attempt`, under the request ID, which its log lines name; each has its usage record, and is billed as any call. The waiting isn't.
- **A version or an alias**, the call's `qualifier`, runs each attempt, as it would a call that waits: an alias's share is drawn again for each, and a version runs whatever `$LATEST`'s state. The record a destination gets names it: the function's ARN in `requestContext` qualified by it (`…:function:orders:live`, `…:$LATEST` for none), and `responseContext`'s `executedVersion` the version the last attempt ran. A call whose version or alias is deleted before its attempt is dropped, without a record, as one whose function is.
- **At least once.** The call waits in FF's database until it ends ([ADR 0010](adr/0010-queue.md)). Two backends never run an attempt at once; one stopped during an attempt leaves the call to come back when its lease ends (twice the longest timeout of the function and its versions, the cold start's limit and a minute), and that attempt counts as failed. A function may so see a call twice: as on Lambda, it should do its work once per request ID (`context.awsRequestId`).
- **Limits.** The event is at most 1 MB as JSON, Lambda's limit for asynchronous calls (413 past it). The calls waiting count against the plan's room for messages (100 MB on the Starter plan, its queues' messages with them): past it, 429 until some have run. The plan's invocations per second count each call when it comes, not its attempts.
- **`DryRun`** only checks that the call could be made, the function, the version or alias it names, and the input's size, and answers 204: nothing runs.
- **A function's own settings**, as Lambda's `EventInvokeConfig`: its retries (0 to 2), how long a call is kept (60 s to 6 hours), and destinations, another function of the account by its ARN or its name (kept as its ARN), a version or an alias of it by its qualified ARN (`…:function:failed-orders:live`) or its name (`failed-orders:live`), which gets Lambda's record of each call as an asynchronous call of its own, the version or the alias named running it, or a queue of the account by its ARN (`arn:aws:sqs:tn-tunis-1:<account>:<queue>`, "Queues, as Amazon SQS", below), which gets it as a message's body, as Lambda sends one to SQS, or a topic of the account by its ARN (`arn:aws:sns:tn-tunis-1:<account>:<topic>`), to which it is published as a message, for the topic's subscribers: `onSuccess` once a call succeeded, `onFailure` once its retries are used up or it is too old. The record is Lambda's: `requestContext` (the request ID, the function's ARN, the `condition`, `Success`, `RetriesExhausted` or `EventAgeExceeded`, and how many attempts were made), `requestPayload`, the event, and the last attempt's `responseContext` and `responsePayload`, the function's answer or its error. A call that aged out before any attempt ran has no response in it. A `PUT` replaces the settings whole, what it leaves out back to Lambda's default; `GET` answers 404 for a function without any, and `DELETE` removes them. A destination must be there when it is set, the version or the alias its ARN names too; one deleted since gets nothing, which the backend's log says. A FIFO queue or topic is refused, as on Lambda. In the console, the Invocations tab's "Calls that don't wait" panel shows them and changes them, or goes back to Lambda's defaults; with `ff`, `ff async-config <name>` shows them, `--retries`, `--max-age 30m`, `--on-success` and `--on-failure` (a function's name, an alias after a colon: `failed-orders:live`), and `--no-on-success` or `--no-on-failure`, change what they name and keep the rest, and `--reset` goes back to Lambda's defaults.

  ```bash
  curl -s -X PUT "$FF/functions/$ID/event-invoke-config" -H 'content-type: application/json' \
    -d "{\"maximumRetryAttempts\": 0, \"destinationConfig\": {\"onFailure\": {\"destination\": \"arn:aws:lambda:tn-tunis-1:$ACCOUNT:function:failed-orders\"}}}" | jq -c
  ```
- **A dead-letter queue, as Lambda's `DeadLetterConfig`,** set through Lambda's endpoint ("Functions through Lambda's API", below): a queue or a standard topic of the account, which gets each call that failed for good, its retries used up or too old, beside the `onFailure` destination's record, as Lambda sends one: the event as it was sent, as the message's body (or the message published), with the message attributes `RequestID`, `ErrorCode`, the last attempt's status (200 when the function threw), and `ErrorMessage`, the first kilobyte of its error; a call that aged out before any attempt has its `RequestID` alone. The function's versions and aliases follow it. A message its queue or its topic can't take (gone since, over its largest message, the plan's room full) is lost, which the backend's log says. FF's API leaves it as it is, and shows it in `GET /functions/<id>` as `deadLetterTargetArn`.

  ```bash
  aws lambda update-function-configuration --function-name orders --dead-letter-config "TargetArn=arn:aws:sqs:tn-tunis-1:$ACCOUNT:orders-dlq"
  aws lambda update-function-configuration --function-name orders --dead-letter-config '{"TargetArn": ""}'   # none again
  ```
- **The worker:** as soon as a call is kept, PostgreSQL tells every backend (`NOTIFY`), and each claims the calls due, at most ten running at once (`FF_ASYNC_CONCURRENCY`); every 5 s too (`FF_ASYNC_INTERVAL_SECONDS`; 0 for a backend that runs none), for the retries come due and the calls a stopped backend left. A record that can't go to its destination (gone since, over what it takes, or the account's messages at the plan's limit) is said in the server log, and its call ends all the same.
- **Its metrics, as Lambda's:** `GET /functions/<id>/metrics`, and the account's `GET /metrics`, give `AsyncEventsReceived` (the calls kept), `AsyncEventAge` (how long a call waited until each attempt, its `Average` and `Maximum` in ms, `null` in a period without an attempt), `AsyncEventsDropped` (the calls that ended without the function succeeding, past their retries or their age, whether their record went to a destination or not, or whose version or alias was deleted) and `DestinationDeliveryFailures` (records a destination didn't take), each backend counting them a minute at a time. Alarms watch them as they watch `Errors`. In the console, the Invocations tab's "Calls that don't wait" panel says the last day's in a line; `ff metrics` ends its totals with the calls kept and dropped, and the records their destination didn't take.
- **In the console**, a function's Invocations tab invokes without waiting when "Don't wait for the answer" is ticked: it says the call's request ID, and its attempts join the history, each "asynchronously, attempt n", linked to its request's log lines. **With `ff`**, `ff invoke <name> --async` prints the request ID at once (`--raw`: the ID alone), `ff history <name>` lists the attempts, and `--dry-run` only checks.

### Queues, as Amazon SQS

Queues come as Amazon SQS gives them, standard ([ADR 0010](adr/0010-queue.md)) and FIFO ([ADR 0021](adr/0021-fifo-queues-and-topics.md)): AWS's SDKs and CLI work with only their endpoint changed. The backend answers their requests on a port of its own, `FF_SQS_PORT` (3003), at `FF_SQS_BASE` (`http://localhost:3003`). A queue's URL is `<FF_SQS_BASE>/<account>/<queue>`, and its ARN `arn:aws:sqs:tn-tunis-1:<account>:<queue>`. The endpoint:
- speaks SQS's JSON protocol, as AWS's SDKs and CLI do since November 2023, and the older one, Query, a form answered in XML, as those before it do (boto3 up to 1.28.80), each request signed with AWS Signature Version 4 for the service `sqs` by one of the account's access keys, the same keys as buckets' ("An access key", above): a read-write key does everything, a read-only one lists queues, reads their attributes and tags, and receives;
- serves `CreateQueue`, `GetQueueUrl`, `ListQueues`, `GetQueueAttributes`, `SetQueueAttributes`, `DeleteQueue`, `PurgeQueue`, `SendMessage` and `SendMessageBatch`, `ReceiveMessage` with long polling, `DeleteMessage` and `DeleteMessageBatch`, `ChangeMessageVisibility` and `ChangeMessageVisibilityBatch`, and a queue's tags, `TagQueue`, `UntagQueue`, `ListQueueTags` and `CreateQueue`'s `tags`, 50 a queue by AWS's rules, as for a function's (a tag AWS would refuse answers `InvalidParameterValue`), each change in the audit log (`queue.tag`, `queue.untag`) under the key; `AddPermission` and `RemovePermission`, each a statement of the queue's policy by its label (`queue.add_permission`, `queue.remove_permission`); `StartMessageMoveTask`, `ListMessageMoveTasks` and `CancelMessageMoveTask` (`queue.start_move_task`, `queue.cancel_move_task`); anything else answers `UnsupportedOperation`, and KMS keys are refused, saying why;
- takes SQS's attributes, with SQS's defaults and ranges: `VisibilityTimeout` (30 s, up to 12 hours), `MessageRetentionPeriod` (4 days, from a minute to 14 days), `DelaySeconds` (up to 15 minutes), `ReceiveMessageWaitTimeSeconds` (up to 20 s), `MaximumMessageSize` (1 MiB at most), and a `RedrivePolicy`: another queue of the account, the dead-letter queue, takes a message once it has been received `maxReceiveCount` times, which keeps the ARN of the queue it came from, `DeadLetterQueueSourceArn`, and its receive count; a `RedriveAllowPolicy` on that queue says which others may use it (`denyAll`, or `byQueue` with up to ten ARNs; any of the account without one), checked when their `RedrivePolicy` is set, and `ListDeadLetterSourceQueues`, `GET /queues/<name>/sources` in FF's API, lists those that do; its messages go back with `StartMessageMoveTask`, each to the queue it came from or all to the one given, as new messages, as fast as they go or at the rate asked, 1 to 500 a second, which `ListMessageMoveTasks` follows and `CancelMessageMoveTask` stops (`/queues/<name>/redrive` in FF's API; a message that was in a dead-letter queue before FF kept its source needs a destination given); a message carries up to a hundred attributes of its own; and a `Policy`, a JSON document with a `Statement`, 20 KB at most, given back as it was sent and removed by an empty value: FF keeps it for the move to AWS, without effect, as an access key of the account says what it reaches, and no policy lets another account in;
- makes a FIFO queue when its name ends with `.fifo` and `FifoQueue` is `true`, within the plan's `fifoQueues` (FF's API goes by the name alone): each message has a group, and a group's messages are received in the order they were sent, a group with a message received and hidden giving no other until it is deleted or its time is over; a message sent again under its deduplication ID within five minutes, its body's SHA-256 with `ContentBasedDeduplication`, is answered as the first was and not kept, in the whole queue or in each group by `DeduplicationScope`; each is answered with its `SequenceNumber`, text of twenty digits, more than a JavaScript number holds exactly; a receive asked again under its `ReceiveRequestAttemptId` gives the same messages under the same handles; a receipt past its visibility timeout deletes nothing; a delay is the queue's, never one message's; its dead-letter queue is a FIFO queue, as a standard queue's is a standard one, and a message that goes there, or back, keeps its group and comes behind what the group has there, its deduplication ID its own message ID from then, while the group it left goes on; and `FifoThroughputLimit` is kept without effect, as the plan's requests a second are the account's;
- answers SQS's errors (`QueueDoesNotExist`, `InvalidParameterValue`, `AccessDenied`, `OverLimit`, …) by both their names, the body's `__type` and the `x-amzn-query-error` header, and gives the MD5 sums of each message's body and attributes that AWS's SDKs check.

With one of the account's keys in the environment (as above), and only the endpoint given:

```bash
export AWS_ENDPOINT_URL_SQS=http://localhost:3003
aws sqs create-queue --queue-name orders                  # its URL: http://localhost:3003/<account>/orders
queue="$(aws sqs get-queue-url --queue-name orders --query QueueUrl --output text)"
aws sqs send-message --queue-url "$queue" --message-body '{"item": "harissa", "quantity": 2}'
aws sqs receive-message --queue-url "$queue" --wait-time-seconds 10   # then delete-message with its ReceiptHandle
```

**In FF's API too,** beside the endpoint, the same queues the same way, as SQS's own operations run there: `GET /queues` lists the account's, each with its URL, ARN, attributes and messages counted (`available`, `inFlight`, `delayed`); `POST /queues` makes one (`{"name": "orders", "visibilityTimeout": 60, "tags": {"team": "shop"}}`, SQS's attributes by their names, its tags as CreateQueue's; a name the account has, 409); `GET` (with its tags), `PATCH` (what is given changes; `"redrivePolicy": null` removes it, `policy` is SQS's policy as a JSON object, `null` for none; `tags` replace them all, `{}` removing them) and `DELETE /queues/<name>`; `POST /queues/<name>/purge`. To debug a queue, `POST /queues/<name>/messages` sends a message (`{"body": "…", "attributes": {"item": {"dataType": "String", "stringValue": "harissa"}}, "messageGroupId": "customer-42"}`, the last two if it has them), `POST /queues/<name>/receive` receives up to ten (`maxMessages`, `visibilityTimeout`, `waitTimeSeconds`), each hidden and counted as any receive, and `DELETE /queues/<name>/messages/<receiptHandle>` deletes one. Every member lists them; owners and developers change them; an API key needs `queues:read` and `queues:write`. The audit log names each `queue.create`, `queue.update`, `queue.purge` and `queue.delete`, whichever way it came, an SDK's under its access key.

**In the console,** the Queues page lists the account's queues, each with its messages (waiting, in flight, delayed) and what they hold, and makes one, standard or, where the plan has FIFO queues, FIFO; a queue's page has its URL, ARN and endpoint, the AWS CLI's commands for it, its attributes, which owners and developers change there, a dead-letter queue and the policy FF keeps without effect among them, and, to debug it, sending a message, receiving up to ten (each received as by any receive: hidden for the visibility timeout, its receive counted) and deleting those received, a purge and the queue's deletion. A FIFO queue's page counts its groups, those with a message in flight apart, and its message box takes a group and a deduplication ID. The access keys that reach them are made on the Access keys page, as buckets' are, and a key just made comes with its variables, `AWS_ENDPOINT_URL_SQS` among them. A function's "Calls that don't wait" offer the account's queues as destinations.

**With `ff`,** `ff queues create orders` makes one, with SQS's attributes as flags (`--visibility-timeout 1m`, `--retention 4d`, `--delay 5s`, `--receive-wait 20s`, `--max-message-size 262144`), each duration checked against SQS's range before any call, and a dead-letter queue by its name (`--dead-letter-queue orders-dlq --max-receive-count 3`); `ff queues list` and `ff queues get orders` give the messages, the URL, ARN and endpoint, and the attributes in words; `ff queues set orders …` changes those given, `--no-dead-letter-queue` removing it. `ff queues create orders --fifo` makes the FIFO queue `orders.fifo`, with `--content-based-deduplication` and `--deduplication-scope message-group` if you want them; its messages are sent with `--group`, and `--deduplication-id` unless their body says what a repeat is. To debug a queue, `ff queues send orders '{"item": "harissa"}' [--attribute item=harissa] [--group customer-42] [--delay 30s]` (`-` reads the body from stdin, `@file` from a file), `ff queues receive orders [--max 10] [--wait 20s] [--delete]`, which prints each message's receipt handle, and `ff queues delete-message orders <receipt handle>`. `ff queues redrive orders-dlq` sends a dead-letter queue's messages back, each to the queue it came from, or all to one (`--to orders-again`), at a rate if you give one (`--rate 10`, messages a second); `--status` shows its last moves, how far each is or why it failed, and `--cancel` stops the one that runs. `ff queues purge` and `ff queues delete` ask first, a script saying `--yes`. `ff keys create --queue orders` makes a key for that queue alone, and prints its variables. `ff queues metrics orders [--period 300] [--since 6h]` prints its metrics, a row per period: the most messages waiting and in flight, the oldest message's age, the messages sent, received and deleted, and the receives that found none; then the window's totals.

**An access key may name the queues it reaches** (`POST /storage-keys` with `"queues": ["orders"]`), as it names buckets: a key that names nothing reaches all the account's buckets and queues; one that names some reaches those alone, so that a key naming buckets alone reaches no queue, and one naming queues alone no bucket. A queue it doesn't name answers `AccessDenied`, and `ListQueues` lists the ones it names. It names topics the same way, `"topics": ["orders"]`: one it doesn't name answers `AuthorizationError`, and to subscribe a queue it needs both, the topic and the queue.

**Metrics and alarms, as CloudWatch has SQS's:** `GET /queues/<name>/metrics?period=60|300|3600` gives what the queue holds, sampled every minute: `ApproximateNumberOfMessagesVisible`, `ApproximateNumberOfMessagesNotVisible` and `ApproximateNumberOfMessagesDelayed` (each period's `Maximum` and `Average` over its minutes) and `ApproximateAgeOfOldestMessage` (its `Maximum`, in seconds), a minute that found the queue empty counting 0; and from its requests' counts, each period's `Sum`: `NumberOfMessagesSent`, `NumberOfMessagesReceived` (a function's batches among them), `NumberOfMessagesDeleted` and `NumberOfEmptyReceives`; and `SentMessageSize`'s `Average` and `Maximum`, `null` in a period without a message sent. A FIFO queue has two more, 0 for a standard queue: `ApproximateNumberOfGroupsWithInflightMessages`, its groups with a message received and not deleted yet, whose other messages wait, sampled as the messages are, and `NumberOfDeduplicatedSentMessages`, the messages sent that repeated one and weren't kept, which `NumberOfMessagesSent` leaves out; an alarm on either names a FIFO queue. An alarm watches any of them with `queueName` (`POST /alarms`), as CloudWatch's alarms on SQS name a `QueueName`, and goes with its queue: a dead-letter queue's `ApproximateNumberOfMessagesVisible` `Maximum` above 0 is the alarm one keeps on it; the console's Alarms page offers the account's queues. A queue's page in the console shows its last hours with any activity, an hour a row (the most messages waiting and in flight, the oldest message's age, the messages sent, received and deleted), and its alarms with their states, "Add one" opening the Alarms page's form on it. Every backend samples each queue holding a message once a minute (`queue_samples`); a minute sampled twice keeps its first.

**At least once, as SQS's standard queues:** a message received is hidden for the visibility timeout, then comes back for another receive unless it was deleted with the receipt handle of its last receive (an older handle deletes nothing, without an error, as SQS's documentation says); two receives never hold one message at once. A long poll answers as soon as a message comes, PostgreSQL telling every backend of each message written to a queue; a message past its retention is deleted, received or not. The messages are in FF's own database, one table for every queue's ([ADR 0010](adr/0010-queue.md)), so its backups keep them.

**Every request is checked as buckets' are:** the key's account must be active and its databases, buckets, queues and topics on, or `AccessDenied` says why; past the plan's queue requests a second (100 on the Starter plan), `RequestThrottled`; out of credit, sending waits for credit, while receiving and deleting go on. The plan sets how many queues an account has (10 on the Starter plan) and what their messages hold together (100 MB), its functions' calls that don't wait among them: past it, sending answers `OverLimit` until some are deleted.

**Billed as SQS bills them** (decision 27): each request that names a queue of the account counts, whichever way it came (the SQS endpoint, FF's API, the console or `ff`), each 64 KB of the messages it carries a request, one at least: a `SendMessageBatch` of 256 KB is 4, as on SQS. A refusal counts once its queue was found; `ListQueues`, which names none, doesn't, nor do the console's pages, which read queues without SQS's operations. A function reading a queue counts each batch as the request that would have received it, each 64 KB of it one; its receives that find nothing, and the deletes after its call, aren't billed, where AWS bills its pollers' (§9 of the step-3 plan). FF's own messages to a queue, a bucket's events and a function's records for its destinations, count as the requests S3 and Lambda make to SQS. Each backend counts them a minute at a time, with the messages sent, received and deleted (`queue_request_counts`), and each hour of a queue is rated from them. The price book has the queues' price in TND, by the million requests, the same however many the month has, and none of them free. `GET /usage` lists each queue's month (its requests, the messages sent and received, its estimated cost), its CSV a line each, the requests in its `requests` column, and the month's statement a table of them; so do the console's Usage page and `ff usage`. Those prices are in the book from the first hour of the month after the migration `QueueBilling` runs: the books before price queues at nothing.

**A function reaches its account's queues with no setting at all,** as on AWS Lambda with a role: `new SQSClient({})` and `boto3.client("sqs")` work as they are. With the function's own key ("A function reaches its account's buckets", above), its pods get `AWS_ENDPOINT_URL_SQS`, the endpoint's address inside the cluster, which a function's variables can't set. A queue's URL is answered under the endpoint its caller reached: in a function, `GetQueueUrl` by the queue's name gives one under that address. AWS's SDK for JavaScript sends a queue's requests to the host of the URL it is given, so a URL from outside (`http://localhost:3003/…`, `https://sqs.<domain>/…`) works in a function only with `new SQSClient({ useQueueUrlAsEndpoint: false })`; boto3 and the AWS CLI keep to their endpoint whatever the URL's host, FF reading a queue's URL by its path. The backend gives functions the endpoint when it knows where they reach it: `FF_SQS_FUNCTION_ENDPOINT`, and `FF_SQS_FUNCTION_CIDRS`, the addresses their NetworkPolicy opens on its port; with the development cluster, the same gateway as buckets':

```bash
FF_SQS_FUNCTION_ENDPOINT=http://172.18.0.1:3003
FF_SQS_FUNCTION_CIDRS=172.18.0.1/32
```

A function deployed before the endpoint was given gets it at its next update. In production, functions reach it through the Service `ff-storage` too, at `10.43.0.251:3003` ([deploy/k8s/README.md](../deploy/k8s/README.md), "Queues from functions"), and customers at `https://sqs.<domain>`, behind the edge.

### A function reading a queue, as Lambda's event source mappings

A function may read a queue of its account, as AWS Lambda's event source mapping for SQS: FF receives the queue's messages in batches and calls the function with SQS's event, `{"Records": [...]}`, each record as Lambda gives it (`messageId`, `receiptHandle`, `body`, `attributes` with `ApproximateReceiveCount`, `SentTimestamp`, `SenderId` and `ApproximateFirstReceiveTimestamp`, and `MessageGroupId` for a message sent with one, `messageAttributes`, `md5OfBody`, `eventSource: "aws:sqs"`, `eventSourceARN`, `awsRegion`). A handler written for Lambda reads it as it is.

```bash
curl -s -X POST "$FF/functions/$ID/event-sources" -H 'content-type: application/json' \
  -d '{"eventSourceArn": "arn:aws:sqs:tn-tunis-1:<account>:orders", "batchSize": 10, "maximumBatchingWindowInSeconds": 2, "functionResponseTypes": ["ReportBatchItemFailures"]}'
```

- **A batch:** up to `batchSize` messages (10 unless said, up to 10,000; over 10, a window is needed, as on Lambda), gathered for up to `maximumBatchingWindowInSeconds` (0 unless said, up to 300: with none, a call takes what one receive gives), and never more than an event of 6 MB, the limit of a call; a message that would pass it begins the next batch. A message comes as soon as it is written, PostgreSQL telling FF, as a long poll does.
- **A call that succeeds deletes its batch;** one that fails, times out or is throttled deletes nothing, and its messages come back after the queue's visibility timeout, each receive counted, so that the queue's dead-letter queue takes a message received `maxReceiveCount` times, as SQS's redrive policy says. With `functionResponseTypes: ["ReportBatchItemFailures"]`, the answer `{"batchItemFailures": [{"itemIdentifier": "<messageId>"}]}` keeps those messages alone and deletes the others; an answer that isn't one (not an object, an ID that isn't the batch's) keeps the whole batch, as Lambda does. Without it, the answer is not read.
- **Batches at once:** `scalingConfig: {"maximumConcurrency": n}` (2 to 1,000), within the function's instances, each of which serves one call; without it, as many as the function's instances.
- **Only some of its messages** with `"filterCriteria": {"filters": [{"pattern": "{\"body\": {\"status\": [\"paid\"]}}"}]}`, Lambda's `FilterCriteria`: the function gets a message when one of the filters, five at most, takes it, and **the others are deleted** from the queue without a call, as on Lambda. A pattern is one of EventBridge's, as a JSON text: values (`["paid", "sent"]`), `prefix`, `suffix`, `equals-ignore-case`, `wildcard`, `numeric`, `exists`, `anything-but`, `cidr` and `$or`. Lambda's guide lists neither `wildcard` nor `cidr`: leave them out of an application you will move to AWS. It is held against the message's record as the function would get it, `body` read as JSON when it is a JSON object or array: `{"body": {"total": [{"numeric": [">", 100]}]}}` for its keys, `{"body": ["hello"]}` for a plain text, `{"messageAttributes": {"kind": {"stringValue": ["order"]}}}` for an attribute. A message left out counts as received and deleted, and is billed as any received. To give one message to several functions, each with a filter of its own, use a topic: two functions reading one queue share its messages.
- **A version or an alias reads it** with `"qualifier": "live"` (or a version's number), as Lambda's mapping of a qualified function: each batch runs what it names, an alias's share drawn for each, and `functionArn` is qualified (`…:function:orders-worker:live`). It must be there when the mapping is made or names it; `PATCH` changes it, `$LATEST` back to the function as it is.
- **A FIFO queue's messages come in the order of each group:** while a batch is in a call, the queue gives its groups to no other batch, on any backend, so a failed message holds back its own group and no other until it comes back. A batch has 10 messages at most and no batching window, as on Lambda; each record names its `MessageGroupId`, its `MessageDeduplicationId` and its `SequenceNumber`. With `ReportBatchItemFailures`, stop at the first message that fails and name it with every one after it, as AWS's guide says and as Powertools' `SqsFifoPartialProcessor` does: FF deletes what the answer doesn't name.
- **The rules Lambda has:** the queue's visibility timeout must be at least the timeout of what reads it, the longest of an alias's versions, or a message would come back during the call that has it (`Invalid parameter: Queue visibility timeout: 30 seconds is less than Function timeout: 60 seconds`); a function reads a queue once, whatever its qualifier (409, naming the mapping that does); and a function reads as many queues as its plan allows (5 on the Starter plan).
- **Nothing is read** while the mapping is disabled (`"enabled": false`), the function isn't `ACTIVE` (a version reads whatever `$LATEST`'s state), the version or the alias it names is deleted, or the account isn't active, has its databases, buckets, queues and topics off, or has no credit: the messages wait, their receives not counted.

`GET /functions/<id>/event-sources` lists the queues a function reads; `GET /event-sources` the account's mappings, `?eventSourceArn=<queue ARN>` those reading one queue; `GET`, `PATCH` (what is given changes; `"scalingConfig": null` removes the maximum, `"filterCriteria": null` the filters) and `DELETE /event-sources/<uuid>`. Deleting the function or the queue deletes its mappings. The names are Lambda's (`uuid`, `state`, `lastModified`…); every member reads them, owners and developers change them, an API key needs `functions:read` and `functions:write`, and the audit log names each `event_source.create`, `event_source.update` and `event_source.delete`. Each call is in the function's history, its source `sqs`, and billed as any call. Every backend reads every enabled mapping, loading them again every `FF_EVENT_SOURCE_REFRESH_SECONDS` (10) and at once when it changes one: with two backends, a mapping's batches may be twice as many at once.

**In the console,** a function's Invocations tab has "Queues it reads": each queue it reads, what reads it when a version or an alias does (`Runs version 3`), how (its batches, window, how a failure is read, its concurrency, its filters) and whether it reads it; owners and developers have it read another queue of the account, by the function as it is, a version or an alias once it has one, change how, disable or enable a mapping, or remove it, the queue's messages staying. A queue's page says the functions that read it. **With `ff`,** `ff event-sources add orders orders-worker --batching-window 2s --report-batch-item-failures` has the function read the queue (`orders-worker:live`, or `--qualifier live`, an alias of it; `--batch-size`, `--max-concurrency`, `--disabled` too, each held to Lambda's range before any call, and `--filter '<pattern>'`, or `--filter @<file>`, up to five times), `ff event-sources list [--function NAME] [--queue NAME]` and `get <uuid>` show them, `update <uuid>` changes what it is given (`--qualifier`, `--enable`, `--disable`, `--no-max-concurrency`, `--no-report-batch-item-failures`, `--no-filter`), and `remove <uuid>` stops it, after asking.

### Topics, as Amazon SNS

A topic gives each message published to it to everyone subscribed: queues, functions and `https://` addresses of the account ([ADR 0021](adr/0021-fifo-queues-and-topics.md)). Topics come as Amazon SNS gives them, standard and FIFO, and AWS's SDKs and CLI work with only their endpoint changed. The backend answers them on a port of its own, `FF_SNS_PORT` (3007), at `FF_SNS_BASE` (`http://localhost:3007`). A topic's ARN is `arn:aws:sns:tn-tunis-1:<account>:<topic>`. A plan has no topics unless its limit `topics` says so: the endpoint then refuses every request of its accounts, and says why. An operator gives a plan some in the admin app, or with `PUT /admin/plans/<id>`.

With one of the account's keys in the environment, and the two endpoints given:

```bash
export AWS_ENDPOINT_URL_SNS=http://localhost:3007 AWS_ENDPOINT_URL_SQS=http://localhost:3003
topic="$(aws sns create-topic --name orders-placed --query TopicArn --output text)"
aws sns subscribe --topic-arn "$topic" --protocol sqs --notification-endpoint "arn:aws:sqs:tn-tunis-1:$ACCOUNT:orders"
aws sns publish --topic-arn "$topic" --message '{"order": 42}' --message-attributes '{"kind": {"DataType": "String", "StringValue": "new"}}'
aws sqs receive-message --queue-url "$queue" --wait-time-seconds 10   # the message, in SNS's JSON
```

The endpoint:
- speaks SNS's one protocol, Query, a form answered in XML, each request signed for the service `sns` by one of the account's access keys: a read-only one lists and reads, and publishes nothing;
- serves `CreateTopic`, `DeleteTopic`, `ListTopics`, `GetTopicAttributes` and `SetTopicAttributes`, `Subscribe`, `ConfirmSubscription`, `Unsubscribe`, `GetSubscriptionAttributes` and `SetSubscriptionAttributes`, `ListSubscriptions` and `ListSubscriptionsByTopic`, `Publish` and `PublishBatch`, a topic's tags, and `AddPermission` and `RemovePermission`, statements of a policy FF keeps without effect. SNS's other operations, for telephones, apps and data protection, are refused by their names;
- takes a message of 256 KB at most, its attributes included, or up to 1 MiB with the topic's `MaximumMessageSize`; a subject, attributes, and with `MessageStructure` `json` a text for each protocol;
- answers SNS's errors under their names (`NotFound`, `InvalidParameter`, `AuthorizationError`, `Throttled`…).

**What each subscriber gets:**
- **A queue** gets SNS's JSON, `{"Type": "Notification", "Message": "…", "TopicArn": …}`, or with `RawMessageDelivery` the message alone, its attributes the message's own. FF's topics reach the account's queues without a policy on them, which AWS asks for.
- **A function** gets SNS's event, `Records[].Sns`, in a call that doesn't wait, with the function's own retries and destinations.
- **An `https://` address** first gets a request to confirm, and nothing else until someone follows the `SubscribeURL` in it, within two days. Then each message is a `POST` of SNS's JSON, or of the message alone. An answer of 2xx is a delivery. After 5xx, 429 or no answer, FF tries again three times, 20 seconds apart, or as the topic's or the subscription's `DeliveryPolicy` says; after any other answer, it doesn't. Only public addresses, over TLS. Each message has an `UnsubscribeURL`, which ends the subscription.

**Every delivery is written before the publish answers,** in one transaction: when `Publish` has answered, every queue has its message, and every call and every request to an address is kept until it is done.

**A subscription's settings** are SNS's: a `FilterPolicy`, `{"kind": ["new"]}`, held against the message's attributes, or against its body with `FilterPolicyScope` `MessageBody`, with all of SNS's operators; `RawMessageDelivery`; and a `RedrivePolicy`, a queue of the account that gets each message its subscriber couldn't be given. Without one, such a message is lost, as on AWS, and counted in `NumberOfNotificationsFailed`.

**A FIFO topic,** `orders.fifo`, takes a message with a `MessageGroupId`, and every FIFO queue subscribed to it gets each group's messages in the order they were published. A message published again under its `MessageDeduplicationId` within five minutes is answered as the first was, and given to nobody. It takes queues alone: FIFO ones, and standard ones, which keep no order. Two publishes to one group take their turns; publishes to different groups don't wait for each other.

**A message is signed** as SNS signs it (`Signature`, `SigningCertURL`), except a FIFO topic's, as on AWS. An address anyone can write to should check it. AWS's two JavaScript libraries do, once told FF's host, since they know AWS's alone:

```js
import { MessageValidator } from '@aws-sdk/lib-sns';
const message = await new MessageValidator({ hostPattern: /^sns\.ff\.example$/ }).validate(JSON.parse(body));
```

**From a function, no setting:** `new SNSClient({})` and `boto3.client("sns")` work as they are, its pods having `AWS_ENDPOINT_URL_SNS` and the function's own key. The backend gives functions the endpoint when it knows where they reach it: `FF_SNS_FUNCTION_ENDPOINT` and `FF_SNS_FUNCTION_CIDRS`, as for queues.

**Celery** fans out through topics: a `fanout` exchange is a topic, with the transport option `supports_fanout`. Its library, kombu, sends SNS's requests to the broker's address when that names a host, so give it a broker without one, `sqs://<key>:<secret>@`, and the two endpoints in `AWS_ENDPOINT_URL_SQS` and `AWS_ENDPOINT_URL_SNS`. A queue is subscribed when its first worker starts: what is sent before reaches nobody.

**In FF's API too:** `GET`, `POST /topics`; `GET`, `PATCH`, `DELETE /topics/<name>`; `POST /topics/<name>/publish`; `GET`, `POST /topics/<name>/subscriptions`; and `GET`, `PATCH`, `DELETE /subscriptions/<id>`, each by its settings' names in camel case. Every member reads them; owners and developers change them; an API key needs `topics:read` and `topics:write`. The audit log names each change, whichever way it came.

**With `ff`:**

```bash
ff topics create orders-placed
ff topics subscribe orders-placed --queue invoices --raw --filter '{"kind": ["new"]}' --dead-letter-queue lost
ff topics subscribe orders-placed --function send-receipt
ff topics subscribe orders-placed --https https://shop.example.com/hooks/orders
ff topics publish orders-placed '{"order": 42}' --attribute kind=new
ff topics subscriptions orders-placed      # each, and whether its address has confirmed
ff topics metrics orders-placed --since 6h
```

`ff topics create ledger --fifo` makes `ledger.fifo`, whose messages are published with `--group`. A key for one topic alone is `ff keys create --topic orders-placed`.

**In the console,** where the plan has topics, the Topics page lists the account's, each with its subscriptions and those that wait for their address, and makes one, standard or FIFO. A topic's page has its subscriptions, each with what gets the messages, its state, its filter, its dead-letter queue and whether it gets the message alone; owners and developers subscribe a queue, a function or an HTTPS address there, change how a subscription gets the messages, and end one. A FIFO topic is offered queues alone. The page publishes a message to try the topic, its attributes typed as one JSON object; and it has the topic's ARN and endpoint with the AWS CLI's commands, its attributes, with the policy FF keeps without effect among them, its last hours with any activity (the messages published, and their copies delivered, failed, left out by a filter and gone to a dead-letter queue), and its alarms.

**Metrics and alarms, as CloudWatch has SNS's:** `GET /topics/<name>/metrics?period=60|300|3600` gives each period's `Sum` of `NumberOfMessagesPublished`, the messages published to it; of `NumberOfNotificationsDelivered`, their copies delivered, one for each subscription: in its queue, given to its function, taken by its address; of `NumberOfNotificationsFailed`, those that couldn't be, each try an address failed being one; of `NumberOfNotificationsFilteredOut`, those a filter policy left out; and of `NumberOfNotificationsRedrivenToDlq`, those that failed for good and went to their subscription's dead-letter queue; and `PublishSize`, the `Average` and `Maximum` of the messages' bytes, `null` in a period without one. All come from the counts that the backends write each minute once it is over, which the topic's requests are billed from. An alarm watches any of them with `topicName` (`POST /alarms`), as CloudWatch's alarms on SNS name a `TopicName`, and goes with its topic: a `NumberOfNotificationsFailed` `Sum` above 0 is the one to keep.

**Billed as a queue is, at a price of its own:** each request that names a topic of the account counts, whichever way it came, each 64 KB of the messages it carries a request, one at least; and each delivery to an HTTPS address, once, when its message is published, whatever the tries it takes. What a topic gives its other subscriptions isn't counted on the topic: a message it puts in a queue is a request to that queue, and one it gives a function is that function's call. Each backend counts them a minute at a time, with the messages published and delivered (`topic_request_counts`), and each hour of a topic is rated from them, a row of the kind `topic`. The price book has one price for them, by the million, with no tier and nothing free (`topicRequestsPerMillion`). `GET /usage`, its CSV, the month's statement ("Sujet (topic)"), the console's Usage page and `ff usage` list each topic's month beside the queues'. The migration `TopicPrice` starts that price at the next whole hour where FF has accounts; the books before price topics at nothing.

### A bucket's notifications, as S3's

A bucket may send its objects' events, as S3 does: an upload or a deletion runs a function of the account, called without waiting as S3 calls Lambda, puts a message in a queue of the account, or is published to a topic of it. The configuration is S3's: AWS's SDKs and CLI set it through the S3 front door, as on AWS, and FF's API takes the same in JSON.

```bash
aws s3api put-bucket-notification-configuration --bucket photos --notification-configuration '{
  "LambdaFunctionConfigurations": [{"Id": "thumbnails", "LambdaFunctionArn": "arn:aws:lambda:tn-tunis-1:<account>:function:thumbnails",
    "Events": ["s3:ObjectCreated:*"], "Filter": {"Key": {"FilterRules": [{"Name": "prefix", "Value": "images/"}]}}}],
  "QueueConfigurations": [{"Id": "removals", "QueueArn": "arn:aws:sqs:tn-tunis-1:<account>:removals", "Events": ["s3:ObjectRemoved:*"]}]}'
aws s3api get-bucket-notification-configuration --bucket photos
```

- **The events:** `s3:ObjectCreated:*` and its kinds (`Put`, `Copy`, `CompleteMultipartUpload`; `Post` is taken, and FF has no form uploads), and `s3:ObjectRemoved:*` (`Delete`; `DeleteMarkerCreated` is taken, and FF's buckets aren't versioned). A configuration's filter names a key's prefix and suffix; two configurations one event could match are refused (`Configuration is ambiguously defined…`), as S3 refuses them, so that each event goes to one destination.
- **The destinations** are the account's, in FF's region: a function, a version or an alias of it by its qualified ARN (`…:function:thumbnails:live`), as S3 calls Lambda's, a standard queue, or a standard topic (`TopicConfigurations`, each with its `TopicArn`). They must be there when the configuration is set (`Unable to validate the following destination configurations`), unless `x-amz-skip-destination-validation` says to skip that check; another account's is refused whatever is asked. A queue or a topic a configuration names gets S3's test event (`"Event": "s3:TestEvent"`) when it is set.
- **The event** is S3's, a record of version 2.1 in `Records[]`: `eventName` (`ObjectCreated:Put`…), the bucket and its ARN, the object's key, form-encoded as S3 writes it (a space a `+`, a slash `%2F`: `decodeURIComponent(key.replace(/\+/g, ' '))` reads it, as in a Lambda function written for S3), a created object's size and ETag, a sequencer, and who made the request (`AWS:<access key>`) from where. A function is called with it without waiting, its retries and destinations its own ("Calls that don't wait", above); a queue gets it as a message's body, from `arn:aws:s3:::<bucket>`; a topic, as a message with S3's subject, `Amazon S3 Notification`, which goes to each of its subscribers as any message published there, their filters, its signature and the count of requests included.
- **Sent after the store answered:** the client has its answer before the event goes, as with S3's. A backend that stops waits for the events under way; one that dies between the store's answer and its event loses that event. An event whose destination is gone since, a function's version or alias included, or past the plan's room for messages, is dropped, and the backend's log says why.

`GET /buckets/<name>/notifications` answers the configuration in S3's JSON names (`lambdaFunctionConfigurations`, `queueConfigurations`, and `topicConfigurations` when there is one, each with its `id`, ARN, `events` and `filter.key.filterRules`), and `PUT` replaces it whole, a destination by its ARN or by its name (`thumbnails:live` for an alias), kept as its ARN; `{}` removes it. Every member reads it; owners and developers set it, with `storage:read` and `storage:write` for an API key, and the audit log names each `bucket.notifications`, an SDK's under its access key.

**In the console,** a bucket's page has "Notifications": each configuration in words (its events, the keys it names, where they go, a function's alias as `thumbnails:live`) and its ID; owners and developers add one, the account's functions and its standard queues and topics offered, or remove one. **With `ff`,** `ff buckets notify photos thumbnails --prefix images/` has the bucket run a function for its new objects (`thumbnails:live`, an alias of it; `--queue removals --event 's3:ObjectRemoved:*'` sends its deletions to a queue, `--topic uploads` publishes them to a topic; `--suffix`, `--id`), `ff buckets notifications photos` lists them, `--remove <id>` takes one away, and `--clear` all of them, after asking.

### A static site

A bucket's files served as a website, as S3's website hosting serves them with CloudFront in front ([ADR 0011](adr/0011-static-sites.md)): public to read at the site's address alone, its S3 API still signed. The backend serves sites on a port of its own, `FF_WEBSITE_PORT` (3004), each at `<bucket>.` and the host of `FF_WEBSITE_BASE`: `http://shop.site.localhost:3004` in development, where browsers and curl take `*.localhost` to this machine, and `https://shop.site.<domain>` behind the edge in production. A built frontend goes up with `ff sites deploy`:

```bash
ff buckets create shop
ff sites deploy shop ./dist --spa              # a Vite app's built folder
# ./dist deployed to shop, made a site: 14 files uploaded, 0 files unchanged, 0 files deleted
# http://shop.site.localhost:3004
curl -s http://shop.site.localhost:3004/orders/42 | head -3   # a route of the app: its index.html, with 200
ff sites get shop                              # its address and settings
ff sites metrics shop --since 1h               # its visits, as CloudFront's metrics name them
```

**A deploy** asks the API for a key of its own (`POST /buckets/<name>/website/deploy-keys`: the bucket alone, read-write, for an hour, never listed or counted with the account's own keys), lists the bucket, and uploads the files whose MD5 isn't the stored ETag, assets first and pages last, so that a page never names an asset not there yet. Each file is typed by its name, from the website server's own table, and cached a year (`immutable`) when its name carries a hash, as bundlers name assets, `no-cache` otherwise. It deletes the bucket's files the folder hasn't, unless `--keep`, revokes its key, and makes the bucket a site when it isn't one: `index.html` its index document and the folder's `404.html` its error document unless `--index-document` and `--error-document` say otherwise; `--spa` for a single-page app. `ff` signs the uploads itself: no AWS CLI needed. `aws s3 sync ./dist s3://shop` works too, with one of the account's keys, as for any bucket; the site serves what the bucket holds.

**The website configuration** is S3's: `PutBucketWebsite`, `GetBucketWebsite` and `DeleteBucketWebsite` at the S3 front door, in S3's XML (`aws s3 website s3://shop --index-document index.html --error-document 404.html`), or `PUT`, `GET` and `DELETE /buckets/<name>/website` in FF's API, in S3's JSON names, with one setting of FF's that S3's XML can't say, as CloudFront's custom error responses give it: `{"indexDocument": {"suffix": "index.html"}, "errorDocument": {"key": "404.html"}, "singlePageApp": true}`. Redirects and routing rules answer `NotImplemented`. A read-only key changes nothing; owners and developers change it; the audit log names each `bucket.website`. `ff sites remove shop` (`DELETE …/website`) makes the bucket no site again: its address answers 404 at once, its files kept, private.

**What a visitor gets:** `GET` and `HEAD` alone (anything else 405); a folder's path answers its index document, a folder named without its slash is redirected to it (302), a path with no file answers the error document with 404, or, a single-page app's, the index document with 200. The browser's `If-None-Match`, `If-Modified-Since` and `Range` go to the store, so that a file it has answers 304 and a range 206; the type the file was uploaded with, or one by its name when it says nothing; `X-Content-Type-Options: nosniff` on every answer; no cookie. A path with a `.` or `..` segment, however escaped, answers 400 before the store is asked: nothing outside the bucket is ever read.

**Your own domain** for a site is proved as a function URL's is: `ff sites domains add shop www.shop.tn` (`POST /buckets/<name>/website/domains`) says the records to make, a CNAME to the site's host, or a TXT record and the edge's addresses, and `ff sites domains verify shop www.shop.tn` checks them once they are made. Once proved, the site answers there too, with a certificate the edge makes on demand. The plan's custom domains count a site's and function URLs' together: 5 on the Starter plan.

**Counted, billed and limited:** each visit counts in its bucket's minute, in a class of its own (`website`), billed as S3's GETs, with what it sent; the bucket's storage is billed as any bucket's. The bytes sites send are counted, not billed (decision 12), within the plan's limit: past 10 GB a month together on the Starter plan, the account's sites answer 403, saying so, until the month's end. A suspended account's sites, and those whose storage FF turned off, answer 403; without credit they still answer, as reads do. `GET /buckets/<name>/website/metrics` gives `Requests` and `BytesDownloaded` (Sum), `4xxErrorRate`, `5xxErrorRate` and `TotalErrorRate` (Average, in percent), as CloudWatch names a CloudFront distribution's; an alarm on `Requests` or a rate names the bucket. The console's bucket page has the site's panel: its address, its settings, the deploy command and the AWS CLI's, its last day's visits, its domains.

**The way out:** an S3 bucket behind CloudFront, its files uploaded again from the built folder with the same cache headers, and a template of the pieces together: [`cli/templates/export/data/s3-website.md`](../cli/templates/export/data/s3-website.md), which `ff export` puts in its kit. In French: [Sites statiques](fr/sites.md).

### E-mail from apps

Mail from an app's code, as Amazon SES v2 sends it ([ADR 0012](adr/0012-customer-mail.md)): AWS's SDKs and CLI work with only their endpoint changed. The backend answers SES v2's REST API on a port of its own, `FF_SES_PORT` (3005), at `FF_SES_BASE` (`http://localhost:3005`; `https://email.<domain>` behind the edge in production), signed with AWS Signature Version 4 for the service `ses` by one of the account's access keys, a read-only one only reading. It serves `CreateEmailIdentity`, `GetEmailIdentity`, `ListEmailIdentities`, `DeleteEmailIdentity`, `SendEmail` (simple and raw), `GetAccount`, and the suppression list's `PutSuppressedDestination`, `GetSuppressedDestination`, `ListSuppressedDestinations` and `DeleteSuppressedDestination`; anything else answers `NotImplemented`. Sending needs the server of customers' mail (setup's step 12).

```bash
ff email add shop.example.tn                   # the records to publish at its DNS, printed:
# FOR              TYPE  NAME                                   VALUE
# DKIM             TXT   ff3c9a2e1b._domainkey.shop.example.tn  v=DKIM1; k=rsa; p=MIIB…
# MAIL FROM        MX    bounces.mail.shop.example.tn           10 mail.localhost
# SPF              TXT   bounces.mail.shop.example.tn           v=spf1 a:mail.localhost -all
# DMARC (advised)  TXT   _dmarc.shop.example.tn                 v=DMARC1; p=none;
ff email verify shop.example.tn                # looks now, rather than in the minute
ff email add me@example.tn                     # an address, for the sandbox: FF e-mails it a link
ff email send --from orders@shop.example.tn --to me@example.tn --subject Hello --text 'From FF'
ff email messages                              # what became of each recipient
```

**A domain** gets a DKIM key of FF's, RSA of 2,048 bits, sealed as secrets are, under a selector of its own (`ff` and 8 hexadecimal characters), as SES's "bring your own DKIM" would take one, and four records to publish: the key's TXT, which proves the domain; its return path's MX and SPF, `bounces.mail.<domain>`, which bring its bounces back to FF's server; and a DMARC policy that only reports, advised. FF looks them up every minute for 72 hours, then gives up (`FAILED`; `ff email verify` tries again); once proved, once a day, its mail refused while its record is gone. Until its MX is found, its bounces come back through FF's own return path (`FF_EMAIL_BOUNCE_DOMAIN`). **An address** is proved by the link FF e-mails it, for the sandbox, where every recipient must be proved too. The plan counts domains: 2 on the Starter plan, addresses free. The console's E-mail page lists them, each with its records and what each is for; `GET`, `POST /email/identities`, `GET`, `DELETE /email/identities/<identity>` and `POST /email/identities/<identity>/verify` in FF's API.

**Sending,** `SendEmail` at the SES endpoint or `POST /email/messages` in FF's API (`ff email send`), from an address the account proved or one at a domain it proved, whose DKIM key signs it; 50 recipients and 10 MB at most; each recipient counting against the plan's quotas, 200 a day and 1 a second on the Starter plan, as SES counts them. The message is queued in FF's database and answered with its ID at once; the backend hands it to the server of customers' mail over SMTP with STARTTLS, signed with the domain's key, its envelope's sender `b-<message ID>@bounces.mail.<domain>`. A server that refuses for now is tried again 30 s, 2, 10 and 30 minutes later, then hourly, for a day; one that refuses for good fails it, and `ff email messages` (`GET /email/messages`) says each recipient's fate in the receiving server's words: sent, bounced, failed, complained of, or kept off by the suppression list. Messages are kept 30 days.

**From a function,** nothing to set: its pods get its own key, the region and `AWS_ENDPOINT_URL_SESV2`, as they get the S3 front door's and the SQS endpoint's, so that `new SESv2Client({})` (`@aws-sdk/client-sesv2` in the function's package) and `boto3.client("sesv2")` work as they are. The backend gives functions the endpoint only when it knows where they reach it: `FF_SES_FUNCTION_ENDPOINT` and `FF_SES_FUNCTION_CIDRS`, with the development cluster the same gateway as for buckets (`http://172.18.0.1:3005`). **Port 25 is closed to every function,** whatever its internet access, so that no code sends around the quotas; 465 and 587 stay open, to a mail service of the customer's own, as on AWS.

**Reputation, as SES keeps it:** a new account is in the sandbox, as on SES: it sends only to the addresses and domains it proved, until FF's operator lets it out in the admin app, once the account says what it sends. A bounce for good, or a complaint, puts the address on the account's suppression list, which no mail of the account's reaches again (`ff email suppressions`, `GET`, `PUT`, `DELETE /email/suppressions/<address>`). Over the last 14 days, of 100 recipients at least, past 5% of bounces for good or 0.1% of complaints the account is reviewed, past 10% or 0.5% its sending stops, as SES's do, and FF's operator is told; only the operator turns it on again. `ff email account` (`GET /email/account`, SES's `GetAccount`) says where the account stands: in the sandbox or not, on or paused, its standing, what it sent of its quotas in the last 24 hours. Every member reads the account's mail; owners and developers add identities and send; an API key needs `email:read` and `email:write`. The audit log names each `email.identity.create`, `email.identity.verify`, `email.identity.delete`, `email.suppression.put`, `email.suppression.delete`, the operator's `account.email`, and the review's `email.sending.enforce`.

**Billed by what SES counts:** each message's recipients, a suppressed one too, by the thousand, and its attachments by the GB, at the book's prices, with no free tier. `GET /usage` gives each domain's and address's month, its CSV a line each (`attachment_bytes`), the statement a table of them. Without credit, the account's sends wait for credit (`SendingPausedException`; 402 in FF's API), its identities and messages read as ever; a suspended account's are refused; a closed account's mail goes at its data deletion date, its domains' keys with it. `GET /email/metrics` gives a point an hour, as CloudWatch names SES's: `Send`, `Delivery`, `Bounce` and `Complaint` (Sum), and `Reputation.BounceRate` and `Reputation.ComplaintRate` (Average), the shares of the last 14 days' recipients; an alarm on them watches the account's mail.

**The way out:** SES with the same domains, its own DKIM keys published beside FF's so that both sign while you move, the suppression list copied, and the code unchanged but its endpoint: [`cli/templates/export/data/ses.md`](../cli/templates/export/data/ses.md). In French: [Le courrier de vos applications](fr/courrier.md).

### A cache

A Valkey server of its own for each cache, as Amazon ElastiCache for Valkey gives them ([ADR 0013](adr/0013-caches.md)): on a server of customers' caches apart from the cluster (setup's step 11), its memory the plan's, with the least recently used keys going past it, nothing on disk, TLS and a password. Any Redis or Valkey client reaches it.

```bash
ff caches create sessions --secret-for orders-api       # the console's Caches page does the same
# sessions made: its address, shown this once (FF keeps no copy; `ff caches password sessions` makes a new one):
# rediss://default:Hq7v…@10.199.0.11:6400
# REDIS_URL set on orders-api
redis-cli --tls --cacert hack/.cache-server/ca.crt -u 'rediss://default:Hq7v…@10.199.0.11:6400' PING
ff caches get sessions                                  # its memory used, its connections
```

**Its address,** `rediss://default:<password>@<host>:<port>`, is in the answer that makes the cache (`POST /caches`, `{"name": "sessions"}`) and never again: FF keeps the password's SHA-256 alone. `ff caches password sessions` (`POST /caches/<name>/password`) makes a new one, shown once too; the connections under way keep theirs, as an ElastiCache AUTH token's rotation does. `--secret-for` sets the address as a secret of the functions named, `REDIS_URL` unless `--secret-name` says otherwise. A cache's name is ElastiCache's (1 to 40 lower-case letters, digits and hyphens, a letter first), the account's once; on the server it is a process of its own under a name of FF's, `fc-` and 24 characters, its port the first free one of `FF_CACHE_PORTS` (6400 to 6999). The plan sets how many and their memory: one cache of 64 MB on the Starter plan.

**What it runs:** every command but those that would change the server, write to its disk or reach another (`CONFIG`, `DEBUG`, `MODULE`, `ACL` but `ACL WHOAMI`, `SAVE`, `BGSAVE`, `SHUTDOWN`, `REPLICAOF`, `MIGRATE`, `CLUSTER` and the like). Nothing is kept on disk: a process that starts again, or a server moved, starts empty. Keep in a database what must outlive it.

**Functions reach it whatever their account's internet access:** one rule of their NetworkPolicy opens the server's ports. Its certificate is a public CA's in production; in development, functions trust the server's CA with the database server's, in the one file `NODE_EXTRA_CA_CERTS` names, and from this machine `--cacert hack/.cache-server/ca.crt` checks it. `createClient({ url: process.env.REDIS_URL })` with node-redis, or `redis.from_url(os.environ["REDIS_URL"])` in Python, the library in the function's package.

**Measured every hour, billed as ElastiCache bills a node:** each hour, FF's agent on the server gives the backend the cache's memory, what its keys use, its connections, its hits, misses and evictions, into `cache_samples`. Each hour measured is billed by the GB-hour of the cache's memory, at the book's price, with no free tier; an hour the server never answers in isn't billed. `GET /usage`, the console's Usage page and `ff usage` show each cache's month. `GET /caches/<name>/metrics` gives a point an hour, as CloudWatch names ElastiCache's: `BytesUsedForCache` and `CurrConnections`, `CacheHits`, `CacheMisses` and `Evictions`; an alarm on them names the cache (`cacheName`). Every member reads the account's caches; owners and developers make, change and delete them; an API key needs `caches:read` and `caches:write`. The audit log names each `cache.create`, `cache.password` and `cache.delete`.

**Suspended, out of credit, closed:** a suspended account's caches refuse its user and end its connections, their keys kept until it is active again; without credit, they go on, as databases do; a closed account's are deleted at its data deletion date. `ff caches delete sessions` (`DELETE /caches/<name>`) deletes one, with its keys.

**The way out:** ElastiCache for Valkey with encryption in transit and an AUTH token, the same eviction, its address in the functions' environment on AWS Lambda; the keys aren't copied, a cache being a cache: [`cli/templates/export/data/elasticache.md`](../cli/templates/export/data/elasticache.md). In French: [Des caches](fr/caches.md).

### A small app, end to end

[`examples/orders-app`](../examples/orders-app/README.md) is a small app as one would write it for AWS Lambda: its page a static site, orders taken at a web address and kept in PostgreSQL, the latest listed from a cache, each order's receipt made in the background, kept in a bucket and e-mailed, and a report each night, from a schedule. One package, with `pg`, the PostgreSQL driver, `@redis/client`, a Valkey client, and AWS's S3, SQS and SES clients, `@aws-sdk/client-s3`, `@aws-sdk/client-sqs` and `@aws-sdk/client-sesv2`, makes its three functions; `site/` is its page. On FF it keeps its orders in one of FF's databases, the latest in one of FF's caches, its new orders in one of FF's queues and its receipts in one of FF's buckets, sends its mail through FF's SES endpoint, and its page is a site of a bucket of FF's, as it would use RDS, ElastiCache, SQS, S3, SES and S3 with CloudFront on AWS: its functions reach them all with the account's internet access off, and its code names neither FF nor AWS, only `DATABASE_URL`, `REDIS_URL`, `RECEIPTS_QUEUE`, `RECEIPTS_BUCKET` and `RECEIPTS_FROM`. In development, functions get their own keys to buckets, queues and mail once the backend knows where they reach its front doors (`FF_STORAGE_FUNCTION_ENDPOINT`, `FF_SQS_FUNCTION_ENDPOINT` and `FF_SES_FUNCTION_ENDPOINT`, in "Files in buckets", "Queues, as Amazon SQS" and "E-mail from apps" above), and the servers of customers' databases, caches and mail run (setup's steps 10 to 12).

**The app as one template.** [`template.yaml`](../examples/orders-app/template.yaml) is the app as SAM writes it: its three functions, each a handler of `index.js`, from the one package; `shop-api`'s URL, open to anyone, which lets the page's origin in (CORS); `shop-receipts` reading the queue of new orders, as Lambda's event source mapping for SQS, naming the messages it failed; `shop-nightly`'s schedule, each night at 02:00 UTC; the queue; the receipts' bucket; and the page's, a site. Each function's variables name the bucket (`!Ref ReceiptsBucket`), the API's the queue too (`!GetAtt NewOrders.QueueName`), and their `Policies` are for AWS, where a role gives the clients their credentials. [`samconfig.toml`](../examples/orders-app/samconfig.toml) names the stack, `shop`, which makes `shop-api`, `shop-receipts` and `shop-nightly`, and the parameters: the buckets' names, yours to choose, as a bucket's name is unique across FF, and the page's origin with them. From the app's folder:

```bash
cd examples/orders-app
ff doctor .                                                   # nothing that works on FF alone, the template read as CloudFormation reads it
ff deploy template.yaml                                       # the stack shop: its buckets, its queue, then its functions; npm installs pg and the clients in a copy of the folder
```

The deploy prints what it made and the template's outputs, `OrdersApi`, the API's address, and `OrdersPage`, the page's; the package goes up once, for the three. Each function has a key of its own to the account's buckets and queues, with the region and the front doors' addresses, in its environment, so `new S3Client({})` and `new SQSClient({})` need nothing more, as on AWS Lambda with a role. A change to the template is deployed the same way, and changes what changed ("SAM templates", below).

**Its database, its cache and its mail,** made apart, as no resource of SAM's makes them. `ff db create` makes the database and sets its connection string as the API's and the night's `DATABASE_URL`, a secret, rolling each out; `ff caches create` makes the cache and sets its address as their `REDIS_URL`: the API keeps the latest orders there a minute, a new order clears them, and the night clears them when it removes some; without it, the list is read from the database each time. Secrets stay out of the template, and its next deploy leaves them be. The receipts go from an address the account proved, or one at a domain it proved, and, in the sandbox, only to what it proved: a domain's records, or an address's link, which FF e-mails it (in development, to Mailpit at http://localhost:58025 when `FF_SMTP_URL` names it, else into the backend's log). Then the template's `ReceiptsFrom`, each parameter not given keeping the stack's last value:

```bash
ff db create shop --secret-for shop-api --secret-for shop-nightly
ff caches create shop-cache --secret-for shop-api --secret-for shop-nightly
ff email add orders@example.tn                                # the sender; follow the link FF e-mails it
ff email add me@example.tn                                    # a recipient, for the sandbox: the same
ff deploy template.yaml --parameter-overrides ReceiptsFrom=orders@example.tn   # shop-receipts's RECEIPTS_FROM
```

**The web address,** the output `OrdersApi`:

```bash
ff invoke shop-api --http POST /orders --data '{"item": "harissa", "quantity": 2, "email": "me@example.tn"}'
# HTTP 201, then {"id":1,"item":"harissa","quantity":2,"email":"me@example.tn","created_at":"…","receipt":"queued"}
curl -si http://<id>.fn.localhost:3001/orders | grep -i x-cache   # x-cache: miss, then hit for a minute
ff invoke shop-api --http GET /orders/1/receipt               # a moment later: Order 1, 2 × harissa, and its time
ff history shop-receipts                                      # the call that wrote it, its source sqs
ff email messages                                             # the receipt, sent to me@example.tn
```

Its handler, `index.http`, takes AWS Lambda's event for function URLs and answers with a response object. Each instance connects at its first call, with the string the secret gives it, makes the table if it isn't there, and keeps the connection for the calls after; it connects to the cache the same way, over TLS, and a cache it can't reach is logged and passed by, the database answering. `GET /orders` lists the latest without the addresses orders gave, since the page shows them to anyone. The order is written first, then put in the queue, found by its name (`GetQueueUrl`) as on AWS: the answer doesn't wait for the receipt. A message that can't be sent leaves the order, with `"receipt": null` in the answer and a line in the log; without `RECEIPTS_QUEUE`, the handler writes the receipt itself, as the app did before it had a queue.

**The receipts, in the background.** `shop-receipts` reads the queue as Lambda's event source mapping for SQS reads one: FF calls `index.receipts` with SQS's event as soon as an order is sent, and it writes each order's receipt, `receipts/<id>.txt`, to the bucket. With `--report-batch-item-failures`, a receipt it couldn't write names its message in `batchItemFailures`: that message alone comes back, once the queue's visibility timeout ends, and the others are deleted. Then it e-mails the receipt from `RECEIPTS_FROM` to the order's address, with `new SESv2Client({})`; a receipt SES refuses is logged, and its order and receipt kept, since a refusal doesn't change on a retry. A message received twice writes the same receipt again, the same file, and e-mails it again. To keep the orders whose receipt never can be written, give the queue a dead-letter queue in the template (a second `AWS::SQS::Queue`, and the first one's `RedrivePolicy` naming its `Arn`), and an alarm on its `ApproximateNumberOfMessagesVisible`. With one of the account's keys, the AWS CLI reads a receipt as well: `aws s3 cp s3://shop-receipts/receipts/1.txt -`.

**Its page, a site.** `site/` is a page of plain HTML and JavaScript: it lists the latest orders and sends new ones to the API, whose address it reads from `config.json`, written beside it at the deploy. Its bucket is the template's site, whose files `ff sites deploy` puts there, as SAM uploads none; the function URL lets the site's origin in, the template's `SiteOrigin`:

```bash
printf '{"api": "%s"}\n' "$(ff url show shop-api --output json | jq -r .url.functionUrl)" > site/config.json
ff sites deploy shop-site site                                # http://shop-site.site.localhost:3004, the output OrdersPage
```

Open http://shop-site.site.localhost:3004 in a browser: an order made there is in the list at once, the cache cleared by it.

**The nightly report, called without waiting.**

```bash
ff schedule list shop-nightly                                 # the template's EveryNight, cron(0 2 * * ? *), its next run
ff invoke shop-nightly --async --data @events/scheduled.json  # a night's run, now, as the schedule calls it: its request ID at once
ff history shop-nightly                                       # the run, "asynchronously, attempt 1"
ff logs shop-nightly                                          # report {"day":"2026-10-21","orders":1,"items":2,"removed":0,"receipts":0}
```

The report counts the day before the event's `time`: set it to tomorrow's 02:00 in `events/scheduled.json` to count today's orders. Orders older than 90 days are removed, and their receipts with them, a `DeleteObjects` for each thousand; `receipts` counts the receipts asked to be deleted, as S3 counts a key already gone as deleted. At 02:00 UTC the scheduler calls the function with that event itself, without waiting, as `--async` does: a run that fails is retried a minute, then two minutes later, as Lambda retries it, and an `EventInvokeConfig` in the template, its `DestinationConfig`'s `OnFailure` a queue, keeps the record of one that fails for good. `ff schedule list shop-nightly` says how the last run went. `hack/cli-e2e.sh` runs this walkthrough end to end.

**Its way to AWS,** before you delete it: `ff export ../orders-to-aws` writes what moving it needs, as [Moving to AWS](#moving-to-aws-ff-export) says: its three functions, `shop-receipts`'s role writing the receipts to `shop-receipts` and sending from `orders@example.tn` alone, as its keys did, and the API's sending to `shop-new-orders`, which it can't read; the queue, the buckets, and the runbook that moves the database, the files, the cache and the mail first. Afterwards:

```bash
ff buckets delete shop-receipts --force --yes                 # the bucket, with its receipts: a stack deletes empty buckets alone, as CloudFormation
ff buckets delete shop-site --force --yes                     # the page's bucket, its site with it
ff delete-stack --yes                                         # the stack samconfig.toml names: its functions, with their URL, schedule and mapping, and its queue
ff db delete shop --yes                                       # the database, with its data
ff caches delete shop-cache --yes                             # the cache, with its keys
ff email delete orders@example.tn --yes && ff email delete me@example.tn --yes
```

**A database of your own, elsewhere,** works as well, through the same secret, once the account's internet access is on. A function never reaches a private address, FF's own network included, so in development `hack/k8s/app-database.sh up` runs a PostgreSQL that the cluster's functions reach as they would one on the internet: on a Docker network of its own in 198.18.0.0/15, the range set aside for tests, which the cluster's node joins (Docker 28 or later). It prints the database's address. FF's operator turns the account's internet access on in the admin dashboard, on the account's page (`PUT /admin/accounts/<id>/egress`); in development mode, with no operator, the database stands in, and the next deploy applies it to the account's namespace:

```bash
DATABASE_URL=$(hack/k8s/app-database.sh up)                 # postgres://app:…@198.18.0.10:5432/app
docker compose exec -T postgres psql -U postgres -d serverless_platform \
  -c "UPDATE accounts SET internet_egress = true WHERE id = '$(curl -s "$FF/me" | jq -r '.accounts[0].id')'"
printf '%s\n' "$DATABASE_URL" | ff secrets set shop-api DATABASE_URL
hack/k8s/app-database.sh down                               # afterwards: the database, with its data
```

**In production** the database, the cache, the queue, the buckets and the mail are FF's, as here, or a database of yours on the internet, with TLS (`sslmode=require` in its address) and the account's internet access on; the receipts go from a domain of yours, proved by its records, once FF's operator lets the account out of the sandbox. The same folder runs on AWS Lambda with an RDS database, an ElastiCache cache, an SQS queue, S3 buckets and SES, its page on S3 behind CloudFront: its `template.yaml` passes `sam validate --lint` as it is, and `sam deploy` takes the one `ff export` writes from the stack, which adds the secrets, `DATABASE_URL` and `REDIS_URL`, as parameters CloudFormation doesn't show back, each function's role giving the clients their credentials; and the export kit has the queue and its mapping ([`data/sqs.md`](../cli/templates/export/data/sqs.md)), the page ([`data/s3-website.md`](../cli/templates/export/data/s3-website.md)), the cache ([`data/elasticache.md`](../cli/templates/export/data/elasticache.md)) and the mail ([`data/ses.md`](../cli/templates/export/data/ses.md)).

### The whole app on your laptop: `ff local`

`ff local start template.yaml` runs the app a SAM template describes on this machine, in Docker, as FF runs it ([ADR 0017](adr/0017-ff-local.md)): each function in its runtime's container, from the image FF runs, and one front door on one port that answers Lambda, SQS, SNS, S3 and SES v2 as FF's front doors answer them, with the same checks and the same refusals, in the same words. It needs `ff` and Docker, and no account: nothing leaves the machine, the mail neither. What it answers is held to what FF answers. Each front door reads the tables of requests and answers that sit beside the backend's code and that the backend's own tests read, so that a case added on one side fails on the other until both answer alike; and the `ff` suite runs the AWS CLI's cases of L4 and the small app against it. What it is, and what only FF does:

| | On this machine, with `ff local` | On FF alone |
|---|---|---|
| Functions | Each in its runtime's image, with a pod's hardening (a read-only root, no capability), its memory, CPU and timeout; started at its first call, stopped after `--idle`, started again by `--watch` when its code changes | gVisor around each; instances added as calls come, and kept warm by `ff scale --min`; versions and aliases (here an alias is a name for the function as it is) |
| Calls | Lambda's `Invoke`, waiting, or `Event` with its retries and destinations, or `DryRun`; `GetFunctionConfiguration` | Lambda's other operations, which make and change functions (here the template makes them); the plan's rate and concurrency; the account's credit |
| Logs | On stderr after the function's name, and in `.ff/local/logs/` | The log store, `ff logs` and `ff history`; a request followed across its functions, `ff trace`; metrics and alarms |
| URLs and sites | `http://<function>.fn.localhost:3700` and `http://<bucket>.site.localhost:3700`; CORS and `AWS_IAM` as on FF | HTTPS, custom domains, a site's visits counted |
| Schedules | Run on time while `ff local start` runs; `ff local run` runs one now | Run at their time whether or not your laptop is on |
| Queues | In memory, with SQS's operations, delays, visibility, retention and dead-letter queue; a function's `SQS` event, one batch at a time | Messages kept in FF's database for their retention, whatever stops; up to the event's `MaximumConcurrency` batches at once |
| Topics | The template's, with their subscriptions, filters and dead-letter queues, FIFO ones too; each message sent at once to the template's queues and functions, and to an address once it confirms, one on your machine's network too; what becomes of each said on stderr | Messages signed (here a stand-in, `EXAMPLE` in base64, that no check of a signature takes); topics made, changed and subscribed to while they run; their metrics and their bill; an address on the internet alone |
| Buckets | Folders under `.ff/local/buckets/`, with S3's operations, notifications and sites; `--site` serves a folder as a site | Keys that name one bucket; what a bucket holds measured and billed |
| Mail | `SendEmail` checked and kept as a `.eml` file, never sent, from any sender | Sending; proved identities, the sandbox, quotas, the suppression list, bounces and complaints |
| Database and cache | `--with postgres,valkey`: the images FF's servers are built on, without TLS, the data in Docker volumes | TLS; `ff db` and `ff caches`, their metrics and their bill |
| Keys | One local key; a signed request is checked against it, an unsigned one taken | Logins and API keys, their scopes, keys that name one queue, topic or bucket; an unsigned call to Lambda, SQS, SNS, S3 or SES refused |
| The account | None | Its plan, limits, usage, bill and credit; its internet access, off until FF's operator turns it on (here a function reaches what your machine reaches) |
| What FF doesn't offer | Refused as FF refuses it, in the service's words | The same |

**A template's app on this machine.** `ff local start template.yaml` reads a SAM template as `ff deploy` does, with the same refusals, and answers Lambda's `Invoke` and `GetFunctionConfiguration` for its functions on one port, `127.0.0.1:3700` unless `--port` says, as FF's front door answers them ([ADR 0017](adr/0017-ff-local.md)). A call that doesn't wait (`Event`) is retried as FF retries one, after a minute then two when the function fails, as many times as its `EventInvokeConfig` says, and its record goes to its destination: another function of the template is called with it, a queue of the template gets it as a message from the function, a topic has it published, and a failed call's event goes to its `DeadLetterQueue`, a queue or a topic, with its request ID, its status and its error beside it, as Lambda sends one. A request signed by AWS's SDKs or CLI is checked against the local key, as FF checks its keys, so a wrong key shows here; one unsigned is taken, for `curl`. The key is made at the first start, printed at each, and kept in `.ff/local/credentials`, an AWS credentials file only you can read; the functions sign with it too. Each function runs in its runtime's container, started at its first call and kept, stopped after `--idle` (10 minutes) without one, started again by `--watch` when its code changes. A function's name is its logical ID unless the template names it, as `sam local` names it; its variables are the template's, a queue's `!Ref` or a function's `!GetAtt … .Arn` resolved to what they are here, with the variables FF gives a pod: the region, and the endpoints of S3, SQS, SNS, SES and Lambda pointed at the front door, so a function's SDK calls another through it. Secrets come from `.env.local` in the project's folder, or `--secrets FILE`, never from the template. A function's folder runs as it is: its libraries are installed first, as `sam build` installs them for `sam local`: `npm ci --os=linux --cpu=x64 --libc=glibc`, Linux's builds of a library with native code (sharp's, for one) whatever this machine is; for Python, `pip install -r requirements.txt -t .`, the container's wheels whatever this machine is (`--platform manylinux_2_28_x86_64 --platform manylinux2014_x86_64 --implementation cp --python-version 3.13 --only-binary=:all:`), as the container is Linux and CPython 3.13. Each function's log is on stderr after its name and in `.ff/local/logs/`; `ff local reset` removes them and the key. `.ff/` has a `.gitignore` of its own, made with it, so that what `ff` keeps there never shows in git, and `ff init`'s `.gitignore` lists it and `.env.local`.

**A function's URL here** is its name under `fn.localhost`, on the same port: `http://orders.fn.localhost:3700/` for `Orders`, printed at the start beside it; browsers and curl take every name under `.localhost` to your machine, and a host's case doesn't count, so two functions whose names differ only by it are refused. It answers as FF's gateway answers ("A web address for a function", above): the function gets the same event, its value is the response by the same rules, and what the gateway answers itself (404 for a host that names no URL, 502, 429, 413 over 6 MB) it answers in the same words. The template's `FunctionUrlConfig` `Cors` is applied as FF applies it, a browser's preflight answered without a call, and refused at its line where FF would refuse it. A URL with `AuthType: AWS_IAM` takes a request signed for `lambda` with the local key (`curl --aws-sigv4`), the function seeing who signed, as on FF, and refuses an unsigned one with FF's 403; FF's API keys don't exist here.

**A function's schedules here** run on time while `ff local start` runs, as FF's scheduler runs them: each `Schedule` and `ScheduleV2` event read by FF's reader of EventBridge's expressions, ported (the same runs, and the same refusals, at their line); a rate's runs counted from the start; a run due while the machine slept made once on waking, then the expression followed; each run an asynchronous call of the function, retried and handed to its destinations as an `Event` is, with EventBridge's Scheduled Event or the schedule's `Input`. The start lists each with its next run, or `disabled` (`Enabled: false`, `State: DISABLED`). `ff local run <schedule>` runs one now, a disabled one too, in the running app, its log the start's: name it alone, or `<function>/<schedule>` when two functions have one so named.

**A template's queues here** are kept in memory while `ff local start` runs, each `AWS::SQS::Queue` with its settings, and answer SQS at the front door as FF's SQS endpoint does ([ADR 0010](adr/0010-queue.md)), in the JSON protocol AWS's SDKs and CLI speak or the older one, so that `curl "$QUEUE_URL?Action=SendMessage&MessageBody=hello"` sends a message here, where a request needs no signature: `SendMessage` and `SendMessageBatch`, `ReceiveMessage` with its long poll, `DeleteMessage`, `ChangeMessageVisibility` and their batches, `GetQueueUrl`, `ListQueues`, `ListDeadLetterSourceQueues`, `GetQueueAttributes`, `PurgeQueue` and the three message move tasks' operations, with FF's checks and refusals in its words. A message waits for its delay, is hidden for the visibility timeout once received, and is kept for its queue's retention; one received as often as its queue's `RedrivePolicy` allows goes to its dead-letter queue, with the ARN of the queue it came from, and back from it with `StartMessageMoveTask`. A queue with `FifoQueue: true` is a FIFO queue, named `<logical ID>.fifo` unless the template names it: each group's messages come in order, one in flight holding the others back, a message sent again within five minutes is kept once, and a receive asked again under its `ReceiveRequestAttemptId` gives the same messages. A queue's URL is `http://127.0.0.1:3700/000000000000/<name>` from your machine and `http://host.docker.internal:3700/…` from a function, whose `!Ref` gives it that one; the start lists each. With the AWS CLI: `AWS_SHARED_CREDENTIALS_FILE=.ff/local/credentials AWS_REGION=tn-tunis-1 aws --endpoint-url http://127.0.0.1:3700 sqs receive-message --queue-url …`. The queues are the template's: making, changing, tagging or deleting one is refused, and what they hold goes when the start stops. A function's `SQS` event reads its queue as FF's event source mapping does: a long poll for a batch's first message, then receives until the batch has its `BatchSize` or its `MaximumBatchingWindowInSeconds` ends, never past an event of 6 MB, a message that none of its `FilterCriteria` takes deleted as it is received; the function called with SQS's event as Lambda gives it, each message's record with its attributes, receive count and trace header; then the batch deleted when the call succeeds, or, with `ReportBatchItemFailures`, all but the messages its answer names, which come back after the queue's visibility timeout, as a failed call's whole batch does, said on stderr in FF's words, a FIFO queue's holding its groups back until then; each receive counts towards the queue's dead-letter queue. A mapping's batches are called one at a time, as a function here runs in one container, where FF calls up to its `MaximumConcurrency` at once; a queue that hides a message for less than its function's timeout is refused at its line, as FF refuses it, and an event naming a queue the template hasn't is noted and read by nothing. The start lists each event, its queue and its settings.

**A template's topics here** are its `AWS::SNS::Topic`s with what subscribes to them: each topic's own `Subscription` list, the `AWS::SNS::Subscription`s, and the functions' `SNS` events, with the queue SAM makes between when one says `SqsSubscription`. They answer SNS at the front door as FF's SNS endpoint does ([ADR 0021](adr/0021-fifo-queues-and-topics.md)), in the Query protocol AWS's SDKs and CLI speak: `Publish` and `PublishBatch`, `ListTopics`, `GetTopicAttributes`, `ListSubscriptions`, `ListSubscriptionsByTopic`, `GetSubscriptionAttributes` and `ConfirmSubscription`, with FF's checks and refusals in its words. A message goes at once to each subscription whose filter policy wants it: to a queue, in SNS's JSON, or alone with `RawMessageDelivery`; to a function, an asynchronous call with SNS's event; to an address, a `POST` with SNS's headers, tried again as its `DeliveryPolicy` says. What can't be delivered goes to the subscription's dead-letter queue, when its `RedrivePolicy` names one. Nothing counts a topic's messages here, so stderr says where each went, whose filter left it out, and what failed: `Orders: the message … goes to Mail, Thanks; not wanted by the filter of Stock`. An address is asked to confirm at the start, as SNS asks it, and the link is printed too: open it, and the address gets what is published from then on. It may be one on your machine, over `https://` as on SNS, with a certificate your machine trusts. A topic with `FifoTopic: true`, named `<logical ID>.fifo` unless the template names it, numbers its messages, sends each group's to every queue in one order, and sends a message published again within five minutes to no one. A topic's ARN is `arn:aws:sns:tn-tunis-1:000000000000:<name>`, which a function's `!Ref` gives it; the start lists each with what gets its messages. With the AWS CLI: `AWS_SHARED_CREDENTIALS_FILE=.ff/local/credentials AWS_REGION=tn-tunis-1 aws --endpoint-url http://127.0.0.1:3700 sns publish --topic-arn arn:aws:sns:tn-tunis-1:000000000000:Orders --message hello`. No message is signed: its `Signature` is a stand-in, so a program that checks signatures is tried on FF. The topics are the template's: making, changing or tagging one, or subscribing to it, is refused, saying so.

**A template's buckets here** are folders, `.ff/local/buckets/<bucket>/`, kept from a start to the next, and answer S3 at the front door as FF's S3 endpoint does ([ADR 0009](adr/0009-buckets.md)): `PutObject`, `GetObject` and `HeadObject` with a range, conditions and `response-*` overrides, `CopyObject`, `DeleteObject` and `DeleteObjects`, `ListObjectsV2` and `ListObjects`, the multipart upload with `UploadPartCopy`, `ListParts` and `ListMultipartUploads`, `HeadBucket`, `ListBuckets` and `GetBucketLocation`, and presigned URLs, with FF's checks and refusals in its words. A body is checked as it comes in, as FF checks one: its SHA-256, its `Content-MD5` and its checksum, an `aws-chunked` body's signatures and trailer, up to 5 GiB; `PutObject` gives the checksum back, as S3 does. Each object is a file named at random with its key's extension, so that it opens in what opens its kind, and beside it `<file>.object.json` holds its key and what a read answers of it; a read under way goes on reading what it began with when the object is written again. A bucket is `http://127.0.0.1:3700/<bucket>` from your machine, or `http://<bucket>.s3.localhost:3700`, and `http://<bucket>.host.docker.internal:3700` from a function, whose SDK takes the bucket's own host under the endpoint it is given, as AWS's SDKs do. With the AWS CLI: `AWS_SHARED_CREDENTIALS_FILE=.ff/local/credentials AWS_REGION=tn-tunis-1 aws --endpoint-url http://127.0.0.1:3700 s3 cp photo.jpg s3://photos/`. The buckets are the template's: making or deleting one, or changing its settings, is refused (501 `NotImplemented`), and a read of a setting FF's buckets don't have is answered as S3 answers a bucket without it. The start lists each with its folder; `ff local reset` removes them. A bucket's `NotificationConfiguration`, and a function's `S3` event, send S3's event as FF's do ([ADR 0009](adr/0009-buckets.md)): an object made or removed by a request that ended well, its event's name and key matched against the rules, goes to a function as an asynchronous call, to a queue as a message from `arn:aws:s3:::<bucket>`, or to a topic, published with the subject `Amazon S3 Notification`; a queue and a topic get S3's test event at the start; one that can't be delivered is said on stderr; `GetBucketNotificationConfiguration` answers the template's. A bucket with a `WebsiteConfiguration` is a site, as on FF ([ADR 0011](adr/0011-static-sites.md)), at `http://<bucket>.site.localhost:3700`: its index document for a folder's path, a path without its slash sent to it with 302, its error document with 404, as FF's website server answers. `--site <bucket>=<folder>` serves a folder's files there instead of the bucket's objects, as `ff sites deploy` would upload them (their content type and cache by name, a dotfile hidden but `.well-known`), without a copy, a change seen at the next request; the bucket's S3 keeps its objects. The start lists each site at its address.

**The mail its functions send here** is kept, never sent. SES v2's `SendEmail` answers at the front door as FF's SES endpoint does ([ADR 0012](adr/0012-customer-mail.md)), a request signed for SES or unsigned at its path: checked in FF's order and refused in its words; a simple message made as FF makes it, MIME, its subject and names in another alphabet encoded, both bodies as alternatives; a raw one taken as it came, its sender and recipients read from its header when the request doesn't name them. Each message is then a file, `.ff/local/mail/<time>-<id>.eml`, that a mail reader opens, and beside it `<time>-<id>.json`, its envelope: its sender, and each recipient once, in lower case, a Bcc's too, which the envelope alone names, as the message's Bcc field is taken out. Each is said on stderr as it comes. FF's checks of the account are FF's: here any sender goes, without its address or its domain proved, as out of the sandbox, without quotas or a suppression list, and `GetAccount`, the identities and the suppression list are refused (501 `NotImplemented`), saying so. A function's SDK reaches it at the endpoint FF gives it, `AWS_ENDPOINT_URL_SESV2`. `ff local mail` lists what is kept, the latest last, each message with its file, once the app has stopped too; `ff local reset` removes it.

**A database and a cache here,** when asked: `--with postgres`, `--with valkey`, or both, `--with postgres,valkey`. Each is a container of the image FF's server is built on, pinned by digest (PostgreSQL 18.7 on Debian, as customers' databases; Valkey 9.1.4, as their caches), pulled once; its data in a Docker volume of the project's, kept from a start to the next. Every function finds them at `DATABASE_URL` and `REDIS_URL`, as FF's secrets name a database and a cache, `postgresql://app:…@postgres:5432/app` and `redis://default:…@valkey:6379`, without TLS, unless the secrets file names that variable, which then stays its own. The start lists each at its URL from your machine, `127.0.0.1` on a port kept from a start to the next, for `psql` or a migration tool; their passwords are made at the first start and kept in `.ff/local/services.json`, readable by its owner alone, and set again at each start, so that `ff local reset` leaves the data, which the next start reaches with new ones. `ff local reset --data` removes the volumes too. A second start of the project is refused while the first runs its data.

**A payment provider here: `ff local konnect`.** Konnect's sandbox comes with a merchant's onboarding, which asks for a company's documents, and Konnect's own calls can't reach your machine. `ff local konnect` stands in for it on `127.0.0.1:3800` until Ctrl-C, nothing paid, its payments kept in memory. Its API is Konnect's, as Konnect's documentation describes it: `POST /api/v2/payments/init-payment` with the key in `x-api-key`, its fields checked as the documentation's table says, answering `payUrl` and `paymentRef`; and `GET /api/v2/payments/<ref>`, the payment `pending` or `completed`, as Konnect's are, a failed try leaving it `pending`. Each payment's `payUrl` is a page with Pay and Fail: either calls the shop's `webhook` with `?payment_ref=<ref>`, as Konnect does, a host under `.localhost` reached on your machine, then sends the browser there. Its smaller buttons send the faults a webhook must survive: the notification twice, before the payment is completed, or for a payment that doesn't exist; `--delay 6s` makes Konnect slow. Each answer names, in `x-ff-konnect-source`, the section of Konnect's documentation it follows, or says the documentation is silent there. It prints its address for `ff local start`'s functions, `http://host.docker.internal:3800/api/v2`, its key, `ff-local-konnect`, and its wallet, the same at each start, so that a project's `.env.local` and parameters name them once: the `webhook` template's README runs it so.

```bash
cd my-app && echo 'API_TOKEN=…' >.env.local     # the functions' secrets, which ff init's .gitignore leaves out
ff local start template.yaml --watch            # each function's name and settings, then its log as it comes
curl -d '{"name": "here"}' http://127.0.0.1:3700/2015-03-31/functions/Orders/invocations
curl http://orders.fn.localhost:3700/items?id=7  # its URL, when the template gives it FunctionUrlConfig
ff local run Nightly                            # a schedule run now, in the app ff local start runs
AWS_SHARED_CREDENTIALS_FILE=.ff/local/credentials AWS_REGION=tn-tunis-1 aws --endpoint-url http://127.0.0.1:3700 \
  s3 cp photo.jpg s3://photos/                                       # a file of .ff/local/buckets/photos/
AWS_SHARED_CREDENTIALS_FILE=.ff/local/credentials AWS_REGION=tn-tunis-1 AWS_ENDPOINT_URL=http://127.0.0.1:3700 \
  aws lambda get-function-configuration --function-name Orders      # signed with the local key
AWS_SHARED_CREDENTIALS_FILE=.ff/local/credentials AWS_REGION=tn-tunis-1 aws --endpoint-url http://127.0.0.1:3700 \
  sesv2 send-email --from-email-address shop@example.tn --destination ToAddresses=me@example.tn \
  --content '{"Simple": {"Subject": {"Data": "Hi"}, "Body": {"Text": {"Data": "Kept"}}}}'   # kept, not sent
ff local mail                                   # what was kept in .ff/local/mail/, each message a .eml file
ff local start template.yaml --with postgres,valkey   # DATABASE_URL and REDIS_URL for each function, data kept
ff local reset --yes                            # .ff/local/ removed, the key and the mail with it; --data, the volumes too
ff local konnect                                # Konnect's stand-in on 127.0.0.1:3800: its API, its pages, nothing paid
```

**The small app here.** [`examples/orders-app`](../examples/orders-app/README.md) runs whole: its libraries installed (`npm ci --omit=dev`), `ff local start template.yaml --with postgres,valkey --site shop-site=site` with its parameters, as its README writes it. Its page is at `http://shop-site.site.localhost:3700`; an order made there is kept in the database, the latest are listed from the cache, and its receipt is made through the queue into the bucket and e-mailed, kept; `ff local mail` lists it, and `ff local run EveryNight` runs the nightly report now.

The `ff` suite's `local_template` section runs what runs here; `local_queues` the queues, with the AWS CLI and a function reading one; `local_topics` the topics, the AWS CLI and a function publishing to one, and a queue, a function and an address getting its messages; `local_buckets` the buckets, with the AWS CLI's cases of L4, a function writing to one, their events to a function and a queue, and a site from its objects and from a folder; `local_data` the database and the cache, from a function and from this machine, kept from a start to the next and removed; `local_mail` the mail, the AWS CLI's cases of L4 and a function's receipt read as a mail reader reads it; `local_apps` `ff init --template sam`'s application and the small app, its page served from `site/` by `--site`; and `local_small_app` the small app whole, with its database and its cache, an order through to its e-mail and the nightly removing an old one.

### The way out

Leaving FF for AWS changes settings, not code. FF's functions are AWS Lambda's, its buckets S3's, its queues SQS's and its mail SES's, and AWS's own tools reach each one with only the endpoint changed. This section is the map; the sections after it give each part in full. In French: [Fonctions, comme AWS Lambda](fr/fonctions.md) and [Partir vers AWS](fr/partir-vers-aws.md).

**AWS's tools against FF.** Each tool takes FF's endpoints as configuration, outside the code, and the move to AWS removes them:

| Tool | FF's endpoints | On AWS |
|---|---|---|
| AWS CLI v2, AWS's SDK for JavaScript v3, boto3 | The variables `ff keys create` prints: the key, `AWS_REGION`, and `AWS_ENDPOINT_URL_LAMBDA`, `_S3`, `_SQS`, `_SESV2` and `_SNS`. Or a profile of `~/.aws/config` with a `services` section (below) | The variables unset, or a profile without `services` |
| The AWS CLI, one command | `--endpoint-url <endpoint>` | The option dropped |
| An SDK's client made in code | `endpoint` (JavaScript) or `endpoint_url` (boto3) in its options, which puts FF in the code: prefer the variables | The option removed |
| A function's own code, running on FF | Nothing to do: FF gives each function every endpoint's variable, with a key of its own | Nothing to do: the function's role gives the SDK its credentials, and the SDK finds AWS's endpoints |
| OpenTofu and Terraform, with AWS's provider | The provider block's `endpoints` and five `skip_*` settings ("Terraform", below) | Those lines removed, and an AWS region |
| A SAM template | `ff deploy template.yaml`, which reads SAM's subset itself, as FF has no CloudFormation ("SAM templates", below) | `sam deploy` |
| AWS's SDK for JavaScript v2, which AWS no longer supports | It reads no variable or profile for an endpoint: `endpoint` in each client | The option removed |

**A profile with a `services` section,** as AWS's CLI and SDKs read it, keeps FF's endpoints in one place. On AWS, the same profile without its `services` line, or AWS's own profile:

```ini
# ~/.aws/config; the key goes in ~/.aws/credentials, under [ff]
[profile ff]
region   = tn-tunis-1
services = ff-endpoints

[services ff-endpoints]
lambda =
  endpoint_url = http://localhost:3006
s3 =
  endpoint_url = http://s3.localhost:3002
sqs =
  endpoint_url = http://localhost:3003
sesv2 =
  endpoint_url = http://localhost:3005
```

Then `AWS_PROFILE=ff aws lambda list-functions`, or `--profile ff`. In production the endpoints are `https://lambda.<domain>` and the others, as `GET /me` gives them with the account (`aws`), and as the console's Account page lists them. The versions checked are pinned: the AWS CLI 2.34.32, the SDK for JavaScript 3.1156.0 and boto3 1.43.118; L4 checks a profile like this one against Lambda's endpoint.

**Versions and aliases** are Lambda's ("Versions, as Lambda's", above): a version published is frozen, an alias names one and can give a second one a share of its calls, and a function's URL, schedules, queues and buckets' events can each go through an alias. A release moved by steps, with the AWS CLI:

```bash
aws lambda publish-version --function-name hello                     # version 2, the code as it is
aws lambda update-alias --function-name hello --name live --function-version 1 \
  --routing-config '{"AdditionalVersionWeights": {"2": 0.1}}'         # a tenth of live's calls to version 2
aws lambda update-alias --function-name hello --name live --function-version 2 \
  --routing-config '{"AdditionalVersionWeights": {}}'                 # then all of them
```

**Terraform, SAM, the export.** Three ways to describe the same functions, queues and buckets, each of which AWS takes too:

1. **Terraform:** `ff init <name> --template terraform` writes a project that OpenTofu and Terraform apply on FF with AWS's provider, and on AWS once its provider block is changed ("Terraform", below).
2. **SAM:** `ff deploy template.yaml` takes FF's subset of SAM: functions, their events, queues, buckets, and their outputs; `ff doctor template.yaml` names what is outside it ("SAM templates", below, and [the page of its own](sam-templates.md)).
3. **The export:** `ff export <folder>` writes the account as both, a SAM template and a Terraform project, with each function's code, its role and a runbook; the template deploys back on FF too ("Moving to AWS: ff export", below).

**`ff doctor`** reads what would break on AWS, before the move:

- `ff doctor <folder>`: the function's code, such as an FF API key, FF's hosts and variables, and files written outside `/tmp`;
- `ff doctor template.yaml`: the template, what CloudFormation can't read, what is past Lambda's limits, and what `ff deploy` doesn't take;
- `ff doctor` in a Terraform project: its provider block's lines for FF;
- `ff doctor --deployed`: the account, what in it still points at FF, such as a URL that takes FF's keys or a domain on a site.

Errors stop a move. Warnings are for you to judge, and with `--strict` they fail too ("Check the code first", below).

**The differences, said plainly.** What FF does otherwise, by design:

1. **FF's regions, endpoints and account IDs are its own:** `tn-tunis-1`, FF's endpoints, and account numbers of FF's, in each ARN. They are configuration, never code: code that reads its region from `AWS_REGION`, as Lambda sets it too, moves unchanged; an ARN written out in the code, FF's region and account in it, has to change.
2. **No IAM.** A function's role is kept, without effect, and so are Lambda's permissions. FF's access keys decide who reaches what, each naming its functions, buckets and queues, as a policy names them. The export writes each function's role from what its keys used on FF.
3. **An account out of credit** is refused. FF's API answers `402 InsufficientCreditException`. Lambda's endpoint answers `429 TooManyRequestsException`, saying that the credit ran out. AWS has no such refusal: it bills.
4. **Not offered:** SnapStart, a VPC, X-Ray (`TracingConfig` takes `PassThrough` alone), code signing, layers, container images, file systems and KMS keys. Lambda's endpoint refuses each one, saying why, unless it is sent at its default, as AWS's tools send it. There is no CloudFormation: `ff deploy` reads SAM's subset itself. There is no Lambda@Edge either.
5. **47 of Lambda's operations aren't offered yet.** Each answers `UnknownOperationException`, naming it, and what FF offers instead where it does ("The 47 others refused, for later", below).
6. **A bucket's name is unique across FF,** as on S3, and FF refuses dots in it. The export makes each bucket's name a parameter, as the name may be taken on AWS.
7. **A secret is FF's own:** Lambda has variables alone. The export makes each secret a parameter CloudFormation doesn't show back (`NoEcho`), listed in `secrets.template.env` for you to fill, as FF never shows a secret's value; or keep it in AWS's Secrets Manager.
8. **Tracked, decided one by one:** AWS's additions of 2025 and 2026, Lambda Managed Instances, tenant isolation, durable functions, Lambda MicroVMs and Lambda Web Functions. None is offered: the operations Lambda's model has for them, its capacity providers' and its durable executions', answer as not offered yet (5), and `CreateFunction` refuses a field it doesn't take, such as tenant isolation's `TenancyConfig`, rather than ignore it.

### Functions through Lambda's API

AWS's CLI, its SDKs and Terraform's provider make, change and invoke functions on FF as on AWS Lambda, with only the endpoint changed ([ADR 0014](adr/0014-lambda-api.md)). The backend answers Lambda's API, its JSON at its dated paths, on a port of its own, `FF_LAMBDA_PORT` (3006), at `FF_LAMBDA_BASE` (`http://localhost:3006`; in production `https://lambda.<domain>`). Each request is signed with Signature Version 4 for `lambda` by one of the account's access keys that names functions ("An access key", under "Files in buckets", above): at `read` it lists and reads them, at `invoke` it calls them too, at `write` it makes, changes and deletes them, each change counted against the plan's changes a minute with FF's API's (`TooManyRequestsException` past them, with `Retry-After`). Another account's function answers as one that doesn't exist. A function's pods get `AWS_ENDPOINT_URL_LAMBDA` with a key of their own, which invokes the account's functions and does nothing else.

```bash
eval "$(ff keys create --name deployer --function '*' --function-access write | grep '^export ')"   # AWS_ENDPOINT_URL_LAMBDA among them
aws lambda create-function --function-name hello --runtime nodejs24.x --handler index.handler \
  --role arn:aws:iam::123456789012:role/hello --zip-file fileb://hello.zip    # State Pending; the role kept, without effect
aws lambda wait function-active-v2 --function-name hello
aws lambda update-function-code --function-name hello --zip-file fileb://hello.zip   # LastUpdateStatus InProgress, then Successful
aws lambda list-functions
aws lambda invoke --function-name hello --cli-binary-format raw-in-base64-out --payload '{"name": "Ada"}' \
  --log-type Tail --query LogResult --output text out.json | base64 -d    # the call's log, its START to its REPORT; its answer in out.json
```

`Invoke` answers as Lambda's. A call waited for (`RequestResponse`, the default) answers 200 with the function's answer as it returned it, `ExecutedVersion` naming what ran, `$LATEST` or a version, an alias's included; one that threw, timed out or failed to load answers 200 too, `FunctionError: Unhandled`, Lambda's error document as its payload, `{"errorType": …, "errorMessage": …}`, the stack trace in the function's log. `--log-type Tail` gives back the call's last 4 KB of log; `--client-context`, base64 of a JSON object, reaches the handler as `context.clientContext` in Node.js and `context.client_context` in Python. `Event` keeps the call in the function's queue, as FF's API's `"invocationType": "Event"`, and answers 202; `DryRun` checks it and answers 204. Refused as Lambda refuses: a payload past 6 MB, or an `Event`'s past 1 MB, `RequestEntityTooLargeException`; `$LATEST` while the function isn't `Active`, `ResourceConflictException` naming its state, a version running as it was published; past the plan's invocations per second, which count Lambda's calls with the API's and the URLs', `TooManyRequestsException` with `Reason: CallerRateLimitExceeded` and `Retry-After`, with no instance free, `Reason: ReservedFunctionConcurrentInvocationLimitExceeded`, and with the account's plan full of instances that are all running a call, `Reason: ConcurrentInvocationLimitExceeded`; once the account's credit ran out, 429 too, saying so. The function's history keeps each call, as one through FF's API.

**41 operations,** those AWS's tools call, as [the spike](../hack/spikes/lambda/README.md) recorded them, each answering now: functions, `CreateFunction`, `GetFunction`, `GetFunctionConfiguration`, `ListFunctions`, `UpdateFunctionCode`, `UpdateFunctionConfiguration`, `DeleteFunction` and `GetFunctionCodeSigningConfig`, which answers that there is none, FF signing no code; `Invoke`; versions and aliases, `PublishVersion`, `ListVersionsByFunction`, `CreateAlias`, `GetAlias`, `UpdateAlias`, with `RoutingConfig` sharing an alias's calls with another version, `DeleteAlias` and `ListAliases`, as FF's own ("Versions, as Lambda's" and "Aliases, as Lambda's", above); function URLs, `CreateFunctionUrlConfig`, `GetFunctionUrlConfig`, `UpdateFunctionUrlConfig` and `DeleteFunctionUrlConfig`, `$LATEST`'s or an alias's by `--qualifier`, and `ListFunctionUrlConfigs`, as FF's own ("A web address for a function", above), Lambda's `Cors` under its names, a second URL, a version's and an alias the function hasn't refused in Lambda's words; event source mappings, `CreateEventSourceMapping`, `GetEventSourceMapping`, `UpdateEventSourceMapping`, `DeleteEventSourceMapping` and `ListEventSourceMappings`, for a queue of the account, the function as it is, a version or an alias reading it, as FF's own ("A function reading a queue", above), its `FilterCriteria` too, what only streams and brokers take refused saying why unless sent empty, as the tools send their defaults, and a second mapping of a queue refused in Lambda's words; the settings of a function's asynchronous calls, `PutFunctionEventInvokeConfig`, `UpdateFunctionEventInvokeConfig`, `GetFunctionEventInvokeConfig`, `DeleteFunctionEventInvokeConfig` and `ListFunctionEventInvokeConfigs`, as FF's own ("Background work", above): FF keeps one for the function, which its versions and aliases follow too, so a version's or an alias's is refused, saying so; a function's dead-letter queue, `DeadLetterConfig` in `CreateFunction` and `UpdateFunctionConfiguration`, a queue of the account ("Background work", above); tags, `TagResource`, `UntagResource` and `ListTags`; and `GetAccountSettings`, the plan's limits and what the account uses; reserved concurrency, `PutFunctionConcurrency`, `GetFunctionConcurrency` and `DeleteFunctionConcurrency`, over the function's `maxInstances` ("Scaling", above); and permissions, `AddPermission`, `RemovePermission` and `GetPolicy`, a function's own policy, a version's or an alias's by `--qualifier`.

**Permissions are kept, without effect.** A statement added is kept as Lambda writes it and given back by `GetPolicy`, so that Terraform's modules and SAM's templates apply unchanged, but it opens nothing and closes nothing, as a function's role: FF's keys, and a URL's `AuthType`, decide who calls a function, and the account's own buckets, schedules and queues call it as they are told. A statement for `*` lets no one else call it; a key that may only read is refused `Invoke` with or without one. FF's API description says so too.

```bash
aws lambda add-permission --function-name hello --statement-id s3 --action lambda:InvokeFunction \
  --principal s3.amazonaws.com --source-arn arn:aws:s3:::photos    # kept as sent, without effect
aws lambda get-policy --function-name hello --query Policy --output text    # Lambda's policy document, the statement in it
aws lambda remove-permission --function-name hello --statement-id s3
```

**The 47 others refused, for later.** Each of Lambda's other operations, as its model has them, answers `400 UnknownOperationException`, naming it and saying FF doesn't offer it yet, and what FF offers instead where it does; every client shows it at once and none tries again:

```bash
aws lambda list-layers
# An error occurred (UnknownOperationException) when calling the ListLayers operation: FF doesn't offer ListLayers of Lambda's API yet. A function's zip carries its libraries.
```

- layers: `ListLayers`, `ListLayerVersions`, `PublishLayerVersion`, `GetLayerVersion`, `GetLayerVersionByArn`, `DeleteLayerVersion`, `AddLayerVersionPermission`, `GetLayerVersionPolicy` and `RemoveLayerVersionPermission`, a function's zip carrying its libraries ("Functions with dependencies", above);
- provisioned concurrency: `PutProvisionedConcurrencyConfig`, `GetProvisionedConcurrencyConfig`, `DeleteProvisionedConcurrencyConfig` and `ListProvisionedConcurrencyConfigs`, a function's `minInstances` keeping instances warm ("Scaling", above);
- invoking otherwise: `InvokeWithResponseStream`, and `InvokeAsync`, which AWS deprecated for `Invoke` with `InvocationType` `Event`;
- code signing's own operations: `CreateCodeSigningConfig`, `GetCodeSigningConfig`, `UpdateCodeSigningConfig`, `DeleteCodeSigningConfig`, `ListCodeSigningConfigs`, `ListFunctionsByCodeSigningConfig`, `PutFunctionCodeSigningConfig` and `DeleteFunctionCodeSigningConfig`;
- runtime management, `GetRuntimeManagementConfig` and `PutRuntimeManagementConfig`, and recursion's detection, `GetFunctionRecursionConfig` and `PutFunctionRecursionConfig`;
- AWS's additions of 2025 and 2026: capacity providers, `CreateCapacityProvider`, `GetCapacityProvider`, `UpdateCapacityProvider`, `DeleteCapacityProvider`, `ListCapacityProviders` and `ListFunctionVersionsByCapacityProvider`, and a function's scaling on them, `GetFunctionScalingConfig` and `PutFunctionScalingConfig`; durable executions, `ListDurableExecutionsByFunction`, `GetDurableExecution`, `GetDurableExecutionHistory`, `GetDurableExecutionState`, `CheckpointDurableExecution`, `StopDurableExecution`, `SendDurableExecutionCallbackSuccess`, `SendDurableExecutionCallbackFailure` and `SendDurableExecutionCallbackHeartbeat`; resource-based policies, `PutResourcePolicy`, `GetResourcePolicy` and `DeleteResourcePolicy`.

A request that is none of Lambda's operations answers the same, with its method and its path. Each refusal comes once the request's key is known to be good, so that an unsigned request learns nothing. The list follows Lambda's model as botocore 1.43.118 has it ([`BE/src/lambda/lambda-api-model`](../BE/src/lambda/lambda-api-model/operations.json)); the backend's tests check that each of its operations reaches its own name, and that this section names each one.

**In the console,** a function's page has its AWS CLI commands to copy: the region and Lambda's endpoint to export, beside one of the account's access keys, then the function read, called with its log, given new code and published as a version, by its name. The Account page lists FF's region and its endpoints, one for each service, and the variables to export, as `GET /me` gives them with each account (`aws`).

### Terraform

`ff init <name> --template terraform --runtime nodejs|python` writes an app's Terraform project that OpenTofu and Terraform's CLI apply on FF with AWS's own provider and, with only its provider block changed, on AWS. Its four modules, in `modules/`, each used once by `main.tf`: a function with a URL anyone may call on its alias `live`, which each change of its code publishes and moves, and its asynchronous calls' settings; a queue with its dead-letter queue and a function reading it; a bucket whose new files run a function, with S3's permission; a site, a bucket with its website configuration, its files from `site/`. Its code is in `src/`, its README says the rest. `ff init` reads FF's region and endpoints, and the account, from `GET /me`, asks the API nothing more, and prints the command of the key the provider takes:

```bash
ff init shop --template terraform --runtime nodejs
cd shop
eval "$(ff keys create --name shop-terraform --function shop-api --function shop-jobs --function shop-uploads --function-access write \
  --bucket shop-uploads --bucket shop-site --queue shop-jobs --queue shop-jobs-dead-letters | grep '^export ')"
tofu init && tofu apply                          # or terraform's: 22 resources
tofu plan                                        # No changes.
curl "$(tofu output -raw api_url)"               # the API, on its alias live
aws s3 cp ./photo.jpg s3://shop-uploads/in/photo.jpg   # runs shop-uploads with S3's event
aws s3 rm s3://shop-uploads --recursive && tofu destroy   # a bucket that holds files isn't deleted, as on S3
```

**A key reaches what it names,** as an IAM policy does: this one the project's three functions at `write`, its two buckets and its two queues, named before they are made. A function, bucket or queue added to `main.tf` needs a key that names it too.

**The provider block,** in `providers.tf`, as `ff init` writes it here:

```hcl
provider "aws" {
  region = "tn-tunis-1"

  # FF: from here...
  skip_credentials_validation = true   # no STS to check the key with
  skip_requesting_account_id  = true   # nor to ask the account's ID of
  skip_metadata_api_check     = true   # no instance metadata service
  skip_region_validation      = true   # FF's region isn't in AWS's list
  s3_use_path_style           = true   # FF's S3 at the endpoint's path, http://s3.localhost:3002/<bucket>
  endpoints {
    lambda = "http://localhost:3006"
    s3     = "http://s3.localhost:3002"
    sqs    = "http://localhost:3003"
    sesv2  = "http://localhost:3005"
  }
  # ...to here.
}
```

The provider resolves names with Go's own resolver, which finds `localhost` but, on a machine without one that knows its subdomains, not `s3.localhost` (`no such host`): there, `s3 = "http://127.0.0.1:3002"`, which FF's S3 takes path-style. In production the endpoints are `https://lambda.<domain>` and the others, as `GET /me` gives them.

**Kept without effect,** so that the modules apply unchanged on both: each function's role, an ARN of the account's, as FF has no IAM and a function's own key stands for it; Lambda's permissions, the two the provider adds for a URL anyone may call and the one that lets S3 call a function ("Permissions are kept, without effect", above); a site's bucket policy and public access block, as on FF a website configuration alone makes a bucket public. **What the provider waits for:** a new queue about 25 seconds, as it reads it until it has its attributes six times; and the plan's changes a minute, 60 on the Starter plan, Lambda's own and the API's together: over them, Lambda's endpoint answers `TooManyRequestsException` with `Retry-After`, which the provider retries until each change goes through. **A bucket's ARN** the provider builds from its region's partition, of which FF's region has none (`arn::s3:::photos`, which a permission's `source_arn` refuses): the modules write it in AWS's, `arn:aws:s3:::photos`, as a project's other ARNs are.

**Moving to AWS:** in `providers.tf`, an AWS region, the lines between the two "FF" comments removed, and `function_role` set to `null`, so that each module makes its function's role; then `apply` with an AWS account's key. `ff doctor` in the project's folder names what is left of FF's: the `endpoints` block an error (`provider-endpoints`), each of the five settings a warning (`provider-setting`), Terraform's `.terraform/` left out, the functions' code read as for any move (below). `hack/e2e-aws-tools.sh` applies the project, calls each part, plans it again, destroys it and readies it for AWS, with OpenTofu and with Terraform's CLI ("Run the tests", in [Everyday tasks](#5-everyday-tasks)).

### SAM templates

`ff deploy template.yaml` makes a SAM template's functions, queues and buckets on FF as `sam deploy` makes them on AWS, in a stack FF keeps: each logical ID with its type and the FF resource it made, so that the next deploy changes what the template changed and deletes what it no longer has. `ff init <name> --template sam --runtime nodejs|python` writes one to start from, `sam init`'s hello world as FF takes it: `template.yaml`, its function in `hello-world/` (`hello_world/` in Python) with a URL anyone may call where `sam init`'s has an API Gateway REST API, which FF hasn't, its event a URL's request, and `samconfig.toml`, which names the stack, for `sam deploy` too. [SAM templates on FF](sam-templates.md) lists FF's subset of SAM, and what of `sam init`'s hello world changes.

```bash
ff init shop --template sam --runtime nodejs
cd shop
ff deploy template.yaml                       # the stack samconfig.toml names, shop: the function and its URL, the outputs printed
curl <HelloWorldApi>                          # the function's URL, the output HelloWorldApi: {"message":"hello world"}
ff deploy template.yaml --yes                 # after a change: what changed changes; what the template no longer has is deleted
ff delete-stack shop --yes                    # the stack, with what it made, as sam delete
```

**What it takes** is FF's subset of SAM ([the page of its own](sam-templates.md), [ADR 0016](adr/0016-sam-templates.md)), and `ff doctor template.yaml` says what is outside it: `Globals`; `Parameters`, from `--parameter-overrides`, else `samconfig.toml`, a parameter not given keeping the stack's last value, else its Default, as `sam deploy` gives them; `!Ref`, `!GetAtt`, `!Sub`, `!Join` and the pseudo parameters, FF's region and account; and, so far, `AWS::Serverless::Function`: its `CodeUri`, a folder built as `ff deploy <folder>` builds one, or a .zip deployed as it is; `Handler`, `Runtime`, `MemorySize`, `Timeout`, `Description`, `Environment`, `Tags`; `ReservedConcurrentExecutions`, the most instances it runs, and `ProvisionedConcurrencyConfig`, those kept running; `FunctionUrlConfig`; `AutoPublishAlias`, a version published at each deploy and the alias moved to it, the URL then the alias's; `EventInvokeConfig`; `DeadLetterQueue`, a queue or a topic of the account; and its events: `Schedule` and `ScheduleV2`, one of the function's schedules; `SQS`, the function reading a queue, the template's or the account's; `SNS`, a topic's messages, which call it or go through a queue it reads; `HttpApi`, the routes of one function, which go to its URL; `S3`, its bucket's notification. `AWS::SQS::Queue`: a standard queue with its attributes, its dead-letter queue and its tags, `!Ref` of it in a function's variables the URL functions reach inside the cluster, and in `Outputs` the public one. `AWS::SNS::Topic` and `AWS::SNS::Subscription`: a topic, standard or FIFO, and the queues, functions and addresses that get its messages, each with its filter. `AWS::S3::Bucket`: a bucket with its tags, its site (`WebsiteConfiguration`, which `ff sites deploy` then fills) and its notifications to the account's functions, queues and topics, `!GetAtt` of its `Arn`, `DomainName` and, in `Outputs`, its site's `WebsiteURL`. `Policies` are read and left for AWS, `AWS::Lambda::Permission`, `AWS::SQS::QueuePolicy`, `AWS::SNS::TopicPolicy` and `AWS::S3::BucketPolicy` kept without effect, and the `Outputs` printed once FF knows what they name, a function's URL and its version among them. `sam build`'s `.aws-sam/build/template.yaml` is taken too: its folders, built already, are deployed as they are, and `samconfig.toml` is the project's, two folders up.

**A function's name** is its `FunctionName`, else the one the stack's last deploy gave it, else one made CloudFormation's way, the stack's name, the logical ID and 12 random letters and digits, within Lambda's 64 characters. A function of that name in no stack, or in another, is refused: `ff deploy` doesn't take it over.

**Every problem first,** in one refusal that changes nothing: the template's, each at its line; its parameters'; a value that can't be known before the deploy, such as a function's URL in a variable; a variable with the name of one of the function's secrets, which stay with `ff secrets`, out of the template; a handler the code hasn't; a schedule's expression FF's parser wouldn't take; a queue, a topic or a function the account hasn't and the template doesn't make; two notifications of a bucket that could both take one event; a queue, a topic or a bucket of the template's name that the account has outside the stack. When the template no longer has what the stack's last deploy made, `ff deploy` then asks before deleting it, and a script says `--yes`. The template's buckets are made or changed first, with their sites, then its queues, each dead-letter queue before the queues that use it, then its topics; then each function is created or updated with what changed, as `ff deploy` does one, then its instances, its alias, its URL, its asynchronous calls' settings, its schedules and the queues it reads; then the subscriptions to topics and each bucket's notifications; what the template no longer has is deleted last, the subscriptions, the functions, the buckets, the topics and the queues, as CloudFormation cleans up, a bucket with files stopping the deploy there, saying how to empty it. The stack is saved as the deploy goes: one stopped halfway leaves what it made in the stack, and the next updates it. `ff get` names a function's stack, and the console says it on the function's page, since a change made elsewhere the next deploy undoes. `--output json` gives each bucket's, queue's, topic's, function's and subscription's action and changes, each site's address, each function's version and URL, what was deleted, and the outputs.

### Templates

`ff init <name> --template <template> --runtime nodejs|python` writes an app to start from, the same in Node.js and in Python; `ff init --list` names them, each with what it makes. Each is a SAM template inside FF's subset, so that the same folder runs here with `ff local start`, on FF with `ff deploy` and on AWS with `sam deploy`, its code unchanged:

| Template | What it makes | What of SAM it uses |
|---|---|---|
| `sam` | `sam init`'s hello world, as FF takes it | One function and its URL |
| `rest-api` | A REST API at a function's URL, its items in PostgreSQL | A URL with CORS for one origin, a parameter |
| `cron-job` | A job each morning, reporting what its bucket got the day before | A `Schedule` event, a bucket, a queue of its failed runs by `EventInvokeConfig` |
| `queue-worker` | A URL taking jobs into a queue, a worker reading it in batches | An `SQS` event, a dead-letter queue by `RedrivePolicy`, a parameter |
| `fan-out` | One message, several functions: orders published to a topic, a receipt and a delivery made of each | An `AWS::SNS::Topic`, two subscriptions, one with a filter, two `SQS` events, one dead-letter queue, a parameter |
| `site-with-api` | A page on a bucket's site, its API at a function's URL, a guestbook | A URL open to any page, a bucket for its entries, a bucket that is a site |
| `image-resize` | An image put in a bucket makes a WebP thumbnail beside it | An `S3` event filtered by prefix, `sharp` and Pillow, native |
| `webhook` | Orders paid through Konnect, its notifications received right | A URL, three parameters, two secrets out of the template |

Each folder has the same shape: `template.yaml`; `src/`, the functions' code, its libraries pinned; `tests/`, outside `src/` so that they aren't deployed, with stand-ins for the database, the buckets, the queues or Konnect, run with `node --test` or `python3 -m unittest` and nothing else running; `events/`, the events the functions get, for `ff invoke --data @events/…` and `sam local invoke --event`; `samconfig.toml`, which names the stack; a `.gitignore`; and a README whose three sections, "Here", "On FF" and "On AWS", give the commands for each place. [SAM templates on FF](sam-templates.md) lists them with what of the subset each uses.

- **Their libraries here** are installed for Linux, as Lambda's and FF's runtimes are: `npm ci --os=linux --cpu=x64 --libc=glibc` in Node.js, whatever this machine is, so that `ff local start` loads them in its containers. `image-resize`'s `sharp` and Pillow are native: `ff deploy --container` builds them in the runtime's image and `samconfig.toml`'s `use_container` has `sam build` do the same; on macOS and Windows that needs Docker Desktop.
- **A database and a key are secrets on FF,** never in the template: `ff db create <name> --secret-for <function>` sets `DATABASE_URL`, and `ff secrets set <function> KONNECT_API_KEY` Konnect's key. Here they come from `--with postgres` and `.env.local`; on AWS they are parameters CloudFormation doesn't show back, as each README shows.
- **`queue-worker`'s API passes its call's trace on** with each job, its SDK's client sending `X-Amzn-Trace-Id`, which SQS keeps with the message, so that the worker's call joins the API's trace and `ff trace` shows a job from one to the other ([Following one request](#following-one-request-ff-trace)).
- **`fan-out` gives each function a queue of its own** between it and the topic, where a function's `SNS` event would have the topic call it: a queue keeps an order its function failed, and gives it back to that function alone, while the other's work is done. A batch names the orders it failed, which a call from a topic can't.
- **`webhook` receives a payment provider's notification as it should be received:** each one kept as it came, the payment asked of Konnect itself, never the notification's or the browser's word, and each order paid once, by its reference. Its README says why each rule is there. Here it runs against `ff local konnect`, its order paid at the stand-in's page and its webhook tried against each fault.

The `ff` suite's `template_*` sections deploy each of the seven after `sam` on FF, call it and delete its stack, and run each here as its README says.

### FF from your AI coding agent: ff mcp

`ff mcp` gives an AI coding agent on your machine ff's commands as its tools, by the Model Context Protocol (version 2025-11-25) on stdin and stdout: Claude Code, Cursor, VS Code's agent and the others that run a local MCP server. Each tool runs one command with your profile's login or key, as if you typed it, and answers with the command's `--output json` document. The agent reads your functions' logs, calls and metrics, the account's usage and balance, and what `ff doctor` finds; with `--allow-write`, it deploys and calls them too. The server runs only while the agent runs it, holds nothing and opens no port.

```bash
claude mcp add ff -- ff mcp                          # Claude Code: the tools that read
claude mcp add ff -- ff mcp --allow-write            # and those that change the account
claude mcp add ff-work -- ff --profile work mcp      # another profile, or --account, before mcp
claude mcp add --scope project ff -- ff mcp          # in the project's .mcp.json, for everyone working on it
```

Cursor reads `.cursor/mcp.json` in the project (or `~/.cursor/mcp.json`), and VS Code `.vscode/mcp.json`; both run the same command:

```json
{ "mcpServers": { "ff": { "command": "ff", "args": ["mcp"] } } }
```

```json
{ "servers": { "ff": { "type": "stdio", "command": "ff", "args": ["mcp"] } } }
```

**What an agent may do:**

| Tools | The commands they run |
|---|---|
| `ff_list_functions`, `ff_get_function`, `ff_logs`, `ff_history`, `ff_trace`, `ff_metrics` | `ff list`, `ff get`, `ff logs` (not `--follow`: a tool's call ends), `ff history`, `ff trace`, `ff metrics` |
| `ff_usage`, `ff_balance` | `ff usage`, `ff balance` |
| `ff_list_queues`, `ff_get_queue`, `ff_list_topics`, `ff_get_topic`, `ff_list_subscriptions`, `ff_list_buckets`, `ff_get_bucket`, `ff_list_databases`, `ff_get_database`, `ff_list_caches`, `ff_get_cache` | `ff queues`, `ff topics`, `ff buckets`, `ff db` and `ff caches`, `list` and `get`; `ff topics subscriptions` |
| `ff_doctor` | `ff doctor`, on a folder, a file or a template, or `--deployed` |
| **With `--allow-write`:** `ff_deploy`, `ff_invoke`, `ff_set_env`, `ff_publish`, `ff_set_alias`, `ff_send_to_queue`, `ff_redrive_queue`, `ff_publish_to_topic`, `ff_deploy_site` | `ff deploy`, `ff invoke`, `ff env set`, `ff publish`, `ff alias set`, `ff queues send`, `ff queues redrive`, `ff topics publish`, `ff sites deploy` |

**Never:** a delete, a key, `ff api-keys`, `ff secrets set` and `ff login`. Those stay a person's commands, as a secret's value would pass through the agent, and an agent shouldn't delete. `ff deploy`'s `--yes` isn't among the tool's options: a deploy that would delete what a template no longer has asks first, the agent can't answer, and it stops. Without `--allow-write` the agent still sees the tools that change the account, and a call answers that `ff mcp` was started without it, so it can tell you what to add.

**How a call goes:**

- **A tool's arguments are its command's options,** as `--help` describes them, named as FF's JSON names them (`requestId`, `parameterOverrides`); a path is relative to the folder the agent started `ff mcp` in, which its instructions name.
- **Its answer is the command's JSON document:** a list, or a log's lines, under a key such as `functions` or `lines`; the warnings you'd see in a terminal under `warned`. A command that fails answers with its message and exit code, as `--output json` writes them, and the session goes on.
- **stdin belongs to the protocol** while `ff mcp` runs, so a value a command would read from stdin is refused: an event or a body is given itself or as `@file`, and a variable as `KEY=value`.
- **The list of tools needs no login:** an agent starts before `ff login`, and a call then says to log in, as the command would.
- **A long call,** such as a deploy that builds in a container, may outlast what an agent waits for a tool: Claude Code waits as long as `MCP_TOOL_TIMEOUT` says, in milliseconds.

`cargo test` runs scripted sessions, in `ff` itself and over a pipe against a scripted API; the `ff` suite's `mcp` section runs a small client over a pipe against FF: the tools listed, a deploy refused without `--allow-write`, then allowed, called and read.

### Following one request: ff trace

A request often runs more than one function: a function's URL takes a job into a queue, a worker reads it, and the worker calls another. Each call is part of a trace, as AWS X-Ray names one ("Follow one request", above, says where a trace starts and what joins it), and `ff` shows a trace's calls together, whichever functions they ran:

```bash
ff history orders-api                                  # each call with its trace, in the TRACE column
ff trace 1-6912b0a3-5f1e2d3c4b5a69788796a5b4           # the trace's calls as a timeline
ff logs --trace 1-6912b0a3-5f1e2d3c4b5a69788796a5b4    # their lines, across the functions, each named
ff logs orders-worker --trace 1-6912b0a3-5f1e2d3c4b5a69788796a5b4    # one function's lines of it
```

A job's trail: the API's call at its URL, through the alias `live`; the worker's first try, which failed; its second, once the queue's visibility timeout gave the job back; and the e-mail the worker then asked for, calling `orders-mailer` with `InvocationType: Event`:

```text
Trace 1-6912b0a3-5f1e2d3c4b5a69788796a5b4: 4 calls of 3 functions, from 2026-11-10 09:15:03 UTC, over 12.13 s

AT        TIMELINE                  FUNCTION         SOURCE                  STATUS     DURATION  REQUEST ID
+0 ms     █                         orders-api:live  url                     COMPLETED  84 ms     3f9c2a1e-8b7d-4c6a-9e5f-1a2b3c4d5e6f
+120 ms   ███                       orders-worker    sqs, queue orders-jobs  ERROR      1.21 s    7d1e5c1a-0b2c-4d3e-8f9a-0b1c2d3e4f5a
+11.40 s                        ██  orders-worker    sqs, queue orders-jobs  COMPLETED  640 ms    9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d
+12.10 s                         █  orders-mailer    async, attempt 1        COMPLETED  35 ms     1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e
```

- **The timeline** has a row a call: its start after the first call's, its bar on the trace's span, the function with the alias or the version that ran, how it came (a queue's batch, an asynchronous call's attempt, a schedule, a bucket, or the call whose record it is), its status, its duration and its request ID. The ID is taken as `ff history` shows it, or as the header gives it, `Root=1-…;Parent=…`. A trace of more than 1,000 calls shows its first, with a warning; `--output json` gives the API's answer.
- **A trace's logs** are each call's lines, read by its request ID, by time, each naming its function; `--grep` narrows them, and a function's name keeps its lines alone. The trace's calls choose the window, so `--tail`, `--since`, `--start`, `--end`, `--all` and `--follow` don't go with `--trace`.
- **In the console,** a call in a function's history has a "Trace" link beside "Its logs", to the trace's page: its calls by time, each with its bar, its status, its function, how it came, its duration, and a link to its logs.
- **For `ff mcp`,** `ff_trace` reads a trace, and `ff_logs` takes `trace`.

**A function's own calls join its trace** when they send it in `X-Amzn-Trace-Id`. AWS's SDKs do that on AWS Lambda, where `AWS_LAMBDA_FUNCTION_NAME` is set, but not on FF, so the function tells its client, in two lines: SQS keeps the header with the message as its `AWSTraceHeader`, and the worker's call joins the trace, on FF as on AWS. The same lines on a Lambda client have a function called with `Invoke` join it. The `queue-worker` template has them, each with its test:

```js
// Node.js, AWS's SDK v3: a middleware on the client, reading the call's trace at each request.
sqs.middlewareStack.add((next) => (args) => {
  if (process.env._X_AMZN_TRACE_ID) args.request.headers['X-Amzn-Trace-Id'] ??= process.env._X_AMZN_TRACE_ID;
  return next(args);
}, { step: 'build', name: 'passTraceOn' });
```

```python
# Python, boto3: botocore's event hook, reading the call's trace at each request.
def add_trace(params, **_):
    if os.environ.get("_X_AMZN_TRACE_ID"):
        params["headers"].setdefault("X-Amzn-Trace-Id", os.environ["_X_AMZN_TRACE_ID"])

sqs.meta.events.register("before-call", add_trace)
```

On AWS Lambda the SDK's own header comes first and these leave it as it is, so the code is the same in both places. `cargo test` runs `ff trace` and `ff logs --trace` against a scripted API; the `ff` suite's `template_queue_worker` section follows a job of the deployed template from the API's call to the worker's, in `ff history`, `ff trace` and `ff logs --trace`.

### Moving to AWS: ff export

FF's functions are AWS Lambda's, its buckets S3's, its queues SQS's, its mail SES's: an account moves to AWS with its code as it is. `ff export` writes what the move needs in a new folder, from the account's own resources, with `functions:read` and the other services' reads:

```bash
ff export ./to-aws                                            # every function, queue and bucket of the account
ff export ./to-aws --functions orders-api,orders-receipts     # those, with the queues and the buckets they call, read or use
ff export ./to-aws --with-values                              # the functions' variables' values in the template, not parameters
```

| In the folder | What it holds |
|---|---|
| `template.yaml` | An AWS SAM template: each function with its role, its URL, its schedules, the queues it reads, the topics that call it and its settings for calls that don't wait; the queues; the topics, with what gets their messages and the policies that let AWS deliver them; the buckets, with their events, each one's name a parameter, S3's names being everyone's. A function's variable that holds a bucket's name takes that parameter, one that holds a queue's name, URL or ARN the queue's own, and one that holds a topic's ARN the topic's, so that what changes on the way reaches the code |
| `template-before-copy.yaml` | The same without the buckets' events, for the first deploy, so that copying their files calls nothing |
| `terraform/` | The same for OpenTofu or Terraform with AWS's provider, and `terraform.tfvars.example`, its values to fill; use it or the template, not both |
| `code/` | Each function's zip as Lambda runs it, inline TypeScript as the JavaScript FF ran |
| `secrets.template.env` | The values the template takes and the export doesn't write, a line each: the functions' variables, unless `--with-values`, but those that name a bucket, a queue or a topic, and their secrets, which FF never shows back |
| `data/` | How each kind of resource the account has moves, a page each, the account's names at its top: the functions (`lambda.md`, with your domains in front of a function URL), the databases, the caches, the mail, the queues, the topics, the sites, and `s3-sync.sh` for the buckets' files |
| `MIGRATION.md` | The account's runbook, in the order that works: the data, then the queues and the topics, then the functions, each still served by FF until its callers move; and what the template changes on the way or leaves to you |

**Each function's role** allows what its keys used on FF, which FF notes once a day for each bucket, queue, topic and mail identity, by the service's operation (`GetObject`, `SendMessage`, `Publish`, `SendEmail`): SAM's policy templates where the function did what one is for, each on its one bucket, queue or topic (`S3ReadPolicy` for a bucket it read, `SQSSendMessagePolicy` for a queue it sent to, which it then can't read, `SQSPollerPolicy` for one it received from, `SNSPublishMessagePolicy` for a topic it published to), and statements for the rest, such as `ses:SendEmail` on the identity it sends as. In `terraform/`, the same, action by action. A use FF never saw, such as a monthly job's that hasn't run since FF began noting, AWS refuses with `AccessDenied` until the function's `Policies` allow it: `MIGRATION.md` says the days the uses span.

**Versions and aliases:** the export has each function's code as it is, `$LATEST`'s. Its alias naming `$LATEST`, the first by name if it has several, becomes the template's `AutoPublishAlias` and Terraform's `aws_lambda_alias`, which each deploy points at a new version of the code; the function's URL, schedules, queues read and settings for calls that don't wait then go through it, as SAM attaches them to it. A function kept warm without one gets `live`, which holds its provisioned concurrency. `MIGRATION.md` says the rest, each with the AWS CLI's command that makes it on AWS: another alias naming `$LATEST`; an alias naming a version, whose code the export hasn't; an alias's own URL, with its domains, whose callers the cutover moves with the function's; and a schedule, a queue reader, a bucket's notification or a destination that names a version or an alias the files don't publish, which the files have call the function, or the alias they publish. `ff doctor --deployed` names an alias's URL that takes FF's keys, and its domains, as it names the function's.

**Check the code first:** `ff doctor <folder>` reads a function's code, its libraries' folders and `.env` files left out, and names each line that works on FF and not on AWS Lambda, as `file:line: level: message [check]`. An error stops a move: an FF API key in the code (`ffk_…`), a secret to revoke, and a folder over Lambda's 250 MB unzipped. A warning is yours to judge: a variable FF's runtime sets (`FUNCTION_NAME`, which Lambda calls `AWS_LAMBDA_FUNCTION_NAME`) or one starting with `FF_`; FF's hosts, your profile's domain and the cluster's `.svc.cluster.local`; `event.body` read as an object, as FF's original event gave the payload ([ADR 0007](adr/0007-function-events.md)); a file written outside `/tmp`, which is all Lambda lets a function write; and a TypeScript handler without its JavaScript, which `ff package --compile` makes. A `template.yaml` beside the code is read as CloudFormation reads it: what CloudFormation can't read is an error at its line, and so is a function's memory or timeout beyond Lambda's (128 to 10,240 MB, 900 s); a runtime Lambda has deprecated, Node.js 20 or Python 3.10 and older in November 2026, is a warning, and an error once Lambda creates no function on it; a TypeScript handler is a warning there too, unless its `Metadata: BuildMethod: esbuild` has `sam build` compile it. What `ff deploy` wouldn't take of it is named as well, by `ff`'s own reading of the template: each piece outside FF's subset of SAM is a warning, since AWS takes it (`sam init`'s `Api` event, `Conditions`, layers, DynamoDB tables, IAM's resources, a runtime FF hasn't), and a name that names nothing an error, as CloudFormation would refuse it; a parameter's value is the one `sam deploy` would use, from `--parameter-overrides` or else `samconfig.toml`, and one CloudFormation would refuse is an error. A Terraform project's `.tf` files are read for their AWS provider block: an `endpoints` block is an error, and each setting FF needs (the four skips, `s3_use_path_style`) a warning ("Terraform", above), `.terraform/` left out. It reads lines, not what the code means, so a finding is a line to look at. It exits 1 on an error, and with `--strict` on a warning too, for a CI job; `--output json` lists the findings.

**What still points at FF:** `ff doctor --deployed` reads the account as `ff export` does and names, a line each, what a move has to change that the code doesn't show: a function that gets FF's original event, or whose name is outside Lambda's rule; one kept warm, which AWS bills as provisioned concurrency; a URL that takes FF's API keys, where AWS asks for a request signed with AWS's keys; a domain on a URL or a site, which moves behind CloudFront; a function whose key reached FF's S3, SQS, SNS or SES, from its key's daily uses; and, for an owner, the account's storage keys, with when each was used last. Each is a warning: with `--strict`, it fails until nothing points at FF any more, the last step of a move.

**Back on FF, in another account:** the template deploys on FF too, as `sam deploy` takes it: `ff deploy template.yaml --stack-name <stack> --parameter-overrides <name>=<value> …` in the folder makes the same functions, with their code, variables and URLs, the same queues, the same topics with their subscriptions, and the same buckets, which the `ff` suite checks through FF's API. An https address subscribed confirms again, to the new account. Give each bucket's parameter a name of your own, as a bucket's name is its own across FF, and the values of `secrets.template.env`: a secret comes back a variable, as Lambda has no other: to keep it a secret on FF, take it out of the template and give it with `ff secrets set`. The schedules stay off until `ScheduleState=ENABLED`, and an alias that names a version stays out, as `MIGRATION.md` says.

**Check it before you deploy:** `sam validate --lint --region <your region>` in the folder; with Terraform, `tofu init && tofu validate` in `terraform/`. Then `MIGRATION.md`, step by step: the schedules stay off at AWS (`ScheduleState`, or `schedule_state` in `terraform.tfvars`) until FF's are disabled, so that none runs on both, and FF serves each caller until it moves. In French: [Partir vers AWS](fr/partir-vers-aws.md).

## 4. Look inside the cluster

```bash
source hack/k8s/env.sh                                   # kubectl from hack/bin, the dev cluster's kubeconfig
NS=ff-t-$(printf %s 000000000001 | sha256sum | cut -c1-12)   # the dev account's namespace (FF_DEV_ACCOUNT_ID)
kubectl -n "$NS" get deployments,pods,services
```

Each function is a Deployment and a Service named `fn-<id>`. Its code is an image in the cluster's registry, inline code's too, which its pods mount read-only at `/var/task`, and which `kubectl -n "$NS" get deployment fn-<id> -o jsonpath='{.spec.template.spec.volumes[?(@.name=="code")].image.reference}'` names: `ff-dev-registry:5000/ff-code/<account>@sha256:…`, the same image for the same code. A function deployed before 2026-10-21 keeps its code in an immutable ConfigMap `fn-<id>-<hash>` until its next update, which deletes it.

**Logs.** Each function pod logs:
- Lambda-style `START`, `END`, and `REPORT` lines, with duration and memory, for every invocation;
- your own `console.log` or `print` output;
- errors, as one JSON line with the stack trace.

The logs belong to the current pod, so a rollout starts them afresh.

```bash
kubectl -n "$NS" logs deploy/fn-$ID
```

Without cluster access, `GET /functions/:id/logs` gives the same lines, from the log store (P-43), which keeps them after the instance that wrote them is gone: a function scaled to zero still has its lines. It gives a page: the newest 200 lines of the window, or `limit` up to 1,000 (`tail`, its older name, still works), oldest first.
- **The window** runs from `start` (RFC 3339), or `sinceSeconds` ago, to `end`, or now. It never starts before the plan's log retention, 14 days on the Starter plan: a window wholly older than that has no lines.
- **`q`** keeps the lines with a phrase, as whole words and with its case: `q=time out` finds "a time out here", not "timeout". **`requestId`** keeps one call's lines: the invocation's `id` in the history.
- **`next`** is set when there are older lines: pass it as `cursor`, with the same parameters, for the page before.
- **Each line** has its time to the nanosecond (UTC), the instance that wrote it, its stream (`stdout` or `stderr`), and the request ID of the call it belongs to: from the call's `START` line to its `REPORT`. Everything a call writes before it returns comes before its `END`, in both runtimes. Lines outside a call, such as a cold start's, have none. So do lines written after the handler returned, by a timer or a promise it left running, unless the next call has started: they get its ID.
- **The account's limit** keeps 2,000 lines and 1 MiB a second. Past it, lines are dropped, and the page then has a line with stream `ff` and no instance: "FF dropped N of this function's log lines written at …".
- A line longer than 16,384 bytes is cut at the start of a character, and ends with ` …[truncated]`.

Every member of the account reads them, and so does an API key with `logs:read`; another account's function answers 404. When the store can't be reached, the answer is 503: try again in a minute. The [Kubernetes dev guide](kubernetes-dev-guide.md#the-log-pipeline) shows how to query the store directly.

**In the console,** the function page's Logs tab shows the same lines: a time range, a phrase, one call's lines (a line's request ID, or the Logs link of a row of the invocation history), older pages, and "Live", which follows the new ones as they come.

**The live tail,** `GET /functions/:id/logs/stream`, keeps the connection open and sends each new line as a Server-Sent Event, about 5 s after it was written: the store waits that long for lines that reach it late. `q` and `requestId` narrow it, as for a page. A `ping` event comes every 15 s; an `end` event after 30 minutes, when the stream closes and you open another; an `unavailable` event if the store can't start the tail or fails. A 404 comes as JSON, before any event. A browser's `EventSource` can't send the `Authorization` header, so read it with `fetch`, or with curl:

```bash
curl -sN "$FF/functions/$ID/logs/stream" | grep --line-buffered '^data: {' | sed -u 's/^data: //' | jq -r '"\(.time) \(.message)"'
```

```bash
curl -s "$FF/functions/$ID/logs?limit=20" | jq -r '.lines[] | "\(.time) \(.requestId // "-") \(.message)"'
curl -s "$FF/functions/$ID/logs?requestId=$REQUEST" | jq -r '.lines[].message'          # one call's lines
curl -s "$FF/functions/$ID/logs?q=greeting&sinceSeconds=3600" | jq -r '.lines[].message'  # a phrase, in the last hour
curl -s "$FF/functions/$ID/logs?limit=100&cursor=$NEXT" | jq -c '.next'                    # the page before the one whose next was $NEXT
```

**Call a runtime directly**, without the backend, to see its raw response and headers. Here the request body *is* the event:

```bash
kubectl -n "$NS" port-forward svc/fn-$ID 18080:8080 >/dev/null &
sleep 2                                                  # let the tunnel come up
curl -s -i -X POST localhost:18080/invoke -H 'content-type: application/json' -d '{"name": "direct"}'
kill $!                                                  # stop the port-forward
```

**See a cold start.** Idle functions are scaled to zero after the plan's idle window, counted from their last call's end: 15 minutes on the Starter plan (`idleSeconds`), and an idle version's pods are removed. To skip the wait, scale one down yourself. The next invocation starts it again, which takes about 2 s at the smallest size in gVisor on the dev cluster and on the development server (1.9 to 2.0 s at the median for TypeScript on 2026-12-25), its pod starting at a whole CPU and lowered to its size's once its code has loaded (5 s at 100m throughout, with `K8S_START_CPU_MILLICORES=0`), and the backend logs `Cold start: scaling <id> from zero`. The call doesn't wait for the pod to be ready: as soon as the pod has its address, the backend sends the call to it (`Cold start: calling <id> at its pod <pod> as it starts`), and its runtime, on protocol 4, holds the call while it loads the code, then runs it. Until the runtime listens, the connection is refused, and the backend tries again every 50 ms. Calls that come during the same cold start go the same way, each to the starting pod that holds the fewest of them, up to the 33 a runtime takes at once (one held, 32 behind it); each records the same cold start, to its code loaded, and its turn behind the others as its time queued. Code that fails to load answers the call with its error at once. A call that comes once the code has loaded, before the kubelet's probe says the pod is ready, goes to the pod the same way and runs at once: it counts no cold start, as the runtime's answer tells no start of its own. The whole wait is as long as it was, the cold-start limit (`K8S_READY_TIMEOUT_SECONDS`), and a pod that goes away before it got the call, or a runtime of protocol 3, leaves the call to the wait for a ready pod. `K8S_EARLY_CALL=false` always waits for a ready pod, as before.

```bash
kubectl -n "$NS" scale deploy/fn-$ID --replicas=0
curl -s -X POST "$FF/functions/$ID/invoke" -H 'content-type: application/json' -d '{"input": {}}' | jq .status
```

## 5. Everyday tasks

**Stop for the day, and start again.** Your data, the cluster, and its images survive.

```bash
# stop (and Ctrl-C the backend)
docker compose stop
source hack/k8s/env.sh && k3d cluster stop "$FF_CLUSTER_NAME"

# start again
docker compose up -d --wait
hack/k8s/cluster-up.sh                                   # restarts the existing cluster and renews its token
cd BE && npm run migration:run && npm run start:dev      # migration:run does nothing when none is pending
```

**Log in with Keycloak.** Development mode needs no login. To try real tokens, start Keycloak with the development realm `ff` (`deploy/keycloak/ff-realm.json`) and Mailpit, which catches its e-mails. Keycloak takes about 30 s and 600 MB:

```bash
docker compose --profile auth up -d --wait   # Keycloak on http://localhost:8180 (admin console: admin / admin), Mailpit on http://localhost:58025
```

**Both dashboards with a login, from start to finish.** Run the backend, the console and the admin dashboard each in its own terminal, with the login's settings on the command line. Variables set there win over `BE/.env` and the apps' `.env.local`, which stay as they are; to keep the settings, put them in those files instead, as `BE/.env.example`, `FE/.env.example` and `admin/.env.example` show:

```bash
cd BE && FF_AUTH_MODE=oidc FF_OIDC_ISSUER=http://localhost:8180/realms/ff FF_OIDC_AUDIENCE=ff-api \
  FF_SMTP_URL=smtp://localhost:51025 npm run start:dev
cd FE && VITE_OIDC_AUTHORITY=http://localhost:8180/realms/ff npm run dev      # the console, http://localhost:5199
cd admin && VITE_OIDC_AUTHORITY=http://localhost:8180/realms/ff npm run dev   # the admin dashboard, http://localhost:5198
```

1. On the console, "Sign up". Any e-mail address works, a made-up one such as `amira@ff.test` too: Keycloak and the backend send every e-mail to Mailpit, which keeps them all and delivers none. Open the verification e-mail at http://localhost:58025, follow its link, and choose a password: Keycloak brings you back to the console, logged in.
2. Create the account. It waits for approval, and Mailpit gets the e-mail FF sends its operator about it.
3. On the admin dashboard, log in as `operator@ff.test`, password `operator-dev-1`. The first time, Keycloak asks you to set up a one-time password: scan its QR code with an authenticator app (FreeOTP, Google Authenticator, …), then enter a code. "Approvals" lists the new account: approve it, with a reason. The owner's e-mail about it arrives in Mailpit, in French unless they chose English.
4. On the console, "Check again" shows the functions page.

If Keycloak answers `Invalid parameter: redirect_uri` or `Client not found`, its realm is older than the dashboards: reset it, as "Reset Keycloak" below shows, then open the console again rather than reloading the error page. Section 6 says where each part's logs are.

For the API from the command line, make a user, either by registering at http://localhost:8180/realms/ff/account (the verification e-mail arrives in Mailpit), or through the admin API. Then get a token through the `ff-e2e` client, which exists only in this development realm:

```bash
KC=http://localhost:8180
ADMIN=$(curl -s -X POST $KC/realms/master/protocol/openid-connect/token -d grant_type=password -d client_id=admin-cli -d username=admin -d password=admin | jq -r .access_token)
curl -s -X POST $KC/admin/realms/ff/users -H "authorization: Bearer $ADMIN" -H 'content-type: application/json' \
  -d '{"username":"amira@ff.test","email":"amira@ff.test","emailVerified":true,"enabled":true,"firstName":"Amira","lastName":"Test","credentials":[{"type":"password","value":"change-me-1","temporary":false}]}'
TOKEN=$(curl -s -X POST $KC/realms/ff/protocol/openid-connect/token -d grant_type=password -d client_id=ff-e2e -d username=amira@ff.test -d password=change-me-1 | jq -r .access_token)
```

Start the backend in OIDC mode, as `BE/.env.example` shows: `FF_AUTH_MODE=oidc`, `FF_OIDC_ISSUER=http://localhost:8180/realms/ff`, `FF_OIDC_AUDIENCE=ff-api`, and `FF_SMTP_URL=smtp://localhost:51025` so that its e-mails reach Mailpit. Every call then needs `-H "Authorization: Bearer $TOKEN"`, except `GET /healthz`; without a token, the answer is 401. The backend creates the user on its first call. Then make an account; it waits for approval, and you get an e-mail about it in Mailpit:

```bash
AUTH="Authorization: Bearer $TOKEN"
curl -s $FF/me -H "$AUTH" | jq -c .                       # {"user":{…"email":"amira@ff.test"…},"accounts":[]}
ACCOUNT=$(curl -s -X POST $FF/accounts -H "$AUTH" -H 'content-type: application/json' \
  -d '{"name": "Atelier Sfax", "useCase": "Resize product photos"}' | jq -r .id)   # status "pending"
# approve it as FF's operator: in the admin dashboard's Approvals (below), or with the operator's token
OP=$(curl -s -X POST $KC/realms/ff/protocol/openid-connect/token -d grant_type=password -d client_id=ff-admin \
  -d username=operator@ff.test -d password=operator-dev-1 | jq -r .access_token)   # the development realm only
curl -s -X POST $FF/admin/accounts/$ACCOUNT/approve -H "Authorization: Bearer $OP" -H 'content-type: application/json' \
  -d '{"reason": "Use case checked"}' | jq -r .account.status   # "active"; the owner's e-mail is in Mailpit
curl -s $FF/functions -H "$AUTH"                         # now acts for that account
```

A user who belongs to several accounts names one with `-H "X-FF-Account: <id>"`.

**The e-mails' language.** Every e-mail a customer gets, from the approval to an invoice, comes in French, Tunisia's language of business and the invoices', unless its reader chooses English, for all their accounts: on the console's Account page ("Your e-mails"), or so. An e-mail to several owners reaches each in their own language; an invitation goes in the invitee's when they already have a login, else in the inviter's. Your own e-mails, as the operator, stay in English.

```bash
curl -s -X PATCH $FF/me -H "$AUTH" -H 'content-type: application/json' -d '{"locale": "en"}' | jq -r .user.locale   # "en"; "fr-TN" goes back to French
```

For scripts, CI and the CLI, an owner makes an **API key** instead: it acts for its account, only with the scopes it was given: `functions:read`, `functions:write`, `functions:invoke`, `logs:read`, `metrics:read`, `alarms:read`, `alarms:write`, and `usage:read` (the usage, the balance, pro-formas and invoices). The whole key is shown once:

```bash
KEY=$(curl -s -X POST $FF/api-keys -H "$AUTH" -H 'content-type: application/json' \
  -d '{"name": "my laptop", "scopes": ["functions:read", "functions:write", "functions:invoke"]}' | jq -r .key)
curl -s $FF/functions -H "Authorization: Bearer $KEY"      # every functions route then works with the key
curl -s $FF/api-keys -H "$AUTH" | jq -c '.[] | {id, name, lastUsedAt}'
curl -s -X DELETE $FF/api-keys/${KEY:4:12} -H "$AUTH"      # revoked: it stops working at once
```

A key never does more than its creator's role allows, checked on every request: it stops when its creator leaves the account. An account has at most 20 keys; `expiresAt` (ISO 8601) makes one expire. Keys can't manage accounts or keys. Any key reads `GET /me`, whatever its scopes: itself (`key`: its ID, name and scopes) and the account it acts for, with its creator's role, which is how a script, or `ff whoami`, checks the key it was given.

**Members.** An owner invites people by e-mail, with a role: `owner` (everything), `developer` (functions) or `viewer` (reads). Whoever next calls the API with a login for that address joins, within 7 days: Keycloak has verified the address. The invitation e-mail links to the console (`FF_CONSOLE_URL`). Owners change roles and remove members, but an account always keeps an owner, and a removed member's API keys stop at once.

```bash
curl -s -X POST $FF/members -H "$AUTH" -H 'content-type: application/json' -d '{"email": "salma@ff.test", "role": "developer"}'
curl -s $FF/members -H "$AUTH" | jq .                               # members, and invitations not accepted yet
curl -s -X PATCH $FF/members/<user ID> -H "$AUTH" -H 'content-type: application/json' -d '{"role": "viewer"}'
curl -s -X DELETE $FF/members/<user ID> -H "$AUTH"
curl -s -X DELETE $FF/members/invitations/<invitation ID> -H "$AUTH" # cancel one
```

Inviting an address again renews its invitation, with the new role.

**The audit log.** Owners read who changed what in their account, when, from which address, and in which request: account changes, functions created, changed and deleted, scaling, API keys, invitations, joins, role changes and removals. FF's own changes to the account (its approval, a suspension, its plan) are there too, as FF's, with the operator's reason but without their e-mail or address. Entries are never changed or deleted: the database refuses it.

```bash
curl -s "$FF/audit-log?limit=20" -H "$AUTH" | jq -c '.entries[] | {at, actorLabel, action, resource}'
curl -s "$FF/audit-log?limit=20&before=<next>" -H "$AUTH"   # the next page, older; "next" is null on the last one
```

**Usage records.** Every invocation leaves one row in `usage_records` when it ends, written in the same transaction as its final state in the history (D6 of the client-readiness plan). The row copies what the price will depend on: the account, the function's ID, name, runtime and memory at the time of the call, the runtime's duration, the billed duration, the cold start (`init_ms`), and the outcome. Its `request_id` is the request's ID, the invocation's own but for an asynchronous call's retries, which keep the first attempt's: each attempt is a row of its own, by its start. Rows are never changed or deleted, not even when the function changes or is deleted: the database refuses it. What is billed follows D7:

| Outcome (`status`) | Billed duration (`billed_ms`) |
|---|---|
| `success`, `error` (it threw, crashed or ran out of memory) | the runtime's duration, rounded up to the millisecond |
| `timeout` | the function's timeout |
| `throttled` (no instance free in time), `platform_error` (the cold start failed, the pod was unreachable), `lost` | nothing |

The cold start, when the call had to start an instance, is recorded in `init_ms` and never billed.

**The month's usage.** `GET /usage` adds the records up for a month by the UTC calendar: per function and in total, the requests billed, the billed duration, the GB-seconds, and the calls not billed; and, under `databases`, each of the account's databases measured in the month: the hours it was measured in, its GB-months, and its size at its last measure. Every member of the account may read it, viewers included, and an API key with `usage:read`. The console's "Usage" page shows this month and last month, and downloads the CSV, a line per function and then per database, its `kind` first:

```bash
curl -s "$FF/usage" | jq '{month, totals}'                                # this month
curl -s "$FF/usage?month=2026-09" | jq -c '.functions[] | {functionName, requests, gbSeconds}'
curl -s "$FF/usage?month=2026-09" -H 'Accept: text/csv'                  # the same, for a spreadsheet
# {"month": "2026-10", "totals": {"requests": 4, "billedMs": 3016, "gbSeconds": "0.752", "throttled": 0, "platformErrors": 0, "lost": 1}}
```

`gbSeconds` is billed duration × memory, counting 1,024 MB as 1 GB, as an exact decimal string, as AWS's Cost Explorer gives its amounts. The totals are the records' own sums, never the functions' rounded figures added up. A function deleted since keeps its usage, marked `"deleted": true`, and so does a database. A database's `gbMonths` is its size each hour over the month's hours, 1 GB being 2^30 bytes, as RDS bills storage, to six decimals. To read the raw records:

```bash
docker compose exec -T postgres psql -U postgres -d serverless_platform \
  -c "SELECT started_at, function_name, status, memory_mb, duration_ms, billed_ms, init_ms FROM usage_records ORDER BY started_at DESC LIMIT 10"
```

The table has a partition per month, by the UTC calendar (`usage_records_2026_10`, …). The backend creates this month's and the next two at startup and then daily, so a month is never missing; `capacity_samples` and `database_samples` likewise.

**Customers' databases, measured every hour** ([ADR 0008](adr/0008-customer-databases.md)). Each minute, the backend measures every database not measured yet in the hour: all of them at the hour's start, a new one within a minute. Each measure is a row of `database_samples`, written once, with the database's size (`pg_database_size`), its sessions and its name; a closed account's databases aren't measured, their data waiting for their deletion date. At 80% and at 100% of the plan's storage per database, the account's owners get an e-mail, in their language, once each time it reaches the share, listed with the account's other notifications. Past 100%, its new sessions start read-only, and the sessions under way are ended so that a pool's start so again: an app reads, and a write is refused with SQLSTATE 25006. It is a signal rather than a wall: a session may turn it off for itself (`SET default_transaction_read_only = off`) and delete what it no longer needs, or even take the setting away, which the next hour's measure sets again, leaving the sessions under way be; the storage above the plan's is billed. Once the database is back under, at the next measure, its sessions start read-write again. To read the samples:

```bash
docker compose exec -T postgres psql -U postgres -d serverless_platform \
  -c "SELECT hour, name, pg_size_pretty(size_bytes) AS size, connections FROM database_samples ORDER BY hour DESC LIMIT 10"
```

**Prices.** FF's prices are its own, in TND, and one thing is free: each account's first 10,000 GB-s of running time a month. They live in price books, as data. The first books, of 2026, held AWS's US East list at the BCT's rate of 14 October 2026. Two migrations made every price FF's own, each starting a book from the next whole hour where FF has accounts, and with the book that starts next month on a new installation. `OwnPrices`: 0.00006 a GB-second, 0.000015 for one held warm and 0.000035 for one that answers calls there, 0.4 a GB-month in a bucket or a database. `ServerPrices`, the others, round figures made from what FF's own server costs and carries: 1 a million calls, 1 a million reads and 10 a million uploads in a bucket, 2 a million requests to a queue, 0.07 a GB-hour of a cache, 1 a thousand recipients and 0.4 a GB attached; and what is free, which was AWS's free tier: running time alone since, 10,000 GB-s, every other size 0 in the book. `TopicPrice` came after them with one price more, 2 a million requests to a topic. A later change of prices is one more such migration: `changePriceBooks()` and `revertPriceBooks()`, in `migrations/price-book-change.ts`. A new book starts in the future, and a book that has started never changes, so past usage keeps its prices. `GET /usage` estimates the month's cost with the books valid during it: each function's cost before the free tier, then the free tier, what a book's volume tiers take off, any monthly fee, and the total, each rounded to the millime. A function with `minInstances` above zero pays for those instances while they are ready, and for its calls at the provisioned price, without the free tier. A database costs what it stores, by the GB-month, with no monthly fee per database; a bucket what it stores, and its two classes of request. The books before the migration `DatabaseBilling`'s price databases and buckets at nothing. Every hour, the backend rates the hour's usage with the same prices ("The hourly rating", below).

```bash
curl -s "$FF/usage" | jq '.estimate'
# {"currency": "TND", "usage": "0.003", "freeTier": "-0.003", "volumeTiers": "0.000", "monthlyFee": "0.000", "total": "0.000", …}
curl -s "$FF/usage" | jq -c '.functions[] | {functionName, gbSeconds, cost}'
docker compose exec -T postgres psql -U postgres -d serverless_platform -c "SELECT valid_from, prices->'prices'->'gbSecond'->0->>'price' AS gb_second FROM price_books"
```

**Credit and the ledger** (P-31, D9). Money lives in a double-entry ledger in PostgreSQL. Each movement is a transaction of entries in whole millimes, each added to an account's balance, and they sum to zero: a top-up of 50.000 TND of credit is +50.000 on the account's wallet, +9.500 of VAT that FF owes, and −59.500 that the payment provider holds for FF. An account's balance is the sum of its wallet's entries, and the admin dashboard's account page shows it; below zero, it is usage the credit didn't cover. Each transaction has an idempotency key (`usage:<account>:<hour>`, a payment's own), so a retry never writes it twice. The database checks each transaction's sum when it commits, and nothing in the ledger is ever changed or deleted: a correction is another transaction. Usage is debited once shadow mode is off (P-32, below); credit comes by bank transfer, recorded by an operator (P-35, below), and from FF, granted on the admin dashboard's account page (P-74, below); Konnect top-ups were skipped (P-34). To read the balances:

```bash
docker compose exec -T postgres psql -U postgres -d serverless_platform -c "
  SELECT a.account_id, a.currency, sum(e.amount_minor) AS balance_in_millimes
    FROM ledger_accounts a JOIN ledger_entries e ON e.ledger_account_id = a.id
   WHERE a.type = 'wallet' GROUP BY 1, 2"
curl -s $FF/admin/accounts/$ACCOUNT -H "Authorization: Bearer $OP" | jq -c .balances    # with an operator's token: below
# [{"currency":"TND","balance":"50.000"}]
```

Amounts are `bigint` from the database to the API, never a JavaScript number, and the API writes them as strings with every decimal of the currency.

**The hourly rating** (P-32, D9). An hour is rated once its last usage can have arrived: 33 minutes after it ends, at the platform's limits (two 900 s timeouts, the cold start, 30 s, and a minute). The backend then sums the hour's billed calls and minute samples into `usage_hourly`, and its databases' and buckets' hourly samples and its buckets', queues' and topics' requests into `resource_usage_hourly`, each with its name then, and charges each account that used something in it: its month so far, rated with the price books and rounded once to the millime, less what the month's earlier hours were charged. So the free tier and the tiers count from the month's start, and a month's charges add up to its total rounded once. Each charge is in `usage_charges`, and `rating_runs` lists the hours rated; a stopped backend catches up when it starts, hour by hour, and only one backend rates at a time.

**Shadow mode** is on at first (D9: the platform setting `billingShadowMode`, in the admin dashboard's Settings): charges are recorded and shown, and nothing is debited. Once `npm run billing:reconcile` has agreed for two weeks, turn it off, with a reason: from the next hour rated, each charge is debited, one ledger transaction per account and hour (`usage:<account>:<hour>`), and usage rated in shadow mode is never debited later. The console shows the balance on every page, with "Billing trial" while shadow mode is on; its title gives the month's charges so far. Every member reads it, and an API key with `usage:read`:

```bash
curl -s $FF/billing/balance | jq -c .
# {"currency":"TND","balance":"0.000","shadowMode":true,"month":"2026-10","charged":"0.000","ratedUntil":"2026-10-17T13:00:00.000Z"}
curl -s "$FF/billing/transactions?limit=20" | jq -c '.transactions[] | {kind, occurredAt, amount}'   # newest first; pass next as before
cd BE && npm run billing:reconcile -- --month 2026-10      # the month's charges against its usage records, priced afresh
# 2026-10 until 2026-10-17T13:00:00.000Z (the end of the last hour rated):
# Account         Charged  From usage  Requests rated  Requests used  GB-h rated  GB-h sampled  S3 requests rated  S3 requests counted  SQS requests rated  SQS requests counted  SNS requests rated  SNS requests counted
# 000000000001  0.000 TND   0.000 TND               4              4       0.007         0.007                  0                    0                   0                     0                   0                     0  ok
# The account agrees.
```

The reconciliation compares, per account, what the hourly rating charged in the month with the same hours priced again from the usage records and samples, and the billed calls, the databases' and buckets' storage, and the buckets', queues' and topics' requests counted both ways: the parent plan's criterion, rated usage equals raw usage. It only reads, and exits 1 when an account differs. A difference means usage reached the database after its hour was rated, which the 33 minutes are there to prevent: that usage is not charged.

**The balance check** (P-33, D9). Before each invoke, the backend looks at the account's balance: calls go on down to the negative buffer (`negativeBuffer`, 1.000 TND), so that the hour and a half the rating lags never blocks a paying customer; below it, for the grace period (`gracePeriodHours`, 24); then `POST /functions/:id/invoke` answers `402 InsufficientCreditException`, saying since when and what to do, and records nothing of the call. Reads, logs and deploys go on, and nothing is deleted. Credit lets invokes in again at once. In shadow mode nothing is refused. The balance is cached per account: a trigger on the ledger NOTIFYs every backend of each write to a wallet when it commits, whoever wrote it, and each drops that account's balance; a lost notification is covered within a minute. The console shows a banner on every page once the balance is below the buffer, with the time invokes stop, or a red one once they stopped; both link to the Billing page.

**Low-balance e-mails** (P-33). The owners get an e-mail when the balance falls to 50%, 20% and 0% of the last credit (a top-up, a payment, or credit from FF), each share once per credit: the platform's `lowBalancePercents`, or the shares an owner sets on the console's Billing page. The Billing page also shows the balance, this month's charges, whether invokes go on, and what moved the balance. With the API:

```bash
curl -s $FF/billing/balance | jq -c .credit       # {"state":"ok","buffer":"1.000","belowBufferSince":null,"invokesStopAt":null}
curl -s $FF/billing/alerts | jq -c .              # {"lowBalancePercents":null,"defaultPercents":[50,20,0]}: FF's
curl -s -X PUT $FF/billing/alerts -H 'content-type: application/json' -d '{"lowBalancePercents": [80, 20]}'   # an owner; null for FF's again
```

Any member reads the shares, and an API key with `usage:read`; only an owner, with a login, changes them, and the account's audit log keeps each change (`billing.alerts`).

**Adding credit by bank transfer** (P-35, D9). Credit comes by bank transfer, against a pro-forma. An owner asks for one on the console's Billing page, for a prepaid pack (20, 50, 100 or 500 TND) or another amount from 10 to 1,000,000 TND, before VAT. The pro-forma gives the credit, 19% VAT on top, the total to transfer, FF's bank account, and a reference such as `FF-7KQ2-9MXA` to write in the transfer's label; its page is in French, and prints, or saves as PDF from the browser's print dialog. Every member sees the account's pro-formas and where each one stands, and so does an API key with `usage:read`. Only an owner, with a login, asks for one, whatever the account's status, since a suspended account may still owe usage. An owner can also cancel a pending one, on its page ("Cancel this pro-forma"), so that nobody pays it: it shows as cancelled, and its printed copy says *Annulée*. If a transfer comes for it anyway, FF still records and credits it. A paid one is never cancelled. The account's audit log keeps each request (`billing.pro_forma`) and cancellation (`billing.pro_forma_cancel`).

```bash
curl -s -X POST $FF/billing/pro-formas -H 'content-type: application/json' -d '{"credit": "50"}' | jq -c '{id, reference, credit, vat, total, bank}'
# {"id":"…","reference":"FF-7KQ2-9MXA","credit":"50.000","vat":"9.500","total":"59.500","bank":{"name":"Development bank: no transfer arrives","iban":"TN59 1000 6035 1835 9847 8831","bic":null}}
curl -s $FF/billing/pro-formas | jq -c '.proFormas[] | {reference, status, total, transfer}'   # newest first, the last 100
curl -s -X POST $FF/billing/pro-formas/$PRO_FORMA/cancel | jq -c '{reference, status, cancelledAt}'   # an owner's; again, nothing more
```

Each pro-forma names FF and its bank from `FF_SELLER_NAME`, `FF_SELLER_TAX_ID`, `FF_SELLER_ADDRESS`, `FF_BANK_NAME`, `FF_BANK_IBAN` (its check digits are verified) and `FF_BANK_BIC` (optional). In development they have defaults that say they are not real; in production the backend refuses to start without them (`BE/.env.example`).

When the transfer shows on FF's bank statement, you record it on the admin dashboard's Payments page (below). The wallet gets the credit at once, less any share the buyer withheld at source, and invokes go on again at once (P-33). The withheld share is credited when you add the buyer's withholding certificate. The owners get an e-mail each time.

**Invoices and usage statements** (P-36, D9). Each month an account buys credit in gets an invoice, issued early the next month by FF's operator (below). It lists a line per transfer received up to the month's end and not invoiced before: the credit before tax and its VAT, at the rate of the day the pro-forma was asked for. It adds the stamp duty, 1 TND, which is taken from the account's credit when the invoice is issued. The invoice is a French PDF, numbered `FAC-<year>-000001` without gaps in each fiscal year, with the month's usage statement attached: each function's requests, GB-seconds and cost, each database's GB-months and cost, each bucket's and each queue's, by the name it had, the free tier, the total, and what was debited. Usage itself isn't invoiced again, since its credit was. Every month has a usage statement, with or without an invoice. An issued invoice never changes: a correction is a credit note (*facture d'avoir*), `AV-<year>-000001`. The console's Billing page lists the invoices and credit notes, and downloads them and any month's statement. Every member does, and an API key with `usage:read`:

```bash
curl -s $FF/billing/invoices | jq -c '.invoices[] | {number, kind, month, issuedOn, total, corrects}'
curl -s $FF/billing/invoices/$INVOICE/pdf -o invoice.pdf                # as it was issued
curl -s $FF/billing/statements/2026-10/pdf -o releve-2026-10.pdf        # any month that has begun, as rated so far
```

Invoices are dated in Tunisia, an hour ahead of UTC, and the fiscal year is that day's year; usage months stay UTC, as everywhere. **Tax rates are dated data** (parent §8.6): the table `tax_rates` holds the VAT rate (19% since 2018) and the stamp duty (1.000 TND since 2023), each from the day it applies. A new rate is a new row from its first day; rows are never changed. Until the admin dashboard edits them, add one in SQL:

```bash
docker compose exec -T postgres psql -U postgres -d serverless_platform -c "
  INSERT INTO tax_rates (kind, valid_from, percent, source) VALUES ('vat', '2027-01-01', 20, 'Finance Law 2027')"
```

**Lost calls.** When the backend stops during a call (it crashed, was killed, or restarted), the call's answer is lost, and its invocation would stay `RUNNING`. At startup and every minute, the backend marks such calls `LOST`, with a usage record that bills nothing, once the longest a call can take has passed: two timeouts (a wait for a free instance, then the run), the cold-start limit (`K8S_READY_TIMEOUT_SECONDS`, 90 s), and 30 s more. For a function with a 5 s timeout, that is 2 min 10 s. The history then says `Lost: the backend restarted during the call, so its answer is unknown. It isn't billed.` A function changed since the call started gets the longest timeout there is (900 s), as its timeout then is no longer known. An asynchronous call's lost attempt isn't the end of it: nobody waits for its answer, so its event comes back once its lease ends, and the lost attempt counts as one that failed ("Call a function without waiting", above).

**Stopped changes.** When the backend stops during a change of a function (an update, a create or a delete), the change would stay `InProgress`, and the function would refuse its next change until the change's bound had passed: twice `FF_READY_TIMEOUT_SECONDS` and a minute, 4 minutes by default. At startup and every minute, the backend ends such changes once past that bound. It rolls the function's version before the change out again, the one its record still describes, and marks the change `Failed`, with the reason `The backend stopped during this change, which was undone: the version before it is still live. Send the change again.` (`LastUpdateStatusReason` on Lambda's API). A function being created ends `ERROR`, scaled to zero, and an update deploys it again; a function in `ERROR` stays so. Each end is in the audit log, by FF.

**Capacity samples.** Five seconds into every minute, the backend lists FF's Deployments in one Kubernetes call and writes a row to `capacity_samples` for each Deployment with a ready instance, a function's `$LATEST` and each of its versions apart (`version`, 0 for `$LATEST`): how many, its memory, a version's as published, and the `minInstances` it keeps warm, `$LATEST`'s alone (D6 and D8 of the client-readiness plan). A warm instance holds its memory whether or not it runs a call, and these samples show how much. Like usage records, samples are never changed or deleted, and the table has a partition per month. The capacity report weighs, per account and day, the GB-s held for ready instances against the GB-s the usage records bill:

```bash
cd BE && npm run capacity:report -- --days 7      # the last 7 days by the UTC calendar, today included
# Day (UTC)   Account       Reserved GB-s  Provisioned GB-s  Billed GB-s  Requests  Reserved ÷ billed
# 2026-10-17  000000000001         45.000             0.000        0.004         3            11,250×
```

One 128 MB instance kept warm for a day holds 10,800 GB-s, while a 1 ms call bills 0.000125 GB-s: that gap is D8's. The admin dashboard's Overview shows the same for the last 7 days (P-75); the report goes further back. "Provisioned" is what `minInstances` would bill at the provisioned price. The report reads the database that `BE/.env` names, and changes nothing.

**The console with a login.** With the backend in OIDC mode as above, copy `FE/.env.example` to `FE/.env.local`, set `VITE_OIDC_AUTHORITY=http://localhost:8180/realms/ff` in it, and restart `npm run dev`. The console then opens on a login page:
1. "Sign up" opens Keycloak's registration form, which takes any address: the verification e-mail arrives in Mailpit (http://localhost:58025) whatever its domain. Its link asks for a password, then brings you back to the console, logged in.
2. The console asks you to create your account, which then waits for approval. Approve it as above, and "Check again" shows the functions.
3. "Settings", under "Account" in the sidebar, shows the account; its owners rename it or set its tax ID. "Members" invites people and changes their roles. "API keys" lists, creates and revokes the account's keys, and shows a new key once. The account switcher at the top of the sidebar lists your accounts, and "New account…" makes another. A viewer sees no button to create, change or invoke.

The console keeps its tokens in the tab's session storage, and renews the 5-minute access token with the refresh token before it expires. "Log out" ends the Keycloak session too. When that session ends another way (30 minutes without a renewal, as after the laptop slept, or a logout in another tab), the next call gets 401, and the console asks you to log in again.

**The admin dashboard** (P-70) is for you, FF's operator: a separate web app in `admin/` (http://localhost:5198), for approvals and accounts, support, payments, credit, invoices, prices and plans, the overview, the operator audit log and the platform's settings. It always logs in, through Keycloak's client `ff-admin`: start Keycloak as above, and the backend in OIDC mode, with `CORS_ORIGIN` including http://localhost:5198 (`BE/.env.example` has both addresses). Then:

```bash
cd admin && cp .env.example .env.local && npm install && npm run dev
```

The development realm has one operator, `operator@ff.test`, password `operator-dev-1`, with the realm role `ff-operator`. At its first login, Keycloak asks it to set up a one-time password: scan the QR code with an authenticator app (FreeOTP, Google Authenticator, …), then enter a code. Every later login asks for a code. Customers who log in there are told they aren't operators.

Every change in the dashboard is confirmed with a reason, which the audit log keeps with the operator's name: `operator:<id>`. The backend's `/admin` routes take only an operator's token issued to `ff-admin`; a console token, even an operator's, gets 403, and so do API keys. Development mode has no operator: those routes answer 400 there. In the other direction, a token issued to `ff-admin` calls no customer route.

```bash
OP=$(curl -s -X POST $KC/realms/ff/protocol/openid-connect/token -d grant_type=password -d client_id=ff-admin \
  -d username=operator@ff.test -d password=operator-dev-1 | jq -r .access_token)   # the development realm only
curl -s $FF/admin/settings -H "Authorization: Bearer $OP" | jq -c .settings
curl -s -X PUT $FF/admin/settings -H "Authorization: Bearer $OP" -H 'content-type: application/json' \
  -d '{"settings": {"gracePeriodHours": 48}, "reason": "Pilot customers asked for more time"}' | jq -c .settings
```

The password grant works only in the development realm, for scripts and tests; production's realm turns it off for `ff-admin` (P-60). **The settings** are values the tasks read: shadow billing, which the hourly rating reads each hour (P-32, above), the negative buffer and grace period (P-33), the low-balance e-mails (P-33), the invoice reminder (P-36), the large-credit threshold (P-74), and how many days a closed account's data is kept before it is deleted. Each is its default until changed. Amounts are in TND with three decimals, as strings.

**Payments** (P-35): the dashboard's Payments page lists the pro-formas owners asked for, newest first, with what each one is waiting for. To record a transfer from the bank statement:
1. Find its pro-forma by the reference in the transfer's label, typed in any case, with or without dashes. You can also filter by status or account.
2. "Record the transfer": enter what arrived, what the buyer withheld at source (0 for none), the date on the statement and the bank's reference, then a reason. The two amounts must make the pro-forma's total, and the share withheld must be less than the credit. The dialog says what the wallet gets before you confirm.
3. The wallet gets the credit less the withheld share. This is one ledger transaction, keyed `transfer:<payment>`. For 50.000 TND of credit paid with 0.892 withheld, it is: wallet +49.108, VAT payable +9.500, and the bank's clearing −58.608.
4. When the buyer sends the withholding certificate (*certificat de retenue à la source*), "Add the certificate" uploads it: a PDF, a PNG or a JPEG, 5 MB at most. It is kept in the S3 bucket under `withholding-certificates/<payment>`, and the withheld share is credited, keyed `withholding:<payment>`: wallet +0.892, withholding-tax receivable −0.892. "Certificate" downloads it again.

"Cancel" cancels a pending pro-forma with a reason, which the owners' e-mail gives (`payment.cancel`); the Status filter's "Cancelled" lists those cancelled by owners or by you. A transfer that comes for a cancelled pro-forma anyway is recorded as usual: it pays it and credits the wallet, and the audit entry says it had been cancelled. A transfer is recorded once, and so is a certificate. The operator audit log keeps each step (`payment.record`, `payment.withholding`), as does the account's own log, as FF's. Sort out partial payments and over-payments with the buyer before you record anything; refunds wait for the accountant's answer (the plan, P-74). The account page lists the account's last payments. With the API, the certificate's body is the file itself, so its reason goes in the `X-FF-Reason` header, URI-encoded:

```bash
curl -s "$FF/admin/payments?reference=ff7kq29mxa" -H "Authorization: Bearer $OP" | jq -c '.payments[] | {id, accountId, status, total}'
curl -s -X POST $FF/admin/bank-transfers -H "Authorization: Bearer $OP" -H 'content-type: application/json' \
  -d '{"reference": "FF-7KQ2-9MXA", "received": "58.608", "withheld": "0.892", "receivedOn": "2026-10-20", "bankReference": "VIR-0042", "reason": "Statement of 20 October"}'
curl -s -X PUT $FF/admin/payments/$PAYMENT/withholding-certificate -H "Authorization: Bearer $OP" -H 'content-type: application/pdf' \
  -H "X-FF-Reason: $(jq -rn '"Certificate from the tax platform" | @uri')" --data-binary @certificate.pdf
curl -s $FF/admin/payments/$PAYMENT/withholding-certificate -H "Authorization: Bearer $OP" -o certificate.pdf
curl -s -X POST $FF/admin/payments/$PAYMENT/cancel -H "Authorization: Bearer $OP" -H 'content-type: application/json' \
  -d '{"reason": "Asked for twice by mistake"}' | jq -c '{reference, status, cancelledBy}'
```

**Invoices** (P-36): the dashboard's Invoices page shows a month's drafts, last month's by default: each account with payments received up to the month's end and not invoiced yet, with its lines, VAT, stamp duty and total. A draft is worked out from the payments each time, so a transfer recorded late joins it. Once the month is over in Tunisia, "Issue all" or "Issue" issues them, with a reason. Each invoice is numbered, its stamp duty taken from the account's credit (a ledger transaction, `stamp:<invoice>`: wallet −1.000, stamp duty +1.000), and its PDF written to the S3 bucket under `invoices/<number>.pdf`. Its owners get an e-mail. One that fails, such as for an account name the PDF's fonts can't write, is named, and the others go on; its number goes back, so the numbers keep no gap. A transfer recorded after its month's invoice was issued goes on the next month's. Below the drafts, every issued invoice and credit note, filtered by account, kind and month, with its PDF. "Credit note" corrects an invoice: lines before tax, at the invoice's VAT rate, never giving back more than it charged. A credit note moves no money; refunds wait for the accountant's answer (the plan, P-74). The audit log keeps each document (`invoice.issue`, `invoice.credit_note`), as does the account's own log, as FF's.

From the 1st, you get an e-mail when last month's invoices are ready to issue, and another if some still aren't after `invoiceReminderDay` (the 3rd), each once per month, whichever backend sends it. They go to `FF_OPERATOR_EMAIL`, and link to the Invoices page.

```bash
curl -s "$FF/admin/invoices/drafts?month=2026-10" -H "Authorization: Bearer $OP" | jq -c '.drafts[] | {accountId, total}'
curl -s -X POST $FF/admin/invoices/issue -H "Authorization: Bearer $OP" -H 'content-type: application/json' \
  -d '{"month": "2026-10", "reason": "October reviewed"}' | jq -c '{issued: [.issued[].number], failed}'   # or "accountIds": [...]
curl -s -X POST $FF/admin/invoices/$INVOICE/credit-notes -H "Authorization: Bearer $OP" -H 'content-type: application/json' \
  -d '{"lines": [{"description": "Remboursement du crédit non consommé", "amount": "20"}], "reason": "Unused credit refunded"}'
curl -s "$FF/admin/invoices?accountId=$ACCOUNT" -H "Authorization: Bearer $OP" | jq -c '.invoices[] | {number, kind, total}'
```

**The operator audit log** (P-76): the dashboard's "Audit log" page lists what operators did, newest first: when (in UTC), who, the action, the account, what changed, and why. `GET /admin/audit-log` gives the same, 50 entries a page (`limit`, at most 100; pass `next` as `before` for the next page, older), filtered by part of the operator's e-mail in any case (`operator`), the account (`accountId`), the action (`action`) and a time range (`from` included, `to` excluded, ISO 8601). With `Accept: text/csv` it gives the newest 10,000 entries that match, and the header `X-FF-Truncated: true` when more matched: narrow the filters for the rest. Only operators' actions are in it; customers' are in each account's own log, above.

```bash
curl -s "$FF/admin/audit-log?action=settings.update&limit=5" -H "Authorization: Bearer $OP" \
  | jq -c '.entries[] | {at, operator: .operator.email, action, reason}'
# {"at":"2026-10-17T10:00:00.000Z","operator":"operator@ff.test","action":"settings.update","reason":"Pilot customers asked for more time"}
curl -s "$FF/admin/audit-log?from=2026-10-01T00:00:00Z&to=2026-11-01T00:00:00Z" -H "Authorization: Bearer $OP" -H 'Accept: text/csv'
```

**The overview** (P-75): the dashboard's first page, Overview, has the platform at a glance, from `GET /admin/stats/overview`, worked out at most once a minute:
- the accounts by status, and how many wait for your approval;
- the functions, and today's calls, failures and throttles;
- this month's usage charged (debited, or only rated in the billing trial), the credit bought by transfers, the credit FF owes in the wallets, and what accounts in debt owe;
- the invoices issued this month in Tunisia, where they are dated, and last month's to issue;
- the last 7 days of capacity held against billed;
- links to the Grafana dashboards when `VITE_GRAFANA_URL` is set (`http://localhost:3001` in `admin/.env.example`, where `hack/k8s/grafana.sh` serves them).

**Accounts and approvals** (P-71). The dashboard opens on **Approvals**: the accounts waiting for your approval, with who signed up and what they plan to build; the new-account e-mail links there. **Accounts** lists every account, newest first, searched by ID, name or a member's e-mail, and filtered by status and plan. An account's page shows its owners and members, its functions with their last call, this month's usage, its credit (below), its payments and invoices, its status history and its whole audit log, and makes the changes. Each change takes a reason, which the account's audit log keeps, and sends each owner an e-mail:

| Change | From | Then |
|---|---|---|
| Approve | pending | active: it deploys and invokes |
| Reject | pending | rejected: it never deploys |
| Suspend | active | suspended: its functions scale to zero at once (a call under way finishes first), and it can't deploy or invoke. Nothing is deleted |
| Reactivate | suspended | active: functions with warm instances (`minInstances`) get them back; the others start at their next call |
| Close | any but closed | closed, for good: its functions scale to zero, and its data is deleted once the notice period has passed (below) |

The e-mail of a rejection, a suspension or a closure gives your reason. A change that doesn't apply to the account's status answers 409.

Once a minute, the backend scales back to zero any function of a suspended or closed account that started anyway, such as with a call already under way. Moving an account to another plan applies the plan's quota to its namespace at once. Internet egress is off for every new account (its plan's default: Starter has it off) until you turn it on: the change writes the account's NetworkPolicy at once, and if the cluster refuses it, nothing changes and you get the error, so try again. Private addresses, FF's own network and the cloud's metadata addresses stay out of reach either way. `K8S_EGRESS_INTERNET=false` cuts every account off, whatever its setting.

**Turning an account's databases, buckets, queues and topics off** (`PUT /admin/accounts/<id>/storage`, the account page's "Databases, buckets, queues and topics"). With a reason, as for abuse, its functions going on: its databases' users can't log in and their sessions end, its access keys are refused at the S3 front door and at the SQS and SNS endpoints, it makes no database, bucket, queue or topic, FF's API sends, receives and publishes no message, its functions' records go to no queue and no topic, and its topics' messages wait for their addresses; their data stay, and are billed. Turned on again, they log in and the keys work, unless the account is suspended or closed; reactivating a suspended account doesn't let them in while its storage is off. Its owners get an e-mail of each change, in their language, the reason in it, and its members read the reason in their audit log and in `GET /me` (`storageDisabledAt`, `storageDisabledReason`). The account page lists its databases, with their names on the server, which a restore of one names (`deploy/backup/README.md`), and their size and sessions as the server counts them; its buckets; and its queues, each with its messages counted, what they hold, its dead-letter queue and the move of its messages that runs, and what they hold together with its functions' calls that don't wait, against the plan's room for them; and its topics, with each one's subscriptions: what each sends to (an address by its host alone, as the rest of it may hold a secret of the customer's), its state, and how many messages wait for its address, since when.

**Closing an account deletes its data, after a notice.** Closing sets the date: now plus the notice period in the settings, `closedAccountDeletionDays`, 30 days by default. The owners' e-mail gives it, to the minute in UTC, and so do the account page, `GET /me` and the console's banner; until then, the members still read the account's functions, history and logs. Once the date has passed, a job deletes each function, with its code in object storage and its invocation history, then the account's namespace, then its lines in the log store, and checks that none is left. The account's audit log then shows each deletion as FF's. Its usage records, payments, invoices and audit log stay: the law requires keeping them. The job runs at the backend's start and every hour (`FF_RETENTION_INTERVAL_SECONDS`), with the purge of old invocation history; a step that fails is logged, and the next run does it again. Changing the notice period doesn't move the date of an account closed already.

```bash
curl -s $FF/admin/accounts/$ACCOUNT -H "Authorization: Bearer $OP" | jq -c '.account | {status, dataDeletionDueAt, dataDeletedAt}'
# {"status":"closed","dataDeletionDueAt":"2026-11-17T10:32:45.123Z","dataDeletedAt":null}
```

```bash
curl -s "$FF/admin/accounts?status=pending" -H "Authorization: Bearer $OP" | jq -c '.accounts[] | {id, name, useCase, owners: [.owners[].email]}'
curl -s "$FF/admin/accounts?q=amira" -H "Authorization: Bearer $OP" | jq -c '.accounts[] | {id, name, status, planId}'
curl -s $FF/admin/accounts/$ACCOUNT -H "Authorization: Bearer $OP" | jq '{status: .account.status, balances, functions: [.functions[].name], requests: .usage.totals.requests, history: [.statusHistory[] | "\(.status) by \(.by)"]}'
curl -s -X POST $FF/admin/accounts/$ACCOUNT/suspend -H "Authorization: Bearer $OP" -H 'content-type: application/json' \
  -d '{"reason": "Abuse report: mining cryptocurrency"}' | jq -r .account.status        # also /approve, /reject, /reactivate, /close
curl -s -X PUT $FF/admin/accounts/$ACCOUNT/plan -H "Authorization: Bearer $OP" -H 'content-type: application/json' \
  -d '{"planId": "starter", "reason": "Back to the Starter plan"}' | jq -r .account.planId    # the plans: GET /admin/plans
curl -s -X PUT $FF/admin/accounts/$ACCOUNT/egress -H "Authorization: Bearer $OP" -H 'content-type: application/json' \
  -d '{"internetEgress": true, "reason": "Calls a payment API"}' | jq -r .account.internetEgress
curl -s "$FF/admin/accounts/$ACCOUNT/audit-log?limit=20" -H "Authorization: Bearer $OP" | jq -c '.entries[] | {at, actorLabel, action}'
```

**Support.** One search finds what a customer asks about: an account by its ID, its name or a member's e-mail, a function by its ID or a part of its name, and a call by its request ID, the ID in the customer's error message or logs. A call the history no longer keeps is still found by its usage record. A function's page has its settings, its account, and its recent calls and failures, each with its status, duration and error type, but not what went in or out. What a call sent and got back (with its whole error message), the code and the logs are the customer's data: they come only for a reason, and each look goes to the account's audit log, where its owners read it as FF's, with that reason. A look that can't be recorded gives nothing.

```bash
curl -s "$FF/admin/search?q=$REQUEST_ID" -H "Authorization: Bearer $OP" | jq -c '.calls[] | {functionId, accountId, status, inHistory}'
curl -s $FF/admin/functions/$ID -H "Authorization: Bearer $OP" | jq -c '{account: .account.id, errors: [.recentErrors[] | {status, errorType}]}'
curl -s -X POST $FF/admin/functions/$ID/invocations/$REQUEST_ID -H "Authorization: Bearer $OP" -H 'content-type: application/json' \
  -d '{"reason": "Ticket 42: why this call failed"}' | jq -c '{input, output, error}'   # also /code, and /logs with the logs route's fields
```

**Credit from FF** (P-74). The account page's Credit section has the balance, read as it is now; whether invokes go on, with the negative buffer and grace period (P-33); and this month's charges, debited apart from those only rated in shadow mode. "Grant credit" gives:
- **Promotional credit**, which only adds.
- **A correction**, either way: credit added, or taken away. A correction takes the credit left at most, so the balance stays at 0 or above. To leave a debt on purpose, tick "It may leave a debt" (`allowDebt`).

Each grant is one ledger transaction, keyed by the dialog: the wallet moves by the amount, and FF's promotional credit, what the credit costs FF, by the opposite. A grant needs a reason, which goes to the audit log (`credit.promo`, `credit.adjustment`) and to the owners' e-mail. Above the large-credit threshold, 100.000 TND by default and either way, a second step asks for the amount again (D12). A promotion doesn't go to a rejected or closed account; a correction can still settle its balance. Credit lets an account whose invokes stopped invoke again at once.

With the API, make a key once per grant (a UUID): a retry with it grants once, and answers `"replayed": true`. A key used for another grant is refused, and the same request sent twice at once grants once.

```bash
KEY=$(cat /proc/sys/kernel/random/uuid)
curl -s -X POST $FF/admin/accounts/$ACCOUNT/credits -H "Authorization: Bearer $OP" -H 'content-type: application/json' \
  -d "{\"kind\": \"promo\", \"amount\": \"25\", \"reason\": \"Welcome credit for the pilot\", \"idempotencyKey\": \"$KEY\"}" \
  | jq -c '{grant: .grant | {amount, balance, replayed}, credit: .account.credit | {balance, state: .state.state}}'
# {"grant":{"amount":"25.000","balance":"25.000","replayed":false},"credit":{"balance":"25.000","state":"ok"}}
curl -s -X POST $FF/admin/accounts/$ACCOUNT/credits -H "Authorization: Bearer $OP" -H 'content-type: application/json' \
  -d "{\"kind\": \"adjustment\", \"amount\": \"-150\", \"confirmAmount\": \"-150\", \"reason\": \"Transfer recorded twice\", \"idempotencyKey\": \"$(cat /proc/sys/kernel/random/uuid)\"}"
```

**Prices.** The dashboard's Prices page lists the price books: past, active and scheduled. A new book starts from the latest one, scheduled or active, at the TND prices you set, with the free tier, a minimum billed duration, a price for idle instance time and a monthly fee; and, from a book that has them, the prices of customers' databases, buckets, queues, caches and mail, their free tier and a monthly fee per database. A book after one with those must have them too: the API names each one missing, since without them they would cost nothing from it on. It starts at a whole hour, UTC, from the next one on, and prices what happens until a later one starts. "Try it on last month" prices last month with the draft, per account, next to the books valid then and what the hourly rating charged (in shadow mode, only rated), and saves nothing. A book whose source says it is AWS's prices times a rate, as those of 2026 do, must be exactly that: the API names each price that isn't. A scheduled book can be removed; one that has started never changes.

```bash
curl -s $FF/admin/price-books -H "Authorization: Bearer $OP" | jq -c '.[] | {status, validFrom, kind: .document.source.kind, gbSecond: .document.prices.gbSecond[0].price}'
BOOK=$(curl -s $FF/admin/price-books -H "Authorization: Bearer $OP" | jq -c '.[] | select(.status == "active") | .document')
curl -s -X POST $FF/admin/price-books/preview -H "Authorization: Bearer $OP" -H 'content-type: application/json' \
  -d "$(jq -cn --argjson doc "$BOOK" '{document: ($doc | .prices.monthlyPlanFee = "5.000")}')" | jq '.totals'   # no reason: it saves nothing
curl -s -X POST $FF/admin/price-books -H "Authorization: Bearer $OP" -H 'content-type: application/json' \
  -d "$(jq -cn --argjson doc "$BOOK" '{validFrom: "2027-01-01T00:00:00Z", document: $doc, reason: "Same prices next year"}')" | jq -c '{id, status}'
```

**Reset Keycloak** when its realm is older than `deploy/keycloak/ff-realm.json`: Keycloak reads that file only at its first start, so a change to it needs this reset. It deletes Keycloak's users; sign up again afterwards, and the operator sets up its one-time password again. The backend, the console and the admin dashboard can keep running.

```bash
docker compose --profile auth down -v keycloak   # name the service: without it, -v deletes the database and S3 volumes too
docker compose --profile auth up -d --wait       # imports the realm again, in about 30 s
```

**Plans and limits.** Each account has a plan (D5 of the client-readiness plan); new accounts get `starter`. A plan sets how many functions an account may have, each one's memory, timeout and instances, the quota of the account's namespace (all its functions together), the rate of changes and of invocations, and the idle window before scale to zero. `GET /me` shows each account's plan, and so does the console's account page. The Starter plan:

| Limit | Starter | Over it |
|---|---|---|
| Functions per account | 25 | 400 `The Starter plan allows 25 functions per account: delete one first` |
| Memory, timeout per function | 1,024 MB, 300 s | 400 `memory must be at most 1024 MB on the Starter plan` |
| Instances per function | 10 | 400 `maxInstances must be at most 10 on the Starter plan` |
| Code of the functions, versions' included | 5 GB, each package once | 400 `CodeStorageExceededException`: `The Starter plan keeps 5120 MB of code an account…` |
| Namespace quota | 20 pods, 8 CPU, 8 GiB | a rollout that doesn't fit: `exceeded quota` |
| Changes (create, update, delete, scaling, keys, accounts) | 60 a minute | 429 `TooManyRequestsException: Rate exceeded…`, with `Retry-After` |
| Invocations | 100 a second | 429, the same, counted apart from changes |
| Idle before scale to zero | 15 minutes | |
| History, logs kept | 30 days, 14 days | older calls deleted within the hour (P-45); older lines not shown (P-43), and gone from the log store after its 31 days |

Reads are not rate-limited. A rate is counted per account: a user who has no account yet is counted alone, and a caller without a login by address. The counts live in the backend's memory, so they start again when it restarts.

Plans change in the admin dashboard's Plans page (P-73), or with the operator's token: a change applies at once, and a new quota goes to every account on the plan. The plan's accounts are moved on their page (P-71):

```bash
curl -s $FF/admin/plans -H "Authorization: Bearer $OP" | jq -c '.[] | {id, name, functions: .limits.functions}'
# a plan with more room, from the Starter plan's limits
curl -s -X POST $FF/admin/plans -H "Authorization: Bearer $OP" -H 'content-type: application/json' \
  -d "$(curl -s $FF/admin/plans -H "Authorization: Bearer $OP" | jq -c '.[] | select(.id == "starter") | {id: "team", name: "Team", limits: (.limits | .functions = 100 | .memoryMb = 2048), reason: "Pilots with a team"}')"
curl -s -X PUT $FF/admin/accounts/$ACCOUNT/plan -H "Authorization: Bearer $OP" -H 'content-type: application/json' \
  -d '{"planId": "team", "reason": "Pilots with a team"}' | jq -r .account.planId
```

The backend checks a plan's limits before using them: a plan that lacks one, or has a wrong one, makes its accounts' requests fail with 500, and the log names the plan and the limit.

**Change the database schema.** Change the entity, then let TypeORM write the migration, read it, and register it:

```bash
cd BE
npm run migration:generate -- src/migrations/AddFunctionDescription   # compares the entities with your database
# review the new file, then add its class to src/migrations/index.ts
npm run migration:run                                    # apply it to your database
npm run migration:check                                  # migrations and entities agree: exit 0
```

`migration:check` builds a scratch database, runs every migration there, and fails if the entities still need anything. A migration that isn't in `src/migrations/index.ts` never runs, so the check catches it too. `npm run migration:revert` undoes the last migration, and `npm run migration:show` lists them.

**The backend's health, log and metrics** (P-53), as FF's operator watches them. No token is needed: `/readyz` is public, and the metrics are on a port of their own, which only this machine reaches (`FF_METRICS_PORT`, 9464, and `FF_METRICS_HOST`, 127.0.0.1; `FF_METRICS_PORT=0` serves none). The API's port never serves them.

```bash
curl -s localhost:3000/healthz                           # the process is alive
curl -s localhost:3000/readyz                            # it can serve: {"status":"ready","checks":{"database":"ok","kubernetes":"ok"}}
# 503 {"status":"not ready","checks":{"database":"connect ECONNREFUSED 127.0.0.1:5432","kubernetes":"ok"},…} says which failed
curl -s localhost:9464/metrics | grep -E '^ff_(invocations|notification|alarm|rating)'
# ff_invocations_total{outcome="success"} 3
# ff_notification_attempts_total{channel="webhook",result="delivered"} 1
# ff_alarm_evaluations_total 12
# ff_rating_lag_seconds 2591.4
```

- **The backend's own metrics:** invocations by outcome (`success`, `error`, `timeout`, `throttled`, `platform_error`, `lost`), how long they ran and their cold starts, and where each cold start's time went, stage by stage (`ff_cold_start_stage_seconds`: `asked`, the backend's own work before it asks for a pod; `placed`, to the container's start; `booted`, to the runtime listening, `loaded`, to its code loaded, and `seen`, to the call given to the function, from what a runtime of protocol 4 says of its start in its first answer and in that of every call it held for its load; a call sent to a starting pod before its code loaded is given to the function as the code has loaded, its `seen` zero), invocations refused (`rate_limit`, `credit`), notification attempts by channel and result, alarm evaluations and changes of state, the API's answers by status class; and its watch of the functions' pods, which a cold start's wait reads: its restarts by reason (`ff_pod_watch_restarts_total`: `time` when Kubernetes ended it at its time, `failure`, `relist`) and the seconds since it last heard from Kubernetes (`ff_pod_watch_age_seconds`), a minute or so at most while it is up. A pod starts with a whole CPU, lowered to its size's once its code has loaded (`K8S_START_CPU_MILLICORES`): the resizes down (`ff_start_cpu_resizes_total`: `lowered`, and `failed`, which are tried again), and the pods still on their start's CPU a minute after their container started (`ff_start_cpu_overdue_pods`, 0 when all is well, an alert past 5 minutes); and the instances of an account's functions that ran no call, stopped for room in its quota, by reason (`ff_instances_stopped_for_room_total`: `cold_start`, for a cold start that waits for it, and `ahead`, room kept for the next cold start), each of which may cost its function a cold start at its next call.
- **Read from the database at each scrape:** the rating's lag (since the end of the last hour rated: between about 33 minutes and an hour and a half when it keeps up), the alarm evaluator's (about a minute), the deliveries waiting to be sent, and the accounts whose month doesn't reconcile (as `npm run billing:reconcile` says, computed at most once an hour). The process's own, prefixed `ff_backend_`: CPU, memory, the event loop's lag.
- **The cluster's side** (P-53, part 2) is optional: `hack/k8s/monitoring-up.sh` installs a metrics store that scrapes the backend and the cluster, alert rules that e-mail the operator (a Mailpit in the cluster catches them), and Grafana with two dashboards. Start the backend with `FF_METRICS_HOST="$(hack/k8s/host-address.sh)"` for the store to reach it. The [Kubernetes dev guide](kubernetes-dev-guide.md#the-operators-monitoring) says how to open each part.
- **The database's disk:** `FF_DATABASE_DISK_BYTES` tells the metrics the database server's disk, for the alert when the database fills 80 % of it; unset, there is no such alert.
- **The log** is readable lines in development. `FF_LOG_FORMAT=json` writes what production writes by default: one JSON object a line, with `time`, `level`, `context`, `message`, an error's `stack`, and the `requestId` of the request it was logged for, the same as in the answer's `x-ff-request-id`. In development that includes each SQL query, with its parameters. Every line of a request then comes with one filter, which skips the watcher's own lines: `FF_LOG_FORMAT=json npm run start:dev | jq -cR 'fromjson? | select(.requestId == "<id>")'`. The backend writes no log files: everything goes to stdout.

**Renew the cluster token.** The backend's token is valid for 24 hours. When calls to Kubernetes start failing with `Unauthorized`, run `hack/k8s/mint-token.sh`. `cluster-up.sh` does this as well.

**After changing a runtime** (`runtimes/nodejs` or `runtimes/python`), rebuild and reload the image. New pods use it. To move an existing function onto it, restart its Deployment (with `NS` and `ID` from sections 3 and 4).

```bash
runtimes/python/tests/container-smoke.sh && hack/k8s/load-images.sh
kubectl -n "$NS" rollout restart deploy/fn-$ID
```

**Run the tests.** Use the fast ones while you work and the cluster ones before you commit:

```bash
(cd BE && npm run lint)                                  # the backend's linter, with type information, seconds
(cd BE && npm test)                                      # backend unit tests, seconds; one file: (cd BE && npx jest src/<file>.spec.ts)
(cd BE && npm run test:db)                               # migrations against real PostgreSQL (compose), seconds
(cd BE && npm run migration:check)                       # the migrations build exactly the entities' schema
(cd FE && npm test)                                      # console unit tests, seconds
(cd runtimes/nodejs && npm test)                         # Node.js runtime protocol
(cd runtimes/python && python3 -m unittest discover -s tests)   # Python runtime protocol
(cd cli && cargo test --locked)                          # the ff command: unit tests, then its binary against a scripted API, seconds
hack/test-sam-fixtures.sh                                # every SAM template kept as a fixture, which sam validate --lint takes (hack/install-tools.sh sam), about 20 s
hack/test-updater.sh                                     # the development server's updater against a stand-in for GitHub, seconds
hack/test-status.sh                                      # the status page: its probe against a stand-in for FF behind the server's proxy, then the page, seconds
hack/k8s/test-it.sh                                      # the Kubernetes driver on the dev cluster, about 6 min
hack/k8s/test-logging-filter.sh                          # the log collector's configuration and filter, in its image, seconds
hack/k8s/test-rbac.sh                                    # the backend's cluster permissions
hack/e2e.sh                                              # the whole stack through the API, about 20 min; 25 with Docker's data on a spinning disk
hack/e2e.sh --only queues                                # one of its sections, after what it needs; --list names them, --from runs on from one, in each of the three
hack/e2e-tenancy.sh                                      # every route as another account and anonymously, about 7 min
hack/cli-e2e.sh                                          # the ff command on the stack, and in Docker, about 15 min
hack/e2e-aws-tools.sh                                    # ff init's Terraform project applied by OpenTofu and Terraform's CLI, about 11 min
hack/e2e-order.sh                                        # a FIFO queue's order, and a FIFO topic's in two queues, which backends killed and connections cut must not break, then without the locks, which must, about 5 min
hack/test-images.sh                                      # the backend's, console's and admin app's images, run as the cluster runs them, and the status page's web server, about 3 min
hack/k8s/test-platform-manifests.sh                      # deploy/k8s/platform checked without deploying it, about 1 min
hack/e2e-platform.sh                                     # FF deployed from deploy/k8s on a cluster of its own, through its edge, about 15 min
hack/backup-drill.sh                                     # the restore drill: both databases to a moment, the legal records, the packages, about 2 min
```

**The pipeline** runs them in stages, the same here as on the CI server (`.github/workflows/ci.yml`, one job a stage). A failed step is named and the next one runs, so that one run names every failed step, the console's linter's and clippy's alike; only a step the ones after it need, such as `npm ci` or the dev cluster's start, stops the run when it fails (`hack/lib/ci-steps.sh`, which `hack/test-ci-steps.sh` tests). A suite in a step goes on after a failed check and lists every one at its end, each with its section and the time it failed, and where a failure that left nothing after it able to pass stopped: the run, or in L4, L5 and the `ff` suite its section alone, the sections that need it not run (`hack/lib/checks.sh`, which every suite shares, and `hack/lib/sections.sh`; `FF_FAIL_FAST=1` stops at the first, as before). `hack/.ci/report.md` lists each step with its result and its seconds, then the failed checks; on GitHub it is the job's summary:

```bash
hack/ci.sh static            # linters, types, builds, the docs, how-it-works.html's script, the shell scripts, the workflow, gitleaks, about 5 min
hack/ci.sh unit              # every unit suite: backend, console, admin app, both runtimes, the SAM fixtures, alert rules, log filter, about 2 min
hack/ci.sh db                # L2 and the migrations' drift check, on a PostgreSQL 15.20 of its own, about 2 min
hack/ci.sh security          # npm audit, and each image scanned by Trivy with its SBOM in hack/.ci/sbom, about 3 min
hack/ci.sh cluster           # the six below in a row, on the dev cluster, as a laptop runs them: about 55 min
hack/ci.sh l3                # L3: the Kubernetes driver on the cluster, about 5 min
hack/ci.sh l4                # L4: the stack through the API, about 14 min
hack/ci.sh l5                # L5: every route as another account, about 6 min
hack/ci.sh cli               # the ff command on the stack and in Docker, about 13 min
hack/ci.sh aws-tools         # AWS's tools on the stack: ff init's Terraform project applied, planned again, destroyed, by OpenTofu then Terraform's CLI, about 11 min
hack/ci.sh images            # the platform's images, run as the cluster runs them, and its manifests without deploying them, about 8 min
hack/ci.sh advisories        # the last security run's SBOMs and the lockfiles, checked again with the day's advisories: nightly on the CI server, under 1 min
hack/ci.sh tools             # the latest release of each AWS tool the tests pin, and Rust's stable, tried as the pinned ones run: nightly on the CI server
hack/ci.sh order             # hack/e2e-order.sh: nightly on the CI server, and before a release, about 5 min
hack/ci.sh platform          # hack/e2e-platform.sh: nightly on the CI server, about 15 min
hack/ci.sh all               # static, unit, db, security and cluster
hack/ci.sh suggest           # runs nothing: what the working tree's changes need, and the commands that run it, in order
```

**On a machine others share,** one heavy stage at a time, the resource check first (`hack/check-resources.sh`, which each heavy stage runs itself), with `FF_CI_JOBS=2` for the test workers and cargo's jobs. A suite of L2's fixed after a whole run failed it runs alone with `FF_CI_DB_SUITES=<pattern>` (`FF_CI_DB_SUITES=async-invoke hack/ci.sh db`), Jest matching the pattern against each suite's path: the whole run gives the counts. `hack/ci.sh suggest` reads the working tree's changes, the files not added yet among them, and prints the stages and the suites' sections that cover them, as commands in that order: `hack/suggest.map` says, path by path, what a change there needs, its narrower lines first, and `hack/test-suggest.sh` checks in `static` that every file the repository tracks has a line and that every stage and section a line names exists. `hack/ci.sh suggest origin/master` counts everything since `master` too. It skips nothing: GitHub runs every stage on a push, but `static` alone for one that changes documents only.

`security` fails on a high or critical vulnerability that has a fix. One that can't be fixed yet, or whose fix is less than two weeks old, is accepted for a while, with why and until when, and on that date it is reported again: in an image, in `.trivyignore.yaml`, for the one binary it is in; in what a Node.js package ships, in `.npmauditignore`, for that directory and package (`hack/lib/npm-audit.py` reads npm audit's report against it, and `hack/test-npm-audit.sh` tests it). A gitleaks finding that isn't a secret goes in `.gitleaksignore`, by its fingerprint.

**On GitHub,** a push to `master` and a pull request run every stage but `platform` and `order`: the cluster's `l3`, `l4`, `l5`, `cli` and `aws-tools` at once, each on a runner of its own, so that a push is answered in about 25 minutes, a failure in any of them known within that stage's own time; and `images` in the `security` job, after the scans, on the images they built, which Docker's build cache keeps. Each job installs only what its stages use (`deps`), and keeps npm's downloads and, where it builds the `ff` command, Cargo's and its build between runs (`.github/actions/setup`, each job's setup). `ff`'s five builds run in a run started by hand, `gh workflow run ci.yml --ref <branch> -f jobs=cli-builds`: Linux's two and Windows's on a Linux runner with zig, macOS's two on an arm64 Mac, each binary then run on its own system (`hack/cli-smoke.sh`) and `ff`'s tests with it, on Windows, both Macs and both Linux processors, about 25 runner-minutes. A push or a pull request that changes only documents (`docs/` and `*.md` files, but the `ff` command's templates, which it embeds) runs `static` alone, which checks them and every commit's secrets, about 4 minutes in all: a first job, `changes`, compares the commits (`hack/lib/changes.sh`, which `hack/test-changes.sh` tests). The nightly run (02:17 UTC) runs `platform`; `order`, which tries to break a FIFO queue's order (`hack/e2e-order.sh`), and which a run started by hand repeats before a release; `advisories`, which checks the branch's last SBOMs and the lockfiles again with the day's advisories (`hack/lib/last-sboms.sh` fetches them, `hack/test-last-sboms.sh` tests it), after `security` in a run that has it, as one of every job started by hand does, so that it reads that run's own; and `tools`, which tries the latest release of each tool the tests pin: the AWS CLI, the SDK for JavaScript, boto3, OpenTofu, Terraform and its AWS provider, and the SAM CLI through the Lambda spike's flows, whose requests and steps are compared with the pinned versions' recordings (`hack/spikes/lambda/compare.py`, which `hack/test-tools-compare.sh` tests), and Rust's stable release through the `ff` command's lints and tests. The other jobs ran on the commit when it was pushed, but an image or a package unchanged since can have an advisory published the next day, and a tool a new release. A run started by hand names its jobs: `gh workflow run ci.yml --ref <branch> -f jobs=platform` runs that one alone, `-f jobs=static,unit` those two, `-f jobs=l4,cli` two of the cluster's stages, `cluster` its five, `security` or `images` the job that runs both, `all` every one, and `nightly` what the schedule runs, with its issue. **A red nightly run is seen:** it opens one issue, "The nightly run is red", with the run's page and the lines of the failed jobs' logs that say what failed, or comments on the one already open; the next green nightly closes it (`hack/lib/nightly-issue.sh`, which `hack/test-nightly-issue.sh` tests in `static` against a stand-in `gh`).

**Once a month, on AWS itself** (`.github/workflows/aws.yml`, the 1st at 04:41 UTC, or by hand once it is on `master`): `hack/e2e-aws.sh` deploys the small app's `template.yaml` with `sam deploy`, as it is, then checks there what FF reads and leaves to AWS: the page synced to its bucket and served by the bucket's policy, the function URL's CORS for the page's origin, and an order put in the queue, its receipt written by the queue's reader through its mapping and its role and read back at the URL by the API's role. Then it deletes the stack, its buckets emptied first. The page's and the CORS's checks are the ff suite's own (`hack/lib/orders-app.sh`). No database or cache is made, so the orders' own paths are left to the ff suite. Every other run checks the way out offline (`sam validate --lint`, cfn-lint and `tofu validate`). The job is skipped until the repository has an AWS account's role, as the decision log's 63 waits for that account. To turn it on:

1. In the account, add GitHub's OIDC provider (`token.actions.githubusercontent.com`, audience `sts.amazonaws.com`), and a role it may assume only for this repository's `master`: the trust policy's `token.actions.githubusercontent.com:sub` is `repo:<owner>/<repository>:ref:refs/heads/master`.
2. Give the role what one run makes and deletes, each limited to names that start with `ff-monthly-`: CloudFormation's stacks, with SAM's own `aws-sam-cli-managed-default` stack; Lambda's functions, their URLs, permissions and mappings; IAM's roles for the functions, with `iam:PassRole`; S3's buckets and objects, with SAM's bucket `aws-sam-cli-managed-default-*`; SQS's queues; EventBridge's rules; CloudWatch Logs' groups `/aws/lambda/ff-monthly-*`, which Lambda makes and the run deletes. The account's own S3 Block Public Access must let a bucket's policy make its site public.
3. In the repository's settings, set the variable `FF_AWS_ROLE_ARN` to the role's ARN, and `FF_AWS_REGION` if not `eu-west-3`. No secret is kept: each run exchanges GitHub's OIDC token for an hour's credentials.

A run stays within AWS's free tier: three functions called a few times, a queue, two buckets and a rule, for minutes. SAM's bucket for the code, which the first run makes, keeps a few megabytes.

**A release of `ff`** (`.github/workflows/release.yml`) starts at a tag `ff-v<version>` pushed on a commit of `master`, `cli/Cargo.toml`'s version being the tag's, which it checks first. It builds the five as a run by hand does (`.github/workflows/cli-builds.yml`), each tested on its own system; then `hack/release.sh` checks each against its SHA-256, signs it with minisign, and writes `SHA256SUMS` and `latest.json` (the version, the commit, each file's SHA-256), signed too, then verifies every signature against `cli/release/minisign.pub`, the public key `ff` trusts, before anything is published. `hack/downloads-site.sh` makes the downloads site of them, with the install scripts (`cli/release/install.sh` and `install.ps1`, the site's address and the public key put in) and a page saying how to install, and the Linux build deploys it with `ff sites deploy`. GitHub's release holds a copy. Before building, the job checks the tag, the public key and the settings below. `hack/test-release.sh`, in `static`, runs the signing with a throwaway key; `hack/test-install.sh` runs this system's install script against a copy of the site served here, as a customer runs it (`curl … | sh`, or `irm … | iex` on Windows): installed, then refused a changed build and signatures by another key, nothing installed. It runs in `static` with stand-in builds, in each build job with the real ones, and in the `ff` suite's `downloads` section against the site deployed to FF. Before the builds, `hack/runtime-images.sh` builds the two runtime images for the release, `ghcr.io/<owner>/ff-runtime-<runtime>:<the repository's tag>-ff-<version>`, pushes them with the run's own token and saves each as an archive; the five are built with their digests (`FF_BUILD_RUNTIME_IMAGES`), and the archives are signed with the builds and served by the site under `images/`, for a machine whose Docker can't pull them. The `ff` suite's `local_images` section runs these steps against the development stack, the dev registry in `ghcr.io`'s place. The signing key's secret half and its password are the job's two secrets, and they can sign a release and nothing else; the key is yours to make, once:

```bash
hack/install-tools.sh minisign
hack/bin/minisign -G -p cli/release/minisign.pub -s ~/.minisign/ff-release.key   # asks for its password
gh secret set FF_RELEASE_KEY < ~/.minisign/ff-release.key
gh secret set FF_RELEASE_KEY_PASSWORD                                             # asks for it
git add cli/release/minisign.pub                                                  # committed: ff and the install scripts trust it
```

Your copy and GitHub's secret are the only two. A new key means every `ff` installed trusts the old one: a new install by the script, which the downloads page says, with the key's fingerprint.

The downloads site is yours to set up too, once: an FF account of its own whose one bucket holds the site, served at `get.<domain>` by a certificate browsers trust (`ff sites domains add`), and an API key of that account with the scopes `storage:read` and `storage:write` alone:

```bash
gh variable set FF_DOWNLOADS_URL --body https://get.<domain>          # the site's address: the install lines, the update notice
gh variable set FF_DOWNLOADS_ENDPOINT --body https://api.<domain>     # the API ff sites deploy calls
gh variable set FF_DOWNLOADS_BUCKET --body <bucket>
gh secret set FF_DOWNLOADS_KEY                                         # asks for the key
```

FF's development server has its own, `https://get.dev.ffunc.cloud`, which its proxy gives a certificate from Let's Encrypt, where its sites' wildcard has the proxy's own ([`deploy/dev-server/README.md`](../deploy/dev-server/README.md), "The downloads site").

To release, raise the version in `cli/Cargo.toml` on `master`, with `cli/Cargo.lock`, which `cargo check` updates, then `git tag ff-v<version> && git push origin ff-v<version>`. The two packages a release pushes to `ghcr.io`, `ff-runtime-nodejs` and `ff-runtime-python`, must be public, as GitHub made them at the first release, from the public repository: a private one refuses customers' pulls, and their `ff local` then downloads the archive from the site instead (the package's settings on GitHub, "Change visibility", if one ever is).

**The platform's images** (P-60): `BE/Dockerfile`, `FE/Dockerfile` and `admin/Dockerfile`. The two apps bake their addresses into the bundle, so each environment builds its own:

```bash
docker build -t ff-backend BE
docker build -t ff-console --build-arg VITE_API_URL=https://api.example.tn --build-arg VITE_OIDC_AUTHORITY=https://login.example.tn/realms/ff FE
docker build -t ff-admin --build-arg VITE_API_URL=https://api.example.tn --build-arg VITE_OIDC_AUTHORITY=https://login.example.tn/realms/ff admin
```

In production the backend serves no API documents unless `FF_API_DOCS=true`, and believes `X-Forwarded-For` only from the proxies `FF_TRUST_PROXY` names (the edge's addresses), so that the audit log and the rate limits see the caller.

**Reset everything.** This is destructive: it deletes the cluster and all local FF data.

```bash
hack/k8s/cluster-down.sh
docker compose down -v
```

## 6. When something goes wrong

**Is it FF?** On FF's development server, its status page says: `https://status.dev.ffunc.cloud` shows each piece of FF as a customer meets it (the API, the console, the login, the Lambda, S3, SQS and SES endpoints, function URLs, sites and a site at its own domain), probed every minute, its last 90 days and the incidents ([the server's README](../deploy/dev-server/README.md#the-status-page)).

**Where the logs are.** Look there first: most problems name themselves.

| Part | Its log |
|---|---|
| The backend | Its terminal, the one running `npm run start:dev`: `<time> [<level>] [<context>] <message>`, with the stack trace under an error. Every answer carries its request ID in the `x-ff-request-id` header, which the browser's Network tab shows; in JSON (below), each line logged while serving it names it. Started in the background (`npm run start:dev > ~/ff-backend.log 2>&1 &`), it logs to that file: `tail -f ~/ff-backend.log`. |
| The console, the admin dashboard | Their `npm run dev` terminal shows build errors. What happens in the page shows in the browser's developer tools (F12): Console for its errors, Network for each call to the API and its answer. |
| Keycloak | `docker compose logs -f keycloak`. A failed login is a `LOGIN_ERROR` line, with its reason: `error="invalid_redirect_uri"`, `error="invalid_user_credentials"`, … |
| E-mails | Mailpit, http://localhost:58025, keeps every e-mail Keycloak and the backend sent. Without `FF_SMTP_URL`, the backend writes its e-mails to its own log instead. |
| PostgreSQL, S3, Mailpit | `docker compose logs -f postgres`, or `s3`, or `mailpit`. |
| Functions | Section 4, "Logs": the console's Logs tab, `GET /functions/:id/logs`, or `kubectl logs`. |

In development the backend also logs every SQL query, a few every 10 s from its background tasks. To read its log without them, start it with JSON lines and leave out TypeORM's; other lines, such as the compiler's, pass as they are:

```bash
cd BE && FF_LOG_FORMAT=json npm run start:dev 2>&1 | jq -rR --unbuffered '(fromjson? | objects) // {message: .}
  | select(.context != "TypeORM") | ([.time, .level, .context, .requestId, .message] | map(select(. != null)) | join(" ")), (.stack[]? // empty)'
```

| Symptom | Fix |
|---|---|
| `resources: FAIL …` | Free memory or disk first. The thresholds protect the machine; don't lower them to push through. |
| Port 5432 or 9003 already in use | `FF_PG_PORT=55432 FF_S3_PORT=59003 docker compose up -d --wait`, then set `DB_PORT` and `FF_OBJECT_STORE_PORT` in `BE/.env` to match. |
| Port 6550 already in use | `export FF_API_PORT=6551` before `hack/k8s/cluster-up.sh`, then set `K8S_API_URL=https://127.0.0.1:6551` in `BE/.env`. |
| Port 3000 already in use | Set `PORT` in `BE/.env`, and `VITE_API_URL` in `FE/.env.local` to match (see `FE/.env.example`). |
| `Port 5199 is already in use` | The console doesn't move to another port: the login and the backend's `CORS_ORIGIN` name this one. Stop what holds it (`ss -ltnp 'sport = :5199'`). To use another port anyway, change `CONSOLE_PORT` in `FE/vite.config.ts`, add the address to `ff-console`'s redirect URIs and web origins in Keycloak's admin console, and set `CORS_ORIGIN` in `BE/.env`. |
| The console says `Can't reach the API at …` | The backend isn't running at `VITE_API_URL`, or its `CORS_ORIGIN` doesn't include http://localhost:5199. A `BE/.env` from before 2026-10-17 says 5173: take the line from `BE/.env.example`. |
| The console says `The API asks for a login, but this console has none` | The backend runs in OIDC mode, and the console without a login. Set `VITE_OIDC_AUTHORITY` in `FE/.env.local` and restart `npm run dev`, or set `FF_AUTH_MODE=dev` in `BE/.env`. |
| Keycloak answers `Invalid parameter: redirect_uri` | Your Keycloak still has the realm it imported before the console moved to port 5199 (2026-10-17). Reset it, as "Reset Keycloak" in section 5 shows, then open the console again and sign up again: reloading the error page repeats the old request. |
| The admin dashboard's login answers `Client not found`, or `operator@ff.test` can't log in | Your Keycloak imported the realm before the admin dashboard existed (2026-10-17). Reset it, as "Reset Keycloak" in section 5 shows. |
| Keycloak, Mailpit or S3 doesn't answer after `docker system prune` | The prune deleted their stopped containers, not their volumes: `docker compose --profile auth up -d --wait` makes the containers again, with the data they had. |
| 403 `The admin routes take a token issued to the admin dashboard (ff-admin)` | The token came from another client, such as the console's. Log in to the admin dashboard, or get the token through `ff-admin`. |
| 400 `prices.requestsPerMillion: must be 0.20 × 3.0080 = 0.6016` | A book that says its prices are AWS's US$ prices times a rate has one that isn't: change it, or make the book's source `manual`. |
| `Ledger transaction … does not sum to zero`, or `… has fewer than two entries` | Something wrote the ledger around `LedgerService.post()`, such as SQL by hand. The database checks each transaction when it commits, so nothing of it was written. Write a whole transaction, balanced, in one database transaction, or post it through the service. |
| `migration:run` stops with `Price books must start at a whole hour, UTC, for the hourly rating (P-32)` | A book in your database starts within an hour, which the admin dashboard never makes. Remove it if it hasn't started (`DELETE FROM price_books WHERE id = '…'`); one that has started can't be changed, so ask before going further. |
| The backend logs `The hourly rating failed: …` every minute, and `GET /billing/balance`'s `ratedUntil` stops moving | The rating stops at the hour it can't finish, so that no hour is skipped: the message names the problem, such as a database that can't be reached. Fix it; the next turn rates the hour, then every hour after it, and charges each account once. |
| `npm run billing:reconcile` marks an account `DIFFERENT` | Usage reached the database after its hour was rated, and no charge includes it. Compare the account's usage records with `usage_hourly` for the month's hours to find the late ones, and keep shadow mode on until the cause is fixed. |
| 402 `InsufficientCreditException: Invokes stopped at …` | The account's balance has been below the negative buffer for the grace period (P-33). Add credit; invokes go on at once. An owner asks for a pro-forma on the console's Billing page and transfers its total, and you record the transfer on the admin dashboard's Payments page (P-35); or you grant credit on the account's page (P-74). Shadow mode, in its Settings, also lets every invoke through. |
| A grant: 409 `Account … has … TND: taking … TND would leave it below 0.000 TND` | A correction takes the credit left at most (P-74). Take less; or, if the customer owes it, tick "It may leave a debt" (`allowDebt: true`). |
| A grant: 400 `… is above the large-credit threshold` | Above `largeCreditThreshold`, the amount is typed again (`confirmAmount`, D12): the dashboard asks for it in a second step. The threshold is on the Settings page. |
| A grant: 409 `idempotencyKey … was used for another grant` | Each grant takes a key of its own; the dashboard makes one each time its dialog opens. The same key with the same grant is a retry: it answers `"replayed": true` and grants nothing more. |
| The backend won't start: `FF_SELLER_NAME must be set when NODE_ENV=production: pro-formas name the seller and where to pay (P-35)` | In production, set `FF_SELLER_NAME`, `FF_SELLER_TAX_ID`, `FF_SELLER_ADDRESS`, `FF_BANK_NAME` and `FF_BANK_IBAN`: each pro-forma prints them. The development defaults say they are not real, so production refuses them. |
| 400 `received … and withheld … make …, not the pro-forma's …` when recording a transfer | What arrived and what was withheld at source must add up to the pro-forma's total. A partial payment or an over-payment isn't recorded: sort it out with the buyer first. |
| 409 `The transfer for FF-… was recorded on …` | The transfer was already recorded, on that day in Tunisia: each pro-forma takes one. The Payments page shows it, with what it credited. Cancelling it gets the same answer: a paid pro-forma isn't cancelled. |
| 409 `2026-11 isn't over in Tunisia: its invoices are issued from the 1st of the next month` | A month's invoices are issued once it is over, in Tunisia's time. The drafts show meanwhile. |
| An invoice isn't issued: `"…" has a character the PDF's fonts can't write` | The PDF's standard fonts write French and other Latin text, not Arabic script: an account named in Arabic can't be invoiced until a font that writes it is added (see the plan, P-36). Its number goes back, and the other invoices are issued. Meanwhile its owners can give the account its name in Latin letters on the console's Account page, as the company's French name; then issue it again. |
| `No stamp duty applies on …: add one to tax_rates` (or VAT) | No rate in `tax_rates` covers that day: add the rate in force from its first day, as above. |
| The backend logs `Not listening to the ledger: …. Again in 5 s` | Its connection for the ledger's NOTIFY broke, and it opens another. Meanwhile, a cached balance can be a minute old at most. If it repeats, check the database. |
| `ledger_entries is append-only: UPDATE refused` (or `DELETE`, `TRUNCATE`; the same for `ledger_transactions` and `ledger_accounts`) | The ledger is never changed. Post a correcting transaction instead: the movement the other way. |
| 409 `The ledger key … was posted before, with other entries` | A movement reused another's idempotency key: the first stands, and nothing was written. A retry must post the same entries. |
| 409 `Account … is active: only a pending account can be approved` | The change doesn't apply to the account's status any more: another operator changed it first. Reload the account's page; its status history says who did what. |
| 403 `The admin routes are for FF's operators` | The user hasn't the realm role `ff-operator`. Give it in Keycloak's admin console (Users → Role mapping), then log in again. |
| 400 `Every admin change needs a reason` | Send `reason`, 3 to 500 characters, in the body. |
| `The backend did not start` with `Invalid configuration (… problems)` | Each line names a variable and what it expects. With `FF_DEV_USER_ID is no longer read`, your `BE/.env` is from before 2026-10-17: copy `BE/.env.example` again. With `FF_SCALE_TO_ZERO_IDLE_SECONDS is no longer read` or `K8S_TENANT_QUOTA_… is no longer read`, remove those lines: the account's plan sets them now. |
| A backend test stops before it starts: `Must use import to load ES Module: …/node_modules/@nestjs/common/index.js` | NestJS ships its packages as ES modules only, and Jest loads them from the backend's CommonJS only on Node.js 24.9 or newer, with the flag `--experimental-vm-modules`. Check `node --version` (with nvm: `nvm install 24 && nvm use 24`). Then start Jest through npm, which passes the flag from `BE/.npmrc`: `npm test`, `npm run test:db`, or `npx jest <file>`. An editor's test runner, or `node_modules/.bin/jest`, needs `NODE_OPTIONS=--experimental-vm-modules` set itself. |
| After your machine changed networks, functions can't resolve names (`EAI_AGAIN`, even for `kube-dns.kube-system.svc.cluster.local`), and L3's network cases fail | The cluster's node keeps the DNS servers it started with: `docker exec k3d-ff-dev-server-0 cat /etc/resolv.conf` names the old network's (`ExtServers`). Restart the cluster with the k3d in `hack/bin`, which isn't on your `PATH` (a bare `k3d` says the command isn't found): `hack/bin/k3d cluster stop ff-dev && hack/bin/k3d cluster start ff-dev`, about 15 s. The node then names the new network's servers, and L3 passes again. Every pod restarts, those of functions another terminal runs too. |
| 400 `… must not contain the NUL character (U+0000)` | PostgreSQL stores no NUL in text, so the API refuses it in what it keeps: a function's code, names, settings, searches. Remove it. An invocation's input may hold one: the function gets it whole. |
| A function can't reach an outside API: `connect ETIMEDOUT`, or a name that resolves but never answers | Its account's internet egress is off, as every new account's is: `GET /me` says it of each account (`internetEgress`), and `ff account` too. Turn it on in the admin dashboard (the account's page), or with `PUT /admin/accounts/:id/egress`. In development mode, without the admin dashboard: `UPDATE accounts SET internet_egress = true WHERE id = '<FF_DEV_ACCOUNT_ID>';` in the database, then change a function's code or create one: every rollout writes the account's NetworkPolicy. |
| The backend won't start: `K8S_RUNTIME_CLASS must name the sandbox functions run in (gvisor) when NODE_ENV=production` | Production runs customers' code in gVisor. Install it on the nodes, apply `deploy/k8s/optional/runtimeclass-gvisor.yaml`, and set `K8S_RUNTIME_CLASS=gvisor` (the platform's `backend.env` has it). Only a cluster that tries the platform's manifests, without customers, sets `K8S_ALLOW_UNSANDBOXED=true` instead. |
| 400 `… must be at most … on the Starter plan`, or `The Starter plan allows 25 functions per account` | The request goes beyond the account's plan. Ask for less, or move the account to a larger plan ("Plans and limits" in section 5). |
| 400 `An account needs an owner: make another member owner first` | Make another member owner, then change or remove the first one. |
| An invited person doesn't see the account | They must log in with the invited address, within 7 days of the invitation. `GET /members` (or the console's "Members") shows the invitation, and whether it expired; invite again to renew it. |
| 429 `TooManyRequestsException: Rate exceeded: the Starter plan allows …` | The account made more changes or invocations than its plan allows. Wait for the seconds in `Retry-After`. |
| Every API call returns 401 | `FF_AUTH_MODE` isn't `dev`, and the call has no valid token. Use the development values from `BE/.env.example`, or send a token: see "Log in with Keycloak" in section 5. |
| 401 `The token was issued by another issuer` | `FF_OIDC_ISSUER` must be exactly the token's `iss`, `http://localhost:8180/realms/ff` for the local Keycloak, including `localhost`. |
| 403 `This user has no account yet: create one with POST /accounts` | The token is valid, but the user has no account to act for: create one, as "Log in with Keycloak" in section 5 shows. |
| 403 `Your account is waiting for approval` | A new account can't deploy or invoke until it is approved: in the admin dashboard's Approvals, or with the operator's token ("Log in with Keycloak" in section 5). |
| 400 `This user belongs to several accounts` | Name one: `-H "X-FF-Account: <account ID>"`. `GET /me` lists them. |
| 403 `This API key lacks the scope …` | The key wasn't given that scope. Make one that has it; scopes can't be added to a key. |
| 401 `The API key was revoked`, or `has expired` | Make a new key. |
| `migration:run` stops with `tenants that are not 12-digit account IDs` | Functions from before 2026-10-17 can't move to accounts. Reset the database once, as shown after step 7. |
| A function you can see in the console answers 404 to `curl` | The two act as different accounts: `curl` sent `X-FF-Dev-Account`, or the backend runs with another `FF_DEV_ACCOUNT_ID` than when the function was created. |
| An answer is 500 with `… failed because of an internal error (request <id>)` | A failure of the platform, not of your function. The backend's log has the details: search it for the request ID, which every answer also carries in `x-ff-request-id`. |
| The backend logs `The operator's metrics are not served: 127.0.0.1:9464 cannot be listened on: … EADDRINUSE` | Another backend holds the port, such as one started in another terminal. The API serves all the same. Give this one another `FF_METRICS_PORT`, or `0` for none. |
| `/readyz` answers 503 | `checks` says which part failed. The database: start it (`docker compose up -d --wait postgres`). Kubernetes with `Unauthorized`: the cluster token expired, run `hack/k8s/mint-token.sh`; with `no answer within 2 s`: start the cluster (`hack/k8s/cluster-up.sh`). |
| `The backend did not start: The database schema is out of date: … pending` | `cd BE && npm run migration:run`, then start it again. |
| `migration:run` fails with `relation "functions" already exists` | The database was created before migrations were used. Reset it once, as shown after step 7. |
| `npm run test:db` fails with `ECONNREFUSED` | PostgreSQL isn't running: `docker compose up -d --wait postgres`. The tests read `DB_*` from `BE/.env`. |
| Kubernetes calls fail with `Unauthorized` | The token expired: `hack/k8s/mint-token.sh`. |
| Function pods in `ImagePullBackOff` | The runtime image is not in the cluster: `hack/k8s/load-images.sh`. Or the node can't pull the code image (`kubectl -n <namespace> describe pod` names it): `hack/k8s/registry-up.sh` starts the registry and tells the node where it is. A registry that lost the image, its volume deleted, gets it back from the backend, which makes again the images functions use every hour and at its start: restart it. |
| `create` or `update` answers 503 `This FF has no code registry, so it can't deploy a function` | `BE/.env` lacks the registry, as one from before 2026-10-21 does: add `FF_CODE_REGISTRY=http://127.0.0.1:5056` and `FF_CODE_REGISTRY_PULL=ff-dev-registry:5000`, as in `BE/.env.example`, and restart the backend. |
| `create` or `update` answers 503 `The code registry can't be reached: nothing changed, try again in a moment` | The registry isn't running: `hack/k8s/registry-up.sh`, then send it again. |
| `create` fails with `The function failed to load:` | The code didn't load: the runtime's reason follows, and `functionId` names the function, saved as `ERROR`. Fix the code and send it with `PUT /functions/<id>`, rather than create it again: see "If a function cannot load" in section 3. If the answer is 500 instead, the platform failed: see the row below about request IDs. |
| `create` takes 90 s, then fails | The backend couldn't read the runtime's reason in the log store, and waited for the readiness timeout: check the log pipeline (`kubectl -n ff-system get pods`; `hack/k8s/logging-up.sh` installs it). |
| 400 `name must be 1 to 64 letters, digits, hyphens or underscores…` | Function names follow AWS Lambda's rule: no spaces, dots or accented letters, and 64 characters at most. `my-function` or `my_function`, rather than `my function`. |
| 409 `A function named "…" already exists in this account` | Names are unique within an account: choose another name, or change the function that has it (`PUT /functions/<id>`). One whose code failed to load was saved all the same: fix it rather than create it again. |
| 409 `The new version is live, but the function keeps its name …` | Another create or rename took the new name while the update rolled out. The rest of the update went through; rename the function again with a free name. |
| An update answers 400 with `The update was rolled back` | The new version couldn't start; the reason comes first, and `functionId` names the function, as a failed create's answer does. The previous version still serves, and the record is unchanged. |
| An invocation stays `RUNNING`, then becomes `LOST` | The backend stopped during the call, so its answer is unknown; it isn't billed. Invoke again. See "Lost calls" in section 5. |
| The backend logs `Could not create the monthly partitions` | The migrations haven't run (`cd BE && npm run migration:run`), or the database refused: the message says why. An invocation in a month without a partition fails with `no partition of relation "usage_records" found for row`. |
| The backend logs `Could not sample capacity` | The Kubernetes API didn't answer the list of Deployments, or the database refused the samples: the message says why. That minute has no sample; the next minute is sampled as usual. |
| An invoke answers 429 with `TooManyRequestsException: Rate exceeded: no instance was free within …` | More calls arrived together than the function's instances could take within one timeout. Raise `maxInstances` (`PUT /functions/<id>/scaling-config`), or make the calls shorter. |
| `jq: parse error` after `echo "$response" \| jq` in zsh | zsh's `echo` expands `\n` inside JSON strings. Pipe `curl` straight into `jq`, or use `printf '%s' "$response"`. |

More symptoms and fixes are in the dev guide's [troubleshooting table](kubernetes-dev-guide.md#troubleshooting).

## 7. Working rules

For everyone who works in this repository.

1. **One heavy process at a time.** The development machine is shared with other projects' containers, and it freezes when too much runs at once. A heavy process is a build (`npm ci`, `cargo`, `docker build`), an image pull or import, a cluster made or changed, or a test suite (L1 to L5, the `ff` suite, a stage of `hack/ci.sh`). Run one, let it end, then start the next: never two suites at once, never a build while a suite runs, and a run in the background counts as running. Run `hack/check-resources.sh` first. Cap the test workers: `FF_CI_JOBS=2 hack/ci.sh <stage>`; Jest and Vitest `--maxWorkers=2`; `CARGO_BUILD_JOBS=2 RUST_TEST_THREADS=2` for cargo. The jobs on GitHub's runners run at once, each on a machine of its own: this rule is for one machine.
2. **Refactor as you go.** When a task touches code, leave it better than it was: one helper where there were copies, a name that says what it holds, dead code removed, a long function split where the split is natural. Behavior stays the same and the tests prove it: the suites' counts before and after go in the commit's message. A refactor bigger than its task gets a commit of its own, before the task's. A refactor never drops a check.
3. **One commit per task or part,** `type(scope): summary`, with its tests and its documents.
4. **No task or decision number in the code,** its comments or its tests: say why in plain words.
5. **A new API route gets its rules in both of L5's loops** (`hack/e2e-tenancy.sh`), or L5 fails.
6. **The backend's names are mirrored in `ff` and the console:** after changing a DTO or a constant, run `cargo test` and both apps' Vitest; after rewording an API message, search `hack/` for it and run the suite that asserts it.
7. **ESLint is the style check;** there is no Prettier configuration, and `prettier --write` rewrites whole files.
8. **Two races the shell scripts must not have,** which `hack/ci.sh static` refuses. Never pipe into `grep -q`: the scripts run under `pipefail`, and `grep -q`'s exit at its first match fails a writer that is still writing, so a match reads as none, on some runs only; read everything (`… | grep pattern >/dev/null`) or grep a file. And wait for a fresh PostgreSQL over TCP (`pg_isready -h 127.0.0.1`), never its socket: its image's first start runs a server on the socket alone, then restarts it, and a check on the socket can pass in between.
