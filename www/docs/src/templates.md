# Templates

`ff init` writes a working project into a new folder. There are ten templates, each for Node.js and for Python:

```bash
ff init --list                                          # the templates, and what each one makes
ff init jobs --template queue-worker --runtime python   # the folder jobs/
```

| Template | What it makes |
|---|---|
| `function` | One function: its handler, an event to call it with, and a README. The default |
| `rest-api` | A REST API at a function's address, its items in PostgreSQL, CORS for one origin |
| `site-with-api` | A page on a bucket's site that calls a function's address: a guestbook, its entries in a second bucket |
| `queue-worker` | An address that takes jobs into a queue, a worker that reads them in batches, a dead-letter queue |
| `fan-out` | One message, several functions: orders published to a topic, each function reading them from a queue of its own, one by a filter |
| `cron-job` | A job each morning: a report of the day before written to a bucket, its failed runs kept in a queue |
| `image-resize` | An image put in a bucket makes its WebP thumbnail beside it |
| `webhook` | Orders paid through Konnect: each notification kept, the payment checked with Konnect, each order paid once |
| `sam` | `sam init`'s hello world, as FF takes it: one function at its address, as a SAM application |
| `terraform` | An app's Terraform project, which OpenTofu and Terraform apply on FF and on AWS |

## What an app's folder holds

The seven from `rest-api` to `webhook` are whole apps. Each folder has:

- `template.yaml`, the app as an AWS SAM template;
- `src/`, the code, and `tests/`, its tests, which run with nothing else installed;
- `events/`, requests and events to call it with;
- `README.md`, in three parts: **Here**, **On FF** and **On AWS**.

The same folder runs in all three places, its code unchanged:

| Where | With |
|---|---|
| On your laptop | `ff local start template.yaml` |
| On FF | `ff deploy template.yaml` |
| On AWS | `sam build && sam deploy --guided` |

## Which one to start with

- **New to FF:** `function`, with the [Quickstart](quickstart.md).
- **An API for a web or mobile app:** `rest-api`, with the [tutorial](tutorial-rest-api.md).
- **A frontend and its backend together:** `site-with-api`.
- **Work that can wait** (sending e-mail, resizing, calling a slow service): `queue-worker`. Several jobs for one event: `fan-out`.
- **One event that several parts of an app care about** (an order that makes a receipt, a delivery and a statistic): `fan-out`.
- **Payments in Tunisia:** `webhook`. `ff local konnect` runs a stand-in for Konnect on your machine, so you can try a payment from start to end with nothing paid and no merchant account.
- **Already on SAM or Terraform:** `sam` or `terraform`, then [AWS's CLI, SDKs, SAM and Terraform](aws-tools.md).
