/**
 * L2: buckets' notifications, as S3's, on a real PostgreSQL and a real store:
 * configurations put and read through the S3 front door as AWS's SDK sends
 * them, and through FF's API, checked as S3 checks them, each change in the
 * audit log, S3's test event in each queue named; then the events of uploads
 * and deletions delivered, S3's records, to a function's queue of calls that
 * don't wait, of the alias its ARN names, and to a customer's queue, a
 * configuration whose destination is gone dropping its events. Each run works in a scratch database, dropped
 * afterwards, and buckets of its own in the store.
 *   docker compose up -d --wait postgres && npm run test:db
 */
import 'dotenv/config';
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetBucketNotificationConfigurationCommand,
  ListObjectsV2Command,
  PutBucketNotificationConfigurationCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { BadRequestException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes } from 'node:crypto';
import { Account, AccountStatus } from '../accounts/entities/account.entity';
import { AuditEntry } from '../audit/audit-entry.entity';
import { AuditService } from '../audit/audit.service';
import { CreditService } from '../billing/credit.service';
import { databaseConfiguration } from '../config/configuration';
import { ScratchDatabase, createScratchDatabase } from '../database/scratch-database';
import { EncryptionService } from '../encryption/encryption.service';
import { FunctionAlias } from '../functions/entities/function-alias.entity';
import { Function, FunctionStatus, Runtime } from '../functions/entities/function.entity';
import { DEFAULT_PLAN_NAME, onePlan } from '../plans/test-fixtures';
import { BucketEventDelivery } from '../bucket-events/bucket-event-delivery';
import { Topic } from '../topics/topic.entity';
import { Queue } from '../queues/queue.entity';
import { QueueRequestCount } from '../queues/queue-request-count.entity';
import { QueueRequestCounts } from '../queues/queue-request-counts.service';
import { QueueStore } from '../queues/queue-store';
import { customerQueuesOf, noReaders } from '../queues/test-fixtures';
import { BucketEvents } from './bucket-events';
import { BucketNotificationsService } from './bucket-notifications.service';
import { BucketWebsitesService } from './bucket-websites.service';
import { BucketAccessService } from './bucket-access.service';
import { BucketsService } from './buckets.service';
import { Bucket } from './bucket.entity';
import { S3FrontDoor } from './front-door';
import { StorageDirectory } from './storage-directory.service';
import { StorageKey } from './storage-key.entity';
import { newAccessKeyId, newSecretAccessKey, newStoreName } from './storage-names';
import { StorageRequestCount } from './storage-request-count.entity';
import { StorageRequestCountsService } from './storage-request-counts.service';
import { testObjectStore, testStoreClient } from '../object-store/test-fixtures';
import { DEFAULT_PLAN } from '../plans/plan-limits';
import { notedUses } from './test-fixtures';

const run = process.env.FF_DB_IT === '1' ? describe : describe.skip;
const ACCOUNT = '720000000001';
const OTHER = '720000000002';
const REGION = 'tn-tunis-1';

