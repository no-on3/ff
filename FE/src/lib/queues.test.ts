import { describe, expect, it } from 'vitest';
import type { Queue, QueueMetrics } from '../services/api';
import { ageText, bytesText, cliCommands, deadLetterText, durationText, endpointOf, messagesText, moveBody, moveText, nameOfQueueArn, nameToMake, ofItsType, queueAttributesBody, queueForm, queueHours, queueNameProblem, usedByText } from './queues';

const ARN = 'arn:aws:sqs:tn-tunis-1:000000000001';
const queue = (values: Partial<Queue> = {}): Queue => ({
  name: 'orders',
  url: 'https://sqs.ffunc.cloud/000000000001/orders',
  arn: `${ARN}:orders`,
  visibilityTimeout: 30,
  messageRetentionPeriod: 345_600,
  delaySeconds: 0,
  maximumMessageSize: 1_048_576,
  receiveMessageWaitTimeSeconds: 0,
  redrivePolicy: null,
  redriveAllowPolicy: null,
  policy: null,
  fifoQueue: false,
  messages: { available: 3, inFlight: 1, delayed: 0 },
  sizeBytes: 2048,
  createdAt: '2026-10-23T08:00:00.000Z',
  updatedAt: '2026-10-23T08:00:00.000Z',
  ...values,
});

const NAME_RULE = "1 to 80 letters, digits, hyphens or underscores, as SQS names queues, a FIFO queue's ending with .fifo";

describe("a queue's name, as the API takes it", () => {
  it.each(['orders', 'orders_2-eu', 'A', 'x'.repeat(80), 'orders.fifo', `${'x'.repeat(75)}.fifo`])('takes %s', (name) => {
    expect(queueNameProblem(name)).toBeNull();
  });

  it.each([
    ['', 'Give the queue a name'],
    ['with space', NAME_RULE],
    ['x'.repeat(81), NAME_RULE],
    ['.fifo', NAME_RULE],
    [`${'x'.repeat(76)}.fifo`, NAME_RULE],
  ])('refuses %j, saying why', (name, problem) => {
    expect(queueNameProblem(name)).toBe(problem);
  });
});

const fifoQueue = (values: Partial<Queue> = {}): Queue =>
  queue({
    name: 'orders.fifo',
    url: 'https://sqs.ffunc.cloud/000000000001/orders.fifo',
    arn: `${ARN}:orders.fifo`,
    fifoQueue: true,
    contentBasedDeduplication: false,
    deduplicationScope: 'queue',
    fifoThroughputLimit: 'perQueue',
    ...values,
  });

describe('a FIFO queue', () => {
  it("is made under a name with its ending, typed or not, a standard queue's left as typed", () => {
    expect([nameToMake('orders', true), nameToMake('orders.fifo', true), nameToMake('', true), nameToMake('orders', false)]).toEqual(['orders.fifo', 'orders.fifo', '', 'orders']);
  });

  it('is offered the queues of its type alone, as its dead-letter queue and where its messages are moved', () => {
    const others = [queue({ name: 'jobs' }), fifoQueue({ name: 'dead.fifo' })];
    expect([ofItsType(fifoQueue(), others), ofItsType(queue(), others)].map((found) => found.map(({ name }) => name))).toEqual([['dead.fifo'], ['jobs']]);
  });

  it('sends its three attributes when they change, and refuses a limit for each group without repeats known in the group, as SQS', () => {
    const changed = (form: object) => queueAttributesBody({ ...queueForm(fifoQueue()), ...form }, fifoQueue());
    expect(changed({})).toEqual({ body: {} });
    expect(changed({ contentBasedDeduplication: true, deduplicationScope: 'messageGroup', fifoThroughputLimit: 'perMessageGroupId' })).toEqual({
      body: { contentBasedDeduplication: true, deduplicationScope: 'messageGroup', fifoThroughputLimit: 'perMessageGroupId' },
    });
    expect(changed({ fifoThroughputLimit: 'perMessageGroupId' })).toEqual({
      problem: 'A throughput limit for each group needs a message known by its deduplication ID in its group, as on SQS',
    });
    // A standard queue's form sends none of them.
    expect(queueAttributesBody({ ...queueForm(queue()), contentBasedDeduplication: true }, queue())).toEqual({ body: {} });
  });

  it("gives the AWS CLI's send a group and a deduplication ID", () => {
    expect(cliCommands(fifoQueue()).split('\n')[0]).toBe(
      "aws sqs send-message --queue-url https://sqs.ffunc.cloud/000000000001/orders.fifo --message-body '{\"hello\": \"world\"}' --message-group-id customer-42 --message-deduplication-id order-1",
    );
  });
});

