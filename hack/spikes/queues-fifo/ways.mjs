// The ways a FIFO queue can keep one receiver to a group and a group's order, each over the same tables (schema.mjs):
//   rows      a row for each group that has messages, queue_groups, locked first by every sender and every receiver
//   heads     no table: each group's first message found in the messages' index, and locked; senders take turns on an
//             advisory lock of the group
//   advisory  the same search, and the advisory lock for the receivers too
//   unlocked  heads with no lock at all, which the checker must catch: a check that can't fail proves nothing
// One rule for all, Amazon SQS's as its answers were recorded: a group can be received when its first message is
// visible, and a receive takes its messages in order up to the first that is hidden.
import { randomUUID } from 'node:crypto';

const VISIBLE_AFTER = `now() + make_interval(secs => $3)`;
/** The messages a receive takes of one group: in order, up to the first hidden one. */
const TAKEN = `
  SELECT id FROM (
    SELECT id, bool_and(visible_at <= statement_timestamp()) OVER (ORDER BY sequence_number) AS open
      FROM (SELECT id, visible_at, sequence_number FROM queue_messages
             WHERE queue_id = $1 AND message_group_id = $2 AND sequence_number IS NOT NULL
             ORDER BY sequence_number LIMIT $4) first) ordered
   WHERE open`;
const TAKE = `
  UPDATE queue_messages m
     SET receive_count = m.receive_count + 1, first_received_at = coalesce(m.first_received_at, now()), visible_at = ${VISIBLE_AFTER}
   WHERE m.id IN (${TAKEN})
  RETURNING m.id::text, m.message_group_id AS "group", m.sequence_number::text AS n, m.receive_count AS count, m.body`;
const inOrder = (rows) => rows.sort((a, b) => (BigInt(a.n) < BigInt(b.n) ? -1 : 1));

/** The entries of a send as columns, for unnest. */
function columns(entries) {
  return [
    entries.map((entry) => entry.group),
    entries.map((entry) => entry.deduplicationId ?? randomUUID()),
    entries.map(() => randomUUID()),
    entries.map((entry) => entry.body),
  ];
}

/**
 * One statement, so one round trip: the groups' locks in one order, then a number for each message, in the order
 * given, then the deduplication IDs, then the messages whose ID is new. A number is taken only once its group is held,
 * and the group is held until the commit: inside a group the order of numbers is the order of commits.
 */
const send = (lock) => `
  WITH sent AS (
    SELECT * FROM unnest($2::text[], $3::text[], $4::uuid[], $5::text[]) WITH ORDINALITY AS e (group_id, deduplication_id, message_id, body, place)
  ), held AS MATERIALIZED (${lock}
  ), numbered AS MATERIALIZED (
    SELECT o.*, nextval('queue_sequence') AS n
      FROM (SELECT s.* FROM sent s JOIN held h USING (group_id) ORDER BY s.place) o
  ), fresh AS (
    INSERT INTO queue_deduplications AS d (queue_id, scope, deduplication_id, message_id, sequence_number, ends_at)
    SELECT $1, '', deduplication_id, message_id, n, now() + interval '5 minutes' FROM (SELECT * FROM numbered ORDER BY deduplication_id) o
    ON CONFLICT (queue_id, scope, deduplication_id) DO UPDATE
       SET message_id = EXCLUDED.message_id, sequence_number = EXCLUDED.sequence_number, ends_at = EXCLUDED.ends_at
     WHERE d.ends_at <= now()
    RETURNING message_id
  )
  INSERT INTO queue_messages (queue_id, message_id, body, size_bytes, expires_at, message_group_id, deduplication_id, sequence_number)
  SELECT $1, message_id, body, octet_length(body), now() + interval '4 days', group_id, deduplication_id, n
    FROM numbered WHERE message_id IN (SELECT message_id FROM fresh)
  RETURNING message_id, sequence_number::text AS n`;

const HOLD_ROWS = `
    INSERT INTO queue_groups AS g (queue_id, group_id, free_at)
    SELECT $1, group_id, now() FROM (SELECT DISTINCT group_id FROM sent ORDER BY group_id) o
    ON CONFLICT (queue_id, group_id) DO UPDATE SET group_id = g.group_id
    RETURNING group_id`;
const HOLD_ADVISORY = `
    SELECT group_id, pg_advisory_xact_lock(hashtextextended($1::uuid::text || group_id, 0)) FROM (SELECT DISTINCT group_id FROM sent ORDER BY group_id) o`;
const HOLD_NOTHING = `SELECT DISTINCT group_id FROM sent`;

/** Every group's first message, whatever the groups, read from the index a group at a time; those visible, the longest waiting first. */
const HEADS = `
  WITH RECURSIVE heads AS (
    (SELECT message_group_id, id, visible_at, sequence_number FROM queue_messages
      WHERE queue_id = $1 AND sequence_number IS NOT NULL ORDER BY message_group_id, sequence_number LIMIT 1)
    UNION ALL
    SELECT n.* FROM heads h CROSS JOIN LATERAL (
      SELECT message_group_id, id, visible_at, sequence_number FROM queue_messages
       WHERE queue_id = $1 AND sequence_number IS NOT NULL AND message_group_id > h.message_group_id
       ORDER BY message_group_id, sequence_number LIMIT 1) n
  )
  SELECT message_group_id AS "group", id FROM heads WHERE visible_at <= statement_timestamp() ORDER BY visible_at, sequence_number`;

