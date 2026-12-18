# Tutorial: a REST API with a database

You will build a small REST API that keeps its items in PostgreSQL, run it on your laptop, then put the same folder on FF. It takes about fifteen minutes.

You need `ff` ([Quickstart, step 2](quickstart.md#2-install-ff)), Node.js with npm, and Docker for the part on your laptop. For Python, say `--runtime python` in step 1 and follow the README the template writes: the steps are the same.

## 1. Start from the template

```bash
ff init notes --template rest-api --runtime nodejs
cd notes
```

| In the folder | What it is |
|---|---|
| `template.yaml` | The app, as an AWS SAM template: one function, `notes-api`, and its web address |
| `src/app.mjs` | The function: it routes each request, and makes its table at its first call |
| `tests/` | The routes' tests, which need no database |
| `events/` | Two requests, as a function's address sends them |
| `samconfig.toml` | The stack's name, `notes`, as `sam deploy` reads it too |
| `README.md` | These steps, for this folder |

The API has four routes:

| Route | What it does |
|---|---|
| `GET /items` | The latest 50 items, the newest first |
| `POST /items` | Keeps `{"name": "…"}`: 201 with the item |
| `GET /items/<id>` | The item, or 404 |
| `DELETE /items/<id>` | 204, or 404 |

## 2. Run it on your laptop

```bash
(cd src && npm ci --os=linux --cpu=x64 --libc=glibc)    # its libraries, built for Linux
node --test                                             # the routes' tests
ff local start template.yaml --with postgres
```

`--with postgres` runs a PostgreSQL in Docker beside the function and gives the function its address, as `DATABASE_URL`. In a second terminal:

```bash
curl -d '{"name": "Harissa, 2 jars"}' http://notes-api.fn.localhost:3700/items
curl http://notes-api.fn.localhost:3700/items
```

The first terminal shows the function's log as each call arrives. Stop it with Ctrl-C. [Run an app on your laptop](local.md) says what else `ff local` does.

## 3. Deploy it on FF

Log in first, if you haven't ([Quickstart, step 3](quickstart.md#3-log-in)). Then, from the same folder:

```bash
ff deploy template.yaml                          # the stack notes: the function and its address
ff db create notes --secret-for notes-api        # a database, its address the secret DATABASE_URL
```

`ff deploy` installs the libraries in a copy of the folder, packs them with the code as AWS Lambda takes a zip, and returns once the function runs. `ff db create` prints the database's connection string **once**: FF keeps no copy of its password. `--secret-for` hands it to the function as a secret, so you don't need to keep it yourself for this tutorial.

## 4. Call it

```bash
ff invoke notes-api --http POST /items --data '{"name": "Harissa, 2 jars"}'
ff invoke notes-api --http GET /items
```

`ff invoke --http` calls the function through its web address, as a browser would. The address itself:

```bash
ff url show notes-api                            # https://<id>.fn.dev.ffunc.cloud/
curl -k https://<id>.fn.dev.ffunc.cloud/items
```

> [!NOTE]
> **On the beta server**, curl needs `-k` for a function's address, and a browser warns first: [the beta's limits](beta.md#certificates) says why.

## 5. See what happened

```bash
ff logs notes-api                # its log lines
ff history notes-api             # each call: its time, its status, how long it took
ff db get notes                  # the database: its size and its sessions
```

The console shows the same on the function's page: its calls, its logs and its metrics.

## 6. Change it

Edit `src/app.mjs`, then run `ff deploy template.yaml` again: it sends what changed. The old code answers until the new one runs, and stays if the new one can't load.

A page that calls the API from a browser must be let in by its CORS. The template lets one origin in, `http://localhost:5173` unless you name yours:

```bash
ff deploy template.yaml --parameter-overrides AllowedOrigin=https://www.example.tn
```

## 7. Clean up

```bash
ff delete-stack                  # the function and its address
ff db delete notes               # the database, with its data
```

## The same folder on AWS

The template is SAM's and the handler is Lambda's, so `sam build && sam deploy --guided` takes the folder as it is. The one difference is the database's address: on FF it is a secret, on AWS a parameter of the template. The folder's README shows the lines to add, and [Moving to AWS](moving-to-aws.md) says how `ff export` writes them for you.

## Where to go from here

- [Templates](templates.md): a queue and its worker, a scheduled job, a page with its API, thumbnails, payments.
- [Databases](databases.md), [Buckets](buckets.md), [Queues and background work](queues.md): each service on its own.
