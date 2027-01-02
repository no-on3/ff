import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { AccountStatus } from '../accounts/entities/account.entity';
import { describeError } from '../common/describe-error';
import { afterCommit } from '../database/after-commit';
import { CustomerQueues } from './customer-queues';
import { FifoStore } from './fifo-store';
import { QueueEvents } from './queue-events';
import { MAX_MOVES_PER_SECOND, MoveTaskStatus, QueueMoveTask } from './queue-move-task.entity';
import { QueueRequestCounts } from './queue-request-counts.service';
import { billedRequests } from './queue-use';
import { Queue } from './queue.entity';
import { parseQueueArn } from './sqs-attributes';
import { invalidParameter, resourceNotFound, unsupportedOperation } from './sqs-error';

/** The most messages one batch moves: a second's, at the fastest rate a task may be told. */
const BATCH = MAX_MOVES_PER_SECOND;
/** How many batches one backend moves at once, whatever the tasks it holds: each has a connection to the database. */
const BATCHES_AT_ONCE = 2;
/** How many tasks one backend holds at once. */
const MOST_HELD = 200;
/** How long a task is a backend's after its last batch. */
const LEASE_MS = 30_000;
/** How often a backend looks for tasks no other works on, and a task for messages that were hidden. */
const LOOK_MS = 1000;
/** The longest a task runs, SQS's. */
const LONGEST_MS = 36 * 3600_000;

/** What a move was asked for. */
export interface Move {
  /** The queue its messages go to; null: each to the one it came from. */
  destinationArn: string | null;
  /** The queues its messages may go to, by name; null: any of the account. */
  reach: string[] | null;
  maxPerSecond: number | null;
}

/** A message of a batch, as it stands in the dead-letter queue. */
interface Waiting {
  id: string;
  source_queue_arn: string | null;
  size_bytes: number;
}

/** A message of a batch, and the queue it goes to. */
type Going<Message extends Waiting = Waiting> = Message & { to: Queue };

/** What a batch did: how many messages it moved, and whether its task goes on. */
interface Batch {
  moved: number;
  over: boolean;
}

/** The queue a message goes to, or why it can't, by SQS's name for the reason. */
type Destination = { queue: Queue } | { failure: string };

/** A task's handle, as SQS gives it: what it names, in base64. */
export const taskHandle = (taskId: string, sourceArn: string): string => Buffer.from(JSON.stringify({ taskId, sourceArn })).toString('base64');

/** What a task's handle names; refused, in SQS's words, when it is none. */
export function parseTaskHandle(handle: string): { taskId: string; sourceArn: string } {
  let named: { taskId?: unknown; sourceArn?: unknown } | null;
  try {
    named = JSON.parse(Buffer.from(handle, 'base64').toString('utf8')) as typeof named;
  } catch {
    named = null;
  }
  const taskId = named?.taskId;
  const sourceArn = named?.sourceArn;
  if (typeof taskId !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(taskId) || typeof sourceArn !== 'string') {
    throw invalidParameter('Value for parameter TaskHandle is invalid.');
  }
  return { taskId, sourceArn };
}

/**
 * Sends dead-letter queues' messages back (ADR 0010), as SQS's message move
 * tasks do: a batch at a time, each in one transaction with its task's count,
 * so that no message moves twice and a cancel waits for the batch under way at
 * most. A message moved is a new one: its ID, its time of arrival, its
 * retention and its receives start again. Each counts as a request to the
 * queue it goes to. A FIFO queue's go back group by group, each group's in its
 * order (FifoStore). A task ends once it has moved as many messages as its
 * queue held when it started, or none is left: those received and hidden are
 * waited for.
 */
