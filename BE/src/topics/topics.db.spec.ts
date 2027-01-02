/**
 * L2: customers' topics on a real PostgreSQL (ADR 0021): SNS's operations as
 * the table says (sns-examples.json), from the request's parameters to what
 * the queues and the functions hold; then what one request at a time can't
 * show: a publish that is with every queue and function or with none, one of
 * them that is gone, no room left, a filter that asks too much, two requests
 * at once for one place, lists longer than a page, what a key may reach, and
 * what is counted; and what an address gets, what it answers being the test's:
 * the link to confirm, the tries, the dead-letter queue, the rate; and a FIFO
 * topic's order and its memory, whoever publishes at once.
 * Each run works in a scratch database, dropped afterwards.
 *   docker compose up -d --wait postgres && npm run test:db
 */
import { ConfigService } from '@nestjs/config';
import { X509Certificate, randomBytes, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpException } from '@nestjs/common';
import { Account, AccountStatus } from '../accounts/entities/account.entity';
import { AuditEvent, AuditService } from '../audit/audit.service';
import { Principal } from '../auth/principal';
import { CreditService } from '../billing/credit.service';
import { QueryInput, QueryValue } from '../common/query-protocol';
import { databaseConfiguration } from '../config/configuration';
import { WebhookRequest } from '../notifications/webhook-client';
import { ScratchDatabase, createScratchDatabase } from '../database/scratch-database';
import { EncryptionService } from '../encryption/encryption.service';
import { FunctionAlias } from '../functions/entities/function-alias.entity';
import { Function, FunctionStatus, Runtime } from '../functions/entities/function.entity';
import { DEFAULT_PLAN } from '../plans/plan-limits';
import { onePlan, plan } from '../plans/test-fixtures';
import { AsyncEventCounts, AsyncEventUse } from '../queues/async-event-counts.service';
import { Received } from '../queues/customer-messages';
import { CustomerQueues } from '../queues/customer-queues';
import { QueueRequestCounts } from '../queues/queue-request-counts.service';
import { QueueStore } from '../queues/queue-store';
import { QueueUse } from '../queues/queue-use';
import { Queue } from '../queues/queue.entity';
import { customerQueuesOf, noReaders } from '../queues/test-fixtures';
import { KeyReach } from '../storage/key-reach';
import { StorageDirectory } from '../storage/storage-directory.service';
import { ResourceTag } from '../tags/resource-tag.entity';
import { ResourceTagsService } from '../tags/resource-tags.service';
import { AddressDeliveries } from './address-deliveries';
import { CustomerTopics } from './customer-topics';
import { FifoTopics } from './fifo-topics';
import { TopicDestinations } from './topic-destinations';
import { SnsOperation } from './sns-api';
import { SnsError, refusalOf } from './sns-error';
import { SnsCaller, SnsOperations } from './sns-operations';
import { certificateOf, stringToSign } from './sns-signing';
import { publicationOf } from './sns-messages';
import { SubscriptionConfirmations } from './subscription-confirmations';
import { TopicPublisher } from './topic-publisher';
import { TopicQueues } from './topic-queues';
import { TopicRequestCounts, TopicUse } from './topic-request-counts.service';
import { TopicSigningKey } from './topic-signing-key.entity';
import { TopicSigningKeys } from './topic-signing-keys.service';
import { TopicSubscription } from './topic-subscription.entity';
import { Topic } from './topic.entity';
import { TopicsService } from './topics.service';

const run = process.env.FF_DB_IT === '1' ? describe : describe.skip;

const ACCOUNT = '000000000001';
const REGION = 'tn-tunis-1';
const BASE = 'https://sns.example.com';
const TOPIC = `arn:aws:sns:${REGION}:${ACCOUNT}:orders`;
const queueArnOf = (name: string) => `arn:aws:sqs:${REGION}:${ACCOUNT}:${name}`;
const functionArnOf = (name: string) => `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${name}`;

type Json = string | number | boolean | null | undefined | Json[] | { [name: string]: Json };
type Fields = { [name: string]: Json };

/** SNS's event, as a function gets it. */
interface SnsEvent {
  Records: [{ Sns: Fields }];
}

interface Step {
  operation: SnsOperation;
  input: { [name: string]: QueryValue };
  answer?: Fields;
  refused?: [number, string, string];
  received?: Record<string, Array<{ body?: string; json?: Fields; attributes?: Fields; group?: string; deduplication?: string }>>;
  called?: { resize: Array<{ qualifier?: string; event: SnsEvent }> };
}

const { scenarios } = JSON.parse(readFileSync(join(__dirname, 'sns-examples.json'), 'utf8')) as { scenarios: Array<{ title: string; steps: Step[] }> };

/** What the table's names in braces stand for, as a scenario goes. */
class Names {
  private readonly known = new Map([
    ['region', REGION],
    ['account', ACCOUNT],
    ['endpoint', BASE],
  ]);

  /** The value with its names, those known, replaced by what they stand for. */
  fill<T>(value: T): T {
    if (typeof value === 'string') {
      return value.replace(/\{(?:(\d+) letters|([a-z]+))\}/g, (whole, letters?: string, name?: string) => (letters ? 'a'.repeat(Number(letters)) : (this.known.get(name as string) ?? whole))) as T;
    }
    if (Array.isArray(value)) return value.map((entry) => this.fill(entry)) as T;
    if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, this.fill(entry)])) as T;
    return value;
  }

  /** Learns each name the table writes that isn't known yet, from what stands in its place. */
  learn(expected: unknown, actual: unknown): void {
    if (typeof expected === 'string') {
      const name = /^\{([a-z]+)\}$/.exec(expected)?.[1];
      if (name && !this.known.has(name) && typeof actual === 'string') this.known.set(name, actual);
    } else if (typeof expected === 'object' && expected !== null && typeof actual === 'object' && actual !== null) {
      for (const [name, entry] of Object.entries(expected)) this.learn(entry, (actual as Record<string, unknown>)[name]);
    }
  }
}

/** An answer as the table writes one: its maps as objects, and the JSON that some attributes hold read. */
function plain(value: unknown, name = ''): Json {
  if (value instanceof Map) return plain(Object.fromEntries(value as Map<string, unknown>));
  if (Array.isArray(value)) return value.map((entry) => plain(entry));
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, plain(entry, key)]));
  return ['Policy', 'DeliveryPolicy', 'EffectiveDeliveryPolicy', 'RedrivePolicy'].includes(name) ? (JSON.parse(value as string) as Json) : (value as Json);
}

const refusal = (work: Promise<unknown>): Promise<[number, string, string]> =>
  work.then(
    (answer) => Promise.reject(new Error(`answered ${JSON.stringify(answer)}`)),
    (error: unknown) => {
      const refused = refusalOf(error);
      if (!refused) throw error;
      return [refused.status, refused.code, refused.message];
    },
  );

