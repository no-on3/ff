import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Principal } from '../auth/principal';
import { CreditService } from '../billing/credit.service';
import { QueryInput, QueryStructure, QueryValue } from '../common/query-protocol';
import { PlansService } from '../plans/plans.service';
import { isFifoName } from '../queues/sqs-attributes';
import { MessageAttributeDto } from '../queues/dto/queue.dto';
import { StorageDirectory } from '../storage/storage-directory.service';
import { ResourceTagsService, taggedTopic } from '../tags/resource-tags.service';
import { CustomerTopics, ListedSubscription, Page, SubscriptionCounts } from './customer-topics';
import { CreateSubscriptionDto, CreateTopicDto, PublishMessageDto, PublishedMessageView, SubscriptionView, TopicView, UpdateSubscriptionDto, UpdateTopicDto } from './dto/topic.dto';
import { SnsOperation } from './sns-api';
import { DEFAULT_MESSAGE_BYTES, redrivePolicy, subscriptionArn } from './sns-attributes';
import { SnsError, refusalOf } from './sns-error';
import { SnsCaller, SnsOperations } from './sns-operations';
import { Topic } from './topic.entity';

/** How many a list reads at once, of those it gives whole. */
const PAGE = 1000;

/** A document as SNS's attribute holds one, its text; an empty one takes it off. */
const textOf = (document: Record<string, unknown> | null): string => (document === null ? '' : JSON.stringify(document));

/** A document as the API gives one. */
const documentOf = (text: string | null): Record<string, unknown> | null => (text === null ? null : (JSON.parse(text) as Record<string, unknown>));

/** The SNS attributes that the API's names set on a topic, each as SNS writes it, a string; null is the policy SNS gives every topic. */
function topicAttributesOf({ contentBasedDeduplication, fifoThroughputScope, displayName, signatureVersion, maximumMessageSize, deliveryPolicy, policy }: UpdateTopicDto): Map<string, string> {
  const attributes = new Map<string, string>();
  if (contentBasedDeduplication !== undefined) attributes.set('ContentBasedDeduplication', String(contentBasedDeduplication));
  if (fifoThroughputScope !== undefined) attributes.set('FifoThroughputScope', fifoThroughputScope);
  if (displayName !== undefined) attributes.set('DisplayName', displayName);
  if (signatureVersion !== undefined) attributes.set('SignatureVersion', signatureVersion);
  if (maximumMessageSize !== undefined) attributes.set('MaximumMessageSize', String(maximumMessageSize));
  if (deliveryPolicy !== undefined) attributes.set('DeliveryPolicy', textOf(deliveryPolicy));
  if (policy !== undefined) attributes.set('Policy', textOf(policy));
  return attributes;
}

/** The SNS attributes that the API's names set on a subscription. */
function subscriptionAttributesOf({ rawMessageDelivery, filterPolicy, filterPolicyScope, deliveryPolicy, deadLetterQueueArn }: UpdateSubscriptionDto): Map<string, string> {
  const attributes = new Map<string, string>();
  if (rawMessageDelivery !== undefined) attributes.set('RawMessageDelivery', String(rawMessageDelivery));
  if (filterPolicy !== undefined) attributes.set('FilterPolicy', textOf(filterPolicy));
  if (filterPolicyScope !== undefined) attributes.set('FilterPolicyScope', filterPolicyScope);
  if (deliveryPolicy !== undefined) attributes.set('DeliveryPolicy', textOf(deliveryPolicy));
  if (deadLetterQueueArn !== undefined) attributes.set('RedrivePolicy', deadLetterQueueArn === null ? '' : redrivePolicy(deadLetterQueueArn));
  return attributes;
}

/** A map as SNS's form writes one. */
const entries = (values: ReadonlyMap<string, string>): QueryValue => ({ entry: [...values].map(([key, value]) => ({ key, value })) });

/** Every page of a list, one after the other. */
async function whole<T>(page: (after?: string) => Promise<Page<T>>): Promise<T[]> {
  const all: T[] = [];
  let next: string | undefined;
  do {
    const read = await page(next);
    all.push(...read.entries);
    next = read.next;
  } while (next !== undefined);
  return all;
}

/** SNS's refusal as HTTP's. */
function asHttp(error: SnsError): HttpException | SnsError {
  if (error.status >= 500) return error;
  switch (error.code) {
    case 'NotFound':
      return new NotFoundException(error.message);
    case 'AuthorizationError':
      return new ForbiddenException(error.message);
    case 'OverLimit':
      return new HttpException({ statusCode: HttpStatus.TOO_MANY_REQUESTS, message: error.message }, HttpStatus.TOO_MANY_REQUESTS);
    default:
      return new BadRequestException(error.message);
  }
}

