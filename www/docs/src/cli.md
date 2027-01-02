# The ff command

`ff` is FF's command-line tool: one program, for Linux, macOS and Windows, that talks to FF's API. Everything the console does, `ff` does, and it also runs your app on your laptop.

`ff --help` lists the commands, and `ff <command> --help` says everything about one. This page is the map.

## Install and update

```bash
curl -fsSL https://get.dev.ffunc.cloud/install.sh | sh     # Linux and macOS, into ~/.local/bin
irm https://get.dev.ffunc.cloud/install.ps1 | iex          # Windows, in PowerShell
ff version --verbose
```

The script picks the build for your system (Linux x86_64 and arm64, macOS on Apple and Intel processors, Windows x86_64), checks its SHA-256 and, when [minisign](https://jedisct1.github.io/minisign/) is installed, its signature. A check that fails installs nothing. <https://get.dev.ffunc.cloud> has the builds themselves and the key that signs them.

Once a day at most, `ff` tells you when a newer version is out, with the line that installs it: the same script. `ff config set update_check false` turns the notice off.

## Settings

```bash
ff config set endpoint https://api.dev.ffunc.cloud    # where FF is: once
ff login                                              # in your browser
ff whoami                                             # you, your accounts, your role in each
ff config show                                        # the settings in effect, and where each comes from
ff logout
```

| Setting | Flag | Environment | `ff config set` |
|---|---|---|---|
| FF's address | `--endpoint` | `FF_ENDPOINT` | `endpoint` |
| The account, when your login has several | `--account` | `FF_ACCOUNT` | `account` |
| An API key | none | `FF_TOKEN` | `ff config set-token` |
| A set of settings by name | `--profile` | `FF_PROFILE` | |

A flag comes before the environment, which comes before what `ff config set` saved.

## API keys, for scripts

A login is for a person. A script or a CI uses an API key, which an owner of the account makes with the scopes it needs:

```bash
ff api-keys create --name "CI deploys" --expires 90d \
  --scopes functions:read,functions:write,functions:invoke
ff api-keys list
ff api-keys revoke "CI deploys"
```

The key is printed once. Where it is used, put it in `FF_TOKEN`, or save it with `ff config set-token`, which doesn't show it. The scopes go from `functions:read` to `stacks:write`: `ff api-keys create --help` lists them.

> [!NOTE]
> FF has two kinds of keys. An **API key** (`ffk_…`) is for `ff` and FF's own API. An **access key** (`AKFF…`, from `ff keys create`) is for AWS's tools: see [AWS's CLI, SDKs, SAM and Terraform](aws-tools.md).

## In a script

Every command takes `--output json`, which prints one JSON document, and `--quiet`, which leaves progress out. The exit code says what happened:

| Code | Meaning |
|---|---|
| 0 | Success, "no changes" included |
| 1 | `ff doctor` found an error, or with `--strict` a warning |
| 2 | A usage error: an unknown command or flag, a bad argument |
| 3 | Configuration, connection, or an API error that isn't one below |
| 4 | A deploy failed: the function didn't become ready |
| 5 | The call failed: the function raised an error or timed out |
| 6 | Refused by the account, not the request: no credit, a role's or a key's rights, the plan's rate |

## The commands

**Functions**

| Command | What it does |
|---|---|
| `ff init` | Makes a project's folder from a [template](templates.md) |
| `ff deploy` | Creates or updates a function from a file or a folder; or deploys a SAM template as a stack |
| `ff invoke` | Calls a function with an event and prints its answer; `--async` doesn't wait, `--http` goes through its address |
| `ff list`, `ff get` | The account's functions; one function's settings and state |
| `ff logs`, `ff history`, `ff trace`, `ff metrics` | What it did: see [Logs, metrics and traces](observe.md) |
| `ff env`, `ff secrets` | Its environment variables; its secrets, which nobody reads back |
| `ff url`, `ff domains` | Its web address, and your own domains for it |
| `ff schedule` | Its runs on a schedule |
| `ff scale` | The instances it keeps when idle, and the most it runs |
| `ff publish`, `ff versions`, `ff alias` | Its versions and aliases, as Lambda's |
| `ff async-config` | Retries and destinations of its calls that don't wait |
| `ff delete`, `ff delete-stack` | Deletes a function; deletes a stack and what it made |
| `ff package` | Makes the zip `ff deploy` would send, for AWS Lambda too |

**On your laptop**

| Command | What it does |
|---|---|
| `ff local invoke` | Runs a function once, in Docker |
| `ff local start` | Keeps a function, or a template's whole app, running: see [Run an app on your laptop](local.md) |
| `ff local run`, `ff local mail`, `ff local reset` | Runs a schedule now; lists the mail kept; removes what `ff local` kept |
| `ff local konnect` | A stand-in for Konnect's payment API, on your machine |

**The other services**

| Command | What it does |
|---|---|
| `ff db` | [Databases](databases.md): create, list, get, password, delete |
| `ff buckets` | [Buckets](buckets.md): create, list, get, delete, notify |
| `ff sites` | [Static sites](sites.md): deploy, get, remove, domains, metrics |
| `ff queues`, `ff event-sources` | [Queues](queues.md), and the functions that read them |
| `ff topics` | [Topics](topics.md): create, list, publish, subscribe, metrics, delete |
| `ff email` | [E-mail](email.md): identities, send, messages, suppressions |
| `ff caches` | [Caches](caches.md): create, list, get, password, delete |
| `ff keys` | Access keys for AWS's tools: create, list, revoke |

**The account**

| Command | What it does |
|---|---|
| `ff login`, `ff logout`, `ff whoami` | Your login |
| `ff accounts`, `ff account` | The accounts you reach; the current one's plan and limits |
| `ff api-keys` | API keys for scripts |
| `ff usage`, `ff balance` | The month's usage and its cost; the account's credit: see [Prices and credit](billing.md) |
| `ff config`, `ff version`, `ff completion` | Settings; the version; completion for bash, zsh, fish and PowerShell |

**Leaving, and other tools**

| Command | What it does |
|---|---|
| `ff doctor` | Names what works on FF and wouldn't on AWS Lambda |
| `ff export` | Writes what a move to AWS needs: see [Moving to AWS](moving-to-aws.md) |
| `ff mcp` | Serves `ff`'s commands to an [AI coding agent](mcp.md) |

## Names

Functions are named as on AWS Lambda: 1 to 64 letters, digits, hyphens or underscores. A function's name is unique in your account; a bucket's is unique across FF.
