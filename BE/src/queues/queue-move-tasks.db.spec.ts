/**
 * L2: dead-letter queues' messages sent back, on a real PostgreSQL (ADR
 * 0010): a thousand moved whole to the two queues they came from, each once,
 * by two backends at once; a move cancelled halfway, one whose backend stops
 * or dies, one that fails on a message that can't go, one that waits for
 * messages received and hidden, one of an account suspended meanwhile, and a
 * FIFO queue's, each group in its order.
 * Each run works in a scratch database, dropped afterwards.
 *   docker compose up -d --wait postgres && npm run test:db
 */
import { randomUUID } from 'node:crypto';
import { Account, AccountStatus } from '../accounts/entities/account.entity';
import { databaseConfiguration } from '../config/configuration';
import { ScratchDatabase, createScratchDatabase } from '../database/scratch-database';
import { DEFAULT_PLAN } from '../plans/plan-limits';
import { CustomerQueues } from './customer-queues';
import { FifoStore } from './fifo-store';
import { QueueEvents } from './queue-events';
import { QueueMoveTask } from './queue-move-task.entity';
import { QueueMoveTasks } from './queue-move-tasks';
import { QueueRequestCounts } from './queue-request-counts.service';
import { QueueUse } from './queue-tally';
import { Queue } from './queue.entity';
import { customerQueuesOf } from './test-fixtures';
import { queueArn } from './sqs-attributes';

const run = process.env.FF_DB_IT === '1' ? describe : describe.skip;

const ACCOUNT = '000000000001';
const REGION = 'tn-tunis-1';
/** Where each message came from, and no rate. */
const BACK = { destinationArn: null, reach: null, maxPerSecond: null };

