+++
title = "How we made FF's cold starts faster"
description = "A function with no instance running took 7 seconds to answer on FF. How we measured a cold start, what we changed, and what we tried and dropped."
draft = true
+++

## What a cold start is on FF

FF runs each function in a pod on Kubernetes. A function that nobody has called for 15 minutes has no pod at all: we remove it, so an idle function takes no memory on our servers.

When a call arrives for such a function, the backend asks Kubernetes for a pod, waits until the pod is ready, and only then sends the call. A pod is ready after three things have happened. Its sandbox has started (every pod runs inside gVisor, which sits between the function and the host's kernel). The runtime, Node.js or Python, has started inside the sandbox. And the runtime has loaded the function's code.

All of that waiting is the cold start. When we began this work it took about 7 seconds. The next call finds the pod running and is answered in about 5 ms.

{{ <figure file="cold-call.svg" animated={true} caption="A call arrives (1). The function has no pod, so the backend asks Kubernetes for one (2). Kubernetes starts the pod, and the runtime loads the code (3). The backend sends the call (4). A second call needs only steps 1 and 4." /> }}

One more fact explains most of what follows. CPU follows memory, as it does on AWS Lambda: a function with 1,769 MB gets a whole CPU, and our smallest size, 128 MB, gets a tenth of one. The numbers in this post are for 128 MB unless we say otherwise.

## The target, and the rules we set

We wrote the plan before the first run of the benchmark, from the code and from a few figures taken in October.

The target was already one of FF's service levels: a call to a function with no pod is answered in under 3 seconds at the 95th percentile. We added a median under 2 seconds. Both are for a 128 MB function inside gVisor, written the way our console creates one, in TypeScript or in Python.

{{ <figure file="target.svg" caption="The target and the first measurements of the TypeScript function at 128 MB. Python's were 7.0 s at the median and 7.1 s at the 95th percentile." /> }}

We set three rules for the work:

1. A change counts only when the benchmark shows it, before and after, on the same machine.
2. A change to a runtime or to the sandbox is kept only if it saves 100 ms or more.
3. No setting that weakens the sandbox is taken, whatever it gains.

We also wrote down what we would not do. Keeping pods warm, so that fewer calls meet a cold start, is a question of price; this work is about making each cold start shorter. A pool of started pods shared between accounts was ruled out too: each account's pods live in a namespace of their own behind a network policy, and a pod gets its code as an image when it is made. And the time a function takes to start stays as it is on the bill: recorded, never charged.

We planned the work in this order: the timers first, then the function's code, then the CPU, then whatever the numbers showed next.

## How we measure

FF had a cold start benchmark from October. It no longer ran: functions' code had since moved into images, and nobody had run the script again. Repairing it was the first commit of this work.

The benchmark is one script in the repository, and anyone can run it against a development cluster:

```bash
hack/k8s/cold-start-benchmark.sh --case inline-ts,inline-python --calls 20
```

For each call it scales the function to zero, waits until no pod is left, calls the function through the backend's own code, and then calls it once more while it is warm. From 20 calls it gives the median, the slowest call and the 95th percentile. From fewer calls it gives no percentile.

A total alone would tell us that a cold start is slow and nothing about where. So the script records six moments in each cold start and cuts the wait into the five stages between them.

{{ <figure file="stages.svg" caption="The six moments the benchmark records in a cold start, and the five stages between them. Each stage keeps its color in the drawings that follow." /> }}

The first two moments come from the backend's own clock. The third comes from Kubernetes. The last three are lines of the runtime's log, read with `kubectl logs --timestamps`, which stamps each line to the nanosecond. Everything runs on one machine, so the six moments share one clock.

The method has three limits.

Kubernetes reports a container's start in whole seconds. "Placed" can be up to a second longer than shown, and "booted" as much shorter; their sum is exact.

The machine drifts. With nothing changed in the runtime, TypeScript's code loaded in 2,651 ms on one day and in 3,103 ms on the next. So a before and an after are always run back to back, and we do not compare one day's run with another's.

The stages need the cluster's own clocks and logs. Against a deployed FF, the script goes through the public API, as a customer would, and gets each call's whole wait without its stages.

The stages in this post were measured on a laptop: an Intel Core i5-1135G7 with 8 threads and 15 GB of memory, running one k3s node limited to 2 GB, with Kubernetes v1.37.1 and gVisor's release of 28 September 2026. It is a slow machine. We use it to compare a before with an after.
