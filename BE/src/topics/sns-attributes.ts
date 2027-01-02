import { MAX_POLICY_BYTES, PolicyProblem, policyProblem, samePolicy } from '../common/access-policy';
import { isXmlText } from '../common/xml';
import { isFifoName, parseQueueArn } from '../queues/sqs-attributes';
import { DeliveryPolicyError, effectivePolicy, effectiveTopicPolicy, subscriptionDeliveryPolicy, topicDeliveryPolicy } from './delivery-policy';
import { FILTER_SCOPES, FilterPolicyError, filterOf } from '../common/filter-policy';
import { SubscriptionProtocol, TopicSubscription } from './topic-subscription.entity';
import { FIFO_SCOPES, Topic } from './topic.entity';
import { SnsError, invalidParameter } from './sns-error';

/** A topic's settings that SNS's attributes set, as a topic's row keeps them. */
export type TopicSettings = Pick<Topic, 'contentBasedDeduplication' | 'fifoThroughputScope' | 'displayName' | 'signatureVersion' | 'maximumMessageSize' | 'deliveryPolicy' | 'policy' | 'kept'>;

/** SNS's most for one message, its attributes included, when its topic says nothing: 256 KiB. */
export const DEFAULT_MESSAGE_BYTES = 262_144;
export const MIN_MESSAGE_BYTES = 1024;
export const MAX_MESSAGE_BYTES = 1_048_576;

/** A topic's name, SNS's rule: 1 to 256 letters, digits, hyphens or underscores, a FIFO topic's ending with .fifo, which is counted. */
const NAME = '(?:[A-Za-z0-9_-]{1,256}|[A-Za-z0-9_-]{1,251}\\.fifo)';
export const TOPIC_NAME = new RegExp(`^${NAME}$`);
const TOPIC_ARN = new RegExp(`^arn:aws:sns:([a-z]{2}(?:-[a-z]+)+-\\d+):(\\d{12}):(${NAME})$`);
const SUBSCRIPTION_ARN = new RegExp(`^(arn:aws:sns:[^:]+:\\d{12}:${NAME}):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$`);

/** A topic's ARN, as SNS's: in FF's region, under its account. */
export const topicArn = (region: string, accountId: string, name: string): string => `arn:aws:sns:${region}:${accountId}:${name}`;

/** A subscription's ARN, as SNS's: its topic's, and its ID. */
export const subscriptionArn = (topic: string, id: string): string => `${topic}:${id}`;

/** What a topic's ARN names; undefined for any other string. */
export function parseTopicArn(arn: string): { region: string; accountId: string; name: string } | undefined {
  const match = TOPIC_ARN.exec(arn);
  return match ? { region: match[1], accountId: match[2], name: match[3] } : undefined;
}

/** What a subscription's ARN names: its topic's ARN, and its ID; undefined for any other string. */
export function parseSubscriptionArn(arn: string): { topicArn: string; id: string } | undefined {
  const match = SUBSCRIPTION_ARN.exec(arn);
  return match ? { topicArn: match[1], id: match[2] } : undefined;
}

/** The parts SNS wants of any ARN before it looks at what it names. */
const ARN_ELEMENTS = 6;

/** A parameter that names a topic or a subscription, refused in SNS's words when it is no ARN at all. */
export function checkArn(arn: string, parameter: string): void {
  const elements = arn.split(':').length;
  if (elements < ARN_ELEMENTS) throw invalidParameter(`${parameter} Reason: An ARN must have at least ${ARN_ELEMENTS} elements, not ${elements}`);
}

/** SNS's delivery logs, one for each protocol: whose role writes them, of how many of the deliveries that worked, and of those that failed. */
const LOG_ATTRIBUTES = ['Application', 'Firehose', 'HTTP', 'Lambda', 'SQS'].flatMap((protocol) => [
  `${protocol}SuccessFeedbackRoleArn`,
  `${protocol}SuccessFeedbackSampleRate`,
  `${protocol}FailureFeedbackRoleArn`,
]);

