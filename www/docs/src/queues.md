# Queues and background work

FF does the work that can wait **as AWS does**:

- a function called without waiting for its answer, as AWS Lambda's asynchronous invoke;
- queues **as Amazon SQS's**, which the AWS SDKs and CLI use as they are, and which your functions read in batches;
- a message given to several queues and functions at once, through a [topic](topics.md);
- a function called when a file arrives in a bucket, as S3's notifications ([Buckets](buckets.md#run-a-function-when-a-file-arrives)).

What waits is kept in FF's database until it is done, whatever stops in between.

| | FF | AWS |
|---|---|---|
| A call that doesn't wait | Answers 202 at once. After a failure, two more tries, one minute then two minutes later | Lambda's asynchronous invoke, by the same rules |
| Queues | SQS's standard and FIFO queues, and their API | The same |
| Delivery | At least once: a message received is hidden for its visibility timeout, and comes back if it wasn't deleted | The same |
| Order | In a FIFO queue, the order each group's messages were sent in; none in a standard queue | The same |
| Dead-letter queue | A message received more than `maxReceiveCount` times moves there | The same |
| A function reading a queue | As Lambda's event source mappings: batches, a batching window, failures reported message by message | The same |
| Limits on the Starter plan | 10 queues of either type, 100 MB waiting in all, 100 requests a second, 1 MB a message | No storage limit |
| Billing | Per million requests, in dinars. Each try of a call is billed as a call | The same units, in dollars |

## Call a function without waiting

```bash
ff invoke send-receipt --async --data '{"order": 42}'
ff history send-receipt                  # each try, under the same request ID
```

The call is kept and started within a second. A function may see the same call twice, as on Lambda: do the work once per request ID, `context.awsRequestId`.

```bash
ff async-config send-receipt --retries 1 --on-failure arn:aws:sqs:tn-tunis-1:<account>:failed-receipts
```

`ff async-config` sets how many more tries a call gets (0 to 2), how long it is kept (60 s to 6 h), and where a call's record goes when it succeeds or fails for good: a function, a queue or a topic of the account.

## A queue

```bash
ff queues create orders-dlq
ff queues create orders --visibility-timeout 1m --dead-letter-queue orders-dlq --max-receive-count 3
ff queues send orders '{"order": 42}'
ff queues receive orders --delete        # to look at what waits, while debugging
ff queues list
```

A message may name its group, `--group customer-42` or SQS's `MessageGroupId`. In a standard queue, FF gives it back when the message is received and does nothing else with it: no fair share between groups. In a FIFO queue, it is what keeps the order.

