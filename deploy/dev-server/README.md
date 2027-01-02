# FF on its development server

FF's own install on its development server, the one in Canada (decision log, 21): FF as production runs it, from [`deploy/k8s`](../k8s/README.md), on one machine that other sites share. It is for development and tests, never for a customer's personal data.

## How it sits on the server

The server has its own rules ([`/data/proxy/README.md`](#its-files) on the server). One Caddy at `/data/proxy` owns ports 80 and 443 for every project. Each project has its directory, `/data/<project>`, owned by the user `deploy`, and one route file, `/data/proxy/sites/<project>.caddy`. FF follows them:
- **k3s** without its ingress (Traefik) or its load balancer (ServiceLB), and node ports on the loopback alone: nothing of the cluster's listens on the public address. Its data, but [its store](#on-the-servers-own-disk), is on the data disk, `/data/kubernetes/k3s`, which it waits for at boot, as Docker waits for `/data/docker`: the disk is mounted with `nofail`, and Docker once started before it, on an empty folder. gVisor runs every function, as in production.
- **The edge** has a fixed address in the cluster, `10.43.0.252`, and the route file `ff.caddy` sends FF's hostnames there. The server's proxy terminates the internet's TLS; the edge does everything else as in production, and believes the caller's address only from that proxy (`FF_EDGE_TRUSTED_PROXIES`).
- **Beside the cluster,** in the Compose project `ff` (`/data/ff`): PostgreSQL for the backend and Keycloak, S3 (SeaweedFS), Mailpit for FF's own mail ([below](#ffs-own-mail)), and the servers of customers' databases ([`deploy/data-db`](../data-db/README.md)), caches ([`deploy/cache`](../cache/README.md)) and mail ([`deploy/mail`](../mail/README.md)). Each listens on the Docker bridge's address (docker0's), which the cluster's pods reach and the internet doesn't. Customers' three servers are on a network of their own, `10.199.0.0/24`, each at a fixed address there, with a Mailpit of their own, to which the mail server hands every message. The cluster's DNS answers their names, `db`, `cache` and `mail`, with docker0's address. The status page's web server is there too, on the proxy's network alone, as the server's other projects' web containers are.
- **The firewall:** pods may reach the node's API server (6443) and its kubelet (10250), and, at docker0's address, PostgreSQL, S3 and mail beside the cluster (5433, 8333, 1025), which their Services send to the host itself; nothing else of the node. Functions' NetworkPolicy opens none of those three: customers' database and cache servers alone, on their ports, at their fixed addresses. A function connects to docker0's address, and Docker sends the connection on to the server's own address, which is the one the cluster's firewall checks the policy against.

| | Production ([`deploy/k8s`](../k8s/README.md)) | This server |
|---|---|---|
| The internet's TLS | The edge's, from Let's Encrypt | The server's proxy's: Let's Encrypt's for the fixed names and, on demand, for customers' own domains; for function URLs, buckets and sites, the one FF gets by its DNS ([below](#function-urls-buckets-and-sites-certificate)) |
| The edge's certificates | Let's Encrypt | Its own authority (`local_certs`), which the proxy checks it against |
| Function URLs, buckets and sites | A wildcard certificate each, by DNS | One certificate for the three wildcards, by DNS, once the server has the key ([below](#function-urls-buckets-and-sites-certificate)); without it, the proxy's own authority's, whose root your browser must trust |
| Customers' own domains | Certificates on demand, at the edge | Certificates on demand, at the proxy, which asks FF first: every hostname that no route names ([below](#customers-own-domains)) |
| PostgreSQL and S3 | Servers of their own, backed up to a second site | Containers beside the cluster, no backup |
| FF's own mail | A mail server | Mailpit, which keeps every e-mail, and sends on through FF's mailbox those to people, once the server has it ([below](#ffs-own-mail)) |
| Customers' databases, caches and mail | Servers of their own ([`deploy/data-db`](../data-db/README.md), [`deploy/cache`](../cache/README.md), [`deploy/mail`](../mail/README.md)), their certificates a public CA's | Containers beside the cluster, their certificates from CAs of their own; 20 caches' ports; customers' mail handed to a Mailpit of their own, none sent |
| Invoices | The seller's and the bank's details | Placeholders that say what they are |
| Nodes | Several | One |

## Installing and updating it

From a checkout, with the server in your SSH config (here `next`, whose address and login stay there):

```bash
deploy/dev-server/install.sh next      # the first time, about 20 minutes; an update, a few
```

The same command installs and updates; once installed, the server also updates itself at night (step 11). It copies the checkout's files to `/data/ff/src` (those git tracks and those it doesn't ignore: never a `.env`, a key or `node_modules`), then runs [`server.sh`](server.sh) there as root. Each step of it does nothing when already done:
1. FF's passwords and keys, made once in `/data/ff/secrets`.
2. Docker's wait for the data disk; the Compose project, and the backend's and Keycloak's databases; FF's own Mailpit, which must say it sends on through the server's mailbox, or through none when it has none; the agents of customers' caches and mail checked with the backend's tokens.
3. k3s's wait for the data disk; k3s and gVisor, at the versions the development cluster runs (`hack/k8s/env.sh`, `hack/k8s/gvisor-up.sh`), each checked against its release's checksum; the firewall's rules for pods; the names of customers' database, cache and mail servers in the cluster's DNS.
4. The images, built on the server and given to k3s, tagged with the commit (with `-dirty-<time>` when the checkout has changes).
5. `deploy/k8s`: base, the Secrets, logging, monitoring, gVisor's RuntimeClass; then the platform with `deploy/k8s/platform/deploy.sh` and this folder's overlay (`k8s/`), with what is the server's own added on the server (`/data/ff/overlay`).
6. The first operator, `operator@dev.ffunc.cloud`, once: FF's realm makes each user's e-mail address its username.
7. The certificate of function URLs, buckets and sites, got or renewed when due, and its timer, once the server has the DNS key ([below](#function-urls-buckets-and-sites-certificate)). Then the route file, installed and the proxy reloaded. The proxy checks a configuration as it loads it; a route it refuses is put back as it was, so that no other project's next reload meets it. The route's block for customers' own domains needs a question in the proxy's main file ([below](#customers-own-domains)): the run looks for it before it changes anything, and stops when it isn't there.
8. Every hostname, through the proxy, as from the internet, once Let's Encrypt has given the fixed names their certificates (a minute or so the first time); and a hostname that is nobody's, which gets FF's no and no certificate.
9. `ff`, as nothing above needs it: one static binary built on the server (`hack/build-cli.sh --container`, on half its processors), which the smoke test deploys a template with. The first build takes a few minutes; Cargo's downloads and build stay in `/data/ff/src/cli/target`, which the copy leaves alone, so an update builds what changed.
10. The status page ([below](#the-status-page)): its probe ([`status/`](status/probe.sh)), every minute, as `ff-status`, a user of its own, whose folder is `/data/ff/status` (FF's folder, `/data/ff`, lets others through, and list nothing). Each minute it checks each piece of FF as a customer meets it, through the proxy: the API's `/healthz`, the console, Keycloak's login page, the Lambda endpoint invoking the canary, S3 reading the probe's page, SQS sending to the probe's queue and receiving the message, SNS publishing to the probe's topic and the queue subscribed to it receiving the message, once the plan of the probe's account has topics, the SES endpoint refusing a request that isn't signed, the canary at its URL, the probe's site, and that site at a domain of its own, as a customer's own domain is served; each minute's answers are one line of `/data/ff/status/minutes.log`, kept 90 days: whether each was the one expected, its status, its time and the days its certificate has left. Then [`render.py`](status/render.py) writes the page from them, `/data/ff/status/page/index.html`: the state now, each check's last 90 days as a bar a day, its uptime this month, the certificates about to end, and the incidents the operator writes by hand in `/data/ff/status/incidents.md`. Its own user in FF's realm, `status-probe@dev.ffunc.cloud` (its password in `/data/ff/secrets/status-probe-password`), has an account of its own, which an operator of the step's own approves the first time; there, with `ff`, the step deploys the probe's stack ([`status/probe/template.yaml`](status/probe/template.yaml): the canary function at its URL, the site's bucket and the queue) and its site's page, adds the site's own domain, `own-domain.dev.ffunc.cloud`, which its CNAME proves, and makes its key once, which reaches that bucket, queue and function alone. Its timer is `ff-status-probe.timer`; its runs are in `journalctl -u ff-status-probe`. Then the page's web server, `status-web` in the Compose project, which serves the page at `https://status.dev.ffunc.cloud`; the step runs the probe once, so that the page is there, and checks it through the proxy. `hack/test-status.sh` runs the probe against a stand-in for FF, then the renderer; `hack/test-images.sh` runs the web server's image.
11. The updater ([`updater/`](updater/update.sh)), last: its systemd timer, `ff-updater.timer`, every 10 minutes, and its settings in `/data/ff/updater` (the admin allow list this run was given, the server's mail and FF's inbox, for a failure), then the version installed, which tells it what is there. Each round asks GitHub for `master`'s newest commit and its push's run; a commit newer than the one installed, whose every job passed, is installed between 01:00 and 05:00 in Tunis: FF's databases dumped into `/data/ff/backups`, the commit's files in a directory of their own, that directory's `server.sh`, then its `smoke.sh`, then the directory made `/data/ff/src` (the one before kept as `/data/ff/src.previous`). A failure stops the timer and e-mails the operator through Mailpit; this script, run again, starts it. Each update's commit, time and result are in `/data/ff/updater/updates.log`, its output in `runs/` beside it, and each round's line in `journalctl -u ff-updater`. A commit installed by hand that `master` doesn't hold, a branch's, stays until `master` holds it.

Then [`smoke.sh`](smoke.sh) takes a customer's path through the proxy: an operator and a customer of its own, each signed in as a browser signs in; an account asked for, the operator told by e-mail, the account approved; a function in gVisor, invoked and called at its URL; a bucket at its own host, and its site; a queue sent to and read; a FIFO queue, once the plan has some, a group's messages received in order and one sent twice received once; a topic, once the plan has some, published to, its message received from the first queue, and the certificate of its signature read; a database and a cache, which a function reaches at the addresses FF gave it; a function made with the AWS CLI at FF's Lambda endpoint (the `amazon/aws-cli` image the suites use), a second version published and an alias moved from the first to it; `ff init`'s SAM hello world deployed with `ff deploy`, called at its URL, and its stack deleted with `ff delete-stack`; an address proved by the link FF e-mails it, and an e-mail from it, which the server of customers' mail hands to Mailpit; the status page's probe run once, which finds every piece of FF up, and the page through the proxy saying so. Then it deletes all of it, closes the account and removes both users, whether its checks passed or not. `--no-smoke` skips it.

The admin app and Keycloak's administration answer only the address the server sees you connect from; `FF_ADMIN_ALLOW='<address>/32 …' deploy/dev-server/install.sh next` gives others.

The updater reaches GitHub with the repository's read-only deploy key and a token that reads the workflow's results, which `install.sh` carries from your machine, once: `FF_UPDATER_KEY=<the key's private file> FF_UPDATER_TOKEN=<a file holding the token> deploy/dev-server/install.sh next`. The server keeps them, root's alone, in `/data/ff/updater`, until others are given. While the repository is public it needs neither: git reaches GitHub over HTTPS, and its API answers anyone. `install.sh` runs `server.sh` under the updater's lock, so the two never run at once. FF's mailbox is carried the same way, `FF_MAIL_RELAY=<file>` ([below](#ffs-own-mail)), and the DNS key, `FF_DNS_KEY=<file>` ([below](#function-urls-buckets-and-sites-certificate)).

## Reaching it

FF's names are under `dev.ffunc.cloud`, in OVH's DNS: `api`, `console`, `admin`, `login`, `s3`, `sqs`, `email`, `lambda`, `sns` and `status` (the status page), and the wildcards `*.fn`, `*.s3` and `*.site`, each an A record to the server's address; `get`, the downloads site, a CNAME to its bucket's site host, `ff-downloads.site.dev.ffunc.cloud` ([below](#the-downloads-site)); and `own-domain`, the status probe's site at a domain of its own, a CNAME to that site's host, `ff-status-<the probe's account>.site.dev.ffunc.cloud`, which step 10 names when the record is missing ([below](#customers-own-domains)). FF's website is at the domain above, `ffunc.cloud`: `www`, a CNAME to its bucket's site host, `ff-www.site.dev.ffunc.cloud`, `docs`, its documentation, a CNAME to `ff-docs.site.dev.ffunc.cloud`, and the bare name, an A record to the server's address ([below](#the-website)). A new name's record must exist before `install.sh` runs, which waits for its certificate, and before the commit that adds it reaches `master`, which the server installs by itself at night. None has an AAAA record: the proxy gets IPv6 callers through Docker's relay, which hides their address, and the admin app answers by address. The domain is `k8s/edge.env`'s, from which `server.sh` and `smoke.sh` take it.

1. **The proxy's root,** for function URLs, buckets and sites on a server without the DNS key ([below](#function-urls-buckets-and-sites-certificate)), which your browser and your system must trust: `ssh next 'sudo docker compose --project-directory /data/proxy exec -T caddy cat /data/caddy/pki/authorities/local/root.crt' > ff-dev-root.crt`. It is the one that already signs the other projects' certificates for the server's address. The ten fixed names need nothing: their certificates are Let's Encrypt's.
2. **The console,** `https://console.dev.ffunc.cloud`: sign up, confirm the address from the e-mail (in your mailbox once the server has FF's own, [below](#ffs-own-mail); in Mailpit before), and ask for an account.
3. **The admin app,** `https://admin.dev.ffunc.cloud`, as `operator@dev.ffunc.cloud`: its password is `ssh next sudo cat /data/ff/secrets/operator-password`, and it sets up its one-time password at its first login. Approve the account there.
4. **Mail:** FF's own, `ssh -L 8026:127.0.0.1:8026 next`, then `http://localhost:8026`; customers', the same with 8126.
5. **The status page,** `https://status.dev.ffunc.cloud`, which anyone may read ([below](#the-status-page)).
6. **The `ff` command:** `FF_ENDPOINT=https://api.dev.ffunc.cloud`, with an API key made in the console (the [getting-started guide](../../docs/getting-started.md)). The API's certificate is Let's Encrypt's; calling a function at its URL takes the proxy's root among your system's.

## FF's own mail

FF's own e-mails, Keycloak's (an address to confirm, a password to reset), the backend's (its notices, an address to prove), the operator's alerts and the updater's, go to Mailpit beside the cluster, which keeps each one (port 8026, above). Since 2026-12-18, when the server got FF's mailbox, Mailpit also sends each on through it, from the mailbox's address, to everyone but the server's own names (`dev.ffunc.cloud` and below, where the operator, the smoke test and the status page's probe have theirs) and the names kept for examples and tests (`example.com`, `.test` and the like), whose e-mails stay on the server alone. An e-mail the mailbox refuses is refused to its sender too, and not kept: Keycloak then says so, and the backend tries its notice again later. The backend's notices to the operator (an account waiting for approval, the month's invoices to write, an account's mail stopped or reviewed) go to FF's inbox, `hello@ffunc.cloud` (`FF_OPERATOR_EMAIL` in [`k8s/backend.env`](k8s/backend.env)), where the smoke test finds its own account's in Mailpit. Alertmanager's alerts and the updater's reports go there too: `server.sh` gives them that address, and restarts Alertmanager when its configuration changes, as it reads it at start only.

- **The mailbox** is `no-reply@ffunc.cloud`, at OVH: its server `smtp.mail.ovh.net`, port 465, TLS from the first byte. Its settings are a file of yours, outside the repository, readable by you alone, which `install.sh` checks, then carries to the server once, as `/data/ff/secrets/mail-relay`: `FF_MAIL_RELAY=<the file> deploy/dev-server/install.sh next`. [`mail-relay.sh`](mail-relay.sh) says what each line takes; a password can't hold a single quote.

  ```
  host=smtp.mail.ovh.net
  port=465
  security=tls
  user=no-reply@ffunc.cloud
  password=<the mailbox's>
  from=no-reply@ffunc.cloud
  ```
- **To stop sending,** remove it, `ssh next sudo rm /data/ff/secrets/mail-relay`, and run `install.sh` again: Mailpit keeps every e-mail and sends none on.
- **The domain's mail** is OVH's Zimbra, `ffunc.cloud` attached to it on 2026-12-18 with two accounts, `no-reply@` and `hello@`, the inbox the website gives, which keeps its mail. OVH wrote the MX records, the two DKIM keys (`ovhmo-selector-1` and `-2`, CNAMEs to OVH's) and autodiscover's SRV record; SPF, `v=spf1 include:mx.ovh.com -all`, was there already; DMARC, `v=DMARC1; p=none; rua=mailto:hello@ffunc.cloud`, only reports. A key of OVH's for the accounts, which its API v2 manages, names its paths without `/v2`: `GET /zimbra/*` grants `GET /v2/zimbra/platform`, where `GET /v2/zimbra/*` is accepted and grants nothing.
- **Customers' mail never goes through it,** so that one customer's spam can't spoil the mailbox's name for FF's own e-mails: their mail server hands every message to a Mailpit of their own, which sends none on (port 8126).
- **`hack/test-mail-relay.sh`** runs FF's own Mailpit as Compose runs it here, before a stand-in for the mailbox's server: what it sends on, from which address, what it keeps alone, and a refusal passed back.

## On the server's own disk

FF's PostgreSQL, the backend's and Keycloak's, keeps its data in `/var/lib/ff/postgres`, and k3s its store, the cluster's own records, in `/var/lib/ff/k3s-store`: on the server's own disk, where everything else of FF's is on `/data`. Every project of the server shares `/data`, and their databases, as FF's installs, keep it busy: from 19 to 27 December 2026 it took 43 ms to answer a request at the median, the server's own disk 0.36 ms.

- **What waited for it:** each call to a function is written down in FF's database, so a call waited for that disk, on some minutes for more than 10 seconds, which the status page counted as down. k3s ends itself when a write to its store waits too long ("Transaction commit failed"), and starts again: twice on 27 December, the second time with all of FF unreachable for a minute.
- **The moves,** once each, by `server.sh` ([`data-folder.sh`](data-folder.sh)): it stops PostgreSQL, or k3s, whose pods keep running, copies the data, compares the copy with it file by file, and starts the program on it. If the copy fails, the program starts again where it was, and the install stops.
- **What was there stays,** as a copy of that day on which nothing starts, an older release of FF neither: the Docker volume `ff_postgres`, and `/data/kubernetes/k3s/server/db.moved`, beside the link `db` that leads k3s to its folder. Remove them once a backup made since has been restored somewhere: `ssh next 'sudo docker volume rm ff_postgres && sudo rm -r /data/kubernetes/k3s/server/db.moved'`.
- **If a folder is lost,** the install stops and says so, and neither program starts on an empty one or on that old copy. Restore a backup into it.

## The status page

`https://status.dev.ffunc.cloud` shows each piece of FF as a customer meets it, probed every minute (step 10): the state now; for FF as a whole and for each check, its last 90 days as a bar a day and its uptime this month; Let's Encrypt's certificates under 14 days from their end; and the incidents. It is served outside the cluster, by a web server of its own beside it, `status-web` in the Compose project (in the profile `status`, which step 10 starts; [`status/web/`](status/web/Dockerfile)): Caddy, as a non-root user, its root read-only, on the proxy's network alone, serving `/data/ff/status/page/index.html` and nothing else, never cached. So the page answers when the cluster or the backend doesn't, and says what is down. The page carries its own Content-Security-Policy: nothing runs or loads in it but its style and its few lines of script, named by their hashes. The probe runs on the server it probes, which the page says: when the whole server is down, so is the page, and its last minutes are the server's.

- **An incident** is written by hand, as root, in `/data/ff/status/incidents.md`, newest first: a heading for each, with its time and what was down, then its paragraphs and lists, with `**bold**`, `` `code` `` and web links. The page shows HTML of its own as text. The next minute's page shows the change.

  ```markdown
  ## 2026-11-12 03:10 UTC: the API down for 12 minutes
  The backend's database restarted during its update. **Fixed** at 03:22; nothing was lost.
  ```
- **What the probe saw:** `ssh next 'sudo tail -n 1 /data/ff/status/minutes.log' | jq .`, each check's answer for the last minute, with `curl`'s error when there was one; its runs, `ssh next 'sudo journalctl -u ff-status-probe -n 20'`.
- **During work on the server,** `sudo systemctl stop ff-status-probe.timer` stops the probe; after 5 minutes, the page says the probe is silent and claims nothing of FF. `sudo systemctl start ff-status-probe.timer` starts it again, as the next install does.
- **The web server's log:** `ssh next 'sudo docker compose --project-directory /data/ff logs status-web'`.

## The downloads site

`https://get.dev.ffunc.cloud` is where the release job publishes `ff` and its install scripts (the getting-started guide's "[A release of `ff`](../../docs/getting-started.md)"): the site of the bucket `ff-downloads`, in an account of its own, "FF downloads", whose one user is `downloads@dev.ffunc.cloud`, its owner. Its domain is proved as any site's own domain is, by its CNAME to the site's host, and the edge serves it so; the proxy gives it a certificate from Let's Encrypt (`ff.caddy`'s `get` block), which a customer's `curl … | sh` must trust, where the sites' wildcard has the proxy's own. Until the first release, it holds a page saying that one comes.

- **The release job deploys it** with `ff sites deploy` and an API key of that account, `storage:read` and `storage:write` alone, until 2027-11-11: GitHub's secret `FF_DOWNLOADS_KEY`, with the repository's variables `FF_DOWNLOADS_URL`, `FF_DOWNLOADS_ENDPOINT` and `FF_DOWNLOADS_BUCKET`. Before the key's end, sign in to the console as `downloads@dev.ffunc.cloud`, make another with the same scopes, set the secret again (`gh secret set FF_DOWNLOADS_KEY`), then revoke the old one.
- **Its user's password and the key** are kept off the server and out of the repository, by whoever set it up; the realm has the user, the backend the account and the key's hash.
- **Made on 2026-11-11** through `lib.sh`'s helpers, as the status probe's account is made: the user in the realm, its account asked for, then approved by an operator of the script's own, removed after; the bucket made a site, the domain added, the key made, each through the API.

## The website

`https://www.ffunc.cloud` is FF's landing page and its blog, at `/blog/`, from [`www/`](../../www/README.md): the site of the bucket `ff-www`, in the downloads site's account, put together by `hack/www-site.sh` and deployed by hand with `ff sites deploy` and that account's key. `www` is proved and served as the downloads site's name is, by its CNAME to the site's host; the bare name, `ffunc.cloud`, is the proxy's alone, which sends its callers on to `www` with their path (`ff.caddy`'s last two blocks, at `server.sh`'s `parent_domain`, the domain above the server's). The proxy gives both their certificates from Let's Encrypt. `https://docs.ffunc.cloud` is its documentation, built from `www/docs` by `hack/docs-site.sh`: the site of the bucket `ff-docs`, in the same account, deployed and proved the same way, in the route's block beside `www`. The landing page's "Sign up" buttons lead to the console's sign-up address, `/signup`, which opens the realm's sign-up form at once; its other links lead to the console, the downloads site and the status page.

## Customers' own domains

A customer's own domain, for a site or for a function's URL, is served here as in production, since 2026-12-24. The customer adds it in the console or with `ff` (`ff sites domains add`, `ff domains add`) and proves it by its DNS: a CNAME to the site's or the URL's host; or, for a bare domain, which can't be a CNAME, the TXT record FF gives and an A record to the server's address, which the backend names and checks (`FF_EDGE_ADDRESSES`, which `server.sh` takes from the DNS, where FF's own names point).

The proxy has no route for such a domain: `ff.caddy`'s block for every hostname that no route names takes it. At the domain's first request, the proxy asks FF whether the hostname is a customer's domain, proved. On a yes, it gets the domain's certificate from Let's Encrypt, in a few seconds, keeps it and renews it, and sends the domain's callers to the edge, which serves the site or the URL there. On a no, the handshake fails, as it did for every unknown hostname before.

- **The question** is Caddy's `on_demand_tls`: `GET http://10.43.0.252/tls/allowed?domain=<hostname>`, at the edge's address in the cluster, on its plain port. The edge passes it on to the backend, for the proxy alone (`FF_EDGE_TRUSTED_PROXIES`), and the answer is the backend's: 200 for a domain proved, 404 for any other ([`deploy/k8s`](../k8s/README.md), "Function URLs").
- **It is in the proxy's main file,** `/data/proxy/Caddyfile`: Caddy takes one such question for the whole proxy, in its global options alone, which no route file can hold. It is the one thing FF has on this server outside its own files, written by hand on 2026-12-24 with your go-ahead, as the server's rule is that no project edits that file; `/data/proxy/README.md` there says so, for the other projects:

  ```
  {
  	on_demand_tls {
  		ask http://10.43.0.252/tls/allowed
  	}
  }
  ```

  `server.sh` never writes it. It looks for it before it changes anything, and stops when it is missing, saying what to add: on another server, add it before the first install, then reload the proxy.
- **The other projects** keep their routes and their certificates as they were: a hostname that a route names never reaches the question, and one that nobody names gets FF's no. While FF is down, a customer's domain whose certificate the proxy holds keeps its handshake, and the edge's answer is the proxy's 502; one whose certificate is still to get waits for FF.
- **Let's Encrypt's limit,** 50 certificates a week for a registered domain, counts for each customer's domain, not for FF's.
- **Its checks:** `server.sh`, at each run, asks the question as the proxy does for a hostname that is nobody's, FF's no, then asks the proxy for that hostname, which gets no certificate. `hack/k8s/test-platform-manifests.sh` runs the edge behind a proxy and asks it the question, from that proxy and from another address.
- **Watched every minute:** the status page's probe has a domain of its own for its site, `own-domain.dev.ffunc.cloud`, proved by its CNAME as a customer's is, which no route names. The probe asks for the site there each minute, the page's check "Own domains", and the page warns when its certificate, Let's Encrypt's, is under 14 days from its end. `server.sh` checks it once the probe's step has it: FF's yes to the question, the certificate, and the site through the proxy.
- **The certificates it got** are in the proxy's log: `ssh next 'sudo docker compose --project-directory /data/proxy logs caddy' | grep 'certificate obtained successfully'`.

## Function URLs, buckets and sites: certificate

One certificate from Let's Encrypt for `*.fn.dev.ffunc.cloud`, `*.s3.dev.ffunc.cloud` and `*.site.dev.ffunc.cloud`, which [`certificates/renew.sh`](certificates/renew.sh) gets and renews: each day after the night's update (`ff-certificates.timer`), and at each install. The proxy, which every project shares, stays as it is: no module, no key and no line of its own changes.

- **How it is proved.** Let's Encrypt gives a wildcard to who can write the DNS record its question asks for. `lego`, in a container that runs for that alone, writes the three, `_acme-challenge.fn.dev`, `_acme-challenge.s3.dev` and `_acme-challenge.site.dev`, with a key of OVH's, then removes them: half a minute in all.
- **What the key can do:** add, change and remove the records of `ffunc.cloud`, and nothing else at OVH: not the domain itself, its owner or its payments. That is enough to send any of FF's names, or its mail, elsewhere, so whoever took it from this server could. It is root's alone; if the server is ever broken into, revoke it at OVH first.
- **Narrowing it,** which takes the OVH account's owner, signed in: order a zone of its own for `acme.ffunc.cloud` (0 € in OVH's price list), hand it over with two NS records in `ffunc.cloud`, lead the three names above there with CNAMEs, which `lego` follows, and accept a key whose rights are `POST /domain/zone/acme.ffunc.cloud/record`, `DELETE /domain/zone/acme.ffunc.cloud/record/*` and `POST /domain/zone/acme.ffunc.cloud/refresh`. Then whoever took it could get a certificate for the three wildcards, and move nothing. Nothing changes in the scripts.
- **Giving it to the server,** once: `FF_DNS_KEY=<file> deploy/dev-server/install.sh next`, the file holding `OVH_ENDPOINT=ovh-eu`, `OVH_APPLICATION_KEY=`, `OVH_APPLICATION_SECRET=` and `OVH_CONSUMER_KEY=`, one a line. It is kept in `/data/ff/certificates/dns-key`, root's alone. Before the first install with it, `renew.sh --trial` on the server asks Let's Encrypt's staging for the same certificate and installs nothing.
- **Where the certificate goes:** `/data/proxy/sites/ff-certificates/wildcards.pem`, which `ff.caddy` names. `renew.sh` looks at a new one before the proxy has it (its three names, its end, its key), then reloads the proxy, and puts the one before back if the reload is refused.
- **When renewing fails,** FF's inbox gets an e-mail each day until it works, and the certificate there goes on: it is renewed with a third of its life left. The status page warns under 14 days.
- **Without the key,** the proxy's own authority signs the three wildcards, and a browser must trust its root ([above](#reaching-it)).
- **Why not one certificate per host, on demand,** as customers' own domains have ([above](#customers-own-domains)): each function URL, bucket and site would take one of the 50 certificates a week that Let's Encrypt gives the whole of `ffunc.cloud`, the smoke test's at every install among them.

## Its files

| File | What |
|---|---|
| `install.sh` | From a checkout: the copy, `server.sh`, `smoke.sh` |
| `server.sh` | On the server, as root: everything above, step by step |
| `smoke.sh` | On the server, as root: a customer's path through the proxy, then nothing of it left |
| `lib.sh` | What the scripts on the server share: FF's names, Keycloak's administration, a user signed in as a browser signs in, FF's API and `ff` as that user |
| `docker-compose.yml` | What runs beside the cluster, installed as `/data/ff/docker-compose.yml`; `server.sh` writes its `.env` |
| `k8s/` | The overlay of `deploy/k8s/platform` with FF's names under `dev.ffunc.cloud`, the edge's Service at its fixed address, the services beside the cluster, and the CAs of customers' database, cache and mail servers mounted for the backend |
| `ff.caddy` | The route, which `server.sh` fills in with the edge's root and installs as `/data/proxy/sites/ff.caddy`: FF's names, each in a block, and every hostname that no route names, for customers' own domains |
| `alertmanager.yaml` | The operator's alerts, to FF's inbox through Mailpit, `server.sh` putting the address in |
| `certificates/` | The certificate of function URLs, buckets and sites: `renew.sh`, its systemd service and timer, which `server.sh` installs in `/etc/systemd/system`; `hack/test-certificates.sh` runs it against stand-ins for lego and the proxy |
| `operator-mail.sh` | An e-mail to the operator through FF's own Mailpit, which the updater and the certificates source |
| `data-folder.sh` | Where FF's PostgreSQL and k3s's store keep their data, and their moves there from `/data`; `server.sh` and `hack/test-data-folder.sh` source it |
| `mail-relay.sh` | FF's mailbox's settings, from the file `install.sh` carries, as the lines of the `.env` that give FF's own Mailpit its relay; `server.sh` and `hack/test-mail-relay.sh` source it |
| `status/` | The status page: `probe.sh`, the probe, and `render.py`, the page; their systemd service and timer, which `server.sh` installs in `/etc/systemd/system`, and `setup.sh`, which `server.sh` runs to make its user, its account, its stack (`probe/`), its key and its settings; `web/`, the page's web server, an image `server.sh` builds and Compose runs; `hack/test-status.sh` runs the probe against a stand-in for FF behind the proxy, then the renderer, and `hack/test-images.sh` the web server |
| `updater/` | The updater: `update.sh`, its systemd service and timer, which `server.sh` installs in `/etc/systemd/system`, and GitHub's SSH host keys, which its git checks GitHub against; `hack/test-updater.sh` runs it against a stand-in for GitHub |

On the server: `/data/ff/secrets` (the passwords and keys, and `mail-relay`, FF's mailbox's, once given, readable by root and `deploy` alone, but `s3.json`, which SeaweedFS's own user reads too), `/data/ff/overlay` (made on each run), `/data/ff/updater` (the updater's settings, key, token, lock, log and runs, root's alone), `/data/ff/certificates` (the DNS key, and lego's account and certificate, root's alone; the copy the proxy serves is in `/data/proxy/sites/ff-certificates`, root's too), `/data/ff/backups` (the databases' dumps, root's alone), `/data/ff/status` (the probe's minutes, settings and key, the days the renderer keeps, and the page, `ff-status`'s; the incidents, root's), `/usr/local/lib/ff-status` (the probe's and the renderer's scripts, which `ff-status` runs and can't change), `/data/kubernetes/k3s` (the cluster), `/etc/rancher/k3s` (its settings, and the nodes' login to the code registry), `/var/lib/ff` (FF's database and k3s's store), and the Docker volumes `ff_s3`, `ff_mail`, `ff_data_db`, `ff_cache` and `ff_customer_mail`. The server's own rules are in `/data/proxy/README.md` there.

## Removing it

```bash
ssh next 'sudo systemctl disable --now ff-status-probe.timer ff-updater.timer ff-certificates.timer; sudo rm -f /etc/systemd/system/ff-{status-probe,updater,certificates}.{service,timer} && sudo systemctl daemon-reload'
ssh next 'sudo rm -rf /usr/local/lib/ff-status && sudo userdel ff-status'
# The route; before the reload, take FF's on_demand_tls block out of /data/proxy/Caddyfile too, by hand.
ssh next 'sudo rm -r /data/proxy/sites/ff.caddy /data/proxy/sites/ff-certificates && sudo docker compose --project-directory /data/proxy exec -T caddy caddy reload --config /etc/caddy/Caddyfile'
ssh next 'sudo /usr/local/bin/k3s-uninstall.sh'      # the cluster, its data and its network rules
ssh next 'sudo docker compose --project-directory /data/ff --profile status down --volumes && sudo rm -rf /data/ff /var/lib/ff /data/kubernetes/k3s; sudo docker volume rm -f ff_postgres'
ssh next 'for p in 6443 10250; do sudo ufw delete allow proto tcp from 10.42.0.0/16 to any port $p; done'
ssh next 'for p in 5433 8333 1025; do sudo ufw delete allow proto tcp from 10.42.0.0/16 to 172.17.0.1 port $p; done'
```

## What it doesn't do yet

- **A function with internet access reaches the node's public address,** as in production: tenants' NetworkPolicy blocks private addresses only. Here the firewall then lets it reach the API server and the kubelet, which ask for credentials it doesn't have. Production's nodes need the same narrow rules, or the node's addresses among those blocked.
- **Anything on the server itself can reach the edge and name any caller:** the allowlist of the admin app keeps the internet out, not the server's other projects. The operator's password and one-time password still stand. The same projects can ask the edge the proxy's question, whether a hostname is a customer's domain, which the domain's own DNS tells anyone.
- **No backup to another site:** the updater dumps FF's databases into `/data/ff/backups` before each update, on the server's own disk; S3's data aren't dumped.