async function inTransaction(client, work) {
  await client.query('BEGIN');
  try {
    const result = await work();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/** Groups picked one after another until the receive is full; the first alone, as it is often enough. */
async function receiveFrom(client, queue, max, visibility, pick, settle) {
  return inTransaction(client, async () => {
    const taken = [];
    for (const limit of [1, max - 1]) {
      if (taken.length >= max || limit <= 0) break;
      for (const group of await pick(Math.min(limit, max - taken.length))) {
        if (taken.length >= max) break;
        const { rows } = await client.query({ name: 'take', text: TAKE, values: [queue, group, visibility, max - taken.length] });
        taken.push(...inOrder(rows));
        await settle?.(group, rows.length);
      }
    }
    return taken;
  });
}

const DELETE = `DELETE FROM queue_messages m USING unnest($2::bigint[], $3::integer[]) AS r (id, count) WHERE m.id = r.id AND m.queue_id = $1 AND m.receive_count = r.count`;
const receipts = (queue, messages) => [queue, messages.map((message) => message.id), messages.map((message) => message.count)];

const sendWith = (name, lock) => (client, queue, entries) => client.query({ name: `send-${name}`, text: send(lock), values: [queue, ...columns(entries)] }).then((result) => result.rows);

/** The ways without a table of groups: a delete needs no lock, as nothing about the group is written down. */
const withoutTable = (name, lock, pick) => ({
  name,
  send: sendWith(name, lock),
  receive: (client, queue, max, visibility) => receiveFrom(client, queue, max, visibility, (limit) => pick(client, queue, limit)),
  delete: (client, queue, messages) => client.query({ name: 'delete', text: DELETE, values: receipts(queue, messages) }),
  fillGroups: async () => undefined,
});

/** When a group is next free, from its first message; its row goes with its last message. */
const SETTLE = `
  WITH first AS (
    SELECT g.group_id, (SELECT m.visible_at FROM queue_messages m
                         WHERE m.queue_id = $1 AND m.message_group_id = g.group_id AND m.sequence_number IS NOT NULL
                         ORDER BY m.sequence_number LIMIT 1) AS free_at
      FROM unnest($2::text[]) AS g (group_id)
  ), gone AS (
    DELETE FROM queue_groups q USING first f WHERE q.queue_id = $1 AND q.group_id = f.group_id AND f.free_at IS NULL
  )
  UPDATE queue_groups q SET free_at = f.free_at FROM first f WHERE q.queue_id = $1 AND q.group_id = f.group_id AND f.free_at IS NOT NULL`;

export const WAYS = {
  rows: {
    name: 'rows',
    send: sendWith('rows', HOLD_ROWS),
    receive: (client, queue, max, visibility) =>
      receiveFrom(
        client,
        queue,
        max,
        visibility,
        async (limit) => {
          const { rows } = await client.query({
            name: 'pick-rows',
            text: `SELECT group_id FROM queue_groups WHERE queue_id = $1 AND free_at <= statement_timestamp() ORDER BY free_at LIMIT $2 FOR UPDATE SKIP LOCKED`,
            values: [queue, limit],
          });
          return rows.map((row) => row.group_id);
        },
        (group) => client.query({ name: 'settle', text: SETTLE, values: [queue, [group]] }),
      ),
    delete: (client, queue, messages) =>
      inTransaction(client, async () => {
        const groups = [...new Set(messages.map((message) => message.group))].sort();
        await client.query({ name: 'hold', text: `SELECT 1 FROM queue_groups WHERE queue_id = $1 AND group_id = ANY($2::text[]) ORDER BY group_id FOR UPDATE`, values: [queue, groups] });
        await client.query({ name: 'delete', text: DELETE, values: receipts(queue, messages) });
        await client.query({ name: 'settle', text: SETTLE, values: [queue, groups] });
      }),
    fillGroups: (client, queue) =>
      client.query(
        `INSERT INTO queue_groups SELECT queue_id, message_group_id, min(visible_at) FROM queue_messages WHERE queue_id = $1 GROUP BY 1, 2
         ON CONFLICT (queue_id, group_id) DO NOTHING`,
        [queue],
      ),
  },
  heads: withoutTable('heads', HOLD_ADVISORY, async (client, queue, limit) => {
    const { rows } = await client.query({
      name: 'pick-heads',
      text: `SELECT m.message_group_id AS "group" FROM queue_messages m JOIN (${HEADS}) h ON h.id = m.id
              WHERE m.visible_at <= statement_timestamp() ORDER BY m.visible_at, m.sequence_number LIMIT $2 FOR UPDATE OF m SKIP LOCKED`,
      values: [queue, limit],
    });
    return rows.map((row) => row.group);
  }),
  advisory: withoutTable('advisory', HOLD_ADVISORY, async (client, queue, limit) => {
    const { rows } = await client.query({ name: 'pick-advisory', text: `${HEADS} LIMIT $2`, values: [queue, limit + 32] });
    const picked = [];
    for (const row of rows) {
      if (picked.length >= limit) break;
      const held = await client.query({ name: 'try', text: `SELECT pg_try_advisory_xact_lock(hashtextextended($1::uuid::text || $2::text, 0)) AS held`, values: [queue, row.group] });
      if (held.rows[0].held) picked.push(row.group);
    }
    return picked;
  }),
  unlocked: withoutTable('unlocked', HOLD_NOTHING, async (client, queue, limit) => {
    const { rows } = await client.query({ name: 'pick-unlocked', text: `${HEADS} LIMIT $2`, values: [queue, limit] });
    return rows.map((row) => row.group);
  }),
};
