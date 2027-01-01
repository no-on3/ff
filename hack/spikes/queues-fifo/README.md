# FIFO store spike

The measurements behind [ADR 0021](../../../docs/adr/0021-fifo-queues-and-topics.md)'s first part: how FF's `queue_messages` keeps a FIFO queue's groups in order, and how fast. Two scripts, run on a PostgreSQL 15 of their own, in a container removed with its data:

```bash
MODULES=BE hack/spikes/queues-fifo/run.sh check              # half a minute: tries to break the order
MODULES=BE WAYS=rows hack/spikes/queues-fifo/run.sh bench    # about a minute for one way; its settings are in bench.mjs
```

They need Docker, and Node.js 21 or later with `pg` (`npm install` in `BE`), or an image that has both, as on a server: `NODE_IMAGE=ff-backend:<commit>`.

- **`schema.mjs`:** FF's tables as its migrations make them, with what a FIFO queue adds, and the triggers: the two FF has today, and another way to keep a queue's size.
- **`ways.mjs`:** the ways to keep one receiver to a group: a row for each group (`rows`), each group's first message found in the messages' own index (`heads`), the same with an advisory lock (`advisory`), and no lock at all (`unlocked`).
- **`check.mjs`:** six senders, eight consumers and five groups, while consumers stop between a receive and its delete and connections are cut. For each group: a receive gives the first messages not deleted, in the order sent, none left out; one holder at a time; a message sent twice is delivered once. `unlocked` must fail, and does: a check that can't fail proves nothing.
- **`bench.mjs`:** sends, receives and deletes from 1, 4 and 16 connections over 1, 100 and 10,000 groups; batches of ten; another group's message behind a million of one group; a million groups of one message; what a row weighs; one transaction that writes into 1, 10 and 100 queues, as a topic's publish does.

What was measured, and what it decided, is in the ADR.