/** The most characters of an attribute FF keeps without effect: AWS's longest role ARN. */
const MAX_KEPT = 2048;

const POLICY_PROBLEMS: Record<PolicyProblem, string> = {
  size: `it holds more than ${MAX_POLICY_BYTES} bytes`,
  json: 'it is not a JSON object',
  statement: 'it has no Statement',
};

/** SNS's attributes for what FF's topics don't do, and why; their empty value, which asks for nothing, is taken. */
const NOT_OFFERED: Record<string, string> = {
  KmsMasterKeyId: 'FF keeps no message longer than its delivery, and has no key of KMS',
  ArchivePolicy: 'FF keeps no archive of the messages published',
  DataProtectionPolicy: "FF doesn't search messages for personal data",
};

/** SNS's attributes of a FIFO topic alone, as it refuses each on another. */
const FIFO_ONLY: Record<string, string> = {
  ContentBasedDeduplication: 'Content-based deduplication can only be set for FIFO topics',
  FifoThroughputScope: 'FifoThroughputScope can only be set for FIFO topics',
};

/** Whether an answer can give the text back on a line of its own: no control character, and nothing XML can't hold. */
export const isLine = (text: string): boolean => isXmlText(text) && !/\p{Cc}/u.test(text);

const refused = (name: string, reason: string): SnsError => invalidParameter(`${name} Reason: ${reason}`);

/** Whether an attribute that is true or false is true. */
function isTrue(name: string, value: string): boolean {
  if (value !== 'true' && value !== 'false') throw refused(name, 'it is true or false');
  return value === 'true';
}

/** What one of SNS's attributes of a topic, a FIFO one or not, set to this text, changes of its settings; undefined for a name SNS has no such attribute of. */
function setting(name: string, value: string, fifo: boolean): Partial<TopicSettings> | undefined {
  if (name === 'DisplayName') {
    if (value.length > 100 || !isLine(value)) throw refused(name, 'it holds at most 100 characters, none of them a control character');
    return { displayName: value };
  }
  if (name === 'SignatureVersion') {
    if (value !== '1' && value !== '2') throw refused(name, 'it is 1 or 2');
    return { signatureVersion: value };
  }
  if (name === 'MaximumMessageSize') {
    const bytes = /^\d{1,7}$/.test(value) ? Number(value) : 0;
    if (bytes < MIN_MESSAGE_BYTES || bytes > MAX_MESSAGE_BYTES) throw refused(name, `it is a number of bytes, from ${MIN_MESSAGE_BYTES} to ${MAX_MESSAGE_BYTES}`);
    return { maximumMessageSize: bytes };
  }
  if (name === 'Policy') {
    const problem = value === '' ? undefined : policyProblem(value);
    if (problem) throw refused(name, POLICY_PROBLEMS[problem]);
    if (!isXmlText(value)) throw refused(name, 'it holds characters that no XML answer can give back');
    return { policy: value === '' ? null : value };
  }
  if (name === 'DeliveryPolicy') {
    try {
      return { deliveryPolicy: topicDeliveryPolicy(value) };
    } catch (error) {
      throw error instanceof DeliveryPolicyError ? invalidParameter(error.message) : error;
    }
  }
  if (name === 'TracingConfig') {
    if (value !== 'PassThrough') throw refused(name, 'FF traces no message of its own: it is PassThrough, and a message keeps the trace it came with');
    return { kept: { [name]: value } };
  }
  if (LOG_ATTRIBUTES.includes(name)) {
    if (name.endsWith('SampleRate') && !/^(\d{1,2}|100|)$/.test(value)) throw refused(name, 'it is a percentage, from 0 to 100');
    if (value.length > MAX_KEPT || !isLine(value)) throw refused(name, `it holds at most ${MAX_KEPT} characters, none of them a control character`);
    return { kept: { [name]: value } };
  }
  if (!fifo && Object.hasOwn(FIFO_ONLY, name)) throw invalidParameter(`Invalid parameter: ${FIFO_ONLY[name]}`);
  if (name === 'ContentBasedDeduplication') return { contentBasedDeduplication: isTrue(name, value) };
  if (name === 'FifoThroughputScope') {
    const scope = FIFO_SCOPES.find((one) => one === value);
    if (!scope) throw refused(name, `it is ${FIFO_SCOPES.join(' or ')}`);
    return { fifoThroughputScope: scope };
  }
  if (Object.hasOwn(NOT_OFFERED, name)) {
    if (value !== '' && value !== '{}') throw refused(name, NOT_OFFERED[name]);
    return {};
  }
  return undefined;
}

