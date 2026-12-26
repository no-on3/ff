+++
title = "How we made FF's cold starts faster"
description = "A function with no instance running took about 9 seconds to answer on FF, and takes about 2 now. How we measured a cold start, what we changed, and what we tried and dropped."

[extra]
share_image = "share.png"
share_image_alt = "Two bars: the median cold start on FF's server was 8.9 seconds before the work and is 1.9 seconds after it, for a TypeScript function with 128 MB."
+++

FF is a serverless platform that works like AWS Lambda. You deploy a function, which is a small program in Node.js or Python, and FF runs it each time a call arrives: a web request, a message from a queue, a schedule. It uses Lambda's handler and Lambda's events, so a function written for one can run on the other.

A function that nobody is calling does not keep running. FF stops it after 15 minutes, so that it takes no memory on our servers. The next caller pays for that: they wait while the function starts again. This wait is called a cold start, and AWS Lambda has it too. On our server ours took about 9 seconds, which is too long for a web page or an API. It now takes about 2 seconds.

This post tells how we measured that wait, where the time went, and what we changed.

## What a cold start is on FF

FF runs on Kubernetes, the open-source system that starts and stops containers on a group of servers. Kubernetes calls its unit of work a pod, and each function on FF gets a pod of its own: a small isolated box that holds one running copy of the function.

Inside a pod there are two layers. The first is gVisor, a sandbox made by Google. A function is code written by a customer, and FF has to treat it as untrusted: gVisor sits between that code and the server's kernel, so that one customer's function cannot reach the server or another customer. The second layer is the runtime, the program that runs the function's code: Node.js for TypeScript and JavaScript, Python for Python.

Calls do not go to a pod directly. They arrive at FF's backend, the program that receives every call and passes it on to the function's pod.

When a call arrives for a function that has no pod, the backend has to get one first. It asks Kubernetes for a pod, waits until the pod is ready, and only then sends the call. A pod is ready after three things have happened: the gVisor sandbox has started, the runtime has started inside it, and the runtime has loaded the function's code.

All of that waiting is the cold start. When we began this work it took about 9 seconds on our server, and about 7 on the laptop where we did most of the measuring. The next call finds the pod running and is answered in milliseconds; that is called a warm call.

{{ <figure file="cold-call.svg" animated={true} caption="A call arrives (1). The function has no pod, so the backend asks Kubernetes for one (2). Kubernetes starts the pod, and the runtime loads the code (3). The backend sends the call (4). A second call needs only steps 1 and 4. The two waits shown are the laptop's." /> }}

One more fact explains most of what follows. On FF, as on AWS Lambda, you choose how much memory a function gets, and its CPU follows its memory. By Lambda's rule 1,769 MB comes with a whole CPU core, so our smallest size, 128 MB, comes with a tenth of one. The numbers in this post are for 128 MB unless we say otherwise.

## The target, and the rules we set

We wrote the plan before the first run of the benchmark (the script that times a cold start, described in the next section), from reading FF's code and from a few figures taken in October.

The target was already written down as one of FF's service levels, the speeds we want FF to hold when it leaves its beta: a call to a function with no pod is answered in under 3 seconds at the 95th percentile. That means 95 calls out of 100 are answered faster than 3 seconds. We added a median under 2 seconds, which means half of the calls are faster than that. Both are for a 128 MB function inside gVisor, the kind you get when you create a function in FF's web console, in TypeScript or in Python.

{{ <figure file="target.svg" caption="The target and the first measurements of the TypeScript function at 128 MB, taken on a laptop. Python's were 7.0 s at the median and 7.1 s at the 95th percentile. The server's first figures come with the baseline, two sections down." /> }}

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

The figures we publish come from our server, the machine that runs FF's beta: a rented virtual machine with 8 virtual CPUs and 22 GB of memory, with the same k3s and the same gVisor. Other programs run on it beside FF, so its speed changes with what they are doing.

On the server we have two figures for each cold start. The first is the caller's wait, timed at our desk, with the trip across the internet in it. The second is the backend's own count: from the call's arrival at the backend to the moment the function begins to run it. FF keeps this count for every cold start, on the server's clock, and we read it from the server's records. It is the start time that is recorded and never charged.

## Where the time went

We ran the benchmark on the laptop on 21 December, before changing anything: 20 cold starts of the TypeScript function and 20 of the Python one, at 128 MB. This first run is the baseline. Every later change is compared with it.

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

The stages differ from one call to the next, and still every call ends between 22 and 214 ms after a whole second. Counting every run of that day, 124 cold starts of 125 ended within 300 ms after a whole second.

The next evening we ran the same two functions on the server, which had none of our changes yet: 20 cold starts each, through the public API.

| The server before any change, in ms | Median | 95th percentile | Slowest |
|---|---:|---:|---:|
| TypeScript | 8,891 | 15,107 | 27,170 |
| Python | 8,056 | 13,093 | 23,168 |

These are the backend's counts. The caller, at our desk, waited 9.4 seconds at the median for TypeScript and 9.3 for Python. About half a second of that is the trip to the server and back: a call to a running pod took 579 and 444 ms.

The server's medians are 1 to 2 seconds above the laptop's, and its slow calls are much slower. The laptop's slowest cold start took 8.2 seconds, the server's 27. Against the target of 3 seconds at the 95th percentile, the server stood at 15.1 and 13.1.

The server is shared, and it was busy. A machine's load is the number of programs that want a CPU at the same moment. During this run the server's load went from 1.4 to 9.2 for its 8 CPUs, and in a third of our samples those CPUs spent a tenth of their time or more waiting for the disk. We do not control what else runs there, so we note the load beside each run.

The whole seconds are on the server too, and plainer: 33 of the 40 counts end between 35 and 114 ms after a whole second (6,035, 7,053, 8,050, 9,060).

Work does not finish on whole seconds by itself. Somewhere FF was waiting for a clock, and the next section finds where.

## First fix: the timers

The whole seconds came from our own code. After the backend asked Kubernetes for a pod, it asked again once a second whether the pod was ready. This is called polling. A pod that was ready at 6.3 seconds was noticed at 7.0, and the caller waited 0.7 seconds for nothing. On average, asking once a second costs half a second.

Kubernetes has a way to avoid that, called a watch. The backend opens one connection and keeps it open, and Kubernetes sends a line on it each time a pod changes. We gave the backend a list of every function's pod, which this one watch keeps up to date. A call that waits for a pod is now woken at the moment its pod turns ready. If the connection breaks, the backend goes back to asking once a second until the watch is restored. We test the watch against a stand-in for Kubernetes that plays a pod's life line by line, a cut connection included.

