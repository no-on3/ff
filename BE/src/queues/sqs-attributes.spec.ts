import { Queue, QueueKind } from './queue.entity';
import { DEFAULT_SETTINGS, allowsSource, attributesOf, checkQueueName, differentSetting, parseQueueArn, parseQueueUrl, queueArn, settingsOf } from './sqs-attributes';
import { SqsError } from './sqs-error';

const REGION = 'tn-tunis-1';
const ACCOUNT = '000000000001';
const DLQ = queueArn(REGION, ACCOUNT, 'orders-dlq');

function refusal(check: () => unknown): { type: string; message: string } {
  try {
    check();
  } catch (error) {
    if (error instanceof SqsError) return { type: error.type, message: error.message };
    throw error;
  }
  throw new Error('not refused');
}

const queue = (settings: Partial<Queue> = {}): Queue =>
  Object.assign(new Queue(), {
    id: 'queue-1',
    accountId: ACCOUNT,
    name: 'orders',
    kind: QueueKind.CUSTOMER,
    functionId: null,
    fifo: false,
    ...DEFAULT_SETTINGS,
    createdAt: new Date('2026-10-23T08:00:00.900Z'),
    updatedAt: new Date('2026-10-23T09:30:00Z'),
    ...settings,
  });

describe("SQS's queue attributes", () => {
  it("names a queue by its ARN, in FF's region, under its account", () => {
    expect(DLQ).toBe('arn:aws:sqs:tn-tunis-1:000000000001:orders-dlq');
    expect(parseQueueArn(DLQ)).toEqual({ region: REGION, accountId: ACCOUNT, name: 'orders-dlq' });
    for (const arn of ['arn:aws:sns:tn-tunis-1:000000000001:topic', 'arn:aws:sqs:tn-tunis-1:1:orders', 'orders']) expect(parseQueueArn(arn)).toBeUndefined();
  });

  it("takes SQS's queue names, a FIFO queue's ending with .fifo, 80 characters with it, in its name, its ARN and its URL alike", () => {
    const fifo = { FifoQueue: 'true' };
    const named = (name: string) => [parseQueueArn(queueArn(REGION, ACCOUNT, name))?.name, parseQueueUrl(`https://sqs.ffunc.cloud/${ACCOUNT}/${name}`)?.name];
    for (const name of ['orders_2-eu', 'a'.repeat(80)]) expect([checkQueueName(name), ...named(name)]).toEqual([name, name, name]);
    for (const name of ['orders.fifo', `${'a'.repeat(75)}.fifo`]) expect([checkQueueName(name, fifo), ...named(name)]).toEqual([name, name, name]);
    for (const name of ['a'.repeat(81), 'with space', '.fifo', 'orders.fifo.fifo', 'orders.v2', `${'a'.repeat(76)}.fifo`]) {
      expect([name, refusal(() => checkQueueName(name)).type, refusal(() => checkQueueName(name, fifo)).type, ...named(name)]).toEqual([name, 'InvalidParameterValue', 'InvalidParameterValue', undefined, undefined]);
    }
    expect(refusal(() => checkQueueName(undefined)).type).toBe('MissingParameter');
    expect([parseQueueUrl(`/${ACCOUNT}/orders/`), parseQueueUrl('orders'), parseQueueUrl(`https://sqs.ffunc.cloud/${ACCOUNT}/orders/more`)]).toEqual([{ accountId: ACCOUNT, name: 'orders' }, undefined, undefined]);
  });

  describe('the settings an Attributes map sets', () => {
    it("reads each as SQS takes it, a string in its range", () => {
      expect(
        settingsOf(
          { VisibilityTimeout: '60', MessageRetentionPeriod: '86400', DelaySeconds: '5', MaximumMessageSize: '2048', ReceiveMessageWaitTimeSeconds: '20', SqsManagedSseEnabled: 'false' },
          REGION,
          ACCOUNT,
        ),
      ).toEqual({ visibilityTimeout: 60, messageRetentionSeconds: 86_400, delaySeconds: 5, maximumMessageSize: 2048, receiveWaitSeconds: 20 });
      expect(settingsOf(undefined, REGION, ACCOUNT)).toEqual({});
    });

    it('refuses a value out of its range, or not a whole number', () => {
      for (const attributes of [{ VisibilityTimeout: '43201' }, { MessageRetentionPeriod: '59' }, { DelaySeconds: '1.5' }, { MaximumMessageSize: '1048577' }, { ReceiveMessageWaitTimeSeconds: '-1' }, { DelaySeconds: 5 }]) {
        expect(refusal(() => settingsOf(attributes, REGION, ACCOUNT)).type).toBe('InvalidAttributeValue');
      }
    });

    it("refuses what FF's queues don't do, saying why, and names SQS doesn't know", () => {
      expect(refusal(() => settingsOf({ KmsMasterKeyId: 'alias/aws/sqs' }, REGION, ACCOUNT)).type).toBe('InvalidAttributeName');
      expect(refusal(() => settingsOf({ SqsManagedSseEnabled: 'true' }, REGION, ACCOUNT)).type).toBe('InvalidAttributeValue');
      expect(refusal(() => settingsOf({ QueueArn: DLQ }, REGION, ACCOUNT))).toEqual({ type: 'InvalidAttributeName', message: 'Unknown Attribute QueueArn.' });
    });

    it("reads a redrive policy: another queue of the account's, in FF's region, after 1 to 1000 receives; '' removes it", () => {
      expect(settingsOf({ RedrivePolicy: JSON.stringify({ deadLetterTargetArn: DLQ, maxReceiveCount: '5' }) }, REGION, ACCOUNT)).toEqual({
        redrivePolicy: { deadLetterTargetArn: DLQ, maxReceiveCount: 5 },
      });
      expect(settingsOf({ RedrivePolicy: '' }, REGION, ACCOUNT)).toEqual({ redrivePolicy: null });
      const refused = (policy: string) => refusal(() => settingsOf({ RedrivePolicy: policy }, REGION, ACCOUNT)).message;
      expect(refused('not json')).toBe('Value for parameter RedrivePolicy is invalid. Reason: Redrive policy is not a valid JSON map.');
      expect(refused(JSON.stringify({ deadLetterTargetArn: queueArn(REGION, '000000000002', 'theirs'), maxReceiveCount: 5 }))).toBe(
        "Value for parameter RedrivePolicy is invalid. Reason: The dead-letter queue must be the account's, in tn-tunis-1.",
      );
      expect(refused(JSON.stringify({ deadLetterTargetArn: queueArn('us-east-1', ACCOUNT, 'dlq'), maxReceiveCount: 5 }))).toContain("must be the account's");
      expect(refused(JSON.stringify({ deadLetterTargetArn: DLQ, maxReceiveCount: 0 }))).toContain('maxReceiveCount must be a number from 1 to 1000');
      expect(refused(JSON.stringify({ maxReceiveCount: 5 }))).toContain('Invalid value for deadLetterTargetArn');
    });
  });

  it('takes who may use the queue as their dead-letter queue: every queue, none, or those named', () => {
    const named = { redrivePermission: 'byQueue' as const, sourceQueueArns: [DLQ] };
    expect(settingsOf({ RedriveAllowPolicy: JSON.stringify(named) }, REGION, ACCOUNT)).toEqual({ redriveAllowPolicy: named });
    expect(settingsOf({ RedriveAllowPolicy: '{"redrivePermission":"denyAll"}' }, REGION, ACCOUNT)).toEqual({ redriveAllowPolicy: { redrivePermission: 'denyAll' } });
    expect(settingsOf({ RedriveAllowPolicy: '' }, REGION, ACCOUNT)).toEqual({ redriveAllowPolicy: null });
    const refused = (value: string) => refusal(() => settingsOf({ RedriveAllowPolicy: value }, REGION, ACCOUNT)).message.replace('Value for parameter RedriveAllowPolicy is invalid. Reason: ', '');
    expect([refused('{'), refused('null')]).toEqual(['Redrive allow policy is not a valid JSON map.', 'Redrive allow policy is not a valid JSON map.']);
    expect(refused('{"redrivePermission":"some"}')).toBe('redrivePermission is allowAll, denyAll or byQueue.');
    expect(refused(JSON.stringify({ redrivePermission: 'allowAll', sourceQueueArns: [DLQ] }))).toBe('sourceQueueArns goes with the redrivePermission byQueue alone.');
    for (const sourceQueueArns of [undefined, [], ['orders'], Array(11).fill(DLQ)]) {
      expect(refused(JSON.stringify({ redrivePermission: 'byQueue', sourceQueueArns }))).toBe("sourceQueueArns is a list of 1 to 10 queues' ARNs.");
    }

    expect([null, { redrivePermission: 'allowAll' as const }, { redrivePermission: 'denyAll' as const }, named].map((policy) => allowsSource(policy, DLQ))).toEqual([true, true, false, true]);
    expect(allowsSource(named, queueArn(REGION, ACCOUNT, 'other'))).toBe(false);
  });

  it("gives who may use it back as SQS writes it, and tells two apart whatever the order of their keys", () => {
    const kept = JSON.parse(`{"sourceQueueArns": ["${DLQ}"], "redrivePermission": "byQueue"}`) as Queue['redriveAllowPolicy'];
    const counts = { visible: 0, notVisible: 0, delayed: 0 };
    expect(attributesOf(queue({ redriveAllowPolicy: kept }), counts, ['RedriveAllowPolicy'], REGION)).toEqual({ RedriveAllowPolicy: `{"redrivePermission":"byQueue","sourceQueueArns":["${DLQ}"]}` });
    expect(differentSetting(queue({ redriveAllowPolicy: kept }), { redriveAllowPolicy: { redrivePermission: 'byQueue', sourceQueueArns: [DLQ] } })).toBeUndefined();
    expect(differentSetting(queue({ redriveAllowPolicy: kept }), { redriveAllowPolicy: null })).toBe('RedriveAllowPolicy');
  });

  it("keeps a policy's text, gives it back among the attributes, and removes it by an empty one", () => {
    const policy = '{ "Statement": [] }';
    expect(settingsOf({ Policy: policy }, REGION, ACCOUNT)).toEqual({ policy });
    expect(settingsOf({ Policy: '' }, REGION, ACCOUNT)).toEqual({ policy: null });
    const counts = { visible: 0, notVisible: 0, delayed: 0 };
    expect(attributesOf(queue({ policy }), counts, ['Policy'], REGION)).toEqual({ Policy: policy });
    expect(attributesOf(queue(), counts, ['Policy'], REGION)).toEqual({});
    expect([differentSetting(queue({ policy }), { policy: '{"Statement":[]}' }), differentSetting(queue(), { policy })]).toEqual([undefined, 'Policy']);
  });

  describe("a queue there is, made again: SQS's CreateQueue", () => {
    it('is the same queue when the attributes given have its values', () => {
      expect(differentSetting(queue(), {})).toBeUndefined();
      expect(differentSetting(queue({ visibilityTimeout: 60 }), { visibilityTimeout: 60 })).toBeUndefined();
    });

    it('names the first attribute given that has another value', () => {
      expect(differentSetting(queue(), { visibilityTimeout: 60 })).toBe('VisibilityTimeout');
      expect(differentSetting(queue(), { redrivePolicy: { deadLetterTargetArn: DLQ, maxReceiveCount: 5 } })).toBe('RedrivePolicy');
    });

    it("compares redrive policies field by field: the database's JSON keeps its keys in its own order", () => {
      const kept = JSON.parse('{"maxReceiveCount": 5, "deadLetterTargetArn": "' + DLQ + '"}') as Queue['redrivePolicy'];
      expect(differentSetting(queue({ redrivePolicy: kept }), { redrivePolicy: { deadLetterTargetArn: DLQ, maxReceiveCount: 5 } })).toBeUndefined();
      expect(differentSetting(queue({ redrivePolicy: kept }), { redrivePolicy: { deadLetterTargetArn: DLQ, maxReceiveCount: 6 } })).toBe('RedrivePolicy');
    });
  });

  describe("GetQueueAttributes' answer", () => {
    const counts = { visible: 3, notVisible: 2, delayed: 1 };

    it("is every attribute for All, each a string as SQS writes it, the redrive policy's dead-letter queue first", () => {
      const kept = JSON.parse('{"maxReceiveCount": 5, "deadLetterTargetArn": "' + DLQ + '"}') as Queue['redrivePolicy'];
      expect(attributesOf(queue({ redrivePolicy: kept }), counts, ['All'], REGION)).toEqual({
        QueueArn: 'arn:aws:sqs:tn-tunis-1:000000000001:orders',
        ApproximateNumberOfMessages: '3',
        ApproximateNumberOfMessagesNotVisible: '2',
        ApproximateNumberOfMessagesDelayed: '1',
        CreatedTimestamp: '1792742400',
        LastModifiedTimestamp: '1792747800',
        VisibilityTimeout: '30',
        MessageRetentionPeriod: '345600',
        DelaySeconds: '0',
        MaximumMessageSize: '1048576',
        ReceiveMessageWaitTimeSeconds: '0',
        SqsManagedSseEnabled: 'false',
        RedrivePolicy: `{"deadLetterTargetArn":"${DLQ}","maxReceiveCount":5}`,
      });
    });

    it("is those asked for by name, none when none are asked for, and refuses a name SQS doesn't know", () => {
      expect(attributesOf(queue(), counts, ['ApproximateNumberOfMessages', 'QueueArn'], REGION)).toEqual({
        ApproximateNumberOfMessages: '3',
        QueueArn: 'arn:aws:sqs:tn-tunis-1:000000000001:orders',
      });
      expect(attributesOf(queue(), counts, undefined, REGION)).toEqual({});
      expect(attributesOf(queue(), counts, ['RedrivePolicy'], REGION)).toEqual({});
      expect(refusal(() => attributesOf(queue(), counts, ['Colour'], REGION))).toEqual({ type: 'InvalidAttributeName', message: 'Unknown Attribute Colour.' });
    });
  });
});
