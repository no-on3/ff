#!/usr/bin/env node
// How fast each way of keeping a FIFO queue's groups is (ways.mjs), on the PostgreSQL given, in a schema of its own that
// it makes and drops. Every measure runs for RUN_SECONDS, not for a count, so that a slow way takes no longer. One JSON
// line for each: {way, triggers, measure, senders|consumers|queues, groups, value, unit, p50, p99}.
//   MODULES=<a folder whose node_modules has pg> DATABASE_URL=postgres://… node bench.mjs
//   WAYS=rows,heads,advisory   SECTIONS=sends,receives,batches,backlog,many,weights,publish
//   TRIGGERS=none|size,notify (today's)|slots,after: `after` wakes the readers once the write has committed, from one
//   connection, the queues written meanwhile together
//   RUN_SECONDS=2  GROUP_COUNTS=1,100,10000  WORKERS=1,4,16  BACKLOG=1000000  MANY=1000000
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { TABLES, TRIGGERS } from './schema.mjs';
import { WAYS } from './ways.mjs';

const require = createRequire(`${process.env.MODULES}/`);
const { Pool } = require('pg');
const list = (name, fallback) => (process.env[name] ?? fallback).split(',').filter(Boolean);
const SECONDS = Number(process.env.RUN_SECONDS ?? 2);
const BACKLOG = Number(process.env.BACKLOG ?? 1_000_000);
const MANY = Number(process.env.MANY ?? 1_000_000);
const WORKERS = list('WORKERS', '1,4,16').map(Number);
const GROUPS = list('GROUP_COUNTS', '1,100,10000').map(Number);
const ways = list('WAYS', 'rows,heads,advisory');
const sections = new Set(list('SECTIONS', 'sends,receives,batches,backlog,many,weights'));
const triggers = list('TRIGGERS', 'size,notify').filter((name) => name !== 'none');
const SCHEMA = 'spike_queues_fifo';

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: Math.max(...WORKERS) + 2, options: `-c search_path=${SCHEMA}` });
pool.on('error', () => undefined);
const round = (value) => (value >= 100 ? Math.round(value) : Number(value.toFixed(2)));
const say = (way, measure, fields) => console.log(JSON.stringify({ way, triggers: triggers.join('+') || 'none', measure, ...fields }));
const BODY = JSON.stringify({ order: 12345, item: 'harissa', quantity: 2, note: 'x'.repeat(200) });

/** Runs `job` again and again on `workers` connections for RUN_SECONDS, or until it answers false; its count and its times. */
async function during(workers, job) {
  const clients = await Promise.all(Array.from({ length: workers }, () => pool.connect()));
  const times = [];
  let done = 0;
  const started = performance.now();
  try {
    await Promise.all(
      clients.map(async (client, worker) => {
        while (performance.now() - started < SECONDS * 1000) {
          const from = performance.now();
          const count = await job(client, worker);
          if (count === false) break;
          times.push(performance.now() - from);
          done += count;
        }
      }),
    );
  } finally {
    clients.forEach((client) => client.release());
  }
  const seconds = (performance.now() - started) / 1000;
  times.sort((a, b) => a - b);
  const at = (share) => round(times[Math.min(times.length - 1, Math.floor(times.length * share))] ?? 0);
  return { value: round(done / seconds), p50: at(0.5), p99: at(0.99) };
}

/** Wakes a queue's readers after its write has committed: one connection, and one statement for all those waiting. */
const waking = { queues: new Set(), busy: false };
async function wake(queues) {
  if (!triggers.includes('after')) return;
  for (const queue of queues) waking.queues.add(queue);
  if (waking.busy) return;
  waking.busy = true;
  while (waking.queues.size > 0) {
    const ids = [...waking.queues];
    waking.queues.clear();
    await pool.query("SELECT pg_notify('spike_queue', id) FROM unnest($1::text[]) AS id", [ids]);
  }
  waking.busy = false;
}

async function emptyQueue() {
  await pool.query('TRUNCATE queue_messages, queue_groups, queue_deduplications');
  await pool.query('TRUNCATE queues CASCADE');
  const queue = randomUUID();
  await pool.query('INSERT INTO queues (id) VALUES ($1)', [queue]);
  return queue;
}

/** Messages put in at once, in turn over the groups, the triggers aside: the queue as it stands before a measure. */
async function fill(way, queue, count, groups, prefix = 'g') {
  const client = await pool.connect();
  try {
    await client.query("SET session_replication_role = 'replica'");
    await client.query(
      `INSERT INTO queue_messages (queue_id, message_id, body, size_bytes, expires_at, message_group_id, deduplication_id, sequence_number)
       SELECT $1, gen_random_uuid(), $2, octet_length($2), now() + interval '4 days', $5 || (n % $4), n::text, nextval('queue_sequence')
         FROM generate_series(1, $3::int) AS n`,
      [queue, BODY, count, groups, prefix],
    );
    await way.fillGroups(client, queue);
    await client.query("SET session_replication_role = 'origin'");
  } finally {
    client.release();
  }
  await pool.query('VACUUM (ANALYZE, PARALLEL 0) queue_messages');
  await pool.query('VACUUM (ANALYZE, PARALLEL 0) queue_groups');
}

const entry = (group) => ({ group: `g${group}`, body: BODY });
const random = (limit) => Math.floor(Math.random() * limit);

