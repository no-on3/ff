# Caches

FF gives your account Valkey caches, **as Amazon ElastiCache** does: a Valkey server of its own for each cache, over TLS, with a password. Redis and Valkey clients reach it as they are.

| | FF | Amazon ElastiCache |
|---|---|---|
| Engine | Valkey 9.1, one process for each cache | Valkey or Redis OSS |
| Address | `rediss://default:<password>@<host>:<port>`, shown once; FF keeps no copy | The cluster's, inside its VPC |
| Memory on the beta | One cache of 64 MB. Past it, the keys used least recently go | The node type's |
| On disk | Nothing: a cache that restarts comes back empty | Snapshots, if you choose |
| Commands | All, but those that would change the server (`CONFIG`, `DEBUG`, `MODULE`, `ACL`, `SAVE`, `SHUTDOWN`…) | Nearly the same |
| Billing | As an ElastiCache node: its memory per GB-hour, in dinars; no free tier | The node, by the hour |

## Make one

```bash
ff caches create sessions --secret-for orders-api
# sessions made: its address, shown this once
# rediss://default:Hq7v…@<host>:6400
# REDIS_URL set on orders-api
```

`--secret-for` gives the address to a function, as the secret `REDIS_URL`, as `ff db create` does for a database. A lost password is replaced:

```bash
ff caches password sessions --secret-for orders-api
```

## Use it from a function

```js
import { createClient } from 'redis';
const cache = createClient({ url: process.env.REDIS_URL });
const ready = cache.connect();

export const handler = async (event) => {
  await ready;
  const seen = await cache.incr(`seen:${event.id}`);
  return { seen };
};
```

```python
import os, redis
cache = redis.from_url(os.environ["REDIS_URL"])

def lambda_handler(event, context):
    return {"seen": cache.incr(f"seen:{event['id']}")}
```

A function always reaches its account's caches, whatever the account's internet access.

> [!NOTE]
> **On the beta server**, a cache answers your functions only, not your own machine.

## Its life

- **What it holds:** `ff caches get sessions`, or the console's Caches page: the memory its keys use, its connections.
- **Metrics and alarms:** as CloudWatch's for ElastiCache: memory used, connections, hits, misses and evictions, a point an hour.
- **Delete it:** `ff caches delete sessions`, after asking, with its keys.

A cache is billed for each hour it exists, with no free tier: delete the ones you only tried.

## Moving to ElastiCache

An ElastiCache for Valkey cache over TLS, its address in your functions' environment. The keys aren't copied: it is a cache, and your app fills it again. See [Moving to AWS](moving-to-aws.md).
