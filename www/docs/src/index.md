# FF documentation

FF runs your backend as AWS runs it, and bills it in Tunisian dinars. You write a function with AWS Lambda's handler, and FF gives it what an app needs beside it: files in buckets, queues, topics, a PostgreSQL database, a cache, e-mail and a static site. Each one speaks its AWS counterpart's API, so the AWS CLI, the AWS SDKs, SAM templates and Terraform work against FF with one setting changed: the service's address.

When you outgrow FF, `ff export` packs your account for AWS. Your code doesn't change.

## Start here

| If you want to | Read |
|---|---|
| Deploy a first function in five minutes | [Quickstart](quickstart.md) |
| Try FF with no account, on your own machine | [Run an app on your laptop](local.md) |
| Build something real, step by step | [Tutorial: a REST API with a database](tutorial-rest-api.md) |
| Start from a working app | [Templates](templates.md) |
| Know what FF can't do yet | [Limits, and what FF doesn't do yet](limits.md) |

## What FF gives you

| On FF | As on AWS | Page |
|---|---|---|
| Functions in Node.js 24 and Python 3.13 | AWS Lambda | [Functions](functions.md) |
| A web address for a function | Lambda function URLs | [Functions](functions.md#a-web-address) |
| Runs on a schedule | Amazon EventBridge | [Functions](functions.md#a-schedule) |
| PostgreSQL 18 databases | Amazon RDS | [Databases](databases.md) |
| Files in buckets | Amazon S3 | [Buckets](buckets.md) |
| Queues, and calls that don't wait | Amazon SQS, Lambda's asynchronous invoke | [Queues and background work](queues.md) |
| Topics, one message to several readers | Amazon SNS | [Topics](topics.md) |
| Static sites | S3 website hosting and CloudFront | [Static sites](sites.md) |
| E-mail from your app | Amazon SES | [E-mail](email.md) |
| Valkey caches | Amazon ElastiCache | [Caches](caches.md) |
| Logs, metrics, alarms and traces | Amazon CloudWatch, AWS X-Ray | [Logs, metrics and traces](observe.md) |

## The tools

- **`ff`** is FF's command-line tool: one program for Linux, macOS and Windows. It deploys, calls and reads your functions, and runs your whole app on your laptop. [The ff command](cli.md) lists what it does.
- **The console** is the same account in a browser: <https://console.dev.ffunc.cloud>.
- **AWS's own tools** work too. [AWS's CLI, SDKs, SAM and Terraform](aws-tools.md) says how to point them at FF.

## Where things are

| | Address |
|---|---|
| The console | <https://console.dev.ffunc.cloud> |
| The API, which `ff` talks to | `https://api.dev.ffunc.cloud` |
| Downloads of `ff` | <https://get.dev.ffunc.cloud> |
| FF's status, checked every minute | <https://status.dev.ffunc.cloud> |
| The website | <https://www.ffunc.cloud> |

FF runs on one server. Read [its limits, and what it doesn't do yet](limits.md), before you put anything on it that matters to you, and write to <hello@ffunc.cloud> when something breaks or reads wrong.
