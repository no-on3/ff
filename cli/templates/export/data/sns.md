# Your FF topics, to Amazon SNS

FF's topics are Amazon SNS's, standard and FIFO: what publishes calls `Publish` with AWS's SDKs, `AWS_ENDPOINT_URL_SNS` naming FF's endpoint, and queues, functions and https addresses get the messages in SNS's form. On AWS the same code calls SNS itself, with no endpoint at all. A topic keeps nothing: a message goes to its subscriptions at once, so there is nothing to copy. What moves is the topics, their subscriptions, and what publishes to them.

## What you need

- **What you have on FF,** each as JSON: `ff topics list`, `ff topics get <topic>` and `ff topics subscriptions <topic>` (each with `--output json`).
- **An AWS account,** the AWS CLI, and AWS SAM or CloudFormation for the template below.
- **Whoever answers at each https address,** who confirms the new subscription.

## What each becomes

| On FF | On AWS | Its settings, under AWS's names |
|---|---|---|
| A topic | `AWS::SNS::Topic` | `TopicName`, `DisplayName`, `SignatureVersion` and `MaximumMessageSize`. Its `DeliveryPolicy` is set with `aws sns set-topic-attributes`, as CloudFormation's topics have none |
| A FIFO topic | `AWS::SNS::Topic` with `FifoTopic: true`, its name ending with `.fifo` | the same, `ContentBasedDeduplication` and `FifoThroughputScope` |
| A queue subscribed | `AWS::SNS::Subscription`, `Protocol: sqs` | `FilterPolicy`, `FilterPolicyScope`, `RawMessageDelivery`, and `RedrivePolicy` with its dead-letter queue. **The queue needs an `AWS::SQS::QueuePolicy` that lets SNS send to it,** and so does the dead-letter queue: without one, AWS drops the messages and says nothing, where FF's topics reach the account's own queues with no policy |
| A function subscribed | SAM's `SNS` event | the same filter and dead-letter queue. The event gives the topic the permission to call the function, which `AWS::SNS::Subscription` doesn't |
| An https address subscribed | `AWS::SNS::Subscription`, `Protocol: https` | the same, and `DeliveryPolicy`. It gets nothing until it confirms |
| A bucket's or a call's events sent to a topic | `TopicConfigurations`, or a destination of `Type: SNS` | for a bucket, an `AWS::SNS::TopicPolicy` that lets S3 publish; for a function, `sns:Publish` in its role, which SAM gives it |

The code needs the topic's new ARN, in the variable it reads it from: an ARN names its region and its account. A filter does the same on both, and so does the form of what each subscription gets.

## A template, the pieces together

```yaml
AWSTemplateFormatVersion: '2010-09-09'
Transform: AWS::Serverless-2016-10-31
Resources:
  OrdersPlaced:
    Type: AWS::SNS::Topic
  Invoices:
    Type: AWS::SQS::Queue
  InvoicesFromOrdersPlaced:         # ff topics subscribe orders-placed --queue invoices --raw --filter '{"kind": ["new"]}'
    Type: AWS::SNS::Subscription
    Properties:
      TopicArn: !Ref OrdersPlaced
      Protocol: sqs
      Endpoint: !GetAtt Invoices.Arn
      RawMessageDelivery: true
      FilterPolicy:
        kind: [new]
  InvoicesPolicy:                   # nothing of FF's: AWS's queues take a topic's messages by their policy alone
    Type: AWS::SQS::QueuePolicy
    Properties:
      Queues: [!Ref Invoices]
      PolicyDocument:
        Version: '2012-10-17'
        Statement:
          - Effect: Allow
            Principal:
              Service: sns.amazonaws.com
            Action: sqs:SendMessage
            Resource: !GetAtt Invoices.Arn
            Condition:
              ArnLike:
                aws:SourceArn: !Ref OrdersPlaced
  SendReceipt:                      # ff topics subscribe orders-placed --function send-receipt
    Type: AWS::Serverless::Function
    Properties:
      CodeUri: send-receipt/
      Handler: index.handler
      Runtime: nodejs24.x           # FF's Node.js runtime is Node 24; its Python runtime, python3.13
      Events:
        Orders:
          Type: SNS
          Properties:
            Topic: !Ref OrdersPlaced
  PlaceOrder:
    Type: AWS::Serverless::Function
    Properties:
      CodeUri: place-order/
      Handler: index.handler
      Runtime: nodejs24.x
      Environment:
        Variables:
          ORDERS_TOPIC_ARN: !Ref OrdersPlaced
      Policies:
        - SNSPublishMessagePolicy:
            TopicName: !GetAtt OrdersPlaced.TopicName
```

## Moving

1. **Make the AWS side,** the topics with every queue and function they reach (`sam deploy --guided`). Nothing publishes there yet.
2. **Confirm each https address.** AWS sends it a `SubscriptionConfirmation`, as FF did, and it has two days to visit the message's `SubscribeURL`. `aws sns list-subscriptions-by-topic --topic-arn <its ARN>` shows `PendingConfirmation` until it has. An address that checks signatures reads the certificate at the message's `SigningCertURL`, which on AWS is at `sns.<region>.amazonaws.com`: if it takes certificates from FF's address alone, add that one.
3. **Publish one message of your own to each topic,** and see each queue, function and address get it: a queue that gets nothing has no policy that lets SNS send.
4. **Publish to AWS from now:** the code's environment without `AWS_ENDPOINT_URL_SNS` and without FF's key, its variable the new ARN. Move what publishes to a topic together, or one after the other: each message goes to one side alone, and each side reaches its own subscriptions. **A FIFO topic's order doesn't cross from one to the other:** where it matters, stop what publishes, let FF's queues empty, then start it again on AWS.
5. **Let FF finish what waits:** the queues, as `sqs.md` says, and the https addresses, which FF tries again as their delivery policy says. `ff topics metrics <topic>` counts what was delivered and what failed.
6. **Then delete them on FF:** `ff topics delete <topic>`, with its subscriptions.
