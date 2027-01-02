#!/usr/bin/env python3
"""Celery on a FIFO queue of FF's, as its documentation has it: an app, its worker and the tasks sent to it, with the
   endpoint and the key in the broker's address and nothing else of FF's. Kombu, its transport, makes the queue, sends
   each task with its group, and reads the queue with requests it signs itself, without boto3. One JSON line a check,
   {client, want, got, what}, for hack/e2e.sh.
   ENDPOINT=http://localhost:<port> KEY=… SECRET=… DONE=<a file the worker writes> python celery_fifo.py"""
import json
import os
import subprocess
import sys
import time
from urllib.parse import quote

from celery import Celery

QUEUE = "e2e-celery.fifo"
endpoint = os.environ["ENDPOINT"].removeprefix("http://")
app = Celery("celery_fifo", broker=f"sqs://{quote(os.environ['KEY'], safe='')}:{quote(os.environ['SECRET'], safe='')}@{endpoint}//")
app.conf.update(
    broker_transport_options={"region": "tn-tunis-1", "is_secure": False, "wait_time_seconds": 1, "visibility_timeout": 30},
    task_default_queue=QUEUE, task_ignore_result=True, task_acks_late=True, worker_prefetch_multiplier=1, worker_enable_remote_control=False,
    broker_connection_retry_on_startup=True,
)


@app.task
def handle(group, number):
    with open(os.environ["DONE"], "a") as done:
        done.write(f"{group} {number}\n")


def say(what, actual, wanted):
    print(json.dumps({"client": "celery", "want": "ok", "got": "ok" if actual == wanted else "refused", "what": what, "detail": "" if actual == wanted else f"got {actual!r}, not {wanted!r}"[:200]}), flush=True)


def done(count):
    """What the worker has done, once it is that many tasks, or after half a minute."""
    for _ in range(300):
        with open(os.environ["DONE"]) as lines:
            tasks = lines.read().split("\n")[:-1]
        if len(tasks) >= count:
            break
        time.sleep(0.1)
    return tasks


if __name__ == "__main__":
    open(os.environ["DONE"], "w").close()
    for number in range(1, 7):
        for group in ("shop-1", "shop-2"):
            # The second task of each group is sent twice, as a request asked again.
            for _ in range(2 if number == 2 else 1):
                handle.apply_async((group, number), MessageGroupId=group, MessageDeduplicationId=f"{group}-{number}")
    worker = subprocess.Popen([sys.executable, "-m", "celery", "-A", "celery_fifo", "worker", "--pool=solo", "--loglevel=INFO"], cwd=os.path.dirname(os.path.abspath(__file__)), stdout=sys.stderr)
    try:
        tasks = done(12)
        for group in ("shop-1", "shop-2"):
            say(f"a worker does {group}'s six tasks in the order they were sent, the one sent twice once",
                [task for task in tasks if task.startswith(group)], [f"{group} {number}" for number in range(1, 7)])
        handle.delay("no group", 1)
        say("a task sent without a group, which kombu gives one and an ID of its own, is done", done(13)[12:], ["no group 1"])
    finally:
        worker.terminate()
        worker.wait(timeout=30)
