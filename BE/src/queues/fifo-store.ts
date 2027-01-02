import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { afterCommit } from '../database/after-commit';
import { Outgoing, RECEIVED_COLUMNS, Received, ReceivedRow, Sent, Taken, receivedOf, sequenceNumberText, takenOf } from './customer-messages';
import { REMEMBERED_MS, firstKept, forgetEnded } from './deduplication';
import { QueueEvents } from './queue-events';
import { AttemptReceipt } from './queue-receive-attempt.entity';
import { Queue } from './queue.entity';
import { parseQueueArn, queueArn } from './sqs-attributes';
import { Receipt } from './sqs-messages';

/** How many of a group's first messages are looked at together for those to move to the dead-letter queue, once a receive met one. */
const SPENT_LOOK = 100;

/** A group of a queue's messages. */
interface Group {
  queueId: string;
  groupId: string;
}

/** One of a group's first messages, as it stands in its queue. */
export interface First {
  id: string;
  group_id: string;
  receive_count: number;
  source_queue_arn: string | null;
  size_bytes: number;
}

/** A receive that names its attempt, and what it received already, when it goes on behind messages moved to the dead-letter queue. */
export interface Attempt {
  id: string;
  earlier: Received[];
}

const columnsOf = (groups: Group[]): [string[], string[]] => [groups.map(({ queueId }) => queueId), groups.map(({ groupId }) => groupId)];
const groupsOf = (rows: Array<{ queue_id: string; group_id: string }>): Group[] => rows.map((row) => ({ queueId: row.queue_id, groupId: row.group_id }));
/** Each group's messages up to the first that doesn't go. */
function leading(messages: First[], goes: (message: First) => boolean): First[] {
  const stopped = new Set<string>();
  return messages.filter((message) => {
    if (!goes(message)) stopped.add(message.group_id);
    return !stopped.has(message.group_id);
  });
}
const after = (now: Date, ms: number) => new Date(now.getTime() + ms);

/**
 * FIFO queues' messages (ADR 0021), as Amazon SQS keeps them: a group's
 * received in the order they were sent, by one receiver at a time, and a
 * message sent again within five minutes kept once.
 *
 * Each group that has messages has a row in queue_groups, which whoever sends
 * to the group, receives from it, or changes a message of it locks first,
 * until its transaction ends. So a message's number, taken under the lock,
 * says its place in the group, no receiver sees a message while an earlier one
 * is still being written, and no two receivers have one group. What a
 * transaction reads of a group, it reads in a statement of its own after the
 * lock's, whose own reading began before it waited.
 *
 * A group can be received when the first of its messages that remain is
 * visible, and gives its messages in order up to the first hidden one: free_at
 * is that first one's time, worked out again at each write. One that is out of
 * date costs a look and no more: what a receive takes, it reads from the
 * messages.
 *
 * Nothing else writes a FIFO queue's messages, or reads or writes the groups.
 */
@Injectable()
export class FifoStore {
  /**
   * `locked` false leaves out the locks that keep a group to one receiver:
   * for the test of the order that must then fail, as a test that can't fail
   * proves nothing. Nothing else sets it.
   */
  constructor(
    private readonly dataSource: DataSource,
    private readonly events: QueueEvents,
    private readonly locked = true,
  ) {}

  /** Keeps messages in one queue, as `sendToEach` does in several. */
  async send(queue: Queue, messages: Outgoing[], now: Date, manager?: EntityManager): Promise<Sent[]> {
    return (await this.sendToEach([{ queue, messages }], now, manager))[0];
  }