/** Whether CreateTopic asks for a FIFO topic: its name ends with .fifo and its FifoTopic is true, one never without the other. */
export function isFifoTopic(topic: string, attributes: ReadonlyMap<string, string>): boolean {
  const fifo = isTrue('FifoTopic', attributes.get('FifoTopic') ?? 'false');
  if (!TOPIC_NAME.test(topic) || isFifoName(topic) !== fifo) throw invalidParameter('Topic Name');
  return fifo;
}

/** The settings CreateTopic's Attributes give a topic, a FIFO one or not. */
export function topicSettings(attributes: ReadonlyMap<string, string>, fifo: boolean): Partial<TopicSettings> {
  let settings: Partial<TopicSettings> = {};
  for (const [name, value] of attributes) {
    if (name === 'FifoTopic') continue;
    const set = setting(name, value, fifo);
    if (!set) throw refused('Attributes', `Unknown attribute ${name.slice(0, 100)}`);
    settings = { ...settings, ...set, ...(set.kept ? { kept: { ...settings.kept, ...set.kept } } : {}) };
  }
  return settings;
}

/** The settings as SetTopicAttributes leaves them, these attributes changed; one kept without effect goes when it is set to nothing. */
export function changedSettings(topic: TopicSettings & Pick<Topic, 'fifo'>, attributes: ReadonlyMap<string, string>): Partial<TopicSettings> {
  let changed: Partial<TopicSettings> = {};
  for (const [name, value] of attributes) {
    const set = setting(name, value, topic.fifo);
    if (!set) throw invalidParameter('AttributeName');
    changed = { ...changed, ...set, ...(set.kept ? { kept: { ...(changed.kept ?? topic.kept), ...set.kept } } : {}) };
  }
  return changed.kept ? { ...changed, kept: Object.fromEntries(Object.entries(changed.kept).filter(([, kept]) => kept !== '')) } : changed;
}

/** Whether a topic has the values given, as SNS compares them when a topic of that name is made again. */
export function hasSettings(topic: TopicSettings, given: Partial<TopicSettings>): boolean {
  return (
    (given.contentBasedDeduplication === undefined || given.contentBasedDeduplication === topic.contentBasedDeduplication) &&
    (given.fifoThroughputScope === undefined || given.fifoThroughputScope === (topic.fifoThroughputScope ?? 'Topic')) &&
    (given.displayName === undefined || given.displayName === topic.displayName) &&
    (given.signatureVersion === undefined || given.signatureVersion === (topic.signatureVersion ?? '1')) &&
    (given.maximumMessageSize === undefined || given.maximumMessageSize === (topic.maximumMessageSize ?? DEFAULT_MESSAGE_BYTES)) &&
    (given.deliveryPolicy === undefined || samePolicy(given.deliveryPolicy, topic.deliveryPolicy)) &&
    (given.policy === undefined || samePolicy(given.policy, topic.policy)) &&
    Object.entries(given.kept ?? {}).every(([name, value]) => (topic.kept[name] ?? '') === value)
  );
}

/** The policy SNS gives a topic made without one: the account's own users may do all there is to do with it. */
export const defaultPolicy = (arn: string, accountId: string): string =>
  JSON.stringify({
    Version: '2008-10-17',
    Id: '__default_policy_ID',
    Statement: [
      {
        Sid: '__default_statement_ID',
        Effect: 'Allow',
        Principal: { AWS: '*' },
        Action: ['GetTopicAttributes', 'SetTopicAttributes', 'AddPermission', 'RemovePermission', 'DeleteTopic', 'Subscribe', 'ListSubscriptionsByTopic', 'Publish'].map((action) => `SNS:${action}`),
        Resource: arn,
        Condition: { StringEquals: { 'AWS:SourceOwner': accountId } },
      },
    ],
  });

