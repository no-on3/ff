+++
title = "Our cold starts take 7 seconds. The plan to get under 3"
description = "What happens when a function on FF is called with no instance running, how we time it stage by stage, where the 7 seconds go, and the order we will fix them in."
draft = true
+++

Call a function on FF that has no instance running, and the answer takes about 7 seconds. Call it a second time and it takes 5 milliseconds. That first wait is called a cold start, and ours is too long.

We are going to fix it in public, one post per step. This first post covers the plan we wrote before touching the code and the benchmark we built to time a cold start. Then it goes through the first numbers, two of which we did not expect.

## What a cold start is on FF

FF runs functions on Kubernetes. Each function is a Deployment, and a function that nobody has called for 15 minutes is scaled down to zero pods. Its code is packed as an image and mounted into the pod. Every pod runs inside gVisor, a sandbox that sits between the function and the host's kernel.

When a call arrives for a function at zero, the backend sets the Deployment to one pod, waits until the pod is ready, and sends the call to it. The cold start is everything the caller waits for on top of the call itself.

CPU follows memory, as it does on AWS Lambda. A function with 1,769 MB gets a whole CPU and a function with 128 MB gets a tenth of one. 128 MB is our smallest size and the one we want to be fast, so nearly every number below comes from a pod with a tenth of a CPU.

## The plan

We wrote the plan on 21 December 2026, before running a single measurement. It starts with a target, a number we had already set for FF's general availability: a call to a function at zero is answered in under 3 seconds at the 95th percentile. We added a median under 2 seconds. Both are for a 128 MB function inside the sandbox, written the way our console creates one, in TypeScript or in Python.

Then it sets a rule: nothing counts until a benchmark shows it. The benchmark lives in the repository so that anyone can run it, and a change to a runtime or to the sandbox is kept only if it saves 100 ms or more.

The order of work came from reading the code and from figures we had taken in October:

1. Measure a cold start stage by stage, and run small experiments on the ideas we were least sure of.
2. Stop waiting for timers. The backend asked Kubernetes once a second whether the pod was ready, and Kubernetes asked the pod every 2 seconds.
3. Prepare the code before the pod starts. Today TypeScript is compiled inside the pod at every start, and Python compiles each module it imports.
4. Give a starting pod a whole CPU and take it back once the code has loaded. AWS Lambda also gives a function more CPU while it initializes.
5. Profile what is left: each runtime's own start-up and gVisor's settings.
6. Try snapshots, the idea behind Lambda's SnapStart: save a function after its code has loaded and restore the copy into a new pod. This step is an experiment that ends with a yes or a no.

The plan also lists what we will not do. We will not keep a pool of warm pods shared between accounts, because each account's pods live in a namespace of their own behind a network policy, and we don't want to trade that for speed. We will not ping functions to keep them warm, and the start-up time stays free of charge.

## How we measure

The benchmark is one script, `hack/k8s/cold-start-benchmark.sh`. For each call it scales the function to zero, waits until no pod is left, calls the function through the same code the backend uses, and then calls it once more while it is warm.

```bash
hack/k8s/cold-start-benchmark.sh --case inline-ts,inline-python --calls 20
```

It splits the wait into five stages, using timestamps from one machine's clock. The backend records when the call arrived and when Kubernetes accepted its request for a pod. Kubernetes reports when the container started. The runtime prints a log line when it starts listening, a second when the function's code has loaded and a third when the call begins; we read them with `kubectl logs --timestamps`, which stamps every line.

Two limits are worth knowing before you read the numbers. Kubernetes reports a container's start in whole seconds, so the "placed" and "booted" stages below share an error of up to a second between them (their sum is exact). And we give a 95th percentile only from 20 calls or more. With 5 calls we give the median and the slowest call.

Everything in this post was measured on a development cluster on a laptop: an Intel Core i5-1135G7 with 8 threads and 15 GB of memory, with k3s v1.37.1 in a single node limited to 2 GB and gVisor's release of 28 September 2026. It is not a fast machine. We use it to compare before and after; the numbers from our server will come with the fixes.

## Where the 7 seconds go

This is the baseline: 20 cold starts of each function at 128 MB inside gVisor. Each cell is a median in milliseconds, which is why a column does not add up exactly to its total.

| Stage | What happens in it | TypeScript | Python |
|---|---|---|---|
| Asked | The call arrives and the backend asks Kubernetes for a pod | 5 | 5 |
| Placed | Kubernetes schedules the pod, builds its sandbox and network, mounts the code and starts the container | 2,035 | 1,916 |
| Booted | The runtime (Node.js or Python) starts and listens | 1,412 | 2,400 |
| Loaded | The runtime loads the function's code | 2,651 | 898 |
| Seen | Kubernetes marks the pod ready, the backend notices and sends the call | 939 | 1,188 |
| Total wait, median | | 7,057 | 7,045 |
| Total wait, 95th percentile | | 8,070 | 7,063 |
| The same call, warm | | 5 | 4 |

