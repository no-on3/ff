import { describe, expect, it } from 'vitest';
import type { Queue, Subscription, Topic, TopicMetrics } from '../services/api';
import {
  NEW_MESSAGE,
  NEW_SUBSCRIPTION,
  PROTOCOLS,
  deadLetterQueues,
  endpointText,
  functionOf,
  newSubscriptionBody,
  publishBody,
  subscribable,
  subscriptionAttributes,
  subscriptionForm,
  subscriptionsText,
  topicAttributesBody,
  topicCommands,
  topicForm,
  topicHours,
  topicNameProblem,
  topicTotals,
} from './topics';

const SNS = 'arn:aws:sns:tn-tunis-1:000000000001';
const SQS = 'arn:aws:sqs:tn-tunis-1:000000000001';
const topic = (values: Partial<Topic> = {}): Topic => ({
  name: 'orders',
  arn: `${SNS}:orders`,
  fifoTopic: false,
  contentBasedDeduplication: false,
  fifoThroughputScope: 'Topic',
  displayName: '',
  signatureVersion: '1',
  maximumMessageSize: 262_144,
  deliveryPolicy: null,
  policy: null,
  subscriptions: { confirmed: 2, pending: 0, deleted: 0 },
  createdAt: '2027-01-02T08:00:00.000Z',
  updatedAt: '2027-01-02T08:00:00.000Z',
  ...values,
});
const fifo = topic({ name: 'ledger.fifo', arn: `${SNS}:ledger.fifo`, fifoTopic: true });
const subscription = (values: Partial<Subscription> = {}): Subscription => ({
  id: '0d6bd1b5-6c5c-4c7e-9df4-5b1b7e7a3a51',
  arn: `${SNS}:orders:0d6bd1b5-6c5c-4c7e-9df4-5b1b7e7a3a51`,
  topic: 'orders',
  protocol: 'sqs',
  endpoint: `${SQS}:mail`,
  status: 'confirmed',
  rawMessageDelivery: false,
  filterPolicy: null,
  filterPolicyScope: 'MessageAttributes',
  deliveryPolicy: null,
  deadLetterQueueArn: null,
  createdAt: '2027-01-02T08:00:00.000Z',
  ...values,
});

describe("a topic's name, as the API takes it", () => {
  it("is SNS's: 256 letters, digits, hyphens and underscores, a FIFO topic's ending with .fifo", () => {
    expect([topicNameProblem('orders'), topicNameProblem('a'.repeat(256)), topicNameProblem(`${'a'.repeat(251)}.fifo`)]).toEqual([null, null, null]);
    expect(topicNameProblem('')).toBe('Give the topic a name');
    const rule = "1 to 256 letters, digits, hyphens or underscores, as SNS names topics, a FIFO topic's ending with .fifo";
    expect(['a'.repeat(257), 'my topic', 'orders.std', `${'a'.repeat(252)}.fifo`].map(topicNameProblem)).toEqual([rule, rule, rule, rule]);
  });
});

describe('a topic, as the console says it', () => {
  it('says how many subscriptions get its messages, and how many wait', () => {
    expect([
      subscriptionsText({ confirmed: 0, pending: 0, deleted: 4 }),
      subscriptionsText({ confirmed: 1, pending: 0, deleted: 0 }),
      subscriptionsText({ confirmed: 3, pending: 1, deleted: 0 }),
    ]).toEqual(['No subscriptions', '1 subscription', '3 subscriptions, 1 waiting to be confirmed']);
  });

  it("gives the AWS CLI's commands for it, at FF's SNS endpoint, a FIFO topic's publish with a group and an ID", () => {
    const aws = { snsEndpoint: 'https://sns.ffunc.cloud', region: 'tn-tunis-1' };
    expect(topicCommands(topic(), aws)).toBe(
      [
        'export AWS_ENDPOINT_URL_SNS=https://sns.ffunc.cloud AWS_REGION=tn-tunis-1',
        `aws sns publish --topic-arn ${SNS}:orders --message '{"hello": "world"}'`,
        `aws sns list-subscriptions-by-topic --topic-arn ${SNS}:orders`,
      ].join('\n'),
    );
    expect(topicCommands(fifo, aws)).toContain(`--message '{"hello": "world"}' --message-group-id customer-42 --message-deduplication-id order-1`);
  });
});

