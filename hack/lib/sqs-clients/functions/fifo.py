# A function that reads a FIFO queue as AWS's guide says to, with Powertools' FIFO processor: it stops at the first
# message it can't handle, and names it and every one after it in its answer, so that each group's order holds.
import json

from aws_lambda_powertools.utilities.batch import SqsFifoPartialProcessor, process_partial_response

processor = SqsFifoPartialProcessor()


def handle(record):
    """A message that says so fails the first time it is received."""
    if json.loads(record.body).get("fails") and record.attributes.approximate_receive_count == "1":
        raise ValueError("not this time")


def handler(event, context):
    return process_partial_response(event=event, record_handler=handle, processor=processor, context=context)