run("dead-letter queues' messages sent back, in the database (L2)", () => {
  let db: ScratchDatabase;
  let events: QueueEvents;
  let queues: CustomerQueues;
  let counted: QueueUse[];
  let backends: QueueMoveTasks[];
  let n = 0;

  const arnOf = (queue: Queue) => queueArn(REGION, ACCOUNT, queue.name);
  const newQueue = async (fifo = false): Promise<Queue> =>
    (await queues.create(ACCOUNT, `move-${++n}${fifo ? '.fifo' : ''}`, {}, { limit: 1000, fifoLimit: 1000, name: 'Move' }, REGION)).queue;
  /** A backend's worker, which looks for moves when the test says alone. */
  const backend = (): QueueMoveTasks => {
    const made = new QueueMoveTasks(db.dataSource, queues, new FifoStore(db.dataSource, events), events, { count: (use: QueueUse) => void counted.push(use) } as unknown as QueueRequestCounts);
    backends.push(made);
    return made;
  };
  /** Messages in a dead-letter queue, as the move there leaves them: received twice in the queue they came from, if any. */
  const put = (queue: Queue, count: number, from: Queue | null, hiddenFor = 0) =>
    db.dataSource.query(
      `INSERT INTO queue_messages (queue_id, message_id, body, attributes, size_bytes, visible_at, sent_at, expires_at, source_queue_arn, earlier_receives, receive_count)
       SELECT $1, gen_random_uuid(), 'dead ' || i, '{}', 10, now() - interval '1 minute' + make_interval(secs => 60 * sign($4::integer) + $4), now() - interval '1 hour', now() + interval '1 hour', $3, 2, 1
         FROM generate_series(1, $2::integer) AS i`,
      [queue.id, count, from && arnOf(from), hiddenFor],
    );
  const held = async (queue: Queue) => Number((await db.dataSource.query<Array<{ n: string }>>('SELECT count(*) AS n FROM queue_messages WHERE queue_id = $1', [queue.id]))[0].n);
  const task = (id: string) => db.dataSource.getRepository(QueueMoveTask).findOneByOrFail({ id });
  const until = async (done: () => Promise<boolean>) => {
    for (const from = Date.now(); Date.now() - from < 10_000; await new Promise((resolve) => setTimeout(resolve, 20))) if (await done()) return;
    throw new Error('not within 10 s');
  };

  beforeAll(async () => {
    db = await createScratchDatabase(databaseConfiguration(), 'ff_test');
    await db.dataSource.runMigrations({ transaction: 'each' });
    await db.dataSource.getRepository(Account).save({ id: ACCOUNT, name: 'Move', planId: DEFAULT_PLAN, status: AccountStatus.ACTIVE });
    events = new QueueEvents(db.dataSource);
    queues = customerQueuesOf(db.dataSource, events);
  });

  beforeEach(() => {
    counted = [];
    backends = [];
  });

  afterEach(async () => {
    for (const each of backends) await each.onModuleDestroy();
    // One left running would be the next test's backends' to work on, and to wait for.
    await db.dataSource.query('DELETE FROM queue_move_tasks');
  });

  afterAll(async () => {
    await events?.onModuleDestroy();
    await db?.drop();
  });

  it('moves a thousand messages whole to the two queues they came from, each a new message, two backends looking at once, and counts a request for each', async () => {
    const [dead, orders, mail] = [await newQueue(), await newQueue(), await newQueue()];
    await put(dead, 700, orders);
    await put(dead, 500, mail);
    const before = await db.dataSource.query<Array<{ message_id: string }>>('SELECT message_id FROM queue_messages WHERE queue_id = $1', [dead.id]);
    const [one, two] = [backend(), backend()];

    const started = await one.start(dead, BACK, new Date());
    await Promise.all([two.look(), one.look()]);
    await Promise.all([one.settled(), two.settled()]);

    expect(started).toMatchObject({ status: 'RUNNING', toMove: 1200, moved: 0 });
    expect(await task(started.id)).toMatchObject({ status: 'COMPLETED', toMove: 1200, moved: 1200, failureReason: null, endedAt: expect.any(Date) });
    expect([await held(dead), await held(orders), await held(mail)]).toEqual([0, 700, 500]);
    const bytes = await queues.bytesOf(ACCOUNT);
    expect([bytes.get(dead.id) ?? 0, bytes.get(orders.id), bytes.get(mail.id)]).toEqual([0, 7000, 5000]);
    const sent = (queue: Queue) => counted.filter(({ queueId }) => queueId === queue.id).reduce((sum, use) => ({ requests: sum.requests + use.requests, sent: sum.sent + (use.sentSizes?.length ?? 0) }), { requests: 0, sent: 0 });
    expect([sent(orders), sent(mail)]).toEqual([{ requests: 700, sent: 700 }, { requests: 500, sent: 500 }]);

    const ids = new Set(before.map(({ message_id: id }) => id));
    const now = new Date();
    const back = await queues.receive(orders, 10, 30, now);
    expect(back).toHaveLength(10);
    for (const message of back) {
      expect(message).toMatchObject({ receiveCount: 1, body: expect.stringMatching(/^dead /) });
      expect([ids.has(message.messageId), message.deadLetterOf, now.getTime() - message.sentAt.getTime() < 60_000]).toEqual([false, undefined, true]);
    }
  });

  it('keeps to the rate asked, and keeps what it moved when it is cancelled halfway', async () => {
    const [dead, orders] = [await newQueue(), await newQueue()];
    await put(dead, 6, null);
    const one = backend();
    const from = Date.now();

    const { id } = await one.start(dead, { ...BACK, destinationArn: arnOf(orders), maxPerSecond: 2 }, new Date());
    await until(async () => (await task(id)).moved === 4);
    expect(Date.now() - from).toBeGreaterThanOrEqual(950);
    expect(await one.cancel(dead, id, new Date())).toMatchObject({ status: 'CANCELLED', moved: 4 });
    await one.settled();
    expect([await held(dead), await held(orders), (await task(id)).moved]).toEqual([2, 4, 4]);
    await expect(one.cancel(dead, id, new Date())).rejects.toMatchObject({ type: 'UnsupportedOperation' });
    await expect(one.cancel(dead, randomUUID(), new Date())).rejects.toMatchObject({ type: 'ResourceNotFoundException', message: 'Task does not exist.' });
    await expect(one.cancel(orders, id, new Date())).rejects.toMatchObject({ type: 'ResourceNotFoundException' });
    expect((await one.latest(dead, 10)).map((each) => each.id)).toEqual([id]);
  });

  it('runs one move at a time for a queue', async () => {
    const [dead, orders] = [await newQueue(), await newQueue()];
    await put(dead, 1, orders, 600);
    const one = backend();
    const results = await Promise.allSettled([one.start(dead, BACK, new Date()), one.start(dead, BACK, new Date())]);
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { type: 'InvalidParameterValue', message: expect.stringContaining('There is already a task running.') } });
  });

  it('leaves its moves to another backend at once when it stops, and after its lease when it dies', async () => {
    const [dead, orders] = [await newQueue(), await newQueue()];
    await put(dead, 4, orders);
    const [one, two, three] = [backend(), backend(), backend()];
    const { id } = await one.start(dead, { ...BACK, maxPerSecond: 1 }, new Date());
    await until(async () => (await task(id)).moved >= 1);

    await two.look();
    await one.onModuleDestroy();
    const left = (await task(id)).moved;
    await two.look();
    await until(async () => (await task(id)).moved > left);
    // As if the second died: its lease, renewed by each batch, runs out, and what it still does is refused.
    await three.look(new Date(Date.now() + 31_000));
    await Promise.all([two.settled(), three.settled()]);
    expect(await task(id)).toMatchObject({ status: 'COMPLETED', moved: 4 });
    expect([await held(dead), await held(orders)]).toEqual([0, 4]);
  });

  it("fails on a message that can't go, by SQS's reason, and keeps what it moved before", async () => {
    const [dead, orders, gone] = [await newQueue(), await newQueue(), await newQueue()];
    const one = backend();
    const moved = async (move: object) => {
      const { id } = await one.start(dead, { ...BACK, ...move }, new Date());
      await one.settled();
      const { status, failureReason, moved: count } = await task(id);
      return [status, failureReason, count, await held(dead)];
    };
    await put(dead, 2, orders);
    await put(dead, 1, null);
    expect(await moved({})).toEqual(['FAILED', 'CouldNotDetermineMessageSource', 2, 1]);
    await queues.delete(gone);
    expect(await moved({ destinationArn: arnOf(gone) })).toEqual(['FAILED', 'AWS.SimpleQueueService.NonExistentQueue', 0, 1]);
    expect(await moved({ destinationArn: queueArn(REGION, '000000000002', orders.name) })).toEqual(['FAILED', 'AWS.SimpleQueueService.NonExistentQueue', 0, 1]);
    // An access key that names its queues sends to those alone, wherever a message came from.
    expect(await moved({ destinationArn: arnOf(orders), reach: [dead.name] })).toEqual(['FAILED', 'AccessDenied', 0, 1]);
    expect(await moved({ destinationArn: arnOf(orders), reach: [dead.name, orders.name] })).toEqual(['COMPLETED', null, 1, 0]);
    expect(await moved({})).toEqual(['COMPLETED', null, 0, 0]);
  });

  it('waits for the messages received and hidden, no longer than 36 hours, and never moves more than its queue held', async () => {
    const [dead, orders] = [await newQueue(), await newQueue()];
    await put(dead, 1, orders);
    await put(dead, 1, orders, 1);
    const one = backend();
    const { id } = await one.start(dead, BACK, new Date());
    await until(async () => (await task(id)).moved === 1);
    await put(dead, 3, orders);
    await one.settled();
    expect([await task(id), await held(dead), await held(orders)]).toEqual([expect.objectContaining({ status: 'COMPLETED', moved: 2, toMove: 2 }), 3, 2]);

    await db.dataSource.query(`UPDATE queue_messages SET visible_at = now() + interval '10 minutes' WHERE queue_id = $1`, [dead.id]);
    const late = await one.start(dead, BACK, new Date(Date.now() - 36 * 3600_000 - 1000));
    await one.settled();
    expect(await task(late.id)).toMatchObject({ status: 'FAILED', failureReason: 'TaskTimedOut', moved: 0 });
  });

  it('moves nothing of an account that is suspended, and goes on once it is active again', async () => {
    const [dead, orders] = [await newQueue(), await newQueue()];
    await put(dead, 2, orders);
    const [one, two] = [backend(), backend()];
    const accounts = db.dataSource.getRepository(Account);
    await accounts.update({ id: ACCOUNT }, { status: AccountStatus.SUSPENDED });
    try {
      const { id } = await one.start(dead, BACK, new Date());
      await one.settled();
      expect(await task(id)).toMatchObject({ status: 'RUNNING', moved: 0 });
      await accounts.update({ id: ACCOUNT }, { status: AccountStatus.ACTIVE });
      await two.look();
      await two.settled();
      expect([(await task(id)).status, await held(orders)]).toEqual(['COMPLETED', 2]);
    } finally {
      await accounts.update({ id: ACCOUNT }, { status: AccountStatus.ACTIVE });
    }
  });

  it("goes with its dead-letter queue, and ends when a purge empties it", async () => {
    const [dead, orders] = [await newQueue(), await newQueue()];
    await put(dead, 2, orders, 600);
    const one = backend();
    const { id } = await one.start(dead, BACK, new Date());
    await queues.purge(dead);
    await one.settled();
    expect(await task(id)).toMatchObject({ status: 'COMPLETED', moved: 0, toMove: 2 });
    await queues.delete(dead);
    expect(await db.dataSource.getRepository(QueueMoveTask).countBy({ id })).toBe(0);
  });

  describe("a FIFO queue's", () => {
    /** Messages of a group in a dead-letter queue, in the order given, each under an ID of its own there: a dead letter's is its message's. */
    const bury = async (queue: Queue, group: string, bodies: string[], from: Queue | null) => {
      const messages = bodies.map((body) => ({ messageId: randomUUID(), body, messageGroupId: group, deduplicationId: `${group}: ${body}`, meta: {}, sizeBytes: 10, delaySeconds: 0 }));
      await queues.send(queue, messages, new Date());
      await db.dataSource.query(`UPDATE queue_messages SET source_queue_arn = $2, earlier_receives = 2 WHERE queue_id = $1 AND message_group_id = $3`, [queue.id, from && arnOf(from), group]);
    };
    const all = async (queue: Queue) =>
      (
        await db.dataSource.query<Array<{ body: string; group: string }>>(`SELECT body, message_group_id AS "group" FROM queue_messages WHERE queue_id = $1 ORDER BY sequence_number`, [queue.id])
      ).reduce<Record<string, string[]>>((groups, { body, group }) => ({ ...groups, [group]: [...(groups[group] ?? []), body] }), {});
    const numbered = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `${from + i}`);

    it('go back group by group, each in its order behind what its group has there, as new messages, two backends looking at once', async () => {
      const [dead, orders, mail] = [await newQueue(true), await newQueue(true), await newQueue(true)];
      await queues.send(orders, [{ messageId: randomUUID(), body: '0', messageGroupId: 'a', deduplicationId: '0', meta: {}, sizeBytes: 10, delaySeconds: 0 }], new Date());
      await bury(dead, 'a', numbered(1, 620), orders);
      await bury(dead, 'b', numbered(1, 3), orders);
      await bury(dead, 'c', numbered(1, 2), mail);
      const before = new Set((await db.dataSource.query<Array<{ id: string }>>('SELECT message_id AS id FROM queue_messages WHERE queue_id = $1', [dead.id])).map(({ id }) => id));
      const [one, two] = [backend(), backend()];

      const { id } = await one.start(dead, BACK, new Date());
      await Promise.all([two.look(), one.look()]);
      await Promise.all([one.settled(), two.settled()]);

      expect(await task(id)).toMatchObject({ status: 'COMPLETED', moved: 625, toMove: 625 });
      expect([await held(dead), await all(orders), await all(mail)]).toEqual([0, { a: numbered(0, 620), b: numbered(1, 3) }, { c: numbered(1, 2) }]);
      expect(await db.dataSource.query(`SELECT count(*)::int AS n FROM queue_groups WHERE queue_id = $1`, [dead.id])).toEqual([{ n: 0 }]);
      const [back] = await queues.receive(mail, 1, 30, new Date());
      expect(back).toMatchObject({ body: '1', messageGroupId: 'c', receiveCount: 1, deduplicationId: back.messageId });
      expect(back).not.toHaveProperty('deadLetterOf');
      expect(before.has(back.messageId)).toBe(false);
      expect(counted.reduce((sum, use) => sum + use.requests, 0)).toBe(625);
    });

    it("wait for a group's first message received and hidden, the other groups going on, and stop at one that can't go", async () => {
      const [dead, orders] = [await newQueue(true), await newQueue(true)];
      await bury(dead, 'a', ['1', '2'], orders);
      const [first] = await queues.receive(dead, 1, 60, new Date());
      expect(first.body).toBe('1');
      await bury(dead, 'b', ['1', '2'], orders);
      const one = backend();
      const { id } = await one.start(dead, BACK, new Date());
      await until(async () => (await task(id)).moved === 2);
      expect([await all(orders), await all(dead)]).toEqual([{ b: ['1', '2'] }, { a: ['1', '2'] }]);
      await queues.deleteMessages(dead, [first], new Date());
      await until(async () => (await task(id)).moved === 3);
      await one.settled();
      // Its first message deleted, the move ends with its queue empty, one message short of what it held.
      expect([await task(id), await all(orders)]).toEqual([expect.objectContaining({ status: 'COMPLETED', moved: 3, toMove: 4 }), { b: ['1', '2'], a: ['2'] }]);

      await bury(dead, 'a', ['3', '4'], orders);
      await bury(dead, 'sent', ['by hand'], null);
      await bury(dead, 'z', ['5'], orders);
      const failed = await one.start(dead, BACK, new Date());
      await one.settled();
      expect([await task(failed.id), await all(dead)]).toEqual([
        expect.objectContaining({ status: 'FAILED', failureReason: 'CouldNotDetermineMessageSource', moved: 2 }),
        { sent: ['by hand'], z: ['5'] },
      ]);
    });

    it('lose none and double none of a group that is received from, and dead again, while it moves', async () => {
      const [dead, orders] = [await newQueue(true), await newQueue(true)];
      await db.dataSource.getRepository(Queue).update({ id: orders.id }, { redrivePolicy: { deadLetterTargetArn: arnOf(dead), maxReceiveCount: 1 } });
      const source = await db.dataSource.getRepository(Queue).findOneByOrFail({ id: orders.id });
      await bury(dead, 'a', numbered(1, 300), orders);
      const one = backend();
      const { id } = await one.start(dead, { ...BACK, maxPerSecond: 100 }, new Date());
      // Each message received once and given up goes to the dead-letter queue again at the next receive, while others come back from it.
      const moving = async () => (await task(id)).status === 'RUNNING';
      const seen: string[] = [];
      for (let more = true; more; ) {
        more = await moving();
        for (const message of await queues.receive(source, 10, 0, new Date())) seen.push(message.body);
      }
      await one.settled();
      expect([(await task(id)).status, (await task(id)).moved]).toEqual(['COMPLETED', 300]);
      expect(seen.length).toBeGreaterThan(0);
      // Nothing is lost, and nothing is there twice.
      const left = [...Object.values(await all(source)), ...Object.values(await all(dead))].flat();
      expect([left.length, new Set(left).size]).toEqual([300, 300]);
    });
  });
});