run("buckets' notifications, as S3's, through the S3 front door and FF's API (L2)", () => {
  const objectStore = testObjectStore();
  const store = testStoreClient();
  const encryption = new EncryptionService({ getOrThrow: () => [{ id: 'test', key: randomBytes(32) }] } as unknown as ConfigService);
  let db: ScratchDatabase;
  let frontDoor: S3FrontDoor;
  let delivery: BucketEventDelivery;
  let notifications: BucketNotificationsService;
  let endpoint: string;
  let thumbnails: Function;
  const photos = { name: `photos-${randomBytes(4).toString('hex')}`, storeName: newStoreName() };
  const key = { id: newAccessKeyId(), secret: newSecretAccessKey() };
  const FUNCTION_ARN = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:thumbnails`;
  const QUEUE_ARN = `arn:aws:sqs:${REGION}:${ACCOUNT}:uploads`;
  const TOPIC_ARN = `arn:aws:sns:${REGION}:${ACCOUNT}:uploads`;
  /** What was published to a topic, which topics.db.spec.ts follows to its subscribers. */
  const topics = { find: jest.fn(async (_account: string, arn: string) => ({ arn })), publish: jest.fn(async (..._published: unknown[]) => undefined) };
  /** AWS's SDK with the account's key, at the front door. */
  let client: S3Client;
  /** S3's error for a refused call: its name and message. */
  const refused = async (call: Promise<unknown>) => {
    try {
      await call;
      return 'accepted';
    } catch (error) {
      if (error instanceof S3ServiceException) return `${error.name}: ${error.message}`;
      throw error;
    }
  };
  /** The bodies waiting in the customer's queue, oldest first. */
  const inQueue = async () =>
    (
      await db.dataSource.query<Array<{ body: string }>>(
        `SELECT m.body FROM queue_messages m JOIN queues q ON q.id = m.queue_id WHERE q.account_id = $1 AND q.name = 'uploads' AND q.kind = 'customer' ORDER BY m.id`,
        [ACCOUNT],
      )
    ).map((row) => JSON.parse(row.body) as Record<string, unknown>);
  /** The function's calls that don't wait, kept for its worker: their events, oldest first. */
  const calls = async () =>
    (await db.dataSource.query<Array<{ body: string }>>(`SELECT body FROM queue_messages WHERE function_id = $1 ORDER BY id`, [thumbnails.id])).map(
      (row) => JSON.parse(row.body) as { Records: Array<{ eventName: string; s3: { configurationId: string; object: Record<string, unknown> } }> },
    );
  const clear = () => db.dataSource.query(`DELETE FROM queue_messages`);

  beforeAll(async () => {
    db = await createScratchDatabase(databaseConfiguration(), 'ff_test');
    await db.dataSource.runMigrations({ transaction: 'each' });
    const ds = db.dataSource;
    await ds.getRepository(Account).save([
      { id: ACCOUNT, name: 'Photos', planId: DEFAULT_PLAN, status: AccountStatus.ACTIVE },
      { id: OTHER, name: 'Other', planId: DEFAULT_PLAN, status: AccountStatus.ACTIVE },
    ]);
    // A store just started answers before it can keep anything: the bucket waits for it, 30 s at most.
    for (let tries = 0; ; tries++) {
      try {
        await store.send(new CreateBucketCommand({ Bucket: photos.storeName }));
        break;
      } catch (error) {
        if (tries >= 30) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    const buckets = ds.getRepository(Bucket);
    await buckets.save({ accountId: ACCOUNT, name: photos.name, storeName: photos.storeName });
    const directory = new StorageDirectory(buckets, ds.getRepository(StorageKey), encryption);
    await ds.getRepository(StorageKey).save({ id: key.id, accountId: ACCOUNT, secret: directory.sealSecret(key.id, key.secret) });
    thumbnails = await ds.getRepository(Function).save({
      name: 'thumbnails',
      accountId: ACCOUNT,
      runtime: Runtime.NODEJS,
      code: 'export const handler = async () => 1;',
      memory: 128,
      timeout: 5,
      status: FunctionStatus.ACTIVE,
    });
    const customerQueues = customerQueuesOf(ds);
    await customerQueues.create(ACCOUNT, 'uploads', {}, { limit: 10, name: DEFAULT_PLAN_NAME }, REGION);
    await customerQueues.create(OTHER, 'uploads', {}, { limit: 10, name: DEFAULT_PLAN_NAME }, REGION);
    await ds.getRepository(Topic).save([{ accountId: ACCOUNT, name: 'uploads' }, { accountId: OTHER, name: 'theirs' }]);
    const config = new ConfigService({ storage: { base: 'http://s3.localhost:3002', region: REGION }, objectStore });
    const events = new BucketEvents();
    notifications = new BucketNotificationsService(buckets, ds.getRepository(Function), ds.getRepository(Queue), ds.getRepository(Topic), new AuditService(ds.getRepository(AuditEntry)), events, config);
    delivery = new BucketEventDelivery(events, customerQueues, new QueueStore(ds, { count: () => undefined } as never, noReaders()), topics as never, onePlan(), ds.getRepository(Function), new QueueRequestCounts(ds.getRepository(QueueRequestCount)));
    delivery.onModuleInit();
    frontDoor = new S3FrontDoor(
      config,
      directory,
      new StorageRequestCountsService(ds.getRepository(StorageRequestCount)),
      onePlan(),
      { admit: async () => undefined } as unknown as CreditService,
      { increment: async () => ({ totalHits: 1, timeToExpire: 1, isBlocked: false, timeToBlockExpire: 0 }) },
      notifications,
      events,
      // The bucket is no site: sites have their own suite; nor are its keys' uses, nor buckets made through S3, this suite's.
      {} as BucketWebsitesService,
      notedUses(),
      {} as BucketsService,
      {} as BucketAccessService,
    );
    endpoint = `http://127.0.0.1:${(await frontDoor.listen(0, '127.0.0.1')).port}`;
    client = new S3Client({ endpoint, region: 'us-east-1', forcePathStyle: true, credentials: { accessKeyId: key.id, secretAccessKey: key.secret }, maxAttempts: 1 });
  });

  afterAll(async () => {
    delivery?.onModuleDestroy();
    await frontDoor?.onModuleDestroy();
    const listed = await store.send(new ListObjectsV2Command({ Bucket: photos.storeName })).catch(() => ({ Contents: [] }));
    for (const object of listed.Contents ?? []) await store.send(new DeleteObjectCommand({ Bucket: photos.storeName, Key: object.Key }));
    await store.send(new DeleteBucketCommand({ Bucket: photos.storeName })).catch(() => undefined);
    store.destroy();
    client?.destroy();
    await db?.drop();
  });

  beforeEach(clear);

  it("keeps a configuration as AWS's SDK puts it, reads it back, logs it under the key, and sends each queue it names S3's test event", async () => {
    await client.send(
      new PutBucketNotificationConfigurationCommand({
        Bucket: photos.name,
        NotificationConfiguration: {
          LambdaFunctionConfigurations: [{ Id: 'thumbs', LambdaFunctionArn: FUNCTION_ARN, Events: ['s3:ObjectCreated:*'], Filter: { Key: { FilterRules: [{ Name: 'prefix', Value: 'images/' }] } } }],
          QueueConfigurations: [{ Id: 'removals', QueueArn: QUEUE_ARN, Events: ['s3:ObjectRemoved:*'] }],
        },
      }),
    );

    const got = await client.send(new GetBucketNotificationConfigurationCommand({ Bucket: photos.name }));
    expect([got.LambdaFunctionConfigurations, got.QueueConfigurations]).toEqual([
      [{ Id: 'thumbs', LambdaFunctionArn: FUNCTION_ARN, Events: ['s3:ObjectCreated:*'], Filter: { Key: { FilterRules: [{ Name: 'prefix', Value: 'images/' }] } } }],
      [{ Id: 'removals', QueueArn: QUEUE_ARN, Events: ['s3:ObjectRemoved:*'] }],
    ]);
    expect(await inQueue()).toEqual([{ Service: 'Amazon S3', Event: 's3:TestEvent', Time: expect.any(String), Bucket: photos.name, RequestId: expect.any(String), HostId: expect.any(String) }]);
    const [entry] = await db.dataSource.getRepository(AuditEntry).find({ where: { accountId: ACCOUNT, action: 'bucket.notifications' }, order: { id: 'DESC' }, take: 1 });
    expect([entry.actor, entry.resource, entry.ip]).toEqual([`access_key:${key.id}`, `bucket:${photos.name}`, '127.0.0.1']);
  });

  it("refuses a destination that isn't there, unless told to skip that check, and another account's whatever it is told", async () => {
    const missing = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:missing`;
    const put = (arn: string, skip?: boolean) =>
      client.send(
        new PutBucketNotificationConfigurationCommand({
          Bucket: photos.name,
          NotificationConfiguration: arn.startsWith('arn:aws:sns:')
            ? { TopicConfigurations: [{ TopicArn: arn, Events: ['s3:ObjectCreated:*'] }] }
            : arn.startsWith('arn:aws:sqs:')
            ? { QueueConfigurations: [{ QueueArn: arn, Events: ['s3:ObjectCreated:*'] }] }
            : { LambdaFunctionConfigurations: [{ LambdaFunctionArn: arn, Events: ['s3:ObjectCreated:*'] }] },
          ...(skip ? { SkipDestinationValidation: true } : {}),
        }),
      );

    expect(await refused(put(missing))).toBe(`InvalidArgument: Unable to validate the following destination configurations: ${missing}: the account has no such function, version, alias, queue or topic`);
    expect(await refused(put(missing, true))).toBe('accepted');
    const fifo = `arn:aws:sqs:${REGION}:${ACCOUNT}:orders.fifo`;
    expect(await refused(put(fifo, true))).toBe(`InvalidArgument: A bucket's events go to a standard queue, as S3's: ${fifo} is a FIFO queue.`);
    expect(await refused(put(`arn:aws:lambda:${REGION}:${OTHER}:function:thumbnails`, true))).toBe(
      `InvalidArgument: A destination must be a function of the bucket's account, in ${REGION}: arn:aws:lambda:${REGION}:${OTHER}:function:thumbnails`,
    );
    const theirs = `arn:aws:sns:${REGION}:${OTHER}:theirs`;
    expect(await refused(put(theirs, true))).toBe(`InvalidArgument: A destination must be a topic of the bucket's account, in ${REGION}: ${theirs}`);
    expect(await refused(put(`arn:aws:sns:${REGION}:${ACCOUNT}:theirs`))).toMatch(/^InvalidArgument: Unable to validate the following destination configurations: arn:aws:sns:/);
    expect(await refused(put(`${TOPIC_ARN}.fifo`, true))).toBe(`InvalidArgument: A bucket's events go to a standard topic, as S3's: ${TOPIC_ARN}.fifo is a FIFO topic.`);
    expect(await refused(put('arn:aws:sns:uploads', true))).toBe('InvalidArgument: The ARN is not well formed: arn:aws:sns:uploads');
  });

  it("publishes S3's test event to a topic a configuration names, then S3's event of each upload, under S3's subject", async () => {
    await client.send(
      new PutBucketNotificationConfigurationCommand({ Bucket: photos.name, NotificationConfiguration: { TopicConfigurations: [{ Id: 'all', TopicArn: TOPIC_ARN, Events: ['s3:ObjectCreated:*'] }] } }),
    );
    const got = await client.send(new GetBucketNotificationConfigurationCommand({ Bucket: photos.name }));
    expect([got.TopicConfigurations, got.QueueConfigurations]).toEqual([[{ Id: 'all', TopicArn: TOPIC_ARN, Events: ['s3:ObjectCreated:*'] }], undefined]);

    await client.send(new PutObjectCommand({ Bucket: photos.name, Key: 'images/cat.jpg', Body: 'hello' }));
    await frontDoor.notified();

    const published = topics.publish.mock.calls.map(([topic, sent]) => ({ topic, ...(sent as { message: string; subject: string }) }));
    expect(published.map(({ topic, subject }) => [topic, subject])).toEqual(Array(2).fill([{ arn: TOPIC_ARN }, 'Amazon S3 Notification']));
    expect(JSON.parse(published[0].message)).toMatchObject({ Service: 'Amazon S3', Event: 's3:TestEvent', Bucket: photos.name });
    expect(JSON.parse(published[1].message)).toMatchObject({ Records: [{ eventName: 'ObjectCreated:Put', s3: { configurationId: 'all', object: { key: 'images%2Fcat.jpg', size: 5 } } }] });
    await notifications.put(ACCOUNT, photos.name, {});
  });

  it("calls the function with S3's event for an upload its rule names, puts S3's event in the queue for each deletion, DeleteObjects' one per key", async () => {
    // Through FF's API, each destination by its name, kept as its ARN.
    const set = await notifications.put(ACCOUNT, photos.name, {
      lambdaFunctionConfigurations: [{ id: 'thumbs', lambdaFunctionArn: 'thumbnails', events: ['s3:ObjectCreated:*'], filter: { key: { filterRules: [{ name: 'prefix', value: 'images/' }] } } }],
      queueConfigurations: [{ id: 'removals', queueArn: 'uploads', events: ['s3:ObjectRemoved:*'] }],
    });
    expect([set.lambdaFunctionConfigurations[0].lambdaFunctionArn, set.queueConfigurations[0].queueArn]).toEqual([FUNCTION_ARN, QUEUE_ARN]);
    await clear();

    await client.send(new PutObjectCommand({ Bucket: photos.name, Key: 'images/red cat.jpg', Body: 'hello' }));
    await client.send(new PutObjectCommand({ Bucket: photos.name, Key: 'docs/notes.txt', Body: 'not an image' }));
    await client.send(new DeleteObjectCommand({ Bucket: photos.name, Key: 'images/red cat.jpg' }));
    await client.send(new DeleteObjectsCommand({ Bucket: photos.name, Delete: { Objects: [{ Key: 'docs/notes.txt' }] } }));
    // The client has its answer before the event goes, as S3's: the test waits for it.
    await frontDoor.notified();

    const [call, ...others] = await calls();
    expect(others).toEqual([]);
    expect(call.Records).toHaveLength(1);
    expect([call.Records[0].eventName, call.Records[0].s3.configurationId, call.Records[0].s3.object]).toEqual([
      'ObjectCreated:Put',
      'thumbs',
      { key: 'images%2Fred+cat.jpg', size: 5, eTag: createHash('md5').update('hello').digest('hex'), sequencer: expect.stringMatching(/^[0-9A-F]{18}$/) },
    ]);
    const removed = (await inQueue()) as Array<{ Records: Array<{ eventName: string; s3: { object: { key: string } } }> }>;
    expect(removed.map((message) => [message.Records[0].eventName, message.Records[0].s3.object.key])).toEqual([
      ['ObjectRemoved:Delete', 'images%2Fred+cat.jpg'],
      ['ObjectRemoved:Delete', 'docs%2Fnotes.txt'],
    ]);
  });

  it("sets the same configuration through FF's API, in S3's JSON names, its refusals as 400", async () => {
    const answer = await notifications.put(ACCOUNT, photos.name, { queueConfigurations: [{ id: 'all', queueArn: QUEUE_ARN, events: ['s3:ObjectCreated:*', 's3:ObjectRemoved:*'] }] });

    expect(answer).toEqual({ lambdaFunctionConfigurations: [], queueConfigurations: [{ id: 'all', queueArn: QUEUE_ARN, events: ['s3:ObjectCreated:*', 's3:ObjectRemoved:*'] }], topicConfigurations: [] });
    // A topic by its name too, kept as its ARN.
    expect((await notifications.put(ACCOUNT, photos.name, { topicConfigurations: [{ id: 't', topicArn: 'uploads', events: ['s3:ObjectRemoved:*'] }] })).topicConfigurations).toEqual([
      { id: 't', topicArn: TOPIC_ARN, events: ['s3:ObjectRemoved:*'] },
    ]);
    await notifications.put(ACCOUNT, photos.name, answer);
    expect(await notifications.get(ACCOUNT, photos.name)).toEqual(answer);
    await expect(
      notifications.put(ACCOUNT, photos.name, {
        queueConfigurations: [
          { queueArn: QUEUE_ARN, events: ['s3:ObjectCreated:Put'] },
          { queueArn: QUEUE_ARN, events: ['s3:ObjectCreated:*'] },
        ],
      }),
    ).rejects.toEqual(
      new BadRequestException(
        'InvalidArgument: Configuration is ambiguously defined. Cannot have overlapping suffixes in two rules if the prefixes are overlapping for the same event type.',
      ),
    );
    await expect(notifications.get(OTHER, photos.name)).rejects.toThrow(`The account has no bucket named "${photos.name}"`);
    expect(await notifications.put(ACCOUNT, photos.name, {})).toEqual({ lambdaFunctionConfigurations: [], queueConfigurations: [], topicConfigurations: [] });
  });

  it("calls the alias a function's ARN names, kept beside the event for its worker, and refuses an alias the function hasn't", async () => {
    await db.dataSource.getRepository(FunctionAlias).insert({ functionId: thumbnails.id, accountId: ACCOUNT, name: 'live', version: null });
    const put = (arn: string) => notifications.put(ACCOUNT, photos.name, { lambdaFunctionConfigurations: [{ id: 'live', lambdaFunctionArn: arn, events: ['s3:ObjectCreated:*'] }] });

    await expect(put(`${FUNCTION_ARN}:canary`)).rejects.toThrow(`${FUNCTION_ARN}:canary: the account has no such function, version, alias, queue or topic`);
    await expect(put(`${FUNCTION_ARN}:3`)).rejects.toThrow(`${FUNCTION_ARN}:3: the account has no such function, version, alias, queue or topic`);
    // By its name too, the alias after a colon, kept as its ARN.
    expect((await put('thumbnails:live')).lambdaFunctionConfigurations[0].lambdaFunctionArn).toBe(`${FUNCTION_ARN}:live`);
    await clear();
    await client.send(new PutObjectCommand({ Bucket: photos.name, Key: 'live.txt', Body: 'x' }));
    await frontDoor.notified();

    // With its bucket, and a trace of its own, as S3's notifications start one.
    expect(await db.dataSource.query(`SELECT attributes FROM queue_messages WHERE function_id = $1`, [thumbnails.id])).toEqual([
      { attributes: { qualifier: 'live', origin: 'notification', bucket: photos.name, trace: expect.stringMatching(/^1-[0-9a-f]{8}-[0-9a-f]{24}$/) } },
    ]);
    await notifications.put(ACCOUNT, photos.name, {});
  });

  it("drops the events of a configuration whose destination is gone since, saying so", async () => {
    const warnings = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await notifications.put(ACCOUNT, photos.name, { lambdaFunctionConfigurations: [{ id: 'gone', lambdaFunctionArn: FUNCTION_ARN, events: ['s3:ObjectCreated:*'] }] });
    await db.dataSource.getRepository(Function).delete({ id: thumbnails.id });

    await client.send(new PutObjectCommand({ Bucket: photos.name, Key: 'late.txt', Body: 'x' }));
    await frontDoor.notified();

    expect(await db.dataSource.query(`SELECT count(*)::int AS kept FROM queue_messages WHERE function_id IS NOT NULL`)).toEqual([{ kept: 0 }]);
    expect(warnings).toHaveBeenCalledWith(`An event of bucket ${photos.name} was not delivered to ${FUNCTION_ARN}: it is no function of the account any more`);
    warnings.mockRestore();
  });
});
