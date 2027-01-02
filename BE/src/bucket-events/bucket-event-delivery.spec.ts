import { Logger } from '@nestjs/common';
import { DEFAULT_PLAN_NAME, onePlan, plan } from '../plans/test-fixtures';
import { BucketEvent, BucketEvents } from '../storage/bucket-events';
import { BucketEventDelivery } from './bucket-event-delivery';
import { Queue } from '../queues/queue.entity';

const ACCOUNT = '000000000001';
const QUEUE_ARN = `arn:aws:sqs:tn-tunis-1:${ACCOUNT}:uploads`;
const TOPIC_ARN = `arn:aws:sns:tn-tunis-1:${ACCOUNT}:uploads`;
const FUNCTION_ARN = `arn:aws:lambda:tn-tunis-1:${ACCOUNT}:function:thumbnails`;
/** A trace the notification started, as S3's do. */
const NEW_TRACE = expect.stringMatching(/^1-[0-9a-f]{8}-[0-9a-f]{24}$/);
const uploads = { id: 'q-1', accountId: ACCOUNT, name: 'uploads', maximumMessageSize: 1_048_576, delaySeconds: 0 } as Queue;
const record = (target: BucketEvent['destination']['target'], arn: string): BucketEvent => ({
  accountId: ACCOUNT,
  bucket: 'photos',
  destination: { target, arn },
  event: { Records: [{ eventName: 'ObjectCreated:Put', s3: { object: { key: 'cat.jpg' } } }] },
});

