# ADR 0021: FIFO queues and topics, over the queue's own table

| | |
|---|---|
| **Status** | Accepted: the queues plan's decisions, confirmed on 2027-01-01 (the decision log's 149), corrected here where its two spikes and AWS's recorded answers said otherwise. To build |
| **Date** | 2027-01-02 |
| **Implementation** | The queues plan, on the branch `feat/queues` |
| **Related** | [ADR 0010](0010-queue.md) (one table for every queue's messages, which this one adds to); [ADR 0004](0004-identity-and-tenancy.md) (an account's keys); the spikes: [`queues-fifo`](../../hack/spikes/queues-fifo/README.md), [`sns`](../../hack/spikes/sns/README.md) |

## Context

FF has Amazon SQS's standard queues. Code written for AWS also uses FIFO queues, which keep the order of a group of messages and drop one sent twice; the redrive of a dead-letter queue; and Amazon SNS's topics, which hand one message to several queues, functions and addresses. This record says how FF keeps them, and what was measured to decide it.

AWS's pages leave some behavior out. Its real answers were recorded by [LocalStack](https://github.com/localstack/localstack)'s tests, and read here as facts.

## FIFO queues

### When a group can be received, as AWS does it

A group can be received when **the first of its messages that remain is visible**. A receive takes the group's messages in order, up to the first that is hidden. So:

- While a consumer holds a group's first messages, the group gives nothing: its first message is hidden.
- When the consumer makes its first message visible again and not the second, the first alone is received.
- A message hidden for longer hides what comes after it in its group, and no other group.

Between groups, the one that has been free the longest comes first.

### The three ways, measured

A receive must find a free group and keep other receivers off it. Three ways were tried over FF's own `queue_messages`, on PostgreSQL 15.20 on the development server, two seconds a measure, with a body of 265 bytes and no trigger:

| Messages a second | Connections | A row for each group | Each group's first message, searched and locked | The same, with an advisory lock |
|---|---|---|---|---|
| Sent one at a time, 1 group | 1 / 4 / 16 | 838 / 1,481 / 1,073 | 813 / 1,048 / 905 | 912 / 1,470 / 1,084 |
| Sent one at a time, 100 groups | 1 / 4 / 16 | 930 / 3,461 / 5,484 | 960 / 3,355 / 5,313 | 829 / 3,574 / 5,792 |
| Received ten at a time and deleted, 1 group | 1 / 4 / 16 | 2,282 / 1,932 / 772 | 3,164 / 2,776 / 1,526 | 3,294 / 3,510 / 1,557 |
| Received ten at a time and deleted, 100 groups | 1 / 4 / 16 | 2,111 / 8,336 / 11,158 | 2,357 / 8,698 / 12,440 | 2,291 / 7,603 / 6,334 |
| Received ten at a time and deleted, 10,000 groups | 1 / 4 / 16 | **1,072 / 3,883 / 5,845** | 39 / 146 / 255 | 48 / 161 / 216 |
| A million groups of one message each, received and deleted | 4 | **1,771** | 1.5 | 1.3 |

Behind a million messages of one group, held by a consumer, another group's message was sent, received and deleted in 5.1 ms with the first way.

Each way kept its order while consumers stopped before their delete and connections were cut in the middle of a receive, over about 15,000 messages in 8 seconds. With no lock at all the same check found 60 faults.

### Decision: a row for each group

`queue_groups` holds **one row for each group that has messages**: the queue, the group, and `free_at`, when its first message is next visible. Every sender and receiver of a group locks its row first.

- **Sending,** in one statement: the groups' rows, in one order, so that two batches never wait for each other; then a number for each message from one sequence, in the order given; then the deduplication IDs; then the messages whose ID is new. A number is taken once its group is held, and the group is held until the commit: inside a group, the order of numbers is the order of commits, and no receiver sees a message while an earlier one is still being written.
- **Receiving,** in one transaction: the rows of free groups, `FOR UPDATE SKIP LOCKED`, the longest free first; then, in a statement of its own, so that it reads what was committed before the lock was given, each group's messages up to the first hidden one; then `free_at` again.
- **Deleting, and changing a visibility:** the group's row, the change, then `free_at` again. A group with no message left loses its row.