/**
 * Customers' topics in FF's API (ADR 0021), beside the SNS endpoint: what
 * changes a topic or publishes to it runs SNS's own operation, so that the API
 * and AWS's SDKs see the same topics the same way, with the caller's whole
 * account, as a user or an API key acts for it. SNS's errors come as HTTP's: a
 * topic that isn't there 404, a name taken 409, the plan's limits 400, no room
 * for the messages 429, a value refused 400. Making, subscribing and
 * publishing need the account's databases, buckets, queues and topics on, and
 * publishing its credit, as at the SNS endpoint; deleting goes on.
 */
@Injectable()
export class TopicsService {
  constructor(
    private readonly operations: SnsOperations,
    private readonly topics: CustomerTopics,
    private readonly plans: PlansService,
    private readonly credit: CreditService,
    private readonly directory: StorageDirectory,
    private readonly tags: ResourceTagsService,
  ) {}

  /** The account's topics, by name, each with its subscriptions counted. */
  async list(accountId: string): Promise<TopicView[]> {
    const [topics, counts] = await Promise.all([whole((after) => this.topics.list(accountId, null, PAGE, after)), this.topics.subscriptionCounts({ accountId })]);
    return topics.map((topic) => this.view(topic, counts.get(topic.id)));
  }

  /** A topic with its subscriptions counted, and its tags. */
  async get(accountId: string, name: string): Promise<TopicView> {
    const topic = await this.find(accountId, name);
    return { ...this.view(topic, await this.topics.subscriptionsOf(topic)), tags: await this.tags.of(taggedTopic(topic)) };
  }

  /** As SNS's CreateTopic, but for a name the account has already: 409, whatever its attributes. */
  async create(principal: Principal, dto: CreateTopicDto): Promise<TopicView> {
    await this.open(principal.accountId);
    if (await this.topics.find(principal.accountId, dto.name)) throw new ConflictException(`The account has a topic named "${dto.name}" already`);
    const tags = Object.entries(dto.tags ?? {}).map(([Key, Value]) => ({ Key, Value }));
    // A FIFO topic is asked for by its name alone.
    const attributes = new Map([...(isFifoName(dto.name) ? ([['FifoTopic', 'true']] as const) : []), ...topicAttributesOf(dto)]);
    await this.run('CreateTopic', { Name: dto.name, Attributes: entries(attributes), Tags: { member: tags } }, principal);
    return this.get(principal.accountId, dto.name);
  }

  /** As SNS's SetTopicAttributes, several at once: what is given changes, the rest stays; tags given replace the topic's. */
  async update(principal: Principal, name: string, dto: UpdateTopicDto): Promise<TopicView> {
    const topic = await this.find(principal.accountId, name);
    const attributes = topicAttributesOf(dto);
    if (attributes.size > 0) await this.answered(this.operations.setAttributes(topic, attributes, await this.caller(principal)));
    if (dto.tags !== undefined) await this.tags.replace(principal.accountId, taggedTopic(topic), dto.tags);
    return this.get(principal.accountId, name);
  }

  async remove(principal: Principal, name: string): Promise<void> {
    await this.run('DeleteTopic', { TopicArn: this.operations.arnOf(await this.find(principal.accountId, name)) }, principal);
  }

  /** As SNS's Publish: checked as there, the account's credit and the plan's room for messages among the checks. */
  async publish(principal: Principal, name: string, dto: PublishMessageDto): Promise<PublishedMessageView> {
    const topic = await this.find(principal.accountId, name);
    await this.open(principal.accountId);
    await this.credit.admit(principal.accountId);
    const attributes = Object.entries(dto.attributes ?? {}).map(([Name, value]: [string, MessageAttributeDto | null]) => ({
      Name,
      Value: { DataType: value?.dataType, StringValue: value?.stringValue, BinaryValue: value?.binaryValue },
    }));
    const published = await this.run(
      'Publish',
      {
        TopicArn: this.operations.arnOf(topic),
        Message: dto.message,
        Subject: dto.subject,
        MessageStructure: dto.messageStructure,
        MessageAttributes: { entry: attributes },
        MessageGroupId: dto.messageGroupId,
        MessageDeduplicationId: dto.deduplicationId,
      },
      principal,
    );
    const sequenceNumber = published?.SequenceNumber as string | undefined;
    return { messageId: published?.MessageId as string, ...(sequenceNumber === undefined ? {} : { sequenceNumber }) };
  }

  /** The topic's subscriptions. */
  async subscriptions(accountId: string, name: string): Promise<SubscriptionView[]> {
    const topic = await this.find(accountId, name);
    const subscriptions = await whole((after) => this.topics.listSubscriptions({ topicId: topic.id }, PAGE, after));
    return subscriptions.map((subscription) => this.subscriptionView(subscription));
  }

