#!/usr/bin/env node
// A test that tries to break a FIFO queue's order, on the ways of ways.mjs: several senders into a few groups, several
// consumers, some of which stop between a receive and its delete, or have their connection cut in the middle of one.
// What must hold, for each group: a receive gives the first messages not yet deleted, in the order they were sent,
// none left out; no two consumers hold the group at once; a message sent twice is delivered once. Every way must pass,
// but `unlocked`, which must fail. One JSON line for each way.
//   MODULES=<a folder whose node_modules has pg> DATABASE_URL=postgres://… [WAYS=…] [RUN_SECONDS=8] node check.mjs
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { TABLES, TRIGGERS } from './schema.mjs';
import { WAYS } from './ways.mjs';

const require = createRequire(`${process.env.MODULES}/`);
const { Client, Pool } = require('pg');
const SECONDS = Number(process.env.RUN_SECONDS ?? 8);
const SENDERS = 6;
const CONSUMERS = 8;
const GROUPS = 5;
const VISIBILITY = 1;
const SCHEMA = 'spike_queues_fifo_check';
const ways = (process.env.WAYS ?? 'rows,heads,advisory,unlocked').split(',');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const connect = async () => {
  const client = new Client({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${SCHEMA}` });
  client.on('error', () => undefined);
  await client.connect();
  return client;
};

async function check(way) {
  const queue = randomUUID();
  const setUp = await connect();
  await setUp.query('INSERT INTO queues (id) VALUES ($1)', [queue]);
  /** Each group's messages that FF has answered for, by number, and not yet deleted; and who holds it, until when. */
  const groups = new Map(Array.from({ length: GROUPS }, (_, n) => [`g${n}`, { waiting: new Map(), holder: null, last: new Map() }]));
  const broken = [];
  const counts = { sent: 0, repeats: 0, received: 0, deleted: 0, stopped: 0, cut: 0 };
  const until = Date.now() + SECONDS * 1000;

  const sender = async (name) => {
    const client = await connect();
    for (let n = 0; Date.now() < until; n += 1) {
      const entries = Array.from({ length: 1 + Math.floor(Math.random() * 3) }, (_, k) => ({
        group: `g${Math.floor(Math.random() * GROUPS)}`,
        body: JSON.stringify({ sender: name, n: n * 10 + k }),
        deduplicationId: randomUUID(),
      }));
      const kept = await way.send(client, queue, entries);
      if (kept.length !== entries.length) broken.push(`a send kept ${kept.length} of ${entries.length}`);
      counts.sent += kept.length;
      const numbers = new Map(kept.map((row) => [row.message_id, row.n]));
      const sorted = [...numbers.values()].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
      entries.forEach((one, k) => {
        const group = groups.get(one.group);
        // Received already, before this sender heard the answer: nothing to wait for.
        if (!group.seen?.has(sorted[k])) group.waiting.set(sorted[k], { ...one, since: Date.now() });
      });
      if (Math.random() < 0.2) {
        counts.repeats += 1;
        const again = await way.send(client, queue, [entries[0]]);
        if (again.length > 0) broken.push('a repeat was kept');
      }
      await sleep(Math.random() * 8);
    }
    await client.end();
  };

  const consumer = async (name) => {
    let client = await connect();
    let quiet = 0;
    while (Date.now() < until || quiet < 3) {
      const asked = Date.now();
      let messages;
      const cut = Math.random() < 0.03;
      try {
        const receiving = way.receive(client, queue, 10, VISIBILITY);
        // A cut connection refuses it while the cut itself is awaited below: heard there, by the await.
        receiving.catch(() => undefined);
        if (cut) {
          const { processID } = client;
          await sleep(Math.random() * 3);
          await setUp.query('SELECT pg_terminate_backend($1)', [processID]);
          counts.cut += 1;
        }
        messages = await receiving;
      } catch (error) {
        if (!cut) broken.push(`a receive failed: ${error.message}`);
        // What it took, if its commit went through, comes back after the visibility timeout: nobody was told.
        await client.end().catch(() => undefined);
        client = await connect();
        continue;
      }
      if (cut) {
        await client.end().catch(() => undefined);
        client = await connect();
      }
      if (messages.length === 0) {
        quiet += Date.now() >= until ? 1 : 0;
        await sleep(VISIBILITY * 400);
        continue;
      }
      quiet = 0;
      counts.received += messages.length;
      const held = Date.now();
      const byGroup = Map.groupBy(messages, (message) => message.group);
      for (const [id, taken] of byGroup) {
        const group = groups.get(id);
        group.seen ??= new Set();
        if (group.holder && group.holder.until > held + 5) broken.push(`${name} got ${id} while ${group.holder.name} held it for ${group.holder.until - held} ms more`);
        group.holder = { name, until: asked + VISIBILITY * 1000 };
        const numbers = taken.map((message) => BigInt(message.n));
        if (numbers.some((number, k) => k > 0 && number <= numbers[k - 1])) broken.push(`${id} out of order in one receive`);
        const first = numbers[0];
        for (const [number, message] of group.waiting) {
          // Answered for before this receive began, before the last one it gave, and not in it: it was passed over.
          if (message.since < asked - 5 && BigInt(number) < numbers[numbers.length - 1] && !taken.some((one) => one.n === number)) {
            broken.push(`${id}: ${number} left out of a receive that gave ${first} to ${numbers[numbers.length - 1]}`);
          }
        }
        for (const message of taken) {
          group.seen.add(message.n);
          const { sender: from, n } = JSON.parse(message.body);
          if (message.count === 1) {
            if ((group.last.get(from) ?? -1) >= n) broken.push(`${id}: ${from}'s message ${n} after its ${group.last.get(from)}`);
            group.last.set(from, n);
          }
        }
      }
      if (Math.random() < 0.1) {
        // A consumer that stops here: its messages come back to others once their timeout ends.
        counts.stopped += 1;
        await sleep(VISIBILITY * 300);
        continue;
      }
      await sleep(Math.random() * 4);
      for (const [id, taken] of byGroup) {
        const group = groups.get(id);
        if (group.holder?.name === name) group.holder = null;
        for (const message of taken) group.waiting.delete(message.n);
      }
      try {
        await way.delete(client, queue, messages);
        counts.deleted += messages.length;
      } catch (error) {
        broken.push(`a delete failed: ${error.message}`);
      }
    }
    await client.end();
  };

  try {
    await Promise.all([...Array.from({ length: SENDERS }, (_, n) => sender(`s${n}`)), ...Array.from({ length: CONSUMERS }, (_, n) => consumer(`c${n}`))]);
    const { rows } = await setUp.query('SELECT (SELECT count(*) FROM queue_messages WHERE queue_id = $1)::int AS messages, (SELECT count(*) FROM queue_groups WHERE queue_id = $1)::int AS groups', [queue]);
    if (rows[0].messages > 0) broken.push(`${rows[0].messages} messages never delivered`);
    if (rows[0].groups > 0 && way.name === 'rows') {
      // A repeat can leave a group with no message: the next receive that finds it takes its row away.
      const client = await connect();
      await way.receive(client, queue, 10, VISIBILITY);
      await client.end();
      const left = await setUp.query('SELECT count(*)::int AS n FROM queue_groups WHERE queue_id = $1', [queue]);
      if (left.rows[0].n > 0) broken.push(`${left.rows[0].n} groups left with no message`);
    }
  } finally {
    await setUp.end();
  }
  const expected = way.name === 'unlocked' ? broken.length > 0 : broken.length === 0;
  console.log(JSON.stringify({ way: way.name, as_expected: expected, broken: broken.length, first: broken.slice(0, 3), ...counts }));
  return expected;
}

const admin = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
try {
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.query(`CREATE SCHEMA ${SCHEMA}`);
  const client = await connect();
  await client.query(TABLES);
  for (const name of ['slots', 'notify']) await client.query(TRIGGERS[name]);
  await client.end();
  for (const name of ways) if (!(await check(WAYS[name]))) process.exitCode = 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await admin.query(`DROP SCHEMA ${SCHEMA} CASCADE`).catch(() => undefined);
  await admin.end();
}
