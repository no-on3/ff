import type {
  AwsEndpoints,
  MessageAttribute,
  NewSubscription,
  PublishMessage,
  Queue,
  Subscription,
  SubscriptionAttributes,
  Topic,
  TopicAttributes,
  TopicMetrics,
} from '../services/api';
import { functionOfArn, nameOfArn } from './arns';
import { jsonObject, jsonText, policyFrom } from './json';
import { isFifoName } from './queues';

/** A topic's name, as the API takes it: SNS's rule, a FIFO topic's ending with .fifo. contract.test.ts checks it against the API's. */
export const TOPIC_NAME = /^(?:[A-Za-z0-9_-]{1,256}|[A-Za-z0-9_-]{1,251}\.fifo)$/;

/** Why the API would refuse the name, said before sending it; null when it would take it. */
export function topicNameProblem(name: string): string | null {
  if (name === '') return 'Give the topic a name';
  if (!TOPIC_NAME.test(name)) return "1 to 256 letters, digits, hyphens or underscores, as SNS names topics, a FIFO topic's ending with .fifo";
  return null;
}

/** The bounds of a topic's largest message, in bytes. */
export const LARGEST_MESSAGE = { min: 1024, max: 1_048_576 } as const;

/** A topic's subscriptions, in a few words: those that get its messages, and those that wait for their address. */
export function subscriptionsText({ confirmed, pending }: Topic['subscriptions']): string {
  const got = confirmed === 1 ? '1 subscription' : `${confirmed || 'No'} subscriptions`;
  return pending ? `${got}, ${pending} waiting to be confirmed` : got;
}

/** The topic's form: its attributes as typed, its two policies as JSON, '' for none. */
export interface TopicForm {
  displayName: string;
  signatureVersion: Topic['signatureVersion'];
  maximumMessageSize: string;
  /** A FIFO topic's two, which a standard topic's form neither shows nor sends. */
  contentBasedDeduplication: boolean;
  fifoThroughputScope: Topic['fifoThroughputScope'];
  deliveryPolicy: string;
  policy: string;
}

/** The form for a topic, as it is. */
export const topicForm = (topic: Topic): TopicForm => ({
  displayName: topic.displayName,
  signatureVersion: topic.signatureVersion,
  maximumMessageSize: String(topic.maximumMessageSize),
  contentBasedDeduplication: topic.contentBasedDeduplication,
  fifoThroughputScope: topic.fifoThroughputScope,
  deliveryPolicy: jsonText(topic.deliveryPolicy),
  policy: jsonText(topic.policy),
});

/** The body of PATCH /topics/:name, the attributes that changed alone; or what is wrong in the form. */
export function topicAttributesBody(form: TopicForm, topic: Topic): { body: TopicAttributes } | { problem: string } {
  const before = topicForm(topic);
  const body: TopicAttributes = {};
  if (form.displayName.length > 100) return { problem: 'Display name: 100 characters at most' };
  if (form.displayName !== before.displayName) body.displayName = form.displayName;
  if (form.signatureVersion !== before.signatureVersion) body.signatureVersion = form.signatureVersion;
  if (form.maximumMessageSize !== before.maximumMessageSize) {
    const bytes = Number(form.maximumMessageSize);
    if (form.maximumMessageSize.trim() === '' || !Number.isInteger(bytes) || bytes < LARGEST_MESSAGE.min || bytes > LARGEST_MESSAGE.max) {
      return { problem: `Largest message: a whole number of bytes, from ${LARGEST_MESSAGE.min} to ${LARGEST_MESSAGE.max}` };
    }
    body.maximumMessageSize = bytes;
  }
  if (topic.fifoTopic) {
    if (form.contentBasedDeduplication !== before.contentBasedDeduplication) body.contentBasedDeduplication = form.contentBasedDeduplication;
    if (form.fifoThroughputScope !== before.fifoThroughputScope) body.fifoThroughputScope = form.fifoThroughputScope;
  }
  if (form.deliveryPolicy !== before.deliveryPolicy) {
    const policy = jsonObject(form.deliveryPolicy);
    if (policy === undefined) return { problem: "Delivery policy: a JSON object, as SNS's; empty for SNS's own way" };
    body.deliveryPolicy = policy;
  }
  if (form.policy !== before.policy) {
    const policy = policyFrom(form.policy);
    if (policy === undefined) return { problem: "Policy: a JSON object with a Statement, as SNS's; empty for the one SNS gives every topic" };
    body.policy = policy;
  }
  return { body };
}

/** What may be subscribed, by SNS's protocols, as the form offers it: to a FIFO topic, queues alone. */
export const PROTOCOLS = [
  { value: 'sqs', label: 'A queue of the account', fifo: true },
  { value: 'lambda', label: 'A function of the account', fifo: false },
  { value: 'https', label: 'An HTTPS address', fifo: false },
] as const satisfies ReadonlyArray<{ value: Subscription['protocol']; label: string; fifo: boolean }>;

