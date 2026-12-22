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
