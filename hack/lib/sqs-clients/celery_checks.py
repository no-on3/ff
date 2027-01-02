"""What the Celery checks share (celery_fifo.py, celery_fanout.py): a check's line for hack/e2e.sh, and the tasks the
   workers have done, a line each in the file DONE names."""
import json
import os
import time


def say(what, actual, wanted):
    print(json.dumps({"client": "celery", "want": "ok", "got": "ok" if actual == wanted else "refused", "what": what, "detail": "" if actual == wanted else f"got {actual!r}, not {wanted!r}"[:200]}), flush=True)


def done(count):
    """What the workers have done, once it is that many tasks, or after half a minute."""
    for _ in range(300):
        with open(os.environ["DONE"]) as lines:
            tasks = lines.read().split("\n")[:-1]
        if len(tasks) >= count:
            break
        time.sleep(0.1)
    return tasks
