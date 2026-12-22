+++
title = "How we made FF's cold starts faster"
description = "A function with no instance running took 7 seconds to answer on FF. How we measured a cold start, what we changed, and what we tried and dropped."
draft = true
+++

FF is a serverless platform that works like AWS Lambda. You deploy a function, which is a small program in Node.js or Python, and FF runs it each time a call arrives: a web request, a message from a queue, a schedule. It uses Lambda's handler and Lambda's events, so a function written for one can run on the other.

A function that nobody is calling does not keep running. FF stops it after 15 minutes, so that it takes no memory on our servers. The next caller pays for that: they wait while the function starts again. This wait is called a cold start, and AWS Lambda has it too. Ours took 7 seconds, which is too long for a web page or an API.

This post tells how we measured those 7 seconds, where they went, and what we changed.

## What a cold start is on FF

FF runs on Kubernetes, the open-source system that starts and stops containers on a group of servers. Kubernetes calls its unit of work a pod, and each function on FF gets a pod of its own: a small isolated box that holds one running copy of the function.

Inside a pod there are two layers. The first is gVisor, a sandbox made by Google. A function is code written by a customer, and FF has to treat it as untrusted: gVisor sits between that code and the server's kernel, so that one customer's function cannot reach the server or another customer. The second layer is the runtime, the program that runs the function's code: Node.js for TypeScript and JavaScript, Python for Python.

Calls do not go to a pod directly. They arrive at FF's backend, the program that receives every call and passes it on to the function's pod.

When a call arrives for a function that has no pod, the backend has to get one first. It asks Kubernetes for a pod, waits until the pod is ready, and only then sends the call. A pod is ready after three things have happened: the gVisor sandbox has started, the runtime has started inside it, and the runtime has loaded the function's code.

All of that waiting is the cold start. When we began this work it took about 7 seconds. The next call finds the pod running and is answered in about 5 ms; that is called a warm call.

{{ <figure file="cold-call.svg" animated={true} caption="A call arrives (1). The function has no pod, so the backend asks Kubernetes for one (2). Kubernetes starts the pod, and the runtime loads the code (3). The backend sends the call (4). A second call needs only steps 1 and 4." /> }}

One more fact explains most of what follows. On FF, as on AWS Lambda, you choose how much memory a function gets, and its CPU follows its memory. By Lambda's rule 1,769 MB comes with a whole CPU core, so our smallest size, 128 MB, comes with a tenth of one. The numbers in this post are for 128 MB unless we say otherwise.

## The target, and the rules we set

We wrote the plan before the first run of the benchmark (the script that times a cold start, described in the next section), from reading FF's code and from a few figures taken in October.

The target was already written down as one of FF's service levels, the speeds we want FF to hold when it leaves its beta: a call to a function with no pod is answered in under 3 seconds at the 95th percentile. That means 95 calls out of 100 are answered faster than 3 seconds. We added a median under 2 seconds, which means half of the calls are faster than that. Both are for a 128 MB function inside gVisor, the kind you get when you create a function in FF's web console, in TypeScript or in Python.

{{ <figure file="target.svg" caption="The target and the first measurements of the TypeScript function at 128 MB. Python's were 7.0 s at the median and 7.1 s at the 95th percentile." /> }}

We set three rules for the work:

1. A change counts only when the benchmark shows it, before and after, on the same machine.
2. A change to a runtime or to the sandbox is kept only if it saves 100 ms or more.
3. No setting that weakens the sandbox is taken, whatever it gains. The sandbox is what keeps customers apart.

We also wrote down what we would not do.

The first is to keep pods running, so that fewer calls meet a cold start. That is a question of price, since a running pod takes memory whether it is called or not. This work is about making each cold start shorter.

The second is a warm pool: a stock of pods started in advance and handed to whichever function needs one next. Fission, an open-source serverless framework for Kubernetes, starts fast this way. FF cannot, for two reasons. Each customer's pods live in a separate part of the cluster (a namespace), with network rules that keep other customers out, so a pod cannot be shared between customers. And a pod receives its function's code as a read-only image at the moment it is created, so a pod cannot be started first and given its code later.

The third is the bill. The time a function takes to start is recorded and never charged, and that stays.

We planned the work in this order: first the timers (the places where FF waited for a clock when it could have waited for an event), then the function's code, then the CPU, then whatever the numbers showed next. Each one has its section below.

## How we measure

FF had a cold start benchmark from October: a script that starts a function from nothing many times and times each start. It no longer ran. Since October we had changed how a function's code reaches its pod (it is now packed as an image), and nobody had run the script again. Repairing it was the first commit of this work.

The benchmark is one script in FF's repository, and anyone can run it against a development cluster, which is a small Kubernetes on your own machine:

```bash
hack/k8s/cold-start-benchmark.sh --case inline-ts,inline-python --calls 20
```

This line runs 20 cold starts of two functions: `inline-ts` is the TypeScript function that FF's console creates, and `inline-python` is the Python one. For each call the script removes the function's pod, waits until it is gone, calls the function through the backend's own code, and then calls it once more while the pod is running. From 20 calls it gives the median, the slowest call and the 95th percentile. From fewer calls it gives no percentile, because one slow call out of five says little.