@Injectable()
export class QueueMoveTasks implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(QueueMoveTasks.name);
  /** This process, as the tasks it works on name it. */
  private readonly holder = randomUUID();
  private readonly held = new Map<string, Promise<void>>();
  /** What wakes each task that waits, for its rate or for hidden messages. */
  private readonly sleeping = new Set<() => void>();
  private batches = 0;
  private readonly queued: Array<() => void> = [];
  private timer?: NodeJS.Timeout;
  private looking?: Promise<void>;
  private stopped = false;

  constructor(
    private readonly dataSource: DataSource,
    private readonly queues: CustomerQueues,
    private readonly fifo: FifoStore,
    private readonly events: QueueEvents,
    private readonly counts: QueueRequestCounts,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.look(), LOOK_MS);
    this.timer.unref();
  }

  /** The batches under way end, and the tasks held are another backend's at once. */
  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    // Woken, a task that waits sees that this backend stops.
    for (const wake of this.sleeping) wake();
    await this.settled();
    // By this process's clock, as every look for them: PostgreSQL's is finer, and would hold them for the rest of the millisecond.
    await this.dataSource
      .query(`UPDATE "queue_move_tasks" SET "held_until" = $2 WHERE "holder" = $1 AND "status" = 'RUNNING'`, [this.holder, new Date()])
      .catch((error: unknown) => this.logger.warn(`Could not leave the moves of dead-letter queues' messages to another backend at once: ${describeError(error)}`));
  }

  /** Once every task this backend holds has ended, or was left to another. */
  async settled(): Promise<void> {
    await this.looking;
    await Promise.all(this.held.values());
  }

  /** Starts a move of a dead-letter queue's messages; refused while one runs. */
  async start(queue: Queue, move: Move, now: Date): Promise<QueueMoveTask> {
    const held = await this.queues.counts(queue, now);
    const id = randomUUID();
    const started = await this.dataSource.query<unknown[]>(
      `INSERT INTO "queue_move_tasks" ("id", "queue_id", "destination_arn", "reach", "max_per_second", "to_move", "started_at", "held_until")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7) ON CONFLICT ("queue_id") WHERE "status" = 'RUNNING' DO NOTHING RETURNING "id"`,
      [id, queue.id, move.destinationArn, move.reach, move.maxPerSecond, held.visible + held.notVisible + held.delayed, now],
    );
    if (started.length === 0) throw invalidParameter('There is already a task running. Only one active task is allowed for a source queue arn at a given time.');
    void this.look();
    return this.dataSource.getRepository(QueueMoveTask).findOneByOrFail({ id });
  }

  /** The queue's moves, the last started first. */
  latest(queue: Queue, max: number): Promise<QueueMoveTask[]> {
    return this.dataSource.getRepository(QueueMoveTask).find({ where: { queueId: queue.id }, order: { startedAt: 'DESC' }, take: max });
  }

  /** The moves that run now of the account's queues, by the dead-letter queue's ID. */
  async running(accountId: string): Promise<Map<string, QueueMoveTask>> {
    const tasks = await this.dataSource.getRepository(QueueMoveTask).find({ where: { status: 'RUNNING', queue: { accountId } } });
    return new Map(tasks.map((task) => [task.queueId, task]));
  }

  find(queue: Queue, id: string): Promise<QueueMoveTask | null> {
    return this.dataSource.getRepository(QueueMoveTask).findOneBy({ id, queueId: queue.id });
  }

  /** Stops a move: what it moved stays moved. */
  async cancel(queue: Queue, taskId: string, now: Date): Promise<QueueMoveTask> {
    const tasks = this.dataSource.getRepository(QueueMoveTask);
    const { affected } = await tasks.update({ id: taskId, queueId: queue.id, status: 'RUNNING' }, { status: 'CANCELLED', endedAt: now });
    const task = await this.find(queue, taskId);
    if (!task) throw resourceNotFound('Task does not exist.');
    if (!affected) throw unsupportedOperation(`The task has ended, ${task.status}: only a running one can be cancelled.`);
    return task;
  }

  /** Takes the tasks no backend works on, and works on each until it ends. */
  look(now = new Date()): Promise<void> {
    this.looking ??= this.take(now)
      .catch((error: unknown) => this.logger.warn(`Could not look for dead-letter queues' messages to move; the next look tries again: ${describeError(error)}`))
      .finally(() => (this.looking = undefined));
    return this.looking;
  }

  private async take(now: Date): Promise<void> {
    if (this.stopped || this.held.size >= MOST_HELD) return;
    const [taken] = await this.dataSource.query<[Array<{ id: string; max_per_second: number | null }>, number]>(
      `UPDATE "queue_move_tasks" SET "holder" = $1, "held_until" = $3
        WHERE "id" IN (
          SELECT t."id" FROM "queue_move_tasks" t JOIN "queues" q ON q."id" = t."queue_id" JOIN "accounts" a ON a."id" = q."account_id"
           WHERE t."status" = 'RUNNING' AND t."held_until" <= $2 AND a."status" = $4 AND a."storage_disabled_at" IS NULL
           ORDER BY t."started_at" LIMIT $5 FOR UPDATE OF t SKIP LOCKED)
       RETURNING "id", "max_per_second"`,
      [this.holder, now, new Date(now.getTime() + LEASE_MS), AccountStatus.ACTIVE, MOST_HELD - this.held.size],
    );
    for (const { id, max_per_second: maxPerSecond } of taken) {
      if (!this.held.has(id)) this.held.set(id, this.work(id, maxPerSecond).finally(() => this.held.delete(id)));
    }
  }

  /** A task's batches, one after the other, until it ends, another backend has it, or this one stops. */
  private async work(id: string, maxPerSecond: number | null): Promise<void> {
    try {
      while (!this.stopped) {
        const began = Date.now();
        const batch = await this.inTurn(() => this.move(id, maxPerSecond ?? BATCH, new Date()));
        if (batch.over) return;
        // A second's messages moved, the next ones wait for the next second; nothing that could move, for what is hidden.
        if (maxPerSecond !== null || batch.moved === 0) await this.sleep(began + LOOK_MS - Date.now());
      }
    } catch (error) {
      this.logger.warn(`A move of a dead-letter queue's messages, ${id}, stopped, for a backend to take again in ${LEASE_MS / 1000} s: ${describeError(error)}`);
    }
  }

  /** Runs a batch once fewer than BATCHES_AT_ONCE do: each task waits its turn between two batches, so that a long one holds up no other. */
  private async inTurn<T>(batch: () => Promise<T>): Promise<T> {
    if (this.batches >= BATCHES_AT_ONCE) await new Promise<void>((resolve) => this.queued.push(resolve));
    else this.batches += 1;
    try {
      return await batch();
    } finally {
      const next = this.queued.shift();
      if (next) next();
      else this.batches -= 1;
    }
  }

  private sleep(ms: number): Promise<void> {
    if (ms <= 0 || this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.sleeping.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.sleeping.add(wake);
    });
  }

  /** One batch: the queue's first `most` messages that can be received, moved with their task's count. */
  private move(id: string, most: number, now: Date): Promise<Batch> {
    return this.dataSource.transaction(async (manager) => {
      const task = await this.stillHeld(manager, id);
      if (!task) return { moved: 0, over: true };
      const atMost = Math.min(most, task.toMove - task.moved);
      const { none, going, failure } = task.queue.fifo
        ? await this.fifo.sendBack(manager, task.queue, atMost, now, (waiting) => this.destinationsOf(task, waiting))
        : await this.sendBack(manager, task, atMost, now);
      this.tell(manager, going);

      const moved = task.moved + going.length;
      let status: MoveTaskStatus = 'RUNNING';
      if (failure || now.getTime() - task.startedAt.getTime() > LONGEST_MS) status = 'FAILED';
      else if (moved >= task.toMove || (none && (await this.isEmpty(manager, task.queueId, now)))) status = 'COMPLETED';
      await manager.update(
        QueueMoveTask,
        { id },
        {
          moved,
          status,
          heldUntil: new Date(now.getTime() + LEASE_MS),
          ...(status === 'RUNNING' ? {} : { endedAt: now }),
          ...(status === 'FAILED' ? { failureReason: failure ?? 'TaskTimedOut' } : {}),
        },
      );
      return { moved: going.length, over: status !== 'RUNNING' };
    });
  }

  /** The task, its row this transaction's until it ends: none once it has ended, its account is no longer active, or another backend has it. */
  private async stillHeld(manager: EntityManager, id: string): Promise<(QueueMoveTask & { queue: Queue }) | null> {
    const task = await manager
      .createQueryBuilder(QueueMoveTask, 'task')
      .innerJoinAndSelect('task.queue', 'queue')
      .innerJoin('accounts', 'account', 'account.id = queue.accountId')
      .where(`task.id = :id AND task.holder = :holder AND task.status = 'RUNNING'`, { id, holder: this.holder })
      .andWhere('account.status = :active AND account.storage_disabled_at IS NULL', { active: AccountStatus.ACTIVE })
      .setLock('pessimistic_write', undefined, ['task'])
      .getOne();
    return task as (QueueMoveTask & { queue: Queue }) | null;
  }

  /** Where each message goes, up to the first that can't go, and why it can't. */
  private async destinationsOf<Message extends Waiting>(task: QueueMoveTask & { queue: Queue }, waiting: Message[]): Promise<{ going: Array<Going<Message>>; failure?: string }> {
    const known = new Map<string | null, Destination>();
    const going: Array<Going<Message>> = [];
    for (const message of waiting) {
      const arn = task.destinationArn ?? message.source_queue_arn;
      let destination = known.get(arn);
      if (!destination) known.set(arn, (destination = await this.destination(task, arn)));
      if ('failure' in destination) return { going, failure: destination.failure };
      going.push({ ...message, to: destination.queue });
    }
    return { going };
  }

  private async destination(task: QueueMoveTask & { queue: Queue }, arn: string | null): Promise<Destination> {
    if (arn === null) return { failure: 'CouldNotDetermineMessageSource' };
    const { accountId } = task.queue;
    const named = parseQueueArn(arn);
    if (!named || named.accountId !== accountId) return { failure: 'AWS.SimpleQueueService.NonExistentQueue' };
    if (task.reach && !task.reach.includes(named.name)) return { failure: 'AccessDenied' };
    const queue = await this.queues.find(accountId, named.name);
    return queue ? { queue } : { failure: 'AWS.SimpleQueueService.NonExistentQueue' };
  }

  /** A standard queue's first messages that can be received, `most` at most, new ones in the queues they go to, each of which can be received from at once. */
  private async sendBack(manager: EntityManager, task: QueueMoveTask & { queue: Queue }, most: number, now: Date): Promise<{ none: boolean; going: Going[]; failure?: string }> {
    const waiting = await manager.query<Waiting[]>(
      `SELECT "id", "source_queue_arn", "size_bytes" FROM "queue_messages"
        WHERE "queue_id" = $1 AND "visible_at" <= $2 AND "expires_at" > $2
        ORDER BY "visible_at", "id" LIMIT $3 FOR UPDATE SKIP LOCKED`,
      [task.queueId, now, most],
    );
    const { going, failure } = await this.destinationsOf(task, waiting);
    if (going.length === 0) return { none: waiting.length === 0, going, failure };
    await manager.query(
      `UPDATE "queue_messages" m
          SET "queue_id" = d."queue_id", "message_id" = gen_random_uuid(), "sent_at" = $1, "visible_at" = $1,
              "expires_at" = $1::timestamptz + make_interval(secs => d."retention"), "receive_count" = 0, "first_received_at" = NULL,
              "source_queue_arn" = NULL, "earlier_receives" = 0
         FROM unnest($2::bigint[], $3::uuid[], $4::integer[]) AS d("id", "queue_id", "retention")
        WHERE m."id" = d."id"`,
      [now, going.map(({ id }) => id), going.map(({ to }) => to.id), going.map(({ to }) => to.messageRetentionSeconds)],
    );
    return { none: false, going, failure };
  }

  /** The readers of the queues the messages went to told, and a request to each counted, once the move is kept. */
  private tell(manager: EntityManager, going: Going[]): void {
    const sizes = new Map<Queue, number[]>();
    for (const { to, size_bytes: size } of going) {
      const sent = sizes.get(to);
      if (sent) sent.push(size);
      else sizes.set(to, [size]);
    }
    afterCommit(manager, () => {
      for (const [queue, sentSizes] of sizes) {
        this.events.messageCame(queue.id);
        const requests = sentSizes.reduce((sum, size) => sum + billedRequests(size), 0);
        this.counts.count({ queueId: queue.id, accountId: queue.accountId, queueName: queue.name, requests, sentSizes });
      }
    });
  }

  private async isEmpty(manager: EntityManager, queueId: string, now: Date): Promise<boolean> {
    const [{ held }] = await manager.query<[{ held: boolean }]>(`SELECT EXISTS (SELECT 1 FROM "queue_messages" WHERE "queue_id" = $1 AND "expires_at" > $2) AS "held"`, [queueId, now]);
    return !held;
  }
}