Why: it alone keeps its speed when there are many groups, the use a FIFO queue is made for, one group for each customer or order. On few groups the others are faster, by a third to a half, and a group is then bound by its one consumer at a time in any way. Its cost is a row of 109 bytes for each group, and one of 225 bytes for each deduplication ID, for five minutes.

**As built** (`BE/src/queues/fifo-store.ts`, the one module that reads or writes the groups, which `hack/ci.sh static` checks):

- **`free_at` may be out of date, and the order holds.** A receive reads what it takes from the messages, under the group's lock: a time that is too early costs it a look, and it writes the right one. So a group whose messages all expired, or to which only repeats came, needs no care: the next receive drops its row.
- **A repeat answers the first message's ID and number,** from `queue_deduplications`, for five minutes from the first one, received and deleted meanwhile or not. Two messages of one batch with the same ID are one.
- **A message moved to a dead-letter queue takes a new number there,** under that queue's group's lock. With its old one it could come before a message a consumer holds, and give the group two holders. The move holds the groups of both queues, in the one order every transaction that holds several takes them in.
- **A dead-letter queue's messages go back group by group,** each group's in its order, up to its first hidden one, and come behind what the group has where they go. Which groups to hold is known only once the messages were read, so they are read, then the groups of both queues held in that one order, then read again: one received meanwhile stays, and so does what comes after it.
- **A function reads a FIFO queue with the same poller,** no lease on the mapping: while a batch is in a call its groups' first messages are hidden, and no backend's reader is given those groups. A message that doesn't fit the event's 6 MB goes back to the queue at once with every one after it, its receive not counted, where a standard queue's waits in the reader's memory for the next batch.
- **A receive's attempt** is a row with the receipts it gave. Asked again within five minutes, while its messages are as it left them, it answers them again and hides them from then. Two receives under one attempt take turns, on an advisory lock.
- **Two metrics more, by CloudWatch's names:** the groups with a message in flight, in each minute's sample, and the messages sent that repeated one, counted apart from those kept, though its request is billed as any other. An alarm on either names a FIFO queue, since a standard queue has 0 of both for ever.
- **`ff local` keeps the same order without a lock,** in `cli/src/local/sqs/fifo.rs`: one thread at a time has its queues, kept in memory, and when a group is free is worked out from its messages at each receive. The cases both answer are one table, `BE/src/queues/sqs-examples.json`.
- **The lock can be left out,** by `FF_TEST_UNLOCK_QUEUE_GROUPS`, which production refuses: for the test of the order, which must then fail.

**One group is as fast as one sender and one consumer:** about 800 to 1,500 messages a second sent one at a time, about 2,000 received ten at a time. More groups make a FIFO queue fast, on FF as on AWS.

## What every message costs a queue

Two triggers run at each message written or deleted. One keeps the queue's size in the queue's row; the other wakes its readers, with a notice in the same transaction. Both make senders wait for each other: the row is held until the commit, and PostgreSQL sends notices under one lock for the whole database.

| One transaction a send, 16 connections | No trigger | The two, as they were | As decided |
|---|---|---|---|
| Messages sent one at a time, a second | 5,484 | 921 | 4,353 |
| One message written into 10 queues, times a second | | 498 | 3,109 |
| One message written into 100 queues, times a second | | 63 | 502 |

Decision: **a queue's size is kept in sixteen counters,** each connection adding to one of them once a statement, and the size is their sum; **its readers are woken once the write has committed,** by one connection, the queues written meanwhile together. A notice lost with a backend costs a waiting reader its next look, a few seconds at most, as it does today when the listener's connection is cut. Topics need it most: a publish writes into each subscribed queue.

