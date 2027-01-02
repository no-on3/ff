/**
 * SQS's operations as FF answers them. The requests and answers that ff local's SQS shares are sqs-examples.json's,
 * which its tests read too; what only FF has, its keys' kinds and reach, the plan, the audit log, the counts SQS bills
 * and the tags, stays here.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BadRequestException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { AuditService } from '../audit/audit.service';
import { plan } from '../plans/test-fixtures';
import { ResourceTagsService, Tagged } from '../tags/resource-tags.service';
import { tagsProblem } from '../tags/tag-rules';
import { Outgoing, Received, Sent, sequenceNumberText } from './customer-messages';
import { CustomerQueues, QueuePage } from './customer-queues';
import { QueueEvents } from './queue-events';
import { QueueMoveTask } from './queue-move-task.entity';
import { QueueMoveTasks, taskHandle } from './queue-move-tasks';
import { QueueRequestCounts } from './queue-request-counts.service';
import { QueueStore } from './queue-store';
import { Queue, QueueKind } from './queue.entity';
import { DEFAULT_SETTINGS } from './sqs-attributes';
import { SqsError } from './sqs-error';
import { MessageAttribute, Receipt, messageSize, parseReceiptHandle, receiptHandle } from './sqs-messages';
import { Caller, SqsOperations } from './sqs-operations';

const BASE = 'http://localhost:3003';
const REGION = 'tn-tunis-1';
const ACCOUNT = '000000000001';
const URL_ = `${BASE}/${ACCOUNT}/orders`;

const ORDERS: Queue = Object.assign(new Queue(), {
  id: 'queue-orders',
  accountId: ACCOUNT,
  name: 'orders',
  kind: QueueKind.CUSTOMER,
  functionId: null,
  fifo: false,
  ...DEFAULT_SETTINGS,
  createdAt: new Date('2026-10-23T08:00:00Z'),
  updatedAt: new Date('2026-10-23T08:00:00Z'),
});

/** A message the queue holds before a request, as the table writes it. */
interface Held {
  id: string;
  messageId: string;
  body: string;
  messageGroupId?: string;
  deduplicationId?: string;
  sequenceNumber?: string;
  meta: { senderId?: string; messageAttributes?: Record<string, MessageAttribute> };
  sentAt: string;
  receiveCount: number;
  firstReceivedAt?: string;
  visibleAt?: string;
  deadLetterOf?: Received['deadLetterOf'];
}

/** A move of the queue's messages, just started. */
const MOVE: QueueMoveTask = Object.assign(new QueueMoveTask(), {
  id: '10f57157-fc38-4da9-a113-4de7e12d05dd',
  destinationArn: null,
  reach: null,
  maxPerSecond: null,
  status: 'RUNNING' as const,
  toMove: 12,
  moved: 0,
  failureReason: null,
  startedAt: new Date('2026-10-23T08:00:00Z'),
  endedAt: null,
});

/** A request to an operation and its answer or refusal, as sqs-examples.json writes them. */
interface Example {
  title: string;
  operation: string;
  input: Record<string, unknown>;
  queue?: Partial<Queue>;
  holds?: Held[];
  at?: string;
  answer?: Record<string, unknown>;
  refused?: { status: number; type: string; message: string };
  kept?: unknown[];
  notLookedFor?: boolean;
}

const table = JSON.parse(readFileSync(join(__dirname, 'sqs-examples.json'), 'utf8')) as Record<'operations' | 'fifo', Record<string, Example[]>>;

/** The table's placeholders filled with this test's endpoint, account, region and key, and the queue of that name; {x*N}, N x's. */
function filled<T>(value: T, queue = 'orders'): T {
  if (typeof value === 'string') {
    const many = /^\{x\*(\d+)\}$/.exec(value);
    if (many) return 'x'.repeat(Number(many[1])) as T;
    return value
      .replaceAll('{queueUrl}', `{endpoint}/{account}/${queue}`)
      .replaceAll('{endpoint}', BASE)
      .replaceAll('{account}', ACCOUNT)
      .replaceAll('{region}', REGION)
      .replaceAll('{keyId}', 'AKFFAAAAAAAAAAAAAAAA') as T;
  }
  if (Array.isArray(value)) return value.map((item) => filled(item as unknown, queue)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, filled(item as unknown, queue)])) as T;
  return value;
}

/** An answer with each {messageId} the ID of the message kept, in order, and {sequenceNumber} the number of the last one named. */
function withIds(value: unknown, sent: Sent[]): unknown {
  let next = 0;
  const each = (item: unknown): unknown => {
    if (item === '{messageId}') return sent[next++]?.messageId;
    if (item === '{sequenceNumber}') return sent[next - 1]?.sequenceNumber;
    if (Array.isArray(item)) return item.map(each);
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, each(inner)]));
    return item;
  };
  return each(value);
}

const received = (n: number, extra: Partial<Received> = {}): Received => ({
  id: String(100 + n),
  messageId: `6b5a8a52-6f0b-4c3e-9d4e-3c4b8f1e2a${String(n).padStart(2, '0')}`,
  body: `message ${n}`,
  meta: { senderId: 'AKFFAAAAAAAAAAAAAAAA' },
  sentAt: new Date('2026-10-23T08:00:00Z'),
  receiveCount: 1,
  firstReceivedAt: new Date('2026-10-23T08:00:05Z'),
  sizeBytes: Buffer.byteLength(`message ${n}`),
  ...extra,
});

/**
 * The messages a table's case holds, as the database would answer for them at its time: a receive takes those that can
 * be received, the oldest first, each hidden for the visibility timeout and its receive counted; the counts and a
 * visibility changed as its SQL has them.
 */