describe("a topic's attributes, as the form changes them", () => {
  it('sends only what changed, and nothing when nothing did', () => {
    expect(topicAttributesBody(topicForm(topic()), topic())).toEqual({ body: {} });
    expect(topicAttributesBody({ ...topicForm(topic()), displayName: 'Orders', signatureVersion: '2', maximumMessageSize: '1024' }, topic())).toEqual({
      body: { displayName: 'Orders', signatureVersion: '2', maximumMessageSize: 1024 },
    });
  });

  it('sends its two policies as objects, null once emptied, and refuses what is no policy', () => {
    const kept = topic({ policy: { Statement: [] }, deliveryPolicy: { http: { defaultHealthyRetryPolicy: { numRetries: 5 } } } });
    expect(topicAttributesBody({ ...topicForm(kept), policy: '', deliveryPolicy: ' ' }, kept)).toEqual({ body: { policy: null, deliveryPolicy: null } });
    expect(topicAttributesBody({ ...topicForm(topic()), deliveryPolicy: '{"http": {"disableSubscriptionOverrides": true}}' }, topic())).toEqual({
      body: { deliveryPolicy: { http: { disableSubscriptionOverrides: true } } },
    });
    expect(topicAttributesBody({ ...topicForm(topic()), deliveryPolicy: '[]' }, topic())).toEqual({ problem: "Delivery policy: a JSON object, as SNS's; empty for SNS's own way" });
    expect(topicAttributesBody({ ...topicForm(topic()), policy: '{}' }, topic())).toEqual({ problem: "Policy: a JSON object with a Statement, as SNS's; empty for the one SNS gives every topic" });
  });

  it("refuses a size out of SNS's bounds, and a name too long to show", () => {
    const size = { problem: 'Largest message: a whole number of bytes, from 1024 to 1048576' };
    expect(['', '1023', '1048577', '2000.5', 'big'].map((maximumMessageSize) => topicAttributesBody({ ...topicForm(topic()), maximumMessageSize }, topic()))).toEqual([size, size, size, size, size]);
    expect(topicAttributesBody({ ...topicForm(topic()), displayName: 'a'.repeat(101) }, topic())).toEqual({ problem: 'Display name: 100 characters at most' });
  });

  it("sends how a repeat is known for a FIFO topic alone", () => {
    const change = { contentBasedDeduplication: true, fifoThroughputScope: 'MessageGroup' } as const;
    expect(topicAttributesBody({ ...topicForm(fifo), ...change }, fifo)).toEqual({ body: change });
    expect(topicAttributesBody({ ...topicForm(topic()), ...change }, topic())).toEqual({ body: {} });
  });
});

