import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository, SelectQueryBuilder } from 'typeorm';
import { afterCommit } from '../database/after-commit';
import { Outgoing, RECEIVED_COLUMNS, Received, Sent, Taken, takenOf } from './customer-messages';
import { FifoStore } from './fifo-store';
import { QueueEvents } from './queue-events';
import { Queue, QueueKind } from './queue.entity';
import { DEFAULT_SETTINGS, QueueCounts, QueueGroups, QueueSettings, allowsSource, differentSetting, isFifoName, parseQueueArn, queueArn } from './sqs-attributes';
import { SqsError, invalidAttributeValue, overLimit, queueDoesNotExist } from './sqs-error';
import { Receipt } from './sqs-messages';

/** How many of a queue's first messages are looked at together for those to move to its dead-letter queue, once a receive met one. */
const SPENT_LOOK = 1000;

/** How many queues the account's plan allows, by the plan's name; and FIFO ones among them, none unless it says. */
export interface QueueAllowance {
  name: string;
  limit: number;
  fifoLimit?: number;
}

/** A page of the account's queues, by name, and where the next begins. */
export interface QueuePage {
  queues: Queue[];
  nextToken?: string;
}

/**
 * Customers' queues and their messages, as Amazon SQS keeps a standard
 * queue's (ADR 0010): made within the plan's limit, under the account's lock,
 * so that two at once can't both take the last place; each message kept for
 * the queue's retention, hidden for its delay, then for each receive's
 * visibility timeout; a message received more often than the queue's redrive
 * policy allows moved to its dead-letter queue as it would be received. A
 * receipt handle names one receive: an older one deletes nothing. A FIFO
 * queue's messages are FifoStore's, which this one hands each write to.
 */