function heldQueue(holds: Held[], at: string) {
  const now = Date.parse(at);
  const messages = holds.map((message) => ({ ...message, visibleAt: Date.parse(message.visibleAt ?? message.sentAt) }));
  const names = (receipt: { id: string; receiveCount: number; messageId: string }) => (message: (typeof messages)[number]) =>
    message.id === receipt.id && message.receiveCount === receipt.receiveCount && message.messageId === receipt.messageId;
  return {
    receive: (max: number, visibility: number): Received[] =>
      messages
        .filter((message) => message.visibleAt <= now)
        .slice(0, max)
        .map((message) => {
          message.receiveCount += 1;
          message.firstReceivedAt ??= at;
          message.visibleAt = now + visibility * 1000;
          return {
            id: message.id,
            messageId: message.messageId,
            body: message.body,
            messageGroupId: message.messageGroupId,
            deduplicationId: message.deduplicationId,
            sequenceNumber: message.sequenceNumber,
            meta: message.meta,
            sentAt: new Date(message.sentAt),
            receiveCount: message.receiveCount,
            ...(message.deadLetterOf ? { deadLetterOf: message.deadLetterOf } : {}),
            firstReceivedAt: new Date(message.firstReceivedAt),
            sizeBytes: messageSize(message.body, message.meta.messageAttributes ?? {}),
          };
        }),
    counts: () => ({
      visible: messages.filter((message) => message.visibleAt <= now).length,
      notVisible: messages.filter((message) => message.visibleAt > now && message.receiveCount > 0).length,
      delayed: messages.filter((message) => message.visibleAt > now && message.receiveCount === 0).length,
    }),
    changeVisibility: (receipt: { id: string; receiveCount: number; messageId: string }, timeout: number): boolean => {
      const message = messages.find((held) => names(receipt)(held) && held.visibleAt > now);
      if (message) message.visibleAt = now + timeout * 1000;
      return message !== undefined;
    },
    // A FIFO queue refuses the receipt of a message still there, received again since or visible again.
    expired: (receipts: Receipt[]): Receipt[] =>
      receipts.filter((receipt) => messages.some((message) => message.id === receipt.id && (!names(receipt)(message) || message.visibleAt <= now))),
  };
}

/**
 * The database's side, as each test sets it: the queues are found by name; what is sent is kept in `sent`. A table's
 * case gives what its queue holds and when it is asked, `holds` and `at`, and its settings, `queue`; another test, what
 * each receive answers, `receives`.
 */
function setup(options: { bytes?: number; receives?: Received[][]; holds?: Held[]; at?: string; queue?: Partial<Queue> } = {}) {
  const sent: Outgoing[] = [];
  const answered: Sent[] = [];
  const receives = [...(options.receives ?? [])];
  const held = heldQueue(options.holds ?? [], options.at ?? new Date().toISOString());
  const orders: Queue = Object.assign(new Queue(), { ...ORDERS, ...options.queue });
  const queues = {
    find: jest.fn(async (accountId: string, name: string) => (accountId === ACCOUNT && name === orders.name ? orders : null)),
    create: jest.fn(async (accountId: string, name: string, settings: object, _plan: object, _region: string, alongside?: (manager: EntityManager, queue: Queue) => Promise<void>) => {
      const queue = Object.assign(new Queue(), { ...ORDERS, id: `queue-${name}`, accountId, name, ...settings });
      await alongside?.({} as EntityManager, queue);
      return { queue, created: true };
    }),
    setAttributes: jest.fn(async () => undefined),
    changePolicy: jest.fn(async (queue: Queue, change: (policy: string | null) => string | null) => void (queue.policy = change(queue.policy))),
    list: jest.fn(async () => ({ queues: [ORDERS] })),
    sourcesOf: jest.fn(async (): Promise<QueuePage> => ({ queues: [] })),
    delete: jest.fn(async () => undefined),
    purge: jest.fn(async () => undefined),
    counts: jest.fn(async () => held.counts()),
    send: jest.fn(async (queue: Queue, messages: Outgoing[]): Promise<Sent[]> => {
      const kept = messages.map(({ messageId }, n) => ({ messageId, repeated: false, ...(queue.fifo ? { sequenceNumber: sequenceNumberText(String(sent.length + n + 1)) } : {}) }));
      sent.push(...messages);
      answered.push(...kept);
      return kept;
    }),
    receive: jest.fn(async (_queue: Queue, max: number, visibility: number, _now: Date, _attempt?: string) => (options.receives ? (receives.shift() ?? []) : held.receive(max, visibility))),
    deleteMessages: jest.fn(async (queue: Queue, receipts: Receipt[]): Promise<Receipt[]> => (queue.fifo ? held.expired(receipts) : [])),
    changeVisibility: jest.fn(async (_queue: Queue, receipt: { id: string; receiveCount: number; messageId: string }, timeout: number) => held.changeVisibility(receipt, timeout)),
  };
  const store = { accountBytes: jest.fn(async () => options.bytes ?? 0) };
  const events = { wait: jest.fn(async (): Promise<void> => undefined) };
  const audit = { record: jest.fn(async (_event: object): Promise<void> => undefined) };
  const counts = { count: jest.fn() };
  // Each queue's tags by its ID, checked by AWS's rules as FF's tags' service checks them.
  const tagged = new Map<string, Record<string, string>>();
  const checked = (existing: Record<string, string>, adding: Record<string, string>) => {
    const problem = tagsProblem(existing, adding);
    if (problem) throw new BadRequestException(problem);
  };
  const tags = {
    of: jest.fn(async ({ id }: Tagged) => ({ ...tagged.get(id) })),
    tag: jest.fn(async (_account: string, { id }: Tagged, adding: Record<string, string>, _by?: object) => {
      checked(tagged.get(id) ?? {}, adding);
      tagged.set(id, { ...tagged.get(id), ...adding });
    }),
    untag: jest.fn(async (_account: string, { id }: Tagged, keys: string[], _by?: object) => {
      tagged.set(id, Object.fromEntries(Object.entries(tagged.get(id) ?? {}).filter(([key]) => !keys.includes(key))));
    }),
    putNew: jest.fn(async (_manager: EntityManager, _account: string, { id }: Tagged, adding: Record<string, string>) => {
      checked({}, adding);
      tagged.set(id, adding);
    }),
  };
  const move = { ...MOVE, queueId: ORDERS.id };
  const moves = {
    start: jest.fn(async (_queue: Queue, asked: object, _now: Date): Promise<QueueMoveTask> => Object.assign(new QueueMoveTask(), move, asked)),
    latest: jest.fn(async (_queue: Queue, _max: number): Promise<QueueMoveTask[]> => []),
    cancel: jest.fn(async (_queue: Queue, _id: string, _now: Date): Promise<QueueMoveTask> => Object.assign(new QueueMoveTask(), move, { status: 'CANCELLED', moved: 4 })),
  };
  const operations = new SqsOperations(
    queues as unknown as CustomerQueues,
    store as unknown as QueueStore,
    events as unknown as QueueEvents,
    audit as unknown as AuditService,
    counts as unknown as QueueRequestCounts,
    tags as unknown as ResourceTagsService,
    moves as unknown as QueueMoveTasks,
    BASE,
    REGION,
  );
  return { operations, queues, store, events, sent, answered, audit, counts, tags, moves };
}

