# Logs, metrics and traces

FF keeps what your functions did from their first deploy, with nothing to set up: their log lines, each call, its metrics under CloudWatch's names, and the trail of one request across functions.

## Logs

Whatever a function prints (`console.log`, `print`) is its log.

```bash
ff logs hello                            # the newest 100 lines
ff logs hello --follow                   # then each new line as it comes, until Ctrl-C
ff logs hello --since 15m --grep refused # a window, and only the lines with a phrase
ff logs hello --request-id <id>          # one call's lines
```

Each line shows its time and the instance that wrote it. On the Starter plan, logs are kept 14 days.

## Calls

```bash
ff history hello
```

Each call, newest first: its time, its request ID, its trace, its status, how long it took, and how it came (a direct call, its address, a schedule, a queue, a bucket). A failed call shows the first line of its error. Calls are kept 30 days on the Starter plan.

## Metrics

```bash
ff metrics hello                         # the last hour, a row a minute
ff metrics hello --period 3600 --since 2d
ff metrics                               # the whole account
```

A row has the period's invocations, errors, throttles and cold starts, how long the cold starts waited (median and 95th percentile), the duration's median, 95th percentile and maximum, and the instances running. A cold start's wait runs from the call's arrival until its new instance has loaded the code; the last line names the longest of the window. Queues and sites have their own: `ff queues metrics`, `ff sites metrics`.

## Alarms

An alarm watches one metric and tells you when it crosses a line: a function's errors, a dead-letter queue's waiting messages, a database's storage. Set them on the console's Alarms page, and say where they tell you (e-mail, or a webhook) on its Notifications page. They work as CloudWatch's alarms do: a metric, a period, a threshold, and the states `OK`, `ALARM` and `INSUFFICIENT_DATA`.

## Follow one request

Each call belongs to a trace, named as AWS X-Ray names one. When a function's work spreads (an API that queues a job, a worker that reads it, a call that is retried), the trace holds all of it:

```bash
ff history orders-api                              # each call, with its trace in the TRACE column
ff trace 1-6912b0a3-5f1e2d3c4b5a69788796a5b4       # the trace's calls, as a timeline
ff logs --trace 1-6912b0a3-5f1e2d3c4b5a69788796a5b4   # their log lines, across functions
```

A caller names the trace in the `X-Amzn-Trace-Id` header; without it, FF starts a new one. The retries of a call that doesn't wait, its destination, and the queue batch that reads its message stay in the same trace. In the console, a call in a function's history links to its trace.

**A function that calls SQS or Lambda itself** keeps the trace going by sending its own, `_X_AMZN_TRACE_ID` in its environment, in that header. AWS's SDKs do it by themselves on AWS Lambda, not on FF, where two lines do: the `queue-worker` [template](templates.md) has them, for Node.js and for Python.

FF has no X-Ray itself: no segments, no service map.

## Is it me, or FF?

<https://status.dev.ffunc.cloud> shows each part of FF as you meet it (the API, the console, the login, the Lambda, S3, SQS, SNS and SES addresses, functions' addresses, sites), checked every minute, with the last 90 days.
