# Prices and credit

You pay what AWS charges for the same thing, converted to dinars, and measured in AWS's own units. There is no card: you buy credit in advance, by bank transfer.

> [!NOTE]
> **During the beta, FF debits nothing.** Your usage is measured, priced and shown as it will be billed, so you can see what your app would cost, and your balance doesn't move.

## Functions

| | Price |
|---|---|
| Requests | 0.6016 TND per million |
| Running time | 0.00005013 TND per GB-second |
| Free each month | 1,000,000 requests and 400,000 GB-seconds |

A GB-second is one second of a function with 1 GB of memory: a call of 200 ms at 128 MB is 0.025 GB-seconds. The free tier is Lambda's, and comes back each month.

These are AWS Lambda's US East prices at 3.0080 TND per US dollar, the Central Bank of Tunisia's rate of 14 October 2026. A price list never changes once it has started, so a past month keeps its prices.

## The other services

Each follows its AWS counterpart's price list, in dinars at the same rate:

| Service | Billed as | Free each month |
|---|---|---|
| [Databases](databases.md) | RDS's storage, per GB-month | 1 GB-month |
| [Buckets](buckets.md) | S3 Standard: storage per GB-month, requests by S3's two classes | 5 GB-months, 2,000 PUT and 20,000 GET requests |
| [Queues](queues.md) | SQS: per million requests | 1 million requests |
| [Static sites](sites.md) | Their bucket's storage, each visit a GET request | With the bucket's |
| [E-mail](email.md) | SES: per 1,000 recipients, per GB of attachments | None |
| [Caches](caches.md) | ElastiCache: memory per GB-hour | None |
| Instances kept warm | Lambda's provisioned concurrency | None |

Data sent out to the internet is counted and not billed.

## See what you use

```bash
ff usage                     # this month: each function and service, and the cost
ff usage --month 2026-11
ff balance                   # your credit, this month's charges, and whether calls go on
ff usage --aws               # the last three months at AWS's prices, in US dollars
```

The console's Usage and Billing pages show the same.

## Buying credit

1. On the console's Billing page, ask for a pro-forma: the amount of credit, 19% VAT, FF's bank account, and a reference.
2. Make the transfer, with the reference in its label.
3. FF credits your account when the transfer arrives.

Each month you bought credit, you get an invoice in French. If you withhold tax at source, send FF the certificate and that share is credited too. Cards aren't supported yet.

## When credit runs out

FF never deletes your data for an unpaid balance. What happens, in order:

1. Owners get e-mails before it happens, at the balances they choose, and the console shows a banner.
2. Calls go on down to 1 dinar below zero, then for a grace period of 24 hours.
3. After that, calls are refused, with an error that says the credit is spent, and go on again as soon as credit arrives.

| While out of credit | |
|---|---|
| Functions | Calls refused |
| Buckets | Uploads wait for credit; reading and deleting go on |
| Queues | Sending waits; receiving and deleting go on |
| E-mail | Sending waits |
| Sites and caches | Go on |

Where AWS would bill you, FF stops. It is one of the few places they differ on purpose.