{{ <figure file="poll-or-watch.svg" animated={true} caption="An example, played at a third of its speed. The pod is ready 6.3 seconds after the call arrived. Asking once a second, the backend learns it at 7.0. With a watch, Kubernetes tells it at 6.3." /> }}

Before writing the change we looked for what could go wrong when the backend learns of a pod sooner, and found one case. The backend now knows that a pod is ready a moment before the cluster's routing lists the pod. On the development cluster, a call sent in that moment is refused with "no endpoints available for service". The old code did not try again after this answer, and one of its tests even required that. The new code tries again, because a call refused this way never reached the function.

To measure the change we gave the benchmark a switch, `--view off`, that brings the once-a-second check back. The two runs use the same code on the same machine, one right after the other:

```bash
hack/k8s/cold-start-benchmark.sh --case inline-ts,inline-python \
  --calls 20 --view off
hack/k8s/cold-start-benchmark.sh --case inline-ts,inline-python \
  --calls 20
```

| Median wait, in ms | Asking once a second | With the watch |
|---|---:|---:|
| TypeScript | 7,578 | 7,010 |
| Python | 7,052 | 6,907 |

TypeScript gained 568 ms, about the half second we expected. Python gained 145 ms.

{{ <figure file="watch-waits.svg" caption="Each dot is one cold start, placed at the caller's wait, 20 in each row. Asking once a second, the dots pile up just after each whole second. With the watch those piles are gone, and most dots lie around 7 seconds." /> }}

The drawing shows why. The piles after each whole second are gone: 15 calls of 40 ended within 300 ms after a whole second, where all 40 had before. But 27 of the 40 calls now ended within 200 ms of 7 seconds. A second clock was waiting behind the first.

This clock belongs to Kubernetes. Kubernetes cannot know by itself when a pod is able to take a call, so it asks. On each server runs the kubelet, the Kubernetes program that starts that server's pods, and the kubelet sends each pod a small request at a fixed interval. This request is the readiness probe. FF's runtime answers "not yet" until the function's code is loaded, and only after a "yes" does Kubernetes mark the pod ready. Our interval was 2 seconds. A function whose code finished loading just after a probe waited almost 2 seconds for the next one. In this run the "seen" stage took between 0.2 and 1.9 seconds.

We read the kubelet's source code to learn when the probes fire (`pkg/kubelet/prober/worker.go`). A pod's probe timer starts when the kubelet first sees the pod, and starts again when the container begins to run. Nothing ties it to the moment the function's code is loaded. Removing our timer had mostly handed the wait to the next timer in line.

A probe every second would halve that wait and keep it. So we tried another idea in an experiment: do not wait for "ready" at all. The watch gives the backend a pod's address as soon as its container runs. The backend can send the call to the pod at that moment, try again every 50 ms while the runtime is not listening yet, and let the runtime hold the call until the code is loaded.

The experiment ran 20 cold starts each way and timed one thing: from the moment the function's code is loaded to the moment the call is answered.

| From code loaded to answer, median, in ms | Probe every 2 seconds | Probe every second | Call sent early |
|---|---:|---:|---:|
| Python | 976 | 412 | 4 |
| TypeScript | 593 | 590 | 196 |

With the call sent early, Python answered 4 ms after its code was loaded. TypeScript kept about 200 ms in every trial: its handler ran in 106 ms there, against 3 ms for a later call. We suspect the pod's CPU allowance, which the load has just used up, and the third fix puts that to the test.

We timed this gap because the whole wait hides it. The time to load the code changes by more than a second from one cold start to the next, and next to that a gain of a few hundred milliseconds does not show in a median.

Before the experiment we had set a bar: the early call is worth building only if the answer comes 300 ms or more sooner than with a probe every second. Python's answer came 628 ms sooner, and TypeScript's 253 ms.

Python passed the bar. TypeScript missed it by 47 ms, held back by its 200 ms. The wait that the early call removes was about 400 ms for both, so we built it for both.

The runtime had to change first. Until then it only ever received a call after its code was loaded, so we wrote tests to see what it did with a call that came sooner. They found a trap. A call that finds the function busy waits in the runtime for its turn, up to a limit, and the Node.js runtime counted the load as part of that wait. With a load longer than the limit, a call sent early would have been answered "Rate exceeded" without ever having its turn. The new runtime holds a call that comes during the load, and starts the call's limit when the code is loaded. It also reports when its process started, to the millisecond. This removes the first limit of our method: the benchmark no longer needs Kubernetes' whole seconds for the container's start.

In the backend, the call now follows the pod. As soon as the watch shows that the function's pod has an address, the backend sends the call to it. The pod refuses at first, because the runtime is not listening yet, and the backend tries again every 50 ms. Then the runtime takes the call, holds it, and gives it to the function the moment the code is loaded. If the call never reached a runtime, because the pod is gone or still refuses after 10 seconds, the backend waits for "ready" as it did before. It never sends a call twice: if the connection breaks once the call has been sent, the function may have run, so the caller gets an error.

A third timer went away with this change. When a function's code failed to load, the backend used to learn it by reading the function's logs every 3 seconds. Now the held call comes back with the load's error.

One of our tests on a real cluster moves the pod's first readiness probe a minute away and then calls the function. The answer arrives while Kubernetes still says that the pod is not ready.

The first run of those tests failed twice, on an answer the backend did not know. In development the backend runs outside the cluster and reaches a pod through Kubernetes' own API. It knew one wording for a pod that is not listening yet, "connection refused". k3s connects to a pod through a tunnel of its own, and the tunnel says "502 Bad Gateway". The experiment had never shown us these words, because it took any answer that looked like a refusal. The backend takes only the exact words it knows: an error of another kind can follow a call that already ran, and that call must not be sent again. We added the tunnel's words.

The readiness probe stays, and now runs every second. Kubernetes still needs it to add the pod to the cluster's routing, which later calls use. The first call does not wait for it any more.

To measure the early call alone, the benchmark got a second switch, `--early-call off`. Both runs have the new runtime and the probe every second, so the first column is not the watch's column from the table above:

```bash
hack/k8s/cold-start-benchmark.sh --case inline-ts,inline-python \
  --calls 20 --early-call off
hack/k8s/cold-start-benchmark.sh --case inline-ts,inline-python \
  --calls 20
```

| Median, in ms | Waiting for "ready" | Call sent early |
|---|---:|---:|
| TypeScript: the caller's wait | 6,949 | 6,631 |
| Python: the caller's wait | 5,978 | 5,510 |
| TypeScript: from code loaded to call given | 409 | 2 |
| Python: from code loaded to call given | 514 | 1 |

Python's caller waited 468 ms less and TypeScript's 318 ms less. The wait after the load is gone. It is now shorter than our stamps are exact. The runtime reports one of the two moments and Kubernetes stamps the other, and in some starts they come out in the wrong order. The benchmark gives no figure for those: 4 of TypeScript's 20 starts and 10 of Python's.

