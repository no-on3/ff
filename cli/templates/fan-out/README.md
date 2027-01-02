# {{name}}

One message, several functions, in {{language}}: an order is published once, to the topic `{{name}}-orders`, and each function that has something to do with it gets it through a queue of its own. `{{name}}-receipt` makes a receipt for every order; `{{name}}-delivery` plans the delivery of those to bring to someone's home, and is never called for the others, as its subscription's filter leaves them out. What publishes an order knows neither of them: a third is a queue, a subscription and a function more in `template.yaml`. The same folder runs here with `ff local start`, on FF with `ff deploy`, and on AWS Lambda with `sam deploy`.

`src/` is the code of both functions, `CodeUri` in `template.yaml`: `src/receipt.{{extension}}` and `src/delivery.{{extension}}`, yours to change, and `src/orders.{{extension}}`, which reads a queue's batch for both. `tests/` tries them. `events/` has three orders as they are published, `pickup-order.json`, `home-order.json` and `no-address.json`, and `batch.json`, the last two as the deliveries' queue gives them to its function; and `samconfig.toml` names the stack, `{{name}}`.

An order a function failed comes back to that function alone, after `RetryAfterSeconds`, 60 unless `--parameter-overrides RetryAfterSeconds=…` says, 10 at least. Failed three times, it goes to `{{name}}-failed`, kept there 14 days; the other function's work is done all the same.

## Here

```bash
{{test}}# the two functions' tests, nothing else running
ff local start template.yaml                       # the topic, its queues, and the two functions reading them
topic=arn:aws:sns:tn-tunis-1:000000000000:{{name}}-orders
curl http://127.0.0.1:3700/ -d Action=Publish -d TopicArn=$topic --data-urlencode Message@events/pickup-order.json
curl http://127.0.0.1:3700/ -d Action=Publish -d TopicArn=$topic --data-urlencode Message@events/home-order.json
curl http://127.0.0.1:3700/ -d Action=Publish -d TopicArn=$topic --data-urlencode Message@events/no-address.json
```

`ff local start` says where each order goes, `{{name}}-orders: the message … goes to {{name}}-receipts; not wanted by the filter of {{name}}-deliveries`, then shows the functions' logs as they come: `{"order": "A-17", "done": "A receipt of 42.500 TND for Amira"}` for the order to pick up, both functions' lines for the one to bring home, and, for the one without an address, its receipt and each try of its delivery, `{"order": "A-19", "failed": "No address to bring it to", "tries": 1}`, until the third sends it to `{{name}}-failed`.

## On FF

```bash
ff deploy template.yaml                       # the stack {{name}}: the topic, its queues, the two functions
ff topics publish {{name}}-orders @events/home-order.json
ff logs {{name}}-receipt                      # {"order": "A-18", "done": "A receipt of 120.000 TND for Sami"}
ff logs {{name}}-delivery                     # {"order": "A-18", "done": "To bring to Sami, 12 rue de Marseille, Tunis"}
ff topics publish {{name}}-orders @events/no-address.json
ff queues receive {{name}}-failed --wait 20s  # after three tries, the order without an address
ff queues redrive {{name}}-failed             # once the function can do it: the order back in the queue it came from
```

`ff topics get {{name}}-orders` shows what gets the topic's messages and how many each got or left out. `ff delete-stack` deletes the functions, the topic and the queues.

## On AWS

```bash
sam build && sam deploy --guided              # the same template, the stack {{name}}
aws sns publish --topic-arn <OrdersTopic, which sam deploy prints> --message file://events/home-order.json
```

## Publishing from your own code

With AWS's SDK, on FF as on AWS: in a function, it finds the endpoint and the key in its environment. Give the function the topic's ARN, `ORDERS_TOPIC_ARN: !Ref Orders` in its `Variables`, and for AWS the right to publish, `SNSPublishMessagePolicy` with `TopicName: !GetAtt Orders.TopicName` in its `Policies`; then send `PublishCommand` of `@aws-sdk/client-sns`, or call boto3's `publish`, with that ARN and the order as JSON.

## The same as on AWS

The template is SAM's, within what FF takes of it. The topic is SNS's and the queues are SQS's: a message goes to each queue subscribed whose `FilterPolicy` wants it, a copy each, read here in the message's JSON, `FilterPolicyScope: MessageBody`; `RawMessageDelivery` gives the queue the order as it was published, without SNS's JSON around it. Each function is given SQS's event, ten messages at most, and its answer's `batchItemFailures` keeps the orders it names, as Lambda's `ReportBatchItemFailures` does; an order goes to the dead-letter queue at its fourth receive, as SQS's `RedrivePolicy` says. The queues' policy, which lets the topic send to them, is for AWS: on FF an account's own topics reach its queues.