describe("the delivery of buckets' events", () => {
  let queues: { find: jest.Mock; send: jest.Mock };
  let store: { accountBytes: jest.Mock; sendEvent: jest.Mock };
  let functions: { findOne: jest.Mock; manager: { existsBy: jest.Mock } };
  let counts: { count: jest.Mock };
  let topics: { find: jest.Mock; publish: jest.Mock };
  let events: BucketEvents;
  let delivery: BucketEventDelivery;
  let warnings: jest.SpyInstance;

  beforeEach(() => {
    queues = { find: jest.fn(async () => uploads), send: jest.fn(async () => undefined) };
    store = { accountBytes: jest.fn(async () => 0), sendEvent: jest.fn(async () => undefined) };
    // thumbnails has the alias live, and no other.
    functions = { findOne: jest.fn(async () => ({ id: 'fn-1', accountId: ACCOUNT })), manager: { existsBy: jest.fn(async (_entity, where: { name?: string }) => where.name === 'live') } };
    counts = { count: jest.fn() };
    topics = { find: jest.fn(async () => ({ name: 'uploads' })), publish: jest.fn(async () => undefined) };
    events = new BucketEvents();
    delivery = new BucketEventDelivery(events, queues as never, store as never, topics as never, onePlan(plan()), functions as never, counts as never);
    delivery.onModuleInit();
    warnings = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    delivery.onModuleDestroy();
    jest.restoreAllMocks();
  });

  it("sends a queue S3's event as a message, its body { Records: [record] }, from the bucket, with the queue's delay", async () => {
    await events.publish(record('queue', QUEUE_ARN));

    expect(queues.find).toHaveBeenCalledWith(ACCOUNT, 'uploads');
    const [[queue, [message]]] = queues.send.mock.calls as Array<[Queue, Array<{ body: string; meta: unknown; sizeBytes: number; delaySeconds: number }>]>;
    expect(queue).toBe(uploads);
    expect(JSON.parse(message.body)).toEqual({ Records: [{ eventName: 'ObjectCreated:Put', s3: { object: { key: 'cat.jpg' } } }] });
    expect([message.meta, message.sizeBytes, message.delaySeconds]).toEqual([{ senderId: 'arn:aws:s3:::photos' }, Buffer.byteLength(message.body), 0]);
    // As the request S3 makes to SQS: billed to the queue's account, the message counted as sent.
    expect(counts.count.mock.calls).toEqual([[{ queueId: 'q-1', accountId: ACCOUNT, queueName: 'uploads', requests: 1, sentSizes: [message.sizeBytes] }]]);
  });

  it("calls a function without waiting, S3's event kept in its queue for its worker, as S3 calls Lambda", async () => {
    await events.publish(record('function', FUNCTION_ARN));

    expect(functions.findOne).toHaveBeenCalledWith({ where: { accountId: ACCOUNT, name: 'thumbnails' }, select: { id: true, accountId: true } });
    const [[fn, requestId, body, expiresAt]] = store.sendEvent.mock.calls as Array<[unknown, string, string, Date]>;
    expect([fn, requestId, JSON.parse(body)]).toEqual([{ id: 'fn-1', accountId: ACCOUNT }, expect.stringMatching(/^[0-9a-f-]{36}$/), { Records: [expect.objectContaining({ eventName: 'ObjectCreated:Put' })] }]);
    // Kept for Lambda's six hours, and the grace after them.
    expect(expiresAt.getTime() - Date.now()).toBeGreaterThan(6 * 3600 * 1000);
  });

  it("calls the version or the alias the function's ARN names, kept beside the event for the worker with its bucket and a trace of its own; drops it once that is gone", async () => {
    await events.publish(record('function', `${FUNCTION_ARN}:live`));
    await events.publish(record('function', `${FUNCTION_ARN}:gone`));

    expect(store.sendEvent.mock.calls.map((call) => call[4])).toEqual([{ attributes: { qualifier: 'live', origin: 'notification', bucket: 'photos', trace: NEW_TRACE } }]);
    expect(warnings).toHaveBeenCalledWith(`An event of bucket photos was not delivered to ${FUNCTION_ARN}:gone: the function has no alias gone any more`);
  });

  it("sends S3's test event to a queue a configuration names, as its body alone", async () => {
    await events.publish({ accountId: ACCOUNT, bucket: 'photos', destination: { target: 'queue', arn: QUEUE_ARN }, event: { Service: 'Amazon S3', Event: 's3:TestEvent' } });

    expect(JSON.parse((queues.send.mock.calls[0] as [Queue, Array<{ body: string }>])[1][0].body)).toEqual({ Service: 'Amazon S3', Event: 's3:TestEvent' });
  });

  it("publishes S3's event to a topic, under S3's subject, whatever room the account's messages have: its subscribers' are what takes some; drops it once the topic is gone or refuses it", async () => {
    store.accountBytes.mockResolvedValue(plan().limits.queueStorageMb * 1024 * 1024);
    await events.publish(record('topic', TOPIC_ARN));

    expect(topics.find).toHaveBeenCalledWith(ACCOUNT, TOPIC_ARN);
    expect(topics.publish.mock.calls).toEqual([
      [{ name: 'uploads' }, { message: '{"Records":[{"eventName":"ObjectCreated:Put","s3":{"object":{"key":"cat.jpg"}}}]}', subject: 'Amazon S3 Notification' }, expect.any(Function)],
    ]);
    expect(warnings).not.toHaveBeenCalled();

    topics.find.mockResolvedValueOnce(undefined);
    await events.publish(record('topic', TOPIC_ARN));
    topics.publish.mockImplementationOnce(async (_topic, _sent, refused: (why: string) => void) => refused('Invalid parameter: Message too long'));
    await events.publish(record('topic', TOPIC_ARN));
    expect(warnings.mock.calls.map(([message]) => message)).toEqual([
      `An event of bucket photos was not delivered to ${TOPIC_ARN}: it is no topic of the account any more`,
      `An event of bucket photos was not delivered to ${TOPIC_ARN}: Invalid parameter: Message too long`,
    ]);
  });

  it("drops what can't go, saying why: a destination gone, another account's, the plan's room for messages full, a message over the queue's largest", async () => {
    queues.find.mockResolvedValueOnce(null);
    await events.publish(record('queue', QUEUE_ARN));
    functions.findOne.mockResolvedValueOnce(null);
    await events.publish(record('function', FUNCTION_ARN));
    await events.publish(record('queue', 'arn:aws:sqs:tn-tunis-1:000000000002:uploads'));
    store.accountBytes.mockResolvedValueOnce(plan().limits.queueStorageMb * 1024 * 1024);
    await events.publish(record('queue', QUEUE_ARN));
    queues.find.mockResolvedValueOnce({ ...uploads, maximumMessageSize: 10 });
    await events.publish(record('queue', QUEUE_ARN));

    expect([queues.send.mock.calls.length, store.sendEvent.mock.calls.length, counts.count.mock.calls.length]).toEqual([0, 0, 0]);
    expect(warnings.mock.calls.map(([message]) => message)).toEqual([
      `An event of bucket photos was not delivered to ${QUEUE_ARN}: it is no queue of the account any more`,
      `An event of bucket photos was not delivered to ${FUNCTION_ARN}: it is no function of the account any more`,
      'An event of bucket photos was not delivered to arn:aws:sqs:tn-tunis-1:000000000002:uploads: it is no queue of the account any more',
      `An event of bucket photos was not delivered to ${QUEUE_ARN}: the account's messages hold ${plan().limits.queueStorageMb} MB together, the ${DEFAULT_PLAN_NAME} plan's limit`,
      expect.stringMatching(new RegExp(`^An event of bucket photos was not delivered to ${QUEUE_ARN}: the event is \\d+ bytes, over the queue's maximum message size of 10$`)),
    ]);
  });
});
