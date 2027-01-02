/**
 * Customers' queues under load, in the database (L2): many connections writing
 * to one queue, receiving from it and deleting at once.
 */
import { randomUUID } from 'node:crypto';
import { QueryRunner } from 'typeorm';
import { Account, AccountStatus } from '../accounts/entities/account.entity';
import { databaseConfiguration } from '../config/configuration';
import { ScratchDatabase, createScratchDatabase } from '../database/scratch-database';
import { DEFAULT_PLAN } from '../plans/plan-limits';
import { Outgoing } from './customer-messages';
import { CustomerQueues } from './customer-queues';
import { QueueEvents } from './queue-events';
import { QueueStore } from './queue-store';
import { Queue } from './queue.entity';
import { customerQueuesOf } from './test-fixtures';
import { QueueSettings } from './sqs-attributes';

jest.setTimeout(60_000);
const run = process.env.FF_DB_IT === '1' ? describe : describe.skip;

const ACCOUNT = '000000000001';
const REGION = 'tn-tunis-1';

/** A node of EXPLAIN's plan, as its JSON has it. */
interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}

run("customers' queues under load, in the database (L2)", () => {
  let db: ScratchDatabase;
  let events: QueueEvents;
  let queues: CustomerQueues;
  let store: QueueStore;
  let n = 0;

  const newQueue = async (settings: Partial<QueueSettings> = {}): Promise<Queue> =>
    (await queues.create(ACCOUNT, `load-${++n}`, settings, { limit: 1000, name: 'Load' }, REGION)).queue;
  const message = (body: string, delaySeconds = 0): Outgoing => ({ messageId: randomUUID(), body, meta: {}, sizeBytes: Buffer.byteLength(body), delaySeconds });
  const receipts = (received: Array<{ id: string; receiveCount: number; messageId: string }>) => received.map(({ id, receiveCount, messageId }) => ({ id, receiveCount, messageId }));
  const sizeOf = async (queue: Queue) => (await queues.bytesOf(ACCOUNT)).get(queue.id) ?? 0;
  /** What its messages hold, added up one by one: what its size must be. */
  const heldBy = async (queue: Queue) =>
    Number((await db.dataSource.query<Array<{ bytes: string }>>('SELECT coalesce(sum(size_bytes), 0) AS bytes FROM queue_messages WHERE queue_id = $1', [queue.id]))[0].bytes);
  /** A connection in a transaction of its own, and its process number modulo 16, which names the counter it adds to. */
  const writer = async (): Promise<{ runner: QueryRunner; slot: number }> => {
    const runner = db.dataSource.createQueryRunner();
    await runner.startTransaction();
    const [{ slot }] = (await runner.query('SELECT pg_backend_pid() % 16 AS slot')) as Array<{ slot: number }>;
    return { runner, slot };
  };
  const end = async ({ runner }: { runner: QueryRunner }, how: 'commit' | 'rollback') => {
    await (how === 'commit' ? runner.commitTransaction() : runner.rollbackTransaction());
    await runner.release();
  };

  beforeAll(async () => {
    db = await createScratchDatabase(databaseConfiguration(), 'ff_test');
    await db.dataSource.runMigrations({ transaction: 'each' });
    await db.dataSource.getRepository(Account).save({ id: ACCOUNT, name: 'Load', planId: DEFAULT_PLAN, status: AccountStatus.ACTIVE });
    events = new QueueEvents(db.dataSource);
    await events.onModuleInit();
    queues = customerQueuesOf(db.dataSource, events);
    store = new QueueStore(db.dataSource, { count: () => undefined } as never, events);
  });

  afterAll(async () => {
    await events?.onModuleDestroy();
    await db?.drop();
  });

  it('lets two writers send to one queue at once: neither waits for the other to commit', async () => {
    const queue = await newQueue();
    const writers = [await writer()];
    // Two connections that share a counter do wait for each other: one in sixteen pairs. Here, two that don't.
    while (writers.length < 2 || writers[writers.length - 1].slot === writers[0].slot) writers.push(await writer());
    const [first, second] = [writers[0], writers[writers.length - 1]];

    await queues.send(queue, [message('first')], new Date(), first.runner.manager);
    await second.runner.query(`SET LOCAL lock_timeout = '2s'`);
    await queues.send(queue, [message('second')], new Date(), second.runner.manager);

    for (const each of writers) await end(each, 'commit');
    expect([await sizeOf(queue), await store.accountBytes(ACCOUNT)]).toEqual([11, 11]);
  });

  it("keeps each queue's size exact while it is written, received from, deleted from and moved from at once", async () => {
    const dead = await newQueue();
    const queue = await newQueue({ visibilityTimeout: 0, redrivePolicy: { deadLetterTargetArn: `arn:aws:sqs:${REGION}:${ACCOUNT}:${dead.name}`, maxReceiveCount: 2 } });
    const sender = async () => {
      for (let sent = 0; sent < 20; sent++) await queues.send(queue, [message('x'.repeat(1 + sent)), message('a batch')], new Date());
    };
    const consumer = async () => {
      for (let turn = 0; turn < 20; turn++) {
        const received = await queues.receive(queue, 10, 0, new Date());
        // Half are deleted; the others come back, and go to the dead-letter queue at their third receive.
        await queues.deleteMessages(queue, receipts(received.filter((_, index) => index % 2 === 0)), new Date());
      }
    };
    await Promise.all([sender(), sender(), sender(), consumer(), consumer(), consumer()]);

    expect([await sizeOf(queue), await sizeOf(dead)]).toEqual([await heldBy(queue), await heldBy(dead)]);
    expect(await heldBy(dead)).toBeGreaterThan(0);

    await queues.purge(queue);
    expect([await sizeOf(queue), await heldBy(queue)]).toEqual([0, 0]);
    // A queue deleted with its messages takes its counters with it.
    await queues.delete(dead);
    expect(await db.dataSource.query('SELECT count(*)::int AS counters FROM queue_sizes WHERE queue_id = $1', [dead.id])).toEqual([{ counters: 0 }]);
  });

  it('reads no more messages than it hands out, however many wait', async () => {
    const queue = await newQueue();
    for (let hundred = 0; hundred < 30; hundred++) await queues.send(queue, Array.from({ length: 100 }, () => message('waiting')), new Date(Date.now() - 1000));
    await db.dataSource.query('ANALYZE queue_messages');
    const asked = jest.spyOn(db.dataSource, 'query');
    await queues.receive(queue, 10, 30, new Date());
    const [[sql, parameters]] = asked.mock.calls;
    asked.mockRestore();

    const explained = db.dataSource.createQueryRunner();
    await explained.startTransaction();
    const [{ 'QUERY PLAN': plan }] = (await explained.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, parameters)) as Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>;
    await explained.rollbackTransaction();
    await explained.release();
    const reads = (node: PlanNode): number =>
      (node['Relation Name'] === 'queue_messages' && /Scan$/.test(node['Node Type']) ? (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops'] : 0) +
      (node.Plans ?? []).reduce((sum, inner) => sum + reads(inner), 0);
    // Ten found by the index, and each of the ten again to write its receive. The ten the first receive hid are not read.
    expect(reads(plan[0].Plan)).toBeLessThanOrEqual(20);
  });

  it("hands out messages in the order they became visible: as sent, then the delayed one, and one that came back behind those that waited already", async () => {
    const queue = await newQueue();
    const at = (seconds: number) => new Date(Date.UTC(2027, 0, 1, 12, 0, seconds));
    await queues.send(queue, [message('one'), message('two', 8), message('three')], at(0));
    await queues.send(queue, [message('four')], at(1));
    const bodies = async (max: number, when: Date) => (await queues.receive(queue, max, 5, when)).map(({ body }) => body);

    expect(await bodies(1, at(2))).toEqual(['one']);
    expect(await bodies(1, at(7))).toEqual(['three']);
    // 'one' came back at 7 s and 'two' is visible from 8 s; 'four' has waited since 1 s.
    expect(await bodies(10, at(9))).toEqual(['four', 'one', 'two']);
  });

  it('moves every spent message it meets to the dead-letter queue and goes on behind them; with that queue gone, receives them again', async () => {
    const dead = await newQueue();
    const queue = await newQueue({ redrivePolicy: { deadLetterTargetArn: `arn:aws:sqs:${REGION}:${ACCOUNT}:${dead.name}`, maxReceiveCount: 1 } });
    await queues.send(queue, [message('spent 1'), message('spent 2'), message('spent 3')], new Date());
    expect(await queues.receive(queue, 10, 0, new Date())).toHaveLength(3);
    await queues.send(queue, [message('live 1'), message('live 2')], new Date());

    expect((await queues.receive(queue, 2, 30, new Date())).map(({ body, receiveCount }) => [body, receiveCount])).toEqual([
      ['live 1', 1],
      ['live 2', 1],
    ]);
    expect((await queues.receive(dead, 10, 30, new Date())).map(({ body }) => body)).toEqual(['spent 1', 'spent 2', 'spent 3']);

    await queues.send(queue, [message('again')], new Date());
    await queues.receive(queue, 1, 0, new Date());
    await queues.delete(dead);
    expect((await queues.receive(queue, 1, 30, new Date())).map(({ body, receiveCount }) => [body, receiveCount])).toEqual([['again', 2]]);
  });

  it('gives each dead-letter queue of a chain its own receives of a message, its count and its source going on', async () => {
    const last = await newQueue();
    const spentAfterOne = (name: string) => ({ redrivePolicy: { deadLetterTargetArn: `arn:aws:sqs:${REGION}:${ACCOUNT}:${name}`, maxReceiveCount: 1 } });
    const middle = await newQueue(spentAfterOne(last.name));
    const first = await newQueue(spentAfterOne(middle.name));
    await queues.send(first, [message('poison')], new Date());
    const receive = async (queue: Queue) => (await queues.receive(queue, 1, 0, new Date())).map(({ body, receiveCount, deadLetterOf }) => [body, receiveCount, deadLetterOf]);

    expect(await receive(first)).toEqual([['poison', 1, undefined]]);
    expect(await receive(first)).toEqual([]);
    expect(await receive(middle)).toEqual([['poison', 1, { sourceQueueArn: `arn:aws:sqs:${REGION}:${ACCOUNT}:${first.name}`, receives: 1 }]]);
    expect(await receive(middle)).toEqual([]);
    expect(await receive(last)).toEqual([['poison', 1, { sourceQueueArn: `arn:aws:sqs:${REGION}:${ACCOUNT}:${middle.name}`, receives: 2 }]]);
  });

  it("wakes a reader on another backend once the write has committed, and never for one rolled back", async () => {
    const other = new QueueEvents(db.dataSource);
    await other.onModuleInit();
    try {
      const queue = await newQueue();
      const heard: string[] = [];
      other.subscribe((queueId) => queueId === queue.id && heard.push('a message'));
      const soon = () => new Promise((resolve) => setTimeout(resolve, 150));

      const kept = await writer();
      await queues.send(queue, [message('kept')], new Date(), kept.runner.manager);
      await soon();
      expect(heard).toEqual([]);
      await end(kept, 'commit');
      await other.wait(queue.id, 1000);
      expect(heard).toEqual(['a message']);

      const dropped = await writer();
      await queues.send(queue, [message('dropped')], new Date(), dropped.runner.manager);
      await end(dropped, 'rollback');
      await soon();
      expect([heard, await sizeOf(queue)]).toEqual([['a message'], 4]);
    } finally {
      await other.onModuleDestroy();
    }
  });
});
