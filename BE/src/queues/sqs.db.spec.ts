/**
 * L2: customers' queues on a real PostgreSQL, through the SQS endpoint, as
 * AWS's SDK for JavaScript calls it (ADR 0010): queues made, found, listed,
 * changed and deleted; messages sent, received with their attributes, their
 * MD5 sums checked by the SDK, hidden for their visibility timeout and back
 * after it, deleted by their last receipt only; delays, batches, a long poll
 * woken by PostgreSQL's NOTIFY, two consumers never holding one message, a
 * dead-letter queue taking what was received too often, retention, purges;
 * a FIFO queue's groups in order, a repeat kept once, an old receipt refused;
 * the plan's queues and storage; tags; a read-only key and another account's. The
 * keys are FF's own, in its database. Each run works in a scratch database,
 * dropped afterwards.
 *   docker compose up -d --wait postgres && npm run test:db
 */
import 'dotenv/config';
import {
  AddPermissionCommand,
  CancelMessageMoveTaskCommand,
  ChangeMessageVisibilityCommand,
  CreateQueueCommand,
  DeleteMessageBatchCommand,
  DeleteMessageCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  ListDeadLetterSourceQueuesCommand,
  ListMessageMoveTasksCommand,
  ListQueueTagsCommand,
  ListQueuesCommand,
  PurgeQueueCommand,
  ReceiveMessageCommand,
  ReceiveMessageCommandInput,
  RemovePermissionCommand,
  SQSClient,
  SQSServiceException,
  SendMessageBatchCommand,
  SendMessageCommand,
  SetQueueAttributesCommand,
  StartMessageMoveTaskCommand,
  TagQueueCommand,
  UntagQueueCommand,
} from '@aws-sdk/client-sqs';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';
import { Account, AccountStatus } from '../accounts/entities/account.entity';
import { Principal } from '../auth/principal';
import { AuditEntry } from '../audit/audit-entry.entity';
import { AuditService } from '../audit/audit.service';
import { CreditService } from '../billing/credit.service';
import { databaseConfiguration } from '../config/configuration';
import { ScratchDatabase, createScratchDatabase } from '../database/scratch-database';
import { EncryptionService } from '../encryption/encryption.service';
import { DEFAULT_PLAN } from '../plans/plan-limits';
import { DEFAULT_PLAN_NAME, onePlan, plan } from '../plans/test-fixtures';
import { Bucket } from '../storage/bucket.entity';
import { StorageDirectory } from '../storage/storage-directory.service';
import { KeyUse } from '../storage/key-use.entity';
import { KeyUses } from '../storage/key-uses.service';
import { StorageKey } from '../storage/storage-key.entity';
import { newAccessKeyId, newSecretAccessKey } from '../storage/storage-names';
import { ResourceTag } from '../tags/resource-tag.entity';
import { ResourceTagsService } from '../tags/resource-tags.service';
import { FifoStore } from './fifo-store';
import { QueueEvents } from './queue-events';
import { QueueMoveTasks } from './queue-move-tasks';
import { QueueRequestCount } from './queue-request-count.entity';
import { QueueRequestCounts } from './queue-request-counts.service';
import { QueueStore } from './queue-store';
import { customerQueuesOf } from './test-fixtures';
import { SqsFrontDoor } from './sqs-front-door';
import { QueuesService } from './queues.service';
import { SqsOperations } from './sqs-operations';

const run = process.env.FF_DB_IT === '1' ? describe : describe.skip;
const ACCOUNT = '800000000001';
const OTHER = '800000000002';
const REGION = 'tn-tunis-1';
const BASE = 'http://sqs.localhost:3003';
/** The plan of these tests: the default plan, with 4 queues, 2 of them FIFO at most, and 1 MB of messages, to reach its limits soon. */
const PLAN = plan({ queues: 4, fifoQueues: 2, queueStorageMb: 1 });