@Injectable()
export class CustomerQueues {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Queue) private readonly queues: Repository<Queue>,
    private readonly events: QueueEvents,
    private readonly fifo: FifoStore,
  ) {}

  /** The account's queue of that name. */
  find(accountId: string, name: string): Promise<Queue | null> {
    return this.queues.findOneBy({ accountId, name, kind: QueueKind.CUSTOMER });
  }

  /**
   * A queue made with these settings, the rest SQS's defaults; or the queue of
   * that name there is, when it has the same values for the attributes given,
   * as SQS's CreateQueue answers; else QueueNameExists, naming the first that
   * differs. Within the plan's queues, counted under the account's lock.
   * `alongside` makes what goes with a new queue, its tags, in its
   * transaction: its refusal makes none. Answers whether it was made now.
   */
  create(
    accountId: string,
    name: string,
    settings: Partial<QueueSettings>,
    plan: QueueAllowance,
    region: string,
    alongside?: (manager: EntityManager, queue: Queue) => Promise<void>,
  ): Promise<{ queue: Queue; created: boolean }> {
    return this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT 1 FROM "accounts" WHERE "id" = $1 FOR NO KEY UPDATE', [accountId]);
      const existing = await manager.findOneBy(Queue, { accountId, name, kind: QueueKind.CUSTOMER });
      if (existing) {
        const different = differentSetting(existing, settings);
        if (different) {
          throw new SqsError(400, 'QueueNameExists', `A queue already exists with the same name and a different value for attribute ${different}`, 'QueueAlreadyExists');
        }
        return { queue: existing, created: false };
      }
      if (settings.redrivePolicy) await this.checkDeadLetterQueue(manager, accountId, name, settings.redrivePolicy.deadLetterTargetArn, region);
      const count = await manager.countBy(Queue, { accountId, kind: QueueKind.CUSTOMER });
      if (count >= plan.limit) {
        throw overLimit(`The ${plan.name} plan allows ${plan.limit === 1 ? '1 queue' : `${plan.limit} queues`} per account: delete one first.`);
      }
      const fifo = isFifoName(name);
      if (fifo) await this.checkFifoAllowance(manager, accountId, plan);
      const queue = await manager.save(Queue, manager.create(Queue, { accountId, name, kind: QueueKind.CUSTOMER, functionId: null, fifo, ...DEFAULT_SETTINGS, ...settings }));
      await alongside?.(manager, queue);
      return { queue, created: true };
    });
  }

  /** One more FIFO queue within the plan's, which may have none. */
  private async checkFifoAllowance(manager: EntityManager, accountId: string, { name, fifoLimit = 0 }: QueueAllowance): Promise<void> {
    if (fifoLimit === 0) throw overLimit(`The ${name} plan has no FIFO queues.`);
    if ((await manager.countBy(Queue, { accountId, kind: QueueKind.CUSTOMER, fifo: true })) >= fifoLimit) {
      throw overLimit(`The ${name} plan allows ${fifoLimit === 1 ? '1 FIFO queue' : `${fifoLimit} FIFO queues`} per account: delete one first.`);
    }
  }

  /** A redrive policy's dead-letter queue: another queue of the account, there now, which lets this one use it, as SQS checks it. */
  private async checkDeadLetterQueue(manager: EntityManager, accountId: string, name: string, arn: string, region: string): Promise<void> {
    const target = parseQueueArn(arn);
    if (!target || target.region !== region || target.accountId !== accountId) throw invalidAttributeValue('Value for parameter RedrivePolicy is invalid. Reason: Dead letter target does not exist.');
    if (target.name === name) throw invalidAttributeValue("Value for parameter RedrivePolicy is invalid. Reason: A queue can't be its own dead-letter queue.");
    if (isFifoName(target.name) !== isFifoName(name)) throw invalidAttributeValue('Value for parameter RedrivePolicy is invalid. Reason: Dead-letter queue must be same type of queue as the source.');
    const deadLetterQueue = await manager.findOneBy(Queue, { accountId, name: target.name, kind: QueueKind.CUSTOMER });
    if (!deadLetterQueue) throw invalidAttributeValue('Value for parameter RedrivePolicy is invalid. Reason: Dead letter target does not exist.');
    if (!allowsSource(deadLetterQueue.redriveAllowPolicy, queueArn(region, accountId, name))) {
      throw invalidAttributeValue(`Value for parameter RedrivePolicy is invalid. Reason: The RedriveAllowPolicy of ${target.name} doesn't let ${name} use it as its dead-letter queue.`);
    }
  }

  /** The settings given, changed: what isn't given stays, as SQS's SetQueueAttributes. */
  async setAttributes(queue: Queue, settings: Partial<QueueSettings>, region: string): Promise<void> {
    if (Object.keys(settings).length === 0) return;
    if (settings.redrivePolicy) await this.checkDeadLetterQueue(this.dataSource.manager, queue.accountId, queue.name, settings.redrivePolicy.deadLetterTargetArn, region);
    await this.queues.update({ id: queue.id }, settings);
  }

  /** The queue's policy as `change` leaves it, under the queue's lock, so that of two changes at once none is lost. */
  async changePolicy(queue: Queue, change: (policy: string | null) => string | null): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const kept = await manager.findOne(Queue, { where: { id: queue.id }, lock: { mode: 'for_no_key_update' } });
      if (!kept) throw queueDoesNotExist();
      await manager.update(Queue, { id: queue.id }, { policy: change(kept.policy) });
    });
  }

  /** The account's queues by name, those whose name begins with `prefix`, `max` at most, after the page `nextToken` ends. */
  list(accountId: string, prefix: string, max: number, nextToken?: string): Promise<QueuePage> {
    return this.page(accountId, max, nextToken, (queues) => queues.andWhere('starts_with(queue.name, :prefix)', { prefix }));
  }

  /** The queues whose redrive policy names the queue of that ARN as their dead-letter queue, by name and by pages as `list`. */
  sourcesOf(accountId: string, arn: string, max: number, nextToken?: string): Promise<QueuePage> {
    return this.page(accountId, max, nextToken, (queues) => queues.andWhere(`queue.redrivePolicy ->> 'deadLetterTargetArn' = :arn`, { arn }));
  }

  private async page(accountId: string, max: number, nextToken: string | undefined, those: (queues: SelectQueryBuilder<Queue>) => SelectQueryBuilder<Queue>): Promise<QueuePage> {
    const after = nextToken ? Buffer.from(nextToken, 'base64url').toString('utf8') : '';
    const account = this.queues
      .createQueryBuilder('queue')
      .where('queue.accountId = :accountId AND queue.kind = :kind', { accountId, kind: QueueKind.CUSTOMER })
      .andWhere('queue.name > :after', { after });
    const queues = await those(account)
      .orderBy('queue.name', 'ASC')
      .limit(max + 1)
      .getMany();
    const page = queues.slice(0, max);
    return queues.length > max ? { queues: page, nextToken: Buffer.from(page[page.length - 1].name, 'utf8').toString('base64url') } : { queues: page };
  }

  /** Deletes the queue, its messages with it. */
  async delete(queue: Queue): Promise<void> {
    await this.queues.delete({ id: queue.id });
  }

  /** Deletes every message of the queue. */
  async purge(queue: Queue): Promise<void> {
    if (queue.fifo) return this.fifo.purge(queue);
    await this.dataSource.query('DELETE FROM "queue_messages" WHERE "queue_id" = $1', [queue.id]);
  }

  /** What each queue of the account's messages hold together, in bytes, as the plan counts them, by the queue's ID: a queue that never had one has none. */
  async bytesOf(accountId: string): Promise<Map<string, number>> {
    const rows = await this.dataSource.query<Array<{ queue_id: string; bytes: string }>>(
      `SELECT s."queue_id", sum(s."size_bytes") AS "bytes" FROM "queue_sizes" s JOIN "queues" q ON q."id" = s."queue_id"
        WHERE q."account_id" = $1 AND q."kind" = 'customer' GROUP BY s."queue_id"`,
      [accountId],
    );
    return new Map(rows.map((row) => [row.queue_id, Number(row.bytes)]));
  }

  /** Each queue of the account's counts, as counts() gives one's, by the queue's ID: a queue with no message has none. */
  async countsOf(accountId: string, now: Date): Promise<Map<string, QueueCounts>> {
    const rows = await this.dataSource.query<Array<{ queue_id: string; visible: string; not_visible: string; delayed: string }>>(
      `SELECT m."queue_id",
              count(*) FILTER (WHERE m."visible_at" <= $2) AS "visible",
              count(*) FILTER (WHERE m."visible_at" > $2 AND m."receive_count" > 0) AS "not_visible",
              count(*) FILTER (WHERE m."visible_at" > $2 AND m."receive_count" = 0) AS "delayed"
         FROM "queue_messages" m JOIN "queues" q ON q."id" = m."queue_id"
        WHERE q."account_id" = $1 AND q."kind" = 'customer' AND m."expires_at" > $2
        GROUP BY m."queue_id"`,
      [accountId, now],
    );
    return new Map(rows.map((row) => [row.queue_id, { visible: Number(row.visible), notVisible: Number(row.not_visible), delayed: Number(row.delayed) }]));
  }

  /** How many of its messages can be received now, are received and hidden, and wait for their delay, as SQS counts them, roughly. */
  async counts(queue: Queue, now: Date): Promise<QueueCounts> {
    const [row] = await this.dataSource.query<Array<{ visible: string; not_visible: string; delayed: string }>>(
      `SELECT count(*) FILTER (WHERE "visible_at" <= $2) AS "visible",
              count(*) FILTER (WHERE "visible_at" > $2 AND "receive_count" > 0) AS "not_visible",
              count(*) FILTER (WHERE "visible_at" > $2 AND "receive_count" = 0) AS "delayed"
         FROM "queue_messages" WHERE "queue_id" = $1 AND "expires_at" > $2`,
      [queue.id, now],
    );
    return { visible: Number(row.visible), notVisible: Number(row.not_visible), delayed: Number(row.delayed) };
  }

  /** A FIFO queue's groups: how many have messages, and how many have one received and hidden, so that no other receive gets them. */
  async groups(queue: Queue, now: Date): Promise<QueueGroups> {
    const [row] = await this.dataSource.query<Array<{ total: string; in_flight: string }>>(
      `SELECT count(DISTINCT "message_group_id") AS "total",
              count(DISTINCT "message_group_id") FILTER (WHERE "visible_at" > $2 AND "receive_count" > 0) AS "in_flight"
         FROM "queue_messages" WHERE "queue_id" = $1 AND "expires_at" > $2`,
      [queue.id, now],
    );
    return { total: Number(row.total), inFlight: Number(row.in_flight) };
  }

  /** Keeps messages in one queue, as `sendToEach` does in several. */
  async send(queue: Queue, messages: Outgoing[], now: Date, manager?: EntityManager): Promise<Sent[]> {
    return (await this.sendToEach([{ queue, messages }], now, manager))[0];
  }

  /**
   * Keeps messages in several queues, each given once, in the transaction
   * given: each visible after its delay, kept for its queue's retention from
   * now. One statement for the standard queues and one for the FIFO ones, so
   * that a topic's publish costs no more for having many. Their readers are
   * told once that transaction has committed. Answers each queue's messages'
   * IDs, in the order given.
   */
  async sendToEach(sends: ReadonlyArray<{ queue: Queue; messages: Outgoing[] }>, now: Date, manager: EntityManager = this.dataSource.manager): Promise<Sent[][]> {
    const fifo = sends.filter(({ queue }) => queue.fifo);
    await this.sendToStandard(sends.filter(({ queue }) => !queue.fifo), now, manager);
    const inOrder = await this.fifo.sendToEach(fifo, now, manager);
    return sends.map((send) => (send.queue.fifo ? inOrder[fifo.indexOf(send)] : send.messages.map(({ messageId }) => ({ messageId, repeated: false }))));
  }

  private async sendToStandard(sends: ReadonlyArray<{ queue: Queue; messages: Outgoing[] }>, now: Date, manager: EntityManager): Promise<void> {
    const values: unknown[] = [now];
    const rows = sends.flatMap(({ queue, messages }) => {
      const expiresAt = new Date(now.getTime() + queue.messageRetentionSeconds * 1000);
      return messages.map((message) => {
        const at = values.length;
        values.push(
          queue.id,
          message.messageId,
          message.body,
          message.messageGroupId ?? null,
          message.meta,
          message.sizeBytes,
          new Date(now.getTime() + message.delaySeconds * 1000),
          expiresAt,
        );
        return `($${at + 1}::uuid, $${at + 2}::uuid, $${at + 3}, $${at + 4}::varchar, $${at + 5}::jsonb, $${at + 6}::integer, $${at + 7}::timestamptz, $${at + 8}::timestamptz)`;
      });
    });
    if (rows.length === 0) return;
    await manager.query(
      `INSERT INTO "queue_messages" ("queue_id", "message_id", "body", "message_group_id", "attributes", "size_bytes", "visible_at", "expires_at", "sent_at")
       SELECT v.*, $1::timestamptz FROM (VALUES ${rows.join(', ')}) AS v`,
      values,
    );
    afterCommit(manager, () => {
      for (const { queue } of sends) {
        if (queue.kind === QueueKind.SUBSCRIPTION) this.events.deliveryKept();
        else this.events.messageCame(queue.id);
      }
    });
  }

  /**
   * Receives up to `max` messages that can be received now, the one that
   * became visible first first, best effort, each hidden for `visibility`
   * seconds and its receive counted. One received as often as the redrive
   * policy allows is spent: met on the way, it goes to the dead-letter queue,
   * kept there for that queue's retention from when it was sent, and the
   * receive goes on behind it. On a FIFO queue, a receive asked again under
   * the ID of an attempt answers what that attempt did (FifoStore).
   */
  async receive(queue: Queue, max: number, visibility: number, now: Date, attemptId?: string): Promise<Received[]> {
    const received: Received[] = [];
    let allowed = queue.redrivePolicy?.maxReceiveCount ?? null;
    for (;;) {
      const most = max - received.length;
      const taken = queue.fifo
        ? await this.fifo.take(queue, most, visibility, now, allowed, attemptId === undefined ? undefined : { id: attemptId, earlier: received })
        : await this.take(queue, most, visibility, now, allowed);
      received.push(...taken.received);
      if (taken.spent.length === 0) return received;
      const deadLetterQueue = await this.deadLetterQueueOf(queue);
      if (deadLetterQueue && queue.fifo) await this.fifo.moveToDeadLetters(queue, deadLetterQueue, taken.spent, now);
      else if (deadLetterQueue) await this.moveToDeadLetters(queue, deadLetterQueue, now);
      // Its dead-letter queue is gone: its messages are received as often as they come back.
      else allowed = null;
    }
  }

  /**
   * The queue's first `max` visible messages, in one statement that reads
   * those alone, by the index on the queue and when each is visible: received,
   * but for those received `allowed` times already, which it leaves as they
   * are and says it met. One another receive holds is skipped.
   */
  private async take(queue: Queue, max: number, visibility: number, now: Date, allowed: number | null): Promise<Taken> {
    return takenOf(
      await this.dataSource.query(
      `WITH "first" AS MATERIALIZED (
         SELECT "id", "visible_at", "receive_count" FROM "queue_messages"
          WHERE "queue_id" = $1 AND "visible_at" <= $2 AND "expires_at" > $2
          ORDER BY "visible_at", "id" LIMIT $3 FOR UPDATE SKIP LOCKED),
       "received" AS (
         UPDATE "queue_messages" m
            SET "receive_count" = m."receive_count" + 1,
                "first_received_at" = coalesce(m."first_received_at", $2),
                "visible_at" = $2::timestamptz + make_interval(secs => $4)
           FROM "first" f
          WHERE m."id" = f."id" AND ($5::integer IS NULL OR f."receive_count" < $5)
         RETURNING ${RECEIVED_COLUMNS})
       SELECT r.*, f."id"
         FROM "first" f LEFT JOIN "received" r ON r."id" = f."id"
        ORDER BY f."visible_at", f."id"`,
      [queue.id, now, max, visibility, allowed],
      ),
    );
  }

  /** The queue its redrive policy names, if the account has it still, and it is another. */
  private async deadLetterQueueOf(queue: Queue): Promise<Queue | null> {
    const target = queue.redrivePolicy && parseQueueArn(queue.redrivePolicy.deadLetterTargetArn);
    const deadLetterQueue = target && target.accountId === queue.accountId ? await this.find(queue.accountId, target.name) : null;
    return deadLetterQueue?.id === queue.id ? null : deadLetterQueue;
  }

  /**
   * The spent messages among the queue's first ones, moved to its dead-letter
   * queue, where each can be received at once. Each keeps where it came from
   * and its receives there, which SQS's count goes on from; its receives in
   * the dead-letter queue start at none, so that a dead-letter queue of that
   * one's gets it only once it was received there too.
   */
  private async moveToDeadLetters(queue: Queue, deadLetterQueue: Queue, now: Date): Promise<void> {
    const { region } = parseQueueArn(queue.redrivePolicy?.deadLetterTargetArn ?? '') ?? { region: '' };
    const [, moved] = await this.dataSource.query<[unknown[], number]>(
      `WITH "first" AS MATERIALIZED (
         SELECT "id" FROM "queue_messages"
          WHERE "queue_id" = $1 AND "visible_at" <= $2 AND "expires_at" > $2
          ORDER BY "visible_at", "id" LIMIT $6),
       "spent" AS MATERIALIZED (
         SELECT m."id" FROM "queue_messages" m JOIN "first" f ON f."id" = m."id"
          WHERE m."queue_id" = $1 AND m."visible_at" <= $2 AND m."receive_count" >= $4
            FOR UPDATE OF m SKIP LOCKED)
       UPDATE "queue_messages" m
          SET "queue_id" = $3, "receive_count" = 0, "first_received_at" = NULL, "visible_at" = $2,
              "expires_at" = m."sent_at" + make_interval(secs => $5),
              "source_queue_arn" = $7, "earlier_receives" = m."earlier_receives" + m."receive_count"
         FROM "spent" s WHERE m."id" = s."id"`,
      [
        queue.id,
        now,
        deadLetterQueue.id,
        queue.redrivePolicy?.maxReceiveCount,
        deadLetterQueue.messageRetentionSeconds,
        SPENT_LOOK,
        queueArn(region, queue.accountId, queue.name),
      ],
    );
    if (moved > 0) this.events.messageCame(deadLetterQueue.id);
  }

  /**
   * Deletes the messages these receipts name, in one statement, each only if
   * its receipt is its last receive's: an older one deletes nothing, and isn't
   * refused, as SQS's. Answers the receipts refused: a FIFO queue's alone,
   * whose visibility timeout has ended.
   */
  async deleteMessages(queue: Queue, receipts: Receipt[], now: Date): Promise<Receipt[]> {
    if (receipts.length === 0) return [];
    if (queue.fifo) return this.fifo.delete(queue, receipts, now);
    await this.dataSource.query(
      `DELETE FROM "queue_messages" m
        USING unnest($2::bigint[], $3::integer[], $4::uuid[]) AS r("id", "receive_count", "message_id")
        WHERE m."id" = r."id" AND m."queue_id" = $1 AND m."receive_count" = r."receive_count" AND m."message_id" = r."message_id"`,
      [queue.id, receipts.map((receipt) => receipt.id), receipts.map((receipt) => receipt.receiveCount), receipts.map((receipt) => receipt.messageId)],
    );
    return [];
  }

  /** A FIFO queue's messages received and not looked at, given back as they were before the receive, for a reader that takes fewer than it received. */
  giveBack(queue: Queue, receipts: Receipt[], now: Date): Promise<void> {
    return this.fifo.giveBack(queue, receipts, now);
  }

  /** Hides a message received for `timeout` seconds from now; false when it is not received any more, or another receive has it. */
  async changeVisibility(queue: Queue, receipt: Receipt, timeout: number, now: Date): Promise<boolean> {
    if (queue.fifo) return this.fifo.changeVisibility(queue, receipt, timeout, now);
    const [, count] = await this.dataSource.query<[unknown[], number]>(
      `UPDATE "queue_messages" SET "visible_at" = $5::timestamptz + make_interval(secs => $6)
        WHERE "id" = $1 AND "queue_id" = $2 AND "receive_count" = $3 AND "message_id" = $4 AND "visible_at" > $5`,
      [receipt.id, queue.id, receipt.receiveCount, receipt.messageId, now, timeout],
    );
    return count === 1;
  }
}
