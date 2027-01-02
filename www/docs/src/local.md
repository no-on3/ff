# Run an app on your laptop

`ff local` runs your functions on your own machine, in Docker, in the same image FF runs them in. It needs no account and no network: nothing leaves your machine, not even the mail your app sends.

You need [Docker](https://docs.docker.com/get-started/get-docker/) and `ff` ([Quickstart, step 2](quickstart.md#2-install-ff)). The first run downloads the image your function runs in.

## One function

```bash
ff init hello --runtime nodejs
cd hello
ff local invoke . --data @events/event.json      # runs it once, prints its answer and its log
ff local start function.ts --watch               # keeps it running, restarts it when the file changes
```

`ff local start` prints the address to send events to, then the function's log as it comes, until Ctrl-C. The function runs with the memory limit and the timeout it would have on FF, on a read-only disk with a writable `/tmp`, so what fails on FF fails here first.

## A whole app

An app is a [SAM template](aws-tools.md#sam-templates): its functions, and the queues, buckets, schedules and addresses around them. [The templates](templates.md) give you one to start from:

```bash
ff init guestbook --template site-with-api --runtime nodejs
cd guestbook
(cd src && npm ci --os=linux --cpu=x64 --libc=glibc)                 # its libraries, built for Linux
echo '{"api": "http://guestbook-api.fn.localhost:3700"}' > site/config.json    # the page's API
ff local start template.yaml --site Website=site --watch
```

Open <http://website.site.localhost:3700>: a page, its API at a function's address, and two buckets, all on one port. Your browser and curl send every name under `.localhost` to your own machine, so there is nothing to add to a hosts file.

| What the template has | Where it answers here |
|---|---|
| A function's URL | `http://<function>.fn.localhost:3700/` |
| A bucket's site | `http://<bucket>.site.localhost:3700/`; `--site BUCKET=FOLDER` serves a folder as it is |
| Lambda, SQS, SNS, S3 and SES, for the AWS CLI and SDKs | `http://127.0.0.1:3700`, with the key `ff local start` prints |
| A schedule | Runs on time while `ff local start` runs; `ff local run <schedule>` runs it now |
| A topic's messages | Sent to the template's queues and functions at once, and to an address once it confirms, with the link `ff local start` prints |
| Mail the app sends | Kept as files, never sent: `ff local mail` lists them |

## A database and a cache beside it

```bash
ff local start template.yaml --with postgres,valkey
```

`--with` runs a PostgreSQL and a Valkey in Docker and gives every function their addresses, as `DATABASE_URL` and `REDIS_URL`: the names `ff db create` and `ff caches create` use on FF. Their data stays from one start to the next.

## Secrets

Secrets never go in the template. Put them in a file named `.env.local` beside it, one `NAME=value` a line; `ff local start` gives them to the functions, and `ff init`'s `.gitignore` keeps the file out of git.

## Start again from nothing

```bash
ff local reset            # the logs, the buckets' files and the mail ff local kept, after asking
ff local reset --data     # and the database's and the cache's data
```

Everything `ff local` keeps is in the project's `.ff/local/` folder.

## What only FF does

`ff local` answers as FF answers, with the same checks and the same refusals. A few things need the real platform:

| | Here | On FF |
|---|---|---|
| Addresses | `http://` under `.localhost` | HTTPS, and your own domains |
| Versions and aliases | None: the code as it is | Published versions, aliases, a share of calls to a new version |
| Scaling | One instance of each function | More instances as calls arrive |
| History, traces, metrics, alarms | The log alone | All of them |
| Mail | Kept as files | Sent, from the domains you proved |
| A topic's messages | Not signed: a program that checks their signature is tried on FF | Signed, as SNS signs them |
| The account | None | Its plan, its usage, its bill |

When the app works here, `ff deploy template.yaml` puts the same folder on FF. Nothing in the code changes.