A receive from a standard queue read and sorted every message waiting, to hand out one. It follows its index instead: the message that became visible first, first.

## Topics

### What AWS's clients ask

A minimal SNS endpoint, and each client against it with only the endpoint changed:

- **The protocol** is a form in and XML out, `Version=2010-03-31`, the signature over the service `sns`. Every client sent it so.
- **The AWS CLI, boto3 and the SDK for JavaScript** ran a topic's whole life: made twice, subscribed, published to, filtered, tagged, deleted.
- **A message's signature:** `sns-validator` and `@aws-sdk/lib-sns` accept FF's own once they are told its host, in both versions of the signature, for a notification and for a confirmation; both refuse it as they come, since they know AWS's hosts alone, and both refuse a changed message.
- **Celery** (kombu) makes the topic with `FifoTopic` `false` and two tags, subscribes each queue with raw delivery, and writes the queue's policy: it reads `Policy` and sets it, and works with a FIFO topic and FIFO queues too. It sends SNS's calls to the broker's address when that names a host, so with FF the broker names none, and the two endpoints are AWS's settings, `AWS_ENDPOINT_URL_SQS` and `AWS_ENDPOINT_URL_SNS`.
- **Terraform's provider** sets a topic's attributes one call at a time after making it, the delivery logs' sample rates among them, unasked; then reads them. It reads a new queue's attributes again every five seconds for 25 s before it believes them, one queue after another where one names the other, so the spike's stack, with a dead-letter queue, took 82 s to apply. A second plan finds nothing to change.

### Decision

- **Topics behind a front door of their own,** `sns.<domain>`, in SNS's protocol, with AWS's errors as recorded.
- **A publish writes every delivery itself, in one transaction:** a row in each subscribed queue, in each function's queue of calls that do not wait, and in a queue that FF keeps for each HTTPS address. There is no moment when a publish has answered and a queue has not its message. A topic takes 100 subscriptions: at 100 queues the store carries about 500 publishes a second, and one takes about 9 ms.
- **An HTTPS address has a queue of its own, of a kind no customer sees,** and no table of deliveries beside it. A delivery is what a queue's message is already: a body kept until it is taken, hidden while someone works on it, counted each time, counted in the account's room, and deleted with what it belongs to. The worker takes one from each address in turn, 50 at once in a backend and 10 to one host, so that an address that answers slowly holds up no other.
- **An address confirms its subscription before it gets anything,** by a link with a token that it alone was sent, good for two days. FF keeps the token's SHA-256. The link in each message ends the subscription for whoever follows it, as SNS's does; the address is told, and may take it back for two days.
- **What an address answers:** 2xx is delivered; 5xx, 429 and no answer are tried again, as the delivery policy says; anything else is final. AWS gives the four backoff functions in a drawing alone, so FF's formulas go through points measured on it. A request goes to the internet alone, to the address that was checked, as a webhook's does, and to `https://` alone: messages cross the internet.
- **A subscription's dead-letter queue** gets what can't be delivered, for a queue, a function and an address alike: in the publish's own transaction when its queue or its function is gone, and in the one that ends the last try when an address fails it.
- **A FIFO topic's publish holds its messages' groups first,** by locks that are names alone, then takes their numbers, and writes to every queue in one statement, which holds all the queues' groups before it writes. The second of two publishes to one group begins once the first has committed, so every FIFO queue has one order. Every transaction takes the topic's groups before the queues', and each kind in one order, so none waits for another for ever. Nothing is kept of a group.
- **It remembers a deduplication ID for five minutes, in a table of its own,** beside what each FIFO queue remembers: a message published again goes to no subscription, a standard queue's included, and is answered as the first was.
- **A FIFO topic's message carries no signature:** AWS's has none, and its subscribers are queues alone, FIFO ones or standard. A standard queue gets neither its group nor its ID.
- **What FF publishes for a bucket or a function is a customer's publish:** a bucket's event, a call's record or a dead letter goes through the same code, with the topic's filters, signature, dead-letter queues and counts. For a function, it is written in the transaction that ends the call, so a call has its record or has not ended; what it needs to read, the plan and the signing key, is read before, on no second connection. A FIFO topic takes neither, as on AWS: both publish without a group.
- **A topic's requests are billed on the topic, and what it delivers where it lands:** a message in a queue is that queue's request, one to a function that function's call, and only a delivery to an HTTPS address, which has no other line, is the topic's, counted once at the publish. So a bill says what each thing used, and a message is never on two lines for one piece of work. AWS bills an address's deliveries as notifications, by a price of their own; here they are requests like the others.
- **A topic's metrics are its counts of each minute,** which its requests are billed from, under SNS's names: nothing samples a topic, which holds no message. A minute is there once it is over and written, and an alarm judges it then.
- **A filter policy is read by FF's own matcher,** from one table of cases, AWS's documents and its recorded answers, which `ff` reads too, for a template before a deploy and for `ff local`'s topics. Its limits are SNS's, counted before the policy is read further. One publish's filters share one allowance of work: past it, a delivery whose filter has not been read fails alone, so that no message's shape holds the backend up. The filters of a function reading a queue go through the same matcher, with EventBridge's rules ([ADR 0010](0010-queue.md)).
- **`ff local`'s topics are the template's,** in `cli/src/local/sns.rs`, answering the operations that publish, list, describe and confirm; those that make or change a topic or a subscription are refused, as its queues' are. A publish has every topic alone until each of its messages is in each queue, which is all that one order for a FIFO topic's queues needs in one process. Its messages are not signed: a check of a signature would need a key whose certificate the reader trusts, which only a deployed FF has, so the signature is a text that no check takes, and the documents say it. An address on the laptop's own network is posted to, since that is where one under development is; FF refuses it. 16 of the 22 scenarios of `BE/src/topics/sns-examples.json` run against it; the six others are of what no template sets: tags, permissions, a topic's own delivery policy, and attributes kept without effect.