### Every cold start ended just after a whole second

Across the baseline, 124 of 125 cold starts ended within 300 ms after a whole second: 5.0 seconds, 6.0, 7.0, 8.0, with almost nothing in between. Look at Python in the table: the median is 7,045 ms and the 95th percentile is 7,063 ms. Work that takes a variable amount of time does not land on a grid like that, so something was rounding it.

It was our own timer. The backend asked Kubernetes once a second whether the pod was ready, which rounded every cold start up to the next second. The "seen" stage is almost pure waiting: about a second at the median, and more than two in the worst call.

### Starting a pod takes 2 seconds, with any amount of CPU

"Placed" takes about 2 seconds at 128 MB, and more CPU does not shorten it much. With half a CPU, one CPU or two, a pod still needs about 2 seconds from the backend's request to a runtime that listens, which is "placed" and "booted" together. To see how much of that is ours, we started an empty container with nothing of FF in it. It took 2.0 to 2.5 seconds to become ready, inside gVisor or outside it. That time belongs to Kubernetes and the node: its controllers, the scheduler, the sandbox, the pod's network.

Our plan had given this stage 1.0 to 1.5 seconds. We corrected that to 1.5 to 2.0 and kept the target, which now depends on this stage more than on any other.

### A tenth of a CPU is very little

We ran the same two functions again with more CPU and the same 128 MB of memory, 5 calls per cell.

| CPU | TypeScript: code loaded in | TypeScript: total wait | Python: code loaded in | Python: total wait |
|---|---|---|---|---|
| 0.1 | 2,300 | 7,050 | 899 | 6,043 |
| 0.25 | 807 | 5,040 | 319 | 5,045 |
| 0.5 | 399 | 3,027 | 139 | 3,029 |
| 1 | 165 | 3,025 | 96 | 3,025 |
| 2 | 122 | 3,028 | 63 | 3,028 |

Between a tenth of a CPU and half of one, the total wait falls from 7 seconds to 3. That is the largest gain we found anywhere, and it is why step 4 of the plan exists.

Now read the last three totals: 3,027, 3,025, 3,028. TypeScript's code loads in 399 ms with half a CPU and in 165 ms with a whole one, yet the total does not move. The once-a-second timer was hiding every difference smaller than a second, so we could not choose how much CPU to give a starting pod until the timer was gone.

### TypeScript's load time is the TypeScript compiler

A function written in our console is stored as TypeScript, and the runtime compiles it each time a pod starts. Loading the compiler accounts for most of the 2.7 seconds in the "loaded" row. A small function sent as plain JavaScript loads in 0.9 seconds on the same tenth of a CPU. Step 3 of the plan compiles the TypeScript once, when the code is saved.

### Python with boto3 did not start at all

We also tested a Python function that imports boto3, the AWS SDK. At 128 MB it never answered. Importing boto3 on a tenth of a CPU does not finish within our 10-second start-up limit, and the caller receives an error after 18 seconds. We had no idea before the baseline. On Lambda, boto3 comes with the runtime. On FF it is part of the customer's zip, and most Python functions that talk to a bucket or a queue use it.

### The sandbox was not the problem we expected

We expected gVisor to be a large part of the wait. For the TypeScript function it is not: 7.1 seconds inside the sandbox and 8.1 outside, at 5 calls each, which is within the noise. Python does pay for it, about 1.5 seconds more while the interpreter starts.

We then tried four of gVisor's settings against the one FF uses: a different file access mode, two overlay modes and the KVM platform. On a whole CPU, which is what a starting pod will have after step 4, none of them made a start faster by 100 ms. We kept none.

That experiment also taught us something about sample sizes. With 5 calls per setting, KVM made Python start 1,042 ms faster. With 20 calls the gain was 363 ms. On a whole CPU it was 22 ms. Since then we use 20 calls for anything we plan to decide on, and we measure in the conditions the decision will run in.

## What the numbers changed

The order of the plan survived the baseline, and now it has numbers behind it. The timers go first: they cost about a second, and they hide what every other change gains. More CPU at start is where most of the time is, 4 of the 7 seconds. Preparing the code comes between the two, because it removes work that even a whole CPU would still have to do. The 2 seconds Kubernetes needs to start a pod stay with us for now; snapshots are the one idea in the plan that could go under them.

## Next

The first fix is already in our branch. We replaced the once-a-second question with a watch, so Kubernetes now tells the backend the moment a pod changes. The grid of whole seconds disappeared. TypeScript's median wait went down by half a second and Python's by 144 ms. Python gained so little because a second timer was waiting right behind the first one, and that is the next post.