describe('a subscription', () => {
  const queue = (name: string) => ({ name, arn: `${SQS}:${name}`, fifoQueue: name.endsWith('.fifo') }) as Queue;
  const queues = [queue('mail'), queue('lost'), queue('audit.fifo'), queue('lost.fifo')];
  const names = (list: Queue[]) => list.map(({ name }) => name);

  it('is offered what SNS takes: to a standard topic its standard queues, functions and addresses; to a FIFO topic queues alone, of both types', () => {
    expect(names(subscribable(topic(), queues))).toEqual(['mail', 'lost']);
    expect(names(subscribable(fifo, queues))).toEqual(['mail', 'lost', 'audit.fifo', 'lost.fifo']);
    expect(PROTOCOLS.filter((protocol) => protocol.fifo).map(({ value }) => value)).toEqual(['sqs']);
  });

  it("is offered a dead-letter queue of its type: a FIFO one for a FIFO queue, a standard one on a standard topic, never the queue itself", () => {
    expect(names(deadLetterQueues(topic(), `${SQS}:mail`, queues))).toEqual(['lost']);
    expect(names(deadLetterQueues(topic(), 'https://shop.example/orders', queues))).toEqual(['mail', 'lost']);
    expect(names(deadLetterQueues(fifo, `${SQS}:audit.fifo`, queues))).toEqual(['lost.fifo']);
    expect(names(deadLetterQueues(fifo, `${SQS}:mail`, queues))).toEqual(['lost', 'audit.fifo', 'lost.fifo']);
  });

  it("says what gets the messages: a queue with its page, a function with its alias, an address", () => {
    const fn = subscription({ protocol: 'lambda', endpoint: 'arn:aws:lambda:tn-tunis-1:000000000001:function:bill:live' });
    expect([subscription(), fn, subscription({ protocol: 'https', endpoint: 'https://shop.example/orders' })].map(endpointText)).toEqual([
      { kind: 'The queue', name: 'mail', to: '/queues/mail' },
      { kind: 'The function', name: 'bill:live' },
      { kind: 'The address', name: 'https://shop.example/orders' },
    ]);
    expect([functionOf(fn), functionOf(subscription())]).toEqual(['bill', undefined]);
  });

  it("is made with what it needs, and with the attributes that aren't SNS's defaults", () => {
    expect(newSubscriptionBody({ ...NEW_SUBSCRIPTION, endpoint: `${SQS}:mail` })).toEqual({ body: { protocol: 'sqs', endpoint: `${SQS}:mail` } });
    expect(
      newSubscriptionBody({
        ...NEW_SUBSCRIPTION,
        protocol: 'https',
        endpoint: ' https://shop.example/orders ',
        rawMessageDelivery: true,
        filterPolicy: '{"order": {"state": ["paid"]}}',
        filterPolicyScope: 'MessageBody',
        deliveryPolicy: '{"healthyRetryPolicy": {"numRetries": 5}}',
        deadLetterQueueArn: `${SQS}:lost`,
      }),
    ).toEqual({
      body: {
        protocol: 'https',
        endpoint: 'https://shop.example/orders',
        rawMessageDelivery: true,
        filterPolicy: { order: { state: ['paid'] } },
        filterPolicyScope: 'MessageBody',
        deliveryPolicy: { healthyRetryPolicy: { numRetries: 5 } },
        deadLetterQueueArn: `${SQS}:lost`,
      },
    });
    expect((['sqs', 'lambda', 'https'] as const).map((protocol) => newSubscriptionBody({ ...NEW_SUBSCRIPTION, protocol }))).toEqual([
      { problem: 'Choose the queue' },
      { problem: 'Choose the function' },
      { problem: 'Give the address' },
    ]);
    expect(newSubscriptionBody({ ...NEW_SUBSCRIPTION, protocol: 'https', endpoint: 'http://shop.example' })).toEqual({ problem: 'The address starts with https://: messages cross the internet' });
  });

  it('sends only what changed, null for what is taken off, and refuses a filter that is no JSON object', () => {
    const before = subscriptionForm(subscription({ filterPolicy: { city: ['Tunis'] }, deadLetterQueueArn: `${SQS}:lost` }));
    expect(subscriptionAttributes(before, before)).toEqual({ body: {} });
    expect(subscriptionAttributes({ ...before, filterPolicy: '', deadLetterQueueArn: '' }, before)).toEqual({ body: { filterPolicy: null, deadLetterQueueArn: null } });
    expect(subscriptionAttributes({ ...before, filterPolicy: 'city = Tunis' }, before)).toEqual({ problem: 'Filter: a JSON object, such as {"city": ["Tunis", "Sfax"]}; empty for every message' });
  });

  it("never asks a function for the message alone, nor anything but an address for a delivery policy, whatever was typed before", () => {
    const typed = { ...NEW_SUBSCRIPTION, endpoint: 'arn:aws:lambda:tn-tunis-1:000000000001:function:bill', rawMessageDelivery: true, deliveryPolicy: '{"healthyRetryPolicy": {"numRetries": 5}}' };
    expect(newSubscriptionBody({ ...typed, protocol: 'lambda' })).toEqual({ body: { protocol: 'lambda', endpoint: typed.endpoint } });
    expect(newSubscriptionBody({ ...typed, protocol: 'sqs', endpoint: `${SQS}:mail` })).toEqual({ body: { protocol: 'sqs', endpoint: `${SQS}:mail`, rawMessageDelivery: true } });
  });
});

