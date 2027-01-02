#!/usr/bin/env python3
# boto3 against FF's SQS endpoint, with its defaults, as a customer's code has them: only the endpoint, the region and
# the key are given; run with today's boto3, which speaks SQS's JSON protocol, and with the last one that speaks the
# older one, Query. One JSON line per check, {client, want, got, what}, for hack/e2e.sh.
#   ENDPOINT=http://localhost:<port> ACCOUNT=<12 digits> KEY=… SECRET=… OTHER_URL=<a queue of another account's> \
#   SPEAKS=<the content type this boto3 sends> python boto3_checks.py
import json
import os
import threading
import time

import boto3

endpoint, account, other_url = os.environ["ENDPOINT"], os.environ["ACCOUNT"], os.environ["OTHER_URL"]
spoken = set()


def spoke(request, **_):
    content_type = request.headers["Content-Type"]
    spoken.add((content_type if isinstance(content_type, str) else content_type.decode()).split(";")[0])


def client(key=os.environ["KEY"], secret=os.environ["SECRET"]):
    made = boto3.client("sqs", endpoint_url=endpoint, region_name="tn-tunis-1", aws_access_key_id=key, aws_secret_access_key=secret)
    made.meta.events.register("before-send.sqs", spoke)
    return made


sqs = client()


def check(want, what, run):
    got, detail = "ok", ""
    try:
        detail = str(run() or "")
    except Exception as error:  # noqa: BLE001 - every failure is a result here
        got = "refused"
        code = getattr(error, "response", {}).get("Error", {}).get("Code", "")
        detail = f"{type(error).__name__}{f' ({code})' if code else ''}: {error}"
    print(json.dumps({"client": f"boto3 {boto3.__version__}", "want": want, "got": got, "what": what, "detail": detail[:200]}), flush=True)


def expect(actual, wanted):
    if actual != wanted:
        raise AssertionError(f"got {actual!r}, not {wanted!r}")
    return repr(actual)[:120]


def refused_as(run, code):
    """Refused, its code as boto3 reads it, the query protocol's from the x-amzn-query-error header."""
    try:
        run()
    except Exception as error:  # noqa: BLE001 - the refusal is the result
        return expect(getattr(error, "response", {}).get("Error", {}).get("Code", type(error).__name__), code)
    raise AssertionError("accepted")


url = sqs.create_queue(QueueName="e2e-boto3-orders")["QueueUrl"]
check("ok", "CreateQueue answers its URL, under the endpoint and the account; GetQueueUrl finds it", lambda: (
    expect(url, f"{endpoint}/{account}/e2e-boto3-orders"), expect(sqs.get_queue_url(QueueName="e2e-boto3-orders")["QueueUrl"], url))[-1])
attributes = {
    "item": {"DataType": "String", "StringValue": "harissa"},
    "quantity": {"DataType": "Number", "StringValue": "2"},
    "label": {"DataType": "Binary", "BinaryValue": bytes([0, 1, 2, 255])},
}


def sent_and_received():
    sent = sqs.send_message(QueueUrl=url, MessageBody='{"order": 8} é', MessageGroupId="customer-8", MessageAttributes=attributes)
    messages = sqs.receive_message(QueueUrl=url, WaitTimeSeconds=2, MessageAttributeNames=["All"], AttributeNames=["MessageGroupId"]).get("Messages", [])
    expect([(m["MessageId"], m["Body"], m["Attributes"]) for m in messages], [(sent["MessageId"], '{"order": 8} é', {"MessageGroupId": "customer-8"})])
    expect({name: value.get("StringValue", value.get("BinaryValue")) for name, value in messages[0]["MessageAttributes"].items()},
           {"item": "harissa", "quantity": "2", "label": bytes([0, 1, 2, 255])})
    sqs.delete_message(QueueUrl=url, ReceiptHandle=messages[0]["ReceiptHandle"])
    return expect(messages[0]["MD5OfMessageAttributes"], sent["MD5OfMessageAttributes"])


check("ok", "SendMessage with attributes of each type and a group; ReceiveMessage gives them back, and the same MD5 sum", sent_and_received)


def woken():
    started = time.monotonic()
    threading.Timer(0.5, lambda: client().send_message(QueueUrl=url, MessageBody="during the wait")).start()
    messages = sqs.receive_message(QueueUrl=url, WaitTimeSeconds=10).get("Messages", [])
    waited = time.monotonic() - started
    expect([m["Body"] for m in messages], ["during the wait"])
    if waited > 2:
        raise AssertionError(f"answered after {waited:.2f} s")
    sqs.delete_message(QueueUrl=url, ReceiptHandle=messages[0]["ReceiptHandle"])
    return f"{waited:.2f} s"


check("ok", "a long poll: a message sent during the wait ends it at once", woken)


def batches():
    sent = sqs.send_message_batch(QueueUrl=url, Entries=[{"Id": f"m{n}", "MessageBody": f"batch {n}"} for n in range(10)])
    messages = sqs.receive_message(QueueUrl=url, MaxNumberOfMessages=10).get("Messages", [])
    deleted = sqs.delete_message_batch(QueueUrl=url, Entries=[{"Id": f"d{n}", "ReceiptHandle": m["ReceiptHandle"]} for n, m in enumerate(messages)])
    return expect((len(sent["Successful"]), len(messages), len(deleted["Successful"]), len(deleted.get("Failed", []))), (10, 10, 10, 0))


