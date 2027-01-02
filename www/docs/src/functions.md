# Functions

FF's functions are **AWS Lambda's**: the same handler, `handler(event, context)`, the same events, the same versions and aliases. Code written for Lambda runs on FF as it is, and code written on FF moves to Lambda as it is.

| | FF | AWS Lambda |
|---|---|---|
| Runtimes | Node.js 24 (`nodejs24.x`) and Python 3.13 (`python3.13`) | These and others |
| The code | One file, up to 3 MiB, or a zip as Lambda takes one: 50 MB, 250 MB unpacked | The same, plus container images and layers |
| Memory and timeout | 128 to 1,024 MB, 1 to 300 s on the Starter plan | 128 to 10,240 MB, 900 s |
| Scaling | One instance per call under way, up to its maximum (3 unless you say, 10 at most on the Starter plan); all your functions' instances within your plan's, an instance that runs no call stopped to make room for a new one, or ahead of it when little room is left | Reserved and provisioned concurrency |
| A web address | As Lambda's function URLs | The same |
| Schedules | EventBridge's expressions, in UTC | EventBridge |
| Billing | Requests and GB-seconds, in dinars; the first 10,000 GB-seconds free each month | The same units, in dollars |

## Deploy

```bash
ff deploy hello.ts                     # one file: the function hello, in Node.js, 128 MB and 5 s
ff deploy hello.py --memory 256 --timeout 30
ff deploy ./orders                     # a folder: packed with its libraries
ff deploy template.yaml                # a whole app, as a SAM template
```

- **One file** is the quickest: `.ts`, `.js` or `.cjs` for Node.js, `.py` for Python. FF runs TypeScript as it is. It turns each `.ts` file into JavaScript once, when you deploy, not at each start, so a cold start doesn't wait for the TypeScript compiler. An error's trace still names the line of the `.ts` file, and `__filename` ends in `.js`, as on Lambda.
- **A folder** is how a function gets libraries. `ff` reads its runtime from `package.json`, `requirements.txt` or `pyproject.toml`, installs the libraries in a copy of the folder, and packs a zip as Lambda takes one. You need npm or pip on your machine; `--container` installs them in Docker instead, which libraries with native code need on macOS and Windows. For Python, `ff` also compiles the modules, yours and the libraries', for Python 3.13, so that a cold start doesn't compile them: with `--container`, or when your machine's Python is 3.13. Otherwise it says so, and the function compiles them at each start. The zip is larger; a module changed by hand inside the zip still runs its old bytecode; the same zip runs on Lambda. `--no-bytecode` leaves the bytecode out.
- **A template** deploys several functions with their queues, topics, buckets and schedules: see [SAM templates](aws-tools.md#sam-templates).

`ff deploy` again sends what changed, and returns once the new code runs. Code that can't load leaves the previous one in service, and the answer says why. `.env` files are left out of the package, since they usually hold secrets; a `.ffignore` file, in `.gitignore`'s syntax, leaves out more.

## The handler

```js
// index.mjs
export const handler = async (event, context) => {
  console.log('request', context.awsRequestId);
  return { ok: true };
};
```

```python
# lambda_function.py
def lambda_handler(event, context):
    print("request", context.aws_request_id)
    return {"ok": True}
```

`event` is what the caller sent. `ff` finds the handler as Lambda's tools do: `function.handler` in the file `ff init` writes, else `index.handler` for Node.js and `lambda_function.lambda_handler` for Python. `--handler src/app.handler` names another.

## Call it

```bash
ff invoke hello --data '{"name": "Ada"}'      # waits for the answer
ff invoke hello --data @events/event.json     # the event from a file
ff invoke hello --async --data '{"n": 1}'     # doesn't wait: retried if it fails
ff list                                       # the account's functions
ff get hello                                  # one function: its settings and its state
```

An event may have up to 6 MB, as on Lambda. [Queues and background work](queues.md) has the calls that don't wait.

## Environment variables and secrets

```bash
ff env set hello GREETING=Ahlan TZ=Africa/Tunis
ff env list hello --show
ff secrets set hello API_TOKEN        # asks for the value, without showing it
ff secrets list hello                 # names and dates, never a value
```

Both reach the function in its environment, `process.env.GREETING` or `os.environ["GREETING"]`. A variable can be read back, like the code. A secret can't, by anyone: not in the console, not through the API. Together they may hold 4 KB, as on Lambda.

## A web address

```bash
ff url enable hello --auth none                                   # anyone may call it
ff url enable hello --auth key                                    # only the account's keys
ff url enable hello --auth none --cors-origin https://www.example.tn
ff url show hello
ff url disable hello
```

The address is `https://<id>.fn.dev.ffunc.cloud/`. Any request to it calls the function with Lambda's function URL event (version 2.0), and the function's answer is the response:

```js
export const handler = async (event) => ({
  statusCode: 200,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ path: event.rawPath, method: event.requestContext.http.method }),
});
```

Each request counts and is billed as one call. `ff domains add hello api.example.tn` puts the address at a domain of yours, once a DNS record proves it is yours: the function answers there with a public certificate of its own.

## A schedule

```bash
ff schedule set hello 'rate(5 minutes)'
ff schedule set hello 'cron(0 2 * * ? *)' --name nightly --input '{"job": "report"}'
ff schedule list hello
ff schedule disable hello --name nightly
```

The expressions are EventBridge's, in UTC, and the function gets EventBridge's Scheduled Event unless `--input` gives another. Each run is a call that doesn't wait, so a run that fails is retried.

## Keep it warm, or let it grow

```bash
ff scale hello --min 1 --max 5
```

A function with no calls for a while stops, and its next call starts it again: a cold start. It takes about 2 seconds at the median, whatever the function's memory, measured on FF's server at 128 MB (1.9 s for TypeScript, 1.8 s for Python); some take longer when the server's disk is busy. Its instance starts on a whole CPU, whatever its memory, until its code has loaded, then runs on its size's share; the start isn't billed. `--min 1` keeps one instance running, billed as AWS bills provisioned concurrency. `--max` is the most it runs at once.

## Versions and aliases

```bash
ff publish hello --description 'First release'    # version 1, which never changes
ff alias set hello live 1                         # the alias live names version 1
ff deploy hello.ts --publish                      # new code, published: version 2
ff alias set hello live 1 --also 2 10%            # a tenth of live's calls go to version 2
ff alias set hello live 2                         # then all of them; a rollback names the version before
ff invoke hello:live
```

They are Lambda's. A function's address, its schedules and the queues it reads can go through an alias, so a new version reaches your users when you move the alias, not when you deploy.

## Delete

```bash
ff delete hello      # with its history, logs, versions and aliases, after asking
```

## What differs from AWS Lambda

1. **The region and the account numbers are FF's:** `tn-tunis-1`, in every ARN. Code that reads its region from `AWS_REGION` moves as it is; an ARN written into the code must change.
2. **No IAM.** A function's role is kept and has no effect. FF's keys decide who reaches what.
3. **Out of credit, calls are refused,** where AWS bills: see [Prices and credit](billing.md).
4. **Not offered:** layers, container images, VPCs, SnapStart, X-Ray's segments, code signing, file systems, Lambda@Edge. FF refuses each by name instead of ignoring it.
5. **Secrets are FF's own.** Lambda has variables only; `ff export` turns each secret into a parameter that CloudFormation doesn't show back.

`ff doctor <folder>` reads your code and names each line that works on FF and wouldn't on Lambda. [Moving to AWS](moving-to-aws.md) has the rest.