A total alone would tell us that a cold start is slow and nothing about where the time goes. So the script records six moments in each cold start and cuts the wait into the five stages between them. We use the names of these stages in the rest of the post.

{{ <figure file="stages.svg" caption="The six moments the benchmark records in a cold start, and the five stages between them. Each stage keeps its color in the drawings that follow." /> }}

The six moments come from three places. The first two come from the backend's own clock. The third comes from Kubernetes, which records when it started the container. The last three are lines that the runtime writes to its log as it starts: Kubernetes stamps each log line with its time, to the nanosecond, and the script reads them with `kubectl logs --timestamps`. Everything runs on one machine, so the six moments share one clock.

The method has three limits.

Kubernetes reports a container's start in whole seconds. So the border between "placed" and "booted" is blurred: "placed" can be up to a second longer than shown, and "booted" as much shorter. Their sum is exact.

The machine drifts. With nothing changed in the runtime, TypeScript's code loaded in 2,651 ms on one day and in 3,103 ms on the next. So a before and an after are always run back to back, and we do not compare one day's run with another's.

The stages need access to the cluster's clocks and logs. Against a deployed FF, such as our server, the script goes through the public API, as a customer would, and gets each call's whole wait without its stages.

The stages in this post were measured on a laptop: an Intel Core i5-1135G7 with 8 threads and 15 GB of memory. It runs k3s v1.37.1, a small Kubernetes, as one node limited to 2 GB of memory, and gVisor's release of 28 September 2026. It is a slow machine. We use it to compare a before with an after.

## Where the 7 seconds went

We ran the benchmark on 21 December, before changing anything: 20 cold starts of the TypeScript function and 20 of the Python one, at 128 MB. This first run is the baseline. Every later change is compared with it.

| | asked | placed | booted | loaded | seen | Whole wait |
|---|---:|---:|---:|---:|---:|---:|
| TypeScript | 5 | 2,035 | 1,412 | 2,651 | 939 | 7,057 |
| Python | 5 | 1,916 | 2,400 | 898 | 1,188 | 7,045 |

All figures are in milliseconds, and each one is the median of its column over the 20 calls. That is why the five stages do not add up exactly to the whole wait: Python's come to 6.4 seconds.

{{ <figure file="baseline-stages.svg" caption="Each stage's median over 20 cold starts at 128 MB, and the part of this post that deals with it. The first stage, asked, takes 5 ms and is too short to draw." /> }}

"Asked" takes 5 ms, and there is nothing to gain there.

"Placed" takes about 2 seconds for both languages. Neither FF's runtime nor the customer's code runs in this stage yet. Kubernetes chooses a server for the pod, gVisor builds the sandbox, the pod gets its network address, and the function's code is attached to it. We had expected 1 to 1.5 seconds here.

"Booted" is the runtime's own start: 1.4 seconds for Node.js and 2.4 for Python.

"Loaded" is the function's code: 0.9 seconds for Python and 2.7 for TypeScript. The difference is the TypeScript compiler. FF's Node.js runtime turned the TypeScript into JavaScript inside the pod, at every start. A function written in JavaScript loaded in 0.9 seconds.

"Booted" and "loaded" are work done on a tenth of a CPU. The same two functions with 1,024 MB of memory, which comes with a little over half a CPU, answered in 3.0 seconds (5 calls each).

"Seen" takes about 1 second, and nothing happens in it. The code is loaded, the function could answer, and the call has not been sent yet.

The baseline also showed three things we had not expected.

The first is a function that never started. boto3 is AWS's library for Python. A Python function that reads a file from a bucket or sends a message to a queue imports it, on Lambda and on FF, whose buckets and queues speak AWS's APIs. On Lambda it is part of the Python runtime. On FF it travels inside the function's package: 16.9 MB in 2,205 files. We added a test function that imports it. At 128 MB the import did not finish within the 10 seconds a function is given to start, in any of 10 tries, with the sandbox or without it. Each caller waited 18 seconds and got an error.

The second is about the sandbox. We had expected gVisor to cost a large part of the 7 seconds, so we ran the same functions without it, 5 calls each. The TypeScript function took 7.1 seconds inside the sandbox and 8.1 outside. That is a difference of one whole second, which 5 calls cannot tell from chance. Python did pay: 8.1 seconds inside and 6.1 outside, and the stages put about 1.5 seconds of that in the interpreter's start. A JavaScript function that loads AWS's library for S3 paid most, 12.1 seconds inside and 8.1 outside. Its load took 5.5 seconds inside and 3.7 outside: the library is many files, and each file a function opens goes through the sandbox. So the sandbox's cost depends on what a function does at its start. We saw none for the small TypeScript function, and seconds for one that opens many files.

The third is in the next drawing, which has one line for each of the 40 cold starts.

{{ <figure file="baseline-calls.svg" caption="The 40 cold starts of the baseline, one line each, cut into stages and sorted by length. Whatever its stages took, each call ends just after a whole second." /> }}

The stages differ from one call to the next, and still every call ends between 22 and 214 ms after a whole second. Counting every run of that day, 124 cold starts of 125 ended within 300 ms after a whole second. Work does not finish on whole seconds by itself. Somewhere FF was waiting for a clock, and the next section finds where.