  /**
   * Keeps messages in several queues, each given once, in one statement, in
   * the transaction given: every group's row held, in the one order, before
   * anything is written, so that it never has what one waits for that has a
   * group it waits for; a number for each message in the order given; and each
   * message but those that repeat a deduplication ID of their queue's last
   * five minutes, or an earlier message's here. Answers, for each queue and
   * each of its messages, the ID and the number of the message kept: for a
   * repeat, the first one's.
   */
  async sendToEach(sends: ReadonlyArray<{ queue: Queue; messages: Outgoing[] }>, now: Date, manager: EntityManager = this.dataSource.manager): Promise<Sent[][]> {
    const messages = sends.flatMap((send) => send.messages.map((message) => ({ ...message, queue: send.queue })));
    if (messages.length === 0) return sends.map(() => []);
    for (const { queue, messageGroupId, deduplicationId } of messages) {
      if (messageGroupId === undefined || deduplicationId === undefined) throw new Error(`A message to the FIFO queue ${queue.name} has no group or no deduplication ID`);
    }
    const queues = sends.map(({ queue }) => queue);
    const rows = await manager.query<Array<{ message_id: string; sequence_number: string }>>(
      `WITH "sent" AS (
         SELECT e.*, CASE WHEN q."by_group" THEN e."group_id" ELSE '' END AS "scope", q."visible_at", q."expires_at"
           FROM unnest($1::uuid[], $2::text[], $3::text[], $4::uuid[], $5::text[], $6::text[], $7::integer[])
                WITH ORDINALITY AS e("queue_id", "group_id", "deduplication_id", "message_id", "body", "attributes", "size_bytes", "place")
           JOIN unnest($8::uuid[], $9::boolean[], $10::timestamptz[], $11::timestamptz[]) AS q("queue_id", "by_group", "visible_at", "expires_at") USING ("queue_id")),
       "held" AS MATERIALIZED (
         INSERT INTO "queue_groups" AS g ("queue_id", "group_id", "free_at")
         SELECT "queue_id", "group_id", "visible_at" FROM (SELECT DISTINCT "queue_id", "group_id", "visible_at" FROM "sent" ORDER BY "queue_id", "group_id") o
         ON CONFLICT ("queue_id", "group_id") DO UPDATE SET "group_id" = g."group_id"
         RETURNING "queue_id", "group_id"),
       "numbered" AS MATERIALIZED (
         SELECT o.*, nextval('queue_message_numbers') AS "sequence_number"
           FROM (SELECT s.* FROM "sent" s JOIN "held" h USING ("queue_id", "group_id") ORDER BY s."place") o),
       "remembered" AS (
         INSERT INTO "queue_deduplications" AS d ("queue_id", "scope", "deduplication_id", "message_id", "sequence_number", "ends_at")
         SELECT DISTINCT ON ("queue_id", "scope", "deduplication_id") "queue_id", "scope", "deduplication_id", "message_id", "sequence_number", $13::timestamptz
           FROM "numbered" ORDER BY "queue_id", "scope", "deduplication_id", "place"
         ON CONFLICT ("queue_id", "scope", "deduplication_id") ${firstKept('$12')}
         RETURNING "queue_id", "scope", "deduplication_id", "message_id", "sequence_number"),
       "kept" AS (
         INSERT INTO "queue_messages" ("queue_id", "message_group_id", "deduplication_id", "message_id", "body", "attributes", "size_bytes", "sequence_number", "sent_at", "visible_at", "expires_at")
         SELECT n."queue_id", n."group_id", n."deduplication_id", n."message_id", n."body", n."attributes"::jsonb, n."size_bytes", n."sequence_number", $12::timestamptz, n."visible_at", n."expires_at"
           FROM "numbered" n JOIN "remembered" r ON r."queue_id" = n."queue_id" AND r."message_id" = n."message_id")
       SELECT r."message_id", r."sequence_number"
         FROM "numbered" n JOIN "remembered" r USING ("queue_id", "scope", "deduplication_id") ORDER BY n."place"`,
      [
        messages.map(({ queue }) => queue.id),
        messages.map(({ messageGroupId }) => messageGroupId),
        messages.map(({ deduplicationId }) => deduplicationId),
        messages.map(({ messageId }) => messageId),
        messages.map(({ body }) => body),
        messages.map(({ meta }) => JSON.stringify(meta)),
        messages.map(({ sizeBytes }) => sizeBytes),
        queues.map(({ id }) => id),
        queues.map(({ deduplicationScope }) => deduplicationScope === 'messageGroup'),
        // SQS takes no delay of one message's on a FIFO queue: each waits for the queue's.
        queues.map(({ delaySeconds }) => after(now, delaySeconds * 1000)),
        queues.map(({ messageRetentionSeconds }) => after(now, messageRetentionSeconds * 1000)),
        now,
        after(now, REMEMBERED_MS),
      ],
    );
    const sent = rows.map((row, place) => ({
      messageId: row.message_id,
      sequenceNumber: sequenceNumberText(row.sequence_number),
      repeated: row.message_id !== messages[place].messageId,
    }));
    const came = new Set(messages.filter((_, place) => !sent[place].repeated).map(({ queue }) => queue.id));
    if (came.size > 0) afterCommit(manager, () => came.forEach((queueId) => this.events.messageCame(queueId)));
    let from = 0;
    return sends.map((send) => sent.slice(from, (from += send.messages.length)));
  }