const SECTIONS = {
  async sends(way) {
    for (const groups of GROUPS) {
      for (const senders of WORKERS) {
        const queue = await emptyQueue();
        const result = await during(senders, async (client) => {
          await way.send(client, queue, [entry(random(groups))]);
          void wake([queue]);
          return 1;
        });
        say(way.name, 'send one at a time', { senders, groups, unit: 'messages/s', ...result });
      }
    }
  },

  async batches(way) {
    for (const senders of WORKERS) {
      const queue = await emptyQueue();
      const result = await during(senders, async (client) => {
        await way.send(client, queue, Array.from({ length: 10 }, () => entry(random(100))));
        void wake([queue]);
        return 10;
      });
      say(way.name, 'send ten at a time', { senders, groups: 100, unit: 'messages/s', ...result });
    }
  },

  async receives(way) {
    for (const groups of GROUPS) {
      for (const consumers of WORKERS) {
        const queue = await emptyQueue();
        await fill(way, queue, Number(process.env.WAITING ?? 40_000), groups);
        let empty = 0;
        const result = await during(consumers, async (client) => {
          const messages = await way.receive(client, queue, 10, 30);
          if (messages.length === 0) {
            empty += 1;
            // Every group held by another for now, as on one busy group: asked again a moment later, as a long poll is woken.
            await new Promise((resolve) => setTimeout(resolve, 2));
            return 0;
          }
          await way.delete(client, queue, messages);
          return messages.length;
        });
        say(way.name, 'receive ten and delete', { consumers, groups, unit: 'messages/s', ...result, empty });
      }
    }
  },

  /** A million messages wait in one group that a consumer holds: how long another group's message takes to come out. */
  async backlog(way) {
    const queue = await emptyQueue();
    await fill(way, queue, BACKLOG, 1, 'busy');
    const client = await pool.connect();
    try {
      const held = await way.receive(client, queue, 10, 600);
      const result = await during(1, async (one) => {
        await way.send(one, queue, [entry(random(1000))]);
        const messages = await way.receive(one, queue, 10, 30);
        if (messages.length !== 1) throw new Error(`${way.name}: ${messages.length} messages behind the backlog`);
        await way.delete(one, queue, messages);
        return 1;
      });
      say(way.name, `another group's message behind ${BACKLOG} of one group: sent, received, deleted`, { groups: 2, unit: 'messages/s', ...result, held: held.length });
      await way.delete(client, queue, held);
    } finally {
      client.release();
    }
    const busy = await during(4, async (one) => {
      const messages = await way.receive(one, queue, 10, 30);
      if (messages.length > 0) await way.delete(one, queue, messages);
      return messages.length;
    });
    say(way.name, `the one group of ${BACKLOG} itself: receive ten and delete`, { consumers: 4, groups: 1, unit: 'messages/s', ...busy });
  },

  /** As many groups as messages, one each. */
  async many(way) {
    const queue = await emptyQueue();
    await fill(way, queue, MANY, MANY);
    const result = await during(4, async (client) => {
      const messages = await way.receive(client, queue, 10, 30);
      if (messages.length > 0) await way.delete(client, queue, messages);
      return messages.length;
    });
    say(way.name, `${MANY} groups of one message: receive ten and delete`, { consumers: 4, groups: MANY, unit: 'messages/s', ...result });
  },

  /** What a message, a group and a deduplication ID weigh on the disk, their indexes included. */
  async weights(way) {
    const queue = await emptyQueue();
    const rows = 50_000;
    await fill(way, queue, rows, rows);
    await pool.query(
      `INSERT INTO queue_deduplications SELECT queue_id, '', gen_random_uuid()::text, message_id, sequence_number, now() + interval '5 minutes' FROM queue_messages`,
    );
    for (const table of ['queue_messages', 'queue_groups', 'queue_deduplications']) {
      const { rows: sizes } = await pool.query(`SELECT pg_total_relation_size($1::regclass) AS bytes, (SELECT count(*) FROM ${table}) AS rows`, [table]);
      const count = Number(sizes[0].rows);
      say(way.name, `a row of ${table}`, { value: count === 0 ? 0 : Math.round(Number(sizes[0].bytes) / count), unit: 'bytes', note: table === 'queue_messages' ? `a body of ${BODY.length} bytes` : undefined });
    }
  },

  /** A topic's publish as the plan makes it: one transaction that writes one message into each subscribed queue. */
  async publish(way) {
    for (const queues of [1, 10, 100]) {
      await emptyQueue();
      const ids = Array.from({ length: queues }, () => randomUUID());
      await pool.query('INSERT INTO queues (id) SELECT unnest($1::uuid[])', [ids]);
      for (const publishers of [1, 4, 16]) {
        const result = await during(publishers, async (client) => {
          await client.query({
            name: 'publish',
            text: `INSERT INTO queue_messages (queue_id, message_id, body, size_bytes, expires_at)
                   SELECT q, gen_random_uuid(), $2, octet_length($2), now() + interval '4 days' FROM unnest($1::uuid[]) AS q ORDER BY q`,
            values: [ids, BODY],
          });
          void wake(ids);
          return 1;
        });
        say('publish', 'publish to standard queues', { publishers, queues, unit: 'publishes/s', ...result });
      }
    }
  },
};

try {
  const admin = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.query(`CREATE SCHEMA ${SCHEMA}`);
  await pool.query(TABLES);
  for (const name of triggers) if (name !== 'after') await pool.query(TRIGGERS[name]);
  try {
    if (sections.delete('publish')) await SECTIONS.publish();
    for (const way of ways) for (const section of sections) await SECTIONS[section](WAYS[way]);
  } finally {
    while (waking.busy) await new Promise((resolve) => setTimeout(resolve, 10));
    await pool.end();
    await admin.query(`DROP SCHEMA ${SCHEMA} CASCADE`);
    await admin.end();
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