/** The queues a topic may have subscribed: any to a FIFO topic, standard ones alone to another, as on SNS. */
export const subscribable = (topic: Pick<Topic, 'fifoTopic'>, queues: Queue[]): Queue[] => queues.filter((queue) => topic.fifoTopic || !queue.fifoQueue);

/** The queues that may take what a subscription can't deliver: FIFO ones alone for a FIFO queue's, any for a standard queue's on a FIFO topic, else standard ones. */
export function deadLetterQueues(topic: Pick<Topic, 'fifoTopic'>, endpoint: string, queues: Queue[]): Queue[] {
  if (isFifoName(endpoint)) return queues.filter((queue) => queue.fifoQueue && queue.arn !== endpoint);
  return subscribable(topic, queues).filter((queue) => queue.arn !== endpoint);
}

/** What a subscription sends the messages to, in a few words, and its page in the console, none for a function, whose page goes by its ID, and for an address. */
export function endpointText({ protocol, endpoint }: Pick<Subscription, 'protocol' | 'endpoint'>): { kind: string; name: string; to?: string } {
  if (protocol === 'https') return { kind: 'The address', name: endpoint };
  const name = nameOfArn(endpoint);
  return protocol === 'sqs' ? { kind: 'The queue', name, to: `/queues/${name}` } : { kind: 'The function', name };
}

/** The name of the function a subscription calls; undefined for any other. */
export const functionOf = ({ endpoint }: Pick<Subscription, 'endpoint'>): string | undefined => functionOfArn(endpoint)?.name;

/** A subscription's form: what gets the messages, and how, its policies as JSON, '' for none. */
export interface SubscriptionForm {
  protocol: Subscription['protocol'];
  /** A queue's or a function's ARN, or an address. */
  endpoint: string;
  rawMessageDelivery: boolean;
  filterPolicy: string;
  filterPolicyScope: Subscription['filterPolicyScope'];
  /** An address's alone. */
  deliveryPolicy: string;
  /** '' for none. */
  deadLetterQueueArn: string;
}

/** The form of a new subscription: every message, to a queue, in SNS's JSON, as SNS makes one. */
export const NEW_SUBSCRIPTION: SubscriptionForm = {
  protocol: 'sqs',
  endpoint: '',
  rawMessageDelivery: false,
  filterPolicy: '',
  filterPolicyScope: 'MessageAttributes',
  deliveryPolicy: '',
  deadLetterQueueArn: '',
};

/** The form for a subscription, as it is. */
export const subscriptionForm = (subscription: Subscription): SubscriptionForm => ({
  protocol: subscription.protocol,
  endpoint: subscription.endpoint,
  rawMessageDelivery: subscription.rawMessageDelivery,
  filterPolicy: jsonText(subscription.filterPolicy),
  filterPolicyScope: subscription.filterPolicyScope,
  deliveryPolicy: jsonText(subscription.deliveryPolicy),
  deadLetterQueueArn: subscription.deadLetterQueueArn ?? '',
});

/** The attributes a form changes from what they were, a new subscription's from SNS's defaults; or what is wrong in it. */
export function subscriptionAttributes(form: SubscriptionForm, before: SubscriptionForm): { body: SubscriptionAttributes } | { problem: string } {
  const body: SubscriptionAttributes = {};
  // A function gets SNS's event always.
  if (form.protocol !== 'lambda' && form.rawMessageDelivery !== before.rawMessageDelivery) body.rawMessageDelivery = form.rawMessageDelivery;
  if (form.filterPolicy !== before.filterPolicy) {
    const policy = jsonObject(form.filterPolicy);
    if (policy === undefined) return { problem: 'Filter: a JSON object, such as {"city": ["Tunis", "Sfax"]}; empty for every message' };
    body.filterPolicy = policy;
  }
  if (form.filterPolicyScope !== before.filterPolicyScope) body.filterPolicyScope = form.filterPolicyScope;
  if (form.protocol === 'https' && form.deliveryPolicy !== before.deliveryPolicy) {
    const policy = jsonObject(form.deliveryPolicy);
    if (policy === undefined) return { problem: "Delivery policy: a JSON object, as SNS's; empty for the topic's" };
    body.deliveryPolicy = policy;
  }
  if (form.deadLetterQueueArn !== before.deadLetterQueueArn) body.deadLetterQueueArn = form.deadLetterQueueArn || null;
  return { body };
}

/** The body of POST /topics/:name/subscriptions; or what is wrong in the form. */
export function newSubscriptionBody(form: SubscriptionForm): { body: NewSubscription } | { problem: string } {
  const endpoint = form.endpoint.trim();
  if (endpoint === '') return { problem: { sqs: 'Choose the queue', lambda: 'Choose the function', https: 'Give the address' }[form.protocol] };
  if (form.protocol === 'https' && !endpoint.startsWith('https://')) return { problem: 'The address starts with https://: messages cross the internet' };
  const built = subscriptionAttributes(form, NEW_SUBSCRIPTION);
  return 'problem' in built ? built : { body: { protocol: form.protocol, endpoint, ...built.body } };
}