  /**
   * Up to `max` messages, of the group that has been free the longest first:
   * as many of it as there are before the next group's, each hidden for
   * `visibility` seconds and its receive counted. Stops in a group at a
   * message received `allowed` times already, which it leaves as it is and
   * names. Asked again under the ID of an attempt whose messages are as
   * that attempt left them, it answers them again, hidden from now.
   */
  async take(queue: Queue, max: number, visibility: number, now: Date, allowed: number | null, attempt?: Attempt): Promise<Taken> {
    const taken: Taken = { received: [], spent: [] };
    if (max <= 0) return taken;
    return this.dataSource.transaction(async (manager) => {
      if (attempt && attempt.earlier.length === 0) {
        const again = await this.receivedBefore(manager, queue, attempt.id, visibility, now);
        if (again) return { received: again, spent: [] };
      }
      const seen: string[] = [];
      // One group first, which is often enough: a group held here and not received from is one that others go without.
      for (let most = 1; taken.received.length < max; most = max - taken.received.length) {
        const groups = await this.freeGroups(manager, queue, most, seen, now);
        if (groups.length === 0) break;
        const { received, spent } = await this.takeFrom(manager, queue, groups, max - taken.received.length, visibility, now, allowed);
        await this.settle(manager, groups.map((groupId) => ({ queueId: queue.id, groupId })), now);
        taken.received.push(...received);
        taken.spent.push(...spent);
        if (groups.length < most) break;
        // With no visibility timeout its messages can be received again at once, but not by this receive.
        seen.push(...groups);
      }
      if (attempt && taken.received.length > 0) await this.remember(manager, queue, attempt.id, [...attempt.earlier, ...taken.received], visibility, now);
      return taken;
    });
  }

  /** The groups free by now, the longest free first, held unless said otherwise: one that another holds is skipped. */
  private async freeGroups(manager: EntityManager, queue: Queue, most: number, seen: string[], now: Date, held = true): Promise<string[]> {
    const rows = await manager.query<Array<{ group_id: string }>>(
      `SELECT "group_id" FROM "queue_groups" WHERE "queue_id" = $1 AND "free_at" <= $2 AND "group_id" <> ALL($3::text[])
        ORDER BY "free_at" LIMIT $4 ${held && this.locked ? 'FOR UPDATE SKIP LOCKED' : ''}`,
      [queue.id, now, seen, most],
    );
    return rows.map((row) => row.group_id);
  }

