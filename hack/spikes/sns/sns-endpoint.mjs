#!/usr/bin/env node
// A minimal Amazon SNS endpoint, Node.js's standard library only, to see what AWS's clients send to one: SNS's Query
// protocol (POST / with a form, an XML answer), Signature Version 4 for the service sns with one key, topics and
// subscriptions in memory, and the signed messages SNS delivers. At the same address, as much of SQS as a topic's
// subscribers need: queues that keep the attributes they are given, FIFO ones too, in SQS's JSON protocol. Its answers
// and its errors are AWS's, as LocalStack's tests recorded them from AWS. What it leaves out: filter policies, retries
// to an HTTP address, and deduplication.
//   PORT=… TLS_PORT=… CERTIFICATE=<pem> CERTIFICATE_KEY=<pem> KEY=AKFF… SECRET=… REQUESTS=<file>
//   [REGION=tn-tunis-1] [ACCOUNT=123456789012] node sns-endpoint.mjs
// Every request is one line of REQUESTS (JSON), whole, as signed: its headers in their order and its body, for a test
// to read and to check its signature again without the client. The certificate is served on TLS_PORT, over HTTPS, as
// AWS's validators ask of one; the key signs the messages and holds the HTTPS door alike.
import { createHash, createHmac, createSign, randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';

const { PORT, TLS_PORT, KEY, SECRET, REQUESTS } = process.env;
const REGION = process.env.REGION ?? 'tn-tunis-1';
const ACCOUNT = process.env.ACCOUNT ?? '123456789012';
const CERTIFICATE = readFileSync(process.env.CERTIFICATE, 'utf8');
const CERTIFICATE_KEY = readFileSync(process.env.CERTIFICATE_KEY, 'utf8');
const BASE = `http://127.0.0.1:${PORT}`;
const TLS_BASE = `https://127.0.0.1:${TLS_PORT}`;
const CERTIFICATE_PATH = `/SimpleNotificationService-${createHash('sha256').update(CERTIFICATE).digest('hex').slice(0, 32)}.pem`;
const NAMESPACE = 'http://sns.amazonaws.com/doc/2010-03-31/';
const MAX_SKEW_MS = 15 * 60_000;

const hmac = (key, data) => createHmac('sha256', key).update(data, 'utf8').digest();
const sha256hex = (data) => createHash('sha256').update(data).digest('hex');
const md5hex = (data) => createHash('md5').update(data).digest('hex');

class AwsError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const invalid = (message) => new AwsError(400, 'InvalidParameter', `Invalid parameter: ${message}`);
const notFound = (what) => new AwsError(404, 'NotFound', `${what} does not exist`);

/** The service a request was signed for, its signature checked: the key, the scope, the time, then the HMAC. */
function verify(request, body) {
  const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]{64})$/.exec(request.headers.authorization ?? '');
  if (!match) throw new AwsError(403, 'MissingAuthenticationToken', 'Request is missing Authentication Token');
  const [, key, date, region, service, signedHeaders, signature] = match;
  if (key !== KEY) throw new AwsError(403, 'InvalidClientTokenId', 'The security token included in the request is invalid.');
  if (!['sns', 'sqs'].includes(service) || region !== REGION) throw new AwsError(403, 'SignatureDoesNotMatch', `Credential should be scoped to a valid region, not '${region}'.`);
  const amzDate = request.headers['x-amz-date'] ?? '';
  const signedAt = Date.parse(amzDate.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z'));
  if (!Number.isFinite(signedAt) || Math.abs(Date.now() - signedAt) > MAX_SKEW_MS) throw new AwsError(403, 'SignatureDoesNotMatch', 'Signature expired');
  const canonical = [
    request.method, '/', '',
    signedHeaders.split(';').map((name) => `${name}:${String(request.headers[name] ?? '').trim().replace(/\s+/g, ' ')}\n`).join(''),
    signedHeaders, sha256hex(body),
  ].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${SECRET}`, date), region), service), 'aws4_request');
  const expected = createHmac('sha256', signingKey).update(['AWS4-HMAC-SHA256', amzDate, `${date}/${region}/${service}/aws4_request`, sha256hex(canonical)].join('\n')).digest('hex');
  if (expected !== signature) throw new AwsError(403, 'SignatureDoesNotMatch', 'The request signature we calculated does not match the signature you provided.');
  return service;
}

// ---- SNS's form, and its XML ----

/** The form's flattened names as a tree: `Tags.member.1.Key=a` is {Tags: {member: {1: {Key: 'a'}}}}. */
function readForm(text) {
  const tree = Object.create(null);
  for (const [name, value] of new URLSearchParams(text)) {
    const parts = name.split('.');
    let node = tree;
    for (const part of parts.slice(0, -1)) node = node[part] = typeof node[part] === 'object' ? node[part] : Object.create(null);
    node[parts.at(-1)] = value;
  }
  return tree;
}
const numbered = (node) => Object.keys(node ?? {}).sort((a, b) => a - b).map((n) => node[n]);
const listOf = (node) => (typeof node === 'object' ? numbered(node.member) : []);
const mapOf = (node, key = 'key', value = 'value') => (typeof node === 'object' ? Object.fromEntries(numbered(node.entry).map((one) => [one[key], one[value] ?? ''])) : {});

const escapeXml = (text) => String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
/** A map's entries, as SNS writes one in XML. */
class Entries {
  constructor(map) { this.map = map; }
}
function xml(value) {
  if (value instanceof Entries) return Object.entries(value.map).map(([key, one]) => `<entry><key>${escapeXml(key)}</key><value>${escapeXml(one)}</value></entry>`).join('');
  if (Array.isArray(value)) return value.map((one) => `<member>${xml(one)}</member>`).join('');
  if (value !== null && typeof value === 'object') return Object.entries(value).filter(([, one]) => one !== undefined).map(([name, one]) => `<${name}>${xml(one)}</${name}>`).join('');
  return escapeXml(value);
}

// ---- Topics and their subscriptions ----

const topics = new Map();
const subscriptions = new Map();
const queues = new Map();
let sequence = 10_000_000_000_000_000_000n;

const KEPT = ['DisplayName', 'Policy', 'DeliveryPolicy', 'SignatureVersion', 'TracingConfig', 'KmsMasterKeyId', 'FifoTopic', 'FifoThroughputScope', 'ContentBasedDeduplication', 'ArchivePolicy', 'MaximumMessageSize',
  ...['HTTP', 'Firehose', 'Lambda', 'Application', 'SQS'].flatMap((name) => [`${name}SuccessFeedbackRoleArn`, `${name}SuccessFeedbackSampleRate`, `${name}FailureFeedbackRoleArn`])];
const SUBSCRIPTION_KEPT = ['DeliveryPolicy', 'FilterPolicy', 'FilterPolicyScope', 'RawMessageDelivery', 'RedrivePolicy', 'SubscriptionRoleArn', 'ReplayPolicy'];
const DEFAULT_DELIVERY = JSON.stringify({
  http: {
    defaultHealthyRetryPolicy: { minDelayTarget: 20, maxDelayTarget: 20, numRetries: 3, numMaxDelayRetries: 0, numNoDelayRetries: 0, numMinDelayRetries: 0, backoffFunction: 'linear' },
    disableSubscriptionOverrides: false,
    defaultRequestPolicy: { headerContentType: 'text/plain; charset=UTF-8' },
  },
});
const defaultPolicy = (arn) => JSON.stringify({
  Version: '2008-10-17',
  Id: '__default_policy_ID',
  Statement: [{
    Sid: '__default_statement_ID', Effect: 'Allow', Principal: { AWS: '*' },
    Action: ['GetTopicAttributes', 'SetTopicAttributes', 'AddPermission', 'RemovePermission', 'DeleteTopic', 'Subscribe', 'ListSubscriptionsByTopic', 'Publish'].map((name) => `SNS:${name}`),
    Resource: arn, Condition: { StringEquals: { 'AWS:SourceOwner': ACCOUNT } },
  }],
});

function topicOf(arn) {
  const elements = String(arn ?? '').split(':').length;
  if (elements < 6) throw invalid(`TopicArn Reason: An ARN must have at least 6 elements, not ${elements}`);
  const topic = topics.get(arn);
  if (!topic) throw notFound('Topic');
  return topic;
}
function subscriptionOf(arn) {
  const subscription = subscriptions.get(arn);
  if (!subscription) throw notFound('Subscription');
  return subscription;
}
const ofTopic = (topic) => [...subscriptions.values()].filter((one) => one.topicArn === topic.arn);
const summary = (one) => ({ SubscriptionArn: one.confirmed ? one.arn : 'PendingConfirmation', Owner: ACCOUNT, Protocol: one.protocol, Endpoint: one.endpoint, TopicArn: one.topicArn });
/** A hundred at a time, as SNS's lists are, from the place a token names. */
function page(items, token, name) {
  const from = Number(token ?? 0);
  return { [name]: items.slice(from, from + 100), NextToken: items.length > from + 100 ? String(from + 100) : undefined };
}

const SIGNED = {
  Notification: ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'],
  SubscriptionConfirmation: ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'],
};
/** SNS's document, signed over the fields SNS names: SHA1 for version 1, the default, SHA256 for version 2. */
function signed(topic, document) {
  const version = topic.attributes.SignatureVersion ?? '1';
  const text = SIGNED[document.Type].filter((name) => document[name] !== undefined).map((name) => `${name}\n${document[name]}\n`).join('');
  const signature = createSign(version === '2' ? 'RSA-SHA256' : 'RSA-SHA1').update(text, 'utf8').sign(CERTIFICATE_KEY, 'base64');
  return { ...document, SignatureVersion: version, Signature: signature, SigningCertURL: `${TLS_BASE}${CERTIFICATE_PATH}` };
}

function post(subscription, type, messageId, body, contentType = 'text/plain; charset=UTF-8', raw = false) {
  const headers = {
    'content-type': contentType, 'user-agent': 'Amazon Simple Notification Service Agent',
    'x-amz-sns-message-type': type, 'x-amz-sns-message-id': messageId, 'x-amz-sns-topic-arn': subscription.topicArn,
    ...(type === 'Notification' ? { 'x-amz-sns-subscription-arn': subscription.arn } : {}), ...(raw ? { 'x-amz-sns-rawdelivery': 'true' } : {}),
  };
  fetch(subscription.endpoint, { method: 'POST', headers, body }).catch((error) => console.error(`${type} to ${subscription.endpoint}: ${error.cause?.code ?? error.message}`));
}

function publish(topic, entry) {
  const fifo = topic.attributes.FifoTopic === 'true';
  if (entry.Message === undefined || entry.Message === '') throw invalid('Empty message');
  if (fifo && !entry.MessageGroupId) throw invalid('The MessageGroupId parameter is required for FIFO topics');
  if (fifo && !entry.MessageDeduplicationId && topic.attributes.ContentBasedDeduplication !== 'true') {
    throw invalid('The topic should either have ContentBasedDeduplication enabled or MessageDeduplicationId provided explicitly');
  }
  let byProtocol = {};
  if (entry.MessageStructure === 'json') {
    byProtocol = JSON.parse(entry.Message);
    if (typeof byProtocol.default !== 'string') throw invalid('Message Structure - No default entry in JSON message body');
  }
  const messageId = randomUUID();
  const number = fifo ? String((sequence += 1n)) : undefined;
  const attributes = mapOf(entry.MessageAttributes, 'Name', 'Value');
  for (const subscription of ofTopic(topic).filter((one) => one.confirmed)) {
    const message = byProtocol[subscription.protocol] ?? byProtocol.default ?? entry.Message;
    const raw = subscription.attributes.RawMessageDelivery === 'true';
    const shown = Object.fromEntries(Object.entries(attributes).map(([name, one]) => [name, { Type: one.DataType, Value: one.StringValue ?? one.BinaryValue }]));
    const document = {
      Type: 'Notification', MessageId: messageId, ...(number ? { SequenceNumber: number } : {}), TopicArn: topic.arn, ...(entry.Subject ? { Subject: entry.Subject } : {}), Message: message, Timestamp: new Date().toISOString(),
    };
    // A FIFO topic's document carries no signature; the order of the fields is the one AWS was recorded to give.
    const whole = {
      ...(fifo ? document : signed(topic, document)),
      UnsubscribeURL: `${TLS_BASE}/?Action=Unsubscribe&SubscriptionArn=${subscription.arn}`,
      ...(Object.keys(shown).length ? { MessageAttributes: shown } : {}),
    };
    if (subscription.protocol === 'sqs') {
      const queue = queues.get(subscription.endpoint.split(':').at(-1));
      const sent = Object.fromEntries(Object.entries(attributes).map(([name, one]) => [name, { DataType: one.DataType, StringValue: one.StringValue, BinaryValue: one.BinaryValue }]));
      if (queue) enqueue(queue, { MessageBody: raw ? message : JSON.stringify(whole), ...(raw ? { MessageAttributes: sent } : {}), MessageGroupId: entry.MessageGroupId, MessageDeduplicationId: entry.MessageDeduplicationId });
    } else if (subscription.protocol.startsWith('http')) {
      post(subscription, 'Notification', messageId, raw ? message : JSON.stringify(whole), undefined, raw);
    }
  }
  return { MessageId: messageId, SequenceNumber: number };
}

const sns = {
  CreateTopic({ Name, Attributes, Tags }) {
    const attributes = mapOf(Attributes);
    const tags = Object.fromEntries(listOf(Tags).map((tag) => [tag.Key, tag.Value]));
    const fifo = attributes.FifoTopic === 'true';
    if (!/^[A-Za-z0-9_-]{1,256}(\.fifo)?$/.test(Name ?? '') || Name.endsWith('.fifo') !== fifo) throw invalid('Topic Name');
    for (const name of Object.keys(attributes)) if (!KEPT.includes(name)) throw invalid(`Attributes Reason: Unknown attribute ${name}`);
    const arn = `arn:aws:sns:${REGION}:${ACCOUNT}:${Name}`;
    const existing = topics.get(arn);
    if (existing) {
      if (Object.entries(attributes).some(([name, value]) => name !== 'FifoTopic' && existing.attributes[name] !== value)) throw invalid('Attributes Reason: Topic already exists with different attributes');
      if (Object.entries(tags).some(([name, value]) => existing.tags[name] !== value)) throw invalid('Tags Reason: Topic already exists with different tags');
      return { TopicArn: arn };
    }
    // AWS gives FifoTopic back on a FIFO topic alone: a standard one made with "false" doesn't show it.
    if (!fifo) delete attributes.FifoTopic;
    topics.set(arn, { arn, name: Name, attributes: { ...(fifo ? { ContentBasedDeduplication: 'false' } : {}), ...attributes }, tags, deleted: 0 });
    return { TopicArn: arn };
  },
  GetTopicAttributes({ TopicArn }) {
    const topic = topicOf(TopicArn);
    const all = ofTopic(topic);
    return {
      Attributes: new Entries({
        DisplayName: '', Policy: defaultPolicy(topic.arn), EffectiveDeliveryPolicy: topic.attributes.DeliveryPolicy ?? DEFAULT_DELIVERY, ...topic.attributes,
        Owner: ACCOUNT, TopicArn: topic.arn, SubscriptionsConfirmed: all.filter((one) => one.confirmed).length, SubscriptionsPending: all.filter((one) => !one.confirmed).length, SubscriptionsDeleted: topic.deleted,
      }),
    };
  },
  SetTopicAttributes({ TopicArn, AttributeName, AttributeValue }) {
    const topic = topicOf(TopicArn);
    if (!KEPT.includes(AttributeName) || AttributeName === 'FifoTopic') throw invalid('AttributeName');
    topic.attributes[AttributeName] = AttributeValue ?? '';
  },
  DeleteTopic({ TopicArn }) {
    topics.delete(TopicArn);
    for (const one of subscriptions.values()) if (one.topicArn === TopicArn) subscriptions.delete(one.arn);
  },
  ListTopics: ({ NextToken }) => page([...topics.keys()].map((TopicArn) => ({ TopicArn })), NextToken, 'Topics'),
  ListSubscriptions: ({ NextToken }) => page([...subscriptions.values()].map(summary), NextToken, 'Subscriptions'),
  ListSubscriptionsByTopic: ({ TopicArn, NextToken }) => page(ofTopic(topicOf(TopicArn)).map(summary), NextToken, 'Subscriptions'),
  Subscribe({ TopicArn, Protocol, Endpoint, Attributes, ReturnSubscriptionArn }) {
    const topic = topicOf(TopicArn);
    const attributes = mapOf(Attributes);
    if (!['sqs', 'lambda', 'http', 'https'].includes(Protocol)) throw invalid(`Amazon SNS does not support this protocol string: ${Protocol}`);
    if (Protocol === 'sqs' && !String(Endpoint).startsWith('arn:')) throw invalid('SQS endpoint ARN');
    for (const name of Object.keys(attributes)) if (!SUBSCRIPTION_KEPT.includes(name)) throw invalid('AttributeName');
    const same = ofTopic(topic).find((one) => one.protocol === Protocol && one.endpoint === Endpoint);
    if (same) {
      if (Object.entries(attributes).some(([name, value]) => (same.attributes[name] ?? (name === 'RawMessageDelivery' ? 'false' : undefined)) !== value)) throw invalid('Attributes Reason: Subscription already exists with different attributes');
      return { SubscriptionArn: same.confirmed || ReturnSubscriptionArn === 'true' ? same.arn : 'pending confirmation' };
    }
    const confirmed = !Protocol.startsWith('http');
    const subscription = { arn: `${topic.arn}:${randomUUID()}`, topicArn: topic.arn, protocol: Protocol, endpoint: Endpoint, attributes, confirmed, token: randomBytes(128).toString('hex'), authenticated: confirmed };
    subscriptions.set(subscription.arn, subscription);
    if (!confirmed) {
      const messageId = randomUUID();
      post(subscription, 'SubscriptionConfirmation', messageId, JSON.stringify(signed(topic, {
        Type: 'SubscriptionConfirmation', MessageId: messageId, Token: subscription.token, TopicArn: topic.arn,
        Message: `You have chosen to subscribe to the topic ${topic.arn}.\nTo confirm the subscription, visit the SubscribeURL included in this message.`,
        SubscribeURL: `${TLS_BASE}/?Action=ConfirmSubscription&TopicArn=${topic.arn}&Token=${subscription.token}`, Timestamp: new Date().toISOString(),
      })));
    }
    return { SubscriptionArn: confirmed || ReturnSubscriptionArn === 'true' ? subscription.arn : 'pending confirmation' };
  },
  ConfirmSubscription({ TopicArn, Token, AuthenticateOnUnsubscribe }) {
    if (!topics.has(TopicArn)) throw invalid('Topic');
    const subscription = [...subscriptions.values()].find((one) => one.topicArn === TopicArn && one.token === Token);
    if (!subscription) throw invalid('Token');
    Object.assign(subscription, { confirmed: true, authenticated: AuthenticateOnUnsubscribe === 'true' });
    return { SubscriptionArn: subscription.arn };
  },
  Unsubscribe({ SubscriptionArn }) {
    const elements = String(SubscriptionArn ?? '').split(':').length;
    if (elements < 6) throw invalid(`SubscriptionArn Reason: An ARN must have at least 6 elements, not ${elements}`);
    const subscription = subscriptions.get(SubscriptionArn);
    if (subscription) {
      subscriptions.delete(SubscriptionArn);
      const topic = topics.get(subscription.topicArn);
      if (topic) topic.deleted += 1;
    }
  },
  GetSubscriptionAttributes({ SubscriptionArn }) {
    const one = subscriptionOf(SubscriptionArn);
    return {
      Attributes: new Entries({
        RawMessageDelivery: 'false', ...(one.attributes.FilterPolicy ? { FilterPolicyScope: 'MessageAttributes' } : {}), ...one.attributes,
        SubscriptionArn: one.arn, TopicArn: one.topicArn, Protocol: one.protocol, Endpoint: one.endpoint, Owner: ACCOUNT, SubscriptionPrincipal: `arn:aws:iam::${ACCOUNT}:user/spike`,
        PendingConfirmation: String(!one.confirmed), ConfirmationWasAuthenticated: String(one.authenticated),
      }),
    };
  },
  SetSubscriptionAttributes({ SubscriptionArn, AttributeName, AttributeValue }) {
    const one = subscriptionOf(SubscriptionArn);
    if (!SUBSCRIPTION_KEPT.includes(AttributeName)) throw invalid('AttributeName');
    if (AttributeValue === undefined || AttributeValue === '' || AttributeValue === '{}') delete one.attributes[AttributeName];
    else one.attributes[AttributeName] = AttributeValue;
  },
  Publish(input) {
    if (input.PhoneNumber) throw invalid('PhoneNumber Reason: FF sends no SMS');
    return publish(topicOf(input.TopicArn ?? input.TargetArn), input);
  },
  PublishBatch({ TopicArn, PublishBatchRequestEntries }) {
    const topic = topicOf(TopicArn);
    const entries = listOf(PublishBatchRequestEntries);
    if (entries.length > 10) throw new AwsError(400, 'TooManyEntriesInBatchRequest', 'The batch request contains more entries than permissible.');
    if (entries.length === 0) throw new AwsError(400, 'EmptyBatchRequest', "The batch request doesn't contain any entries.");
    if (new Set(entries.map((one) => one.Id)).size < entries.length) throw new AwsError(400, 'BatchEntryIdsNotDistinct', 'Two or more batch entries in the request have the same Id.');
    return { Successful: entries.map((one) => ({ Id: one.Id, ...publish(topic, one) })), Failed: [] };
  },
  TagResource({ ResourceArn, Tags }) {
    const { tags } = topicOf(ResourceArn);
    for (const tag of listOf(Tags)) tags[tag.Key] = tag.Value;
    return {};
  },
  UntagResource({ ResourceArn, TagKeys }) {
    const { tags } = topicOf(ResourceArn);
    for (const key of listOf(TagKeys)) delete tags[key];
    return {};
  },
  ListTagsForResource: ({ ResourceArn }) => ({ Tags: Object.entries(topicOf(ResourceArn).tags).map(([Key, Value]) => ({ Key, Value })) }),
  AddPermission({ TopicArn }) { topicOf(TopicArn); },
  RemovePermission({ TopicArn }) { topicOf(TopicArn); },
};
/** The operations whose answer has no result element, in SNS's model. */
const WITHOUT_RESULT = new Set(['SetTopicAttributes', 'DeleteTopic', 'Unsubscribe', 'SetSubscriptionAttributes', 'AddPermission', 'RemovePermission']);

// ---- As much of SQS as a topic's subscribers need ----

const queueArn = (name) => `arn:aws:sqs:${REGION}:${ACCOUNT}:${name}`;
function queueOf(url) {
  const queue = queues.get(new URL(url, BASE).pathname.split('/').at(-1));
  if (!queue) throw new AwsError(400, 'QueueDoesNotExist', 'The specified queue does not exist.');
  return queue;
}
function enqueue(queue, entry) {
  const message = { id: randomUUID(), body: entry.MessageBody, attributes: entry.MessageAttributes ?? {}, group: entry.MessageGroupId, deduplication: entry.MessageDeduplicationId ?? sha256hex(entry.MessageBody), number: String((sequence += 1n)), visibleAt: 0, receives: 0, sentAt: Date.now() };
  queue.messages.push(message);
  return { MessageId: message.id, MD5OfMessageBody: md5hex(message.body), ...(queue.fifo ? { SequenceNumber: message.number } : {}) };
}
const sqs = {
  CreateQueue({ QueueName, Attributes = {}, tags = {} }) {
    if (!queues.has(QueueName)) queues.set(QueueName, { name: QueueName, fifo: QueueName.endsWith('.fifo'), attributes: { ...Attributes }, tags: { ...tags }, messages: [], madeAt: Date.now() });
    return { QueueUrl: `${BASE}/${ACCOUNT}/${QueueName}` };
  },
  GetQueueUrl: ({ QueueName }) => ({ QueueUrl: `${BASE}/${ACCOUNT}/${queueOf(`${BASE}/${QueueName}`).name}` }),
  ListQueues: ({ QueueNamePrefix = '' }) => ({ QueueUrls: [...queues.keys()].filter((name) => name.startsWith(QueueNamePrefix)).map((name) => `${BASE}/${ACCOUNT}/${name}`) }),
  GetQueueAttributes({ QueueUrl, AttributeNames = [] }) {
    const queue = queueOf(QueueUrl);
    const all = {
      VisibilityTimeout: '30', MaximumMessageSize: '262144', MessageRetentionPeriod: '345600', DelaySeconds: '0', ReceiveMessageWaitTimeSeconds: '0', SqsManagedSseEnabled: 'true',
      ...(queue.fifo ? { ContentBasedDeduplication: 'false', DeduplicationScope: 'queue', FifoThroughputLimit: 'perQueue' } : {}), ...queue.attributes,
      QueueArn: queueArn(queue.name), CreatedTimestamp: String(Math.floor(queue.madeAt / 1000)), LastModifiedTimestamp: String(Math.floor(queue.madeAt / 1000)),
      ApproximateNumberOfMessages: String(queue.messages.length), ApproximateNumberOfMessagesNotVisible: '0', ApproximateNumberOfMessagesDelayed: '0',
    };
    return { Attributes: Object.fromEntries(Object.entries(all).filter(([name, value]) => value !== '' && (AttributeNames.includes('All') || AttributeNames.includes(name)))) };
  },
  SetQueueAttributes({ QueueUrl, Attributes }) {
    Object.assign(queueOf(QueueUrl).attributes, Attributes);
    return {};
  },
  ListQueueTags: ({ QueueUrl }) => ({ Tags: queueOf(QueueUrl).tags }),
  TagQueue({ QueueUrl, Tags }) {
    Object.assign(queueOf(QueueUrl).tags, Tags);
    return {};
  },
  UntagQueue({ QueueUrl, TagKeys }) {
    const { tags } = queueOf(QueueUrl);
    for (const key of TagKeys) delete tags[key];
    return {};
  },
  SendMessage: (input) => enqueue(queueOf(input.QueueUrl), input),
  SendMessageBatch: ({ QueueUrl, Entries }) => ({ Successful: Entries.map((entry) => ({ Id: entry.Id, ...enqueue(queueOf(QueueUrl), entry) })), Failed: [] }),
  async ReceiveMessage({ QueueUrl, MaxNumberOfMessages = 1, WaitTimeSeconds = 0, VisibilityTimeout }) {
    const queue = queueOf(QueueUrl);
    const deadline = Date.now() + WaitTimeSeconds * 1000;
    const take = () => {
      const taken = [];
      // Of a group, the messages up to the first hidden one; without a group, each message alone.
      const closed = new Set();
      for (const message of queue.messages) {
        if (taken.length === MaxNumberOfMessages) break;
        if (queue.fifo && closed.has(message.group)) continue;
        if (message.visibleAt > Date.now()) closed.add(message.group);
        else taken.push(message);
      }
      return taken;
    };
    let taken = take();
    while (taken.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      taken = take();
    }
    for (const message of taken) Object.assign(message, { receipt: randomUUID(), receives: message.receives + 1, visibleAt: Date.now() + 1000 * Number(VisibilityTimeout ?? queue.attributes.VisibilityTimeout ?? 30) });
    if (taken.length === 0) return {};
    return {
      Messages: taken.map((message) => ({
        MessageId: message.id, ReceiptHandle: message.receipt, Body: message.body, MD5OfBody: md5hex(message.body),
        Attributes: {
          ApproximateReceiveCount: String(message.receives), SentTimestamp: String(message.sentAt), SenderId: KEY, ApproximateFirstReceiveTimestamp: String(Date.now()),
          ...(message.group ? { MessageGroupId: message.group } : {}), ...(queue.fifo ? { MessageDeduplicationId: message.deduplication, SequenceNumber: message.number } : {}),
        },
        ...(Object.keys(message.attributes).length ? { MessageAttributes: message.attributes } : {}),
      })),
    };
  },
  DeleteMessage({ QueueUrl, ReceiptHandle }) {
    const queue = queueOf(QueueUrl);
    queue.messages = queue.messages.filter((message) => message.receipt !== ReceiptHandle);
    return {};
  },
  DeleteMessageBatch: ({ QueueUrl, Entries }) => ({ Successful: Entries.map(({ Id, ReceiptHandle }) => (sqs.DeleteMessage({ QueueUrl, ReceiptHandle }), { Id })), Failed: [] }),
  DeleteQueue({ QueueUrl }) {
    queues.delete(queueOf(QueueUrl).name);
    return {};
  },
};

// ---- The two doors ----

const toolOf = (agent = '') => {
  const found = [/(aws-cli\/[\d.]+)/, /(aws-sdk-js\/[\d.]+)/, /(Boto3\/[\d.]+)/, /(OpenTofu\/[\d.]+)/, /(Terraform\/[\d.]+)/].map((pattern) => pattern.exec(agent)?.[1]).filter(Boolean);
  return found.length ? found.join(' ') : agent.split(' ')[0] || 'unknown';
};
const errorXml = (error, requestId) => `<ErrorResponse xmlns="${NAMESPACE}"><Error><Type>Sender</Type><Code>${error.code}</Code><Message>${escapeXml(error.message)}</Message></Error><RequestId>${requestId}</RequestId></ErrorResponse>`;
function answerXml(operation, result, requestId) {
  const inner = WITHOUT_RESULT.has(operation) ? '' : `<${operation}Result>${xml(result ?? {})}</${operation}Result>`;
  return `<${operation}Response xmlns="${NAMESPACE}">${inner}<ResponseMetadata><RequestId>${requestId}</RequestId></ResponseMetadata></${operation}Response>`;
}
const asAwsError = (error) => {
  if (error instanceof AwsError) return error;
  console.error(error);
  return new AwsError(500, 'InternalError', 'The request processing has failed because of an unknown error, exception or failure.');
};

createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const requestId = randomUUID();
  const record = { at: new Date().toISOString(), tool: toolOf(request.headers['user-agent']), service: 'unknown', method: request.method, target: request.url ?? '/' };
  let status = 200;
  let text;
  let type = 'text/xml';
  try {
    record.service = verify(request, body);
    if (record.service === 'sqs') {
      type = 'application/x-amz-json-1.0';
      record.operation = String(request.headers['x-amz-target'] ?? '').split('.').at(-1);
      if (!sqs[record.operation]) throw new AwsError(400, 'InvalidAction', `The action ${record.operation} is not valid for this endpoint.`);
      text = JSON.stringify(await sqs[record.operation](JSON.parse(body.toString('utf8') || '{}')));
    } else {
      const form = readForm(body.toString('utf8'));
      record.operation = form.Action;
      record.version = form.Version;
      if (!Object.hasOwn(sns, form.Action ?? '')) throw new AwsError(400, 'InvalidAction', `The action ${form.Action} is not valid for this web service.`);
      text = answerXml(form.Action, sns[form.Action](form), requestId);
    }
  } catch (caught) {
    const error = asAwsError(caught);
    status = error.status;
    Object.assign(record, { error: error.code, message: error.message });
    text = type === 'text/xml' ? errorXml(error, requestId) : JSON.stringify({ __type: `com.amazonaws.sqs#${error.code}`, message: error.message });
  }
  Object.assign(record, { status, headers: Array.from({ length: request.rawHeaders.length / 2 }, (_, i) => [request.rawHeaders[2 * i], request.rawHeaders[2 * i + 1]]), body: body.toString('base64') });
  if (REQUESTS) appendFileSync(REQUESTS, `${JSON.stringify(record)}\n`);
  response.writeHead(status, { 'content-type': type, 'x-amzn-requestid': requestId, 'content-length': Buffer.byteLength(text), ...(type !== 'text/xml' && record.error ? { 'x-amzn-query-error': `${record.error === 'QueueDoesNotExist' ? 'AWS.SimpleQueueService.NonExistentQueue' : record.error};Sender` } : {}) });
  response.end(text);
}).listen(Number(PORT), '127.0.0.1', () => console.error(`the spike's SNS endpoint on ${BASE}`));

// What SNS serves without a signature: its certificate, and the links to confirm and to unsubscribe.
createTlsServer({ cert: CERTIFICATE, key: CERTIFICATE_KEY }, (request, response) => {
  const url = new URL(request.url ?? '/', TLS_BASE);
  if (url.pathname === CERTIFICATE_PATH) return response.writeHead(200, { 'content-type': 'application/x-x509-ca-cert' }).end(CERTIFICATE);
  const action = url.searchParams.get('Action');
  const requestId = randomUUID();
  try {
    if (!['ConfirmSubscription', 'Unsubscribe'].includes(action)) throw new AwsError(403, 'MissingAuthenticationToken', 'Request is missing Authentication Token');
    return response.writeHead(200, { 'content-type': 'text/xml' }).end(answerXml(action, sns[action](Object.fromEntries(url.searchParams)), requestId));
  } catch (caught) {
    const error = asAwsError(caught);
    return response.writeHead(error.status, { 'content-type': 'text/xml' }).end(errorXml(error, requestId));
  }
}).listen(Number(TLS_PORT), '127.0.0.1');
