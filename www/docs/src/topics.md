# Topics

A topic tells several readers about one thing. You publish a message to it once, and each queue, function and web address subscribed to it gets a copy. When an order is placed, the topic `orders-placed` can have a receipt sent, the stock counted and a partner's server told, and the code that places the order knows none of them.

FF's topics are **Amazon SNS's**: the AWS SDKs and CLI use them as they are.

| | FF | AWS |
|---|---|---|
| Who can subscribe | Your queues and functions, and `https://` addresses | Those, and e-mail, SMS and mobile push |
| What a subscriber gets | SNS's JSON, its message signed, or the message alone | The same |
| Filters | SNS's filter policies, on a message's attributes or its body | The same |
| Order | In a FIFO topic, each group's messages in order, in every FIFO queue subscribed | The same |
| A message that can't be delivered | To the subscription's dead-letter queue, or lost if it has none | The same |
| Limits on the Starter plan | 10 topics, 20 subscriptions each, 100 requests a second, 256 KB a message, or up to 1 MB if the topic says so | More |
| Billing | Per million requests, in dinars: see [Prices and credit](billing.md) | Per million, in dollars |

## A topic and its readers

```bash
ff topics create orders-placed
ff topics subscribe orders-placed --queue invoices --raw
ff topics subscribe orders-placed --function send-receipt
ff topics publish orders-placed '{"order": 42}' --attribute kind=new
ff topics subscriptions orders-placed
```

When `publish` has answered, every queue has its message, and every call is kept until it is done. Nothing is lost if a server stops in between.

**Put a queue between a topic and a function that does real work.** A function subscribed to the topic is called once for each message, and tried again twice if it fails. A function that reads a queue takes messages in batches, keeps each one until it is done, and has a dead-letter queue. `ff init shop --template fan-out` writes an app made so.

From a function, nothing to set:

```js
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';
const sns = new SNSClient({});

export const handler = async (order) => {
  await sns.send(new PublishCommand({
    TopicArn: process.env.ORDERS_TOPIC_ARN,
    Message: JSON.stringify(order),
    MessageAttributes: { kind: { DataType: 'String', StringValue: 'new' } },
  }));
};
```

From your machine, with the AWS CLI:

```bash
eval "$(ff keys create --topic orders-placed | grep '^export ')"
aws sns list-topics
aws sns publish --topic-arn arn:aws:sns:tn-tunis-1:<account>:orders-placed --message '{"order": 42}'
```

## What a reader gets

**A queue** gets SNS's JSON, with your text in `Message`. With `--raw`, it gets your text alone.

**A function** gets SNS's event:

```js
export const handler = async (event) => {
  for (const { Sns } of event.Records) await sendReceipt(JSON.parse(Sns.Message));
};
```

**A web address** is asked first. FF sends it a request of the type `SubscriptionConfirmation`, and it gets no message until someone follows the `SubscribeURL` in that request, within two days. So nobody can have FF call a server that didn't agree to it.

```bash
ff topics subscribe orders-placed --https https://shop.example.com/hooks/orders
```

Then each message is a `POST`. Answer 2xx once you have it. If you answer 5xx or 429, or nothing, FF tries again three times, 20 seconds apart. Any other answer ends it. A `DeliveryPolicy` changes how often and how long. A message may come twice: its `MessageId` says so.

## Some of the messages only

```bash
ff topics subscribe orders-placed --queue deliveries --filter '{"kind": ["new"], "total": [{"numeric": [">", 100]}]}'
```

A filter reads the message's attributes, or the keys of its body with `--filter-scope body`. Every key must match, by one of the values in its list. Besides plain values, it takes SNS's `prefix`, `suffix`, `wildcard`, `equals-ignore-case`, `anything-but`, `numeric`, `exists`, `cidr` and `$or`. Here, a topic's filter costs nothing: a message a reader doesn't want is counted for no one.

## When the order counts

```bash
ff topics create ledger --fifo                     # ledger.fifo
ff topics subscribe ledger.fifo --queue books.fifo --raw
ff topics subscribe ledger.fifo --queue audit.fifo --raw
ff topics publish ledger.fifo '{"account": 7, "amount": 20}' --group account-7 --deduplication-id entry-1
```

Every FIFO queue subscribed gets each group's messages in the order you published them. A message published again under the same deduplication ID within five minutes goes to no one. A FIFO topic takes queues alone. See [When the order counts](queues.md#when-the-order-counts) for how to choose groups.

## Check that a message is FF's

Anyone can send a request to a public address. So each message is signed, and its `SigningCertURL` names the certificate. AWS's libraries know AWS's host alone: tell them FF's.

```js
import { MessageValidator } from '@aws-sdk/lib-sns';
const validator = new MessageValidator({ hostPattern: /^sns\.dev\.ffunc\.cloud$/ });
const message = await validator.validate(JSON.parse(body));     // throws if it isn't FF's
```

The older `sns-validator` takes the same pattern: `new MessageValidator(/^sns\.dev\.ffunc\.cloud$/)`. A FIFO topic's messages aren't signed, as on AWS, and go to queues alone.

## With Celery

A Celery exchange of the type `fanout` is a topic, and each of its queues is subscribed to it:

```python
from celery import Celery
from kombu import Exchange, Queue

app = Celery("shop", broker=f"sqs://{key}:{secret}@")       # no host: see below
news = Exchange("news", type="fanout")
app.conf.broker_transport_options = {"region": "tn-tunis-1", "supports_fanout": True}
app.conf.task_queues = [Queue("mail", news), Queue("stock", news)]
```

Celery sends a topic's requests to the broker's host when the address names one. So leave it out, and set `AWS_ENDPOINT_URL_SQS` and `AWS_ENDPOINT_URL_SNS`, which `ff keys create` prints. Start the workers first: a queue is subscribed when its first worker starts.

## Its life

- **Metrics and alarms:** as CloudWatch's for SNS. `ff topics metrics orders-placed`. Keep an alarm on `NumberOfNotificationsFailed`, or a dead-letter queue on each subscription (`--dead-letter-queue lost`) with an alarm on that.
- **From a bucket, or from a call:** a bucket's notifications and a function's `onSuccess` and `onFailure` can go to a standard topic.
- **Policy:** FF keeps SNS's `Policy` for your move to AWS, and applies none. An access key says what it reaches.
- **Out of credit:** publishing waits for credit.
- **Delete it:** `ff topics delete orders-placed`, after asking, with its subscriptions. What its queues have already stays there.

## Moving to AWS

`ff export` writes each topic, its subscriptions and its filters in the SAM template, with the policies AWS wants: there, a queue refuses a topic's messages until a policy of its own lets them in, and nothing tells you. An address has to confirm again. See [Moving to AWS](moving-to-aws.md).
