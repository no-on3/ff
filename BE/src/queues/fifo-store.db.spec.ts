/**
 * FIFO queues' messages in the database (L2): the order of each group, one
 * receiver to a group, and a repeat kept once, with several connections at
 * work. What SQS does where its pages don't say is as its recorded answers
 * have it (ADR 0021).
 */
import { randomUUID } from 'node:crypto';
import { QueryRunner } from 'typeorm';
import { Account, AccountStatus } from '../accounts/entities/account.entity';
import { databaseConfiguration } from '../config/configuration';
import { ScratchDatabase, createScratchDatabase } from '../database/scratch-database';
import { DEFAULT_PLAN } from '../plans/plan-limits';
import { Outgoing, Received } from './customer-messages';
import { CustomerQueues } from './customer-queues';
import { FifoStore } from './fifo-store';
import { QueueEvents } from './queue-events';
import { Queue } from './queue.entity';
import { customerQueuesOf, noReaders } from './test-fixtures';

jest.setTimeout(60_000);
const run = process.env.FF_DB_IT === '1' ? describe : describe.skip;

const ACCOUNT = '000000000001';
const REGION = 'tn-tunis-1';
/** The tests' clock, in seconds from a noon. */
const at = (seconds: number) => new Date(Date.UTC(2027, 0, 2, 12, 0, 0) + seconds * 1000);
const arnOf = (name: string) => `arn:aws:sqs:${REGION}:${ACCOUNT}:${name}`;