From a function, nothing to set: the function has a key of its own, as with [buckets](buckets.md#use-it-from-a-function).

```js
import { SQSClient, SendMessageCommand, GetQueueUrlCommand } from '@aws-sdk/client-sqs';
const sqs = new SQSClient({});

export const handler = async (event) => {
  const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName: 'orders' }));
  await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: JSON.stringify(event) }));
  return { queued: true };
};
```

From your machine, with the AWS CLI:

```bash
eval "$(ff keys create --queue orders | grep '^export ')"
url="$(aws sqs get-queue-url --queue-name orders --query QueueUrl --output text)"
aws sqs send-message --queue-url "$url" --message-body '{"order": 42}'
```

## When the order counts

A standard queue gives its messages in no promised order, and may give one twice. When an order's "paid" must never come before its "created", use a FIFO queue, as on SQS:

```bash
ff queues create orders-dlq.fifo --fifo
ff queues create orders.fifo --fifo --dead-letter-queue orders-dlq.fifo --max-receive-count 3
ff queues send orders.fifo '{"order": 42, "state": "created"}' --group order-42 --deduplication-id 42-created
ff queues send orders.fifo '{"order": 42, "state": "paid"}' --group order-42 --deduplication-id 42-paid
```

- **Its name ends with `.fifo`,** and a queue's type never changes.
- **Every message has a group.** A group's messages come in the order they were sent. While one is received and not yet deleted, the group gives no other; other groups go on. So choose small groups: one per order or per customer, never one for everything.
- **A message sent twice is kept once.** Sent again within five minutes under the same deduplication ID, it is answered as the first time, and not added. With `--content-based-deduplication`, the ID is the body's SHA-256, and you give none.
- **A message that keeps failing holds back its own group** until it is deleted, or received `maxReceiveCount` times: then it goes to the dead-letter queue, a FIFO queue too, and its group goes on without it.
- **Delete in time.** Past its visibility timeout, a message's receipt deletes nothing, because the message may be with another reader by then. SQS answers the same.

From the AWS SDKs, it is SQS's `MessageGroupId` and `MessageDeduplicationId`. Each message is answered with a `SequenceNumber` of twenty digits: keep it as text, as a JavaScript number can't hold it exactly.

Where FF differs: `FifoThroughputLimit` is kept and does nothing, as your plan's requests a second are for all your queues together. And the delay is the queue's, never one message's, which is SQS's rule too.

## A function that reads a queue

```bash
ff event-sources add orders process-order --batching-window 2s --report-batch-item-failures
ff event-sources list
```

FF calls the function with SQS's event, `Records[]`, and deletes the messages the call handled:

```js
export const handler = async (event) => {
  const batchItemFailures = [];
  for (const record of event.Records) {
    try {
      await process(JSON.parse(record.body));
    } catch {
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures };
};
```

With `--report-batch-item-failures`, only the messages the answer names come back, after the queue's visibility timeout; received too often, they move to its dead-letter queue. The queue's visibility timeout must be at least the function's timeout, as Lambda requires.

To call the function for some messages only, give the mapping a filter, Lambda's `FilterCriteria`:

```bash
ff event-sources add orders send-receipt --filter '{"body": {"status": ["paid"]}}'
```

**The messages it doesn't take are deleted** from the queue without a call, as on Lambda. A filter is one of EventBridge's patterns, held against the message's record: `{"body": {…}}` reads the keys of a JSON body, `{"body": ["hello"]}` a plain text. Give `--filter` up to five times: a message needs to satisfy one of them. Two functions reading one queue share its messages: to give each of them every message, or a filter of its own, use a [topic](topics.md).

From a FIFO queue, a batch has 10 messages at most and there is no batching window, as on Lambda. Stop at the first message that fails, and name it with every one after it: FF deletes what you don't name, and a message deleted before its elder is out of order. Powertools for AWS Lambda does it for you, with `SqsFifoPartialProcessor`.

## Its life

- **Metrics and alarms:** as CloudWatch's for SQS: messages waiting, in flight and delayed, the oldest one's age. `ff queues metrics orders`. An alarm on a dead-letter queue's waiting messages tells you one failed for good.
- **Dead letters:** a message in a dead-letter queue says which queue it came from, in SQS's `DeadLetterQueueSourceArn`. SQS's `RedriveAllowPolicy` on the queue says which others may use it, and `list-dead-letter-source-queues` lists those that do.
- **Send them back:** once the cause is fixed, `ff queues redrive orders-dlq` sends each message back to the queue it came from, or all of them to one queue with `--to`, at a rate with `--rate`, in messages a second. They arrive as new messages, each one request. `--status` shows how far it is, `--cancel` stops it, and what was moved stays moved. The queue's page in the console does the same, and so does SQS's `start-message-move-task`.
- **Access policy:** FF keeps SQS's `Policy`, and the permissions `add-permission` adds to it, for your move to AWS, and applies none: an access key says what it reaches.
- **Out of credit:** sending waits for credit; receiving and deleting go on.
- **Delete it:** `ff queues delete orders`, after asking, with its messages. `ff queues purge orders` empties it and keeps it.

## Moving to AWS

Each queue, mapping and setting becomes its AWS resource in the SAM template `ff export` writes. A FIFO queue becomes a FIFO queue, with its settings. Waiting messages aren't copied: send to AWS first, let FF finish what waits, then delete the queues here. For a FIFO queue, let FF finish **before** AWS's readers start, as no order holds between the two. See [Moving to AWS](moving-to-aws.md).
