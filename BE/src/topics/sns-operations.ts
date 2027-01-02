import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuditAction, AuditService } from '../audit/audit.service';
import { QueryInput, QueryStructure } from '../common/query-protocol';
import { parseFunctionArn } from '../functions/arns';
import { webhookUrlProblem } from '../notifications/webhook-target';
import { PlanView } from '../plans/plan-limits';
import { billedRequests } from '../queues/queue-use';
import { isFifoName, parseQueueArn } from '../queues/sqs-attributes';
import { KeyReach, maySubscribeFunction, reachesQueue, reachesTopic, topicsListed } from '../storage/key-reach';
import { ResourceTagsService, taggedTopic } from '../tags/resource-tags.service';
import { CustomerTopics, ListedSubscription, Page } from './customer-topics';
import { SnsOperation } from './sns-api';
import {
  SubscriptionSettings,
  TOPIC_NAME,
  TopicSettings,
  changedSettings,
  changedSubscription,
  checkArn,
  checkProtocol,
  isFifoTopic,
  isLine,
  parseSubscriptionArn,
  parseTopicArn,
  subscriptionArn,
  subscriptionAttributes,
  subscriptionSettings,
  topicArn,
  topicAttributes,
  topicSettings,
} from './sns-attributes';
import { SnsError, authorizationError, invalidParameter, notFound, refusalOf, resourceNotFound } from './sns-error';
import { PublishedMessage, TopicPublisher } from './topic-publisher';
import { Publication, batchEntries, checkBatchSize, publicationOf } from './sns-messages';
import { labelOf, permissionOf, policyWith, policyWithout } from './topic-policy';
import { TopicRequestCounts } from './topic-request-counts.service';
import { SubscriptionProtocol, TopicSubscription } from './topic-subscription.entity';
import { Topic } from './topic.entity';

/** Who calls an operation: the account, its plan, and what the key the request is signed with may reach. */
export interface SnsCaller {
  accountId: string;
  readOnly: boolean;
  plan: PlanView;
  /** What the key names; none for FF's own API, whose caller acts for the whole account. */
  reach?: KeyReach;
  /** What the key used, by SNS's name for the operation: a topic, or '' for the account's; noted at the SNS endpoint alone. */
  used?: (operation: SnsOperation, topic: string) => void;
  /** The trace the request came with, which the messages it publishes keep. */
  trace?: string;
}

/** What a request did to the topic it named, as it is counted. */
interface Usage {
  topic?: Topic;
  /** What the messages it published hold together. */
  publishedBytes: number;
}

type Result = Promise<QueryStructure | undefined>;

/** The operations the links in a topic's messages ask for, which no key signs. */
export const LINK_OPERATIONS = ['ConfirmSubscription', 'Unsubscribe'] as const;
export type LinkOperation = (typeof LINK_OPERATIONS)[number];

/** The operations a read-only key may call, as IAM's read access level has them. */
const READ_OPERATIONS: ReadonlySet<SnsOperation> = new Set<SnsOperation>([
  'GetSubscriptionAttributes',
  'GetTopicAttributes',
  'ListSubscriptions',
  'ListSubscriptionsByTopic',
  'ListTagsForResource',
  'ListTopics',
]);

/** The operations that publish messages: they need the account's credit, as a message sent to a queue does. */
export const PUBLISHING_OPERATIONS: ReadonlySet<SnsOperation> = new Set<SnsOperation>(['Publish', 'PublishBatch']);

/** How many topics or subscriptions a list gives at once, SNS's. */
const PAGE = 100;

/** The most attributes a request sets: more than SNS has of a topic's and a subscription's together. */
const MAX_ATTRIBUTES = 50;

/** AWS's most tags on a resource, and so in a request. */
const MAX_TAGS = 50;

/** A list's token: where the next page begins, as the last one's last key. */
const tokenOf = (next: string | undefined): string | undefined => (next === undefined ? undefined : Buffer.from(next, 'utf8').toString('base64url'));

function after(input: QueryInput, form: RegExp): string | undefined {
  const token = input.text('NextToken');
  if (!token) return undefined;
  const key = Buffer.from(token, 'base64url').toString('utf8');
  if (!form.test(key)) throw invalidParameter('NextToken');
  return key;
}

const SUBSCRIPTION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The attribute a request sets; one without a value is set to nothing. */
const attributeOf = (input: QueryInput): Map<string, string> => new Map([[input.required('AttributeName'), input.text('AttributeValue') ?? '']]);

