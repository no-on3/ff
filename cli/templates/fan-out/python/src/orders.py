# What {{name}}'s two functions share: a batch of their queue's orders, ten at most a call, as SQS's event gives them
# to Lambda, on FF as on AWS. The topic's subscription delivers each as it was published, so a message's body is the
# order. One that can't be done is named in the answer's batchItemFailures: the queue keeps it for another try and
# deletes the others, as ReportBatchItemFailures in template.yaml asks, and after three tries it goes to the queue of
# failed orders. An order may come twice, as a queue's messages may: what `work` does should bear it.
import json


def each(event, work):
    """`work` done for each of the batch's orders, what it answers, or why it failed, a line of the log."""
    failed = []
    for record in event["Records"]:
        name = None
        try:
            order = json.loads(record["body"])
            if not isinstance(order, dict):
                raise ValueError("The message is no order")
            name = order.get("order")
            say({"order": name, "done": work(order)})
        except Exception as error:
            tries = int(record.get("attributes", {}).get("ApproximateReceiveCount", 1))
            say({"order": name, "failed": str(error), "tries": tries})
            failed.append({"itemIdentifier": record["messageId"]})
    return {"batchItemFailures": failed}


def say(line):
    print(json.dumps(line, ensure_ascii=False))