  /** The held groups' messages, each group's in order up to the first hidden or spent one, received. */
  private async takeFrom(manager: EntityManager, queue: Queue, groups: string[], max: number, visibility: number, now: Date, allowed: number | null): Promise<Taken> {
    return takenOf(
      await manager.query(
        `WITH "first" AS MATERIALIZED (
           SELECT * FROM (
             SELECT m."id", m."sequence_number", g."place",
                    bool_and(m."visible_at" <= $3) OVER "so_far" AS "visible",
                    bool_and($6::integer IS NULL OR m."receive_count" < $6) OVER "so_far" AS "allowed"
               FROM unnest($2::text[]) WITH ORDINALITY AS g("group_id", "place")
               CROSS JOIN LATERAL (
                 SELECT "id", "sequence_number", "visible_at", "receive_count" FROM "queue_messages"
                  WHERE "queue_id" = $1 AND "message_group_id" = g."group_id" AND "sequence_number" IS NOT NULL AND "expires_at" > $3
                  ORDER BY "sequence_number" LIMIT $4) m
             WINDOW "so_far" AS (PARTITION BY g."place" ORDER BY m."sequence_number")) o
            WHERE "visible" ORDER BY "place", "sequence_number" LIMIT $4),
         "received" AS (
           UPDATE "queue_messages" m
              SET "receive_count" = m."receive_count" + 1,
                  "first_received_at" = coalesce(m."first_received_at", $3),
                  "visible_at" = $3::timestamptz + make_interval(secs => $5)
             FROM "first" f
            WHERE m."id" = f."id" AND f."allowed"
           RETURNING ${RECEIVED_COLUMNS})
         SELECT r.*, f."id"
           FROM "first" f LEFT JOIN "received" r ON r."id" = f."id"
          ORDER BY f."place", f."sequence_number"`,
        [queue.id, groups, now, max, visibility, allowed],
      ),
    );
  }

