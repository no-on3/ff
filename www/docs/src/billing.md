# Prices and credit

You pay for what you use, in dinars, measured in AWS's own units. There is no card: you buy credit in advance, by bank transfer.

> [!NOTE]
> **FF debits nothing today.** We e-mail every account 30 days before that changes. Your usage is measured, priced and shown as it will be billed, so you can see what your app would cost, and your balance doesn't move.

## The price list

Each table below lists what is counted and FF's price for it. FF adds no monthly fee and no minimum. Prices are before VAT: the 19% VAT is paid when you [buy credit](#buying-credit).

A price list never changes once it has started. A new one starts at a whole hour, and prices what happens from then on, so a past month keeps its prices.

## What is free each month

Each account's first 10,000 GB-seconds of running time each month are free. Nothing else has a free amount: calls, buckets, sites, queues, topics, databases, caches and e-mail are billed from the first unit.

The free running time starts again on the 1st of each month.

## Functions

| What is counted | Price | Free each month |
|---|---|---|
| Requests | 1 TND per million | None |
| Running time | 0.00006 TND per GB-second | 10,000 GB-seconds |
| Instances kept warm, each second they are held | 0.000015 TND per GB-second | None |
| Running time of the calls they answer | 0.000035 TND per GB-second | None |

- **A request** is one call, whether it succeeds, fails or times out. A call FF refuses or loses isn't billed, and the Usage page lists those apart.
- **A GB-second** is one second of a function with 1 GB of memory: a call of 200 ms at 128 MB is 0.125 GB × 0.2 s = 0.025 GB-seconds. Each call's time is rounded up to the millisecond. A cold start's time isn't billed. The processor comes with the memory, at no price of its own: a function with more memory gets more of it.
- **The free running time** covers calls on instances not kept warm, and starts again each month. 10,000 GB-seconds are 800,000 calls of 100 ms at 128 MB, or 160,000 calls of 250 ms at 256 MB.

**An example.** A function with 256 MB of memory answers 2,000,000 calls of 120 ms in a month. Its running time is 2,000,000 × 0.25 GB × 0.12 s = 60,000 GB-seconds.

| | Used | Free | Billed | Price | Amount |
|---|---:|---:|---:|---|---:|
| Requests | 2,000,000 | 0 | 2,000,000 | 1 TND per million | 2.000 TND |
| Running time | 60,000 GB-seconds | 10,000 | 50,000 | 0.00006 TND per GB-second | 3.000 TND |
| **The month** | | | | | **5.000 TND** |

The Usage page shows the same month in three lines: usage before the free tier, 5.600 TND, the free tier, −0.600 TND, and the total, 5.000 TND. Each line is rounded to the millime on its own, so the lines can be a millime off their total.

## Buckets and sites

| What is counted | Price |
|---|---|
| Storage | 0.40 TND per GB-month |
| Uploads, copies and lists (PUT, COPY, POST, LIST) | 10 TND per million |
| Reads (GET, HEAD and the others), and each request to a site | 1 TND per million |
| Deletes | Not billed |
| Data sent out | Counted, not billed |

- **Storage** is measured every hour: the size of all the bucket's files. A GB-month is 1 GB kept for a whole month: the hourly sizes are added up and divided by the month's hours, 720 in a month of 30 days. 100 MB kept for 10 days of such a month is 0.0977 GB × 240 ÷ 720 = 0.033 GB-months. A GB is 1,073,741,824 bytes, as AWS counts it.
- **A site** counts each request to its address as one read, whatever the answer. A browser asks for the page and for each file the page uses: a page with a stylesheet, a script and five pictures is 8 reads. 125,000 such visits are 1,000,000 reads: 1.000 TND.
- **On the Starter plan,** buckets hold 5 GB together, so their storage costs 2.000 TND a month at most.

**An example.** A site of 2 GB, kept all month, is 2 GB-months. It is visited 200,000 times in the month, 8 reads a visit, and its files are uploaded or listed 120,000 times.

| | Used | Price | Amount |
|---|---:|---|---:|
| Storage | 2 GB-months | 0.40 TND per GB-month | 0.800 TND |
| Uploads and lists | 120,000 | 10 TND per million | 1.200 TND |
| Reads | 1,600,000 | 1 TND per million | 1.600 TND |
| **The month** | | | **3.600 TND** |

## Queues

| What is counted | Price |
|---|---|
| Requests | 2 TND per million |

- **A request** is one call to the queue: a send, a receive, a delete or any other. Each 64 KB of messages a request carries counts as one request: a batch of 256 KB is 4.
- **A function that reads a queue:** each batch FF hands it counts as a receive. FF's empty polls, and its deletes once the function has handled the batch, aren't billed.

For example, 3,000,000 requests in a month: 3 × 2 TND = 6.000 TND.

## Topics

| What is counted | Price |
|---|---|
| Requests | 2 TND per million |

- **A request** is one call to the topic: a publish, a subscription or any other. Each 64 KB of messages a publish carries counts as one.
- **A message sent to a web address** is one request more, counted once however many times FF tries.
- **A message given to a queue or a function** is a request to that queue, or a call of that function, at their prices. It costs the topic nothing.

For example, 1,000,000 messages published, each to two queues that functions read one message at a time: 1,000,000 requests to the topic, and 4,000,000 to the queues, a send and a receive in each. 5 × 2 TND = 10.000 TND, and the functions' calls. Read ten at a time, the receives are 200,000, and the month 6.400 TND.

## Databases

| What is counted | Price |
|---|---|
| Storage | 0.40 TND per GB-month |

- **Storage** is the database's size as PostgreSQL reports it, measured every hour, in GB-months as for buckets.
- **The server's hours aren't billed:** only what the database stores is.

On the Starter plan, a database holds 1,024 MB at most: a full one, all month, is 1 GB-month, 0.400 TND. On a plan with more, a database of 2 GB all month is 2 GB-months, and 2 × 0.40 TND = 0.800 TND.

## Caches

| What is counted | Price |
|---|---|
| Memory | 0.07 TND per GB-hour |

A cache is billed for the memory it was made with, whatever its keys use, for each hour it exists. For example, the Starter plan's cache of 64 MB, for a month of 30 days: 0.0625 GB × 720 hours = 45 GB-hours, and 45 × 0.07 TND = 3.150 TND. Delete the caches you only tried.

## E-mail

| What is counted | Price |
|---|---|
| Recipients | 1 TND per 1,000 |
| Attachments | 0.40 TND per GB |

Each recipient of each message counts: a millime each. Attachments count once for each recipient: a file of 1 MB sent to 10 people is 10 MB. For example, 5,000 messages to one person each, without attachments: 5 × 1 TND = 5.000 TND.

## How the month adds up

1. **FF counts as things happen:** each call when it ends, each request to a bucket, a site, a queue or a topic, and each message sent. It measures each bucket's, database's and cache's size every hour.
2. **Each hour, FF prices the month so far,** about half an hour after the hour ends, once its last calls have finished: each quantity times its price, the free running time taken from the month's first GB-seconds. The total is rounded once, to the millime.
3. **The hour's charge** is that total less what the month's earlier hours were charged, so rounding never adds up hour after hour. Today it is recorded and not debited.
4. **Months follow the calendar in UTC:** the free running time starts again on the 1st at 00:00 UTC.

## See what you use

```bash
ff usage                     # this month: each function and service, and the cost
ff usage --month 2026-11
ff balance                   # your credit, this month's charges, and whether calls go on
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