const caller = (extra: Partial<Caller> = {}): Caller => ({ accountId: ACCOUNT, keyId: 'AKFFAAAAAAAAAAAAAAAA', readOnly: false, plan: plan(), ...extra });

async function refusal(promise: Promise<unknown>): Promise<{ type: string; message: string; status: number }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SqsError) return { type: error.type, message: error.message, status: error.status };
    throw error;
  }
  throw new Error('not refused');
}

/**
 * Each case of the table's group, on a queue that holds what the case says: its answer, or its refusal, and what a send
 * kept, none when refused, each named by its title. Answers each case's stand-ins, for what only FF checks.
 */
async function answersAsTheTableSays(group: string, part: keyof typeof table = 'operations'): Promise<Array<ReturnType<typeof setup>>> {
  const ran: Array<ReturnType<typeof setup>> = [];
  for (const example of table[part][group]) {
    const queue: Partial<Queue> = { ...(part === 'fifo' ? { name: 'orders.fifo', fifo: true } : {}), ...example.queue };
    const stage = setup({ holds: example.holds && filled(example.holds), at: example.at, queue });
    ran.push(stage);
    const call = stage.operations.run(example.operation, filled(example.input, queue.name), caller());
    if (example.refused) {
      expect([example.title, await refusal(call)]).toEqual([example.title, filled(example.refused)]);
      if (example.notLookedFor) expect([example.title, stage.queues.find.mock.calls]).toEqual([example.title, []]);
    } else {
      expect([example.title, await call]).toEqual([example.title, withIds(filled(example.answer, queue.name), stage.answered)]);
    }
    expect([example.title, stage.sent.map(({ messageId, ...kept }) => ({ messageId: /^[0-9a-f-]{36}$/.test(messageId), ...kept }))]).toEqual([
      example.title,
      filled(example.kept ?? []).map((kept) => ({ messageId: true, ...(kept as object) })),
    ]);
  }
  return ran;
}