run("customers' queues through the SQS endpoint, in FF's database (L2)", () => {
  const encryption = new EncryptionService({ getOrThrow: () => [{ id: 'test', key: randomBytes(32) }] } as unknown as ConfigService);
  let db: ScratchDatabase;
  let events: QueueEvents;
  let store: QueueStore;
  let counts: QueueRequestCounts;
  let moves: QueueMoveTasks;
  let keyUses: KeyUses;
  let frontDoor: SqsFrontDoor;
  let endpoint: string;
  const key = { id: newAccessKeyId(), secret: newSecretAccessKey() };
  const reader = { id: newAccessKeyId(), secret: newSecretAccessKey() };
  const theirs = { id: newAccessKeyId(), secret: newSecretAccessKey() };
  /** A key that names one queue, and one that names a bucket alone. */
  const ordersOnly = { id: newAccessKeyId(), secret: newSecretAccessKey() };
  const photosOnly = { id: newAccessKeyId(), secret: newSecretAccessKey() };
  let api: QueuesService;
  const clients: SQSClient[] = [];
  /** A client as a customer's code makes one: its endpoint, its region and a key, nothing else. */
  const client = (credentials = key) => {
    const made = new SQSClient({ endpoint, region: REGION, credentials: { accessKeyId: credentials.id, secretAccessKey: credentials.secret }, maxAttempts: 1 });
    clients.push(made);
    return made;
  };
  let sqs: SQSClient;
  let n = 0;
  /** A queue of its own for each test, made through the endpoint. */
  const newQueue = async (Attributes?: Record<string, string>) => (await sqs.send(new CreateQueueCommand({ QueueName: `queue-${++n}`, Attributes }))).QueueUrl as string;
  const sizes = async () =>
    Object.fromEntries(
      (
        await db.dataSource.query<Array<{ name: string; bytes: string }>>(
          'SELECT q.name, coalesce(sum(s.size_bytes), 0) AS bytes FROM queues q LEFT JOIN queue_sizes s ON s.queue_id = q.id WHERE q.account_id = $1 GROUP BY q.name',
          [ACCOUNT],
        )
      ).map((row) => [row.name, Number(row.bytes)]),
    );
  const deleteAll = async () => {
    for (const QueueUrl of (await sqs.send(new ListQueuesCommand({}))).QueueUrls ?? []) await sqs.send(new DeleteQueueCommand({ QueueUrl }));
  };
  async function failure(send: Promise<unknown>): Promise<{ name: string; code?: string; message: string }> {
    try {
      await send;
    } catch (error) {
      if (error instanceof SQSServiceException) return { name: error.name, code: (error as unknown as { Code?: string }).Code, message: error.message };
      throw error;
    }
    throw new Error('not refused');
  }

  beforeAll(async () => {
    db = await createScratchDatabase(databaseConfiguration(), 'ff_test');
    await db.dataSource.runMigrations({ transaction: 'each' });
    await db.dataSource.getRepository(Account).save([
      { id: ACCOUNT, name: 'Shop', planId: DEFAULT_PLAN, status: AccountStatus.ACTIVE },
      { id: OTHER, name: 'Other', planId: DEFAULT_PLAN, status: AccountStatus.ACTIVE },
    ]);
    const keys = db.dataSource.getRepository(StorageKey);
    const directory = new StorageDirectory(db.dataSource.getRepository(Bucket), keys, encryption);
    await keys.save([
      { id: key.id, accountId: ACCOUNT, secret: directory.sealSecret(key.id, key.secret) },
      { id: reader.id, accountId: ACCOUNT, readOnly: true, secret: directory.sealSecret(reader.id, reader.secret) },
      { id: theirs.id, accountId: OTHER, secret: directory.sealSecret(theirs.id, theirs.secret) },
      { id: ordersOnly.id, accountId: ACCOUNT, queues: ['orders'], secret: directory.sealSecret(ordersOnly.id, ordersOnly.secret) },
      { id: photosOnly.id, accountId: ACCOUNT, buckets: ['photos'], secret: directory.sealSecret(photosOnly.id, photosOnly.secret) },
    ]);
    events = new QueueEvents(db.dataSource);
    await events.onModuleInit();
    store = new QueueStore(db.dataSource, { count: () => undefined } as never, events);
    const customerQueues = customerQueuesOf(db.dataSource, events);
    counts = new QueueRequestCounts(db.dataSource.getRepository(QueueRequestCount));
    keyUses = new KeyUses(db.dataSource.getRepository(KeyUse));
    const audit = new AuditService(db.dataSource.getRepository(AuditEntry));
    const tags = new ResourceTagsService(db.dataSource.getRepository(ResourceTag), audit);
    moves = new QueueMoveTasks(db.dataSource, customerQueues, new FifoStore(db.dataSource, events), events, counts);
    const operations = new SqsOperations(customerQueues, store, events, audit, counts, tags, moves, BASE, REGION);
    // Every account on that plan, with credit, and as many requests a second as it sends: the checks of each have their own tests.
    frontDoor = new SqsFrontDoor(
      new ConfigService({ sqs: { base: BASE, region: REGION } }),
      directory,
      operations,
      onePlan(PLAN),
      { admit: async () => undefined } as unknown as CreditService,
      { increment: async () => ({ totalHits: 1, timeToExpire: 1, isBlocked: false, timeToBlockExpire: 0 }) },
      keyUses,
    );
    // FF's API over the same operations, as the module makes it.
    api = new QueuesService(
      operations,
      customerQueues,
      onePlan(PLAN),
      { admit: async () => undefined } as unknown as CreditService,
      directory,
      tags,
      moves,
      new ConfigService({ sqs: { base: BASE, region: REGION } }),
    );
    endpoint = `http://127.0.0.1:${(await frontDoor.listen(0, '127.0.0.1')).port}`;
    sqs = client();
  });

  afterAll(async () => {
    for (const made of clients) made.destroy();
    await frontDoor?.onModuleDestroy();
    await events?.onModuleDestroy();
    await db?.drop();
  });

  afterEach(deleteAll);

  describe('queues', () => {
    it('makes a queue, answers its URL under the endpoint and the account, and finds it by name', async () => {
      const made = await sqs.send(new CreateQueueCommand({ QueueName: 'orders' }));
      expect(made.QueueUrl).toBe(`${BASE}/${ACCOUNT}/orders`);
      expect((await sqs.send(new GetQueueUrlCommand({ QueueName: 'orders' }))).QueueUrl).toBe(made.QueueUrl);
      expect(await failure(sqs.send(new GetQueueUrlCommand({ QueueName: 'invoices' })))).toEqual({
        name: 'QueueDoesNotExist',
        code: 'AWS.SimpleQueueService.NonExistentQueue',
        message: 'The specified queue does not exist.',
      });
    });

    it('answers the queue there is when it is made again with the same attributes, and refuses other values', async () => {
      const first = await sqs.send(new CreateQueueCommand({ QueueName: 'orders', Attributes: { VisibilityTimeout: '60' } }));
      expect((await sqs.send(new CreateQueueCommand({ QueueName: 'orders', Attributes: { VisibilityTimeout: '60' } }))).QueueUrl).toBe(first.QueueUrl);
      expect((await sqs.send(new CreateQueueCommand({ QueueName: 'orders' }))).QueueUrl).toBe(first.QueueUrl);
      expect(await failure(sqs.send(new CreateQueueCommand({ QueueName: 'orders', Attributes: { VisibilityTimeout: '30' } })))).toEqual({
        name: 'QueueNameExists',
        code: 'QueueAlreadyExists',
        message: 'A queue already exists with the same name and a different value for attribute VisibilityTimeout',
      });
    });

    it("lists the account's queues by name, a prefix's, a page at a time", async () => {
      for (const QueueName of ['orders-eu', 'orders-us', 'invoices']) await sqs.send(new CreateQueueCommand({ QueueName }));
      expect((await sqs.send(new ListQueuesCommand({}))).QueueUrls).toEqual([`${BASE}/${ACCOUNT}/invoices`, `${BASE}/${ACCOUNT}/orders-eu`, `${BASE}/${ACCOUNT}/orders-us`]);
      const first = await sqs.send(new ListQueuesCommand({ QueueNamePrefix: 'orders', MaxResults: 1 }));
      expect(first.QueueUrls).toEqual([`${BASE}/${ACCOUNT}/orders-eu`]);
      const second = await sqs.send(new ListQueuesCommand({ QueueNamePrefix: 'orders', MaxResults: 1, NextToken: first.NextToken }));
      expect(second).toMatchObject({ QueueUrls: [`${BASE}/${ACCOUNT}/orders-us`] });
      expect(second.NextToken).toBeUndefined();
      expect((await client(theirs).send(new ListQueuesCommand({}))).QueueUrls).toBeUndefined();
    });

    it("makes the plan's queues and no more, counted under the account's lock", async () => {
      const made = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => sqs.send(new CreateQueueCommand({ QueueName: `many-${i}` }))));
      expect(made.filter((result) => result.status === 'fulfilled')).toHaveLength(PLAN.limits.queues);
      const refused = made.find((result) => result.status === 'rejected') as PromiseRejectedResult;
      expect((refused.reason as Error).name).toBe('OverLimit');
      expect((refused.reason as Error).message).toBe(`The ${DEFAULT_PLAN_NAME} plan allows 4 queues per account: delete one first.`);
    });

    it('answers its attributes, changes them, and deletes it with its messages', async () => {
      const QueueUrl = await newQueue();
      await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: 'kept' }));
      await sqs.send(new SetQueueAttributesCommand({ QueueUrl, Attributes: { VisibilityTimeout: '120', ReceiveMessageWaitTimeSeconds: '1' } }));
      const { Attributes } = await sqs.send(new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ['All'] }));
      expect(Attributes).toMatchObject({
        QueueArn: `arn:aws:sqs:${REGION}:${ACCOUNT}:queue-${n}`,
        VisibilityTimeout: '120',
        ReceiveMessageWaitTimeSeconds: '1',
        MessageRetentionPeriod: '345600',
        ApproximateNumberOfMessages: '1',
      });
      expect(Number(Attributes?.LastModifiedTimestamp)).toBeGreaterThanOrEqual(Number(Attributes?.CreatedTimestamp));
      expect((await sizes())[`queue-${n}`]).toBe(4);
      await sqs.send(new DeleteQueueCommand({ QueueUrl }));
      expect((await failure(sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: 'too late' })))).name).toBe('QueueDoesNotExist');
      expect(await db.dataSource.query('SELECT count(*)::int AS n FROM queue_messages')).toEqual([{ n: 0 }]);
    });
  });

  describe('FIFO queues', () => {
    const newFifo = async (Attributes: Record<string, string> = {}) =>
      (await sqs.send(new CreateQueueCommand({ QueueName: `queue-${++n}.fifo`, Attributes: { FifoQueue: 'true', ...Attributes } }))).QueueUrl as string;
    const receive = async (QueueUrl: string, more: Partial<ReceiveMessageCommandInput> = {}) =>
      (await sqs.send(new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 10, MessageSystemAttributeNames: ['All'], ...more }))).Messages ?? [];

    it("makes the plan's and no more, each with its attributes read back as they were sent; the same again is the same queue, other values refused", async () => {
      const sent = { FifoQueue: 'true', ContentBasedDeduplication: 'true', DeduplicationScope: 'messageGroup', FifoThroughputLimit: 'perMessageGroupId' };
      const QueueUrl = await newFifo(sent);
      const { Attributes } = await sqs.send(new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ['All'] }));
      expect(Attributes).toMatchObject({ ...sent, QueueArn: `arn:aws:sqs:${REGION}:${ACCOUNT}:queue-${n}.fifo` });
      expect((await sqs.send(new CreateQueueCommand({ QueueName: `queue-${n}.fifo`, Attributes: sent }))).QueueUrl).toBe(QueueUrl);
      expect((await failure(sqs.send(new CreateQueueCommand({ QueueName: `queue-${n}.fifo`, Attributes: { ...sent, ContentBasedDeduplication: 'false' } })))).message).toBe(
        'A queue already exists with the same name and a different value for attribute ContentBasedDeduplication',
      );
      // By the group, the rate goes with the IDs: the scope alone can't change back.
      expect((await failure(sqs.send(new SetQueueAttributesCommand({ QueueUrl, Attributes: { DeduplicationScope: 'queue' } })))).name).toBe('InvalidAttributeValue');

      await newFifo();
      expect(await failure(newFifo())).toMatchObject({ name: 'OverLimit', message: `The ${DEFAULT_PLAN_NAME} plan allows 2 FIFO queues per account: delete one first.` });
      await newQueue();
    });

    it('gives two groups each in its order, and keeps a message sent again within five minutes once, answering the first', async () => {
      const QueueUrl = await newFifo();
      const send = (MessageGroupId: string, MessageBody: string) => sqs.send(new SendMessageCommand({ QueueUrl, MessageGroupId, MessageBody, MessageDeduplicationId: `${MessageGroupId}-${MessageBody}` }));
      const first = await send('a', '1');
      for (const [group, body] of [['b', '1'], ['a', '2'], ['b', '2']]) await send(group, body);
      expect(await send('a', '1')).toMatchObject({ MessageId: first.MessageId, SequenceNumber: first.SequenceNumber });

      const received = await receive(QueueUrl);
      const of = (group: string) => received.filter(({ Attributes }) => Attributes?.MessageGroupId === group);
      expect([of('a'), of('b')].map((messages) => messages.map(({ Body }) => Body))).toEqual([['1', '2'], ['1', '2']]);
      expect(of('a')[0].Attributes).toMatchObject({ MessageDeduplicationId: 'a-1', SequenceNumber: first.SequenceNumber });
      // Twenty digits: past what a number holds exactly.
      expect(BigInt(of('a')[1].Attributes?.SequenceNumber ?? 0)).toBeGreaterThan(BigInt(first.SequenceNumber ?? 0));
    });

    it("gives a batch's answers in its order, a repeat in it the first one's, where the queue makes the IDs of the bodies", async () => {
      const QueueUrl = await newFifo({ ContentBasedDeduplication: 'true' });
      const { Successful = [], Failed = [] } = await sqs.send(
        new SendMessageBatchCommand({
          QueueUrl,
          Entries: [
            { Id: 'one', MessageBody: 'same', MessageGroupId: 'a' },
            { Id: 'none', MessageBody: 'no group' },
            { Id: 'again', MessageBody: 'same', MessageGroupId: 'a' },
            { Id: 'two', MessageBody: 'other', MessageGroupId: 'a' },
          ],
        }),
      );

      expect([Successful.map(({ Id }) => Id), Failed.map(({ Id, Code }) => [Id, Code])]).toEqual([['one', 'again', 'two'], [['none', 'InvalidParameterValue']]]);
      expect([Successful[1].MessageId, Successful[1].SequenceNumber]).toEqual([Successful[0].MessageId, Successful[0].SequenceNumber]);
      expect((await receive(QueueUrl)).map(({ Body }) => Body)).toEqual(['same', 'other']);
    });

    it('refuses to delete by a receipt whose time has passed, and answers a receive asked again under its attempt with the same receipts', async () => {
      const QueueUrl = await newFifo({ ContentBasedDeduplication: 'true' });
      await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: 'once', MessageGroupId: 'a' }));
      const [late] = await receive(QueueUrl, { VisibilityTimeout: 1 });
      const [again] = await receive(QueueUrl, { WaitTimeSeconds: 3, ReceiveRequestAttemptId: 'attempt' });

      expect(await failure(sqs.send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: late.ReceiptHandle })))).toMatchObject({
        name: 'InvalidParameterValue',
        message: `Value ${late.ReceiptHandle} for parameter ReceiptHandle is invalid. Reason: The receipt handle has expired.`,
      });
      expect((await receive(QueueUrl, { ReceiveRequestAttemptId: 'attempt' })).map(({ ReceiptHandle }) => ReceiptHandle)).toEqual([again.ReceiptHandle]);
      await sqs.send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: again.ReceiptHandle }));
      expect(await receive(QueueUrl)).toEqual([]);
    });

    it("has a dead-letter queue of its own type alone, as a standard queue has, whose messages keep their group and go back to a FIFO queue alone", async () => {
      const [dead, standard] = [await newFifo(), await newQueue()];
      const arnOf = (QueueUrl: string) => `arn:aws:sqs:${REGION}:${ACCOUNT}:${QueueUrl.split('/').pop()}`;
      const to = (QueueUrl: string) => ({ RedrivePolicy: JSON.stringify({ deadLetterTargetArn: arnOf(QueueUrl), maxReceiveCount: 1 }) });
      const refused = { name: 'InvalidAttributeValue', message: 'Value for parameter RedrivePolicy is invalid. Reason: Dead-letter queue must be same type of queue as the source.' };
      expect(await failure(newFifo(to(standard)))).toMatchObject(refused);
      expect(await failure(sqs.send(new SetQueueAttributesCommand({ QueueUrl: standard, Attributes: to(dead) })))).toMatchObject(refused);

      const QueueUrl = await newFifo({ ...to(dead), VisibilityTimeout: '0' });
      const first = await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: 'poison', MessageGroupId: 'a', MessageDeduplicationId: '1' }));
      await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: 'next', MessageGroupId: 'a', MessageDeduplicationId: '2' }));
      expect((await receive(QueueUrl, { MaxNumberOfMessages: 1 })).map(({ Body }) => Body)).toEqual(['poison']);
      expect((await receive(QueueUrl, { VisibilityTimeout: 30 })).map(({ Body }) => Body)).toEqual(['next']);
      const [buried] = await receive(dead, { VisibilityTimeout: 0 });
      expect(buried).toMatchObject({
        MessageId: first.MessageId,
        Attributes: { MessageGroupId: 'a', MessageDeduplicationId: first.MessageId, DeadLetterQueueSourceArn: arnOf(QueueUrl), ApproximateReceiveCount: '2' },
      });

      expect(await failure(sqs.send(new StartMessageMoveTaskCommand({ SourceArn: arnOf(dead), DestinationArn: arnOf(standard) })))).toMatchObject({
        name: 'InvalidParameterValue',
        message: 'The destination must be a FIFO queue, as the one its messages leave.',
      });
      await sqs.send(new StartMessageMoveTaskCommand({ SourceArn: arnOf(dead) }));
      await moves.settled();
      const { Results: [task] = [] } = await sqs.send(new ListMessageMoveTasksCommand({ SourceArn: arnOf(dead) }));
      expect(task).toMatchObject({ Status: 'COMPLETED', ApproximateNumberOfMessagesMoved: 1 });
      // Behind its group's message in flight, which it waits for.
      expect([await receive(QueueUrl), await receive(dead)]).toEqual([[], []]);
    });

    it("counts its groups in FF's API, those with a message in flight apart, and is another account's to no one", async () => {
      const QueueUrl = await newFifo({ ContentBasedDeduplication: 'true' });
      for (const MessageGroupId of ['a', 'b', 'c']) await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: `to ${MessageGroupId}`, MessageGroupId }));
      await receive(QueueUrl, { MaxNumberOfMessages: 1 });

      expect(await api.get(ACCOUNT, `queue-${n}.fifo`)).toMatchObject({ fifoQueue: true, contentBasedDeduplication: true, groups: { total: 3, inFlight: 1 }, messages: { available: 2, inFlight: 1 } });
      expect((await failure(client(theirs).send(new ReceiveMessageCommand({ QueueUrl })))).name).toBe('QueueDoesNotExist');
    });
  });

  describe('messages', () => {
    const attributes = {
      color: { DataType: 'String', StringValue: 'harissa red' },
      quantity: { DataType: 'Number', StringValue: '2' },
      picture: { DataType: 'Binary.png', BinaryValue: new Uint8Array([137, 80, 78, 71]) },
    };

    it('keeps a message with its attributes, and gives it back as sent, the SDK checking its MD5 sums', async () => {
      const QueueUrl = await newQueue();
      const body = '{"item":"harissa","quantity":2} سلام 👋';
      const sent = await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: body, MessageAttributes: attributes }));
      expect(sent.MessageId).toMatch(/^[0-9a-f-]{36}$/);
      expect(sent.MD5OfMessageAttributes).toMatch(/^[0-9a-f]{32}$/);
      const { Messages = [] } = await sqs.send(new ReceiveMessageCommand({ QueueUrl, MessageAttributeNames: ['All'], MessageSystemAttributeNames: ['All'] }));
      expect(Messages).toHaveLength(1);
      expect(Messages[0]).toMatchObject({ MessageId: sent.MessageId, Body: body, MD5OfMessageAttributes: sent.MD5OfMessageAttributes, MessageAttributes: attributes });
      expect(Messages[0].Attributes).toMatchObject({ SenderId: key.id, ApproximateReceiveCount: '1' });
      expect(Math.abs(Number(Messages[0].Attributes?.SentTimestamp) - Date.now())).toBeLessThan(10_000);
    });

    it("keeps each message's group, gives it back to every receive, and keeps the order messages were sent in, whatever the group", async () => {
      const QueueUrl = await newQueue();
      const groups = ['customer-1', undefined, 'customer-2', 'customer-1'];
      await sqs.send(new SendMessageBatchCommand({ QueueUrl, Entries: groups.map((MessageGroupId, n) => ({ Id: `m${n}`, MessageBody: `message ${n}`, MessageGroupId })) }));
      const receive = async (VisibilityTimeout: number) => {
        const { Messages = [] } = await sqs.send(new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 10, VisibilityTimeout, MessageSystemAttributeNames: ['All'] }));
        return Messages.map((message) => [message.Body, message.Attributes?.MessageGroupId]);
      };
      const sent = groups.map((group, n) => [`message ${n}`, group]);
      expect(await receive(0)).toEqual(sent);
      // The message in flight of a group hides none of the group's others, as on a standard queue of SQS's.
      expect(await receive(30)).toEqual(sent);
    });

    it('hides a message received for its visibility timeout, gives it back after, and deletes it by its last receipt only', async () => {
      const QueueUrl = await newQueue({ VisibilityTimeout: '1' });
      await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: 'once' }));
      const first = (await sqs.send(new ReceiveMessageCommand({ QueueUrl }))).Messages?.[0];
      expect((await sqs.send(new ReceiveMessageCommand({ QueueUrl }))).Messages).toBeUndefined();
      expect((await sqs.send(new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ['ApproximateNumberOfMessagesNotVisible'] }))).Attributes).toEqual({
        ApproximateNumberOfMessagesNotVisible: '1',
      });
      const second = (await sqs.send(new ReceiveMessageCommand({ QueueUrl, WaitTimeSeconds: 3, MessageSystemAttributeNames: ['ApproximateReceiveCount'] }))).Messages?.[0];
      expect(second).toMatchObject({ MessageId: first?.MessageId, Attributes: { ApproximateReceiveCount: '2' } });
      expect(second?.ReceiptHandle).not.toBe(first?.ReceiptHandle);
      // The first receipt deletes nothing, without an error, as SQS's documentation has it; the last one deletes the message.
      await sqs.send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: first?.ReceiptHandle }));
      expect(await db.dataSource.query('SELECT count(*)::int AS n FROM queue_messages')).toEqual([{ n: 1 }]);
      await sqs.send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: second?.ReceiptHandle }));
      expect(await db.dataSource.query('SELECT count(*)::int AS n FROM queue_messages')).toEqual([{ n: 0 }]);
    });

    it("changes a received message's visibility, and refuses it for one not received any more", async () => {
      const QueueUrl = await newQueue({ VisibilityTimeout: '600' });
      await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: 'look again' }));
      const message = (await sqs.send(new ReceiveMessageCommand({ QueueUrl }))).Messages?.[0];
      await sqs.send(new ChangeMessageVisibilityCommand({ QueueUrl, ReceiptHandle: message?.ReceiptHandle, VisibilityTimeout: 0 }));
      const again = (await sqs.send(new ReceiveMessageCommand({ QueueUrl }))).Messages?.[0];
      expect(again?.MessageId).toBe(message?.MessageId);
      expect((await failure(sqs.send(new ChangeMessageVisibilityCommand({ QueueUrl, ReceiptHandle: message?.ReceiptHandle, VisibilityTimeout: 0 })))).name).toBe('MessageNotInflight');
    });

    it('waits for its delay before it can be received', async () => {
      const QueueUrl = await newQueue();
      await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: 'later', DelaySeconds: 1 }));
      expect((await sqs.send(new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ['ApproximateNumberOfMessagesDelayed'] }))).Attributes).toEqual({
        ApproximateNumberOfMessagesDelayed: '1',
      });
      expect((await sqs.send(new ReceiveMessageCommand({ QueueUrl }))).Messages).toBeUndefined();
      const { Messages = [] } = await sqs.send(new ReceiveMessageCommand({ QueueUrl, WaitTimeSeconds: 3 }));
      expect(Messages.map((message) => message.Body)).toEqual(['later']);
    });

    it('sends, receives and deletes ten at a time', async () => {
      const QueueUrl = await newQueue();
      const sent = await sqs.send(new SendMessageBatchCommand({ QueueUrl, Entries: Array.from({ length: 10 }, (_, i) => ({ Id: `m${i}`, MessageBody: `batch ${i}` })) }));
      expect(sent.Successful).toHaveLength(10);
      const { Messages = [] } = await sqs.send(new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 10 }));
      expect(Messages.map((message) => message.Body).sort()).toEqual(Array.from({ length: 10 }, (_, i) => `batch ${i}`).sort());
      const deleted = await sqs.send(
        new DeleteMessageBatchCommand({
          QueueUrl,
          Entries: [...Messages.map((message, i) => ({ Id: `d${i}`, ReceiptHandle: message.ReceiptHandle })).slice(0, 9), { Id: 'made-up', ReceiptHandle: 'not-a-handle' }],
        }),
      );
      expect(deleted.Successful).toHaveLength(9);
      expect(deleted.Failed).toEqual([{ Id: 'made-up', Code: 'ReceiptHandleIsInvalid', SenderFault: true, Message: 'The input receipt handle "not-a-handle" is not a valid receipt handle.' }]);
      expect(await db.dataSource.query('SELECT count(*)::int AS n FROM queue_messages')).toEqual([{ n: 1 }]);
    });

    it('gives each message to one consumer at a time, however many receive at once', async () => {
      const QueueUrl = await newQueue({ VisibilityTimeout: '600' });
      for (let batch = 0; batch < 4; batch++) {
        await sqs.send(new SendMessageBatchCommand({ QueueUrl, Entries: Array.from({ length: 10 }, (_, i) => ({ Id: `m${i}`, MessageBody: `${batch * 10 + i}` })) }));
      }
      const consumers = Array.from({ length: 4 }, () => client());
      const received = await Promise.all(
        consumers.flatMap((consumer) => Array.from({ length: 3 }, () => consumer.send(new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 10 })))),
      );
      const bodies = received.flatMap((answer) => (answer.Messages ?? []).map((message) => message.Body));
      expect(bodies).toHaveLength(40);
      expect(new Set(bodies).size).toBe(40);
    });
  });

  describe('long polling', () => {
    it("answers an empty queue after its wait, and as soon as a message comes during one, PostgreSQL's NOTIFY telling it", async () => {
      const QueueUrl = await newQueue();
      const started = Date.now();
      expect((await sqs.send(new ReceiveMessageCommand({ QueueUrl, WaitTimeSeconds: 1 }))).Messages).toBeUndefined();
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);

      const waiting = sqs.send(new ReceiveMessageCommand({ QueueUrl, WaitTimeSeconds: 10 }));
      await new Promise((resolve) => setTimeout(resolve, 300));
      await client().send(new SendMessageCommand({ QueueUrl, MessageBody: 'during the wait' }));
      const sentAt = Date.now();
      expect(((await waiting).Messages ?? []).map((message) => message.Body)).toEqual(['during the wait']);
      // Asking the database again a second into the wait would answer 700 ms after the message came: the NOTIFY answers at once.
      expect(Date.now() - sentAt).toBeLessThan(400);
    });

    it("takes the queue's own wait when the receive names none", async () => {
      const QueueUrl = await newQueue({ ReceiveMessageWaitTimeSeconds: '1' });
      const started = Date.now();
      await sqs.send(new ReceiveMessageCommand({ QueueUrl }));
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    });
  });

  describe('dead-letter queues', () => {
    it('moves a message received as often as the redrive policy allows to the dead-letter queue, with its size, and its long poll wakes', async () => {
      const deadLetter = await newQueue();
      const { Attributes } = await sqs.send(new GetQueueAttributesCommand({ QueueUrl: deadLetter, AttributeNames: ['QueueArn'] }));
      const QueueUrl = await newQueue({ VisibilityTimeout: '0', RedrivePolicy: JSON.stringify({ deadLetterTargetArn: Attributes?.QueueArn, maxReceiveCount: 2 }) });
      const sent = await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: 'poison' }));
      for (let receive = 1; receive <= 2; receive++) {
        expect((await sqs.send(new ReceiveMessageCommand({ QueueUrl }))).Messages?.[0]?.MessageId).toBe(sent.MessageId);
      }
      const waiting = client().send(new ReceiveMessageCommand({ QueueUrl: deadLetter, WaitTimeSeconds: 10, MessageSystemAttributeNames: ['All'] }));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await sqs.send(new ReceiveMessageCommand({ QueueUrl }))).Messages).toBeUndefined();
      const movedAt = Date.now();
      const moved = (await waiting).Messages?.[0];
      // The move's NOTIFY wakes the dead-letter queue's long poll, well before it would ask the database again.
      expect(Date.now() - movedAt).toBeLessThan(400);
      expect(moved).toMatchObject({ MessageId: sent.MessageId, Body: 'poison', Attributes: { ApproximateReceiveCount: '3', DeadLetterQueueSourceArn: `arn:aws:sqs:${REGION}:${ACCOUNT}:queue-${n}` } });
      expect(await sizes()).toMatchObject({ [`queue-${n - 1}`]: 6, [`queue-${n}`]: 0 });
    });

    it('gives a message sent straight to a dead-letter queue no source, and lists the queues that use it, by pages, in SQS and in FF', async () => {
      const deadLetter = await newQueue();
      const dead = `queue-${n}`;
      const RedrivePolicy = JSON.stringify({ deadLetterTargetArn: `arn:aws:sqs:${REGION}:${ACCOUNT}:${dead}`, maxReceiveCount: 4 });
      const sources = [await newQueue({ RedrivePolicy }), await newQueue({ RedrivePolicy })].sort();
      await newQueue();
      await sqs.send(new SendMessageCommand({ QueueUrl: deadLetter, MessageBody: 'by hand' }));
      const [received] = (await sqs.send(new ReceiveMessageCommand({ QueueUrl: deadLetter, MessageSystemAttributeNames: ['All'] }))).Messages ?? [];
      expect([received.Attributes?.ApproximateReceiveCount, received.Attributes?.DeadLetterQueueSourceArn]).toEqual(['1', undefined]);

      expect((await sqs.send(new ListDeadLetterSourceQueuesCommand({ QueueUrl: deadLetter }))).queueUrls).toEqual(sources);
      const first = await sqs.send(new ListDeadLetterSourceQueuesCommand({ QueueUrl: deadLetter, MaxResults: 1 }));
      const second = await sqs.send(new ListDeadLetterSourceQueuesCommand({ QueueUrl: deadLetter, MaxResults: 1, NextToken: first.NextToken }));
      expect([first.queueUrls, second.queueUrls, second.NextToken]).toEqual([[sources[0]], [sources[1]], undefined]);
      const names = sources.map((url) => url.slice(url.lastIndexOf('/') + 1));
      expect(await api.sources(ACCOUNT, dead)).toEqual(names.map((name) => ({ name, arn: `arn:aws:sqs:${REGION}:${ACCOUNT}:${name}`, maxReceiveCount: 4 })));
      expect(await api.sources(ACCOUNT, names[0])).toEqual([]);
    });

    it('sends its messages back as new ones, lists the move and stops one, in SQS and in FF', async () => {
      const deadLetter = await newQueue();
      const SourceArn = `arn:aws:sqs:${REGION}:${ACCOUNT}:queue-${n}`;
      const start = (input = {}) => sqs.send(new StartMessageMoveTaskCommand({ SourceArn, ...input }));
      expect(await failure(start())).toMatchObject({ name: 'InvalidParameterValue', message: 'Source queue must be configured as a Dead Letter Queue.' });
      const QueueUrl = await newQueue({ VisibilityTimeout: '0', RedrivePolicy: JSON.stringify({ deadLetterTargetArn: SourceArn, maxReceiveCount: 1 }) });
      const source = `arn:aws:sqs:${REGION}:${ACCOUNT}:queue-${n}`;
      const sent = await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: 'poison' }));
      for (let receive = 0; receive < 2; receive++) await sqs.send(new ReceiveMessageCommand({ QueueUrl }));

      expect((await start()).TaskHandle).toBeDefined();
      await moves.settled();
      const [back] = (await sqs.send(new ReceiveMessageCommand({ QueueUrl, MessageSystemAttributeNames: ['All'], VisibilityTimeout: 30 }))).Messages ?? [];
      expect(back).toMatchObject({ Body: 'poison', Attributes: { ApproximateReceiveCount: '1' } });
      expect([back.MessageId === sent.MessageId, back.Attributes?.DeadLetterQueueSourceArn]).toEqual([false, undefined]);
      const list = async () => (await sqs.send(new ListMessageMoveTasksCommand({ SourceArn, MaxResults: 10 }))).Results;
      expect(await list()).toEqual([{ SourceArn, Status: 'COMPLETED', ApproximateNumberOfMessagesMoved: 1, ApproximateNumberOfMessagesToMove: 1, StartedTimestamp: expect.any(Number) }]);

      // Received there and hidden, a message is waited for: the move runs until it is cancelled.
      await sqs.send(new SendMessageCommand({ QueueUrl: deadLetter, MessageBody: 'by hand' }));
      await sqs.send(new ReceiveMessageCommand({ QueueUrl: deadLetter }));
      const { TaskHandle } = await start({ DestinationArn: source, MaxNumberOfMessagesPerSecond: 5 });
      expect((await failure(start())).message).toBe('There is already a task running. Only one active task is allowed for a source queue arn at a given time.');
      expect((await list())?.[0]).toMatchObject({ Status: 'RUNNING', TaskHandle, DestinationArn: source, MaxNumberOfMessagesPerSecond: 5 });
      expect((await sqs.send(new CancelMessageMoveTaskCommand({ TaskHandle }))).ApproximateNumberOfMessagesMoved).toBe(0);
      expect(await failure(sqs.send(new CancelMessageMoveTaskCommand({ TaskHandle })))).toMatchObject({ name: 'UnsupportedOperation' });
      expect((await api.moves(ACCOUNT, SourceArn.slice(SourceArn.lastIndexOf(':') + 1))).map(({ status, moved, destinationArn }) => [status, moved, destinationArn])).toEqual([
        ['CANCELLED', 0, source],
        ['COMPLETED', 1, null],
      ]);
      await moves.settled();
    });

    it('lets those queues alone use a dead-letter queue that its policy names, checked when theirs is set', async () => {
      const deadLetter = await newQueue();
      const dead = `queue-${n}`;
      const RedrivePolicy = JSON.stringify({ deadLetterTargetArn: `arn:aws:sqs:${REGION}:${ACCOUNT}:${dead}`, maxReceiveCount: 2 });
      const named = await newQueue();
      const allow = (RedriveAllowPolicy: string) => sqs.send(new SetQueueAttributesCommand({ QueueUrl: deadLetter, Attributes: { RedriveAllowPolicy } }));
      const policy = JSON.stringify({ redrivePermission: 'byQueue', sourceQueueArns: [`arn:aws:sqs:${REGION}:${ACCOUNT}:queue-${n}`] });
      await allow(policy);
      expect((await sqs.send(new GetQueueAttributesCommand({ QueueUrl: deadLetter, AttributeNames: ['All'] }))).Attributes?.RedriveAllowPolicy).toBe(policy);

      await sqs.send(new SetQueueAttributesCommand({ QueueUrl: named, Attributes: { RedrivePolicy } }));
      expect((await failure(newQueue({ RedrivePolicy }))).message).toBe(
        `Value for parameter RedrivePolicy is invalid. Reason: The RedriveAllowPolicy of ${dead} doesn't let queue-${n} use it as its dead-letter queue.`,
      );
      await allow('{"redrivePermission":"denyAll"}');
      expect((await failure(sqs.send(new SetQueueAttributesCommand({ QueueUrl: named, Attributes: { RedrivePolicy } })))).name).toBe('InvalidAttributeValue');
      await allow('');
      await newQueue({ RedrivePolicy });
    });

    it('refuses a redrive policy whose dead-letter queue is not there, or is the queue itself', async () => {
      const arn = `arn:aws:sqs:${REGION}:${ACCOUNT}:nowhere`;
      expect((await failure(newQueue({ RedrivePolicy: JSON.stringify({ deadLetterTargetArn: arn, maxReceiveCount: 2 }) }))).message).toBe(
        'Value for parameter RedrivePolicy is invalid. Reason: Dead letter target does not exist.',
      );
      const QueueUrl = await newQueue();
      const policy = JSON.stringify({ deadLetterTargetArn: `arn:aws:sqs:${REGION}:${ACCOUNT}:queue-${n}`, maxReceiveCount: 2 });
      expect((await failure(sqs.send(new SetQueueAttributesCommand({ QueueUrl, Attributes: { RedrivePolicy: policy } })))).message).toContain("can't be its own dead-letter queue");
    });
  });

  describe('what a queue keeps', () => {
    it("drops a message past its retention: it isn't received, and the purge of expired messages deletes it", async () => {
      const QueueUrl = await newQueue({ MessageRetentionPeriod: '60' });
      await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: 'old news' }));
      const [{ expires }] = await db.dataSource.query<Array<{ expires: number }>>('SELECT extract(epoch FROM expires_at - sent_at)::int AS expires FROM queue_messages');
      expect(expires).toBe(60);
      await db.dataSource.query(`UPDATE queue_messages SET expires_at = now() - interval '1 second'`);
      expect((await sqs.send(new ReceiveMessageCommand({ QueueUrl }))).Messages).toBeUndefined();
      expect(await store.purgeExpired()).toBe(1);
      expect((await sizes())[`queue-${n}`]).toBe(0);
    });

    it('purges every message of a queue', async () => {
      const QueueUrl = await newQueue();
      await sqs.send(new SendMessageBatchCommand({ QueueUrl, Entries: [{ Id: 'a', MessageBody: 'one' }, { Id: 'b', MessageBody: 'two' }] }));
      await sqs.send(new PurgeQueueCommand({ QueueUrl }));
      expect((await sqs.send(new ReceiveMessageCommand({ QueueUrl }))).Messages).toBeUndefined();
      expect((await sizes())[`queue-${n}`]).toBe(0);
    });

    it("refuses a message once the account's messages hold the plan's storage, and takes more once some are deleted", async () => {
      const QueueUrl = await newQueue();
      const big = 'x'.repeat(700_000);
      await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: big }));
      expect(await failure(sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: big })))).toMatchObject({
        name: 'OverLimit',
        message: `The account's messages hold 1 MB together, the ${DEFAULT_PLAN_NAME} plan's limit, its functions' asynchronous calls among them: try again once some are deleted.`,
      });
      const message = (await sqs.send(new ReceiveMessageCommand({ QueueUrl }))).Messages?.[0];
      await sqs.send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: message?.ReceiptHandle }));
      await expect(sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: big }))).resolves.toHaveProperty('MessageId');
    });
  });

  describe("FF's API, beside the endpoint", () => {
    const owner: Principal = { accountId: ACCOUNT, accountStatus: AccountStatus.ACTIVE, planId: DEFAULT_PLAN, role: 'owner', userId: 'u-1' };

    it("writes what the key used at the endpoint, for the export's roles, by SQS's names: nothing of FF's API, which no key signs", async () => {
      const QueueUrl = await newQueue();
      await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: 'through the endpoint' }));
      await api.send(owner, `queue-${n}`, { body: 'through the API' });
      await api.receive(owner, `queue-${n}`, { maxMessages: 1 });
      await keyUses.flush();

      expect(await db.dataSource.query(`SELECT holder, operation FROM key_uses WHERE service = 'sqs' AND resource = $1 ORDER BY operation`, [`queue-${n}`])).toEqual([
        { holder: key.id, operation: 'CreateQueue' },
        { holder: key.id, operation: 'SendMessage' },
      ]);
    });

    it("counts each request that names a queue, the endpoint's and the API's, as SQS bills them, written once a minute", async () => {
      const QueueUrl = await newQueue();
      const [{ id }] = await db.dataSource.query<Array<{ id: string }>>('SELECT "id" FROM "queues" WHERE "account_id" = $1 AND "name" = $2', [ACCOUNT, `queue-${n}`]);
      await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: 'x'.repeat(70_000) }));
      const { Messages } = await sqs.send(new ReceiveMessageCommand({ QueueUrl }));
      await sqs.send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: Messages?.[0].ReceiptHandle }));
      await sqs.send(new ReceiveMessageCommand({ QueueUrl }));
      await api.send(owner, `queue-${n}`, { body: 'from the console' });
      await sqs.send(new ListQueuesCommand({}));
      await counts.flush();

      const [row] = await db.dataSource.query<Array<Record<string, unknown>>>(
        `SELECT min("name") AS "name", sum("requests")::int AS "requests", sum("sent")::int AS "sent", sum("sent_bytes")::int AS "sentBytes", max("sent_max_bytes") AS "largest",
                sum("received")::int AS "received", sum("deleted")::int AS "deleted", sum("empty_receives")::int AS "emptyReceives", count(DISTINCT "writer")::int AS "writers"
           FROM "queue_request_counts" WHERE "queue_id" = $1`,
        [id],
      );
      // CreateQueue 1, the send of 70,000 bytes 2, its receive 2, the delete 1, the empty receive 1, the API's send 1; ListQueues names no queue.
      expect(row).toEqual({ name: `queue-${n}`, requests: 8, sent: 2, sentBytes: 70_016, largest: 70_000, received: 1, deleted: 1, emptyReceives: 1, writers: 1 });
    });

    it('makes a queue that AWS\'s SDK finds, receives what the SDK sent with its attributes, and deletes it by its handle', async () => {
      const made = await api.create(owner, { name: 'orders', visibilityTimeout: 45 });
      expect(made).toMatchObject({ name: 'orders', url: `${BASE}/${ACCOUNT}/orders`, arn: `arn:aws:sqs:${REGION}:${ACCOUNT}:orders`, visibilityTimeout: 45 });
      expect((await sqs.send(new GetQueueUrlCommand({ QueueName: 'orders' }))).QueueUrl).toBe(made.url);
      await sqs.send(new SendMessageCommand({ QueueUrl: made.url, MessageBody: 'from the SDK', MessageAttributes: { item: { DataType: 'String', StringValue: 'harissa' } } }));
      await api.send(owner, 'orders', { body: 'from the API', messageGroupId: 'customer-42', attributes: { size: { dataType: 'Number', stringValue: '2' } } });

      expect((await api.get(ACCOUNT, 'orders')).messages).toEqual({ available: 2, inFlight: 0, delayed: 0 });
      const received = await api.receive(owner, 'orders', { maxMessages: 10 });
      expect(received.map((message) => [message.body, message.attributes, message.messageGroupId, message.senderId, message.receiveCount])).toEqual([
        ['from the SDK', { item: { dataType: 'String', stringValue: 'harissa' } }, undefined, key.id, 1],
        ['from the API', { size: { dataType: 'Number', stringValue: '2' } }, 'customer-42', 'user:u-1', 1],
      ]);
      expect((await api.list(ACCOUNT)).map((queue) => [queue.name, queue.messages])).toEqual([['orders', { available: 0, inFlight: 2, delayed: 0 }]]);
      for (const message of received) await api.deleteMessage(owner, 'orders', message.receiptHandle);
      expect((await api.get(ACCOUNT, 'orders')).messages).toEqual({ available: 0, inFlight: 0, delayed: 0 });
    });

    it("refuses a name the account has, a queue it hasn't, and changes, purges and deletes what the SDK sees", async () => {
      await api.create(owner, { name: 'orders' });
      await expect(api.create(owner, { name: 'orders' })).rejects.toThrow('The account has a queue named "orders" already');
      await expect(api.get(ACCOUNT, 'invoices')).rejects.toThrow('The account has no queue named "invoices"');
      await api.update(owner, 'orders', { delaySeconds: 3 });
      const { Attributes } = await sqs.send(new GetQueueAttributesCommand({ QueueUrl: `${BASE}/${ACCOUNT}/orders`, AttributeNames: ['DelaySeconds'] }));
      expect(Attributes).toEqual({ DelaySeconds: '3' });
      await api.send(owner, 'orders', { body: 'to purge' });
      await api.purge(owner, 'orders');
      expect((await api.get(ACCOUNT, 'orders')).sizeBytes).toBe(0);
      await api.remove(owner, 'orders');
      expect((await failure(sqs.send(new GetQueueUrlCommand({ QueueName: 'orders' })))).name).toBe('QueueDoesNotExist');
    });

    it("writes each change in the audit log, an SDK's under its access key, from its address", async () => {
      await sqs.send(new CreateQueueCommand({ QueueName: 'audited' }));
      await sqs.send(new SetQueueAttributesCommand({ QueueUrl: `${BASE}/${ACCOUNT}/audited`, Attributes: { VisibilityTimeout: '90' } }));
      await api.purge(owner, 'audited');
      await sqs.send(new DeleteQueueCommand({ QueueUrl: `${BASE}/${ACCOUNT}/audited` }));

      const entries = await db.dataSource.getRepository(AuditEntry).find({ where: { accountId: ACCOUNT, resource: 'queue:audited' }, order: { at: 'ASC' } });
      expect(entries.map((entry) => [entry.action, entry.actor])).toEqual([
        ['queue.create', `access_key:${key.id}`],
        ['queue.update', `access_key:${key.id}`],
        ['queue.purge', 'system'],
        ['queue.delete', `access_key:${key.id}`],
      ]);
      expect(entries[0]).toMatchObject({ actorLabel: `access key ${key.id}`, ip: '127.0.0.1', details: { attributes: {} } });
      expect(entries[1].details).toEqual({ attributes: { visibilityTimeout: 90 } });
    });

    it("keeps a queue's policy as sent, CreateQueue's and SetQueueAttributes', and its permissions, two added at once both kept", async () => {
      const Policy = '{ "Version": "2012-10-17", "Statement": { "Effect": "Allow", "Principal": "*", "Action": "sqs:SendMessage", "Resource": "*" } }';
      const { QueueUrl } = await sqs.send(new CreateQueueCommand({ QueueName: 'shared', Attributes: { Policy } }));
      const policy = async () => (await sqs.send(new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ['Policy'] }))).Attributes?.Policy;
      expect(await policy()).toBe(Policy);
      expect((await api.get(ACCOUNT, 'shared')).policy).toEqual(JSON.parse(Policy));

      const add = (Label: string) => sqs.send(new AddPermissionCommand({ QueueUrl, Label, AWSAccountIds: [OTHER], Actions: ['ReceiveMessage'] }));
      await Promise.all(['a', 'b', 'c', 'd'].map(add));
      const sids = async () => (JSON.parse((await policy()) ?? '{}') as { Statement: Array<{ Sid?: string }> }).Statement.map((statement) => statement.Sid).sort();
      expect(await sids()).toEqual(['a', 'b', 'c', 'd', undefined]);
      expect((await failure(add('a'))).message).toBe('Value a for parameter Label is invalid. Reason: Already exists.');
      await sqs.send(new RemovePermissionCommand({ QueueUrl, Label: 'b' }));
      expect(await sids()).toEqual(['a', 'c', 'd', undefined]);

      await sqs.send(new SetQueueAttributesCommand({ QueueUrl, Attributes: { Policy: '' } }));
      expect([await policy(), (await api.get(ACCOUNT, 'shared')).policy]).toEqual([undefined, null]);
      await sqs.send(new DeleteQueueCommand({ QueueUrl }));
    });

    it("keeps a queue's tags, CreateQueue's and TagQueue's, removed by UntagQueue, read by ListQueueTags, each change under the key in the audit log; gone with the queue", async () => {
      const { QueueUrl } = await sqs.send(new CreateQueueCommand({ QueueName: 'tagged', tags: { team: 'shop', stage: 'dev' } }));
      await sqs.send(new TagQueueCommand({ QueueUrl, Tags: { stage: 'prod', owner: 'ops' } }));
      await sqs.send(new UntagQueueCommand({ QueueUrl, TagKeys: ['team'] }));
      expect((await sqs.send(new ListQueueTagsCommand({ QueueUrl }))).Tags).toEqual({ owner: 'ops', stage: 'prod' });
      const readOnly = client(reader);
      expect((await readOnly.send(new ListQueueTagsCommand({ QueueUrl }))).Tags).toEqual({ owner: 'ops', stage: 'prod' });
      expect((await failure(readOnly.send(new TagQueueCommand({ QueueUrl, Tags: { team: 'readers' } })))).name).toBe('AccessDenied');

      const entries = await db.dataSource.getRepository(AuditEntry).find({ where: { accountId: ACCOUNT, resource: 'queue:tagged' }, order: { at: 'ASC' } });
      expect(entries.map((entry) => [entry.action, entry.actor, entry.ip, entry.details])).toEqual([
        ['queue.create', `access_key:${key.id}`, '127.0.0.1', { attributes: {}, tags: { team: 'shop', stage: 'dev' } }],
        ['queue.tag', `access_key:${key.id}`, '127.0.0.1', { tags: { stage: 'prod', owner: 'ops' } }],
        ['queue.untag', `access_key:${key.id}`, '127.0.0.1', { keys: ['team'] }],
      ]);
      await sqs.send(new DeleteQueueCommand({ QueueUrl }));
      expect(await db.dataSource.getRepository(ResourceTag).countBy({ accountId: ACCOUNT })).toBe(0);
    });

    it("takes a queue's tags through FF's API too: a new queue's, replaced whole by a change, {} removing them, in its own answer", async () => {
      expect((await api.create(owner, { name: 'labelled', tags: { team: 'shop', stage: 'dev' } })).tags).toEqual({ stage: 'dev', team: 'shop' });
      const QueueUrl = `${BASE}/${ACCOUNT}/labelled`;
      expect((await sqs.send(new ListQueueTagsCommand({ QueueUrl }))).Tags).toEqual({ stage: 'dev', team: 'shop' });
      const changed = await api.update(owner, 'labelled', { tags: { stage: 'prod' } });
      expect([changed.tags, changed.visibilityTimeout]).toEqual([{ stage: 'prod' }, 30]);
      expect((await api.update(owner, 'labelled', { delaySeconds: 2 })).tags).toEqual({ stage: 'prod' });
      expect((await api.update(owner, 'labelled', { tags: {} })).tags).toEqual({});
      expect((await api.list(ACCOUNT)).map((queue) => queue.tags)).toEqual([undefined]);

      const entries = await db.dataSource.getRepository(AuditEntry).find({ where: { accountId: ACCOUNT, resource: 'queue:labelled' }, order: { at: 'ASC' } });
      expect(entries.map((entry) => [entry.action, entry.details])).toEqual([
        ['queue.create', { attributes: {}, tags: { team: 'shop', stage: 'dev' } }],
        ['queue.tag', { tags: { stage: 'prod' }, replaced: true }],
        ['queue.update', { attributes: { delaySeconds: 2 } }],
        ['queue.untag', { keys: ['stage'] }],
      ]);
    });

    it('makes no queue whose tags SQS would refuse, and takes 50 at most, InvalidParameterValue', async () => {
      expect(await failure(sqs.send(new CreateQueueCommand({ QueueName: 'refused', tags: { 'aws:team': 'shop' } })))).toMatchObject({
        name: 'InvalidParameterValue',
        message: 'The key aws:team starts with aws:, which AWS keeps for its own tags.',
      });
      expect((await failure(sqs.send(new GetQueueUrlCommand({ QueueName: 'refused' })))).name).toBe('QueueDoesNotExist');

      const QueueUrl = await newQueue();
      await sqs.send(new TagQueueCommand({ QueueUrl, Tags: Object.fromEntries(Array.from({ length: 50 }, (_, n) => [`k${n}`, 'v'])) }));
      expect(await failure(sqs.send(new TagQueueCommand({ QueueUrl, Tags: { one: 'more' } })))).toMatchObject({
        name: 'InvalidParameterValue',
        message: 'A resource has at most 50 tags: these would make it 51.',
      });
    });
  });

  describe('keys', () => {
    it("lets a read-only key read and receive, but not send or delete", async () => {
      const QueueUrl = await newQueue();
      await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: 'for the reader' }));
      const readOnly = client(reader);
      const message = (await readOnly.send(new ReceiveMessageCommand({ QueueUrl }))).Messages?.[0];
      expect(message?.Body).toBe('for the reader');
      expect(await failure(readOnly.send(new SendMessageCommand({ QueueUrl, MessageBody: 'no' })))).toMatchObject({
        name: 'AccessDenied',
        message: "The access key is read-only: it can't call SendMessage.",
      });
      expect((await failure(readOnly.send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: message?.ReceiptHandle })))).name).toBe('AccessDenied');
    });

    it("finds no queue of another account's with a key of its own, whatever its URL", async () => {
      const QueueUrl = await newQueue();
      const other = client(theirs);
      expect((await failure(other.send(new SendMessageCommand({ QueueUrl, MessageBody: 'not yours' })))).name).toBe('QueueDoesNotExist');
      expect((await failure(other.send(new GetQueueUrlCommand({ QueueName: `queue-${n}`, QueueOwnerAWSAccountId: ACCOUNT })))).name).toBe('QueueDoesNotExist');
      expect((await failure(other.send(new GetQueueUrlCommand({ QueueName: `queue-${n}` })))).name).toBe('QueueDoesNotExist');
    });

    it('lets a key that names a queue reach it alone, list it alone, and a key that names a bucket alone reach none', async () => {
      const ordersUrl = (await sqs.send(new CreateQueueCommand({ QueueName: 'orders' }))).QueueUrl as string;
      const QueueUrl = await newQueue();
      const named = client(ordersOnly);

      await expect(named.send(new SendMessageCommand({ QueueUrl: ordersUrl, MessageBody: 'to the queue it names' }))).resolves.toHaveProperty('MessageId');
      expect((await failure(named.send(new SendMessageCommand({ QueueUrl, MessageBody: 'not named' })))).name).toBe('AccessDenied');
      expect((await failure(named.send(new CreateQueueCommand({ QueueName: 'another' })))).name).toBe('AccessDenied');
      expect((await named.send(new ListQueuesCommand({}))).QueueUrls).toEqual([ordersUrl]);
      expect((await failure(client(photosOnly).send(new GetQueueUrlCommand({ QueueName: 'orders' })))).name).toBe('AccessDenied');
      expect((await client(photosOnly).send(new ListQueuesCommand({}))).QueueUrls).toBeUndefined();
    });

    it('refuses a revoked key, as one it never knew', async () => {
      await db.dataSource.getRepository(StorageKey).update({ id: reader.id }, { revokedAt: new Date() });
      expect((await failure(client(reader).send(new ListQueuesCommand({})))).name).toBe('InvalidClientTokenId');
      await db.dataSource.getRepository(StorageKey).update({ id: reader.id }, { revokedAt: null });
    });
  });
});
