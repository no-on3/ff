"""Code that takes FF_TEST_INIT_MS to load (800 ms by default), and then fails to load when FF_TEST_INIT_FAILS is set:
for the calls that arrive while it loads."""
import os
import time

LOADED_FOR = int(os.environ.get("FF_TEST_INIT_MS", "800"))
time.sleep(LOADED_FOR / 1000)
if os.environ.get("FF_TEST_INIT_FAILS"):
    raise RuntimeError("boom after loading a while")


def handler(event, context):
    return {"loadedFor": LOADED_FOR, "event": event}