{{ <figure file="early-call.svg" animated={true} caption="The last seconds before a pod's first answer, played at a third of their speed. The pod's moments are the medians of the Python function's 20 cold starts, and the probe's two moments are an example. Waiting for the probe, the call reaches the function 0.51 seconds after the code is loaded. Sent early, it is already there." /> }}

TypeScript's 200 ms are still there. Its handler answers 200 ms after it gets the call. In the first run, where the call came later, it answered in 3 ms.

The totals carry some noise. Between the two runs the "placed" stage, which the early call has no reason to change, grew by 179 ms for TypeScript and shrank by 96 ms for Python. The gap after the load is the cleaner figure.

After this fix, a cold start on our development cluster takes 6.6 seconds for TypeScript and 5.5 for Python at the median.

Then the fix went to the server. We merged the watch, the early call and the probe every second, the server's nightly update installed them, and in the early morning of 23 December we ran the baseline's commands again.

| The server, the backend's count, in ms | Before | After the first fix |
|---|---:|---:|
| TypeScript: median | 8,891 | 6,911 |
| Python: median | 8,056 | 6,693 |
| TypeScript: 95th percentile | 15,107 | 13,881 |
| Python: 95th percentile | 13,093 | 16,344 |

At the median, a cold start is 2.0 seconds shorter for TypeScript and 1.4 for Python. The server's load was about the same in the two runs, 3.5 at the median before and 3.8 after.

{{ <figure file="server-after.svg" caption="Each dot is one cold start on the server, placed at the backend's count, 20 in each row. The triangle under a row marks its median. Before the fix the dots stand in piles just after each whole second. After it they lie between the seconds, and most of them further left. One call in each row took longer than 17 seconds and is drawn past the end of the axis with its time." /> }}

The whole seconds are gone: 6 of the 40 counts end between 35 and 114 ms after a whole second, where 33 did.

The slow calls did not follow. TypeScript's 95th percentile fell by 1.2 seconds and Python's rose by 3.3. With 20 calls the 95th percentile is the second slowest call, and on a shared server the slowest calls can depend on what else is running. The timers cost a second or two. A cold start of 20 seconds has another cause, and we have not found it.

The table gives the backend's count for a reason we met that morning. The connection between our desk and the server was slow: a call to a running pod took about 1 second, against half a second the evening before, and in one cold start 4.2 seconds of the caller's wait were spent outside the server. So the caller's waits of the two runs cannot be compared. The backend's counts can, because both runs are read from the server's records, on the server's clock.

TypeScript's 200 ms came along to the server. Before the fix its first call ran for 3 to 5 ms. After it, 12 of the 20 first calls ran for about 100 ms and 7 for about 200. That fits our suspicion without proving it: a pod's CPU limit is counted in periods of 100 ms, and a pod that has used its share of one period waits for the next.

What is left is the pod's own start and the load of the code. The second fix is about the load.

## Second fix: the code compiled before the pod starts

In the baseline the TypeScript function took 2.7 seconds to load its code, and a JavaScript one 0.9. TypeScript is JavaScript with types added, and a compiler has to turn it into JavaScript before it runs. FF's Node.js runtime did that inside the pod, at every cold start. The function is three lines long. Most of the time went into loading the compiler itself, about 9 MB of JavaScript, on a tenth of a CPU.

Python has the same problem in another form. Before Python runs a file of code, it compiles the file into bytecode, a compact form that its interpreter executes. It normally saves the bytecode in a `.pyc` file beside the source, so that the next start skips the compiling. On FF a function's code is read-only. Nothing is saved, and every cold start compiles again each file the function imports. The package with boto3 holds 197 Python files.

The fix is the same for both languages: compile once, before any pod starts, and put the result in the function's package. For TypeScript the result is a `.js` file beside each `.ts` file. For Python it is the `.pyc` files.

We tried both in an experiment before building either. A script made eight packages, three of the TypeScript function and five of the Python function that imports boto3, and started each one from nothing 20 times with the benchmark:

```bash
hack/spikes/prepared-code/run.sh --calls 20
```

For TypeScript the result was simple. With a `.js` file in the package, the runtime takes it first and never loads the compiler. The load went from 2,902 ms to 953 ms, and the caller's wait from 7.1 seconds to 5.0.

{{ <figure file="prepared-code.svg" animated={true} caption="The load of the TypeScript function's code on a tenth of a CPU, drawn from the medians of 20 cold starts and played at a third of its speed. With the JavaScript already in the package, the runtime never loads the compiler." /> }}

The same test answered two more questions. When a function fails, FF's log names the line of code where it failed, and a compiled file has other line numbers than the file the customer wrote. A source map solves that: a table, stored at the end of the `.js` file, that leads from each of its lines back to the TypeScript. With the map, an error was reported on line 10 of `function.ts`, where it was. Without the map it was reported on line 6 of `function.js`, a file the customer never wrote. The map cost nothing we could measure, so it stays. The other question was memory. With the compiler loaded, the function's first call used 105 MB of its 128. With the `.js` file it used 72 MB.

Python was less simple. A `.pyc` file comes in three kinds, which differ in how Python decides that the file still matches its source. We tried each.

{{ <figure file="bytecode-kinds.svg" caption="Each dot is one cold start of the Python function that imports boto3, on a tenth of a CPU, placed at the time its code took to load. A start that passed the 10 second limit is drawn as a ring, to the right of the limit." /> }}

The usual kind is checked by date. The `.pyc` file records the date and the size of its source, and Python compares them at each import. This is what the standard command, `python -m compileall`, produces. On FF it changed nothing. With no bytecode all 20 starts had failed, and with this bytecode 13 of 14 failed (a crash of our test cluster cut the run at 14). The cause is the way FF stores code. It packs a function's code into an image, the archive a pod reads its code from, and dates every file in it 1 January 1970, so that the same code always makes the same image, byte for byte. The date that a `.pyc` recorded never matches that one. Python judges every `.pyc` out of date and compiles everything again. When we dated the sources 1970 first and compiled them after, Python took the bytecode, and 17 starts of 20 worked.

The second kind is checked by hash. The `.pyc` records a hash of its source, a number computed from the source's content, and at each import Python reads the source and computes the number again. All that reading made it slower than the dates: half of the starts failed.

The third kind records the hash, and Python never checks it. It reads the `.pyc` and nothing else. This kind was the fastest, with 18 starts of 20, and it is the one we chose. Leaving the check out is safe on FF, because the code of a deployed version cannot change: new code makes a new image.

Even so, boto3 did not fit. With the bytecode never checked, its load still took 8.1 seconds at the median, and 2 starts of 20 passed the 10 second limit. So we ran the eight packages once more, with a whole CPU in place of a tenth, 10 starts each.