describe('a message to publish', () => {
  it('is sent as it is, with what else was given', () => {
    expect(publishBody({ ...NEW_MESSAGE, message: 'hello' }, topic())).toEqual({ body: { message: 'hello' } });
    expect(publishBody({ ...NEW_MESSAGE, message: 'hello', subject: 'A subject', group: 'customer-42', attributes: '{"city": "Béja", "price": 150.5, "tags": ["new", true]}' }, topic())).toEqual({
      body: {
        message: 'hello',
        subject: 'A subject',
        messageGroupId: 'customer-42',
        attributes: {
          city: { dataType: 'String', stringValue: 'Béja' },
          price: { dataType: 'Number', stringValue: '150.5' },
          tags: { dataType: 'String.Array', stringValue: '["new",true]' },
        },
      },
    });
  });

  it('needs its text; to a FIFO topic its group, and its deduplication ID unless the topic knows a repeat by its text', () => {
    expect(publishBody(NEW_MESSAGE, topic())).toEqual({ problem: 'Write the message' });
    expect(publishBody({ ...NEW_MESSAGE, message: 'paid' }, fifo)).toEqual({ problem: "Give the message's group: a FIFO topic needs it" });
    expect(publishBody({ ...NEW_MESSAGE, message: 'paid', group: 'a' }, fifo)).toEqual({ problem: "Give the message's deduplication ID: the topic doesn't know a repeat by its text" });
    expect(publishBody({ ...NEW_MESSAGE, message: 'paid', group: 'a' }, { ...fifo, contentBasedDeduplication: true })).toEqual({ body: { message: 'paid', messageGroupId: 'a' } });
    expect(publishBody({ ...NEW_MESSAGE, message: 'paid', group: 'a', deduplicationId: '1' }, fifo)).toEqual({ body: { message: 'paid', messageGroupId: 'a', deduplicationId: '1' } });
  });

  it('refuses attributes that SNS has no type for', () => {
    const problem = { problem: 'Attributes: a JSON object of texts, numbers or arrays, such as {"city": "Tunis", "price": 150}' };
    expect(['city=Tunis', '[]', '{"city": null}', '{"city": ""}', '{"paid": true}', '{"city": {"name": "Tunis"}}'].map((attributes) => publishBody({ ...NEW_MESSAGE, message: 'hello', attributes }, topic()))).toEqual(
      Array(6).fill(problem),
    );
  });
});

describe("a topic's last hours, from its metrics", () => {
  const sums = (...Sum: number[]) => ({ Sum });
  const metrics: TopicMetrics = {
    period: 3600,
    start: '2027-01-02T07:00:00.000Z',
    end: '2027-01-02T10:00:00.000Z',
    timestamps: ['2027-01-02T07:00:00.000Z', '2027-01-02T08:00:00.000Z', '2027-01-02T09:00:00.000Z'],
    metrics: {
      NumberOfMessagesPublished: sums(3, 0, 0),
      NumberOfNotificationsDelivered: sums(5, 0, 1),
      NumberOfNotificationsFailed: sums(1, 0, 2),
      NumberOfNotificationsFilteredOut: sums(2, 0, 0),
      NumberOfNotificationsRedrivenToDlq: sums(0, 0, 1),
      PublishSize: { Average: [333.333, null, null], Maximum: [700, null, null] },
    },
  };

  it('gives each hour with a message published or a copy that ended, newest first, and adds them up', () => {
    const hours = topicHours(metrics);
    expect(hours).toEqual([
      { at: '2027-01-02T09:00:00.000Z', published: 0, delivered: 1, failed: 2, filteredOut: 0, redriven: 1, averageBytes: null },
      { at: '2027-01-02T07:00:00.000Z', published: 3, delivered: 5, failed: 1, filteredOut: 2, redriven: 0, averageBytes: 333.333 },
    ]);
    expect([topicTotals(hours), topicTotals([])]).toEqual([
      { published: 3, delivered: 6, failed: 3 },
      { published: 0, delivered: 0, failed: 0 },
    ]);
  });
});