describe('a queue, as the console says it', () => {
  it('says durations in their largest whole unit', () => {
    expect([durationText(0), durationText(1), durationText(30), durationText(60), durationText(43_200), durationText(345_600), durationText(90)]).toEqual([
      '0 seconds',
      '1 second',
      '30 seconds',
      '1 minute',
      '12 hours',
      '4 days',
      '90 seconds',
    ]);
  });

  it('says what its messages hold in bytes, KB under a megabyte, then MB', () => {
    expect([bytesText(0), bytesText(1), bytesText(46), bytesText(2048), bytesText(1536), bytesText(1_048_576), bytesText(5 * 1_048_576)]).toEqual([
      '0 bytes',
      '1 byte',
      '46 bytes',
      '2 KB',
      '1.5 KB',
      '1 MB',
      '5 MB',
    ]);
  });

  it('says its messages, those in flight and delayed when there are some', () => {
    expect([messagesText({ available: 3, inFlight: 1, delayed: 0 }), messagesText({ available: 0, inFlight: 0, delayed: 2 })]).toEqual(['3 waiting, 1 in flight', '0 waiting, 2 delayed']);
  });

  it('says where its dead letters go, and when that queue is gone', () => {
    const dlq = { arn: `${ARN}:orders-dlq` };
    expect([deadLetterText(dlq.arn, [dlq]), deadLetterText(dlq.arn, [])]).toEqual(['dead letters to orders-dlq', 'dead letters to orders-dlq, which is gone: none moves']);
  });

  it("gives the AWS CLI's commands for it, and its endpoint", () => {
    expect(cliCommands(queue())).toBe(
      "aws sqs send-message --queue-url https://sqs.ffunc.cloud/000000000001/orders --message-body '{\"hello\": \"world\"}'\naws sqs receive-message --queue-url https://sqs.ffunc.cloud/000000000001/orders --wait-time-seconds 10",
    );
    expect([endpointOf(queue()), nameOfQueueArn(`${ARN}:orders-dlq`)]).toEqual(['https://sqs.ffunc.cloud', 'orders-dlq']);
  });
});