describe("SQS's operations on an account's queues", () => {
  describe('which operations, for which key', () => {
    it("answers UnsupportedOperation for names SQS doesn't have", async () => {
      await answersAsTheTableSays('unsupported');
    });

    it('lets a read-only key read the queues and receive, but not send, delete or change them', async () => {
      const { operations } = setup();
      const reader = caller({ readOnly: true });
      await expect(operations.run('GetQueueUrl', { QueueName: 'orders' }, reader)).resolves.toEqual({ QueueUrl: URL_ });
      await expect(operations.run('ReceiveMessage', { QueueUrl: URL_ }, reader)).resolves.toEqual({});
      await expect(operations.run('ListQueueTags', { QueueUrl: URL_ }, reader)).resolves.toEqual({});
      for (const operation of ['SendMessage', 'DeleteMessage', 'CreateQueue', 'DeleteQueue', 'PurgeQueue', 'SetQueueAttributes', 'AddPermission', 'RemovePermission', 'StartMessageMoveTask', 'CancelMessageMoveTask', 'ChangeMessageVisibility', 'TagQueue', 'UntagQueue']) {
        expect(await refusal(operations.run(operation, { QueueUrl: URL_ }, reader))).toMatchObject({ type: 'AccessDenied', status: 403 });
      }
    });
  });

  describe("a queue's URL", () => {
    it('is <endpoint>/<account>/<name>, and any host reaches it by its path', async () => {
      for (const { queues } of await answersAsTheTableSays('anyHost')) expect(queues.find.mock.calls).toEqual([[ACCOUNT, 'orders']]);
    });

    it("names another account's queue as one that doesn't exist, without looking for it", async () => {
      await answersAsTheTableSays('notThere');
    });

    it("answers GetQueueUrl for the account's own queues only", async () => {
      await answersAsTheTableSays('queueUrl');
    });
  });

  describe('CreateQueue', () => {
    it("makes a queue with the attributes given, within the plan's queues, and answers its URL", async () => {
      const { operations, queues } = setup();
      await expect(operations.run('CreateQueue', { QueueName: 'invoices', Attributes: { VisibilityTimeout: '60' } }, caller())).resolves.toEqual({
        QueueUrl: `${BASE}/${ACCOUNT}/invoices`,
      });
      expect(queues.create).toHaveBeenCalledWith(ACCOUNT, 'invoices', { visibilityTimeout: 60 }, { limit: plan().limits.queues, fifoLimit: plan().limits.fifoQueues, name: plan().name }, REGION, undefined);
    });

    it('makes a queue with its tags, kept in the transaction that makes it, which its entry in the audit log names', async () => {
      const { operations, tags, audit } = setup();
      await operations.run('CreateQueue', { QueueName: 'invoices', tags: { team: 'billing', stage: 'dev' } }, caller());

      expect(tags.putNew).toHaveBeenCalledWith({}, ACCOUNT, { kind: 'queue', id: 'queue-invoices', resource: 'queue:invoices' }, { team: 'billing', stage: 'dev' });
      expect(audit.record).toHaveBeenCalledWith({ accountId: ACCOUNT, action: 'queue.create', resource: 'queue:invoices', details: { attributes: {}, tags: { team: 'billing', stage: 'dev' } } });
    });

    it('refuses tags SQS would refuse', async () => {
      const { operations } = setup();
      expect(await refusal(operations.run('CreateQueue', { QueueName: 'invoices', tags: { 'aws:team': 'billing' } }, caller()))).toMatchObject({
        type: 'InvalidParameterValue',
        message: 'The key aws:team starts with aws:, which AWS keeps for its own tags.',
      });
      expect((await refusal(operations.run('CreateQueue', { QueueName: 'invoices', tags: ['team'] }, caller()))).message).toBe(
        "Value for parameter tags is invalid. Reason: It must map each tag's key to its value, a string.",
      );
    });
  });

  describe('a FIFO queue', () => {
    it("is made under a name ending with .fifo with the attribute FifoQueue, within the plan's, and keeps its own attributes", async () => {
      const [made] = await answersAsTheTableSays('made', 'fifo');
      const allowance = { limit: plan().limits.queues, fifoLimit: plan().limits.fifoQueues, name: plan().name };
      expect(made.queues.create).toHaveBeenCalledWith(ACCOUNT, 'invoices.fifo', { contentBasedDeduplication: true }, allowance, REGION, undefined);
      await answersAsTheTableSays('attributes', 'fifo');
    });

    it("keeps a message with its group and its deduplication ID, and answers its number; refuses one without them, or with a delay of its own", async () => {
      await answersAsTheTableSays('sendKept', 'fifo');
      await answersAsTheTableSays('sendRefused', 'fifo');
    });

    it("answers a message sent again with the first one's ID and number, and the MD5 sum of what was sent, which the SDKs check", async () => {
      const { operations, queues } = setup({ queue: { name: 'orders.fifo', fifo: true } });
      queues.send.mockResolvedValueOnce([{ messageId: 'the-first', sequenceNumber: '10000000000000000001', repeated: true }]);

      await expect(
        operations.run('SendMessage', { QueueUrl: `${URL_}.fifo`, MessageBody: 'message', MessageGroupId: 'customer-42', MessageDeduplicationId: 'order-1' }, caller()),
      ).resolves.toEqual({ MessageId: 'the-first', MD5OfMessageBody: '78e731027d8fd50ed642340b7c9a63b3', SequenceNumber: '10000000000000000001' });
    });

    it("gives a message's group, deduplication ID and number back, and names its attempt to each look of a long poll", async () => {
      const [{ queues }] = await answersAsTheTableSays('received', 'fifo');
      expect(queues.receive.mock.calls.map(([, , , , attempt]) => attempt)).toEqual(['attempt-1']);

      const polled = setup({ queue: { name: 'orders.fifo', fifo: true }, receives: [[], [received(1)]] });
      await polled.operations.run('ReceiveMessage', { QueueUrl: `${URL_}.fifo`, WaitTimeSeconds: 5, ReceiveRequestAttemptId: 'attempt-2' }, caller());
      expect(polled.queues.receive.mock.calls.map(([, , , , attempt]) => attempt)).toEqual(['attempt-2', 'attempt-2']);
    });

    it('refuses to delete by a receipt handle whose time has passed, which counts no message deleted', async () => {
      const ran = await answersAsTheTableSays('deleted', 'fifo');
      expect(ran.map(({ counts }) => (counts.count.mock.calls[0][0] as { deleted: number }).deleted)).toEqual([1, 0, 0, 1, 0]);
    });
  });

  describe("a queue's tags, as SQS's", () => {
    const by = { actor: { id: 'access_key:AKFFAAAAAAAAAAAAAAAA', label: 'access key AKFFAAAAAAAAAAAAAAAA' }, ip: '10.0.0.7' };

    it('puts tags, a key there taking its new value, removes them by key, and lists them, none when there are none; each change under its caller', async () => {
      const { operations, tags } = setup();
      expect(await operations.run('ListQueueTags', { QueueUrl: URL_ }, caller())).toEqual({});

      await operations.run('TagQueue', { QueueUrl: URL_, Tags: { team: 'shop', stage: 'dev' } }, caller(by));
      await operations.run('TagQueue', { QueueUrl: URL_, Tags: { stage: 'prod' } }, caller(by));
      expect(await operations.run('ListQueueTags', { QueueUrl: URL_ }, caller())).toEqual({ Tags: { team: 'shop', stage: 'prod' } });
      await operations.run('UntagQueue', { QueueUrl: URL_, TagKeys: ['team', 'never-there'] }, caller(by));

      expect(await operations.run('ListQueueTags', { QueueUrl: URL_ }, caller())).toEqual({ Tags: { stage: 'prod' } });
      const orders = { kind: 'queue', id: 'queue-orders', resource: 'queue:orders' };
      expect(tags.tag).toHaveBeenCalledWith(ACCOUNT, orders, { stage: 'prod' }, by);
      expect(tags.untag).toHaveBeenCalledWith(ACCOUNT, orders, ['team', 'never-there'], by);
    });

    it("refuses what SQS refuses: a tag AWS wouldn't take or past 50, InvalidParameterValue; none given, MissingParameter; another queue's, QueueDoesNotExist", async () => {
      const { operations } = setup();
      const refused = async (operation: string, input: Record<string, unknown>) => {
        const { type, message } = await refusal(operations.run(operation, { QueueUrl: URL_, ...input }, caller()));
        return `${type}: ${message}`;
      };

      expect(await refused('TagQueue', { Tags: { 'a<b': 'x' } })).toBe("InvalidParameterValue: The key a<b holds a character a tag can't: letters, digits, spaces and + - = . _ : / @ only.");
      expect(await refused('TagQueue', { Tags: Object.fromEntries(Array.from({ length: 51 }, (_, n) => [`k${n}`, 'v'])) })).toBe(
        'InvalidParameterValue: A resource has at most 50 tags: these would make it 51.',
      );
      expect(await refused('TagQueue', { Tags: { team: 7 } })).toBe("InvalidParameterValue: Value for parameter Tags is invalid. Reason: It must map each tag's key to its value, a string.");
      expect(await refused('TagQueue', {})).toBe('MissingParameter: The request must contain the parameter Tags.');
      expect(await refused('UntagQueue', { TagKeys: [] })).toBe('MissingParameter: The request must contain the parameter TagKeys.');
      expect(await refused('UntagQueue', { TagKeys: [7] })).toBe('InvalidParameterValue: Value for parameter TagKeys is invalid. Reason: Each tag key must be a string.');
      expect(await refused('ListQueueTags', { QueueUrl: `${BASE}/000000000002/orders` })).toBe('QueueDoesNotExist: The specified queue does not exist.');
    });
  });

  describe('SendMessage', () => {
    it('keeps the message, and answers its ID and the MD5 sums of its body and attributes', async () => {
      await answersAsTheTableSays('sendKept');
    });

    it("takes the queue's delay when the message names none, and refuses one past 15 minutes", async () => {
      await answersAsTheTableSays('sendDelay');
    });

    it("refuses a message larger than the queue's maximum, and FIFO queues' parameters", async () => {
      await answersAsTheTableSays('sendRefused');
    });

    it("refuses a message once the account's messages hold the plan's storage, its asynchronous calls among them", async () => {
      const limit = plan().limits.queueStorageMb * 1024 * 1024;
      const { operations, sent } = setup({ bytes: limit - 3 });
      await operations.run('SendMessage', { QueueUrl: URL_, MessageBody: 'abc' }, caller());
      expect(await refusal(operations.run('SendMessage', { QueueUrl: URL_, MessageBody: 'abcd' }, caller()))).toMatchObject({ type: 'OverLimit', status: 400 });
      expect(sent).toHaveLength(1);
    });

    it("gives each message without a trace of its own the request's X-Amzn-Trace-Id, as SQS keeps it; a message's own stays", async () => {
      const { operations, sent } = setup();
      const traced = caller({ traceHeader: 'Root=1-6730a1f2-0123456789abcdef01234567;Parent=53995c3f42cd8ad8;Sampled=0' });
      const own = { AWSTraceHeader: { DataType: 'String', StringValue: 'Root=1-6730a1f2-fedcba9876543210fedcba98' } };

      await operations.run('SendMessage', { QueueUrl: URL_, MessageBody: 'a' }, traced);
      await operations.run('SendMessageBatch', { QueueUrl: URL_, Entries: [{ Id: 'b', MessageBody: 'b' }, { Id: 'c', MessageBody: 'c', MessageSystemAttributes: own }] }, traced);
      await operations.run('SendMessage', { QueueUrl: URL_, MessageBody: 'd' }, caller({ traceHeader: 'Sampled=1' }));
      await operations.run('SendMessage', { QueueUrl: URL_, MessageBody: 'e' }, caller());

      expect(sent.map(({ body, meta }) => [body, meta.systemAttributes?.AWSTraceHeader?.StringValue ?? null])).toEqual([
        ['a', 'Root=1-6730a1f2-0123456789abcdef01234567'],
        ['b', 'Root=1-6730a1f2-0123456789abcdef01234567'],
        ['c', 'Root=1-6730a1f2-fedcba9876543210fedcba98'],
        ['d', null],
        ['e', null],
      ]);
    });
  });

  describe("a message's group", () => {
    it('is kept and given back on a standard queue, a message at a time or ten, and refused as SQS refuses one', async () => {
      await answersAsTheTableSays('messageGroup');
    });
  });

  describe('SendMessageBatch', () => {
    it('keeps every entry in one write, and answers each by its ID', async () => {
      const [{ queues }] = await answersAsTheTableSays('batchKept');
      expect(queues.send).toHaveBeenCalledTimes(1);
    });

    it("answers an entry SQS would refuse as failed, and keeps the others", async () => {
      await answersAsTheTableSays('batchFailedEntry');
    });

    it("refuses a batch as SQS does: empty, more than ten, an ID twice or not SQS's, over 1 MiB together", async () => {
      await answersAsTheTableSays('batchRefused');
    });
  });

  describe('ReceiveMessage', () => {
    it('answers the messages there are, with their receipt handles and MD5 sums, and no attributes not asked for', async () => {
      const [{ queues, events }] = await answersAsTheTableSays('received');
      expect(queues.receive).toHaveBeenCalledWith(ORDERS, 10, 45, expect.any(Date), undefined);
      expect(events.wait).not.toHaveBeenCalled();
    });

    it("answers the system attributes asked for, All or by name, as SQS's newer and older parameters name them", async () => {
      await answersAsTheTableSays('systemAttributes');
    });

    it('answers the message attributes asked for, All, by name or by prefix, and the MD5 sum of those it answers', async () => {
      await answersAsTheTableSays('messageAttributes');
    });

    it("waits for the queue's news when none are there and the receive waits, then receives again", async () => {
      const { operations, queues, events } = setup({ receives: [[], [received(1)]] });
      const answer = await operations.run('ReceiveMessage', { QueueUrl: URL_, WaitTimeSeconds: 20 }, caller());
      expect((answer.Messages as unknown[]).length).toBe(1);
      expect(events.wait).toHaveBeenCalledTimes(1);
      expect(events.wait).toHaveBeenCalledWith(ORDERS.id, expect.any(Number), undefined);
      expect(queues.receive).toHaveBeenCalledTimes(2);
    });

    it('answers no messages at once without a wait, and ends its wait when the client goes', async () => {
      const once = setup();
      await expect(once.operations.run('ReceiveMessage', { QueueUrl: URL_ }, caller())).resolves.toEqual({});
      expect(once.events.wait).not.toHaveBeenCalled();
      const gone = new AbortController();
      const waiting = setup();
      waiting.events.wait.mockImplementation(async () => {
        gone.abort();
      });
      await expect(waiting.operations.run('ReceiveMessage', { QueueUrl: URL_, WaitTimeSeconds: 20 }, caller({ signal: gone.signal }))).resolves.toEqual({});
      expect(waiting.events.wait).toHaveBeenCalledTimes(1);
    });

    it("refuses SQS's out-of-range parameters", async () => {
      await answersAsTheTableSays('receiveRefused');
    });
  });

  describe('DeleteMessage and ChangeMessageVisibility', () => {
    const handle = receiptHandle({ id: '101', receiveCount: 1, messageId: '6b5a8a52-6f0b-4c3e-9d4e-3c4b8f1e2a01' });

    it("deletes the message its receipt handle names, and refuses a handle no receive gave", async () => {
      const [{ queues }] = await answersAsTheTableSays('deleted');
      expect(queues.deleteMessages).toHaveBeenCalledWith(ORDERS, [parseReceiptHandle(handle)], expect.any(Date));
    });

    it('answers each entry of a batch, a failed one beside the others', async () => {
      const [{ queues }] = await answersAsTheTableSays('deleteBatch');
      expect(queues.deleteMessages).toHaveBeenCalledWith(ORDERS, [parseReceiptHandle(handle)], expect.any(Date));
    });

    it('changes a received message\'s visibility, and answers MessageNotInflight for one not received any more', async () => {
      const [{ queues }] = await answersAsTheTableSays('visibility');
      expect(queues.changeVisibility).toHaveBeenCalledWith(ORDERS, parseReceiptHandle(handle), 120, expect.any(Date));
    });
  });

  describe("a key's reach", () => {
    const naming = (queues: string[] | null, buckets: string[] | null = null, functions: string[] | null = null) => caller({ reach: { buckets, queues, topics: null, functions } });

    it('lets a key that names queues reach those alone, refusing another before it is looked for, as IAM refuses one', async () => {
      const { operations, queues } = setup();
      const key = naming(['invoices']);
      expect(await refusal(operations.run('SendMessage', { QueueUrl: URL_, MessageBody: 'x' }, key))).toMatchObject({
        type: 'AccessDenied',
        status: 403,
        message: `Access to the resource ${URL_} is denied: the access key names the queues it reaches, and not this one.`,
      });
      expect(queues.find).not.toHaveBeenCalled();
      expect((await refusal(operations.run('GetQueueUrl', { QueueName: 'orders' }, key))).type).toBe('AccessDenied');
      expect((await refusal(operations.run('CreateQueue', { QueueName: 'orders' }, key))).type).toBe('AccessDenied');
      await expect(operations.run('ListQueues', {}, key)).resolves.toEqual({});
      await expect(operations.run('GetQueueUrl', { QueueName: 'orders' }, naming(['orders']))).resolves.toEqual({ QueueUrl: URL_ });
    });

    it('lets a key that names buckets or functions alone reach no queue, and one that names nothing every one', async () => {
      const { operations } = setup();
      expect((await refusal(operations.run('GetQueueUrl', { QueueName: 'orders' }, naming(null, ['photos'])))).type).toBe('AccessDenied');
      expect((await refusal(operations.run('GetQueueUrl', { QueueName: 'orders' }, naming(null, null, ['thumbnails'])))).type).toBe('AccessDenied');
      await expect(operations.run('GetQueueUrl', { QueueName: 'orders' }, naming(null))).resolves.toEqual({ QueueUrl: URL_ });
    });

    it("tells the caller what its key used, by SQS's names: a queue it reached, the account's for ListQueues; nothing refused, nor a queue that isn't there", async () => {
      const { operations } = setup();
      const used: string[] = [];
      const noting = (extra: Partial<Caller> = {}) => caller({ used: (operation, queue) => void used.push(`${operation} ${queue || '(the account)'}`), ...extra });

      await operations.run('SendMessage', { QueueUrl: URL_, MessageBody: 'x' }, noting());
      await operations.run('ReceiveMessage', { QueueUrl: URL_ }, noting({ readOnly: true }));
      await operations.run('ListQueues', {}, noting());
      await refusal(operations.run('SendMessage', { QueueUrl: URL_, MessageBody: 'x' }, noting({ readOnly: true })));
      await refusal(operations.run('SendMessage', { QueueUrl: URL_, MessageBody: 'x' }, noting({ reach: { buckets: null, queues: ['invoices'], topics: null, functions: null } })));
      await refusal(operations.run('GetQueueUrl', { QueueName: 'gone' }, noting()));

      expect(used).toEqual(['SendMessage orders', 'ReceiveMessage orders', 'ListQueues (the account)']);
    });
  });

  it('writes each change of a queue in the audit log, as the caller given: made, changed, purged and deleted, but not made again', async () => {
    const { operations, queues, audit } = setup();
    const key = caller({ actor: { id: 'access_key:AKFFAAAAAAAAAAAAAAAA', label: 'access key AKFFAAAAAAAAAAAAAAAA' }, ip: '203.0.113.7' });

    await operations.run('CreateQueue', { QueueName: 'invoices', Attributes: { DelaySeconds: '5' } }, key);
    queues.create.mockResolvedValueOnce({ queue: ORDERS, created: false });
    await operations.run('CreateQueue', { QueueName: 'orders' }, key);
    await operations.run('SetQueueAttributes', { QueueUrl: URL_, Attributes: { VisibilityTimeout: '60' } }, key);
    await operations.run('PurgeQueue', { QueueUrl: URL_ }, key);
    await operations.run('DeleteQueue', { QueueUrl: URL_ }, caller());

    const who = { actor: key.actor, ip: '203.0.113.7' };
    expect(audit.record.mock.calls.map(([event]) => event)).toEqual([
      { accountId: ACCOUNT, action: 'queue.create', resource: 'queue:invoices', details: { attributes: { delaySeconds: 5 } }, ...who },
      { accountId: ACCOUNT, action: 'queue.update', resource: 'queue:orders', details: { attributes: { visibilityTimeout: 60 } }, ...who },
      { accountId: ACCOUNT, action: 'queue.purge', resource: 'queue:orders', ...who },
      // FF's API names no caller: the audit log takes its request's.
      { accountId: ACCOUNT, action: 'queue.delete', resource: 'queue:orders' },
    ]);
  });

  it("lists the queues whose dead-letter queue it is, by pages, those the key reaches alone, under SQS's name for the list", async () => {
    const { operations, queues } = setup();
    expect(await operations.run('ListDeadLetterSourceQueues', { QueueUrl: URL_ }, caller({ readOnly: true }))).toEqual({ queueUrls: [] });
    expect(queues.sourcesOf).toHaveBeenLastCalledWith(ACCOUNT, 'arn:aws:sqs:tn-tunis-1:000000000001:orders', 1000, undefined);

    queues.sourcesOf.mockResolvedValue({ queues: [{ ...ORDERS, name: 'jobs' }, { ...ORDERS, name: 'mail' }], nextToken: 'bWFpbA' });
    const both = { queueUrls: [URL_.replace(/orders$/, 'jobs'), URL_.replace(/orders$/, 'mail')], NextToken: 'bWFpbA' };
    expect(await operations.run('ListDeadLetterSourceQueues', { QueueUrl: URL_, MaxResults: 2, NextToken: 'YQ' }, caller())).toEqual(both);
    expect(queues.sourcesOf).toHaveBeenLastCalledWith(ACCOUNT, 'arn:aws:sqs:tn-tunis-1:000000000001:orders', 2, 'YQ');
    const reach = { buckets: null, queues: ['orders', 'mail'], topics: null, functions: null };
    expect(await operations.run('ListDeadLetterSourceQueues', { QueueUrl: URL_ }, caller({ reach }))).toEqual({ ...both, queueUrls: [both.queueUrls[1]] });
  });

  describe("a dead-letter queue's messages sent back", () => {
    const DEAD = `arn:aws:sqs:${REGION}:${ACCOUNT}:orders`;
    const notThere = (parameter: string) => ({ type: 'ResourceNotFoundException', status: 404, message: `The resource that you specified for the ${parameter} parameter doesn't exist.` });
    const ofOthers = (stage: ReturnType<typeof setup>) => stage.queues.sourcesOf.mockResolvedValue({ queues: [{ ...ORDERS, id: 'queue-jobs', name: 'jobs' }] });

    it('starts a move to where each came from, or to one queue, at the rate asked, and gives its handle; noted in the audit log', async () => {
      const stage = setup();
      ofOthers(stage);
      expect(await stage.operations.run('StartMessageMoveTask', { SourceArn: DEAD }, caller())).toEqual({ TaskHandle: taskHandle(MOVE.id, DEAD) });
      expect(stage.moves.start).toHaveBeenLastCalledWith(ORDERS, { destinationArn: null, reach: null, maxPerSecond: null }, expect.any(Date));
      expect(stage.audit.record).toHaveBeenLastCalledWith(
        expect.objectContaining({ action: 'queue.start_move_task', resource: 'queue:orders', details: { task: MOVE.id, toMove: 12, destinationArn: null, maxPerSecond: null } }),
      );

      const jobs = `arn:aws:sqs:${REGION}:${ACCOUNT}:jobs`;
      stage.queues.find.mockImplementation(async (_account: string, name: string) => Object.assign(new Queue(), ORDERS, { id: `queue-${name}`, name }));
      await stage.operations.run('StartMessageMoveTask', { SourceArn: DEAD, DestinationArn: jobs, MaxNumberOfMessagesPerSecond: 500 }, caller({ reach: { buckets: null, queues: ['orders', 'jobs'], topics: null, functions: null } }));
      expect(stage.moves.start).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'orders' }), { destinationArn: jobs, reach: ['orders', 'jobs'], maxPerSecond: 500 }, expect.any(Date));
      expect(await refusal(stage.operations.run('StartMessageMoveTask', { SourceArn: DEAD, DestinationArn: DEAD }, caller()))).toMatchObject({ type: 'InvalidParameterValue' });
    });

    it("refuses, in AWS's words, what the table says, a queue no other uses and a rate past SQS's among it, and starts none", async () => {
      for (const { moves } of await answersAsTheTableSays('movesRefused')) expect(moves.start).not.toHaveBeenCalled();
      await answersAsTheTableSays('movesListed');
      const stage = setup();
      const start = (input: object, by = caller()) => refusal(stage.operations.run('StartMessageMoveTask', { ...input }, by));
      ofOthers(stage);
      for (const arn of ['orders', DEAD.replace(ACCOUNT, '000000000002'), DEAD.replace(REGION, 'us-east-1'), `${DEAD}-gone`]) {
        expect(await start({ SourceArn: arn })).toEqual(notThere('SourceArn'));
        expect(await start({ SourceArn: DEAD, DestinationArn: arn })).toEqual(notThere('DestinationArn'));
      }
      const named = caller({ reach: { buckets: null, queues: ['orders'], topics: null, functions: null } });
      expect(await start({ SourceArn: DEAD, DestinationArn: DEAD.replace('orders', 'jobs') }, named)).toMatchObject({ type: 'AccessDenied' });
      expect(stage.moves.start).not.toHaveBeenCalled();
    });

    it("lists the last moves as SQS does, a handle while one runs alone, and one of them when no number is asked", async () => {
      const stage = setup();
      const jobs = `arn:aws:sqs:${REGION}:${ACCOUNT}:jobs`;
      stage.moves.latest.mockResolvedValue([
        Object.assign(new QueueMoveTask(), MOVE),
        Object.assign(new QueueMoveTask(), MOVE, { status: 'FAILED', destinationArn: jobs, maxPerSecond: 5, failureReason: 'AWS.SimpleQueueService.NonExistentQueue', moved: 3 }),
      ]);
      const common = { SourceArn: DEAD, ApproximateNumberOfMessagesToMove: 12, StartedTimestamp: 1792742400000 };
      expect(await stage.operations.run('ListMessageMoveTasks', { SourceArn: DEAD, MaxResults: 10 }, caller({ readOnly: true }))).toEqual({
        Results: [
          { ...common, TaskHandle: taskHandle(MOVE.id, DEAD), Status: 'RUNNING', ApproximateNumberOfMessagesMoved: 0 },
          { ...common, Status: 'FAILED', DestinationArn: jobs, MaxNumberOfMessagesPerSecond: 5, ApproximateNumberOfMessagesMoved: 3, FailureReason: 'AWS.SimpleQueueService.NonExistentQueue' },
        ],
      });
      expect(stage.moves.latest).toHaveBeenLastCalledWith(ORDERS, 10);
      await stage.operations.run('ListMessageMoveTasks', { SourceArn: DEAD }, caller());
      expect(stage.moves.latest).toHaveBeenLastCalledWith(ORDERS, 1);
    });

    it("cancels the one its handle names, and refuses, in AWS's words, a handle that is none or names a queue that isn't there", async () => {
      const stage = setup();
      const cancel = (TaskHandle?: string) => stage.operations.run('CancelMessageMoveTask', { TaskHandle }, caller());
      expect(await cancel(taskHandle(MOVE.id, DEAD))).toEqual({ ApproximateNumberOfMessagesMoved: 4 });
      expect(stage.moves.cancel).toHaveBeenLastCalledWith(ORDERS, MOVE.id, expect.any(Date));
      expect(stage.audit.record).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'queue.cancel_move_task', details: { task: MOVE.id, moved: 4 } }));
      for (const handle of ['foobared', Buffer.from('null').toString('base64'), taskHandle('1', DEAD)]) {
        expect(await refusal(cancel(handle))).toEqual({ type: 'InvalidParameterValue', status: 400, message: 'Value for parameter TaskHandle is invalid.' });
      }
      expect(await refusal(cancel(taskHandle(MOVE.id, `${DEAD}-gone`)))).toEqual(notThere('SourceArn'));
      expect(await refusal(cancel())).toMatchObject({ type: 'MissingParameter' });
    });
  });

  it("keeps a permission as a statement of the queue's policy, which its attributes give, and writes both, and a policy set whole, in the audit log", async () => {
    const { operations, audit } = setup();
    const policy = async () => (await operations.run('GetQueueAttributes', { QueueUrl: URL_, AttributeNames: ['Policy'] }, caller())).Attributes as { Policy?: string };
    await operations.run('AddPermission', { QueueUrl: URL_, Label: 'shop', AWSAccountIds: ['000000000002'], Actions: ['SendMessage'] }, caller());
    const statement = { Sid: 'shop', Effect: 'Allow', Principal: { AWS: 'arn:aws:iam::000000000002:root' }, Action: 'SQS:SendMessage', Resource: 'arn:aws:sqs:tn-tunis-1:000000000001:orders' };
    expect((JSON.parse((await policy()).Policy ?? '') as { Statement: unknown }).Statement).toEqual([statement]);
    await operations.run('RemovePermission', { QueueUrl: URL_, Label: 'shop' }, caller());
    expect(await policy()).toEqual({});
    await operations.run('SetQueueAttributes', { QueueUrl: URL_, Attributes: { Policy: '{"Statement": []}' } }, caller());

    const entry = (action: string, details: object) => ({ accountId: ACCOUNT, action, resource: 'queue:orders', details });
    expect(audit.record.mock.calls.map(([event]) => event)).toEqual([
      entry('queue.add_permission', statement),
      entry('queue.remove_permission', { label: 'shop' }),
      entry('queue.update', { attributes: { policy: { Statement: [] } } }),
    ]);
  });

  describe('what each request counts, as SQS bills it and CloudWatch counts its messages', () => {
    const counted = (extra: object = {}) => ({ queueId: 'queue-orders', accountId: ACCOUNT, queueName: 'orders', requests: 1, sentSizes: [], repeated: 0, received: 0, deleted: 0, emptyReceives: 0, ...extra });

    it('bills a send each 64 KB of its messages, and counts the messages kept with their sizes, a failed entry none', async () => {
      const { operations, counts } = setup();
      await operations.run('SendMessage', { QueueUrl: URL_, MessageBody: 'x'.repeat(70_000) }, caller());
      await operations.run('SendMessageBatch', { QueueUrl: URL_, Entries: [{ Id: 'a', MessageBody: 'one' }, { Id: 'b', MessageBody: '' }, { Id: 'c', MessageBody: 'three' }] }, caller());

      expect(counts.count.mock.calls).toEqual([[counted({ requests: 2, sentSizes: [70_000] })], [counted({ sentSizes: [3, 5] })]]);
    });

    it("bills a message that repeats one a FIFO queue had, and counts it apart, as it wasn't kept", async () => {
      const { operations, counts, queues } = setup({ queue: { name: 'orders.fifo', fifo: true, contentBasedDeduplication: true } });
      queues.send.mockImplementationOnce(async (_queue, messages) => messages.map(({ messageId }, place) => ({ messageId, sequenceNumber: '10000000000000000001', repeated: place > 0 })));
      const entry = (Id: string, MessageBody: string) => ({ Id, MessageBody, MessageGroupId: 'customer-42' });
      await operations.run('SendMessageBatch', { QueueUrl: `${URL_}.fifo`, Entries: [entry('a', 'x'.repeat(40_000)), entry('b', 'x'.repeat(40_000)), entry('c', 'x'.repeat(40_000))] }, caller());

      expect(counts.count.mock.calls).toEqual([[counted({ queueName: 'orders.fifo', requests: 2, sentSizes: [40_000], repeated: 2 })]]);
    });

    it("bills a receive each 64 KB of the messages it answers, counts them, and counts one that answers none as an empty receive", async () => {
      const big = received(1, { body: 'y'.repeat(100_000), sizeBytes: 100_000 });
      const { operations, counts } = setup({ receives: [[big, received(2)], []] });
      await operations.run('ReceiveMessage', { QueueUrl: URL_, MaxNumberOfMessages: 10 }, caller());
      await operations.run('ReceiveMessage', { QueueUrl: URL_ }, caller());

      expect(counts.count.mock.calls).toEqual([[counted({ requests: 2, received: 2 })], [counted({ emptyReceives: 1 })]]);
    });

    it('counts each valid receipt handle a delete takes as a message deleted, one refused none', async () => {
      const { operations, counts } = setup();
      const handle = receiptHandle({ id: '101', receiveCount: 1, messageId: received(1).messageId });
      await operations.run('DeleteMessage', { QueueUrl: URL_, ReceiptHandle: handle }, caller());
      await operations.run('DeleteMessageBatch', { QueueUrl: URL_, Entries: [{ Id: 'a', ReceiptHandle: handle }, { Id: 'b', ReceiptHandle: 'not one' }] }, caller());

      expect(counts.count.mock.calls).toEqual([[counted({ deleted: 1 })], [counted({ deleted: 1 })]]);
    });

    it("deletes a batch's messages together, each entry answered apart: deleted, its time passed, or no receipt handle", async () => {
      const { operations, counts, queues } = setup({ queue: { name: 'orders.fifo', fifo: true } });
      queues.deleteMessages.mockImplementationOnce(async (_queue, receipts) => [receipts[1]]);
      const handles = [1, 2, 3].map((n) => receiptHandle({ id: `${100 + n}`, receiveCount: 1, messageId: received(n).messageId }));
      const entries = [...handles, 'not one'].map((ReceiptHandle, n) => ({ Id: 'abcd'[n], ReceiptHandle }));
      const answer = await operations.run('DeleteMessageBatch', { QueueUrl: `${URL_}.fifo`, Entries: entries }, caller());

      expect(queues.deleteMessages.mock.calls.map(([, receipts]) => receipts)).toEqual([handles.map(parseReceiptHandle)]);
      expect(answer).toMatchObject({ Successful: [{ Id: 'a' }, { Id: 'c' }], Failed: [{ Id: 'b', Code: 'InvalidParameterValue' }, { Id: 'd', Code: 'ReceiptHandleIsInvalid' }] });
      expect(counts.count.mock.calls).toEqual([[counted({ queueName: 'orders.fifo', deleted: 2 })]]);
    });

    it('bills a request refused once its queue is found, and counts nothing of one that names no queue there, of ListQueues, or of a read-only key refused', async () => {
      const { operations, counts } = setup();
      await refusal(operations.run('SendMessage', { QueueUrl: URL_, MessageBody: '' }, caller()));
      await operations.run('CreateQueue', { QueueName: 'invoices' }, caller());
      await refusal(operations.run('GetQueueAttributes', { QueueUrl: `${BASE}/${ACCOUNT}/nope` }, caller()));
      await operations.run('ListQueues', {}, caller());
      await refusal(operations.run('PurgeQueue', { QueueUrl: URL_ }, caller({ readOnly: true })));

      expect(counts.count.mock.calls).toEqual([[counted()], [counted({ queueId: 'queue-invoices', queueName: 'invoices' })]]);
    });
  });

  it("answers ListQueues' URLs, and GetQueueAttributes' counts", async () => {
    const { operations, queues } = setup();
    await expect(operations.run('ListQueues', { QueueNamePrefix: 'ord', MaxResults: 5 }, caller())).resolves.toEqual({ QueueUrls: [URL_] });
    expect(queues.list).toHaveBeenCalledWith(ACCOUNT, 'ord', 5, undefined);
    await answersAsTheTableSays('counts');
  });
});
