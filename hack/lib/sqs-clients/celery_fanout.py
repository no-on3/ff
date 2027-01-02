#!/usr/bin/env python3
"""Celery fanning out through topics of FF's, as its documentation has it: a fan-out exchange is a topic, each of its
   queues a queue subscribed to it, and a task sent to the exchange is done once by each queue's worker. Kombu makes the
   topics, the queues, their subscriptions and the queues' policies itself. It sends SNS's calls where the broker's
   address says when that names a host, so the broker here names none, and the two endpoints are AWS's own settings,
   AWS_ENDPOINT_URL_SQS and AWS_ENDPOINT_URL_SNS. One JSON line a check, {client, want, got, what}, for hack/e2e.sh.
   AWS_ENDPOINT_URL_SQS=… AWS_ENDPOINT_URL_SNS=… KEY=… SECRET=… DONE=<a file the workers write> python celery_fanout.py"""
import os
import subprocess
import sys
from urllib.parse import quote

from celery import Celery
from celery.signals import worker_ready
from kombu import Exchange, Queue

from celery_checks import done, say

NEWS, LEDGER = Exchange("e2e-celery-news", type="fanout"), Exchange("e2e-celery-ledger.fifo", type="fanout")
# The queue a worker reads, which the task it does writes beside what it was given.
READER = os.environ.get("READER", "")
app = Celery("celery_fanout", broker=f"sqs://{quote(os.environ['KEY'], safe='')}:{quote(os.environ['SECRET'], safe='')}@")
app.conf.update(
    broker_transport_options={"region": "tn-tunis-1", "supports_fanout": True, "wait_time_seconds": 1, "visibility_timeout": 30},
    task_queues=[Queue(f"e2e-celery-{reader}", NEWS) for reader in ("mail", "stock")]
    + [Queue(f"e2e-celery-{reader}.fifo", LEDGER) for reader in ("books", "audit")],
    task_default_queue="e2e-celery-mail", task_default_exchange=NEWS.name, task_default_exchange_type="fanout",
    task_ignore_result=True, task_acks_late=True, worker_prefetch_multiplier=1, worker_enable_remote_control=False,
    broker_connection_retry_on_startup=True,
)


def write(what):
    with open(os.environ["DONE"], "a") as lines:
        lines.write(f"{READER} {what}\n")


@app.task
def handle(what):
    write(what)


@worker_ready.connect
def ready(**_):
    write("ready")


def send(what, exchange, **options):
    handle.apply_async((what,), exchange=exchange, routing_key="", declare=[exchange], **options)


def worker(reader, suffix=""):
    return subprocess.Popen(
        [sys.executable, "-m", "celery", "-A", "celery_fanout", "worker", "--pool=solo", "--loglevel=INFO", "-Q", f"e2e-celery-{reader}{suffix}", "-n", f"{reader}@e2e"],
        cwd=os.path.dirname(os.path.abspath(__file__)), stdout=sys.stderr, env={**os.environ, "READER": reader})


if __name__ == "__main__":
    open(os.environ["DONE"], "w").close()
    workers = [worker("mail"), worker("stock"), worker("books", ".fifo"), worker("audit", ".fifo")]
    try:
        # A queue is subscribed to its topic as its worker starts to read it: nothing is sent before all four are.
        done(4)
        send("an order", NEWS)
        for number in range(1, 6):
            send(f"entry {number}", LEDGER, MessageGroupId="account-1", MessageDeduplicationId=f"entry-{number}")
        tasks = done(4 + 12)[4:]
        say("a task sent to a fan-out exchange, a topic, is done once by the worker of each of its queues",
            sorted(task for task in tasks if task.endswith("an order")), ["mail an order", "stock an order"])
        for reader in ("books", "audit"):
            say(f"a FIFO topic's five tasks are done by the worker of its queue {reader} in the order they were sent",
                [task for task in tasks if task.startswith(reader)], [f"{reader} entry {number}" for number in range(1, 6)])
    finally:
        for process in workers:
            process.terminate()
        for process in workers:
            process.wait(timeout=30)
