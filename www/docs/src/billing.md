# Prices and credit

You pay what AWS charges for the same thing, converted to dinars, and measured in AWS's own units. There is no card: you buy credit in advance, by bank transfer.

> [!NOTE]
> **FF debits nothing today.** We e-mail every account 30 days before that changes. Your usage is measured, priced and shown as it will be billed, so you can see what your app would cost, and your balance doesn't move.

## How a price is made

Each price is AWS's price for the same thing in its US East region, in US dollars, times 3.0080 TND per US dollar, the Central Bank of Tunisia's rate of 14 October 2026. FF adds no fee and no minimum of its own. Prices are before VAT: the 19% VAT is paid when you [buy credit](#buying-credit).

The tables below are the price list in force since 1 December 2026, each price as exactly as FF uses it. A price list never changes once it has started, so a past month keeps its prices.

## Functions

| What is counted | AWS's price | FF's price | Free each month |
|---|---|---|---|
| Requests | US$0.20 per million | 0.6016 TND per million | 1,000,000 |
| Running time, the month's first 6 billion GB-seconds | US$0.0000166667 per GB-second | 0.0000501334336 TND per GB-second | 400,000 GB-seconds |
| Running time, the next 9 billion | US$0.0000150000 | 0.00004512 TND | |
| Running time, past 15 billion | US$0.0000133334 | 0.0000401068672 TND | |
| Instances kept warm, each second they are held | US$0.0000041667 per GB-second | 0.0000125334336 TND per GB-second | None |
| Running time of the calls they answer | US$0.0000097222 per GB-second | 0.0000292443776 TND per GB-second | None |

- **A request** is one call, whether it succeeds, fails or times out. A call FF refuses or loses isn't billed, and the Usage page lists those apart.
- **A GB-second** is one second of a function with 1 GB of memory: a call of 200 ms at 128 MB is 0.125 GB × 0.2 s = 0.025 GB-seconds. Each call's time is rounded up to the millisecond. A cold start's time isn't billed.
- **The free tier** is Lambda's. It covers calls on instances not kept warm, and starts again each month.

**An example.** A function with 256 MB of memory answers 2,000,000 calls of 120 ms in a month. Its running time is 2,000,000 × 0.25 GB × 0.12 s = 60,000 GB-seconds.

| | Used | Free | Billed | Price | Amount |
|---|---:|---:|---:|---|---:|
| Requests | 2,000,000 | 1,000,000 | 1,000,000 | 0.6016 TND per million | 0.602 TND |
| Running time | 60,000 GB-seconds | 60,000 | 0 | 0.0000501334336 TND per GB-second | 0 |
| **The month** | | | | | **0.602 TND** |

The Usage page shows the same month in three lines: usage before the free tier, 4.211 TND, the free tier, −3.610 TND, and the total, 0.602 TND. Each line is rounded to the millime on its own, so the lines can be a millime off their total.

## Buckets and sites

| What is counted | AWS's price | FF's price | Free each month |
|---|---|---|---|
| Storage, the month's first 51,200 GB-months (50 TB) | US$0.023 per GB-month | 0.069184 TND per GB-month | 5 GB-months |
| Storage, the next 460,800 GB-months (to 500 TB) | US$0.022 | 0.066176 TND | |
| Storage, past 500 TB | US$0.021 | 0.063168 TND | |
| Uploads, copies and lists (PUT, COPY, POST, LIST) | US$0.005 per 1,000 | 0.01504 TND per 1,000 | 2,000 |
| Reads (GET, HEAD and the others), and each request to a site | US$0.0004 per 1,000 | 0.0012032 TND per 1,000 | 20,000 |
| Deletes | Free | Free | |
| Data sent out | From US$0.09 per GB, past the first 100 GB | Counted, not billed | |

- **Storage** is measured every hour: the size of all the bucket's files. A GB-month is 1 GB kept for a whole month: the hourly sizes are added up and divided by the month's hours, 720 in a month of 30 days. 100 MB kept for 10 days of such a month is 0.0977 GB × 240 ÷ 720 = 0.033 GB-months. A GB is 1,073,741,824 bytes, as AWS counts it.
- **A site** counts each request to its address as one read, whatever the answer. A browser asks for the page and for each file the page uses: a page with a stylesheet, a script and five pictures is 8 reads. The 20,000 free reads are about 2,500 such visits a month.
- **The free tier** is the account's: all its buckets and sites share it. On the Starter plan, buckets hold 5 GB together, so the free tier covers their storage.

**An example.** A site of 20 MB, kept all month, is 0.0195 GB-months. It is visited 10,000 times in the month, 8 reads a visit, and deployed twice, with 100 uploads and lists in all.

| | Used | Free | Billed | Price | Amount |
|---|---:|---:|---:|---|---:|
| Storage | 0.0195 GB-months | 0.0195 | 0 | 0.069184 TND per GB-month | 0 |
| Uploads and lists | 100 | 100 | 0 | 0.01504 TND per 1,000 | 0 |
| Reads | 80,000 | 20,000 | 60,000 | 0.0012032 TND per 1,000 | 0.072 TND |
| **The month** | | | | | **0.072 TND** |

## Queues

| What is counted | AWS's price | FF's price | Free each month |
|---|---|---|---|
| Requests, the month's first 100 billion | US$0.40 per million | 1.2032 TND per million | 1,000,000 |
| Requests, the next 100 billion | US$0.30 | 0.9024 TND | |
| Requests, past 200 billion | US$0.24 | 0.72192 TND | |

- **A request** is one call to the queue: a send, a receive, a delete or any other. Each 64 KB of messages a request carries counts as one request: a batch of 256 KB is 4.
- **A function that reads a queue:** each batch FF hands it counts as a receive. FF's empty polls, and its deletes once the function has handled the batch, are free.

For example, 3,000,000 requests in a month: 1,000,000 free, and 2,000,000 × 1.2032 TND per million = 2.406 TND.

## Databases

| What is counted | AWS's price | FF's price | Free each month |
|---|---|---|---|
| Storage | US$0.115 per GB-month | 0.34592 TND per GB-month | 1 GB-month |

- **Storage** is the database's size as PostgreSQL reports it, measured every hour, in GB-months as for buckets.
- **The server's hours aren't billed,** where RDS also bills its instance by the hour.

On the Starter plan, a database holds 1,024 MB at most, so the free GB-month covers it. On a plan with more, a database of 2 GB all month is 2 GB-months, 1 of them free, and 1 × 0.34592 TND = 0.346 TND.

## Caches

| What is counted | AWS's price | FF's price | Free each month |
|---|---|---|---|
| Memory | US$0.0256 per GB-hour | 0.0770048 TND per GB-hour | None |

A cache is billed for the memory it was made with, whatever its keys use, for each hour it exists. For example, the Starter plan's cache of 64 MB, for a month of 30 days: 0.0625 GB × 720 hours = 45 GB-hours, and 45 × 0.0770048 TND = 3.465 TND. Delete the caches you only tried.

## E-mail

| What is counted | AWS's price | FF's price | Free each month |
|---|---|---|---|
| Recipients | US$0.10 per 1,000 | 0.3008 TND per 1,000 | None |
| Attachments | US$0.12 per GB | 0.36096 TND per GB | None |

Each recipient of each message counts. Attachments count once for each recipient: a file of 1 MB sent to 10 people is 10 MB. For example, 5,000 messages to one person each, without attachments: 5 × 0.3008 TND = 1.504 TND.

## How the month adds up

1. **FF counts as things happen:** each call when it ends, each request to a bucket, a site or a queue, and each message sent. It measures each bucket's, database's and cache's size every hour.
2. **Each hour, FF prices the month so far,** about half an hour after the hour ends, once its last calls have finished: each quantity times its price, the free tier taken from the month's first units, and the volume tiers applied. The total is rounded once, to the millime.
3. **The hour's charge** is that total less what the month's earlier hours were charged, so rounding never adds up hour after hour. Today it is recorded and not debited.
4. **Months follow the calendar in UTC:** the free tier starts again on the 1st at 00:00 UTC.

## See what you use

```bash
ff usage                     # this month: each function and service, and the cost
ff usage --month 2026-11
ff balance                   # your credit, this month's charges, and whether calls go on
ff usage --aws               # the last three months at AWS's prices, in US dollars
```

The console's Usage page shows the same: what each function and resource used and its cost before the free tier, then the free tier and the month's total. Its CSV has the same lines. The Billing page shows your balance and what moved it.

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
