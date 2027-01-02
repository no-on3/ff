# Limits, and what FF doesn't do yet

FF runs on **one server**, which is not in Tunisia. Everything in these pages works there unless this page says otherwise. Read it before you rely on anything.

## Don't put on it

- **Personal data of real people**, or anything a law or a contract of yours protects.
- **Anything you can't lose.** There are no backups today, and the data may be reset.
- **Anything that must stay up.** The server updates itself at night, between 01:00 and 05:00 in Tunis, and a function may be unreachable for a moment then. <https://status.dev.ffunc.cloud> shows what is up.

## What FF doesn't do yet

| | Today | Planned |
|---|---|---|
| E-mail your app sends | Accepted, counted and listed, never delivered | Delivered |
| Databases and caches | Reached by your functions alone | Reached from your machine too, over TLS |
| Billing | Measured and shown, nothing debited. We e-mail every account 30 days before that changes | Debited from your credit |
| Paying | Credit bought by bank transfer: see [Prices and credit](billing.md) | With your Tunisian bank card too |
| Backups | None | Databases restored to a point in time within 7 days |

### Calling the internet from a function

A new account's functions reach FF's own services (your buckets, queues, topics, mail, databases and caches) and nothing else. A call to an outside API fails to connect. `ff account` says whether your account's internet access is on; to have it turned on, write to <hello@ffunc.cloud> with what you'd like to call.

## The Starter plan's limits

Every account starts on the Starter plan. `ff account` shows these, and a request past one is refused with the limit in its message.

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
| Queues | 10, standard or FIFO, with 100 MB waiting in all; 100 requests a second; 1 MB a message |
| Topics | 10, with 20 subscriptions each; 100 requests a second; 256 KB a message, or up to 1 MB if the topic says so |
| Caches | 1, of 64 MB |
| E-mail | 2 domains or addresses; 200 recipients a day, 1 a second |
| Access keys for AWS's tools | 10 |
| Your own domains | 5 |

When a function needs a new instance and your instances already fill the plan, the ones that aren't running a call stop to make room, the one idle the longest first, and the call waits for them to go, about 5 to 7 seconds on our server. Most calls don't have to wait, because FF makes room ahead: when a new instance leaves too little room for another one of 1,024 MB, the instance idle the longest stops right away, if one isn't running a call. That instance's function then starts from zero at its next call. When every instance is running a call, the call is refused at once with `429 TooManyRequestsException` (on Lambda's API, `Reason: ConcurrentInvocationLimitExceeded`), and nothing is charged for it: send it again a moment later. AWS's SDKs do that by themselves. A call whose room hasn't come after 15 seconds is refused the same way.

## What FF doesn't have

FF has the part of AWS a small backend needs, and says no to the rest by name instead of pretending:

- **No IAM.** FF's keys decide who reaches what.
- **No CloudFormation, API Gateway, DynamoDB, Step Functions or VPC.** A SAM template that names one is refused at its line: `ff doctor template.yaml` lists them.
- **Lambda:** no layers, container images, SnapStart or X-Ray segments. Two runtimes: Node.js 24 and Python 3.13.
- **S3:** no object versions. One copy of your files, in one place.
- **SQS:** a standard queue's groups are kept but not shared fairly.
- **SNS:** no e-mail, SMS or mobile push: a topic's readers are queues, functions and `https://` addresses.
- **SES:** the API only, no SMTP.

## Tell us what breaks

Write to <hello@ffunc.cloud>. A report we can act on has:

1. What you ran, and what you expected.
2. What came back: the command again with `--verbose`, its output pasted as text.
3. `ff version`, and your system.
4. For a call that failed, its request ID, which `ff invoke` and `ff history` show.

Things that read wrong in these pages count too.
