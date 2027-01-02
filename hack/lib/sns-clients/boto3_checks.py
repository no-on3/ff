#!/usr/bin/env python3
# boto3 against FF's SNS endpoint, with its defaults, as a customer's code has them: only the endpoints, the region and
# the key are given. One JSON line per check, {client, want, got, what}, for hack/e2e.sh.
#   ENDPOINT=http://localhost:<SNS's port> SQS_ENDPOINT=http://localhost:<SQS's port> ACCOUNT=<12 digits> KEY=… SECRET=… \
#   python boto3_checks.py
import json
import os

import boto3

account = os.environ["ACCOUNT"]


def client(service, endpoint):
    return boto3.client(service, endpoint_url=os.environ[endpoint], region_name="tn-tunis-1", aws_access_key_id=os.environ["KEY"], aws_secret_access_key=os.environ["SECRET"])


sns, sqs = client("sns", "ENDPOINT"), client("sqs", "SQS_ENDPOINT")
topic, queue = f"arn:aws:sns:tn-tunis-1:{account}:e2e-boto3", f"arn:aws:sqs:tn-tunis-1:{account}:e2e-boto3-topic"
url = sqs.create_queue(QueueName="e2e-boto3-topic")["QueueUrl"]


def check(want, what, run):
    got, detail = "ok", ""
    try:
        detail = str(run() or "")
    except Exception as error:  # noqa: BLE001 - every failure is a result here
        got = "refused"
        code = getattr(error, "response", {}).get("Error", {}).get("Code", "")
        detail = f"{type(error).__name__}{f' ({code})' if code else ''}: {error}"
    print(json.dumps({"client": "boto3", "want": want, "got": got, "what": what, "detail": detail[:200]}), flush=True)


def expect(actual, wanted):
    if actual != wanted:
        raise AssertionError(f"got {actual!r}, not {wanted!r}")
    return repr(actual)[:120]


def received():
    messages = sqs.receive_message(QueueUrl=url, MaxNumberOfMessages=10, WaitTimeSeconds=2, MessageAttributeNames=["All"]).get("Messages", [])
    for message in messages:
        sqs.delete_message(QueueUrl=url, ReceiptHandle=message["ReceiptHandle"])
    return messages


def made():
    expect([sns.create_topic(Name="e2e-boto3", Attributes={"DisplayName": "Orders"})["TopicArn"] for _ in range(2)], [topic, topic])
    subscription = sns.subscribe(TopicArn=topic, Protocol="sqs", Endpoint=queue)["SubscriptionArn"]
    return expect([(s["SubscriptionArn"], s["Endpoint"]) for s in sns.list_subscriptions_by_topic(TopicArn=topic)["Subscriptions"]], [(subscription, queue)])


def published():
    sent = sns.publish(TopicArn=topic, Message=json.dumps({"default": "for all", "sqs": "for queues é"}), MessageStructure="json",
                       MessageAttributes={"label": {"DataType": "Binary", "BinaryValue": bytes([0, 1, 2, 255])}})
    bodies = [json.loads(message["Body"]) for message in received()]
    return expect([(b["MessageId"], b["Message"], b["MessageAttributes"]) for b in bodies],
                  [(sent["MessageId"], "for queues é", {"label": {"Type": "Binary", "Value": "AAEC/w=="}})])


def resource():
    """boto3's resources, which many scripts use: a topic as an object."""
    topics = boto3.resource("sns", endpoint_url=os.environ["ENDPOINT"], region_name="tn-tunis-1", aws_access_key_id=os.environ["KEY"], aws_secret_access_key=os.environ["SECRET"])
    found = topics.Topic(topic)
    found.set_attributes(AttributeName="DisplayName", AttributeValue="Changed")
    found.reload()
    return expect((found.attributes["DisplayName"], [s.arn.rsplit(":", 1)[0] for s in found.subscriptions.all()]), ("Changed", [topic]))


def raw():
    subscription = sns.list_subscriptions_by_topic(TopicArn=topic)["Subscriptions"][0]["SubscriptionArn"]
    sns.set_subscription_attributes(SubscriptionArn=subscription, AttributeName="RawMessageDelivery", AttributeValue="true")
    sns.publish_batch(TopicArn=topic, PublishBatchRequestEntries=[{"Id": str(n), "Message": f"message {n}", "MessageAttributes": {"n": {"DataType": "Number", "StringValue": str(n)}}} for n in range(10)])
    got = sorted((message["Body"], message["MessageAttributes"]["n"]["StringValue"]) for message in [*received(), *received()])
    return expect(got, [(f"message {n}", str(n)) for n in range(10)])


def refused():
    for run, error in ((lambda: sns.publish(TopicArn=f"{topic}-none", Message="x"), sns.exceptions.NotFoundException),
                       (lambda: sns.subscribe(TopicArn=topic, Protocol="email", Endpoint="someone@example.com"), sns.exceptions.InvalidParameterException),
                       (lambda: sns.publish_batch(TopicArn=topic, PublishBatchRequestEntries=[{"Id": "a", "Message": "x"}] * 2), sns.exceptions.BatchEntryIdsNotDistinctException)):
        try:
            run()
        except error:
            continue
        raise AssertionError(f"not refused as {error.__name__}")
    return "each"


def deleted():
    sns.delete_topic(TopicArn=topic)
    return expect([t for t in sns.get_paginator("list_topics").paginate().build_full_result()["Topics"] if t["TopicArn"] == topic], [])


check("ok", "CreateTopic twice, one topic; a queue subscribed, listed", made)
check("ok", "Publish one message for each protocol, its bytes in base64: the queue has its own in SNS's JSON", published)
check("ok", "the same topic as a resource: its attributes set and read, its subscriptions walked", resource)
check("ok", "PublishBatch of ten to a raw subscription: each message alone with its attribute", raw)
check("ok", "a topic that isn't there, a protocol FF doesn't send by, two entries of one ID, each as the exception boto3 names", refused)
check("ok", "DeleteTopic, and no page of the topics lists it", deleted)
sqs.delete_queue(QueueUrl=url)