## What one server carries

Through FF as installed on the development server (one backend, 8 processors shared with other projects): 380 to 510 requests a second to a queue, whatever they are, each 6 to 10 ms when alone. The backend's one process is the limit, at one processor and a quarter; PostgreSQL has room left. Batches of ten carry more: 1,640 messages a second sent.

FIFO queues and topics, measured there once installed, on 2027-01-02: requests a second at 16 connections, the mean of three rounds.

| | A standard queue | A FIFO queue, 10,000 groups |
|---|---|---|
| Sent one at a time | 326 | 319 |
| Sent ten at a time | 315 | 298 |
| Sent, received and deleted one at a time | 371 | 320 |
| Sent, received and deleted ten at a time | 355 | 262 |

- **A batch is deleted in one statement, or one transaction on a FIFO queue.** Deleted one by one, as at first, ten messages of a FIFO queue took 54 ms, and the last line above was 132.
- **One group is slower by nature,** its messages handed out one receive after the other: 15 messages a second sent, received and deleted one at a time, 109 ten at a time.
- **A group behind another's million messages** is sent to, received from and deleted from in 9 ms a request, 11 with nothing waiting.
- **A publish,** each queue getting the message as it was published: 316 a second to a topic that no queue is subscribed to, 251 to one queue, 223 to ten, 93 to a hundred. A consumer already waiting has the message 18 ms after the publish starts from one queue, 35 from the last of ten, 128 from the last of a hundred; a function's first line runs after 31 (medians of 50, one publish at a time).

## Consequences

- `queue_messages` stays the one store, one backup, one retention job. A standard queue's messages leave the new columns empty.
- A FIFO queue's order depends on one lock, which one module takes. A test that must fail without it runs beside the one that must pass.
- A dead-letter queue's message keeps its receive count, as AWS's does; FF's started again at 0.
- A message may reach an address twice, as on SNS, when a backend stops between the answer and its record. Its ID is the same.
- Not settled by any recording: what a message sent twice is answered. FF answers the first message's ID and number.