describe("a queue's attributes, as the form changes them", () => {
  it('sends only what changed, and nothing when nothing did', () => {
    const form = queueForm(queue());
    expect(queueAttributesBody(form, queue())).toEqual({ body: {} });
    form.values.visibilityTimeout = '60';
    form.values.delaySeconds = '5';
    expect(queueAttributesBody(form, queue())).toEqual({ body: { visibilityTimeout: 60, delaySeconds: 5 } });
  });

  it("sets a dead-letter queue by its name, as its ARN under the queue's account, and removes it with null", () => {
    const form = queueForm(queue());
    form.deadLetterQueue = 'orders-dlq';
    form.maxReceiveCount = '3';
    expect(queueAttributesBody(form, queue())).toEqual({ body: { redrivePolicy: { deadLetterTargetArn: `${ARN}:orders-dlq`, maxReceiveCount: 3 } } });

    const withPolicy = queue({ redrivePolicy: { deadLetterTargetArn: `${ARN}:orders-dlq`, maxReceiveCount: 3 } });
    expect(queueForm(withPolicy)).toMatchObject({ deadLetterQueue: 'orders-dlq', maxReceiveCount: '3' });
    expect(queueAttributesBody({ ...queueForm(withPolicy), deadLetterQueue: '' }, withPolicy)).toEqual({ body: { redrivePolicy: null } });
  });

  it('says which queues may use it as their dead-letter queue: any, none, or those chosen, by their ARNs', () => {
    const named = queue({ redriveAllowPolicy: { redrivePermission: 'byQueue', sourceQueueArns: [`${ARN}:mail`, `${ARN}:jobs`] } });
    expect([usedByText(queue()), usedByText(queue({ redriveAllowPolicy: { redrivePermission: 'denyAll' } })), usedByText(named)]).toEqual(['Any queue of the account', 'No queue', 'Only mail, jobs']);
    expect(queueAttributesBody(queueForm(named), named)).toEqual({ body: {} });
    const allowed = (form: object, of = queue()) => queueAttributesBody({ ...queueForm(of), ...form }, of);
    expect(allowed({ usedBy: 'denyAll' })).toEqual({ body: { redriveAllowPolicy: { redrivePermission: 'denyAll' } } });
    expect(allowed({ usedBy: 'byQueue', usedByQueues: ['jobs'] }, named)).toEqual({ body: { redriveAllowPolicy: { redrivePermission: 'byQueue', sourceQueueArns: [`${ARN}:jobs`] } } });
    expect(allowed({ usedBy: 'allowAll' }, named)).toEqual({ body: { redriveAllowPolicy: null } });
    expect(allowed({}, queue({ redriveAllowPolicy: { redrivePermission: 'allowAll' } }))).toEqual({ body: {} });
    for (const usedByQueues of [[], Array.from({ length: 11 }, (_, n) => `q${n}`)]) {
      expect(allowed({ usedBy: 'byQueue', usedByQueues })).toEqual({ problem: 'The queues that may use it as their dead-letter queue: choose 1 to 10' });
    }
  });

  it('sends the policy when its text changed, null once emptied, and refuses what is no policy', () => {
    const policy = { Version: '2012-10-17', Statement: [] };
    const held = queue({ policy });
    expect(queueForm(held).policy).toBe(JSON.stringify(policy, null, 2));
    expect(queueAttributesBody(queueForm(held), held)).toEqual({ body: {} });
    expect(queueAttributesBody({ ...queueForm(held), policy: ' ' }, held)).toEqual({ body: { policy: null } });
    expect(queueAttributesBody({ ...queueForm(queue()), policy: '{"Statement": []}' }, queue())).toEqual({ body: { policy: { Statement: [] } } });
    for (const text of ['{', '[]', '"Statement"', '{"Version": "2012-10-17"}']) {
      expect(queueAttributesBody({ ...queueForm(queue()), policy: text }, queue())).toEqual({ problem: "Policy: a JSON object with a Statement, as SQS's; empty for none" });
    }
  });

  it.each([
    ['visibilityTimeout', '43201', 'Visibility timeout: a whole number of seconds, from 0 to 43200'],
    ['messageRetentionPeriod', '59', 'Retention: a whole number of seconds, from 60 to 1209600'],
    ['delaySeconds', '1.5', 'Delivery delay: a whole number of seconds, from 0 to 900'],
    ['maximumMessageSize', '', 'Largest message: a whole number of bytes, from 1024 to 1048576'],
  ] as const)('refuses %s of %j, saying the bounds', (field, value, problem) => {
    const form = queueForm(queue());
    form.values[field] = value;
    expect(queueAttributesBody(form, queue())).toEqual({ problem });
  });

  it('refuses the queue as its own dead-letter queue, and a count out of bounds', () => {
    expect(queueAttributesBody({ ...queueForm(queue()), deadLetterQueue: 'orders' }, queue())).toEqual({ problem: "A queue can't be its own dead-letter queue" });
    expect(queueAttributesBody({ ...queueForm(queue()), deadLetterQueue: 'dlq', maxReceiveCount: '0' }, queue())).toEqual({
      problem: 'Received before it goes to the dead-letter queue: from 1 to 1,000 times',
    });
  });
});