run("FIFO queues' messages, in the database (L2)", () => {
  let db: ScratchDatabase;
  let events: QueueEvents;
  let queues: CustomerQueues;
  let n = 0;

  const newQueue = async (settings: Partial<Pick<Queue, 'delaySeconds' | 'deduplicationScope' | 'messageRetentionSeconds' | 'redrivePolicy'>> = {}): Promise<Queue> => {
    const { queue } = await queues.create(ACCOUNT, `orders-${++n}.fifo`, {}, { limit: 1000, fifoLimit: 1000, name: 'Order' }, REGION);
    if (Object.keys(settings).length > 0) await db.dataSource.getRepository(Queue).update({ id: queue.id }, settings);
    return db.dataSource.getRepository(Queue).findOneByOrFail({ id: queue.id });
  };
  /** A message of a group, its deduplication ID its body unless another is given. */
  const message = (group: string, body: string, deduplicationId = `${group}/${body}`): Outgoing => ({
    messageId: randomUUID(),
    body,
    messageGroupId: group,
    deduplicationId,
    meta: {},
    sizeBytes: Buffer.byteLength(body),
    delaySeconds: 0,
  });
  const receipts = (received: Received[]) => received.map(({ id, receiveCount, messageId }) => ({ id, receiveCount, messageId }));
  const bodies = (received: Received[]) => received.map(({ messageGroupId, body }) => `${messageGroupId}:${body}`);
  const rows = async (table: string, queue: Queue) =>
    (await db.dataSource.query<[{ held: number }]>(`SELECT count(*)::int AS held FROM "${table}" WHERE "queue_id" = $1`, [queue.id]))[0].held;
  const connection = async (): Promise<QueryRunner> => {
    const runner = db.dataSource.createQueryRunner();
    await runner.startTransaction();
    return runner;
  };
  const commit = async (runner: QueryRunner) => {
    await runner.commitTransaction();
    await runner.release();
  };
  const soon = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

  beforeAll(async () => {
    db = await createScratchDatabase(databaseConfiguration(), 'ff_test');
    await db.dataSource.runMigrations({ transaction: 'each' });
    await db.dataSource.getRepository(Account).save({ id: ACCOUNT, name: 'Order', planId: DEFAULT_PLAN, status: AccountStatus.ACTIVE });
    events = new QueueEvents(db.dataSource);
    await events.onModuleInit();
    queues = customerQueuesOf(db.dataSource, events);
  });

  afterAll(async () => {
    await events?.onModuleDestroy();
    await db?.drop();
  });

  describe('one group at a time', () => {
    it("numbers a group's messages in the order their senders commit, and lets no receiver past one still being written", async () => {
      const queue = await newQueue();
      const first = await connection();
      const [one] = await queues.send(queue, [message('a', 'one')], at(0), first.manager);
      let kept = false;
      const second = queues.send(queue, [message('a', 'two')], at(0)).then((sent) => ((kept = true), sent));
      await queues.send(queue, [message('b', 'three')], at(0));
      await soon();

      // The second sender waits for the first, and a receiver finds the other group alone.
      expect(kept).toBe(false);
      expect(bodies(await queues.receive(queue, 10, 30, at(1)))).toEqual(['b:three']);
      await commit(first);
      const [two] = await second;
      expect([one.sequenceNumber! < two.sequenceNumber!, one.repeated, two.repeated]).toEqual([true, false, false]);
      const received = await queues.receive(queue, 10, 30, at(1));
      expect(bodies(received)).toEqual(['a:one', 'a:two']);
      expect(received.map(({ sequenceNumber }) => sequenceNumber)).toEqual([one.sequenceNumber, two.sequenceNumber]);
    });

    it("takes a message's number once it holds the group, not while it waits for a sender that has more to write", async () => {
      const queue = await newQueue();
      const first = await connection();
      await queues.send(queue, [message('a', 'one')], at(0), first.manager);
      const waiting = queues.send(queue, [message('a', 'last')], at(0));
      await soon();
      await queues.send(queue, [message('a', 'two')], at(0), first.manager);
      await commit(first);
      await waiting;

      expect(bodies(await queues.receive(queue, 10, 30, at(1)))).toEqual(['a:one', 'a:two', 'a:last']);
    });

    it('gives a group to one receiver of many at once', async () => {
      const queue = await newQueue();
      const groups = ['a', 'b', 'c', 'd'];
      for (const body of ['1', '2', '3']) await queues.send(queue, groups.map((group) => message(group, body)), at(0));

      const received = await Promise.all(Array.from({ length: 12 }, () => queues.receive(queue, 2, 30, at(1))));

      const holders = groups.map((group) => received.filter((messages) => messages.some(({ messageGroupId }) => messageGroupId === group)));
      expect(holders.map((messages) => messages.length)).toEqual([1, 1, 1, 1]);
      expect(holders.map(([messages]) => messages.map(({ body }) => body))).toEqual(groups.map(() => ['1', '2']));
    });

    it('skips a group another receiver holds; a store without the lock, which the test of the order must catch, does not', async () => {
      const queue = await newQueue();
      await queues.send(queue, [message('a', 'one')], at(0));
      const other = await connection();
      await other.query(`SELECT 1 FROM "queue_groups" WHERE "queue_id" = $1 FOR UPDATE`, [queue.id]);

      expect((await new FifoStore(db.dataSource, noReaders()).take(queue, 10, 30, at(1), null)).received).toEqual([]);
      const unlocked = new FifoStore(db.dataSource, noReaders(), false).take(queue, 10, 30, at(1), null);
      await soon();
      await commit(other);
      expect(bodies((await unlocked).received)).toEqual(['a:one']);
    });

    it("keeps each group's order, one holder at a time, while senders and consumers run at once and consumers give messages back", async () => {
      const queue = await newQueue();
      const groups = ['a', 'b', 'c', 'd', 'e'];
      const each = 30;
      const sent = new Map(groups.map((group) => [group, [] as string[]]));
      const done = new Map(groups.map((group) => [group, [] as string[]]));
      const holders = new Map<string, number>();
      const faults: string[] = [];
      const sender = async (group: string) => {
        // Two at once to one group: their order is the one their numbers say.
        for (let turn = 0; turn < each; turn += 2) {
          const kept = await Promise.all([0, 1].map((place) => queues.send(queue, [message(group, String(turn + place))], new Date())));
          sent.get(group)?.push(...kept.flat().map(({ sequenceNumber }) => sequenceNumber!));
        }
      };
      const consumer = async (self: number) => {
        while ([...done.values()].some((numbers) => numbers.length < each)) {
          const received = await queues.receive(queue, 1 + (self % 4), 30, new Date());
          const held = [...new Set(received.map(({ messageGroupId }) => messageGroupId!))];
          for (const group of held) {
            if (holders.has(group)) faults.push(`${group} held by ${holders.get(group)} and ${self}`);
            holders.set(group, self);
          }
          await soon(1);
          const back = Math.random() < 0.2;
          // Said before the group can be another's.
          for (const group of held) holders.delete(group);
          if (back) {
            // The last first, so that the group never begins behind one still hidden.
            for (const receipt of receipts(received).reverse()) await queues.changeVisibility(queue, receipt, 0, new Date());
          } else {
            for (const { messageGroupId, sequenceNumber } of received) done.get(messageGroupId!)?.push(sequenceNumber!);
            if ((await queues.deleteMessages(queue, receipts(received), new Date())).length > 0) faults.push('a delete refused');
          }
        }
      };
      await Promise.all([...groups.map(sender), ...Array.from({ length: 6 }, (_, self) => consumer(self))]);

      expect(faults).toEqual([]);
      for (const group of groups) expect(done.get(group)).toEqual([...(sent.get(group) ?? [])].sort());
      expect([await rows('queue_messages', queue), await rows('queue_groups', queue)]).toEqual([0, 0]);
    });

    it('never has two batches over the same groups wait for each other', async () => {
      const queue = await newQueue();
      const groups = Array.from({ length: 10 }, (_, index) => `g${index}`);
      const batch = (turn: number) => (turn % 2 ? [...groups].reverse() : groups).map((group) => message(group, String(turn)));

      const sent = await Promise.all(Array.from({ length: 30 }, (_, turn) => queues.send(queue, batch(turn), at(0))));

      expect(sent.flat().filter(({ repeated }) => repeated)).toEqual([]);
      expect(await rows('queue_messages', queue)).toBe(300);
      const received = await Promise.all(Array.from({ length: 10 }, () => queues.receive(queue, 10, 30, at(1))));
      await Promise.all(received.map((messages, index) => queues.deleteMessages(queue, receipts(index % 2 ? [...messages].reverse() : messages), at(2))));
      expect(await rows('queue_messages', queue)).toBe(200);
    });
  });

  describe('what a receive gives', () => {
    it("gives as many of a group as it can before the next one's, the group whose first message was visible first before the others", async () => {
      const queue = await newQueue();
      await queues.send(queue, [message('b', '1')], at(0));
      await queues.send(queue, [message('a', '1'), message('b', '2'), message('a', '2')], at(1));
      await queues.send(queue, [message('b', '3'), message('c', '1')], at(2));

      expect(bodies(await queues.receive(queue, 10, 30, at(3)))).toEqual(['b:1', 'b:2', 'b:3', 'a:1', 'a:2', 'c:1']);
    });

    it("gives nothing of a group while its first message is hidden, and the same messages again, in order, once their timeout ends", async () => {
      const queue = await newQueue();
      await queues.send(queue, [message('a', '1'), message('a', '2'), message('a', '3')], at(0));

      expect(bodies(await queues.receive(queue, 2, 10, at(1)))).toEqual(['a:1', 'a:2']);
      expect(await queues.receive(queue, 10, 10, at(5))).toEqual([]);
      const again = await queues.receive(queue, 10, 10, at(11));
      expect(again.map(({ body, receiveCount }) => [body, receiveCount])).toEqual([
        ['1', 2],
        ['2', 2],
        ['3', 1],
      ]);
      await queues.deleteMessages(queue, receipts(again.slice(0, 1)), at(12));
      expect(await queues.receive(queue, 10, 10, at(12))).toEqual([]);
      await queues.deleteMessages(queue, receipts(again.slice(1)), at(12));
      expect(await rows('queue_groups', queue)).toBe(0);
    });

    it('gives the first message alone when it alone is visible again, and hides what comes after one hidden for longer', async () => {
      const queue = await newQueue();
      await queues.send(queue, [message('a', '1'), message('a', '2'), message('a', '3')], at(0));
      const [first, second] = receipts(await queues.receive(queue, 2, 30, at(1)));

      await queues.changeVisibility(queue, first, 0, at(2));
      expect(bodies(await queues.receive(queue, 10, 30, at(2)))).toEqual(['a:1']);
      // All back at 31 s and 32 s, but the second, hidden until 102 s: the third waits for it.
      await queues.changeVisibility(queue, second, 100, at(2));
      expect(bodies(await queues.receive(queue, 10, 30, at(40)))).toEqual(['a:1']);
      expect(await queues.receive(queue, 10, 30, at(41))).toEqual([]);
      expect(bodies(await queues.receive(queue, 10, 30, at(103)))).toEqual(['a:1', 'a:2', 'a:3']);
    });

    it('gives a message once in one receive, with no visibility timeout too', async () => {
      const queue = await newQueue();
      await queues.send(queue, [message('a', '1'), message('b', '1')], at(0));

      for (const time of [1, 1, 2]) expect(bodies(await queues.receive(queue, 10, 0, at(time))).sort()).toEqual(['a:1', 'b:1']);
    });

    it("waits for the queue's own delay, and keeps the order they were sent in when it is shortened meanwhile", async () => {
      const queue = await newQueue({ delaySeconds: 20 });
      await queues.send(queue, [message('a', '1')], at(0));
      await queues.send({ ...queue, delaySeconds: 0 }, [message('a', '2')], at(1));

      expect(await queues.receive(queue, 10, 30, at(19))).toEqual([]);
      expect(bodies(await queues.receive(queue, 10, 30, at(20)))).toEqual(['a:1', 'a:2']);
    });

    it('refuses to delete with a receipt whose time has passed, received again since or not, and takes one whose message is gone', async () => {
      const queue = await newQueue();
      await queues.send(queue, [message('a', '1')], at(0));
      const [late] = receipts(await queues.receive(queue, 1, 10, at(1)));

      expect(await queues.deleteMessages(queue, [late], at(11))).toEqual([late]);
      const [second] = receipts(await queues.receive(queue, 1, 10, at(12)));
      expect(await queues.deleteMessages(queue, [late], at(13))).toEqual([late]);
      expect(await queues.changeVisibility(queue, late, 60, at(13))).toBe(false);
      // Extended, the receive has it for as long.
      expect(await queues.changeVisibility(queue, second, 60, at(13))).toBe(true);
      expect(await queues.deleteMessages(queue, [second], at(50))).toEqual([]);
      expect(await queues.deleteMessages(queue, [second], at(51))).toEqual([]);
    });

    it("tells the readers waiting when a delete or a visibility of 0 frees a group, and not while it stays hidden", async () => {
      const queue = await newQueue();
      const heard: string[] = [];
      const stop = events.subscribe((id) => id === queue.id && heard.push('news'));
      const news = async (act: () => Promise<unknown>) => {
        heard.length = 0;
        await act();
        await soon();
        return heard.length > 0;
      };
      try {
        expect(await news(() => queues.send(queue, [message('a', '1'), message('a', '2'), message('a', '3')], new Date()))).toBe(true);
        expect(await news(() => queues.send(queue, [message('a', '1')], new Date()))).toBe(false);
        const [first, second] = receipts(await queues.receive(queue, 2, 30, new Date()));
        expect(await news(() => queues.deleteMessages(queue, [first], new Date()))).toBe(false);
        expect(await news(() => queues.changeVisibility(queue, second, 0, new Date()))).toBe(true);
        const [again] = receipts(await queues.receive(queue, 1, 30, new Date()));
        expect(await news(() => queues.deleteMessages(queue, [again], new Date()))).toBe(true);
      } finally {
        stop();
      }
    });
  });

  describe('a message sent again', () => {
    it("is not kept within five minutes, its first one deleted or not, and answers the first one's ID and number; after them it is", async () => {
      const queue = await newQueue();
      const [first] = await queues.send(queue, [message('a', 'one', 'order-1')], at(0));
      const again = (seconds: number, group = 'a') => queues.send(queue, [message(group, 'again', 'order-1')], at(seconds));

      expect(await again(1)).toEqual([{ ...first, repeated: true }]);
      await queues.deleteMessages(queue, receipts(await queues.receive(queue, 1, 30, at(2))), at(3));
      // The ID is the queue's, whatever the group.
      expect(await again(299, 'b')).toEqual([{ ...first, repeated: true }]);
      expect(await queues.receive(queue, 10, 30, at(299))).toEqual([]);

      const [later] = await again(300);
      expect([later.repeated, later.messageId === first.messageId]).toEqual([false, false]);
      expect(bodies(await queues.receive(queue, 10, 30, at(301)))).toEqual(['a:again']);
    });

    it('is another message in another group when the queue counts IDs by group', async () => {
      const queue = await newQueue({ deduplicationScope: 'messageGroup' });
      const sent = await queues.send(queue, [message('a', '1', 'same'), message('b', '1', 'same'), message('a', '2', 'same')], at(0));

      expect(sent.map(({ repeated }) => repeated)).toEqual([false, false, true]);
      expect(sent[2]).toMatchObject({ messageId: sent[0].messageId, sequenceNumber: sent[0].sequenceNumber });
      expect(bodies(await queues.receive(queue, 10, 30, at(1))).sort()).toEqual(['a:1', 'b:1']);
    });

    it('is kept once by many senders at once', async () => {
      const queue = await newQueue();
      const sent = (await Promise.all(Array.from({ length: 8 }, (_, index) => queues.send(queue, [message(`g${index}`, 'one', 'same')], at(0))))).flat();

      expect(sent.filter(({ repeated }) => !repeated)).toHaveLength(1);
      expect(new Set(sent.map(({ messageId }) => messageId)).size).toBe(1);
      // The groups the repeats came to have no message: a receive drops their rows.
      expect(await queues.receive(queue, 10, 30, at(1))).toHaveLength(1);
      expect(await rows('queue_groups', queue)).toBe(1);
    });
  });

  describe('a receive asked again under its attempt', () => {
    it('answers the same messages under the same receipts, hidden from then, for five minutes', async () => {
      const queue = await newQueue();
      await queues.send(queue, [message('a', '1'), message('a', '2')], at(0));
      await queues.send(queue, [message('b', '1')], at(0.5));
      const first = await queues.receive(queue, 2, 10, at(1), 'attempt-1');

      const again = await queues.receive(queue, 2, 10, at(9), 'attempt-1');
      expect(receipts(again)).toEqual(receipts(first));
      expect(bodies(await queues.receive(queue, 2, 10, at(9.5), 'attempt-2'))).toEqual(['b:1']);
      // Hidden until 19 s since the second asking, and received anew after.
      expect(await queues.receive(queue, 2, 10, at(18))).toEqual([]);
      const anew = await queues.receive(queue, 2, 10, at(19), 'attempt-1');
      expect(anew.map(({ body, receiveCount }) => [body, receiveCount])).toEqual([
        ['1', 2],
        ['2', 2],
      ]);
    });

    it('receives anew once one of its messages was deleted or hidden for another time', async () => {
      const queue = await newQueue();
      await queues.send(queue, [message('a', '1'), message('a', '2')], at(0));
      await queues.send(queue, [message('b', '1')], at(0.3));
      await queues.send(queue, [message('c', '1')], at(0.6));
      const [one] = receipts(await queues.receive(queue, 2, 30, at(1), 'attempt'));
      await queues.deleteMessages(queue, [one], at(2));

      expect(bodies(await queues.receive(queue, 1, 30, at(3), 'attempt'))).toEqual(['b:1']);
      const [other] = receipts(await queues.receive(queue, 1, 30, at(4), 'attempt'));
      await queues.changeVisibility(queue, other, 60, at(5));
      expect(bodies(await queues.receive(queue, 1, 30, at(6), 'attempt'))).toEqual(['c:1']);
    });

    it('takes its turn when it is asked twice at once', async () => {
      const queue = await newQueue();
      await queues.send(queue, [message('a', '1'), message('b', '1'), message('c', '1')], at(0));

      const both = await Promise.all([1, 2].map(() => queues.receive(queue, 1, 30, at(1), 'same')));

      expect(receipts(both[0])).toEqual(receipts(both[1]));
    });
  });

  it("gives back what a reader received and had no room for, in its place, its receive not counted, and keeps the group from others while an earlier message is out", async () => {
    const queue = await newQueue();
    await queues.send(queue, ['1', '2', '3'].map((body) => message('a', body)), at(0));
    const [first, ...rest] = await queues.receive(queue, 10, 30, at(1));
    await queues.giveBack(queue, receipts(rest), at(2));
    expect(await queues.receive(queue, 10, 30, at(3))).toEqual([]);

    await queues.deleteMessages(queue, receipts([first]), at(4));
    const again = await queues.receive(queue, 10, 30, at(5));
    expect(again.map(({ body, receiveCount, firstReceivedAt }) => [body, receiveCount, firstReceivedAt])).toEqual([['2', 1, at(5)], ['3', 1, at(5)]]);
    // By a receipt whose time has passed, nothing changes.
    await queues.giveBack(queue, receipts(again), at(36));
    expect((await queues.receive(queue, 1, 30, at(37))).map(({ body, receiveCount }) => [body, receiveCount])).toEqual([['2', 2]]);
  });

  describe('the dead-letter queue', () => {
    const withDeadLetters = async (maxReceiveCount = 1) => {
      const dead = await newQueue();
      const queue = await newQueue({ redrivePolicy: { deadLetterTargetArn: arnOf(dead.name), maxReceiveCount } });
      return { queue, dead };
    };

    it("gets a group's first message once it is spent, and the group goes on; it reads a group in the order they came", async () => {
      const { queue, dead } = await withDeadLetters();
      await queues.send(queue, [message('a', '1'), message('a', '2'), message('a', '3')], at(0));
      await queues.send(queue, [message('b', '1')], at(0.5));
      const [first] = await queues.receive(queue, 1, 5, at(1));

      const next = await queues.receive(queue, 2, 5, at(7));
      expect(bodies(next)).toEqual(['b:1', 'a:2']);
      const [moved] = await queues.receive(dead, 10, 0, at(8));
      expect(moved).toMatchObject({
        messageId: first.messageId,
        body: '1',
        messageGroupId: 'a',
        deduplicationId: first.messageId,
        sentAt: at(7),
        receiveCount: 1,
        deadLetterOf: { sourceQueueArn: arnOf(queue.name), receives: 1 },
      });
      expect(moved.sequenceNumber! > next[1].sequenceNumber!).toBe(true);

      // The second fails too, and the third is received.
      expect(bodies(await queues.receive(queue, 1, 5, at(13)))).toEqual(['a:3']);
      expect(bodies(await queues.receive(dead, 10, 30, at(14)))).toEqual(['a:1', 'a:2', 'b:1']);
    });

    it('keeps to its holder a group of its own while another message comes to it', async () => {
      const { queue, dead } = await withDeadLetters();
      await queues.send(dead, [message('a', 'by hand')], at(0));
      expect(bodies(await queues.receive(dead, 10, 60, at(1)))).toEqual(['a:by hand']);
      await queues.send(queue, [message('a', '1')], at(0));
      await queues.receive(queue, 1, 5, at(1));
      expect(await queues.receive(queue, 1, 5, at(7))).toEqual([]);

      expect(await queues.receive(dead, 10, 60, at(8))).toEqual([]);
      expect(bodies(await queues.receive(dead, 10, 60, at(62)))).toEqual(['a:by hand', 'a:1']);
    });

    it('never has two queues that are each other\'s dead-letter queue wait for each other', async () => {
      const { queue: one, dead: other } = await withDeadLetters();
      await db.dataSource.getRepository(Queue).update({ id: other.id }, { redrivePolicy: { deadLetterTargetArn: arnOf(one.name), maxReceiveCount: 1 } });
      const both = [one, await db.dataSource.getRepository(Queue).findOneByOrFail({ id: other.id })];
      const groups = ['a', 'b', 'c', 'd'];
      for (const queue of both) await queues.send(queue, groups.map((group) => message(group, '1')), at(0));

      for (let turn = 1; turn <= 10; turn++) await Promise.all([...both, ...both].map((queue) => queues.receive(queue, 10, 0, at(turn))));

      const held = await Promise.all(both.map((queue) => rows('queue_messages', queue)));
      expect(held[0] + held[1]).toBe(8);
    });

    it('once it is gone, leaves the messages to be received again', async () => {
      const { queue, dead } = await withDeadLetters();
      await queues.send(queue, [message('a', '1')], at(0));
      await queues.receive(queue, 1, 0, at(1));
      await queues.delete(dead);

      expect((await queues.receive(queue, 1, 0, at(2))).map(({ receiveCount }) => receiveCount)).toEqual([2]);
    });
  });

  it("forgets everything at a purge: the messages, the groups, the IDs and the attempts, another queue's kept", async () => {
    const queue = await newQueue();
    const other = await newQueue();
    for (const each of [queue, other]) {
      await queues.send(each, [message('a', '1', 'same'), message('b', '1', 'other')], at(0));
      await queues.receive(each, 1, 30, at(1), 'attempt');
    }
    const tables = ['queue_messages', 'queue_groups', 'queue_deduplications', 'queue_receive_attempts'];

    await queues.purge(queue);

    expect(await Promise.all(tables.map((table) => rows(table, queue)))).toEqual([0, 0, 0, 0]);
    expect(await Promise.all(tables.map((table) => rows(table, other)))).toEqual([2, 2, 2, 1]);
    expect((await queues.bytesOf(ACCOUNT)).get(queue.id)).toBe(0);
    expect((await queues.send(queue, [message('a', '1', 'same')], at(2)))[0].repeated).toBe(false);
  });

  it('deletes the messages past their retention, their groups going on, and the IDs and the attempts past their five minutes', async () => {
    const queue = await newQueue({ messageRetentionSeconds: 60 });
    const store = new FifoStore(db.dataSource, noReaders());
    await queues.send(queue, [message('a', '1')], at(0));
    await queues.send(queue, [message('b', '1')], at(0.5));
    await queues.send(queue, [message('a', '2')], at(50));
    // Hidden past its retention, the first message no longer holds up the second.
    expect(bodies(await queues.receive(queue, 1, 600, at(51), 'attempt'))).toEqual(['a:1']);
    expect(bodies(await queues.receive(queue, 10, 0, at(61)))).toEqual([]);

    expect(await store.purgeExpired(at(61), 1)).toBe(2);
    expect(bodies(await queues.receive(queue, 10, 0, at(61)))).toEqual(['a:2']);
    expect([await rows('queue_groups', queue), await rows('queue_deduplications', queue), await rows('queue_receive_attempts', queue)]).toEqual([1, 3, 1]);

    await store.purgeExpired(at(352), 1);
    expect([await rows('queue_messages', queue), await rows('queue_groups', queue), await rows('queue_deduplications', queue), await rows('queue_receive_attempts', queue)]).toEqual([0, 0, 0, 0]);
  });

  it('goes on behind a hidden message past its retention, before the job has deleted it', async () => {
    const queue = await newQueue({ messageRetentionSeconds: 60 });
    await queues.send(queue, [message('a', '1')], at(0));
    await queues.send(queue, [message('a', '2')], at(50));
    const [, second] = receipts(await queues.receive(queue, 10, 600, at(51)));

    await queues.changeVisibility(queue, second, 0, at(61));

    expect(bodies(await queues.receive(queue, 10, 30, at(61)))).toEqual(['a:2']);
  });

  it('refuses a message with no group or no deduplication ID, which SQS\'s operations check first', async () => {
    const queue = await newQueue();
    await expect(queues.send(queue, [{ ...message('a', '1'), deduplicationId: undefined }], at(0))).rejects.toThrow('has no group or no deduplication ID');
  });
});