| The code's load, median, in ms | A tenth of a CPU | A whole CPU |
|---|---:|---:|
| TypeScript, compiled in the pod | 2,902 | 184 |
| TypeScript, compiled before | 953 | 71 |
| Python with boto3, no bytecode | over the limit | 852 |
| Python with boto3, bytecode never checked | 8,147 | 542 |

With a whole CPU, boto3 loaded in under a second with no bytecode at all, and every call was answered. The bytecode then took another 310 ms off. The compiled TypeScript saved 2 seconds on a tenth of a CPU and 0.1 seconds on a whole one. What compiling ahead is worth depends on how much CPU a pod has while it starts.

We built both. Even on a whole CPU, bytecode takes 310 ms off the start of a function that imports boto3, and the first call of a TypeScript function that never loads the compiler uses a third less memory.

For TypeScript the work is done by FF's backend, when a function is deployed. The backend packs the function's code into its image. An image is a stack of layers, each layer a set of files, and a pod sees the stack as one folder. Until now a function's image had one layer, the customer's files. The backend now adds a second layer of its own, with a `.js` file for each `.ts` file, compiled once, with its source map. The customer's layer is not touched: FF reports the size and the hash of the uploaded code, as Lambda does, and both stay what they were.

{{ <figure file="code-layers.svg" caption="The image of a TypeScript function after the change, and the runtime's search for the file named function. The search now stops at the second name. Before, it went on to the fifth, function.ts, which only FF's own loader can read, with the compiler." /> }}

The runtime needed no change. It looks for a function's file under several names in a fixed order, and `function.js` comes before `function.ts`. That order is also where the change could do harm, because a file that FF adds must never change which file a function loads. So the backend adds a `.js` file only where the search would have ended at the `.ts` file. If the package already holds a name that is tried earlier, the backend adds nothing.

One case surprised us. JavaScript has two kinds of module. FF's runtime loads a function as the older kind, CommonJS, which does not allow `await` outside a function: such a file fails at its start, with an error that names the `await`. The compiler keeps the `await` in the `.js` file it writes. Node.js takes it there as a sign of the newer kind of module, loads the file that way, and fails with another error. The function is broken either way, but somebody may be reading that error to fix their code, and it would have changed. So the backend asks Node.js to compile each `.js` file it has made as CommonJS, and leaves out a file that fails. The runtime then does what it did before. A file with a syntax error is left out in the same way.

For a small function the compiling takes 0.6 seconds, the compiler's load included. It is the same work as before, done once at the deploy, where every cold start used to pay for it on a tenth of a CPU.

One more thing had to hold: the backend must write the same JavaScript, byte for byte, as the runtime would have. At first it did not. The backend carried version 6.0.3 of the TypeScript compiler and the runtime 5.7.3. For a file that has no `import` and no `export`, version 6 adds a line, `"use strict"`, that changes how the code runs. The backend now compiles with the runtime's version, and a test fails if the two ever differ.

Python's bytecode is made earlier still, on the developer's machine. `ff` is FF's command-line tool, and `ff package` builds a function's package: it installs the libraries the function needs and zips them with its code. It now also compiles every Python file in the package, into bytecode of the kind that is never checked. The backend cannot do this part: it is a Node.js program with no Python in it, and bytecode has to be made by the version of Python that will read it. FF's runtime is Python 3.13, so `ff package --container` builds inside a container that has that version. With its bytecode, the boto3 package grew from 16.9 MB to 18.2 MB. The kind we chose has a price: a `.py` file changed by hand inside the zip after the build goes on running its old bytecode.

To check this change we gave the Python runtime a counter: at each start it writes in its log how many files it had to compile. For the boto3 function, packaged with all its bytecode, we expected 0. The log said 24.

None of the 24 was in the package. They were parts of Python's own library, such as `email`, `xml` and `http.client`, which boto3 imports. A pod's runtime comes from an image too, and ours is built on Python's official image, which holds no bytecode at all for Python's library. On a developer's machine nobody notices, because Python compiles a file once and saves the result. In an FF pod nothing can be saved, so every Python function compiled those files at every cold start.

The fix is one line in the file that builds the runtime's image:

```dockerfile
RUN python -m compileall -q -j 0 --invalidation-mode unchecked-hash \
    ff_runtime /usr/local/lib/python3.13
```

