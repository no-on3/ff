# ADR 0010: One queue in FF's database

| | |
|---|---|
| **Status** | Accepted: the step-3 plan's D1, and its choices (its §9), confirmed by you on 2026-10-23; where its messages live, measured by Q-01's spike the same day |
| **Date** | 2026-10-23 |
| **Implementation** | Step-3 plan: decisions D1 to D9 and D11; tasks Q-02 to Q-08. As built: Q-02 to Q-08 (below); Q-09 documented it: the guide's "Background work", `how-it-works.html`'s three scenarios of it, the page in French, and the export kit's [`data/sqs.md`](../../cli/templates/export/data/sqs.md) |
| **Related** | Parent plan: ADR-003 (the queue's backend), E-03, E-05, E-04's notifications, §4.6, §6.7; What to build next §6; the spike, [`hack/spikes/queue`](../../hack/spikes/queue/README.md) |

## Context

Step 3 shows customers one queue three ways: a function called without waiting, as AWS Lambda's asynchronous invoke; queues that AWS's SDKs reach as Amazon SQS, read by functions in batches; and a function run when a file lands in a bucket. Each needs work kept until it is handled, retried when it fails, and never lost when a backend stops.

The parent plan's ADR-003 recommended pgmq, a queue made of PostgreSQL tables and functions, behind an SQS facade of FF's own, with NATS JetStream when throughput requires it. FF's own database is PostgreSQL 15 in development and CI, and may be a managed PostgreSQL in production, where an extension may not be allowed. You confirmed that the messages live in FF's own PostgreSQL, and that the spike chooses between pgmq and FF's own tables in its shape (the decision log, 24).

FF already runs durable, retried work this way: notification deliveries are rows that a worker claims `FOR UPDATE SKIP LOCKED`, each claim a lease, retried with backoff, written in the caller's transaction.

### Where the messages live, measured

`hack/spikes/queue/storage.sh`, on PostgreSQL 15.19 (`postgres:15.19-alpine3.24`, CI's), on this machine (8 CPUs, its load about 1.5 to 4.5 during the run):

| Measure | pgmq 1.13.0, as plain SQL | FF's own table in pgmq's shape |
|---|---|---|
| Installed | 349 ms, 76 functions in a schema of its own, no extension: its "SQL only" install, by the database's owner | a table and an index, by a migration |
| Sent one at a time, 4 senders, a transaction each (`SendMessage`) | 462 messages/s | 459 messages/s |
| Sent ten at a time (`SendMessageBatch`) | 3,758 messages/s | 4,981 messages/s |
| Claimed ten at a time with a visibility timeout and deleted, 4 consumers (`ReceiveMessage`, `DeleteMessage`) | 2,487 messages/s | 2,477 messages/s |
| Each of 20,000 messages to one consumer only | yes, none twice | yes, none twice |
| A consumer stopped between its claim and its delete | its 10 messages hidden meanwhile, then back once their timeout ended, received twice | the same |
| 200 queues made | 6.3 s; 1,400 relations more (a table and an archive per queue, their indexes and sequences) | nothing: a queue is a row elsewhere |
| A backup restored into another database | pgmq's schema with it, its functions working, a queue's message read there | the table and its rows |

Both claim alike: pgmq's `read()` is, in a dynamic statement on each queue's table, the claim FF's notifications make (`UPDATE … WHERE id IN (SELECT … ORDER BY id LIMIT n FOR UPDATE SKIP LOCKED)`, the time it is next visible and its receive count set).

### SQS's protocol, measured

`hack/spikes/queue/sqs.sh`: a minimal SQS endpoint against AWS's SDK for JavaScript v3 (`@aws-sdk/client-sqs` 3.1156.0), boto3 1.43.118 and the AWS CLI 2.34.32, each given only the endpoint, the region and a key; 33 checks, 31 as wanted, the other 2 a finding:

- All three speak the JSON 1.0 protocol (`POST /`, `X-Amz-Target: AmazonSQS.<Operation>`, `application/x-amz-json-1.0`), signed with AWS Signature Version 4 for the service `sqs`; the AWS CLI takes its endpoint from `AWS_ENDPOINT_URL_SQS` alone.
- A queue's URL under the endpoint and the account (`<endpoint>/<account>/<name>`) works for all three.
- Long polling as SQS: an empty queue answered after its wait (2.0 s); a message sent during the wait ended it at once (about 0.5 s).
- **The SDK for JavaScript checks the MD5 sum SQS answers of a message's body,** on sending and on receiving, and refuses a wrong one (`InvalidChecksumError`, "Invalid MD5 checksum on messages"); boto3 checks neither. The spike's wrong sums were the body's and the attributes' together; its middleware, read in Q-04, checks the body's alone. FF computes both exactly, the attributes' as SQS's documentation defines it, for the clients that check it.
- **Errors carry two names:** the body's `__type` (`com.amazonaws.sqs#QueueDoesNotExist`), which the SDK for JavaScript names the error by, and the `x-amzn-query-error` header (`AWS.SimpleQueueService.NonExistentQueue;Sender`), which boto3 and the AWS CLI show, as SQS's older protocol did. FF answers both.

## Decision

### 1. One table for every queue's messages, in FF's database

FF keeps its queues' messages in a table of its own, `queue_messages`, in pgmq's shape: an ID, the message, when it is next visible, how many times it was received, when it was sent, when it expires. Not pgmq:
- **The same throughput,** measured, and the same claim.
- **No table made while FF runs:** pgmq makes 7 relations a queue, at about 32 ms each, so tens of thousands of tables for thousands of accounts' queues and functions' events; FF's table is one, made by a migration.
- **FF's migrations and their check cover it:** pgmq's schema would come from its own SQL file, upgraded by its own scripts, outside what `migration:check` proves.
- **Nothing to install** on a managed PostgreSQL, and partitioning, if ever needed, without pg_partman.

pgmq stays a way to give one hot queue a table of its own later, as NATS JetStream stays the way past what PostgreSQL carries (ADR-003).

### 2. Claimed with leases, at least once

A consumer claims a batch, `FOR UPDATE SKIP LOCKED`, which hides it for its visibility timeout and counts the receive; deleting a message is the handling's last step. A consumer that stops leaves its messages to come back when their leases end. Every backend may consume, the claims keeping them apart. Each message carries how many times it was received and how many of those were settled, so that a claim with no outcome, a backend stopped during the call, counts as one (the decision log, 32).

### 3. A function's asynchronous events in a queue of its own

Each function's waiting asynchronous calls are messages of a queue of the kind `function`, made at its first asynchronous call, which no customer lists and which goes with the function. Their size counts against the account's messages, as the plan's limit says (the decision log, 28).

### 4. A retried call keeps its request ID

Lambda calls a retried event with the same request ID. FF does too: each attempt is a row of the invocation history, with its attempt number, under the event's request ID; the usage record is keyed by that ID and the attempt's start, as it already is.

### 5. SQS's protocol as measured

The SQS endpoint (Q-04) speaks the JSON 1.0 protocol, answers both error names, and both MD5 sums exactly, a queue's URL under its endpoint and the account.

### As built (Q-02)

- **The tables,** by the migration `AsyncInvoke`: `queues`, a customer's by its name in the account or a function's own by the function, which it goes with; `queue_messages`, as decision 1 says, with a partial index on when it is next visible for functions' calls, so that their worker never reads customers' queues. Each queue keeps what its messages hold together, a trigger adding and taking each message's size as it is written and deleted: the plan's limit reads the account's few queues, not its messages.
- **The claim** (decision 2): one `UPDATE` of the messages a `SELECT … ORDER BY visible_at LIMIT n FOR UPDATE SKIP LOCKED` picks, counting the receive and setting the lease; what the claim does afterwards, delete the message or put it back for later, is guarded by the receive count it saw, so that a backend whose lease ended changes nothing. An asynchronous call's lease is the longest its attempt can take: twice its function's timeout, a cold start, and a minute.
- **A function's events** (decision 3): kept under their request ID, the call's own; what a call's attempts were (its failures, throttles, and the claims that kept an outcome) beside the event. A claim that kept none was lost with its backend, and counts as a failed attempt at the next claim (the decision log, 32).
- **The request ID** (decision 4): the history's `request_id`, the first attempt's row being the request's own ID as every call's was, a retry a row of its own; a row that names no request is its own, by a trigger, as every call before.

### As built (Q-04, part 1)

- **The endpoint** (decision 5): a server of the backend's own, on `FF_SQS_PORT` (3003) at `FF_SQS_BASE`, beside the S3 front door: `POST /` with `X-Amz-Target: AmazonSQS.<Operation>`, its body read whole, 3 MiB at most, and signed with Signature Version 4 for `sqs`, the body's SHA-256 signed; a session token is refused, as FF never issues one. The keys are step 2's, `AKFF…`: each reaches every queue of its account, a read-only one the operations IAM lists as reads (`GetQueueUrl`, `GetQueueAttributes`, `ListQueues`, `ReceiveMessage`). Each key is checked as at the S3 front door: its account active, its databases, buckets and queues on, the plan's queue requests a second; sending needs credit, receiving and deleting don't. Each answer carries its request ID, `x-amzn-RequestId`, and each error both its names.
- **The older protocol too, since January 2027.** AWS's SDKs spoke SQS's Query protocol before November 2023 (boto3 up to 1.28.80), a form answered in XML, and code that pins one, or Celery's of that time, would otherwise meet a refusal. It is a second way to write the same request, in `sqs-protocols.ts`: a form becomes the JSON protocol's input, and the output becomes XML, so that no operation, check or limit knows of it. The content type tells them apart. An error has its older name, a queue that isn't there its older words, and a throttled request is a 403, the one status at which boto3 then tries again. The queue may be in the path, where the oldest clients post, and a `GET` after the queue's URL works; a form holds 4 MiB, as a byte that isn't a plain letter is three. Its cases are the 23 requests that boto3 1.28.80 sent, and answers that its own parser reads back.
- **Queues** (the migration `CustomerQueues`): SQS's five numbers, with SQS's defaults, as columns the database checks too, and the redrive policy; made within the plan's queues, counted under the account's lock; made again with the same attributes, the same queue, as `CreateQueue` answers, else `QueueNameExists`. Another account's queue, by its URL or its name, is one that doesn't exist.
- **Messages:** each with its attributes and its sender beside its body, its size counted as SQS counts it (the body, and each attribute's name, type and value) against the queue's maximum and the plan's storage, functions' waiting calls included. A receipt handle names one receive, by the message's row and its receive count: an older one deletes nothing and changes no visibility.
- **Long polling:** a trigger NOTIFYs `ff_queue` with the queue's ID for each message written, or moved, as the ledger's writes are told; a long poll waits for its queue's news on the backend's one listening connection, and asks the database again every second at most, for delays that end and visibility timeouts that expire. Measured in L2: a message sent during a wait answers it within milliseconds, against 700 ms without the NOTIFY.
- **Dead-letter queues:** a message received as often as its queue's `maxReceiveCount` moves to the dead-letter queue as it would be received again, its receive count back to none, kept for that queue's retention from when it was first sent, as SQS keeps a message's first enqueue time; its size moves with it, the size trigger following a message's move now.
- **Retention:** a message past it is never received, and the retention job deletes it with functions' expired calls.

### As built (Q-04, part 2): the endpoint reached

- **From outside,** through the edge at `sqs.<domain>`, which sends the host to the backend's port 3003 as it came, the signatures covering it; `deploy.sh` checks that the edge's host is `FF_SQS_BASE`'s.
- **From functions,** as buckets are (ADR 0009): with the function's own key, its pods get `AWS_ENDPOINT_URL_SQS`, the endpoint inside the cluster (`FF_SQS_FUNCTION_ENDPOINT`, the Service `ff-storage`'s fixed address on 3003), which their NetworkPolicy opens; a function's variables can't set it. `GET /me` names it with the other endpoints, `sqsFunctionEndpoint` (SQS's own where it isn't set), so that `ff deploy` writes a template's `!Ref` of a queue in a function's variables as a URL under it.
- **A queue's URL under the endpoint its caller reached.** AWS's SDK for JavaScript sends each request that names a queue's URL to that URL's host, unless its client was given an endpoint in its code or `useQueueUrlAsEndpoint: false`: an endpoint from `AWS_ENDPOINT_URL_SQS` doesn't count (its `queueUrlMiddleware`, read in `@aws-sdk/client-sqs` 3.1146.0). boto3 1.43 and the AWS CLI send every request to their endpoint, botocore having no such rule. So the endpoint answers a queue's URL under functions' endpoint to a request made to its host, and under `FF_SQS_BASE` to any other, and reads any URL by its path: a function that finds its queue by name keeps its requests inside the cluster, with every SDK.
- **A URL from outside, in a function:** works with boto3 and the AWS CLI; with the SDK for JavaScript, only with `useQueueUrlAsEndpoint: false`, as functions don't reach the edge. Measured in L4: its default client's send failed with `ECONNREFUSED`, the URL's host being the function's own `localhost`, and the same send with `useQueueUrlAsEndpoint: false` went in. The other way, every function reaching FF's public endpoints through the edge whatever its account's internet access, would make such URLs work as they are; it is a choice of the platform's, left open.

### As built (Q-04, part 3): queues as destinations, and the worker told

- **A queue as a destination** of a function's asynchronous calls (decision 3's records): a queue of the account in FF's region, by its ARN, there when it is set. A call that ends hands it Lambda's record as a message's body, sent by the function's ARN, kept for the queue's retention and hidden for its delay, in the transaction that deletes the call, as a function destination's record is. A record that can't go (the queue gone since, over its largest message, or the account's messages at the plan's limit, which now holds for function destinations too) is said in the server log, and the call ends all the same.
- **The worker told:** the trigger NOTIFYs a function's call on a channel of its own, `ff_async`, and customers' messages on `ff_queue` (the migration `AsyncNotify`). Each backend's worker claims as soon as a call is kept, whichever backend kept it, claims again as an attempt ends while the last claim took all its room, and looks every `FF_ASYNC_INTERVAL_SECONDS`, now 5 s, for the retries come due and a stopped backend's claims. Measured in L2: a call kept is claimed and run within the two seconds its test allows, where its worker's next look was a minute away. In development, where every query is logged, the worker's idle claims are a line every 5 s rather than every second.

### As built (Q-05, part 1): FF's API, and keys that name queues

- **One way to run a queue's operations:** `SqsOperations` is a provider the SQS endpoint and FF's API (`/queues`) share; the API names SQS's attributes as SQS does, in camelCase, sends each route through SQS's operation, and answers SQS's errors as HTTP's (a queue that isn't there 404, a name the account has 409, the plan's queues 400, its room for messages 429, a value refused 400 naming SQS's error). Sending and receiving through the API, to debug a queue, are checked as at the endpoint; deleting goes on whatever the account's state, as a bucket's deletion does.
- **Keys that name queues** (the migration `KeyQueues`): a key that names neither buckets nor queues reaches all the account's, as every key made before; one that names some reaches those alone, so that one naming buckets alone reaches no queue, and one naming queues alone no bucket, each refused `AccessDenied` before the queue is looked for, as IAM refuses. Its revert revokes a key that named queues alone, which would otherwise name nothing, and reach every bucket.
- **The audit log** names each `queue.create`, `queue.update`, `queue.purge` and `queue.delete`, whichever way it came: an SDK's under its access key (`access_key:AKFF…`) and from its address, the API's as its caller.

### As built (Q-05, parts 2 and 3): the console, the admin app and `ff`

- **The console's Queues page and each queue's own**, and **`ff queues`**, are FF's API's callers: neither speaks SQS's protocol, so neither needs an access key. A dead-letter queue is chosen by name in both, and sent as the ARN the API gives that queue.
- **The account's storage switch is the queues' too:** while FF has an account's databases, buckets and queues off, its keys are refused at both front doors, FF's API makes no queue and sends or receives no message, and the asynchronous worker sends a function's record to no queue, saying so in its log, as for a destination gone; deleting goes on. The owners' e-mail and the admin app say queues.
- **The admin app's account page** lists the account's queues, their messages counted as the console counts them, and what they hold together with the functions' calls that don't wait, against the plan's room for both, which is one room ("A function's asynchronous events in a queue of its own", above).

### As built (Q-06, part 1): functions reading queues

- **Event source mappings** (the migration `EventSourceMappings`) bind a function to a queue of its account, once each pair, with Lambda's settings and limits: a batch size of 1 to 10,000, over 10 with a window; a batching window of 0 to 300 s; `ReportBatchItemFailures`; a maximum concurrency of 2 to 1,000. The queue's visibility timeout must be at least the function's timeout, as Lambda requires. Deleting the function or the queue deletes the mapping, so a mapping never names what is gone.
- **A mapping's filters are Lambda's `FilterCriteria`** (the migration `MappingFilters`): five at most, each one of EventBridge's patterns of 4,096 characters at most, kept as it was written. A message goes to the function when one of them takes its record as the function would get it, its body read as JSON when it is a JSON object or array; the others are deleted as they are received, without a call, and counted as received and deleted. A pattern for the keys of a body takes no plain text, and one for a plain text takes no JSON object or array, as Lambda's guide has it. The patterns are read by the matcher of SNS's filter policies, `BE/src/common/filter-policy.ts`, with EventBridge's rules in place of SNS's: no limit of five keys, numbers compared as they are, and `null` a value. It agrees with 154 of the 155 answers of AWS's `TestEventPattern` recorded by LocalStack; the last is a wildcard pattern that AWS refuses as too complex and FF takes. FF takes EventBridge's whole language, where Lambda's guide lists neither `wildcard` nor `cidr`. A message too long for the work a filter may take goes to the function, as FF deletes none on a guess. The filters are read again at each receive, so that a filter removed during a long poll deletes nothing more.
- **The poller is the backend's own,** as the asynchronous worker is: a reader for each enabled mapping long-polls its queue through the same receive as SQS's, woken by the queue's `NOTIFY`, and calls the function as the API's invoke does, the history's source `sqs`. A message's receive is counted as any receive's, so a dead-letter queue takes what fails too often with no code of the poller's own. A batch never passes a call's 6 MB; a message that would begins the next. Before it receives, a reader checks that the function and the account can take a call: otherwise the messages wait, and their receive counts don't grow towards the dead-letter queue.
- **The console and `ff`** make and change mappings through FF's API, as its other callers do: a queue named by its name, sent as the ARN the API gives it, and a function by its page or its name.
- **What this leaves:** every backend reads every mapping, so a mapping's batches may be as many again with each backend; a lease per mapping would make one backend read it, when FF runs more than one. A batch's messages are hidden from their receive on, so a window longer than the queue's visibility timeout lets the first come back while it fills: the visibility timeout should cover the window and the function's timeout together.

### As built (Q-07, part 1): buckets' notifications

- **S3's configuration, in a column of the bucket's** (the migration `BucketNotifications`), read with the bucket by the S3 front door: PutBucketNotificationConfiguration and GetBucketNotificationConfiguration through it, in S3's XML, read by a small reader of FF's own that refuses a DOCTYPE, and FF's API in S3's JSON names. Checked as S3 checks it, overlapping configurations refused, so that an event goes to one destination; each destination the account's, there unless the caller skips that check.
- **The front door publishes, a module of its own delivers:** once the store answered a write a configuration names, the front door makes S3's record (a created object's size and ETag from the store) and publishes it in the process; a module beside the queues' and the topics' delivers it, a function's asynchronous call, as S3 calls Lambda, a queue's message, or a topic's. The two modules don't import each other's code at run time: storage knows a destination only by its row.
- **What this leaves:** an event is written after the store's answer, so a backend that dies between the two loses it; one that stops waits for the events under way. S3 promises at least once and usually within seconds; FF sends at most once, within milliseconds.

### As built (Q-08, part 1): queues' requests counted and billed

- **Counted where SQS's operations run** (the migration `QueueBilling`): `SqsOperations`, which the endpoint and FF's API share, counts each request that names a queue of the account, answered or refused once the queue was found, each 64 KB of the messages it carries a request, with the messages it sent, received and deleted. The poller counts a batch as the request that would have received it, and its deletes as not billed; the deliveries of buckets' events and of destination records count as the requests S3 and Lambda make. Each backend adds them up in memory by queue and minute and writes each minute once it is over, a row per queue, minute and backend, in `queue_request_counts`, partitioned by month and append-only, as buckets' counts are.
- **In the minute it was answered:** a long poll of 20 s answered after its first minute was written would otherwise write that minute twice, which the row's key refuses. Buckets' counts filed a request under the minute it began: one answered after that minute was written, such as a long upload, made every later write of its backend fail, and was found here; such a request counts in the first minute not written now.
- **Rated with the rest:** each hour of a queue is a row of `resource_usage_hourly`, of the kind `queue`, its requests in a column of their own; priced by the book's SQS tiers and free tier, counted from the month's start, as S3 Standard's storage tiers are; the reconciliation compares the requests rated with those counted.
- **What this leaves:** a backend that dies loses the counts of the minutes it hadn't written yet, two at most, as with buckets': those requests aren't billed; the messages they sent are in the queue all the same.

### As built (Q-08, part 2): metrics and alarms

- **A queue sampled each minute** (the migration `QueueMetrics`): every backend writes, 5 s into each minute, a row for each customer's queue holding a message, its messages counted as SQS's attributes count them and its oldest message's age, in one statement over the messages; a minute sampled twice keeps its first row. A queue with none has no row, so its metrics read a minute without one as an empty queue's, a minute no backend sampled too. Partitioned by month and append-only, as capacity samples are.
- **CloudWatch's names for SQS's metrics:** `GET /queues/:name/metrics` gives the messages visible, in flight and delayed (each period's Maximum and Average over its minutes) and the oldest's age from the samples; the messages sent, received and deleted, the empty receives and the size of what was sent from the requests' counts.
- **Lambda's for asynchronous calls:** each event kept counts once its transaction committed (the scheduler's runs after its own), each attempt its age as the function is called, each event that ends without success as dropped, each record a destination didn't take as a failure, counted a minute at a time per function as queues' requests are (`async_event_counts`); `GET /functions/:id/metrics` and `GET /metrics` give them.
- **Alarms** on all of them: a queue's by its name, going with the queue; the asynchronous calls' as a function's or the account's. Reverting the migration deletes the alarms on what it added, which the code before it can't judge.

### As built (Q-08, part 3): the console and `ff`

- **The console reads the same metrics:** a queue's page asks for its last 12 hours an hour a point and shows those with any activity, beside the queue's alarms; a function's "Calls that don't wait" asks for its last day's and says them in a line. Neither keeps metrics of its own.
- **`ff queues metrics`** prints a queue's a row per period, as `ff metrics` prints a function's, whose totals now end with the calls that didn't wait. An API without those series reads as none, so a newer `ff` works against an older FF.

### As built (X-11, part 1, 2026-11-03): a queue's tags

Terraform's provider puts its `default_tags` on each queue it makes, in `CreateQueue`'s `tags`, and reads them back with `ListQueueTags` at every plan: refused, as they were, a queue's apply failed.

- **Kept beside a function's and a bucket's,** in `resource_tags` (ADR 0014): a third column, `queue_id`, beside `function_id` and `bucket_id`, one of the three set (the migration `QueueTags`), the rows gone with their queue.
- **As SQS's:** `TagQueue` puts tags, a key there taking its new value; `UntagQueue` removes them by key, a key the queue hasn't no error; `ListQueueTags` gives them, without `Tags` when there are none, and a read-only key may call it, as IAM's read access level has it. `CreateQueue`'s `tags` are checked and kept in the transaction that makes the queue, a refusal making none; a queue there already keeps its own, as SQS's. Each is a request of the queue, billed as SQS bills one.
- **AWS's rules,** a function's: 50 a queue, AWS's characters, no key starting `aws:`, each refused `InvalidParameterValue`; `Tags` that aren't strings by their keys too, and none given `MissingParameter`.
- **The audit log names the key** and its address, from the SQS endpoint, for each `queue.tag` and `queue.untag`, and `queue.create` names the tags it was made with.
- **Measured** with the AWS CLI (`tag-queue`, `list-queue-tags`), the SDK for JavaScript (`CreateQueue`'s tags, `TagQueue`, `UntagQueue`, a key AWS keeps refused) and boto3 in L4, and in L5 a key of one account that neither reads nor changes another's.

### As built (2027-01-02): a queue under load

Measured on the development server on 2027-01-01 ([ADR 0021](0021-fifo-queues-and-topics.md)'s spike): sixteen senders to one queue wrote 921 messages a second, where the same writes without the table's two triggers made 5,484. And a receive read and sorted every message waiting to hand out one. Three changes, and the sentences on the size's trigger and on the NOTIFY in the parts above say how it was before them:

- **A receive reads what it hands out,** by the index on the queue and when each message is visible. So the message that became visible first is received first, where the one sent first was: one that comes back after its visibility timeout comes behind those that waited already. A message received as often as the redrive policy allows is moved to the dead-letter queue when a receive meets it, with the others among the queue's first thousand, and the receive goes on behind them; each receive looked at every visible message for them before.
- **A queue's size is the sum of sixteen counters** in `queue_sizes` (the migration `QueueSizes`), each connection to the database adding to its own, once a statement. `queues.size_bytes` stays unwritten until a later migration, for the backend that runs while this one is installed.
- **The readers are told once the write has committed,** by the backend that wrote, on the same two channels, what came within five milliseconds together: PostgreSQL commits the transactions that NOTIFY one at a time, for the whole database. Who writes a message says it there (`afterCommit`), whoever opened the transaction. A backend that stops between the two leaves a long poll its next look, a second later at most, and the asynchronous worker its own, 5 s.

Measured through the store alone, on the development machine with its database in memory, before and after: 16 senders, one message at a time, 3,091 and 7,444 a second, ten at a time 2,742 and 32,028; a message sent, received and deleted behind 20,000 others, 66 and 713 a second on one connection, 111 and 2,054 on sixteen.

### As built (2027-01-02): a queue's policy, kept

- **`Policy`, by `CreateQueue` and `SetQueueAttributes`, is a column of the queue's** (`queues.policy`, the migration `QueuePolicies`): the text as it was sent, which `GetQueueAttributes` gives back, since Terraform compares the two; a JSON object with a `Statement`, 20 KB at most, the form a bucket's policy and a function's are held to, in one helper; an empty value removes it. A queue made again with a policy that says the same, whatever its spaces and its keys' order, is the same queue.
- **It has no effect:** an access key of the account says what it reaches (ADR 0009), and no policy lets another account in, which L5 checks with a policy that names it. FF keeps it for the move to AWS.
- **`AddPermission` and `RemovePermission`** add and remove a statement by its label, under the queue's lock, so that of two at once none is lost: AWS's document, `Id` and version `2008-10-17` included, its two refusals of a label word for word, and no policy once its last statement is gone, as recorded from AWS. The actions taken are those SQS shares with another account; that list, and the words that refuse another action or an account that is none, are AWS's documentation's and haven't been recorded.
- **The audit log** holds the document (`queue.update`, `queue.create`), the statement added (`queue.add_permission`) and the label removed (`queue.remove_permission`).
- **FF's API and the console** take and give it as JSON, `null` for none. **`ff deploy`** gives a template's `AWS::SQS::QueuePolicy` to its queues, and **`ff export`** writes the policy a queue holds, FF's region, account and buckets by the files' references, in place of the one it works out for the buckets that send to the queue. **`ff local`** gives the template's among the queue's attributes.

### As built (2027-01-02): where a dead letter came from, and who may use the queue

- **A message moved to a dead-letter queue keeps the ARN of the queue it came from** (`queue_messages.source_queue_arn`, the migration `DeadLetterSources`), which a receive gives as `DeadLetterQueueSourceArn`, and a function's event with the other system attributes; a message sent straight to the queue has none, and neither has one that was there before this migration.
- **Its receive count goes on,** as recorded from AWS: a message received once in each of the two queues says 2, where FF said 1, as the part on dead-letter queues above has it. The count is two numbers on the row: the receives in this queue, which the redrive policy and the receipt handle read, and those in the queues before (`earlier_receives`), added to what SQS's attribute says. One number for both would have sent a message on from a dead-letter queue that has one of its own before anyone received it there. What AWS does in such a chain hasn't been recorded.
- **`RedriveAllowPolicy`** (`queues.redrive_allow_policy`) says which queues may name this one in their redrive policy: every queue of the account (`allowAll`, and a queue without the attribute), none (`denyAll`), or one to ten by their ARNs (`byQueue`). It is checked when a redrive policy is set, by `CreateQueue` or `SetQueueAttributes`, and changes nothing for the queues that name it already. AWS's words for its refusals haven't been recorded: FF's are its own, under SQS's `InvalidAttributeValue`.
- **`ListDeadLetterSourceQueues`** lists the queues whose redrive policy names this one, by name and by pages, as `ListQueues`, those an access key reaches alone; its list is `queueUrls`, as AWS spells it, and given empty. FF's API has it as `GET /queues/{name}/sources`, with each queue's `maxReceiveCount`.

### As built (2027-01-02): a dead-letter queue's messages sent back

- **`StartMessageMoveTask`, `ListMessageMoveTasks` and `CancelMessageMoveTask`,** with the answers and the refusals recorded from AWS: the source must be a queue that another's redrive policy names, one move runs at a time for a queue, a handle is the base64 of the task's ID and the queue's ARN, and is listed while the move runs alone. What AWS answers to the cancel of a move that has ended, and to a destination that is the source itself, hasn't been recorded: FF refuses both in its own words. FF's API has the three as `POST` and `GET /queues/{name}/redrive` and `DELETE /queues/{name}/redrive/{taskId}`.
- **A move is a row** (`queue_move_tasks`, the migration `QueueMoveTasks`) that a backend takes with a lease of 30 s: started, it is worked on at once by the backend that was asked; each backend looks every second for one that none holds. A batch, 500 messages or the rate asked, is one transaction: the messages out of one queue and into the others, and the task's count with them. So a move loses no message and sends none twice, whichever backend stops, and when.
- **A moved message is a new one,** as SQS has it: another ID, sent now, its receives and the queue it came from forgotten, kept for its new queue's retention.
- **Where each goes:** the destination given, else the queue its `DeadLetterQueueSourceArn` names. A message that can't go ends the move as `FAILED`, with what was moved before kept: `CouldNotDetermineMessageSource` for one sent straight to the dead-letter queue, `AWS.SimpleQueueService.NonExistentQueue` for a queue deleted meanwhile, and `AccessDenied`, FF's own, for a queue that the access key that started the move doesn't name.
- **It ends** once it has moved as many messages as the queue held when it started, or the queue is empty; messages received there and hidden are waited for, 36 hours at most, as SQS's limit says. A suspended account's moves wait until it is active again.
- **The cost:** each message moved counts as one request to the queue it goes to, as one sent there does, and starting a move from FF's API needs the account's credit, as sending does.
- **Kept** 30 days once ended, by the retention job, and deleted with the queue.
- **For people:** a dead-letter queue's page in the console lists the queues that use it, sends its messages back and follows each move; **`ff queues redrive`** does the same, and is a tool of `ff mcp`'s with `--allow-write`. **`ff local`** has no worker: each request to its queues first moves what a move has due by then, which answers the same.
- **`RedriveAllowPolicy` in the files:** `ff deploy` reads it from a template's queue, and `ff export` writes it, in the SAM template with the ARNs written out, and in Terraform's files as a resource of its own: each queue it names already refers to the dead-letter queue, and both tools refuse a circle.

## Consequences

- One more append-and-delete table in FF's database, its size bounded by the plans' limits on messages (the decision log, 28); the operator's database alerts and backups cover it, its point-in-time recovery possibly redelivering what was handled in the last minutes.
- Queue throughput is FF's database's: about 2,500 messages a second claimed and deleted here, far past a beta's needs; past that, a queue of its own in pgmq or NATS JetStream.
- The history's rows gain a request ID apart from their own ID, the same for every attempt of an event.
- What the build leaves for later, each said in its part above: a bucket's events sent at most once, where S3 promises at least once; every backend reading every mapping, so that a queue's batches may be as many again with each backend, until a lease per mapping makes one read it; the last minutes' request counts of a backend that dies, its requests then not billed; standard queues only, FIFO ones later; destinations and notifications to functions and queues, and to topics since ([ADR 0021](0021-fifo-queues-and-topics.md)), EventBridge later; and SQS's permissions and message move tasks, both offered since 2027-01-02, as above; a queue's tags are kept since step 5, as above.

## Alternatives considered

- **pgmq, as plain SQL:** measured, its throughput the same; set aside for its table per queue and its schema outside FF's migrations (decision 1). Kept for later, for one queue.
- **NATS JetStream now:** a system more to run and back up, with no need for its throughput yet (ADR-003, and the decision log, 24).
- **A table per queue of FF's own:** pgmq's catalog cost without its tested code.
- **Redis:** not durable enough by default, and one more system.