/** GetTopicAttributes' answer: what was set, what SNS gives of every topic, and its subscriptions counted. */
export function topicAttributes(topic: Topic, region: string, subscriptions: { confirmed: number; pending: number }): Map<string, string> {
  const arn = topicArn(region, topic.accountId, topic.name);
  return new Map([
    ['TopicArn', arn],
    ['Owner', topic.accountId],
    ['DisplayName', topic.displayName],
    ['Policy', topic.policy ?? defaultPolicy(arn, topic.accountId)],
    ...(topic.deliveryPolicy === null ? [] : [['DeliveryPolicy', topic.deliveryPolicy] as const]),
    ['EffectiveDeliveryPolicy', JSON.stringify(effectiveTopicPolicy(topic.deliveryPolicy))],
    ['SubscriptionsConfirmed', String(subscriptions.confirmed)],
    ['SubscriptionsPending', String(subscriptions.pending)],
    ['SubscriptionsDeleted', String(topic.subscriptionsDeleted)],
    ...(topic.fifo ? ([['FifoTopic', 'true'], ['ContentBasedDeduplication', String(topic.contentBasedDeduplication)]] as const) : []),
    ...(topic.fifoThroughputScope === null ? [] : [['FifoThroughputScope', topic.fifoThroughputScope] as const]),
    ...(topic.signatureVersion === null ? [] : [['SignatureVersion', topic.signatureVersion] as const]),
    ...(topic.maximumMessageSize === null ? [] : [['MaximumMessageSize', String(topic.maximumMessageSize)] as const]),
    ...Object.entries(topic.kept),
  ]);
}

/** A subscription's settings that SNS's attributes set. */
export type SubscriptionSettings = Pick<TopicSubscription, 'rawDelivery' | 'filterPolicy' | 'filterPolicyScope' | 'deliveryPolicy' | 'deadLetterQueueArn'>;

/** SNS's attributes of a subscription for what FF's don't do, and why. */
const SUBSCRIPTION_NOT_OFFERED: Record<string, string> = {
  SubscriptionRoleArn: "it is for Firehose, which FF's topics don't send to",
  ReplayPolicy: 'FF keeps no archive of the messages published',
};

/** A refusal of an attribute, as SNS words it in one of the two operations that take a subscription's. */
type Refusal = (reason: string) => SnsError;
const atSubscribe: Refusal = (reason) => invalidParameter(`Attributes Reason: ${reason}`);

/** The dead-letter queue a RedrivePolicy names, by its ARN; null for an empty policy, which takes it off. It may be made later, as the queue a subscription is of. */
function deadLetterQueueOf(value: string, refusal: Refusal): string | null {
  if (value === '') return null;
  let policy: unknown;
  try {
    policy = JSON.parse(value);
  } catch {
    throw refusal('RedrivePolicy: failed to parse JSON.');
  }
  if (typeof policy !== 'object' || policy === null || Array.isArray(policy)) throw refusal('RedrivePolicy: failed to parse JSON.');
  const { deadLetterTargetArn: arn, ...others } = policy as Record<string, unknown>;
  const [unknown] = Object.keys(others);
  if (unknown !== undefined) throw refusal(`RedrivePolicy: Unexpected JSON member: ${unknown.slice(0, 100)}`);
  if (arn === undefined) return null;
  if (typeof arn !== 'string' || !parseQueueArn(arn)) throw refusal('RedrivePolicy: deadLetterTargetArn is an invalid arn');
  return arn;
}