It compiles Python's library and the runtime's own code when the image is built (`unchecked-hash` is Python's name for the kind that is never checked). The image grew by 8 MB, to 160 MB.

We measured the fix with three runs of the benchmark on the laptop, one after the other: 20 cold starts of the boto3 function with the old image, 20 with the new one, and 20 with the old one again.

```bash
K8S_RUNTIME_IMAGE_PYTHON=ff-runtime-python:3.13-v4 \
  hack/k8s/cold-start-benchmark.sh \
  --package boto3.zip:python:app.handler \
  --memory 128 --sandbox gvisor --calls 20
```

The third run separates the image's effect from the machine's. If the laptop had only become faster during that hour, the old image would have done better the second time.

{{ <figure file="library-bytecode.svg" caption="Each dot is one cold start of the Python function that imports boto3, on a tenth of a CPU, placed at the time its code took to load. A ring is a start that passed the 10 second limit. Two starts show a load just over 10 seconds and were answered: the runtime begins its own count a moment after this stage begins." /> }}

With the old image, 8 starts of 20 were answered, in both runs. With the new image, 19 were. The gain reaches further than boto3. The "booted" stage, the runtime's own start before it reads any of the function's code, took 2,025 ms at the median with the old image, 1,652 with the new one, and 2,021 with the old one again. The runtime imports parts of Python's library for itself, and had been compiling them at every start. So about 370 ms come off every Python cold start on the laptop, also for a function that imports nothing.

These runs also correct a figure from the experiment. On 22 December, with the bytecode never checked, 2 starts of 20 passed the 10 second limit. A day later, with the same function, the same kind of bytecode and the same image, 12 of 20 passed it, in both runs. We have not found what changed between the two days. On a tenth of a CPU boto3's load sits so close to the limit that a small change in the machine moves many starts across it. That is why we made the three runs one after the other, and compare a run only with the runs beside it.

Code is now compiled in three places, each before a pod starts:

| What is compiled | By what | When |
|---|---|---|
| A function's TypeScript | FF's backend | At each deploy |
| A function's Python files and libraries | `ff package`, on the developer's machine | When the package is built |
| Python's own library | The build of FF's runtime image | When we release the runtime |

Then the fix went to the server, and the third one followed it on the same afternoon. The server takes a new version once a night, so the two fixes would have arrived together and shared one figure. On 24 December we installed each one by hand, with the script that installs FF on the server, and ran the baseline's commands before the first install and after each.

```bash
deploy/dev-server/install.sh <the server's SSH name>
```

The first run after the install showed no gain. The TypeScript function's median was 9.0 seconds, where it had been 6.9 an hour earlier. The server was busier, with a load of 9.8 during the calls against 3.5, and that explains a slower run. It does not explain a load of the code as long as before.

FF's runtime writes one line in a function's log each time it starts: how long its own start took, and how long the code's load took. Since this fix the line also says whether the TypeScript compiler was loaded. We read the lines of the 20 starts. All 20 had loaded the compiler.

The reason is the way FF keeps code. The backend builds the image of a piece of code once, and uses that image again each time the same account deploys the same code. The benchmark deploys the same three lines at every run. Their image had been built before the install, by the backend without the fix, and it held no JavaScript.

We added a comment to the three lines, which makes them new code for the backend, and ran again.

| The server, TypeScript, median of 20 | Cold start | The code's load |
|---|---:|---:|
| First fix | 6,938 ms | 3,051 ms |
| Second fix, image built before it | 9,024 ms | 3,301 ms |
| Second fix, image built after it | 5,077 ms | 1,203 ms |

{{ <figure file="server-second-fix.svg" caption="Each dot is one cold start of the TypeScript function on the server, placed at the backend's count, 20 in each row. The triangle under a row marks its median. In the middle row the fix was installed, and the functions still ran on an image built before it. One call of that row took 29.3 seconds and is drawn past the end of the axis." /> }}

With an image built after the fix, no start loaded the compiler. The load fell from 3.1 seconds to 1.2, and the cold start by 1.9 seconds at the median, close to the 2 seconds the laptop had given. The server's load during the calls was 6.2 in this last run and 3.5 in the first, so the conditions did not help the result.

The same holds for a customer. A function deployed before this fix keeps its image and loads the compiler at every cold start, until its code is deployed again. We have decided that an update of FF will build the old images again, at a function's next deploy and once in the background for the functions nobody deploys. That change reached the server on 25 December. When the new backend started, it found 3 images of the old kind in use, built them again, and moved one function onto its new image.

For Python the server shows no gain. The function's median was 6,968 ms, against 6,798 before the install. This function is not built with `ff package`, so a gain could only come from the runtime's image, the 370 ms of the laptop. On the server the runtime's own start took 2,411 ms before the install and 2,401 after. We checked that the pods ran the new image, and that Python read its library from the compiled files in it. Both were true. We have not found why the laptop gains 370 ms and the server nothing.

The third fix is about the CPU a pod has while it starts.

## Third fix: a whole CPU while a pod starts

The second fix ended on a table where a whole CPU did more for a start than any compiling. We had seen the same on the second day of the work, before the first two fixes were finished. A script ran the two functions with the same 128 MB and more and more CPU, 5 cold starts each, and timed a start from the call's arrival to the moment the code was loaded.

```bash
hack/spikes/start-by-cpu/run.sh
```

| Median, in ms, by CPU | A tenth | A half | One | Two |
|---|---:|---:|---:|---:|
| TypeScript | 6,570 | 2,406 | 2,115 | 2,016 |
| Python | 5,098 | 2,214 | 2,303 | 2,151 |

A whole CPU took 4.5 seconds off the TypeScript function's start and 2.8 off Python's. A second CPU added little.

A 128 MB function has a tenth of a CPU, because that is what its size comes with. Its start is the one moment when it needs more. So the third fix lends every pod a whole CPU while it starts and takes it back when the code is loaded. After that the function runs on its tenth, as before.

One question came first. Kubernetes can change the CPU of a running pod without restarting it, a feature that is [stable since Kubernetes 1.35](https://kubernetes.io/blog/2025/12/19/kubernetes-v1-35-in-place-pod-resize-ga/). FF's pods run inside gVisor, and we did not know whether the sandbox follows such a change. A second script starts a pod whose only program is a loop that counts the work it gets done, so the pod's CPU is read from inside the sandbox.

```bash
hack/spikes/cpu-resize/run.sh
```

On a whole CPU the loop did 8.9 times the work it did on a tenth. Then we lowered a running pod from a whole CPU to a tenth. The loop slowed down 686 ms after Kubernetes accepted the change, with no restart. The sandbox follows.

Kubernetes keeps two numbers for a pod's CPU. The request is what the pod is promised, and Kubernetes uses it to choose a server with enough room. The limit is the most the pod may use. Until now FF set both to the size's CPU. A new pod now gets a limit of one CPU, and its request stays just under a tenth, so a server reserves no more CPU for a pod than it did before.

The first fix gave the backend a watch on every function's pod, and the same watch now ends the loan. When it shows that a pod is ready, which means that its code is loaded, the backend asks Kubernetes to lower the pod's limit to its size's CPU. If the code is still loading 10 seconds after the container started, the limit comes down anyway. A request that fails is sent again, once a minute the backend lowers any pod it missed, and an alert goes out when a pod stays on its starting CPU. A function of 1,769 MB or more has a whole CPU already and is left alone.

The backend needed one new right in the cluster for this, the right to resize a pod. On its own that right would also let it change a pod's memory. So a rule that Kubernetes checks on each such request allows the backend one change, a container's CPU limit, and only in a customer's namespace. We tested the rule with the backend's own credentials: a change of memory was refused, and so was a resize outside a customer's namespace.

Each account also has a quota on the CPU its pods may hold, and that had to grow. Its limit is now the plan's CPU, plus one CPU for each pod the plan allows. The formula in our plan was the number of pods times one CPU. It would have refused the 15th start of an account with one 10 GB function and 17 small ones, and we caught that while building the change.

The benchmark got a switch for the starting CPU, and it runs the backend's own code for the end of the loan. We ran three parts one after the other, 20 cold starts each: on a tenth of a CPU, starting on a whole CPU, and on a tenth again.

```bash
hack/k8s/cold-start-benchmark.sh --case inline-ts,inline-python \
  --calls 20 --start-cpu 0,1000,0
```

| The caller's wait, in ms | A tenth of a CPU | A whole CPU at the start | A tenth again |
|---|---:|---:|---:|
| TypeScript: median | 4,756 | 1,981 | 4,674 |
| TypeScript: 95th percentile | 5,187 | 2,425 | 5,098 |
| Python: median | 5,132 | 2,072 | |
| Python: 95th percentile | 5,560 | 2,228 | |

Python's third part is missing. The run stopped after its sixth call, because a pod had not gone away 3 minutes after its function was scaled down to zero. That part ran without the whole CPU, and we do not know the cause.

{{ <figure file="whole-cpu.svg" animated={true} caption="A cold start of the TypeScript function, drawn from the medians of 20 starts and played at a third of its speed. The gray band is the pod's CPU limit. The moment the limit goes back down is an example: the backend asks for it when the pod is ready, and the change takes about a second." /> }}

The two stages that run FF's code nearly vanish. For TypeScript the runtime's start went from 801 ms to 39, and the load of the code from 1,295 ms to 75. For Python the start went from 1,676 ms to 130, and the load from 1,101 ms to 73. One gain we had not expected: "placed", the stage before any of FF's code runs, lost 0.8 seconds for TypeScript and 0.5 for Python. The likely reason is that part of a pod's making runs under the pod's own CPU limit, gVisor's start included. An empty container gains about as much, as a later section shows.

{{ <figure file="whole-cpu-starts.svg" caption="Each dot is one cold start, placed at the caller's wait, 20 in each row. The triangle under a row marks its median. The gray rows ran on a tenth of a CPU, and the dark rows started on a whole one." /> }}

One reading in the resize experiment had worried us. The pod that was lowered to a tenth of a CPU ran at a third of the speed of a pod made with a tenth. A function would have paid for its fast start with slow calls. We measured again inside a real function, over 2 seconds where the experiment had taken a fifth of a second. A handler in a pod made with a tenth of a CPU did 10.1 rounds of work per millisecond, and in a pod lowered to a tenth it did 9.1. The first reading was too short: the kernel counts a pod's CPU in periods of 100 ms, and a fifth of a second holds two of them. One figure of that test we cannot explain yet. On the whole CPU the handler did 204.5 rounds per millisecond, 20 times its speed on a tenth, where we expected 10.

The run also closes a question from the first fix: why the TypeScript function's first call answers late. On a tenth of a CPU, 29 of the 40 first calls took about 100 ms or more to answer once the function had them. Starting on a whole CPU, 19 of 20 answered within 5 ms. With CPU to spare the delay is gone, so we take the suspicion as confirmed: the load had used up the pod's CPU for the current period of 100 ms, and the first call waited for the next one.

The faster start had one effect we did not plan for. On GitHub's test machines a check began to fail. The first call to a new function waited 5 seconds and came back as a timeout, and the function's log showed that the call never arrived. The call had come 1.6 seconds after the function's Service was created. A Service is the fixed address that Kubernetes puts in front of a function's pods, and each server needs a moment to learn the route for a new one. The likely cause is that the backend connected before the route was there. Linux chooses a connection's route at its first packet, so every retry on that connection went the same wrong way. Before these fixes a pod needed several seconds to be ready, and the route was always there in time. Now a connection that is not made within a second is given up, and the call goes out on a new one. The check has passed in the one run since. It had failed in 2 of the 4 runs before, so one run is a good sign and no proof.

On the laptop a cold start now takes 2.0 seconds for TypeScript and 2.1 for Python at the median. Of those, 1.9 seconds are one stage, "placed".

On the server we installed this fix after the second fix's last run, and ran the two functions again.

| The server, the backend's count, in ms | Second fix | Third fix |
|---|---:|---:|
| TypeScript: median | 5,077 | 3,164 |
| Python: median | 6,968 | 2,998 |
| TypeScript: 95th percentile | 10,401 | 17,489 |
| Python: 95th percentile | 32,172 | 10,732 |

At the median, a cold start is 1.9 seconds shorter for TypeScript and 4.0 for Python. The server's load during the calls was 6.2 and 10.1 for TypeScript, and 9.5 and 5.8 for Python. Python gains more because its runtime's start and its load were the longer ones: 3.7 seconds together, against 2.1 for TypeScript. The runtimes' own lines give both stages.

| From the runtimes' lines, median, in ms | Second fix | Third fix |
|---|---:|---:|
| TypeScript: the runtime's start | 903 | 111 |
| TypeScript: the code's load | 1,203 | 138 |
| Python: the runtime's start | 2,401 | 256 |
| Python: the code's load | 1,302 | 136 |

{{ <figure file="server-third-fix.svg" caption="Each dot is one cold start on the server, placed at the backend's count, 20 in each row. The triangle under a row marks its median. The gray rows ran with the second fix and the dark rows with the third. Two Python calls of the second fix took over 32 seconds and are drawn past the end of the axis." /> }}

The rest of the fix behaved on the server as it had on the laptop. Between the install and the end of the run the backend lowered the CPU of 88 pods, and found none left on a whole CPU past its time. TypeScript's first call ran for 3 ms at the median, where it had run for 101 with the first fix and 50 with the second. Calls without an answer had happened on the server too: with the first two fixes, 3 of the 99 calls that came right after a cold start hung. With the third fix and its new connection, none of 40 did.

Two results are less good. The slow starts stayed slow: the 95th percentile is 17.5 seconds for TypeScript and 10.7 for Python. The backend's count of the stages shows that the runtime's start and the code's load now take under half a second together, and that "placed" took 5.0 and 4.1 seconds on average. And a delay appeared that we had not seen before. In 9 of the 40 cold starts, between half a second and 4 seconds passed after the code was loaded and before the call reached it. With the first two fixes that step took under 10 ms in 95 starts of 99. The likely cause is the repair described above. A connection that is not made within a second is given up, and the backend then waits for Kubernetes to mark the pod ready. Under gVisor a pod has its address a moment before its network answers, so a pod whose code is loaded within half a second can be called too early. The change against it reached the server on 25 December: the backend now tries such a pod again on a new connection, as it does when a connection is refused. In the measure of that night the wait was over half a second in 4 of 132 cold starts, and the backend gave up no starting pod. We have not found what held those 4.

On the server a cold start now takes 3.2 seconds for TypeScript and 3.0 for Python at the median, where it took 8.9 and 8.1 before the first fix. Most of what is left is "placed".

## What we tried and did not keep

Two ideas were measured and dropped, and a third was dropped before any code was written.

The first was gVisor's own settings. Four of them looked able to shorten a start.

| Setting | What it changes |
|---|---|
| Exclusive file access | The sandbox caches the pod's files as its own and does not see a change made from outside |
| Root overlay in memory | What a program writes to the root file system is kept in memory. gVisor's default keeps it in a file |
| No root overlay | Such a write goes through to the server's file system |
| The KVM platform | gVisor has two ways to catch what a function asks of the kernel. KVM uses the processor's virtualisation features. FF uses the other one, systrap |

A script gave each setting a sandbox of its own beside FF's and ran the benchmark under each. It timed a start from the call's arrival to the moment the code is loaded.

```bash
hack/spikes/gvisor-start/run.sh
```

The first run had 5 cold starts for each setting, and one result stood out: with KVM, the Python function's code was loaded 1,042 ms sooner. We ran it again with 20 cold starts for each setting. The gain was 363 ms, and KVM made the TypeScript function's code load 258 ms slower. Then we ran it with a whole CPU in place of a tenth, 10 starts for each setting. The gain was 22 ms.

{{ <figure file="kvm-gain.svg" caption="How much sooner the Python function's code was loaded with gVisor's KVM platform than with FF's setting, at the median of each run." /> }}

On a tenth of a CPU, a start changes a lot from one to the next. In the run of 20, FF's own setting took 6,329 ms at the median over its first ten TypeScript starts and 6,795 ms over its last ten, with nothing changed between them. A gain seen in 5 starts can be chance.

So the script gives each difference with a range. It draws again and again from the starts it measured and reports where 90% of the differences fall. A range that includes zero means the difference may be chance. For KVM and Python on a whole CPU, the range goes from 95 ms faster to 132 ms slower.

We judged the four settings on a whole CPU, because the third fix starts every pod on one. There none of them made a start 100 ms shorter, for TypeScript or for Python. The differences went from 86 ms faster to 129 ms slower, and every range included zero. None stayed.

Three of them had a price as well. With exclusive file access, a pod would not see a certificate that Kubernetes renews inside it. gVisor's guide recommends systrap inside a virtual machine, and our server is one. Without the overlay, a write to the root file system would reach the server's files. FF mounts that file system read-only, so it should not matter, and with nothing gained there was no reason to find out.

The second idea was Node.js's compile cache. Node.js can save the compiled form of JavaScript files, so that a later start does not compile them again. We built this cache for the runtime's own code, 8 files, and started the runtime 12 times with it and 12 times without, in turn. On a tenth of a CPU the runtime was listening 154 ms sooner. On a whole CPU it was listening after 50 ms without the cache and 51 with it. We did not keep it.

Since these two experiments we measure a change in the conditions it will run in, with enough starts to tell it from chance.

The third idea was judged that way before it was built. The plan had a task to shorten the Python runtime's own start, for example by loading some of its modules later. We would have kept a change that saved 100 ms. With the third fix the Python runtime starts in 130 ms and loads the function in 73. The Python interpreter alone needs 32 to 36 ms to start, measured outside the sandbox. So at most 98 ms of the start are the runtime's own code, and no change to that code could save 100. We closed the task with nothing changed.

## The two seconds we did not remove

One stage is still about 2 seconds long: "placed". Neither FF's runtime nor the customer's code runs in it. Kubernetes chooses a server for the pod, the sandbox is built, the pod gets its network address, and the function's code is attached. The baseline showed about 2 seconds for it, cut short by Kubernetes' whole seconds. Since the runtime reports its own start, the benchmark times this stage exactly: in the two runs of the early call it took between 2.4 and 2.6 seconds at the median, on a tenth of a CPU.

To learn how much of that is FF's, we started a container with nothing of FF in it: the pause image, a program that comes with Kubernetes and does nothing. No runtime starts in it and no code is attached. We timed it from the request to Kubernetes to the moment the pod was ready, 10 starts each way.

```bash
hack/spikes/start-by-cpu/run.sh
```

{{ <figure file="empty-container.svg" caption="Each dot is one start of a container that runs nothing, placed at the time it took to be ready, 10 in each row. The triangle under a row marks its median. The time includes the start of the two commands that measure it." /> }}

An empty container needs about 2 seconds: 2.5 on a tenth of a CPU inside gVisor and 2.0 on a whole CPU. Without the sandbox it is ready about 0.2 seconds sooner.

Our functions are close to that. With the third fix, "placed" took 1.9 seconds at the median for both functions, and everything after it 0.1 to 0.2 seconds. Nearly all of the wait is now the time Kubernetes needs to start any pod, an empty one included.

On the server this stage is longer. The backend now counts the stages of every cold start, in coarse steps. After the first fix it put "placed" between 2 and 4 seconds for 43 of 64 cold starts, and above 4 seconds for 16. With the third fix it was under 2 seconds for 17 of 40 cold starts, between 2 and 4 for 10, and above 4 for 13, in runs where the server's load was 10.1 and 5.8. In the last measure, at night with a load around 3, it was under 2 seconds for 27 of 40, and above 4 for 4.

These seconds belong to Kubernetes and to the machine. Our plan had counted 1 to 1.5 seconds for this stage, and the baseline corrected it. On the laptop the stage now takes 1.9 seconds, which leaves 0.1 for everything else under a median of 2 seconds, the second half of our target. In the third fix's measure the TypeScript function was 19 ms under it and the Python function 72 ms over.

The two ways around this stage are the ones we set aside at the start: pods kept running, and a pool of pods started in advance.

One more idea was on our list: snapshots. AWS Lambda offers them as [SnapStart](https://docs.aws.amazon.com/lambda/latest/dg/snapstart.html). Once a function's code is loaded, its memory is saved, and a later cold start restores that copy in place of starting the runtime and loading the code. gVisor can save and restore a sandbox in this way. We had planned a week of experiments on it. After the third fix we decided without them, from figures we already had.

A restore replaces three things: the runtime's start, the load of the code and the sandbox's own start. The first two now take 114 ms for TypeScript and 203 ms for Python on the laptop at the median, and 249 and 392 ms on the server. The sandbox's own start is the 0.2 seconds the empty container showed. Together that is 0.3 to 0.6 seconds. The restored function still needs a new pod, and the pod's start is the stage this section is about. If a restore took no time at all, a cold start would still take about 1.7 seconds on the laptop. On the server it would take 2.7 seconds for TypeScript and 2.4 for Python by that afternoon's figures, and about 1.5 and 1.2 by those of a quieter night, which the next section gives. And a restore does take time. [gVisor's own article](https://gvisor.dev/blog/2026/11/12/checkpoint-restore/) gives 71 ms for a sandbox of 2 GiB whose saved copy is already in the server's memory, and 939 ms when it is read from a slow disk.

So the answer is no. Snapshots would add a program of FF's on every server with the right to drive gVisor, and saved copies that hold each function's memory with the secrets in it, for a gain of about half a second at best. We would look at them again if a pod's own start became much shorter, because a restore would then save a larger part of what is left.

## Before and after

On 25 December, with all of this merged, we ran the baseline's five commands again on the laptop: the same functions, the same sizes and the same number of calls. This is the baseline's table with the new figures under the old ones, 20 cold starts of each function at 128 MB inside gVisor.

| The laptop, median of 20, in ms | asked | placed | booted | loaded | seen | Whole wait |
|---|---:|---:|---:|---:|---:|---:|
| TypeScript, before | 5 | 2,035 | 1,412 | 2,651 | 939 | 7,057 |
| TypeScript, after | 4 | 1,864 | 39 | 82 | 1 | 1,994 |
| Python, before | 5 | 1,916 | 2,400 | 898 | 1,188 | 7,045 |
| Python, after | 6 | 1,864 | 130 | 75 | 0 | 2,099 |

{{ <figure file="before-after.svg" animated={true} caption="A cold start of the TypeScript function before the work and after the three fixes, drawn from the medians of 20 starts and played at a third of its speed." /> }}

A cold start went from 7.1 seconds to 2.0 for TypeScript, and from 7.0 to 2.1 for Python. Most of the work went into three stages, "booted", "loaded" and "seen". For TypeScript their medians added up to 5.0 seconds, and to 122 ms now. For Python they added up to 4.5 seconds, and to 205 ms now. In the baseline the line between "placed" and "booted" came from Kubernetes in whole seconds, so the baseline's figures for those two stages are rough. The whole wait is exact in every row.

The 95th percentile is now 2.2 seconds for TypeScript and 2.4 for Python, under the target's 3 seconds. The median is at the target's 2 seconds: 6 ms under it for TypeScript and 99 ms over for Python.

The baseline had other cases too, with 5 calls each, and 15 for the last line.

| The laptop, median, in ms | Before | After |
|---|---:|---:|
| TypeScript at 512 MB | 5,059 | 2,008 |
| Python at 512 MB | 5,062 | 2,069 |
| TypeScript at 1,024 MB | 3,038 | 1,935 |
| Python at 1,024 MB | 3,037 | 2,131 |
| JavaScript with AWS's library for S3 | 12,095 | 2,277 |
| Python with boto3 | an error after 18,124 | 2,544 |
| TypeScript, a version's first call | 10,170 | 2,120 |
| Python, a version's first call | 8,096 | 2,071 |
| TypeScript, three cold starts at once | 9,202 | 3,951 |

The size no longer matters. A function with 1,024 MB started in 3 seconds because its pod had more CPU. Every pod now starts on a whole CPU, and every size starts in about 2 seconds.

The Python function that imports boto3 never started in the baseline. It now answered all 5 calls, in 2.5 seconds at the median. The JavaScript function with the S3 library went from 12.1 seconds to 2.3. Without gVisor the two functions now take 2.1 and 2.0 seconds. For boto3 the sandbox costs about 0.4 seconds: each of its five calls inside gVisor was slower than each of the five outside. For the S3 library, where the sandbox had cost 4 seconds, the difference is now 0.2 seconds, which five calls cannot tell from chance.

A version is a numbered copy of a function's code that does not change afterwards. Its first call also creates the version's own objects in Kubernetes, and it took 10.2 seconds for TypeScript and 8.1 for Python. It now takes 2.1 seconds, like any other cold start.

Three functions called at the same moment waited 9.2 seconds each and now wait 4.0. Their "placed" takes 3.7 seconds, because the laptop's one Kubernetes node starts three pods at once.

The server got all of it on 25 December, and we measured it the same night, through the public API as before.

| The server, the backend's count, in ms | Before | After |
|---|---:|---:|
| TypeScript: median | 8,891 | 1,932 |
| Python: median | 8,056 | 1,810 |
| TypeScript: 95th percentile | 15,107 | 7,334 |
| Python: 95th percentile | 13,093 | 2,770 |

At the median a cold start is 7.0 seconds shorter for TypeScript and 6.2 for Python. A caller at our desk waited 9.4 and 9.3 seconds before, and 2.4 and 2.2 after.

On the server Python meets both halves of the target. TypeScript meets the median and misses the 95th percentile, with 7.3 seconds against 3. Its slow starts spent their time in "placed": 3 of the 20 took more than 4 seconds there. The server was quiet that night, with a load around 3. On the afternoon of the 24th, with a load of 10 and 6, the same two medians were 3.2 and 3.0 seconds. On this server the stage we did not remove moves with everything else that uses the disk.

The other cases ran on the server too. Only the first has a figure from before.

| The server, median, in ms | Before | After |
|---|---:|---:|
| TypeScript, a version's first call | 9,965 | 3,075 |
| Python, a version's first call | | 2,780 |
| TypeScript at 512 MB | | 1,647 |
| Python at 512 MB | | 1,578 |
| TypeScript at 1,024 MB | | 1,824 |
| Python at 1,024 MB | | 1,718 |
| TypeScript, three cold starts at once | | 4,013 |

The two functions at 128 MB and the versions have 20 calls each, the other sizes 10, and the last line 12.

On the server a version's first call is about a second slower than another cold start, where the laptop showed no difference. Before it asks for the pod, the backend reads the version's record, checks its image in the registry and writes the version's objects to Kubernetes. It did this one step after the other, and on this server that took 1.7 seconds on average for TypeScript and 1.0 for Python. The laptop's benchmark skips the first two steps, and its Kubernetes answers faster, which is why it showed no difference.

We then changed the backend so that steps that do not depend on each other run at the same time, and measured a version's first call again in the evening of the same day. The time before the pod is asked went down to 1.3 seconds for TypeScript and 0.7 for Python, about a quarter less. We think most of what is left is three writes to Kubernetes, one after the other, on a server where Kubernetes keeps its data on a slow disk. We have not timed these steps one by one. By the backend's count the wait was 3.1 seconds at the median for TypeScript, about the same as in the night's measure, and 2.2 for Python, against 2.8. The server was busier that evening, with a load between 1 and 11, which makes these waits hard to compare.

One more thing showed on the server only. A call that followed a cold start within a moment sometimes waited a second or more, because on the server a new pod starts getting calls through its Service only a moment after it is ready. Until then the call was refused, and the backend tried it again after a pause. In the night's measure, 10 of the 40 such calls to the TypeScript function took more than 0.9 seconds, and the usual one took 0.2. The backend now sends a call that the Service did not take to the ready pod at once, as it already does for the first call of a cold start. That change reached the server on 26 December, and we ran the same cases again right after. None of the 40 calls took more than 0.9 seconds. Two took 0.6 and 0.8 seconds, and the other 38 took under half a second. Those two did not go through the Service, and we have not found what held them.

## Run it yourself

FF's code is public at [github.com/no-on3/ff](https://github.com/no-on3/ff), with the benchmark and the experiments of this post. The benchmark runs against FF's development cluster, which `docs/getting-started.md` shows how to start on a Linux machine with Docker. The first command gives the "after" rows of the laptop's table, 20 cold starts of each function. The second is the third fix's comparison: on a tenth of a CPU, then with a whole CPU while the pod starts, then on a tenth again.

```bash
hack/k8s/cold-start-benchmark.sh --case inline-ts,inline-python --calls 20
hack/k8s/cold-start-benchmark.sh --case inline-ts,inline-python \
  --calls 20 --start-cpu 0,1000,0
```

Each experiment has a folder in `hack/spikes/`, with the script that ran it and a README that holds its results: `early-call`, `prepared-code`, `start-by-cpu`, `cpu-resize` and `gvisor-start`.