run("customers' topics, in the database (L2)", () => {
  let db: ScratchDatabase;
  let queues: CustomerQueues;
  let operations: SnsOperations;
  let publisher: TopicPublisher;
  let topics: CustomerTopics;
  let api: TopicsService;
  /** A backend that posts to addresses; private ones too, unless told otherwise. */
  let backend: (allowPrivate?: boolean) => AddressDeliveries;
  let signingKeys: TopicSigningKeys;
  /** Another backend's, with the same keys to seal with. */
  let otherKeys: () => TopicSigningKeys;
  let fifoTopics: FifoTopics;
  let byName: Record<'mail' | 'stock' | 'first.fifo' | 'second.fifo', Queue>;
  let resize: Function;
  const audited: AuditEvent[] = [];
  const queueUses: QueueUse[] = [];
  const topicUses: TopicUse[] = [];
  const counts = { count: (use: TopicUse) => void topicUses.push(use) } as unknown as TopicRequestCounts;
  const callUses: AsyncEventUse[] = [];
  const account: { storageDisabledAt: Date | null; storageDisabledReason: string } = { storageDisabledAt: null, storageDisabledReason: 'a test' };
  const roomy = plan({ topics: 300, subscriptionsPerTopic: 300, queueStorageMb: 100 });
  const caller = (changed: Partial<SnsCaller> = {}): SnsCaller => ({ accountId: ACCOUNT, readOnly: false, plan: roomy, ...changed });
  const call = (operation: SnsOperation, input: { [name: string]: QueryValue } = {}, by: Partial<SnsCaller> = {}) => operations.run(operation, QueryInput.of(input), caller(by));
  const subscribe = (queue: string, attributes: { [name: string]: string } = {}) =>
    call('Subscribe', { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: queueArnOf(queue), Attributes: { entry: Object.entries(attributes).map(([key, value]) => ({ key, value })) } });
  /** What the queue has to receive, taken from it. */
  const taken = async (queue: Queue): Promise<Received[]> => {
    const received = await queues.receive(queue, 10, 30, new Date());
    await queues.purge(queue);
    return received;
  };
  const subscribeFunction = (name: string, by: Partial<SnsCaller> = {}) => call('Subscribe', { TopicArn: TOPIC, Protocol: 'lambda', Endpoint: functionArnOf(name) }, by);
  /** The calls a function has to run, taken from it, those of no version or alias first. */
  const calledOf = async ({ id }: Function): Promise<Array<{ body: string; attributes: Record<string, string> }>> => {
    const [rows] = await db.dataSource.query<[Array<{ body: string; attributes: Record<string, string> }>, number]>('DELETE FROM queue_messages WHERE function_id = $1 RETURNING body, attributes', [id]);
    return rows.sort((a, b) => (a.attributes.qualifier ?? '').localeCompare(b.attributes.qualifier ?? ''));
  };
  /** Whether a message's signature is good for what it says, by the certificate its address names, as its readers check it. */
  const isSigned = async (message: Fields): Promise<boolean> => {
    const { Type, MessageId, TopicArn, Message, Timestamp } = message as Record<string, string>;
    const Subject = (message.Subject ?? undefined) as string | undefined;
    const certificate = await signingKeys.certificate(certificateOf(new URL((message.SigningCertURL ?? message.SigningCertUrl) as string).pathname) ?? '');
    return verify(message.SignatureVersion === '2' ? 'sha256' : 'sha1', Buffer.from(stringToSign({ Type, MessageId, TopicArn, Subject, Message, Timestamp })), new X509Certificate(certificate ?? '').publicKey, Buffer.from(message.Signature as string, 'base64'));
  };
  const held = async () => Number((await db.dataSource.query<Array<{ n: string }>>('SELECT count(*) AS n FROM queue_messages'))[0].n);

  beforeAll(async () => {
    db = await createScratchDatabase(databaseConfiguration(), 'ff_test');
    const { dataSource } = db;
    await dataSource.runMigrations({ transaction: 'each' });
    await dataSource.getRepository(Account).save({ id: ACCOUNT, name: 'Topics', planId: DEFAULT_PLAN, status: AccountStatus.ACTIVE });
    queues = customerQueuesOf(dataSource);
    const audit = { record: async (entry: AuditEvent) => void audited.push(entry) } as unknown as AuditService;
    const tags = new ResourceTagsService(dataSource.getRepository(ResourceTag), audit);
    const config = new ConfigService({ sns: { base: BASE, region: REGION } });
    const store = new QueueStore(dataSource, { count: (use: AsyncEventUse) => void callUses.push(use) } as unknown as AsyncEventCounts, noReaders());
    const encryption = new EncryptionService({ getOrThrow: () => [{ id: 'test', key: randomBytes(32) }] } as unknown as ConfigService);
    otherKeys = () => new TopicSigningKeys(dataSource, encryption, config);
    signingKeys = otherKeys();
    const topicQueues = new TopicQueues(queues, { count: (use: QueueUse) => void queueUses.push(use) } as unknown as QueueRequestCounts);
    fifoTopics = new FifoTopics(dataSource);
    publisher = new TopicPublisher(dataSource, topicQueues, store, counts, signingKeys, fifoTopics, config);
    const confirmations = new SubscriptionConfirmations(queues, signingKeys, config);
    topics = new CustomerTopics(dataSource, dataSource.getRepository(Topic), dataSource.getRepository(TopicSubscription), tags, confirmations);
    backend = (allowPrivate = true) =>
      new AddressDeliveries(dataSource, store, noReaders(), topics, topicQueues, counts, new ConfigService({ sns: { base: BASE, region: REGION }, notifications: { allowPrivate } }));
    operations = new SnsOperations(topics, publisher, tags, audit, counts, config);
    api = new TopicsService(operations, topics, onePlan(roomy), { admit: async () => undefined } as unknown as CreditService, { account: async () => account } as unknown as StorageDirectory, tags);
    const made = async (name: string) => (await queues.create(ACCOUNT, name, {}, { limit: 10, fifoLimit: 10, name: 'Topics' }, REGION)).queue;
    byName = { mail: await made('mail'), stock: await made('stock'), 'first.fifo': await made('first.fifo'), 'second.fifo': await made('second.fifo') };
    resize = await dataSource.getRepository(Function).save({ name: 'resize', accountId: ACCOUNT, runtime: Runtime.NODEJS, code: 'x', memory: 128, timeout: 5, status: FunctionStatus.ACTIVE });
    await dataSource.getRepository(FunctionAlias).insert({ functionId: resize.id, accountId: ACCOUNT, name: 'live', version: null });
  });

  afterEach(async () => {
    await db.dataSource.query('DELETE FROM topics');
    await db.dataSource.query('DELETE FROM queue_messages');
    for (const queue of [byName['first.fifo'], byName['second.fifo']]) await queues.purge(queue);
    for (const list of [audited, queueUses, topicUses, callUses]) list.length = 0;
  });

  afterAll(() => db?.drop());

  it.each(scenarios.map(({ title, steps }) => [title, steps] as const))('%s', async (_title, steps) => {
    const names = new Names();
    for (const [place, { operation, input, answer, refused, received, called }] of steps.entries()) {
      const step = `step ${place + 1}, ${operation}`;
      const work = call(operation, names.fill(input));
      if (refused) expect([step, await refusal(work)]).toEqual([step, names.fill(refused)]);
      else {
        const answered = plain(await work);
        names.learn(answer, answered);
        expect([step, answered]).toEqual([step, names.fill(answer)]);
      }
      for (const [queue, messages] of Object.entries(received ?? {})) {
        const came = await taken(byName[queue as keyof typeof byName]);
        expect([step, queue, came.length]).toEqual([step, queue, messages.length]);
        for (const [n, { body, json, attributes, group, deduplication }] of names.fill(messages).entries()) {
          const message = came[n];
          expect([message.meta.messageAttributes, message.messageGroupId ?? undefined, message.deduplicationId]).toEqual([attributes, group, deduplication]);
          if (!json) expect(message.body).toBe(body);
          else {
            const notification = JSON.parse(message.body) as Fields;
            expect(notification.Timestamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
            expect(Object.keys(notification)).toEqual(Object.keys(json));
            const { Timestamp, Signature, SigningCertURL } = notification;
            // A FIFO topic's has no signature, and the table says none.
            if (!('Signature' in json)) expect(notification).toEqual({ ...json, Timestamp });
            else {
              expect(notification).toEqual({ ...json, Timestamp, Signature, SigningCertURL });
              expect(SigningCertURL).toMatch(new RegExp(`^${BASE}/SimpleNotificationService-[0-9a-f]{32}\\.pem$`));
              expect(await isSigned(notification)).toBe(true);
              expect(await isSigned({ ...notification, Message: `${notification.Message as string}.` })).toBe(false);
            }
          }
        }
      }
      const calls = called ? await calledOf(resize) : [];
      const expected = names.fill(called?.resize ?? []);
      expect([step, calls.map(({ attributes }) => attributes.qualifier)]).toEqual([step, expected.map(({ qualifier }) => qualifier)]);
      for (const [n, { event }] of expected.entries()) {
        const sent = JSON.parse(calls[n].body) as SnsEvent;
        const { Sns } = sent.Records[0];
        const { Timestamp, Signature, SigningCertUrl } = Sns;
        const [record] = event.Records;
        expect(sent).toEqual({ Records: [{ ...record, Sns: { ...record.Sns, Timestamp, Signature, SigningCertUrl } }] });
        expect(JSON.stringify(Object.keys(Sns))).toBe(JSON.stringify(Object.keys(record.Sns)));
        expect([await isSigned(Sns), await isSigned({ ...Sns, Message: `${Sns.Message as string}.` })]).toEqual([true, false]);
      }
    }
  });

  describe('a publish', () => {
    beforeEach(async () => {
      await call('CreateTopic', { Name: 'orders' });
      await subscribe('mail');
      await subscribe('stock');
      for (const list of [audited, queueUses, topicUses]) list.length = 0;
    });

    it('is with every queue or with none: one whose write fails fails the publish, and counts no message', async () => {
      await db.dataSource.query(`CREATE FUNCTION refuse_stock() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.queue_id = '${byName.stock.id}' THEN RAISE EXCEPTION 'the disk is full'; END IF; RETURN NEW; END $$`);
      await db.dataSource.query('CREATE TRIGGER refuse_stock BEFORE INSERT ON queue_messages FOR EACH ROW EXECUTE FUNCTION refuse_stock()');
      try {
        await expect(call('Publish', { TopicArn: TOPIC, Message: 'hello' })).rejects.toThrow('the disk is full');
      } finally {
        await db.dataSource.query('DROP TRIGGER refuse_stock ON queue_messages');
        await db.dataSource.query('DROP FUNCTION refuse_stock()');
      }

      expect(await held()).toBe(0);
      expect(queueUses).toEqual([]);
      // The request alone: it named the topic, and published nothing.
      expect(topicUses).toEqual([{ topic: expect.objectContaining({ name: 'orders' }), requests: 1 }]);
    });

    it('goes on past a queue that is gone, which is counted as failed, and counts a request for each 64 KB at the topic and at each queue', async () => {
      await subscribe('closed');
      await call('Publish', { TopicArn: TOPIC, Message: 'a'.repeat(65_537) });

      expect([(await taken(byName.mail)).length, (await taken(byName.stock)).length]).toEqual([1, 1]);
      expect(queueUses.map(({ queueName, requests, sentSizes }) => [queueName, requests, sentSizes?.length]).sort()).toEqual([
        ['mail', 2, 1],
        ['stock', 2, 1],
      ]);
      const topic = expect.objectContaining({ name: 'orders' });
      expect(topicUses.filter(({ delivered }) => delivered !== undefined)).toEqual([{ topic, requests: 0, publishedSizes: [65_537], delivered: 2, failed: 1, filteredOut: 0, redriven: 0 }]);
      expect(topicUses.filter(({ requests }) => requests)).toEqual([{ topic, requests: 1 }, { topic, requests: 2 }]);
    });

    it('waits for its queue’s delay, names the topic as its sender, and keeps the trace it came with', async () => {
      await db.dataSource.query('UPDATE queues SET delay_seconds = 60 WHERE id = $1', [byName.stock.id]);
      try {
        await call('Publish', { TopicArn: TOPIC, Message: 'hello' }, { trace: '1-67891233-abcdef012345678912345678' });
      } finally {
        await db.dataSource.query('UPDATE queues SET delay_seconds = 0 WHERE id = $1', [byName.stock.id]);
      }

      const [mail] = await queues.receive(byName.mail, 10, 30, new Date());
      expect(mail.meta).toEqual({ senderId: TOPIC, systemAttributes: { AWSTraceHeader: { DataType: 'String', StringValue: 'Root=1-67891233-abcdef012345678912345678' } } });
      expect(await queues.receive(byName.stock, 10, 30, new Date())).toEqual([]);
      expect(await queues.receive(byName.stock, 10, 30, new Date(Date.now() + 61_000))).toHaveLength(1);
    });

    it('has its functions called once it commits, and not before, each in the trace it came with, or in one of its own', async () => {
      await subscribeFunction('resize');
      const topic = await db.dataSource.getRepository(Topic).findOneByOrFail({ name: 'orders' });
      const publish = async (Message: string, context: { trace?: string } = {}) => {
        const write = await publisher.writer(topic, [publicationOf(QueryInput.of({ Message }), topic)], { plan: roomy, ...context });
        await db.dataSource.transaction(async (manager) => {
          await write(manager);
          // Read on another connection, which the transaction isn't on.
          expect([await held(), callUses]).toEqual([0, []]);
        });
      };

      const trace = '1-67891233-abcdef012345678912345678';
      await publish('hello', { trace });
      expect((await calledOf(resize)).map(({ attributes }) => attributes)).toEqual([{ origin: 'topic', topic: 'orders', trace }]);
      expect(callUses).toEqual([{ functionId: resize.id, accountId: ACCOUNT, received: 1 }]);
      expect(await held()).toBe(2);

      await db.dataSource.query('DELETE FROM queue_messages');
      callUses.length = 0;
      await publish('again');
      expect((await calledOf(resize)).map(({ attributes }) => attributes.trace)).toEqual([expect.stringMatching(/^1-[0-9a-f]{8}-[0-9a-f]{24}$/)]);
    });

    it('goes on past a function that is gone, an alias that is, and an event too large for a call that doesn’t wait, each counted as failed', async () => {
      for (const name of ['resize', 'resize:old', 'closed']) await subscribeFunction(name);
      await call('Publish', { TopicArn: TOPIC, Message: 'hello' });
      expect(await calledOf(resize)).toHaveLength(1);

      // Each of these characters is six bytes in JSON: 1.2 MB of it.
      await call('Publish', { TopicArn: TOPIC, Message: '\u0001'.repeat(200_000) });
      expect(await calledOf(resize)).toEqual([]);
      expect([(await taken(byName.mail)).length, (await taken(byName.stock)).length]).toEqual([2, 2]);
      expect(topicUses.flatMap(({ delivered, failed }) => (delivered === undefined ? [] : [[delivered, failed]]))).toEqual([
        [3, 2],
        [2, 3],
      ]);
    });

    it('counts what filter policies leave out apart from what failed, and asks a function’s of the text the function gets', async () => {
      const policy = { FilterPolicy: '{"kind": ["order"]}', FilterPolicyScope: 'MessageBody' };
      await subscribe('closed', policy);
      const { SubscriptionArn } = (await subscribeFunction('resize')) as { SubscriptionArn: string };
      for (const [AttributeName, AttributeValue] of Object.entries(policy).reverse()) await call('SetSubscriptionAttributes', { SubscriptionArn, AttributeName, AttributeValue });
      const publish = (texts: object) => call('Publish', { TopicArn: TOPIC, MessageStructure: 'json', Message: JSON.stringify({ default: 'for all', ...texts }) });
      await publish({ lambda: '{"kind": "order"}' });
      await publish({ sqs: '{"kind": "order"}' });

      expect((await calledOf(resize)).map(({ body }) => (JSON.parse(body) as SnsEvent).Records[0].Sns.Message)).toEqual(['{"kind": "order"}']);
      expect(topicUses.flatMap(({ delivered, failed, filteredOut }) => (delivered === undefined ? [] : [[delivered, failed, filteredOut]]))).toEqual([
        [3, 0, 1],
        [2, 1, 1],
      ]);
    });

    it('fails alone for a filter that would go through more of its messages than one publish may, and is with the queues that have none', async () => {
      await subscribeFunction('resize');
      await db.dataSource.query(`UPDATE topic_subscriptions SET filter_policy = $1, filter_policy_scope = 'MessageBody' WHERE protocol = 'lambda'`, [JSON.stringify({ n: Array.from({ length: 150 }, (_, n) => -1 - n) })]);
      await call('Publish', { TopicArn: TOPIC, Message: JSON.stringify({ n: Array.from({ length: 50_000 }, (_, n) => n % 10) }) });

      expect([(await taken(byName.mail)).length, (await taken(byName.stock)).length, (await calledOf(resize)).length]).toEqual([1, 1, 0]);
      expect(topicUses.find(({ delivered }) => delivered !== undefined)).toMatchObject({ delivered: 2, failed: 1, filteredOut: 0 });
    });

    it("is refused whole when the account's messages have no room for every copy, and no SDK sends it again", async () => {
      const small = plan({ topics: 1, subscriptionsPerTopic: 5, queueStorageMb: 1 });
      const message = { TopicArn: TOPIC, Message: 'a'.repeat(200_000) };
      await call('Publish', message, { plan: small });
      await call('Publish', message, { plan: small });
      const before = await held();

      const [status, code, text] = await refusal(call('Publish', message, { plan: small }));
      expect([status, code]).toEqual([403, 'OverLimit']);
      expect(text).toContain('more than the 1 MB together of the Starter plan');
      expect([before, await held()]).toEqual([4, 4]);
    });
  });

  describe('a message’s signature', () => {
    const DAY = 86_400_000;
    const published = async (Message: string) => {
      await call('Publish', { TopicArn: TOPIC, Message });
      return JSON.parse((await taken(byName.mail))[0].body) as Fields;
    };

    it("is made as the topic's SignatureVersion says, with one key for every backend, and none when every subscription is raw", async () => {
      await call('CreateTopic', { Name: 'orders' });
      await subscribe('mail');
      const first = await published('by SHA1');
      await call('SetTopicAttributes', { TopicArn: TOPIC, AttributeName: 'SignatureVersion', AttributeValue: '2' });
      const second = await published('by SHA256');

      expect([first.SignatureVersion, second.SignatureVersion, await isSigned(first), await isSigned(second)]).toEqual(['1', '2', true, true]);
      expect(second.SigningCertURL).toBe(first.SigningCertURL);
      expect((await otherKeys().current()).certificateUrl).toBe(first.SigningCertURL);
    });

    it('is a new key’s after a year, the same for the backends that ask at once, and the old certificate stays served', async () => {
      const now = Date.now();
      const old = (await signingKeys.current()).certificateUrl;
      const [row] = await db.dataSource.getRepository(TopicSigningKey).find();
      expect(JSON.stringify(row.privateKey)).not.toContain('PRIVATE KEY');

      const later = new Date(now + 366 * DAY);
      const backends = [otherKeys(), otherKeys(), otherKeys()];
      const renewed = await Promise.all(backends.map((backend) => backend.current(later)));
      expect([new Set(renewed.map(({ certificateUrl }) => certificateUrl)).size, await db.dataSource.getRepository(TopicSigningKey).count()]).toEqual([1, 2]);
      expect(renewed[0].certificateUrl).not.toBe(old);
      // This backend signs with the key it holds while it looks for the newer one, then with that one.
      expect((await signingKeys.current(later)).certificateUrl).toBe(old);
      for (let n = 0; n < 200 && (await signingKeys.current(later)).certificateUrl === old; n += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      expect((await signingKeys.current(later)).certificateUrl).toBe(renewed[0].certificateUrl);

      const certificate = new X509Certificate((await backends[0].certificate(certificateOf(new URL(old).pathname)!))!);
      expect([certificate.subject, new Date(certificate.validTo) > later, await backends[0].certificate('0'.repeat(32))]).toEqual(['CN=sns.example.com', true, null]);
    });
  });

  it('deletes a subscription by the link in its messages, for whoever follows it, once; and nothing by a link that names no subscription', async () => {
    await call('CreateTopic', { Name: 'orders' });
    const arn = (await subscribe('mail'))!.SubscriptionArn as string;
    await call('Publish', { TopicArn: TOPIC, Message: 'hello' });
    const link = new URL((JSON.parse((await taken(byName.mail))[0].body) as Fields).UnsubscribeURL as string);
    expect([link.searchParams.get('Action'), link.searchParams.get('SubscriptionArn')]).toEqual(['Unsubscribe', arn]);
    for (const list of [audited, topicUses]) list.length = 0;

    const follow = (query: string) => operations.byLink('Unsubscribe', QueryInput.read(query));
    for (const other of [arn.replace(':orders:', ':invoices:'), arn.replace(ACCOUNT, '000000000002'), `${arn.slice(0, -4)}0000`]) await follow(`Action=Unsubscribe&SubscriptionArn=${other}`);
    expect([audited, topicUses]).toEqual([[], []]);
    await follow(link.search.slice(1));
    await follow(link.search.slice(1));

    expect(audited).toEqual([{ accountId: ACCOUNT, action: 'topic.unsubscribe', resource: 'topic:orders', details: { protocol: 'sqs', endpoint: queueArnOf('mail') } }]);
    expect(topicUses).toEqual([{ topic: expect.objectContaining({ name: 'orders' }), requests: 1 }]);
    expect(plain(await call('GetTopicAttributes', { TopicArn: TOPIC }))).toMatchObject({ Attributes: { SubscriptionsConfirmed: '0', SubscriptionsDeleted: '1' } });
  });

  describe('an address', () => {
    const SHOP = 'https://127.0.0.1:8443/orders';
    const DAY = 24 * 3600_000;
    let posted: WebhookRequest[];
    let worker: AddressDeliveries;
    /** What the addresses answer, one after the other, then 200: a status, or an error when nothing answers. */
    let answers: Array<number | Error>;
    const posting = (allowPrivate?: boolean) => {
      const made = backend(allowPrivate);
      made.post = async (request) => {
        posted.push(request);
        const answer = answers.shift() ?? 200;
        if (answer instanceof Error) throw answer;
        return answer;
      };
      return made;
    };
    const look = async (by = worker, at = new Date()) => {
      await by.look(at);
      await by.settled();
      return posted.splice(0);
    };
    const later = (ms: number) => new Date(Date.now() + ms);
    const document = ({ body }: WebhookRequest) => JSON.parse(body) as Record<string, string>;
    const subscribeShop = async (attributes: Record<string, string> = {}, endpoint = SHOP) =>
      (await call('Subscribe', {
        TopicArn: TOPIC,
        Protocol: 'https',
        Endpoint: endpoint,
        ReturnSubscriptionArn: 'true',
        Attributes: { entry: Object.entries(attributes).map(([key, value]) => ({ key, value })) },
      }))!.SubscriptionArn as string;
    const followed = (link: string) => {
      const { searchParams, search } = new URL(link);
      return operations.byLink(searchParams.get('Action') as 'Unsubscribe', QueryInput.read(search.slice(1)));
    };
    /** An address that has confirmed its subscription. */
    const confirmed = async (attributes: Record<string, string> = {}, endpoint = SHOP) => {
      const arn = await subscribeShop(attributes, endpoint);
      const asked = (await look()).find(({ url }) => url.href === endpoint);
      await followed(document(asked!).SubscribeURL);
      topicUses.length = 0;
      return arn;
    };
    const publish = (Message: string, more: { [name: string]: QueryValue } = {}) => call('Publish', { TopicArn: TOPIC, Message, ...more });
    const counted = () => topicUses.map(({ requests = 0, delivered = 0, failed = 0, redriven = 0 }) => ({ requests, delivered, failed, redriven })).reduce((sum, use) => ({ requests: sum.requests + use.requests, delivered: sum.delivered + use.delivered, failed: sum.failed + use.failed, redriven: sum.redriven + use.redriven }));

    beforeEach(async () => {
      [posted, answers] = [[], []];
      worker = posting();
      await call('CreateTopic', { Name: 'orders' });
    });

    it('is asked to confirm its subscription, by a signed message whose link anyone may follow, and gets what is published from then on', async () => {
      const arn = await subscribeShop();
      const [asked, ...others] = await look();
      const { Signature, SigningCertURL, SignatureVersion, ...fields } = document(asked);
      expect(others).toEqual([]);
      expect(asked.headers).toMatchObject({ 'x-amz-sns-message-type': 'SubscriptionConfirmation', 'x-amz-sns-message-id': fields.MessageId, 'x-amz-sns-topic-arn': TOPIC, 'content-type': 'text/plain; charset=UTF-8' });
      expect(asked.headers).not.toHaveProperty('x-amz-sns-subscription-arn');
      expect(fields).toEqual({
        Type: 'SubscriptionConfirmation',
        MessageId: fields.MessageId,
        Token: expect.stringMatching(/^[0-9a-f]{64}$/),
        TopicArn: TOPIC,
        Message: `You have chosen to subscribe to the topic ${TOPIC}.\nTo confirm the subscription, visit the SubscribeURL included in this message.`,
        SubscribeURL: `${BASE}/?Action=ConfirmSubscription&TopicArn=${TOPIC}&Token=${fields.Token}`,
        Timestamp: fields.Timestamp,
      });
      const certificate = new X509Certificate((await signingKeys.certificate(certificateOf(new URL(SigningCertURL).pathname)!))!);
      expect([SignatureVersion, verify('sha1', Buffer.from(stringToSign(fields)), certificate.publicKey, Buffer.from(Signature, 'base64'))]).toEqual(['1', true]);

      await publish('too early');
      expect(await look()).toEqual([]);
      audited.length = 0;
      expect([await followed(fields.SubscribeURL), await followed(fields.SubscribeURL)]).toEqual([{ SubscriptionArn: arn }, { SubscriptionArn: arn }]);
      expect(audited).toEqual([{ accountId: ACCOUNT, action: 'topic.confirm_subscription', resource: 'topic:orders', details: { protocol: 'https', endpoint: SHOP } }]);
      expect(plain(await call('GetSubscriptionAttributes', { SubscriptionArn: arn }))).toMatchObject({ Attributes: { PendingConfirmation: 'false', ConfirmationWasAuthenticated: 'false' } });

      topicUses.length = 0;
      await publish('hello', { Subject: 'A new order' });
      const [request] = await look();
      const sent = document(request);
      expect(sent).toMatchObject({ Type: 'Notification', TopicArn: TOPIC, Subject: 'A new order', Message: 'hello', UnsubscribeURL: `${BASE}/?Action=Unsubscribe&SubscriptionArn=${arn}` });
      expect(await isSigned(sent)).toBe(true);
      expect([request.url.href, request.address, request.headers]).toEqual([
        SHOP,
        '127.0.0.1',
        {
          'x-amz-sns-message-type': 'Notification',
          'x-amz-sns-message-id': sent.MessageId,
          'x-amz-sns-topic-arn': TOPIC,
          'x-amz-sns-subscription-arn': arn,
          'content-type': 'text/plain; charset=UTF-8',
          'user-agent': 'Amazon Simple Notification Service Agent',
          'accept-encoding': 'gzip,deflate',
        },
      ]);
      // One request for the publish, and one for the message to the address.
      expect(counted()).toEqual({ requests: 2, delivered: 1, failed: 0, redriven: 0 });
      expect([await look(worker, later(DAY)), await held()]).toEqual([[], 0]);
    });

    it('gets a message alone when it asks for it, said to be what its policy says', async () => {
      await confirmed({ RawMessageDelivery: 'true', DeliveryPolicy: '{"requestPolicy": {"headerContentType": "application/xml"}}' });
      await publish('<order/>');

      expect(await look()).toMatchObject([{ body: '<order/>', headers: { 'content-type': 'application/xml', 'x-amz-sns-rawdelivery': 'true' } }]);
    });

    it('is tried again after a failure that may pass, as its policy says, until it answers', async () => {
      await confirmed();
      answers = [500, new Error('timed out'), 429];
      await publish('hello');

      expect(await look()).toHaveLength(1);
      expect(await look(worker, later(19_000))).toEqual([]);
      for (let n = 0; n < 3; n += 1) expect(await look(worker, later(23_000))).toHaveLength(1);
      expect(await look(worker, later(DAY))).toEqual([]);
      expect(counted()).toEqual({ requests: 2, delivered: 1, failed: 3, redriven: 0 });
    });

    it('that fails every try, or refuses the message, or is one FF never calls, has it in the dead-letter queue, as it was sent', async () => {
      const RedrivePolicy = JSON.stringify({ deadLetterTargetArn: queueArnOf('stock') });
      await confirmed({ RedrivePolicy, RawMessageDelivery: 'true' });
      const attributes = { entry: [{ Name: 'state', Value: { DataType: 'String', StringValue: 'paid' } }] };
      answers = [503, 503, 503, 503];
      await publish('tried', { MessageAttributes: attributes, MessageGroupId: 'customer-42' });
      for (let n = 0; n < 4; n += 1) expect(await look(worker, later(23_000))).toHaveLength(1);
      expect(await taken(byName.stock)).toMatchObject([{ body: 'tried', messageGroupId: 'customer-42', meta: { senderId: TOPIC, messageAttributes: { state: { DataType: 'String', StringValue: 'paid' } } } }]);
      expect(counted()).toEqual({ requests: 2, delivered: 0, failed: 4, redriven: 1 });
      expect(queueUses.at(-1)).toMatchObject({ queueName: 'stock', requests: 1 });

      for (const final of [400, 404, 302]) {
        answers = [final];
        await publish(`answered ${final}`);
        expect(await look()).toHaveLength(1);
        expect((await taken(byName.stock)).map(({ body }) => body)).toEqual([`answered ${final}`]);
      }

      await publish('to a private address');
      expect(await look(posting(false))).toEqual([]);
      expect((await taken(byName.stock)).map(({ body, meta }) => [body, Object.keys(meta).sort()])).toEqual([['to a private address', ['senderId']]]);
      expect(await held()).toBe(0);
    });

    it('gets each message once from backends that look at once, and no more at a time than its host is sent', async () => {
      await confirmed();
      for (let n = 0; n < 3; n += 1) {
        await call('PublishBatch', { TopicArn: TOPIC, PublishBatchRequestEntries: { member: Array.from({ length: 10 }, (_, m) => ({ Id: String(m), Message: `${n}${m}` })) } });
      }
      const others = [worker, posting(), posting()];
      await Promise.all(others.map((one) => one.look(new Date())));
      await Promise.all(others.map((one) => one.settled()));
      const first = posted.splice(0).map((request) => document(request).Message);
      expect(first.length).toBeLessThanOrEqual(30);
      expect(await worker.look(new Date())).toBeUndefined();
      const rest = [...first];
      for (let n = 0; n < 4; n += 1) rest.push(...(await look()).map((request) => document(request).Message));

      expect([...rest].sort()).toEqual(Array.from({ length: 30 }, (_, n) => String(n).padStart(2, '0')));
    });

    it('gets ten at a time from one backend, whatever waits for it', async () => {
      await confirmed();
      for (let n = 0; n < 2; n += 1) {
        await call('PublishBatch', { TopicArn: TOPIC, PublishBatchRequestEntries: { member: Array.from({ length: 10 }, (_, m) => ({ Id: String(m), Message: `${n}${m}` })) } });
      }

      expect([(await look()).length, (await look()).length, (await look()).length]).toEqual([10, 10, 0]);
    });

    it('gets no more a second than its policy says, each wait using none of its tries', async () => {
      await confirmed({ DeliveryPolicy: '{"throttlePolicy": {"maxReceivesPerSecond": 2}}' });
      await call('PublishBatch', { TopicArn: TOPIC, PublishBatchRequestEntries: { member: Array.from({ length: 5 }, (_, m) => ({ Id: String(m), Message: String(m) })) } });
      const at = later(5000);
      const counts = [];
      for (const ms of [0, 10, 400, 600, 1000, 2000, 3000]) counts.push((await look(worker, new Date(at.getTime() + ms))).length);

      expect(counts).toEqual([2, 0, 0, 1, 1, 1, 0]);
      expect(counted()).toEqual({ requests: 6, delivered: 5, failed: 0, redriven: 0 });
    });

    it('whose subscription its link ends is told so, gets nothing more, and may take it back for two days', async () => {
      const arn = await confirmed();
      await publish('first');
      const unsubscribe = document((await look())[0]).UnsubscribeURL;
      await publish('on its way');
      await followed(unsubscribe);
      const [told, ...others] = await look();
      expect(others).toEqual([]);
      expect(told.headers).toMatchObject({ 'x-amz-sns-message-type': 'UnsubscribeConfirmation', 'x-amz-sns-subscription-arn': arn });
      expect(document(told).Message).toBe(`You have chosen to deactivate subscription ${arn}.\nTo cancel this operation and restore the subscription, visit the SubscribeURL included in this message.`);
      expect(plain(await call('ListSubscriptionsByTopic', { TopicArn: TOPIC }))).toMatchObject({ Subscriptions: [] });
      expect(await refusal(call('GetSubscriptionAttributes', { SubscriptionArn: arn }))).toEqual([404, 'NotFound', 'Subscription does not exist']);
      await publish('meanwhile');
      expect(await look()).toEqual([]);

      expect(await followed(document(told).SubscribeURL)).toEqual({ SubscriptionArn: arn });
      await publish('again');
      expect((await look()).map((request) => document(request).Message)).toEqual(['again']);
      expect(plain(await call('GetTopicAttributes', { TopicArn: TOPIC }))).toMatchObject({ Attributes: { SubscriptionsConfirmed: '1', SubscriptionsDeleted: '0' } });

      await followed(unsubscribe);
      const [last] = await look();
      await worker.tidy(later(2 * DAY + 1000));
      expect(await refusal(followed(document(last).SubscribeURL) as Promise<unknown>)).toEqual([400, 'InvalidParameter', 'Invalid parameter: Token']);
      expect(await db.dataSource.getRepository(TopicSubscription).count({ withDeleted: true })).toBe(0);
    });

    it('that never confirms its subscription has two days to, and the last token it was given alone', async () => {
      await subscribeShop();
      const [first] = await look();
      await subscribeShop();
      const [second] = await look();
      expect(await refusal(followed(document(first).SubscribeURL) as Promise<unknown>)).toEqual([400, 'InvalidParameter', 'Invalid parameter: Token']);
      await worker.tidy(later(2 * DAY - 60_000));
      expect(await db.dataSource.getRepository(TopicSubscription).count()).toBe(1);
      await worker.tidy(later(2 * DAY + 1000));
      expect(await db.dataSource.getRepository(TopicSubscription).count()).toBe(0);
      expect(await refusal(followed(document(second).SubscribeURL) as Promise<unknown>)).toEqual([400, 'InvalidParameter', 'Invalid parameter: Token']);
      expect(await held()).toBe(0);
    });

    it("confirmed by one of the account's keys, which asks for it, isn't ended by its link", async () => {
      const arn = await subscribeShop();
      const { Token } = document((await look())[0]);
      expect(await call('ConfirmSubscription', { TopicArn: TOPIC, Token, AuthenticateOnUnsubscribe: 'true' })).toEqual({ SubscriptionArn: arn });
      expect(plain(await call('GetSubscriptionAttributes', { SubscriptionArn: arn }))).toMatchObject({ Attributes: { ConfirmationWasAuthenticated: 'true' } });
      expect((await refusal(followed(`${BASE}/?Action=Unsubscribe&SubscriptionArn=${arn}`) as Promise<unknown>)).slice(0, 2)).toEqual([403, 'AuthorizationError']);

      await call('Unsubscribe', { SubscriptionArn: arn });
      expect([await look(), await db.dataSource.getRepository(TopicSubscription).count({ withDeleted: true })]).toEqual([[], 0]);
    });

    it("that may take its subscription back never makes the topic's pass the plan's, nor keeps its own place from a new one", async () => {
      const narrow = { plan: plan({ topics: 1, subscriptionsPerTopic: 2, queueStorageMb: 100 }) };
      const first = await confirmed();
      const second = await confirmed({}, `${SHOP}/2`);
      for (const arn of [first, second]) await followed(`${BASE}/?Action=Unsubscribe&SubscriptionArn=${arn}`);
      const told = await look();
      const restore = (arn: string) => followed(document(told.find(({ headers }) => headers['x-amz-sns-subscription-arn'] === arn)!).SubscribeURL);
      await call('Subscribe', { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: queueArnOf('mail') }, narrow);

      // The one that waited the longest gave its place; the other may still be taken back, which fills the plan's.
      expect(await refusal(restore(first) as Promise<unknown>)).toEqual([400, 'InvalidParameter', 'Invalid parameter: Token']);
      expect(await restore(second)).toEqual({ SubscriptionArn: second });
      expect((await refusal(call('Subscribe', { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: queueArnOf('stock') }, narrow))).slice(0, 2)).toEqual([403, 'SubscriptionLimitExceeded']);

      await followed(`${BASE}/?Action=Unsubscribe&SubscriptionArn=${second}`);
      expect(await subscribeShop({}, `${SHOP}/2`)).not.toBe(second);
      expect(await db.dataSource.getRepository(TopicSubscription).count({ withDeleted: true })).toBe(2);
    });

    it("of an account FF turned off gets nothing until it is on again", async () => {
      await confirmed();
      await publish('hello');
      await db.dataSource.query('UPDATE accounts SET storage_disabled_at = now(), storage_disabled_reason = $1', ['a reason']);
      expect(await look()).toEqual([]);
      await db.dataSource.query('UPDATE accounts SET storage_disabled_at = NULL, storage_disabled_reason = NULL');
      expect(await look()).toHaveLength(1);
    });
  });

  describe('a FIFO topic', () => {
    const FIFO = `${TOPIC}.fifo`;
    const publish = (Message: string, MessageGroupId: string, MessageDeduplicationId = Message, by: Partial<SnsCaller> = {}) => call('Publish', { TopicArn: FIFO, Message, MessageGroupId, MessageDeduplicationId }, by);
    const subscribed = (queue: string, raw = 'true') => call('Subscribe', { TopicArn: FIFO, Protocol: 'sqs', Endpoint: queueArnOf(queue), Attributes: { entry: [{ key: 'RawMessageDelivery', value: raw }] } });
    /** What a queue holds, in the order it would be received in. */
    const heldBy = async (queue: Queue): Promise<string[]> =>
      (await db.dataSource.query<Array<{ body: string }>>('SELECT body FROM queue_messages WHERE queue_id = $1 ORDER BY sequence_number, id', [queue.id])).map(({ body }) => body);

    beforeEach(async () => {
      await call('CreateTopic', { Name: 'orders.fifo', Attributes: { entry: [{ key: 'FifoTopic', value: 'true' }] } });
      for (const list of [audited, queueUses, topicUses]) list.length = 0;
    });

    it('has one order of a group, its numbers growing, the same in every queue, however many publish at once', async () => {
      await subscribed('first.fifo', 'false');
      await subscribed('second.fifo', 'false');
      const answers = await Promise.all(Array.from({ length: 40 }, (_, n) => publish(`message-${n}`, 'g')));

      const inOrder = [...answers].map((answer) => answer?.SequenceNumber as string).sort();
      const numbers = async (queue: Queue) => (await heldBy(queue)).map((body) => (JSON.parse(body) as { SequenceNumber: string }).SequenceNumber);
      expect(new Set(inOrder).size).toBe(40);
      expect(await numbers(byName['first.fifo'])).toEqual(inOrder);
      expect(await numbers(byName['second.fifo'])).toEqual(inOrder);
    });

    it('takes batches whose groups cross without one waiting for the other for ever', async () => {
      await subscribed('second.fifo');
      await subscribed('first.fifo');
      const batch = (round: number, groups: string[]) =>
        call('PublishBatch', { TopicArn: FIFO, PublishBatchRequestEntries: { member: groups.map((MessageGroupId, n) => ({ Id: String(n), Message: 'm', MessageGroupId, MessageDeduplicationId: `${round}-${groups.join('')}-${n}` })) } });
      const answers = await Promise.all(Array.from({ length: 20 }, (_, round) => batch(round, round % 2 ? ['a', 'b', 'c'] : ['c', 'b', 'a'])));

      expect(answers.map((answer) => (answer?.Successful as unknown[]).length)).toEqual(Array(20).fill(3));
      expect([(await heldBy(byName['first.fifo'])).length, (await heldBy(byName['second.fifo'])).length]).toEqual([60, 60]);
    });

    it('takes one of two messages with one ID published at once, in groups of their own, and answers both the same', async () => {
      await subscribed('stock');
      const answers = await Promise.all(['a', 'b', 'c', 'd'].map((group) => publish(`from ${group}`, group, 'same')));

      expect(new Set(answers.map((answer) => `${answer?.MessageId as string} ${answer?.SequenceNumber as string}`)).size).toBe(1);
      expect(await heldBy(byName.stock)).toHaveLength(1);
    });

    it("forgets a message whose publish failed, and every one after five minutes", async () => {
      await subscribed('stock');
      expect((await refusal(publish('hello', 'g', 'one', { plan: plan({ topics: 1, queueStorageMb: 0 }) }))).slice(0, 2)).toEqual([403, 'OverLimit']);
      const first = await publish('hello', 'g', 'one');
      expect(await heldBy(byName.stock)).toEqual(['hello']);

      await fifoTopics.forget();
      expect(await publish('hello', 'g', 'one')).toEqual(first);
      await db.dataSource.query(`UPDATE topic_deduplications SET ends_at = now() - interval '1 ms'`);
      const again = await publish('hello again', 'g', 'one');
      expect(again?.MessageId).not.toBe(first?.MessageId);
      expect(await heldBy(byName.stock)).toEqual(expect.arrayContaining(['hello', 'hello again']));

      await db.dataSource.query(`UPDATE topic_deduplications SET ends_at = now() - interval '1 ms'`);
      await fifoTopics.forget();
      expect(await db.dataSource.query('SELECT 1 FROM topic_deduplications')).toEqual([]);
    });

    it('counts a repeat as a request alone; and a message that a queue had already as the queue counts one sent again', async () => {
      await subscribed('first.fifo');
      await queues.send(byName['first.fifo'], [{ messageId: '11111111-2222-3333-4444-555555555555', body: 'sent alone', messageGroupId: 'g', deduplicationId: 'one', meta: {}, sizeBytes: 10, delaySeconds: 0 }], new Date());
      topicUses.length = 0;
      await publish('hello', 'g', 'one');
      await publish('hello', 'g', 'one');

      expect(await heldBy(byName['first.fifo'])).toEqual(['sent alone']);
      expect(queueUses.map(({ queueName, requests, sentSizes, repeated }) => ({ queueName, requests, sentSizes, repeated }))).toEqual([{ queueName: 'first.fifo', requests: 1, sentSizes: [], repeated: 1 }]);
      expect(topicUses.filter(({ requests }) => requests).map(({ requests }) => requests)).toEqual([1, 1]);
      expect(topicUses.flatMap(({ publishedSizes = [] }) => publishedSizes)).toEqual([5]);
    });

    it("is made by its name alone in FF's API, which answers a message's number", async () => {
      const principal = { accountId: ACCOUNT } as Principal;
      expect(await api.create(principal, { name: 'events.fifo', contentBasedDeduplication: true })).toMatchObject({ name: 'events.fifo', fifoTopic: true, contentBasedDeduplication: true, fifoThroughputScope: 'Topic' });
      const published = await api.publish(principal, 'events.fifo', { message: 'hello', messageGroupId: 'g' });
      expect(published).toEqual({ messageId: expect.any(String), sequenceNumber: expect.stringMatching(/^\d{20}$/) });
      expect(await api.publish(principal, 'events.fifo', { message: 'hello', messageGroupId: 'g' })).toEqual(published);
      await expect(api.publish(principal, 'events.fifo', { message: 'hello' })).rejects.toThrow('The MessageGroupId parameter is required for FIFO topics');
      expect(await api.create(principal, { name: 'events' })).toMatchObject({ fifoTopic: false });
      await expect(api.update(principal, 'events', { contentBasedDeduplication: true })).rejects.toThrow('Content-based deduplication can only be set for FIFO topics');
    });
  });

  describe('a topic that FF itself publishes to, for a bucket or a function', () => {
    let destinations: TopicDestinations;
    let topic: Topic;
    let allowed: typeof roomy;
    const refused = jest.fn<undefined, [string]>();

    beforeEach(async () => {
      allowed = roomy;
      destinations = new TopicDestinations(db.dataSource, topics, publisher, { forAccount: async () => allowed } as never, counts, { getOrThrow: () => ({ region: REGION }) } as never);
      await call('CreateTopic', { Name: 'orders' });
      await call('Subscribe', { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: queueArnOf('mail') });
      await call('Subscribe', { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: queueArnOf('stock'), Attributes: { entry: [{ key: 'RawMessageDelivery', value: 'true' }] } });
      topic = (await destinations.find(ACCOUNT, TOPIC)) as Topic;
      refused.mockClear();
      for (const list of [queueUses, topicUses]) list.length = 0;
    });

    it("is the account's alone, in FF's region", async () => {
      expect(topic.name).toBe('orders');
      expect(await Promise.all([destinations.find('000000000002', TOPIC), destinations.find(ACCOUNT, TOPIC.replace(REGION, 'eu-west-3')), destinations.find(ACCOUNT, `${TOPIC}-gone`), destinations.find(ACCOUNT, queueArnOf('mail'))])).toEqual(Array(4).fill(undefined));
    });

    it('has its subscribers get the message, its subject and its attributes, in the trace it came with, counted as a publish', async () => {
      const trace = '1-67891233-abcdef012345678912345678';
      await destinations.publish(topic, { message: '{"order":42}', subject: 'Amazon S3 Notification', attributes: { RequestID: { DataType: 'String', StringValue: 'req-1' } }, trace }, refused);

      const [mail] = await queues.receive(byName.mail, 10, 30, new Date());
      expect(JSON.parse(mail.body)).toMatchObject({ TopicArn: TOPIC, Subject: 'Amazon S3 Notification', Message: '{"order":42}', MessageAttributes: { RequestID: { Type: 'String', Value: 'req-1' } } });
      const [stock] = await queues.receive(byName.stock, 10, 30, new Date());
      expect([stock.body, stock.meta]).toEqual([
        '{"order":42}',
        { senderId: TOPIC, messageAttributes: { RequestID: { DataType: 'String', StringValue: 'req-1' } }, systemAttributes: { AWSTraceHeader: { DataType: 'String', StringValue: `Root=${trace}` } } },
      ]);
      expect(topicUses.reduce((sum, { requests = 0 }) => sum + requests, 0)).toBe(1);
      expect(topicUses.flatMap(({ publishedSizes = [] }) => publishedSizes)).toHaveLength(1);
      expect(refused).not.toHaveBeenCalled();
    });

    it('takes none over its largest message, which is said before the transaction it would be part of', async () => {
      expect(await destinations.writer(topic, { message: 'x'.repeat(262_145) }, refused)).toBeUndefined();
      expect(refused.mock.calls).toEqual([['Invalid parameter: Message too long']]);
    });

    it("leaves the rest of its transaction standing when the account's messages have no room for it, which is said once that commits; and is written with the rest, or not at all", async () => {
      allowed = plan({ topics: 1, queueStorageMb: 0 });
      const full = await destinations.writer(topic, { message: 'hello' }, refused);
      await db.dataSource.transaction(async (manager) => {
        await manager.query(`UPDATE topics SET display_name = 'kept' WHERE id = $1`, [topic.id]);
        await full?.(manager);
        expect(refused).not.toHaveBeenCalled();
      });
      expect(refused.mock.calls).toEqual([[expect.stringContaining("The account's messages would hold more than the 0 MB together")]]);
      expect([(await topics.find(ACCOUNT, 'orders'))?.displayName, await held(), topicUses]).toEqual(['kept', 0, []]);

      allowed = roomy;
      const write = await destinations.writer(topic, { message: 'hello' }, refused);
      const undone = db.dataSource.transaction(async (manager) => {
        await write?.(manager);
        throw new Error('the event came back');
      });
      await expect(undone).rejects.toThrow('the event came back');
      expect([await held(), topicUses, queueUses]).toEqual([0, [], []]);
    });
  });

  describe('what two requests at once ask for', () => {
    it('makes one topic of one name, and no more topics than the plan allows', async () => {
      const arns = await Promise.all(Array.from({ length: 5 }, () => call('CreateTopic', { Name: 'orders' })));
      expect(new Set(arns.map((answer) => answer?.TopicArn))).toEqual(new Set([TOPIC]));
      expect(audited.map(({ action }) => action)).toEqual(['topic.create']);

      const two = plan({ topics: 2, subscriptionsPerTopic: 1 });
      const made = await Promise.allSettled(['a', 'b', 'c'].map((Name) => call('CreateTopic', { Name }, { plan: two })));
      const refused = made.filter((one): one is PromiseRejectedResult => one.status === 'rejected').map(({ reason }) => [(reason as SnsError).code, (reason as SnsError).message]);
      expect(refused).toEqual(Array(2).fill(['TopicLimitExceeded', 'The Starter plan allows 2 topics per account: delete one first.']));
    });

    it('makes one subscription of one queue, and no more subscriptions than the plan allows', async () => {
      await call('CreateTopic', { Name: 'orders' });
      const arns = await Promise.all(Array.from({ length: 5 }, () => subscribe('mail')));
      expect(new Set(arns.map((answer) => answer?.SubscriptionArn)).size).toBe(1);

      const more = call('Subscribe', { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: queueArnOf('stock') }, { plan: plan({ topics: 2, subscriptionsPerTopic: 1 }) });
      expect(await refusal(more)).toEqual([403, 'SubscriptionLimitExceeded', 'The Starter plan allows 1 subscription per topic: delete one first.']);
    });

    it('never leaves a filter policy with a scope that doesn’t take it, each changed beside the other', async () => {
      await call('CreateTopic', { Name: 'orders' });
      const { SubscriptionArn } = (await subscribe('mail', { FilterPolicy: '{"kind": ["order"]}', FilterPolicyScope: 'MessageBody' })) as { SubscriptionArn: string };
      const set = (AttributeName: string, AttributeValue: string) => call('SetSubscriptionAttributes', { SubscriptionArn, AttributeName, AttributeValue });
      for (let round = 0; round < 10; round += 1) {
        const ended = await Promise.allSettled([set('FilterPolicy', '{"order": {"kind": ["paid"]}}'), set('FilterPolicyScope', 'MessageAttributes')]);
        expect(ended.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
        await set('FilterPolicyScope', 'MessageBody');
        await set('FilterPolicy', '{"kind": ["order"]}');
      }
    });

    it('loses no change of a topic made beside another', async () => {
      await call('CreateTopic', { Name: 'orders' });
      const labels = ['a', 'b', 'c', 'd'];
      await Promise.all(labels.map((Label) => call('AddPermission', { TopicArn: TOPIC, Label, AWSAccountId: { member: ['210987654321'] }, ActionName: { member: ['Publish'] } })));

      const { Attributes } = plain(await call('GetTopicAttributes', { TopicArn: TOPIC })) as { Attributes: { Policy: { Statement: Array<{ Sid: string }> } } };
      expect(Attributes.Policy.Statement.map(({ Sid }) => Sid).sort()).toEqual(['__default_statement_ID', ...labels].sort());
    });
  });

  it('lists a hundred topics and subscriptions at once, and the rest after the token of the last page', async () => {
    await call('CreateTopic', { Name: 'orders' });
    await db.dataSource.query(`INSERT INTO topics (account_id, name) SELECT $1, 'topic-' || lpad(i::text, 3, '0') FROM generate_series(1, 150) AS i`, [ACCOUNT]);
    await db.dataSource.query(`INSERT INTO topic_subscriptions (topic_id, account_id, protocol, endpoint, confirmed_at) SELECT id, account_id, 'sqs', 'arn:aws:sqs:${REGION}:${ACCOUNT}:q' || i, now() FROM topics, generate_series(1, 101) AS i WHERE name = 'orders'`);
    const all = async (operation: SnsOperation, list: string, name: string, input: { [name: string]: QueryValue } = {}) => {
      const pages: string[][] = [];
      for (let token: string | undefined; pages.length === 0 || token; ) {
        const answer = plain(await call(operation, { ...input, NextToken: token })) as Fields;
        pages.push((answer[list] as Fields[]).map((entry) => entry[name] as string));
        token = answer.NextToken as string | undefined;
      }
      expect(new Set(pages.flat()).size).toBe(pages.flat().length);
      return pages.map(({ length }) => length);
    };

    expect(await all('ListTopics', 'Topics', 'TopicArn')).toEqual([100, 51]);
    expect(await all('ListSubscriptions', 'Subscriptions', 'SubscriptionArn')).toEqual([100, 1]);
    expect(await all('ListSubscriptionsByTopic', 'Subscriptions', 'Endpoint', { TopicArn: TOPIC })).toEqual([100, 1]);
    expect(await refusal(call('ListTopics', { NextToken: 'not a token' }))).toEqual([400, 'InvalidParameter', 'Invalid parameter: NextToken']);
  });

  it('lets a key reach the topics it names alone, subscribe the queues it names and the functions it may invoke alone, and only read when it is read-only', async () => {
    await call('CreateTopic', { Name: 'orders' });
    await call('CreateTopic', { Name: 'invoices' });
    await subscribe('mail');
    const reach: KeyReach = { buckets: null, queues: ['mail'], topics: ['orders'], functions: null, functionId: null, functionAccess: null };
    const other = TOPIC.replace('orders', 'invoices');
    const code = async (work: Promise<unknown>) => (await refusal(work)).slice(0, 2);
    const DENIED = [403, 'AuthorizationError'];

    expect(await call('ListTopics', {}, { reach })).toMatchObject({ Topics: [{ TopicArn: TOPIC }] });
    await expect(call('Publish', { TopicArn: TOPIC, Message: 'hello' }, { reach })).resolves.toMatchObject({ MessageId: expect.any(String) });
    for (const arn of [other, TOPIC.replace('orders', 'nowhere')]) expect(await code(call('Publish', { TopicArn: arn, Message: 'hello' }, { reach }))).toEqual(DENIED);
    expect(await code(call('CreateTopic', { Name: 'others' }, { reach }))).toEqual(DENIED);
    expect(await code(call('Subscribe', { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: queueArnOf('stock') }, { reach }))).toEqual(DENIED);
    expect(await code(subscribeFunction('resize', { reach }))).toEqual(DENIED);
    expect(await code(subscribeFunction('resize', { reach: { ...reach, functions: ['resize'], functionAccess: 'read' } }))).toEqual(DENIED);
    await subscribeFunction('resize', { reach: { ...reach, functions: ['resize'], functionAccess: 'invoke' } });

    const used: string[][] = [];
    const reader = { readOnly: true, used: (...use: string[]) => void used.push(use) };
    await call('GetTopicAttributes', { TopicArn: TOPIC }, reader);
    await call('ListTopics', {}, reader);
    expect(used).toEqual([['GetTopicAttributes', 'orders'], ['ListTopics', '']]);
    for (const operation of ['Publish', 'PublishBatch', 'DeleteTopic', 'Subscribe', 'Unsubscribe', 'SetTopicAttributes', 'TagResource', 'AddPermission', 'ConfirmSubscription'] as const) {
      expect(await code(call(operation, { TopicArn: TOPIC }, reader))).toEqual(DENIED);
    }
  });

  describe("FF's own API, beside the SNS endpoint", () => {
    const principal = { accountId: ACCOUNT } as Principal;
    const status = (work: Promise<unknown>): Promise<[number, string]> =>
      work.then(
        () => Promise.reject(new Error('answered')),
        (error: unknown) => {
          if (error instanceof HttpException) return [error.getStatus(), error.message];
          throw error;
        },
      );

    it('makes, shows, changes and deletes a topic that the endpoint sees too, its attributes changed together or not at all', async () => {
      const made = await api.create(principal, { name: 'orders', displayName: 'Orders', policy: { Statement: [] }, tags: { team: 'shop' } });
      expect(made).toMatchObject({ name: 'orders', arn: TOPIC, displayName: 'Orders', signatureVersion: '1', maximumMessageSize: 262_144, policy: { Statement: [] }, subscriptions: { confirmed: 0, pending: 0, deleted: 0 }, tags: { team: 'shop' } });
      expect(await status(api.create(principal, { name: 'orders' }))).toEqual([409, 'The account has a topic named "orders" already']);

      expect(await status(api.update(principal, 'orders', { displayName: 'Changed', policy: { Version: 'x' } }))).toEqual([400, 'Invalid parameter: Policy Reason: it has no Statement']);
      expect((await api.get(ACCOUNT, 'orders')).displayName).toBe('Orders');
      expect(await api.update(principal, 'orders', { signatureVersion: '2', maximumMessageSize: 2048, policy: null, tags: {} })).toMatchObject({ displayName: 'Orders', signatureVersion: '2', maximumMessageSize: 2048, policy: null, tags: {} });
      expect(plain(await call('GetTopicAttributes', { TopicArn: TOPIC }))).toMatchObject({ Attributes: { SignatureVersion: '2', MaximumMessageSize: '2048' } });

      await api.remove(principal, 'orders');
      expect(await status(api.get(ACCOUNT, 'orders'))).toEqual([404, 'The account has no topic named "orders"']);
      expect(audited.map(({ action }) => action)).toEqual(['topic.create', 'topic.update', 'topic.untag', 'topic.delete']);
    });

    it('subscribes a queue, publishes to it, and refuses what the endpoint refuses, as HTTP says it', async () => {
      await api.create(principal, { name: 'orders' });
      const made = await api.subscribe(principal, 'orders', { protocol: 'sqs', endpoint: queueArnOf('mail'), rawMessageDelivery: true });
      expect(made).toMatchObject({ arn: `${TOPIC}:${made.id}`, topic: 'orders', protocol: 'sqs', endpoint: queueArnOf('mail'), rawMessageDelivery: true, filterPolicy: null, filterPolicyScope: 'MessageAttributes' });
      expect(await api.subscriptions(ACCOUNT, 'orders')).toEqual([made]);
      expect((await api.list(ACCOUNT)).map(({ name, subscriptions }) => [name, subscriptions.confirmed])).toEqual([['orders', 1]]);

      const { messageId } = await api.publish(principal, 'orders', { message: 'hello', attributes: { item: { dataType: 'String', stringValue: 'harissa' } }, messageGroupId: 'customer-42' });
      expect(messageId).toMatch(/^[0-9a-f-]{36}$/);
      expect(await taken(byName.mail)).toMatchObject([{ body: 'hello', messageGroupId: 'customer-42', meta: { messageAttributes: { item: { DataType: 'String', StringValue: 'harissa' } } } }]);

      expect(await status(api.publish(principal, 'orders', { message: '' }))).toEqual([400, 'Invalid parameter: Empty message']);
      const untyped = { item: { stringValue: 'harissa' } } as never;
      expect(await status(api.publish(principal, 'orders', { message: 'hello', attributes: untyped }))).toEqual([400, 'Invalid parameter: MessageAttributes.entry.1.Value.DataType Reason: no value for required parameter']);
      expect(await status(api.subscribe(principal, 'orders', { protocol: 'sms', endpoint: '+21600000000' }))).toEqual([400, 'Invalid parameter: Protocol Reason: FF sends no text messages']);
      expect((await api.updateSubscription(principal, made.id, { rawMessageDelivery: false })).rawMessageDelivery).toBe(false);
      const filterPolicy = { order: { state: ['paid'] } };
      expect(await status(api.updateSubscription(principal, made.id, { filterPolicy }))).toEqual([400, 'Invalid parameter: Filter policy scope MessageAttributes does not support nested filter policy']);
      expect(await api.updateSubscription(principal, made.id, { filterPolicy, filterPolicyScope: 'MessageBody' })).toMatchObject({ filterPolicy, filterPolicyScope: 'MessageBody' });
      await api.publish(principal, 'orders', { message: '{"order": {"state": "late"}}' });
      expect(await taken(byName.mail)).toEqual([]);
      expect(await api.updateSubscription(principal, made.id, { filterPolicy: null })).toMatchObject({ filterPolicy: null, filterPolicyScope: 'MessageBody' });
      await api.unsubscribe(principal, made.id);
      expect(await status(api.subscription(ACCOUNT, made.id))).toEqual([404, 'The account has no such subscription']);
      expect(await status(api.subscription('000000000002', made.id))).toEqual([404, 'The account has no such subscription']);
      expect((await api.get(ACCOUNT, 'orders')).subscriptions).toEqual({ confirmed: 0, pending: 0, deleted: 1 });
    });

    it('subscribes an address, which waits to be confirmed, with how it is delivered to and its dead-letter queue', async () => {
      const deliveryPolicy = { http: { defaultHealthyRetryPolicy: { numRetries: 5 } } };
      expect(await api.create(principal, { name: 'orders', deliveryPolicy })).toMatchObject({ deliveryPolicy: { http: { ...deliveryPolicy.http, disableSubscriptionOverrides: false } } });
      const made = await api.subscribe(principal, 'orders', { protocol: 'https', endpoint: 'https://shop.example.com/', deadLetterQueueArn: queueArnOf('stock'), deliveryPolicy: { healthyRetryPolicy: { numRetries: 9 } } });
      expect(made).toMatchObject({ protocol: 'https', endpoint: 'https://shop.example.com/', status: 'pending', deadLetterQueueArn: queueArnOf('stock'), deliveryPolicy: { healthyRetryPolicy: { numRetries: 9 } } });
      expect((await api.get(ACCOUNT, 'orders')).subscriptions).toEqual({ confirmed: 0, pending: 1, deleted: 0 });
      expect(await api.updateSubscription(principal, made.id, { deadLetterQueueArn: null, deliveryPolicy: null })).toMatchObject({ deadLetterQueueArn: null, deliveryPolicy: null });
      expect(await status(api.subscribe(principal, 'orders', { protocol: 'http', endpoint: 'http://shop.example.com/' }))).toEqual([400, 'Invalid parameter: Protocol Reason: FF sends messages to https:// addresses alone, as they cross the internet']);
      expect(await api.update(principal, 'orders', { deliveryPolicy: null })).toMatchObject({ deliveryPolicy: null });
    });

    it('makes, subscribes and publishes nothing while FF has them off, and still deletes', async () => {
      await api.create(principal, { name: 'orders' });
      account.storageDisabledAt = new Date();
      try {
        const off = [403, "FF turned this account's databases, buckets, queues and topics off: a test"];
        expect(await status(api.create(principal, { name: 'invoices' }))).toEqual(off);
        expect(await status(api.subscribe(principal, 'orders', { protocol: 'sqs', endpoint: queueArnOf('mail') }))).toEqual(off);
        expect(await status(api.publish(principal, 'orders', { message: 'hello' }))).toEqual(off);
        await api.remove(principal, 'orders');
      } finally {
        account.storageDisabledAt = null;
      }
      expect(await api.list(ACCOUNT)).toEqual([]);
    });
  });
});