check("ok", "SendMessageBatch of 10, ReceiveMessage of 10, DeleteMessageBatch of 10", batches)
check("ok", "a queue's tags: TagQueue's, a key's new value, read by ListQueueTags; UntagQueue's removal", lambda: (
    sqs.tag_queue(QueueUrl=url, Tags={"team": "shop", "stage": "dev"}),
    sqs.tag_queue(QueueUrl=url, Tags={"stage": "prod"}),
    expect(sqs.list_queue_tags(QueueUrl=url).get("Tags"), {"stage": "prod", "team": "shop"}),
    sqs.untag_queue(QueueUrl=url, TagKeys=["team", "stage"]),
    expect(sqs.list_queue_tags(QueueUrl=url).get("Tags", "none"), "none"))[-1])


def cancelled():
    dead = sqs.create_queue(QueueName="e2e-boto3-dead")["QueueUrl"]
    arn = sqs.get_queue_attributes(QueueUrl=dead, AttributeNames=["QueueArn"])["Attributes"]["QueueArn"]
    policy = json.dumps({"deadLetterTargetArn": arn, "maxReceiveCount": 1})
    source = sqs.create_queue(QueueName="e2e-boto3-source", Attributes={"RedrivePolicy": policy})["QueueUrl"]
    # Received there and hidden, a message is waited for: the move runs until it is cancelled.
    sqs.send_message(QueueUrl=dead, MessageBody="held")
    sqs.receive_message(QueueUrl=dead, VisibilityTimeout=600)
    handle = sqs.start_message_move_task(SourceArn=arn, MaxNumberOfMessagesPerSecond=5)["TaskHandle"]
    moved = sqs.cancel_message_move_task(TaskHandle=handle)["ApproximateNumberOfMessagesMoved"]
    status = sqs.list_message_move_tasks(SourceArn=arn)["Results"][0]["Status"]
    refused_as(lambda: sqs.cancel_message_move_task(TaskHandle="none"), "InvalidParameterValue")
    for made in (source, dead):
        sqs.delete_queue(QueueUrl=made)
    return expect((moved, status), (0, "CANCELLED"))


check("ok", "a move of a dead-letter queue's messages, cancelled: StartMessageMoveTask, CancelMessageMoveTask", cancelled)


def in_order():
    fifo = sqs.create_queue(QueueName="e2e-boto3-orders.fifo", Attributes={"FifoQueue": "true"})["QueueUrl"]
    send = lambda n, **more: sqs.send_message(QueueUrl=fifo, MessageBody=f"step {n}", MessageGroupId="order-8", MessageDeduplicationId=f"step-{n}", **more)
    first = send(1)
    send(2)
    repeated = send(1)
    # Without its group, or its deduplication ID where the queue makes none, and with a delay of its own.
    refused_as(lambda: sqs.send_message(QueueUrl=fifo, MessageBody="no group", MessageDeduplicationId="x"), "MissingParameter")
    refused_as(lambda: sqs.send_message(QueueUrl=fifo, MessageBody="no ID", MessageGroupId="order-8"), "InvalidParameterValue")
    refused_as(lambda: send(3, DelaySeconds=5), "InvalidParameterValue")
    messages = sqs.receive_message(QueueUrl=fifo, MaxNumberOfMessages=10, AttributeNames=["All"]).get("Messages", [])
    sqs.delete_queue(QueueUrl=fifo)
    expect([(m["Body"], m["Attributes"]["MessageDeduplicationId"]) for m in messages], [("step 1", "step-1"), ("step 2", "step-2")])
    return expect((repeated["MessageId"], repeated["SequenceNumber"]), (first["MessageId"], messages[0]["Attributes"]["SequenceNumber"]))


check("ok", "a FIFO queue: two messages of a group in order, one sent twice kept once, and what a FIFO queue doesn't take refused", in_order)
check("ok", "a queue that is not there: its query code, AWS.SimpleQueueService.NonExistentQueue",
      lambda: refused_as(lambda: sqs.get_queue_url(QueueName="nowhere"), "AWS.SimpleQueueService.NonExistentQueue"))
check("ok", "another account's queue, by its URL: one that doesn't exist",
      lambda: refused_as(lambda: sqs.send_message(QueueUrl=other_url, MessageBody="not mine"), "AWS.SimpleQueueService.NonExistentQueue"))
check("ok", "a wrong secret: SignatureDoesNotMatch", lambda: refused_as(lambda: client(secret="wrong-secret").list_queues(), "SignatureDoesNotMatch"))
check("ok", "PurgeQueue, then DeleteQueue", lambda: (sqs.purge_queue(QueueUrl=url), sqs.delete_queue(QueueUrl=url),
                                                       expect(sqs.list_queues(QueueNamePrefix="e2e-boto3-").get("QueueUrls", []), []))[-1])
check("ok", f"all of it in {os.environ['SPEAKS']}", lambda: expect(sorted(spoken), [os.environ["SPEAKS"]]))