/** What one of SNS's attributes of a subscription by this protocol, set to this text, changes of its settings; undefined for a name SNS has no such attribute of. */
function subscriptionSetting(protocol: SubscriptionProtocol, name: string, value: string, refusal: Refusal): Partial<SubscriptionSettings> | undefined {
  if (name === 'RawMessageDelivery') {
    if (value !== 'true' && value !== 'false') throw refusal(`RawMessageDelivery: Invalid value [${value.slice(0, 100)}]. Must be true or false.`);
    if (value === 'true' && protocol === 'lambda') throw refusal("RawMessageDelivery: a function gets SNS's event, never the message alone");
    return { rawDelivery: value === 'true' };
  }
  if (name === 'FilterPolicy') {
    if (!isXmlText(value)) throw refusal('FilterPolicy: it holds characters that no XML answer can give back');
    return { filterPolicy: value === '' ? null : value };
  }
  if (name === 'FilterPolicyScope') {
    const scope = FILTER_SCOPES.find((one) => one === value);
    if (!scope) throw refusal(`FilterPolicyScope: Invalid value [${value.slice(0, 100)}]. Please use either MessageBody or MessageAttributes`);
    return { filterPolicyScope: scope };
  }
  if (name === 'DeliveryPolicy') {
    if (value !== '' && protocol !== 'https') throw refusal('DeliveryPolicy: it says how an address is delivered to, and this subscription has none');
    // Read with the other settings, as what it may say depends on how the message goes.
    return { deliveryPolicy: value === '' ? null : value };
  }
  if (name === 'RedrivePolicy') return { deadLetterQueueArn: deadLetterQueueOf(value, refusal) };
  if (Object.hasOwn(SUBSCRIPTION_NOT_OFFERED, name)) {
    if (value !== '' && value !== '{}') throw refused(name, SUBSCRIPTION_NOT_OFFERED[name]);
    return {};
  }
  return undefined;
}

/** What a subscription has that its attributes are read with. */
type CurrentSubscription = Pick<TopicSubscription, 'protocol' | 'rawDelivery' | 'filterPolicy' | 'filterPolicyScope' | 'deliveryPolicy'>;
const UNSET: Omit<CurrentSubscription, 'protocol'> = { rawDelivery: false, filterPolicy: null, filterPolicyScope: 'MessageAttributes', deliveryPolicy: null };

/**
 * The settings these attributes set on a subscription that has `current`'s.
 * Two of them are read with another, whichever of the two changes: its filter
 * policy for its scope, where one that asks for nothing, `{}`, takes the
 * filter off; and its delivery policy for whether the message goes alone,
 * which has more content types.
 */
function settingsSet(
  current: CurrentSubscription,
  attributes: ReadonlyMap<string, string>,
  refusal: Refusal,
  unknown: (name: string) => SnsError,
): Partial<SubscriptionSettings> {
  const set: Partial<SubscriptionSettings> = {};
  for (const [name, value] of attributes) {
    const change = subscriptionSetting(current.protocol, name, value, refusal);
    if (!change) throw unknown(name);
    Object.assign(set, change);
  }
  const { rawDelivery, filterPolicy, filterPolicyScope, deliveryPolicy } = { ...current, ...set };
  try {
    if (deliveryPolicy !== null && (set.deliveryPolicy !== undefined || set.rawDelivery !== undefined)) set.deliveryPolicy = subscriptionDeliveryPolicy(deliveryPolicy, rawDelivery);
    if (filterPolicy !== null && !filterOf(filterPolicy, filterPolicyScope)) set.filterPolicy = null;
    return set;
  } catch (error) {
    throw error instanceof FilterPolicyError || error instanceof DeliveryPolicyError ? refusal(error.message) : error;
  }
}

/** The settings Subscribe's Attributes give a subscription by this protocol. */
export const subscriptionSettings = (protocol: SubscriptionProtocol, attributes: ReadonlyMap<string, string>): Partial<SubscriptionSettings> =>
  settingsSet({ protocol, ...UNSET }, attributes, atSubscribe, (name) => atSubscribe(`Unknown attribute ${name.slice(0, 100)}`));