describe("a dead-letter queue's messages sent back", () => {
  it('asks for where each came from and no rate, or a queue by its ARN and a rate the API takes', () => {
    expect([moveBody(queue(), '', ''), moveBody(queue(), 'jobs', '500')]).toEqual([{ body: {} }, { body: { destinationArn: `${ARN}:jobs`, maxNumberOfMessagesPerSecond: 500 } }]);
    for (const rate of ['0', '501', '1.5', 'x']) {
      expect(moveBody(queue(), '', rate)).toEqual({ problem: 'Messages a second: a whole number, from 1 to 500, or empty for as fast as they go' });
    }
  });

  it('says how a move stands, and why one failed', () => {
    const text = (move: object) => moveText({ status: 'RUNNING', destinationArn: null, moved: 12, toMove: 1200, failureReason: null, ...move });
    expect([text({}), text({ status: 'COMPLETED', moved: 1200, destinationArn: `${ARN}:jobs` }), text({ status: 'CANCELLED' })]).toEqual([
      'Running: 12 of 1,200 sent back',
      'Done: 1,200 of 1,200 sent to jobs',
      'Stopped: 12 of 1,200 sent back',
    ]);
    expect(text({ status: 'FAILED', failureReason: 'AWS.SimpleQueueService.NonExistentQueue' })).toBe('Failed: 12 of 1,200 sent back; the queue the next message goes to is gone: choose another');
    expect(text({ status: 'FAILED', failureReason: 'SomethingNew' })).toBe('Failed: 12 of 1,200 sent back; SomethingNew');
  });
});

describe("a queue's last hours, from its metrics", () => {
  const gauge = (maximum: number[]) => ({ Maximum: maximum, Average: maximum.map((value) => value / 2) });
  const metrics: QueueMetrics = {
    period: 3600,
    start: '2026-10-24T07:00:00.000Z',
    end: '2026-10-24T10:00:00.000Z',
    timestamps: ['2026-10-24T07:00:00.000Z', '2026-10-24T08:00:00.000Z', '2026-10-24T09:00:00.000Z'],
    metrics: {
      ApproximateNumberOfMessagesVisible: gauge([2, 0, 0]),
      ApproximateNumberOfMessagesNotVisible: gauge([1, 0, 0]),
      ApproximateNumberOfMessagesDelayed: gauge([0, 0, 0]),
      ApproximateNumberOfGroupsWithInflightMessages: gauge([1, 0, 0]),
      ApproximateAgeOfOldestMessage: { Maximum: [240, 0, 0] },
      NumberOfMessagesSent: { Sum: [3, 0, 0] },
      NumberOfMessagesReceived: { Sum: [1, 0, 2] },
      NumberOfMessagesDeleted: { Sum: [0, 0, 2] },
      NumberOfEmptyReceives: { Sum: [0, 0, 0] },
      NumberOfDeduplicatedSentMessages: { Sum: [5, 0, 0] },
      SentMessageSize: { Average: [12, null, null], Maximum: [20, null, null] },
    },
  };

  it('gives each hour it held a message in or was asked something, newest first, a quiet hour left out', () => {
    expect(queueHours(metrics)).toEqual([
      { at: '2026-10-24T09:00:00.000Z', waiting: 0, inFlight: 0, oldestSeconds: 0, sent: 0, received: 2, deleted: 2, groupsInFlight: 0, repeated: 0 },
      { at: '2026-10-24T07:00:00.000Z', waiting: 2, inFlight: 1, oldestSeconds: 240, sent: 3, received: 1, deleted: 0, groupsInFlight: 1, repeated: 5 },
    ]);
    expect(queueHours(metrics, 1)).toHaveLength(1);
  });

  it('says an age in seconds, minutes, hours or days, as it is long', () => {
    expect([ageText(1), ageText(90), ageText(240), ageText(7_200), ageText(200_000)]).toEqual(['1 second', '90 seconds', '4 minutes', '2 hours', '2 days']);
  });
});