  /**
   * What the attempt of that ID received in the last five minutes, hidden
   * again from now under the same receipts; nothing when there was none, or
   * when one of its messages was deleted, received again or hidden for another
   * time since. Two receives under one ID take turns, so that the second finds
   * what the first did.
   */
  private async receivedBefore(manager: EntityManager, queue: Queue, attemptId: string, visibility: number, now: Date): Promise<Received[] | undefined> {
    await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${queue.id}:${attemptId}`]);
    const [attempt] = await manager.query<Array<{ receipts: AttemptReceipt[]; hidden_until: Date }>>(
      `SELECT "receipts", "hidden_until" FROM "queue_receive_attempts" WHERE "queue_id" = $1 AND "attempt_id" = $2 AND "ends_at" > $3 AND "hidden_until" > $3`,
      [queue.id, attemptId, now],
    );
    if (!attempt) return undefined;
    const ids = attempt.receipts.map(({ id }) => id);
    const held = await this.holdGroupsOf(manager, queue, ids);
    const hiddenUntil = after(now, visibility * 1000);
    const [rows] = await manager.query<[ReceivedRow[], number]>(
      `WITH "same" AS MATERIALIZED (
         SELECT m."id" FROM "queue_messages" m JOIN unnest($2::bigint[], $3::integer[]) AS r("id", "receive_count") USING ("id", "receive_count")
          WHERE m."queue_id" = $1 AND m."visible_at" = $4)
       UPDATE "queue_messages" m SET "visible_at" = $5
         FROM "same" s WHERE m."id" = s."id" AND (SELECT count(*) FROM "same") = cardinality($2::bigint[])
       RETURNING ${RECEIVED_COLUMNS}`,
      [queue.id, ids, attempt.receipts.map(({ receiveCount }) => receiveCount), attempt.hidden_until, hiddenUntil],
    );
    if (rows.length === 0) return undefined;
    await manager.query(`UPDATE "queue_receive_attempts" SET "hidden_until" = $3 WHERE "queue_id" = $1 AND "attempt_id" = $2`, [queue.id, attemptId, hiddenUntil]);
    await this.settle(manager, held, now);
    return rows.map(receivedOf).sort((one, other) => ids.indexOf(one.id) - ids.indexOf(other.id));
  }

  private async remember(manager: EntityManager, queue: Queue, attemptId: string, received: Received[], visibility: number, now: Date): Promise<void> {
    const receipts: AttemptReceipt[] = received.map(({ id, receiveCount }) => ({ id, receiveCount }));
    await manager.query(
      `INSERT INTO "queue_receive_attempts" ("queue_id", "attempt_id", "receipts", "hidden_until", "ends_at") VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT ("queue_id", "attempt_id") DO UPDATE
          SET "receipts" = EXCLUDED."receipts", "hidden_until" = EXCLUDED."hidden_until", "ends_at" = EXCLUDED."ends_at"`,
      [queue.id, attemptId, JSON.stringify(receipts), after(now, visibility * 1000), after(now, REMEMBERED_MS)],
    );
  }

  /**
   * These messages' groups' first ones, those spent, moved to the dead-letter
   * queue as its groups' last ones, whose order is the one they came in; each
   * group of the queue goes on behind them. A message moved keeps its ID, its
   * group, where it came from and its receives there.
   */
  async moveToDeadLetters(queue: Queue, deadLetterQueue: Queue, spent: string[], now: Date): Promise<void> {
    const allowed = queue.redrivePolicy?.maxReceiveCount ?? Infinity;
    const { region } = parseQueueArn(queue.redrivePolicy?.deadLetterTargetArn ?? '') ?? { region: '' };
    await this.dataSource.transaction(async (manager) => {
      const rows = await manager.query<Array<{ group_id: string }>>(
        `SELECT DISTINCT "message_group_id" AS "group_id" FROM "queue_messages" WHERE "id" = ANY($1::bigint[]) AND "queue_id" = $2`,
        [spent, queue.id],
      );
      if (rows.length === 0) return;
      const names = rows.map((row) => row.group_id);
      const groups = [queue, deadLetterQueue].flatMap(({ id }) => names.map((groupId) => ({ queueId: id, groupId })));
      await this.holdOrMake(manager, groups, now);
      const moving = leading(await this.firstsOf(manager, queue, names, SPENT_LOOK, now), (message) => message.receive_count >= allowed);
      await this.append(manager, moving.map(({ id }) => ({ id, messageId: null, to: deadLetterQueue })), now, queueArn(region, queue.accountId, queue.name));
      await this.settle(manager, groups, now);
    });
  }

  /**
   * Sends up to `most` messages of a dead-letter queue back, in the
   * transaction given, for a move of its messages (QueueMoveTasks): of each
   * group the first ones, in their order, up to one that is hidden or that
   * `destinationsOf` names no queue for, as the last ones of that group where
   * they go. Each is a new message there, under an ID of its own. Answers those
   * sent, and whether there was none to send.
   */
  async sendBack(
    manager: EntityManager,
    queue: Queue,
    most: number,
    now: Date,
    destinationsOf: (waiting: First[]) => Promise<{ going: Array<First & { to: Queue }>; failure?: string }>,
  ): Promise<{ none: boolean; going: Array<First & { to: Queue }>; failure?: string }> {
    // Read before anything is held: where the messages go says which groups to hold, and each transaction that holds
    // several takes them in one order.
    const names = await this.freeGroups(manager, queue, most, [], now, false);
    if (names.length === 0) return { none: true, going: [] };
    const each = Math.ceil(most / names.length);
    const waiting = (await this.firstsOf(manager, queue, names, each, now)).slice(0, most);
    const { going, failure } = await destinationsOf(waiting);
    const groups = [...names.map((groupId) => ({ queueId: queue.id, groupId })), ...going.map(({ group_id: groupId, to }) => ({ queueId: to.id, groupId }))];
    await this.holdOrMake(manager, groups, now);
    // Some may have been received or deleted before the groups were held: what comes after one received waits for it.
    const found = new Map(going.map((message) => [message.id, message]));
    const sent = leading(await this.firstsOf(manager, queue, names, each, now), ({ id }) => found.has(id)).map(({ id }) => found.get(id)!);
    await this.append(manager, sent.map(({ id, to }) => ({ id, messageId: randomUUID(), to })), now, null);
    await this.settle(manager, groups, now);
    return { none: waiting.length === 0, going: sent, failure };
  }

  /** The groups' first messages as they stand, group after group, each group's in order up to its first hidden one, `each` at most. */
  private firstsOf(manager: EntityManager, queue: Queue, groups: string[], each: number, now: Date): Promise<First[]> {
    return manager.query<First[]>(
      `SELECT "id", "group_id", "receive_count", "source_queue_arn", "size_bytes" FROM (
         SELECT m.*, g."group_id", g."place", bool_and(m."visible_at" <= $3) OVER (PARTITION BY g."place" ORDER BY m."sequence_number") AS "visible"
           FROM unnest($2::text[]) WITH ORDINALITY AS g("group_id", "place")
           CROSS JOIN LATERAL (
             SELECT "id", "sequence_number", "visible_at", "receive_count", "source_queue_arn", "size_bytes" FROM "queue_messages"
              WHERE "queue_id" = $1 AND "message_group_id" = g."group_id" AND "sequence_number" IS NOT NULL AND "expires_at" > $3
              ORDER BY "sequence_number" LIMIT $4) m) o
        WHERE "visible" ORDER BY "place", "sequence_number"`,
      [queue.id, groups, now, each],
    );
  }

  /**
   * Moves the messages to other queues, in the order given, as the last ones
   * of their groups there, which are held. Each can be received at once, its
   * time of arrival, its retention and its receives starting again, and its
   * deduplication ID is its own ID from now: a new one when one is given.
   * `from` is the queue it leaves as a dead letter; null when it is none.
   */
  private async append(manager: EntityManager, messages: Array<{ id: string; messageId: string | null; to: Queue }>, now: Date, from: string | null): Promise<void> {
    if (messages.length === 0) return;
    await manager.query(
      `WITH "moving" AS MATERIALIZED (
         SELECT o.*, nextval('queue_message_numbers') AS "sequence_number"
           FROM (SELECT * FROM unnest($1::bigint[], $2::uuid[], $3::uuid[], $4::integer[]) WITH ORDINALITY AS d("id", "message_id", "queue_id", "retention", "place") ORDER BY "place") o)
       UPDATE "queue_messages" m
          SET "queue_id" = d."queue_id", "sequence_number" = d."sequence_number",
              "message_id" = coalesce(d."message_id", m."message_id"), "deduplication_id" = coalesce(d."message_id", m."message_id")::text,
              "receive_count" = 0, "first_received_at" = NULL, "sent_at" = $5, "visible_at" = $5, "expires_at" = $5::timestamptz + make_interval(secs => d."retention"),
              "source_queue_arn" = $6::text, "earlier_receives" = CASE WHEN $6::text IS NULL THEN 0 ELSE m."earlier_receives" + m."receive_count" END
         FROM "moving" d WHERE m."id" = d."id"`,
      [messages.map(({ id }) => id), messages.map(({ messageId }) => messageId), messages.map(({ to }) => to.id), messages.map(({ to }) => to.messageRetentionSeconds), now, from],
    );
  }

  /**
   * Deletes the messages these receipts name, each only while its receive has
   * it. Answers the receipts refused, as SQS refuses them on a FIFO queue:
   * those whose visibility timeout has ended, their message received again
   * since, moved to the dead-letter queue, or waiting. One whose message was
   * deleted already is not.
   */
  async delete(queue: Queue, receipts: Receipt[], now: Date): Promise<Receipt[]> {
    return this.dataSource.transaction(async (manager) => {
      const ids = receipts.map(({ id }) => id);
      const held = await this.holdGroupsOf(manager, queue, ids);
      const refused = await manager.query<Array<{ place: string }>>(
        `WITH "asked" AS (SELECT * FROM unnest($2::bigint[], $3::integer[], $4::uuid[]) WITH ORDINALITY AS r("id", "receive_count", "message_id", "place")),
              "deleted" AS (
                DELETE FROM "queue_messages" m USING "asked" r
                 WHERE m."id" = r."id" AND m."queue_id" = $1 AND m."receive_count" = r."receive_count" AND m."message_id" = r."message_id" AND m."visible_at" > $5
                RETURNING m."id")
         SELECT r."place" FROM "asked" r JOIN "queue_messages" m ON m."id" = r."id" AND m."message_id" = r."message_id"
          WHERE m."id" NOT IN (SELECT "id" FROM "deleted")`,
        [queue.id, ids, receipts.map(({ receiveCount }) => receiveCount), receipts.map(({ messageId }) => messageId), now],
      );
      await this.settle(manager, held, now);
      return refused.map(({ place }) => receipts[Number(place) - 1]);
    });
  }

  /** Hides a message received for `timeout` seconds from now, and so what comes after it in its group; false when its receive has it no more. */
  async changeVisibility(queue: Queue, receipt: Receipt, timeout: number, now: Date): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      const held = await this.holdGroupsOf(manager, queue, [receipt.id]);
      const [, count] = await manager.query<[unknown[], number]>(
        `UPDATE "queue_messages" SET "visible_at" = $6 WHERE "id" = $1 AND "queue_id" = $2 AND "receive_count" = $3 AND "message_id" = $4 AND "visible_at" > $5`,
        [receipt.id, queue.id, receipt.receiveCount, receipt.messageId, now, after(now, timeout * 1000)],
      );
      if (count > 0) await this.settle(manager, held, now);
      return count > 0;
    });
  }

  /**
   * Gives back messages received and not looked at: each can be received at
   * once in its place, and its receive isn't counted, so that none goes to the
   * dead-letter queue for the receives of a reader that had no room for it.
   */
  async giveBack(queue: Queue, receipts: Receipt[], now: Date): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const ids = receipts.map(({ id }) => id);
      const held = await this.holdGroupsOf(manager, queue, ids);
      await manager.query(
        `UPDATE "queue_messages" m
            SET "visible_at" = $5, "receive_count" = m."receive_count" - 1, "first_received_at" = CASE WHEN m."receive_count" > 1 THEN m."first_received_at" END
           FROM unnest($2::bigint[], $3::integer[], $4::uuid[]) AS r("id", "receive_count", "message_id")
          WHERE m."id" = r."id" AND m."queue_id" = $1 AND m."receive_count" = r."receive_count" AND m."message_id" = r."message_id" AND m."visible_at" > $5`,
        [queue.id, ids, receipts.map(({ receiveCount }) => receiveCount), receipts.map(({ messageId }) => messageId), now],
      );
      await this.settle(manager, held, now);
    });
  }

  /** Deletes every message of the queue, and forgets the deduplication IDs and the attempts, as SQS's purge does. */
  async purge(queue: Queue): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      // In the order senders take them, each table's rows in their own: the groups, then the IDs, and the messages, whose
      // size is the queue's, last. So a sender under way, to a group made meanwhile, and the purge never wait for each other.
      for (const [table, order] of [
        ['queue_groups', '"group_id"'],
        ['queue_deduplications', '"scope", "deduplication_id"'],
        ['queue_receive_attempts', '"attempt_id"'],
        ['queue_messages', '"id"'],
      ]) {
        await manager.query(`SELECT count(*) FROM (SELECT 1 FROM "${table}" WHERE "queue_id" = $1 ORDER BY ${order} FOR UPDATE) "held"`, [queue.id]);
        await manager.query(`DELETE FROM "${table}" WHERE "queue_id" = $1`, [queue.id]);
      }
    });
  }

  /**
   * Deletes the messages past their expiry by `now`, a batch at a time, each
   * group going on behind them; and the deduplication IDs and the attempts
   * past their five minutes. Returns how many messages.
   */
  async purgeExpired(now = new Date(), batch = 1000): Promise<number> {
    for (const table of ['queue_deduplications', 'queue_receive_attempts'] as const) await forgetEnded(this.dataSource, table, now, batch);
    let deleted = 0;
    for (;;) {
      const count = await this.dataSource.transaction((manager) => this.purgeBatch(manager, now, batch));
      deleted += count;
      if (count === 0) return deleted;
    }
  }

  private async purgeBatch(manager: EntityManager, now: Date, batch: number): Promise<number> {
    const expired = await manager.query<Array<{ id: string; queue_id: string; group_id: string }>>(
      `SELECT "id", "queue_id", "message_group_id" AS "group_id" FROM "queue_messages" WHERE "expires_at" < $1 AND "sequence_number" IS NOT NULL LIMIT $2`,
      [now, batch],
    );
    if (expired.length === 0) return 0;
    const held = await this.hold(manager, groupsOf(expired));
    const [, count] = await manager.query<[unknown[], number]>(`DELETE FROM "queue_messages" WHERE "id" = ANY($1::bigint[]) AND "expires_at" < $2`, [expired.map(({ id }) => id), now]);
    await this.settle(manager, held, now);
    return count;
  }

  /** The groups' rows, this transaction's until it ends, in one order, so that two transactions never wait for each other. A group with no message has none. */
  private async hold(manager: EntityManager, groups: Group[]): Promise<Group[]> {
    return groupsOf(
      await manager.query(
        `SELECT "queue_id", "group_id" FROM "queue_groups" WHERE ("queue_id", "group_id") IN (SELECT * FROM unnest($1::uuid[], $2::text[]))
          ORDER BY "queue_id", "group_id" ${this.locked ? 'FOR UPDATE' : ''}`,
        columnsOf(groups),
      ),
    );
  }

  /** The groups of these messages, held. */
  private async holdGroupsOf(manager: EntityManager, queue: Queue, messageIds: string[]): Promise<Group[]> {
    return groupsOf(
      await manager.query(
        `SELECT "queue_id", "group_id" FROM "queue_groups"
          WHERE "queue_id" = $1 AND "group_id" IN (SELECT "message_group_id" FROM "queue_messages" WHERE "id" = ANY($2::bigint[]) AND "queue_id" = $1)
          ORDER BY "group_id" ${this.locked ? 'FOR UPDATE' : ''}`,
        [queue.id, messageIds],
      ),
    );
  }

  /** The groups' rows held as hold() does, made for those that have none: for messages about to come. settle() drops one that none came to. */
  private async holdOrMake(manager: EntityManager, groups: Group[], now: Date): Promise<void> {
    await manager.query(
      `INSERT INTO "queue_groups" AS g ("queue_id", "group_id", "free_at")
       SELECT "queue_id", "group_id", $3::timestamptz FROM (SELECT DISTINCT * FROM unnest($1::uuid[], $2::text[]) AS a("queue_id", "group_id") ORDER BY 1, 2) o
       ON CONFLICT ("queue_id", "group_id") DO UPDATE SET "group_id" = g."group_id"`,
      [...columnsOf(groups), now],
    );
  }

  /**
   * When each group held is next free: as the first of its messages that
   * remain is visible. The row of a group with none goes. The readers of a
   * queue with a group free by now are told, once the transaction has
   * committed.
   */
  private async settle(manager: EntityManager, groups: Group[], now: Date): Promise<void> {
    if (groups.length === 0) return;
    const [settled] = await manager.query<[Array<{ queue_id: string; free: boolean }>, number]>(
      `WITH "first" AS MATERIALIZED (
         SELECT g."queue_id", g."group_id", (
                  SELECT m."visible_at" FROM "queue_messages" m
                   WHERE m."queue_id" = g."queue_id" AND m."message_group_id" = g."group_id" AND m."sequence_number" IS NOT NULL AND m."expires_at" > $3
                   ORDER BY m."sequence_number" LIMIT 1) AS "free_at"
           FROM unnest($1::uuid[], $2::text[]) AS g("queue_id", "group_id")),
       "gone" AS (
         DELETE FROM "queue_groups" g USING "first" f WHERE g."queue_id" = f."queue_id" AND g."group_id" = f."group_id" AND f."free_at" IS NULL)
       UPDATE "queue_groups" g SET "free_at" = f."free_at"
         FROM "first" f WHERE g."queue_id" = f."queue_id" AND g."group_id" = f."group_id" AND f."free_at" IS NOT NULL
       RETURNING g."queue_id", g."free_at" <= $3 AS "free"`,
      [...columnsOf(groups), now],
    );
    const free = new Set(settled.filter((group) => group.free).map((group) => group.queue_id));
    if (free.size > 0) afterCommit(manager, () => free.forEach((queueId) => this.events.messageCame(queueId)));
  }
}
