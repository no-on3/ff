import 'dotenv/config';
import {
  AbortMultipartUploadCommand,
  BucketLocationConstraint,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteBucketCommand,
  DeleteBucketPolicyCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  DeletePublicAccessBlockCommand,
  GetBucketPolicyCommand,
  GetObjectCommand,
  GetPublicAccessBlockCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListPartsCommand,
  PutBucketPolicyCommand,
  PutObjectCommand,
  PutPublicAccessBlockCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { ConfigService } from '@nestjs/config';
import { Account, AccountStatus } from '../accounts/entities/account.entity';
import { AuditEntry } from '../audit/audit-entry.entity';
import { AuditService } from '../audit/audit.service';
import { CreditService } from '../billing/credit.service';
import { onePlan, plan } from '../plans/test-fixtures';
import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { databaseConfiguration } from '../config/configuration';
import { ScratchDatabase, createScratchDatabase } from '../database/scratch-database';
import { EncryptionService } from '../encryption/encryption.service';
import { Bucket } from './bucket.entity';
import { BucketsService } from './buckets.service';
import { S3FrontDoor } from './front-door';
import { StorageDirectory } from './storage-directory.service';
import { BucketEvents } from './bucket-events';
import { BucketNotificationsService } from './bucket-notifications.service';
import { BucketWebsitesService } from './bucket-websites.service';
import { BucketAccessService } from './bucket-access.service';
import { KeyUse } from './key-use.entity';
import { KeyUses } from './key-uses.service';
import { StorageKey } from './storage-key.entity';
import { STORE_NAME, newAccessKeyId, newSecretAccessKey, newStoreName } from './storage-names';
import { StorageRequestCount } from './storage-request-count.entity';
import { StorageRequestCountsService } from './storage-request-counts.service';
import { StoreBuckets } from './store-buckets';
import { ResourceTag } from '../tags/resource-tag.entity';
import { ResourceTagsService } from '../tags/resource-tags.service';
import { testObjectStore, testStoreClient } from '../object-store/test-fixtures';
import { DEFAULT_PLAN } from '../plans/plan-limits';

const run = process.env.FF_DB_IT === '1' ? describe : describe.skip;
const ACCOUNT = '700000000001';
const OTHER = '700000000002';
const MB = 1024 * 1024;

run("buckets' S3 front door, in front of the store, its keys and buckets in FF's database (L2)", () => {
  const objectStore = testObjectStore();
  const config = new ConfigService({ storage: { base: 'http://s3.localhost:3002', region: 'tn-tunis-1' }, website: { base: 'http://site.localhost:3003' }, objectStore });
  /** The store itself, with FF's credentials: what it really keeps. */
  const store = testStoreClient();
  const encryption = new EncryptionService({ getOrThrow: () => [{ id: 'test', key: randomBytes(32) }] } as unknown as ConfigService);
  let db: ScratchDatabase;
  let directory: StorageDirectory;
  let frontDoor: S3FrontDoor;
  let counts: StorageRequestCountsService;
  let keyUses: KeyUses;
  let endpoint: string;
  const photos = { name: `photos-${randomBytes(4).toString('hex')}`, storeName: newStoreName() };
  const theirs = { name: `theirs-${randomBytes(4).toString('hex')}`, storeName: newStoreName() };
  const key = { id: newAccessKeyId(), secret: newSecretAccessKey() };
  const client = (secret = key.secret, id = key.id) =>
    new S3Client({ endpoint, region: 'us-east-1', forcePathStyle: true, credentials: { accessKeyId: id, secretAccessKey: secret }, maxAttempts: 1 });
  const stored = async (name: string) => {
    const object = await store.send(new GetObjectCommand({ Bucket: photos.storeName, Key: name }));
    return Buffer.from(await (object.Body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray());
  };

  beforeAll(async () => {
    db = await createScratchDatabase(databaseConfiguration(), 'ff_test');
    await db.dataSource.runMigrations({ transaction: 'each' });
    await db.dataSource.getRepository(Account).save([
      { id: ACCOUNT, name: 'Photos', planId: DEFAULT_PLAN, status: AccountStatus.ACTIVE },
      { id: OTHER, name: 'Other', planId: DEFAULT_PLAN, status: AccountStatus.ACTIVE },
    ]);
    // A store just started answers before it can keep anything: the first bucket waits for it, 30 s at most.
    for (let tries = 0; ; tries++) {
      try {
        await store.send(new CreateBucketCommand({ Bucket: photos.storeName }));
        break;
      } catch (error) {
        if (tries >= 30) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    await store.send(new CreateBucketCommand({ Bucket: theirs.storeName }));
    const buckets = db.dataSource.getRepository(Bucket);
    await buckets.save([
      { accountId: ACCOUNT, name: photos.name, storeName: photos.storeName },
      { accountId: OTHER, name: theirs.name, storeName: theirs.storeName },
    ]);
    directory = new StorageDirectory(buckets, db.dataSource.getRepository(StorageKey), encryption);
    await db.dataSource.getRepository(StorageKey).save({ id: key.id, accountId: ACCOUNT, secret: directory.sealSecret(key.id, key.secret) });
    counts = new StorageRequestCountsService(db.dataSource.getRepository(StorageRequestCount));
    keyUses = new KeyUses(db.dataSource.getRepository(KeyUse));
    // Every account on the default plan, with credit, and as many requests a second as it sends: the API's checks have their own tests.
    const credit = { admit: async () => undefined } as unknown as CreditService;
    const audit = new AuditService(db.dataSource.getRepository(AuditEntry));
    const throttler = { increment: async () => ({ totalHits: 1, timeToExpire: 1, isBlocked: false, timeToBlockExpire: 0 }) };
    frontDoor = new S3FrontDoor(
      config,
      directory,
      counts,
      onePlan(),
      credit,
      throttler,
      // The buckets here have no notifications, nor sites: their own suites have them.
      {} as BucketNotificationsService,
      new BucketEvents(),
      {} as BucketWebsitesService,
      keyUses,
      // A plan of three buckets: the account's one, and two more.
      new BucketsService(buckets, new StoreBuckets(config), onePlan(plan({ buckets: 3 })), audit, config, new ResourceTagsService(db.dataSource.getRepository(ResourceTag), audit)),
      new BucketAccessService(buckets, audit),
    );
    endpoint = `http://127.0.0.1:${(await frontDoor.listen(0, '127.0.0.1')).port}`;
  });

  afterAll(async () => {
    await frontDoor?.onModuleDestroy();
    const left = (await db?.dataSource.getRepository(Bucket).find()) ?? [];
    for (const bucket of [photos, theirs, ...left.filter((row) => row.name !== photos.name && row.name !== theirs.name)]) {
      const listed = await store.send(new ListObjectsV2Command({ Bucket: bucket.storeName })).catch(() => ({ Contents: [] }));
      for (const object of listed.Contents ?? []) await store.send(new DeleteObjectCommand({ Bucket: bucket.storeName, Key: object.Key }));
      await store.send(new DeleteBucketCommand({ Bucket: bucket.storeName })).catch(() => undefined);
    }
    store.destroy();
    await db?.drop();
  });

  it("puts and gets an object, which the store keeps under its own name, byte for byte, FF's signature to it checked by the store itself", async () => {
    await client().send(new PutObjectCommand({ Bucket: photos.name, Key: 'notes/héllo world.txt', Body: 'Hello, Tunis', ContentType: 'text/plain' }));

    const got = await client().send(new GetObjectCommand({ Bucket: photos.name, Key: 'notes/héllo world.txt' }));
    expect([await got.Body?.transformToString(), got.ContentType]).toEqual(['Hello, Tunis', 'text/plain']);
    expect((await stored('notes/héllo world.txt')).toString()).toBe('Hello, Tunis');
  });

  it("puts a 6 MB stream as the SDK sends one, aws-chunked with a trailing CRC-32, and the store has the data alone", async () => {
    const data = randomBytes(6 * MB);

    await client().send(new PutObjectCommand({ Bucket: photos.name, Key: 'stream.bin', Body: Readable.from([data.subarray(0, 3 * MB), data.subarray(3 * MB)]), ContentLength: data.length }));

    const head = await client().send(new HeadObjectCommand({ Bucket: photos.name, Key: 'stream.bin' }));
    expect(head.ContentLength).toBe(data.length);
    expect(createHash('sha256').update(await stored('stream.bin')).digest('hex')).toBe(createHash('sha256').update(data).digest('hex'));
  });

  it('reads a range, and lists by prefix and delimiter, page by page, in the bucket\'s own name', async () => {
    for (const name of ['2026/01/a.jpg', '2026/01/b.jpg', '2026/02/c.jpg', 'top.txt']) await client().send(new PutObjectCommand({ Bucket: photos.name, Key: name, Body: name }));

    const range = await client().send(new GetObjectCommand({ Bucket: photos.name, Key: '2026/01/a.jpg', Range: 'bytes=5-6' }));
    const folders = await client().send(new ListObjectsV2Command({ Bucket: photos.name, Prefix: '2026/', Delimiter: '/' }));
    const first = await client().send(new ListObjectsV2Command({ Bucket: photos.name, Prefix: '2026/', MaxKeys: 2 }));
    const second = await client().send(new ListObjectsV2Command({ Bucket: photos.name, Prefix: '2026/', MaxKeys: 2, ContinuationToken: first.NextContinuationToken }));

    expect(await range.Body?.transformToString()).toBe('01');
    expect([folders.Name, folders.CommonPrefixes?.map((p) => p.Prefix)]).toEqual([photos.name, ['2026/01/', '2026/02/']]);
    expect([first.KeyCount, first.IsTruncated, second.Contents?.map((o) => o.Key)]).toEqual([2, true, ['2026/02/c.jpg']]);
  });

  it('copies, deletes a batch, and deletes one', async () => {
    await client().send(new CopyObjectCommand({ Bucket: photos.name, Key: 'copy.txt', CopySource: `${photos.name}/top.txt` }));
    expect((await stored('copy.txt')).toString()).toBe('top.txt');

    const batch = await client().send(new DeleteObjectsCommand({ Bucket: photos.name, Delete: { Objects: [{ Key: 'copy.txt' }, { Key: '2026/02/c.jpg' }] } }));
    await client().send(new DeleteObjectCommand({ Bucket: photos.name, Key: 'top.txt' }));

    expect(batch.Deleted?.map((d) => d.Key).sort()).toEqual(['2026/02/c.jpg', 'copy.txt']);
    const left = await client().send(new ListObjectsV2Command({ Bucket: photos.name }));
    expect(left.Contents?.map((o) => o.Key)).not.toEqual(expect.arrayContaining(['copy.txt', 'top.txt', '2026/02/c.jpg']));
  });

  it("uploads in two parts, its parts listed on the way, its completion naming the customer's bucket; and aborts another", async () => {
    const parts = [randomBytes(5 * MB), randomBytes(MB)];
    const upload = await client().send(new CreateMultipartUploadCommand({ Bucket: photos.name, Key: 'big.bin' }));
    const etags: string[] = [];
    for (const [n, part] of parts.entries()) {
      etags.push((await client().send(new UploadPartCommand({ Bucket: photos.name, Key: 'big.bin', UploadId: upload.UploadId, PartNumber: n + 1, Body: part }))).ETag as string);
    }
    const listed = await client().send(new ListPartsCommand({ Bucket: photos.name, Key: 'big.bin', UploadId: upload.UploadId }));
    const done = await client().send(
      new CompleteMultipartUploadCommand({
        Bucket: photos.name,
        Key: 'big.bin',
        UploadId: upload.UploadId,
        MultipartUpload: { Parts: etags.map((ETag, n) => ({ ETag, PartNumber: n + 1 })) },
      }),
    );
    const aborted = await client().send(new CreateMultipartUploadCommand({ Bucket: photos.name, Key: 'never.bin' }));
    await client().send(new AbortMultipartUploadCommand({ Bucket: photos.name, Key: 'never.bin', UploadId: aborted.UploadId }));

    expect([upload.Bucket, listed.Parts?.map((p) => p.Size), done.Bucket]).toEqual([photos.name, [5 * MB, MB], photos.name]);
    expect(done.Location).toBe(`http://127.0.0.1:${new URL(endpoint).port}/${photos.name}/big.bin`);
    expect((await stored('big.bin')).equals(Buffer.concat(parts))).toBe(true);
  });

  it("refuses a wrong secret and another account's bucket, the store untouched", async () => {
    const refused = async (call: Promise<unknown>) => call.then(() => 'accepted', (error: { name: string }) => error.name);

    expect(await refused(client('x'.repeat(40)).send(new PutObjectCommand({ Bucket: photos.name, Key: 'bad.txt', Body: 'bad' })))).toBe('SignatureDoesNotMatch');
    expect(await refused(client().send(new PutObjectCommand({ Bucket: theirs.name, Key: 'bad.txt', Body: 'bad' })))).toBe('AccessDenied');
    expect(await refused(stored('bad.txt'))).toBe('NoSuchKey');
  });

  it("writes the requests' minutes, by AWS's classes, and when the key was last used", async () => {
    await counts.flush();

    const rows = await db.dataSource.query(
      `SELECT class, sum(requests)::int AS requests, sum(bytes_in)::bigint > 0 AS uploaded, sum(bytes_out)::bigint > 0 AS downloaded, sum(errors4xx)::int AS refused
         FROM storage_request_counts WHERE name = $1 AND writer = $2 GROUP BY class ORDER BY class`,
      [photos.name, counts.writer],
    );
    expect(rows).toEqual([
      { class: 'free', requests: 3, uploaded: true, downloaded: true, refused: 0 },
      { class: 'tier1', requests: expect.any(Number), uploaded: true, downloaded: true, refused: 0 },
      { class: 'tier2', requests: expect.any(Number), uploaded: false, downloaded: true, refused: 0 },
    ]);
    expect(rows[1].requests).toBeGreaterThanOrEqual(13);
    expect((await db.dataSource.getRepository(StorageKey).findOneByOrFail({ id: key.id })).lastUsedAt).toBeInstanceOf(Date);
  });

  it("writes what the key used, for the export's roles: the bucket by each of S3's operations, once, today; not another account's bucket", async () => {
    const today = new Date().toISOString().slice(0, 10);

    await keyUses.flush();

    const rows = await db.dataSource.query<Array<{ holder: string; service: string; resource: string; operation: string; first: string; last: string }>>(
      `SELECT holder, service, resource, operation, first_day::text AS first, last_day::text AS last FROM key_uses WHERE account_id = $1 ORDER BY operation`,
      [ACCOUNT],
    );
    expect([...new Set(rows.map((row) => `${row.holder} ${row.service} ${row.resource} ${row.first} ${row.last}`))]).toEqual([`${key.id} s3 ${photos.name} ${today} ${today}`]);
    expect(rows.map((row) => row.operation)).toEqual(
      expect.arrayContaining(['CompleteMultipartUpload', 'CopyObject', 'CreateMultipartUpload', 'DeleteObject', 'DeleteObjects', 'GetObject', 'HeadObject', 'ListObjectsV2', 'ListParts', 'PutObject', 'UploadPart']),
    );
    expect(await db.dataSource.query(`SELECT count(*)::int AS n FROM key_uses WHERE resource = $1`, [theirs.name])).toEqual([{ n: 0 }]);
  });

  describe("CreateBucket and DeleteBucket, with the checks of FF's API", () => {
    const named = () => `made-${randomBytes(4).toString('hex')}`;
    const refused = (call: Promise<unknown>) =>
      call.then(
        () => 'accepted',
        (error: { name: string; $metadata?: { httpStatusCode?: number } }) => `${error.$metadata?.httpStatusCode} ${error.name}`,
      );
    const rowOf = (name: string) => db.dataSource.getRepository(Bucket).findOneBy({ name });
    const held = (storeName: string) => store.send(new HeadBucketCommand({ Bucket: storeName })).then(() => true, () => false);
    /** A key of the account's own: read-only, or naming some buckets alone. */
    const otherKey = async (fields: Partial<StorageKey>) => {
      const made = { id: newAccessKeyId(), secret: newSecretAccessKey() };
      await db.dataSource.getRepository(StorageKey).save({ id: made.id, accountId: ACCOUNT, name: made.id, secret: directory.sealSecret(made.id, made.secret), ...fields });
      return client(made.secret, made.id);
    };

    it("makes a bucket in FF's region, kept in the store under a name of FF's, and deletes it once empty, each change under the key in the audit log", async () => {
      const name = named();

      const made = await client().send(new CreateBucketCommand({ Bucket: name, CreateBucketConfiguration: { LocationConstraint: 'tn-tunis-1' as BucketLocationConstraint } }));

      const row = await rowOf(name);
      const storeName = row?.storeName ?? '';
      expect([made.Location, row?.accountId, storeName, await held(storeName)]).toEqual([`/${name}`, ACCOUNT, expect.stringMatching(STORE_NAME), true]);
      await client().send(new PutObjectCommand({ Bucket: name, Key: 'kept.txt', Body: 'kept' }));
      expect(await refused(client().send(new DeleteBucketCommand({ Bucket: name })))).toBe('409 BucketNotEmpty');
      await client().send(new DeleteObjectCommand({ Bucket: name, Key: 'kept.txt' }));
      await client().send(new DeleteBucketCommand({ Bucket: name }));
      expect([await rowOf(name), await held(storeName)]).toEqual([null, false]);
      const entries = await db.dataSource.getRepository(AuditEntry).find({ where: { accountId: ACCOUNT, resource: `bucket:${name}` }, order: { id: 'ASC' } });
      expect(entries.map((entry) => `${entry.action} ${entry.actor} ${entry.ip} ${/^[0-9A-F]{16}$/.test(entry.requestId ?? '')}`)).toEqual([
        `bucket.create access_key:${key.id} 127.0.0.1 true`,
        `bucket.delete access_key:${key.id} 127.0.0.1 true`,
      ]);
    });

    it("makes one without a location, as the SDK asks in us-east-1, in FF's region", async () => {
      const name = named();

      await client().send(new CreateBucketCommand({ Bucket: name }));

      expect((await rowOf(name))?.accountId).toBe(ACCOUNT);
      await client().send(new DeleteBucketCommand({ Bucket: name }));
    });

    it("refuses as S3 does: another account's name, its own again, a name AWS wouldn't take, another region, an ACL, Object Lock, more than the plan's buckets", async () => {
      const [second, third, fourth] = [named(), named(), named()];

      expect(await refused(client().send(new CreateBucketCommand({ Bucket: theirs.name })))).toBe('409 BucketAlreadyExists');
      expect(await refused(client().send(new CreateBucketCommand({ Bucket: photos.name })))).toBe('409 BucketAlreadyOwnedByYou');
      expect(await refused(client().send(new CreateBucketCommand({ Bucket: 'xn--made' })))).toBe('400 InvalidBucketName');
      expect(await refused(client().send(new CreateBucketCommand({ Bucket: second, CreateBucketConfiguration: { LocationConstraint: 'eu-west-1' } })))).toBe(
        '400 IllegalLocationConstraintException',
      );
      expect(await refused(client().send(new CreateBucketCommand({ Bucket: second, ACL: 'public-read' })))).toBe('400 InvalidBucketAclWithObjectOwnership');
      expect(await refused(client().send(new CreateBucketCommand({ Bucket: second, ObjectLockEnabledForBucket: true })))).toBe('501 NotImplemented');
      expect(await rowOf(second)).toBeNull();
      await client().send(new CreateBucketCommand({ Bucket: second }));
      await client().send(new CreateBucketCommand({ Bucket: third }));
      expect(await refused(client().send(new CreateBucketCommand({ Bucket: fourth })))).toBe('400 TooManyBuckets');
      expect(await rowOf(fourth)).toBeNull();
      await client().send(new DeleteBucketCommand({ Bucket: second }));
      await client().send(new DeleteBucketCommand({ Bucket: third }));
    });

    it("refuses a read-only key, and a key that names other buckets, AccessDenied; nor deletes another account's bucket", async () => {
      const readOnly = await otherKey({ readOnly: true });
      const photosOnly = await otherKey({ buckets: [photos.name] });
      const name = named();

      expect(await refused(readOnly.send(new CreateBucketCommand({ Bucket: name })))).toBe('403 AccessDenied');
      expect(await refused(readOnly.send(new DeleteBucketCommand({ Bucket: photos.name })))).toBe('403 AccessDenied');
      expect(await refused(photosOnly.send(new CreateBucketCommand({ Bucket: name })))).toBe('403 AccessDenied');
      expect(await refused(client().send(new DeleteBucketCommand({ Bucket: theirs.name })))).toBe('403 AccessDenied');
      expect([await rowOf(name), (await rowOf(photos.name))?.accountId, (await rowOf(theirs.name))?.accountId]).toEqual([null, ACCOUNT, OTHER]);
    });
  });

  it("keeps a bucket's policy and public access block in its row, reads them back from there, and removes them, each change under the key in the audit log", async () => {
    const policy = JSON.stringify({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: `arn:aws:s3:::${photos.name}/*` }] });
    const block = { BlockPublicAcls: false, IgnorePublicAcls: false, BlockPublicPolicy: false, RestrictPublicBuckets: true };

    await client().send(new PutPublicAccessBlockCommand({ Bucket: photos.name, PublicAccessBlockConfiguration: block }));
    await client().send(new PutBucketPolicyCommand({ Bucket: photos.name, Policy: policy }));
    const row = await db.dataSource.getRepository(Bucket).findOneByOrFail({ name: photos.name });
    const read = [(await client().send(new GetBucketPolicyCommand({ Bucket: photos.name }))).Policy, (await client().send(new GetPublicAccessBlockCommand({ Bucket: photos.name }))).PublicAccessBlockConfiguration];
    await client().send(new DeleteBucketPolicyCommand({ Bucket: photos.name }));
    await client().send(new DeletePublicAccessBlockCommand({ Bucket: photos.name }));

    expect([row.policy, row.publicAccessBlock]).toEqual([policy, { blockPublicAcls: false, ignorePublicAcls: false, blockPublicPolicy: false, restrictPublicBuckets: true }]);
    expect(read).toEqual([policy, block]);
    const after = await db.dataSource.getRepository(Bucket).findOneByOrFail({ name: photos.name });
    expect([after.policy, after.publicAccessBlock]).toEqual([null, null]);
    const entries = await db.dataSource.getRepository(AuditEntry).find({ where: { accountId: ACCOUNT, resource: `bucket:${photos.name}` }, order: { id: 'ASC' } });
    const by = `access_key:${key.id}`;
    expect(entries.map((entry) => [entry.action, entry.actor, entry.details])).toEqual([
      ['bucket.public_access_block', by, { blockPublicAcls: false, ignorePublicAcls: false, blockPublicPolicy: false, restrictPublicBuckets: true }],
      ['bucket.policy', by, { policy: JSON.parse(policy) }],
      ['bucket.policy', by, { removed: true }],
      ['bucket.public_access_block', by, { removed: true }],
    ]);
  });
});