/** The settings of a subscription that SetSubscriptionAttributes changes, these attributes set. */
export const changedSubscription = (current: TopicSubscription, attributes: ReadonlyMap<string, string>): Partial<SubscriptionSettings> =>
  settingsSet(current, attributes, invalidParameter, () => invalidParameter('AttributeName'));

/** Whether a subscription has the values given, as SNS compares them when it is made again. */
export const hasSubscriptionSettings = (subscription: SubscriptionSettings, given: Partial<SubscriptionSettings>): boolean =>
  (given.rawDelivery === undefined || given.rawDelivery === subscription.rawDelivery) &&
  (given.filterPolicy === undefined || samePolicy(given.filterPolicy, subscription.filterPolicy)) &&
  (given.filterPolicyScope === undefined || given.filterPolicyScope === subscription.filterPolicyScope) &&
  (given.deliveryPolicy === undefined || samePolicy(given.deliveryPolicy, subscription.deliveryPolicy)) &&
  (given.deadLetterQueueArn === undefined || given.deadLetterQueueArn === subscription.deadLetterQueueArn);

/** The policy that names a dead-letter queue, as SNS gives it back. */
export const redrivePolicy = (deadLetterTargetArn: string): string => JSON.stringify({ deadLetterTargetArn });

/** GetSubscriptionAttributes' answer. A queue or a function of the account's needs no confirmation, and is the account's own; the filter's scope is said with a filter alone, and how it is delivered to for an address alone. */
export const subscriptionAttributes = (subscription: TopicSubscription & { topic: Topic }, topic: string): Map<string, string> =>
  new Map([
    ['SubscriptionArn', subscriptionArn(topic, subscription.id)],
    ['TopicArn', topic],
    ['Protocol', subscription.protocol],
    ['Endpoint', subscription.endpoint],
    ['Owner', subscription.accountId],
    ['SubscriptionPrincipal', `arn:aws:iam::${subscription.accountId}:root`],
    ['RawMessageDelivery', String(subscription.rawDelivery)],
    ['PendingConfirmation', String(subscription.confirmedAt === null)],
    ['ConfirmationWasAuthenticated', String(subscription.confirmationAuthenticated)],
    ...(subscription.deliveryPolicy === null ? [] : [['DeliveryPolicy', subscription.deliveryPolicy] as const]),
    ...(subscription.protocol === 'https' ? [['EffectiveDeliveryPolicy', JSON.stringify(effectivePolicy(subscription.deliveryPolicy, subscription.topic.deliveryPolicy))] as const] : []),
    ...(subscription.deadLetterQueueArn === null ? [] : [['RedrivePolicy', redrivePolicy(subscription.deadLetterQueueArn)] as const]),
    ...(subscription.filterPolicy === null
      ? []
      : ([
          ['FilterPolicy', subscription.filterPolicy],
          ['FilterPolicyScope', subscription.filterPolicyScope],
        ] as const)),
  ]);

/** SNS's protocols that FF's topics don't send by, and why. */
const PROTOCOLS_NOT_OFFERED: Record<string, string> = {
  http: 'FF sends messages to https:// addresses alone, as they cross the internet',
  email: "FF's topics send no mail: subscribe a function that does",
  'email-json': "FF's topics send no mail: subscribe a function that does",
  sms: 'FF sends no text messages',
  application: "FF sends no notifications to phones' apps",
  firehose: 'FF has no Firehose',
};

/** Subscribe's Protocol, one FF's topics send by: a FIFO topic to queues alone, as SNS's. */
export function checkProtocol(protocol: string, { fifo }: Pick<Topic, 'fifo'>): SubscriptionProtocol {
  const offered = (['sqs', 'lambda', 'https'] as const).find((one) => one === protocol);
  if (fifo && offered && offered !== 'sqs') throw invalidParameter(`Invalid protocol type: ${protocol}`);
  if (offered) return offered;
  if (Object.hasOwn(PROTOCOLS_NOT_OFFERED, protocol)) throw refused('Protocol', PROTOCOLS_NOT_OFFERED[protocol]);
  throw invalidParameter(`Amazon SNS does not support this protocol string: ${protocol.slice(0, 100)}`);
}