  /** As SNS's Subscribe, which answers the subscription there is when the topic has one of that endpoint, and refuses it with other attributes. */
  async subscribe(principal: Principal, name: string, dto: CreateSubscriptionDto): Promise<SubscriptionView> {
    const topic = await this.find(principal.accountId, name);
    await this.open(principal.accountId);
    const answer = await this.run(
      'Subscribe',
      { TopicArn: this.operations.arnOf(topic), Protocol: dto.protocol, Endpoint: dto.endpoint, Attributes: entries(subscriptionAttributesOf(dto)), ReturnSubscriptionArn: 'true' },
      principal,
    );
    const id = (answer?.SubscriptionArn as string).split(':').at(-1) as string;
    return this.subscription(principal.accountId, id);
  }

  async subscription(accountId: string, id: string): Promise<SubscriptionView> {
    return this.subscriptionView(await this.findSubscription(accountId, id));
  }

  /** As SNS's SetSubscriptionAttributes, several at once: what is given changes, the rest stays. */
  async updateSubscription(principal: Principal, id: string, dto: UpdateSubscriptionDto): Promise<SubscriptionView> {
    const subscription = await this.findSubscription(principal.accountId, id);
    const attributes = subscriptionAttributesOf(dto);
    if (attributes.size > 0) await this.answered(this.operations.setSubscriptionAttributes(subscription, attributes, await this.caller(principal)));
    return this.subscription(principal.accountId, id);
  }

  /** As SNS's Unsubscribe. */
  async unsubscribe(principal: Principal, id: string): Promise<void> {
    await this.run('Unsubscribe', { SubscriptionArn: this.subscriptionArnOf(await this.findSubscription(principal.accountId, id)) }, principal);
  }

  private async find(accountId: string, name: string): Promise<Topic> {
    const topic = await this.topics.find(accountId, name);
    if (!topic) throw new NotFoundException(`The account has no topic named "${name}"`);
    return topic;
  }

  private async findSubscription(accountId: string, id: string): Promise<ListedSubscription> {
    const subscription = await this.topics.findSubscription(accountId, id);
    if (!subscription) throw new NotFoundException('The account has no such subscription');
    return subscription;
  }

  /** None made, subscribed or published to while FF has the account's databases, buckets, queues and topics off. */
  private async open(accountId: string): Promise<void> {
    const account = await this.directory.account(accountId);
    if (account?.storageDisabledAt) throw new ForbiddenException(`FF turned this account's databases, buckets, queues and topics off: ${account.storageDisabledReason}`);
  }

  private async caller({ accountId }: Principal): Promise<SnsCaller> {
    return { accountId, readOnly: false, plan: await this.plans.forAccount(accountId) };
  }

  /** SNS's operation for the caller's account, as the API's caller. */
  private async run(operation: SnsOperation, input: { [name: string]: QueryValue }, principal: Principal): Promise<QueryStructure | undefined> {
    return this.answered(this.operations.run(operation, QueryInput.of(input), await this.caller(principal)));
  }

  private answered<T>(work: Promise<T>): Promise<T> {
    return work.catch((error: unknown) => {
      const refusal = refusalOf(error);
      throw refusal ? asHttp(refusal) : error;
    });
  }

  private subscriptionArnOf({ topic, id }: ListedSubscription): string {
    return subscriptionArn(this.operations.arnOf(topic), id);
  }

  private view(topic: Topic, { confirmed, pending }: SubscriptionCounts = { confirmed: 0, pending: 0 }): TopicView {
    return {
      name: topic.name,
      arn: this.operations.arnOf(topic),
      fifoTopic: topic.fifo,
      contentBasedDeduplication: topic.contentBasedDeduplication,
      fifoThroughputScope: topic.fifoThroughputScope ?? 'Topic',
      displayName: topic.displayName,
      signatureVersion: topic.signatureVersion ?? '1',
      maximumMessageSize: topic.maximumMessageSize ?? DEFAULT_MESSAGE_BYTES,
      deliveryPolicy: documentOf(topic.deliveryPolicy),
      policy: documentOf(topic.policy),
      subscriptions: { confirmed, pending, deleted: topic.subscriptionsDeleted },
      createdAt: topic.createdAt,
      updatedAt: topic.updatedAt,
    };
  }

  private subscriptionView(subscription: ListedSubscription): SubscriptionView {
    return {
      id: subscription.id,
      arn: this.subscriptionArnOf(subscription),
      topic: subscription.topic.name,
      protocol: subscription.protocol,
      endpoint: subscription.endpoint,
      rawMessageDelivery: subscription.rawDelivery,
      status: subscription.confirmedAt === null ? 'pending' : 'confirmed',
      filterPolicy: documentOf(subscription.filterPolicy),
      filterPolicyScope: subscription.filterPolicyScope,
      deliveryPolicy: documentOf(subscription.deliveryPolicy),
      deadLetterQueueArn: subscription.deadLetterQueueArn,
      createdAt: subscription.createdAt,
    };
  }
}