/** The tags a request gives, each key once. */
function tagsOf(input: QueryInput): Record<string, string> {
  const tags = input.list('Tags', MAX_TAGS).map((tag) => [tag.required('Key'), tag.required('Value')] as const);
  if (new Set(tags.map(([key]) => key)).size < tags.length) throw invalidParameter('Tags Reason: a key is given twice');
  return Object.fromEntries(tags);
}

/** The tags' refusal, a tag AWS wouldn't take or past 50, as SNS answers it. */
const asSns = <T>(work: Promise<T>): Promise<T> =>
  work.catch((error: unknown) => {
    throw error instanceof BadRequestException ? invalidParameter(`Tags Reason: ${error.message}`) : error;
  });

/** What SNS answers of a message published: its ID, and a FIFO topic's number for it. */
const answerOf = ({ messageId, sequenceNumber }: PublishedMessage): QueryStructure => ({ MessageId: messageId, SequenceNumber: sequenceNumber });

/** The settings as the audit log keeps them: the policy's document rather than its text. */
const auditedSettings = ({ policy, ...settings }: Partial<TopicSettings>): Record<string, unknown> => ({
  ...settings,
  ...(policy === undefined ? {} : { policy: policy === null ? null : (JSON.parse(policy) as unknown) }),
});

/**
 * Amazon SNS's operations on an account's topics (ADR 0021), the same whether
 * a request comes to the SNS endpoint or to FF's API: the caller's key reaches
 * the account's topics, or those it names, a read-only one only reading them;
 * another account's topic is one that doesn't exist. Each request that names a
 * topic of the account is counted, each 64 KB of the messages it publishes a
 * request.
 */
@Injectable()
export class SnsOperations {
  private readonly region: string;

  constructor(
    private readonly topics: CustomerTopics,
    private readonly publisher: TopicPublisher,
    private readonly tags: ResourceTagsService,
    private readonly audit: AuditService,
    private readonly counts: TopicRequestCounts,
    config: ConfigService,
  ) {
    this.region = config.getOrThrow<{ region: string }>('sns').region;
  }

  /** An operation's result; undefined for one that answers nothing. */
  async run(operation: SnsOperation, input: QueryInput, caller: SnsCaller): Result {
    if (caller.readOnly && !READ_OPERATIONS.has(operation)) throw authorizationError(`The access key is read-only: it can't call ${operation}.`);
    const usage: Usage = { publishedBytes: 0 };
    try {
      return await this.handlers[operation](input, caller, usage);
    } finally {
      // Each request that named a topic there, answered or refused, whichever way it came; a list of the account's names none.
      const { topic } = usage;
      caller.used?.(operation, topic?.name ?? '');
      if (topic) this.counts.count({ topic, requests: billedRequests(usage.publishedBytes) });
    }
  }

  /**
   * What the links in a topic's messages ask for, done for whoever follows
   * them, as SNS does: to unsubscribe, by the subscription's ID, drawn at
   * random and known to those who get its messages and to its account alone;
   * and to confirm, by the token that the address alone was given.
   */
  async byLink(operation: LinkOperation, input: QueryInput): Result {
    const usage: Usage = { publishedBytes: 0 };
    try {
      if (operation === 'ConfirmSubscription') return await this.confirm(input, null, usage);
      const topic = parseTopicArn(parseSubscriptionArn(input.required('SubscriptionArn'))?.topicArn ?? '');
      if (topic) await this.unsubscribe(input, { accountId: topic.accountId }, usage, true);
      return undefined;
    } finally {
      if (usage.topic) this.counts.count({ topic: usage.topic, requests: 1 });
    }
  }