/** A message's attribute as SNS's: a text is a String, a number a Number, an array a String.Array; undefined for anything else. */
function messageAttribute(value: unknown): MessageAttribute | undefined {
  if (typeof value === 'string' && value !== '') return { dataType: 'String', stringValue: value };
  if (typeof value === 'number') return { dataType: 'Number', stringValue: String(value) };
  return Array.isArray(value) ? { dataType: 'String.Array', stringValue: JSON.stringify(value) } : undefined;
}

/** A message to publish, as typed: its attributes one JSON object of texts, numbers and arrays. */
export interface PublishForm {
  message: string;
  subject: string;
  attributes: string;
  group: string;
  deduplicationId: string;
}
export const NEW_MESSAGE: PublishForm = { message: '', subject: '', attributes: '', group: '', deduplicationId: '' };

/** The body of POST /topics/:name/publish; or what is wrong in the form. */
export function publishBody(form: PublishForm, topic: Pick<Topic, 'fifoTopic' | 'contentBasedDeduplication'>): { body: PublishMessage } | { problem: string } {
  if (form.message === '') return { problem: 'Write the message' };
  if (topic.fifoTopic && form.group === '') return { problem: "Give the message's group: a FIFO topic needs it" };
  if (topic.fifoTopic && !topic.contentBasedDeduplication && form.deduplicationId === '') return { problem: "Give the message's deduplication ID: the topic doesn't know a repeat by its text" };
  const given = jsonObject(form.attributes);
  const attributes = Object.entries(given ?? {}).map(([name, value]) => [name, messageAttribute(value)] as const);
  if (given === undefined || attributes.some(([, attribute]) => !attribute)) {
    return { problem: 'Attributes: a JSON object of texts, numbers or arrays, such as {"city": "Tunis", "price": 150}' };
  }
  return {
    body: {
      message: form.message,
      ...(form.subject && { subject: form.subject }),
      ...(attributes.length > 0 && { attributes: Object.fromEntries(attributes) as Record<string, MessageAttribute> }),
      ...(form.group && { messageGroupId: form.group }),
      ...(topic.fifoTopic && form.deduplicationId && { deduplicationId: form.deduplicationId }),
    },
  };
}

/** The AWS CLI's commands for the topic, with an access key in the environment and AWS_ENDPOINT_URL_SNS the endpoint. */
export function topicCommands(topic: Pick<Topic, 'arn' | 'fifoTopic'>, aws: Pick<AwsEndpoints, 'snsEndpoint' | 'region'>): string {
  const place = topic.fifoTopic ? ' --message-group-id customer-42 --message-deduplication-id order-1' : '';
  return [
    `export AWS_ENDPOINT_URL_SNS=${aws.snsEndpoint} AWS_REGION=${aws.region}`,
    `aws sns publish --topic-arn ${topic.arn} --message '{"hello": "world"}'${place}`,
    `aws sns list-subscriptions-by-topic --topic-arn ${topic.arn}`,
  ].join('\n');
}

/** One hour of a topic, as its page lists it: the messages published, and what became of their copies. */
export interface TopicHour {
  at: string;
  published: number;
  delivered: number;
  failed: number;
  filteredOut: number;
  redriven: number;
  /** The messages' mean size in bytes; null without one. */
  averageBytes: number | null;
}

/** The hours of a topic's metrics, a point an hour, newest first: those with a message published or a copy that ended; quiet ones left out. */
export function topicHours({ timestamps, metrics }: TopicMetrics): TopicHour[] {
  return timestamps
    .map((at, index) => ({
      at,
      published: metrics.NumberOfMessagesPublished.Sum[index],
      delivered: metrics.NumberOfNotificationsDelivered.Sum[index],
      failed: metrics.NumberOfNotificationsFailed.Sum[index],
      filteredOut: metrics.NumberOfNotificationsFilteredOut.Sum[index],
      redriven: metrics.NumberOfNotificationsRedrivenToDlq.Sum[index],
      averageBytes: metrics.PublishSize.Average[index],
    }))
    .filter((hour) => hour.published || hour.delivered || hour.failed || hour.filteredOut || hour.redriven)
    .reverse();
}

/** What a topic did over its hours, added up. */
export const topicTotals = (hours: TopicHour[]): Pick<TopicHour, 'published' | 'delivered' | 'failed'> =>
  hours.reduce((sum, hour) => ({ published: sum.published + hour.published, delivered: sum.delivered + hour.delivered, failed: sum.failed + hour.failed }), { published: 0, delivered: 0, failed: 0 });
