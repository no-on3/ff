# The beta: limits and what's missing

FF is in beta. It runs on **one server, meant for tests**. Everything in these pages works there unless this page says otherwise. Read it before you rely on anything.

## Don't put on it

- **Personal data of real people**, or anything a law or a contract of yours protects.
- **Anything you can't lose.** The beta server has no backups, and its data may be reset before FF opens for good.
- **Anything that must stay up.** The server updates itself at night, between 01:00 and 05:00 in Tunis, and a function may be unreachable for a moment then. <https://status.dev.ffunc.cloud> shows what is up.

The beta server is not in Tunisia.

## What differs on the beta server

| | On the beta server | When FF opens |
|---|---|---|
| Certificates of functions' addresses, sites and buckets' own hosts | From the server's own authority, which browsers and curl don't know | Public ones, trusted everywhere |
| E-mail your app sends | Accepted, counted and listed, never delivered | Delivered |
| Databases and caches | Reached by your functions alone | Reached from your machine too, over TLS |
| A function calling the internet | Off for a new account | The same: on at your request |
| Billing | Measured and shown, nothing debited | Debited from your credit |
| Backups | None | Databases restored to a point in time within 7 days |

### Certificates

The fixed addresses (the API, the console, `lambda`, `s3`, `sqs`, `email`) have public certificates, so `ff`, the console and AWS's tools work as anywhere. The addresses made for you don't:

- a function's address, `https://<id>.fn.dev.ffunc.cloud`;
- a site's address, `https://<bucket>.site.dev.ffunc.cloud`;
- a bucket's own host, `https://<bucket>.s3.dev.ffunc.cloud`.

A domain of your own is different: a site or a function's address put at one ([Sites](sites.md#your-own-domain), [Functions](functions.md)) answers there with a public certificate, as it will when FF opens.

What that means in practice:

| You want to | Do this |
|---|---|
| Call a function's address from a terminal | `ff invoke <name> --http GET /path`, or `curl -k` |
| Open a site or an address in a browser | Accept the browser's warning, or put it at a domain of yours |
| Have a page call a function from the browser | Open the function's address once in that browser and accept its warning first, or the page's calls fail; or put the function's address at a domain of yours |
| Use a bucket with the AWS CLI | Nothing: it goes through `s3.dev.ffunc.cloud` |
| Receive a webhook from another service (a payment provider, GitHub) | Put the function's address at a domain of yours, whose certificate the sender trusts. Or try it with `ff local` |

### Calling the internet from a function

A new account's functions reach FF's own services (your buckets, queues, mail, databases and caches) and nothing else. A call to an outside API fails to connect. `ff account` says whether your account's internet access is on; to have it turned on, write to <hello@ffunc.cloud> with what you'd like to call.

## The beta plan's limits

Every account is on the beta plan. `ff account` shows these, and a request past one is refused with the limit in its message.

| | Limit |
|---|---|
| Functions | 25, each with 128 to 1,024 MB and a timeout of 1 to 300 s |
| Instances of one function | 10 at most; 3 unless you say |
| Instances of all your functions | 20 together, with 8 GB of memory among them, each counting its memory and 40 MB for its sandbox |
| Calls | 100 a second |
| Schedules | 20 |
| A function's code | 3 MiB for one file; a zip of 50 MB, 250 MB unpacked |
| An event, or a request to an address | 6 MB |
| Logs kept | 14 days |
| Calls' history kept | 30 days |
| Databases | 1, of 1,024 MB, 10 sessions at once |
| Buckets | 5, holding 5 GB together; 100 requests a second |
| Sites | 10 GB sent a month, together |
| Queues | 10, with 100 MB waiting in all; 100 requests a second; 1 MB a message |
| Caches | 1, of 64 MB |
| E-mail | 2 domains or addresses; 200 recipients a day, 1 a second |
| Access keys for AWS's tools | 10 |
| Your own domains | 5 |

When a function needs a new instance and your instances already fill the plan, the ones that aren't running a call stop to make room, the one idle the longest first, and the call waits for them to go, about 5 to 7 seconds on our server. When every instance is running a call, the call is refused at once with `429 TooManyRequestsException` (on Lambda's API, `Reason: ConcurrentInvocationLimitExceeded`), and nothing is charged for it: send it again a moment later. AWS's SDKs do that by themselves. A call whose room hasn't come after 15 seconds is refused the same way.

## What FF doesn't have

FF has the part of AWS a small backend needs, and says no to the rest by name instead of pretending:

- **No IAM.** FF's keys decide who reaches what.
- **No CloudFormation, API Gateway, DynamoDB, SNS, Step Functions or VPC.** A SAM template that names one is refused at its line: `ff doctor template.yaml` lists them.
- **Lambda:** no layers, container images, SnapStart or X-Ray segments. Two runtimes: Node.js 24 and Python 3.13.
- **S3:** no object versions. One copy of your files, in one place.
- **SQS:** standard queues only, no FIFO.
- **SES:** the API only, no SMTP.
- **Payment by card.** Credit is bought by bank transfer: see [Prices and credit](billing.md).

## Tell us what breaks

Write to <hello@ffunc.cloud>. A report we can act on has:

1. What you ran, and what you expected.
2. What came back: the command again with `--verbose`, its output pasted as text.
3. `ff version`, and your system.
4. For a call that failed, its request ID, which `ff invoke` and `ff history` show.

Things that read wrong in these pages count too.