  private readonly handlers: Record<SnsOperation, (input: QueryInput, caller: SnsCaller, usage: Usage) => Result> = {
    CreateTopic: (input, caller, usage) => this.createTopic(input, caller, usage),
    GetTopicAttributes: async (input, caller, usage) => {
      const topic = await this.topicOf(input, caller, usage);
      return { Attributes: topicAttributes(topic, this.region, await this.topics.subscriptionsOf(topic)) };
    },
    SetTopicAttributes: async (input, caller, usage) => {
      const topic = await this.topicOf(input, caller, usage);
      await this.setAttributes(topic, attributeOf(input), caller);
      return undefined;
    },
    // A topic that is there no more is deleted, as SNS answers.
    DeleteTopic: async (input, caller, usage) => {
      const topic = await this.topicOf(input, caller, usage).catch((error: unknown) => {
        if (refusalOf(error)?.code === 'NotFound') return null;
        throw error;
      });
      if (!topic) return undefined;
      await this.topics.delete(topic);
      await this.record(caller, 'topic.delete', topic.name);
      return undefined;
    },
    ListTopics: async (input, caller) => {
      const { entries, next } = await this.topics.list(caller.accountId, this.listed(caller), PAGE, after(input, TOPIC_NAME));
      return { Topics: entries.map((topic) => ({ TopicArn: this.arnOf(topic) })), NextToken: tokenOf(next) };
    },
    // Permissions are statements of the topic's policy, which FF keeps without effect.
    AddPermission: async (input, caller, usage) => {
      const topic = await this.topicOf(input, caller, usage);
      const permission = permissionOf(input, this.arnOf(topic));
      await this.topics.change(topic, ({ policy, accountId }) => ({ policy: policyWith(policy, permission, accountId) }));
      await this.record(caller, 'topic.add_permission', topic.name, { ...permission });
      return undefined;
    },
    RemovePermission: async (input, caller, usage) => {
      const topic = await this.topicOf(input, caller, usage);
      const label = labelOf(input);
      await this.topics.change(topic, ({ policy }) => ({ policy: policyWithout(policy, label) }));
      await this.record(caller, 'topic.remove_permission', topic.name, { label });
      return undefined;
    },
    Subscribe: (input, caller, usage) => this.subscribe(input, caller, usage),
    ConfirmSubscription: (input, caller, usage) => this.confirm(input, caller, usage),
    Unsubscribe: async (input, caller, usage) => {
      await this.unsubscribe(input, caller, usage);
      return undefined;
    },
    GetSubscriptionAttributes: async (input, caller, usage) => {
      const subscription = await this.subscriptionOf(input, caller, usage);
      return { Attributes: subscriptionAttributes(subscription, this.arnOf(subscription.topic)) };
    },
    SetSubscriptionAttributes: async (input, caller, usage) => {
      const subscription = await this.subscriptionOf(input, caller, usage);
      await this.setSubscriptionAttributes(subscription, attributeOf(input), caller);
      return undefined;
    },
    ListSubscriptions: async (input, caller) =>
      this.subscriptionsPage(await this.topics.listSubscriptions({ accountId: caller.accountId, topics: this.listed(caller) }, PAGE, after(input, SUBSCRIPTION_ID))),
    ListSubscriptionsByTopic: async (input, caller, usage) => {
      const topic = await this.topicOf(input, caller, usage);
      return this.subscriptionsPage(await this.topics.listSubscriptions({ topicId: topic.id }, PAGE, after(input, SUBSCRIPTION_ID)));
    },
    Publish: (input, caller, usage) => this.publish(input, caller, usage),
    PublishBatch: (input, caller, usage) => this.publishBatch(input, caller, usage),
    TagResource: async (input, caller, usage) => {
      const topic = await this.taggedTopicOf(input, caller, usage);
      await asSns(this.tags.tag(caller.accountId, taggedTopic(topic), tagsOf(input)));
      return {};
    },
    UntagResource: async (input, caller, usage) => {
      const topic = await this.taggedTopicOf(input, caller, usage);
      await this.tags.untag(caller.accountId, taggedTopic(topic), input.texts('TagKeys', MAX_TAGS));
      return {};
    },
    ListTagsForResource: async (input, caller, usage) => {
      const tags = await this.tags.of(taggedTopic(await this.taggedTopicOf(input, caller, usage)));
      return { Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })) };
    },
  };

  /** Sets attributes of a topic, all of them or, when one is refused, none. */
  async setAttributes(topic: Topic, attributes: ReadonlyMap<string, string>, caller: SnsCaller): Promise<void> {
    let settings: Partial<TopicSettings> = {};
    await this.topics.change(topic, (current) => (settings = changedSettings(current, attributes)));
    await this.record(caller, 'topic.update', topic.name, { attributes: auditedSettings(settings) });
  }

  /** Sets attributes of a subscription, all of them or none. */
  async setSubscriptionAttributes(subscription: ListedSubscription, attributes: ReadonlyMap<string, string>, caller: SnsCaller): Promise<void> {
    let settings: Partial<SubscriptionSettings> = {};
    await this.topics.changeSubscription(subscription, (current) => {
      settings = changedSubscription(current, attributes);
      this.checkDeadLetterQueue(settings, subscription.topic, subscription.endpoint, caller);
      return settings;
    });
    await this.record(caller, 'topic.update_subscription', subscription.topic.name, { protocol: subscription.protocol, endpoint: subscription.endpoint, attributes: settings });
  }

  /** A topic's ARN, as SNS's. */
  arnOf(topic: Pick<Topic, 'accountId' | 'name'>): string {
    return topicArn(this.region, topic.accountId, topic.name);
  }

  /** A change of a topic, in the audit log, whichever way it came. */
  private record(caller: Pick<SnsCaller, 'accountId'>, action: AuditAction, topic: string, details?: Record<string, unknown>): Promise<void> {
    return this.audit.record({ accountId: caller.accountId, action, resource: `topic:${topic}`, ...(details ? { details } : {}) });
  }

  /** The topics a list shows the caller: null for every one. */
  private listed(caller: SnsCaller): string[] | null {
    return caller.reach ? topicsListed(caller.reach) : null;
  }

  /** A topic the caller's key doesn't name, as IAM refuses one: before it is looked for, whether it is there or not. */
  private checkReach(caller: Pick<SnsCaller, 'accountId' | 'reach'>, name: string): void {
    if (caller.reach && !reachesTopic(caller.reach, name)) {
      throw authorizationError(`Access to the topic ${topicArn(this.region, caller.accountId, name)} is denied: the access key names what it reaches, and not this one.`);
    }
  }

  /** The caller's account's topic of that ARN; another account's, or another region's, doesn't exist for it. */
  private async named(arn: string, caller: SnsCaller, usage: Usage): Promise<Topic | null> {
    const named = parseTopicArn(arn);
    if (!named || named.accountId !== caller.accountId || named.region !== this.region) return null;
    this.checkReach(caller, named.name);
    const topic = await this.topics.find(caller.accountId, named.name);
    if (topic) usage.topic = topic;
    return topic;
  }

  /** The topic a request names, in TopicArn or in the parameter given. */
  private async topicOf(input: QueryInput, caller: SnsCaller, usage: Usage, parameter = 'TopicArn'): Promise<Topic> {
    const arn = input.required(parameter);
    checkArn(arn, parameter);
    const topic = await this.named(arn, caller, usage);
    if (!topic) throw notFound('Topic does not exist');
    return topic;
  }

  /** The topic the tags' operations name, which SNS has another error for. */
  private async taggedTopicOf(input: QueryInput, caller: SnsCaller, usage: Usage): Promise<Topic> {
    const arn = input.required('ResourceArn');
    checkArn(arn, 'ResourceArn');
    const topic = await this.named(arn, caller, usage);
    if (!topic) throw resourceNotFound('Resource does not exist');
    return topic;
  }

  /** The caller's account's subscription a request names, its topic one the key reaches; null when it is there no more. */
  private async findSubscription(input: QueryInput, caller: Pick<SnsCaller, 'accountId' | 'reach'>, usage: Usage): Promise<ListedSubscription | null> {
    const arn = input.required('SubscriptionArn');
    checkArn(arn, 'SubscriptionArn');
    const named = parseSubscriptionArn(arn);
    const topic = named ? parseTopicArn(named.topicArn) : undefined;
    if (!named || !topic || topic.accountId !== caller.accountId || topic.region !== this.region) return null;
    this.checkReach(caller, topic.name);
    const subscription = await this.topics.findSubscription(caller.accountId, named.id);
    if (!subscription || subscription.topic.name !== topic.name) return null;
    usage.topic = subscription.topic;
    return subscription;
  }

  /** Deletes the subscription a request names, or ends it as its link does; one that is there no more is deleted, as SNS answers. */
  private async unsubscribe(input: QueryInput, caller: Pick<SnsCaller, 'accountId' | 'reach'>, usage: Usage, byLink = false): Promise<void> {
    const subscription = await this.findSubscription(input, caller, usage);
    if (!subscription) return;
    if (byLink && subscription.authenticateOnUnsubscribe) throw authorizationError("The subscription was confirmed with AuthenticateOnUnsubscribe: one of the account's keys alone ends it.");
    if (!(await (byLink ? this.topics.unsubscribeByLink(subscription) : this.topics.unsubscribe(subscription)))) return;
    await this.record(caller, 'topic.unsubscribe', subscription.topic.name, { protocol: subscription.protocol, endpoint: subscription.endpoint });
  }

  /** Confirms the subscription that a token is of, whichever its topic's name is: asked by one of an account's keys, or by nobody FF knows. */
  private async confirm(input: QueryInput, caller: SnsCaller | null, usage: Usage): Result {
    const named = parseTopicArn(input.required('TopicArn'));
    if (!named || named.region !== this.region) throw invalidParameter('Topic');
    const token = input.required('Token');
    // What no token looks like is refused in words of its own, as SNS does.
    if (!/^[0-9a-f]+$/i.test(token)) throw new SnsError(400, 'InvalidParameter', 'Invalid token');
    if (caller) this.checkReach(caller, named.name);
    const answer = await this.topics.confirm(token, { account: caller?.accountId, authenticateOnUnsubscribe: input.text('AuthenticateOnUnsubscribe') === 'true' });
    if (!answer) throw invalidParameter('Token');
    const { subscription, confirmed } = answer;
    const { topic, protocol, endpoint } = subscription;
    // Another account's key may hold the token, and has no use of the topic's counted as its own.
    if (!caller || caller.accountId === topic.accountId) usage.topic = topic;
    if (confirmed) await this.record(topic, 'topic.confirm_subscription', topic.name, { protocol, endpoint });
    return { SubscriptionArn: this.subscriptionArnOf(topic, subscription) };
  }

  private async subscriptionOf(input: QueryInput, caller: SnsCaller, usage: Usage): Promise<ListedSubscription> {
    const subscription = await this.findSubscription(input, caller, usage);
    if (!subscription) throw notFound('Subscription does not exist');
    return subscription;
  }

  private subscriptionsPage({ entries, next }: Page<ListedSubscription>): QueryStructure {
    return {
      Subscriptions: entries.map((subscription) => ({
        SubscriptionArn: subscription.confirmedAt === null ? 'PendingConfirmation' : this.subscriptionArnOf(subscription.topic, subscription),
        Owner: subscription.accountId,
        Protocol: subscription.protocol,
        Endpoint: subscription.endpoint,
        TopicArn: this.arnOf(subscription.topic),
      })),
      NextToken: tokenOf(next),
    };
  }

  private subscriptionArnOf(topic: Topic, { id }: Pick<TopicSubscription, 'id'>): string {
    return subscriptionArn(this.arnOf(topic), id);
  }

  private async createTopic(input: QueryInput, caller: SnsCaller, usage: Usage): Result {
    const name = input.required('Name');
    const attributes = input.textMap('Attributes', MAX_ATTRIBUTES);
    const fifo = isFifoTopic(name, attributes);
    this.checkReach(caller, name);
    const settings = topicSettings(attributes, fifo);
    const tags = tagsOf(input);
    const { topic, created } = await asSns(this.topics.create(caller.accountId, name, settings, tags, caller.plan));
    usage.topic = topic;
    if (created) await this.record(caller, 'topic.create', name, { attributes: auditedSettings(settings), ...(Object.keys(tags).length > 0 ? { tags } : {}) });
    return { TopicArn: this.arnOf(topic) };
  }

  private async subscribe(input: QueryInput, caller: SnsCaller, usage: Usage): Result {
    const topic = await this.topicOf(input, caller, usage);
    const protocol = checkProtocol(input.required('Protocol'), topic);
    const endpoint = input.required('Endpoint');
    this.checkEndpoint(topic, protocol, endpoint, caller);
    const settings = subscriptionSettings(protocol, input.textMap('Attributes', MAX_ATTRIBUTES));
    this.checkDeadLetterQueue(settings, topic, endpoint, caller);
    const { subscription, created } = await this.topics.subscribe(topic, protocol, endpoint, settings, caller.plan);
    if (created) await this.record(caller, 'topic.subscribe', topic.name, { protocol, endpoint, attributes: settings });
    // One that waits has no ARN to show, as on SNS, but to who asks for it.
    const isShown = subscription.confirmedAt !== null || input.text('ReturnSubscriptionArn') === 'true';
    return { SubscriptionArn: isShown ? this.subscriptionArnOf(topic, subscription) : 'pending confirmation' };
  }

  /**
   * An address to subscribe: an https one, which FF posts to once it has
   * confirmed it. Or a queue or a function: the account's, a FIFO queue for a
   * FIFO topic alone, which the key reaches too, as what is published will be
   * written there, or call it. It may be made later, as on AWS.
   */
  private checkEndpoint(topic: Topic, protocol: SubscriptionProtocol, arn: string, { accountId, reach }: SnsCaller): void {
    if (protocol === 'https') {
      if (!/^https:\/\//i.test(arn)) throw invalidParameter('Endpoint must match the specified protocol');
      const problem = isLine(arn) ? webhookUrlProblem(arn) : 'it holds characters that no address has';
      if (problem) throw invalidParameter(`Endpoint Reason: ${problem.replace(/^webhookUrl/, 'it')}`);
      return;
    }
    const isQueue = protocol === 'sqs';
    const kind = isQueue ? 'queue' : 'function';
    const named = isQueue ? parseQueueArn(arn) : parseFunctionArn(arn);
    if (!named) throw invalidParameter(`${isQueue ? 'SQS' : 'Lambda'} endpoint ARN`);
    if (named.accountId !== accountId || named.region !== this.region) throw invalidParameter(`Endpoint Reason: the ${kind} must be the account's, in ${this.region}`);
    if (isQueue && isFifoName(named.name) && !topic.fifo) throw invalidParameter('Invalid parameter: Endpoint Reason: FIFO SQS Queues can not be subscribed to standard SNS topics');
    const mayReach = isQueue ? reachesQueue : maySubscribeFunction;
    if (reach && !mayReach(reach, named.name)) throw authorizationError(`Access to the ${kind} ${arn} is denied: the access key names what it reaches, and not this one.`);
  }

  /**
   * The dead-letter queue that settings name for a topic's subscription of
   * that endpoint: one of the account's, which the key reaches, as messages
   * will be written there. A standard topic's is a standard one; a FIFO
   * queue's, a FIFO one, as the order is to be found there again.
   */
  private checkDeadLetterQueue({ deadLetterQueueArn: arn }: Partial<SubscriptionSettings>, topic: Topic, endpoint: string, { accountId, reach }: SnsCaller): void {
    const named = arn ? parseQueueArn(arn) : undefined;
    if (!arn || !named) return;
    if (named.accountId !== accountId || named.region !== this.region) throw invalidParameter(`RedrivePolicy: the dead-letter queue must be the account's, in ${this.region}`);
    if (!topic.fifo && isFifoName(named.name)) throw invalidParameter("RedrivePolicy: a standard topic's dead-letter queue is a standard one");
    if (topic.fifo && isFifoName(endpoint) && !isFifoName(named.name)) throw invalidParameter('RedrivePolicy: must use a FIFO queue as DLQ for a FIFO Subscription to a FIFO Topic.');
    if (reach && !reachesQueue(reach, named.name)) throw authorizationError(`Access to the queue ${arn} is denied: the access key names what it reaches, and not this one.`);
  }

  private async publish(input: QueryInput, caller: SnsCaller, usage: Usage): Result {
    if (input.text('PhoneNumber') !== undefined) throw invalidParameter('PhoneNumber Reason: FF sends no text messages');
    const target = input.text('TopicArn') === undefined ? 'TargetArn' : 'TopicArn';
    if (input.text(target) === undefined) throw invalidParameter('TopicArn or TargetArn Reason: no value for required parameter');
    const topic = await this.topicOf(input, caller, usage, target);
    const publication = publicationOf(input, topic);
    const [published] = await this.send(topic, [publication], caller, usage);
    return answerOf(published);
  }

  /** A batch, each of its messages answered on its own: those SNS refuses, and the others, which are published together. */
  private async publishBatch(input: QueryInput, caller: SnsCaller, usage: Usage): Result {
    const topic = await this.topicOf(input, caller, usage);
    const accepted: Array<{ id: string; publication: Publication }> = [];
    const failed: QueryStructure[] = [];
    for (const { id, entry } of batchEntries(input)) {
      try {
        accepted.push({ id, publication: publicationOf(entry, topic) });
      } catch (error) {
        const refusal = refusalOf(error);
        if (!refusal) throw error;
        failed.push({ Id: id, Code: refusal.code, Message: refusal.message, SenderFault: refusal.fault === 'Sender' });
      }
    }
    const publications = accepted.map(({ publication }) => publication);
    checkBatchSize(publications, topic);
    const published = await this.send(topic, publications, caller, usage);
    return { Successful: accepted.map(({ id }, place) => ({ Id: id, ...answerOf(published[place]) })), Failed: failed };
  }

  private async send(topic: Topic, publications: Publication[], { plan, trace }: SnsCaller, usage: Usage): Promise<PublishedMessage[]> {
    const published = await this.publisher.publish(topic, publications, { plan, trace });
    usage.publishedBytes = publications.reduce((sum, { sizeBytes }) => sum + sizeBytes, 0);
    return published;
  }
}
