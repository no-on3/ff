import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { isXmlText } from '../common/xml';
import { afterCommit } from '../database/after-commit';
import { MAX_ASYNC_INPUT_BYTES, eventExpiry, qualifierAttributes, topicAttributes } from '../functions/async-invoke';
import { newTraceId, traceAttributes, traceSystemAttributes } from '../functions/trace';
import { PlanView } from '../plans/plan-limits';
import { Outgoing } from '../queues/customer-messages';
import { CustomerQueues } from '../queues/customer-queues';
import { QueueRequestCounts } from '../queues/queue-request-counts.service';
import { KeptCall, QueueStore } from '../queues/queue-store';
import { billedRequests } from '../queues/queue-use';
import { Queue } from '../queues/queue.entity';
import { messageSize } from '../queues/sqs-messages';
import { subscriptionArn, topicArn } from './sns-attributes';
import { overLimit } from './sns-error';
import { Notification, NotificationEvent, Publication, textFor } from './sns-messages';
import { SigningKey, signatureOf } from './sns-signing';
import { SubscribedFunction, subscribedFunctions, subscribedQueues } from './topic-endpoints';
import { SubscriptionFilters } from './subscription-filters';
import { TopicRequestCounts } from './topic-request-counts.service';
import { TopicSigningKeys } from './topic-signing-keys.service';
import { TopicSubscription } from './topic-subscription.entity';
import { Topic } from './topic.entity';

/** A megabyte, as the plans count what messages hold. */
const MB = 1024 * 1024;

/** What a publish goes with: its account's plan, and the trace it came with, which its messages keep. */
export interface PublishContext {
  plan: PlanView;
  trace?: string;
  /** The transaction it is part of; one of its own without it. */
  manager?: EntityManager;
}

/** How a topic's messages say where they are from, when, and by whom they are signed. */
type MessageContext = Parameters<typeof Notification.of>[2];

/** A message published, in each of the shapes its subscribers get it in, each made once, when the first of them wants it. */
class Published {
  private whole?: Promise<Notification>;
  private forFunctions?: Promise<NotificationEvent>;
  private alone?: { sent: Pick<Outgoing, 'body' | 'sizeBytes'>; isSendable: boolean };

  constructor(
    readonly publication: Publication,
    private readonly context: MessageContext,
  ) {}

  /** In SNS's JSON, signed. */
  notification(): Promise<Notification> {
    return (this.whole ??= Notification.of(this.publication, textFor('sqs', this.publication), this.context));
  }

  /** SNS's event, signed. */
  event(): Promise<NotificationEvent> {
    return (this.forFunctions ??= NotificationEvent.of(this.publication, textFor('lambda', this.publication), this.context));
  }

  /** Its text, its attributes beside it; whether a queue takes them. */
  get raw(): { sent: Pick<Outgoing, 'body' | 'sizeBytes'>; isSendable: boolean } {
    const { attributes } = this.publication;
    const text = textFor('sqs', this.publication);
    return (this.alone ??= {
      sent: { body: text, sizeBytes: messageSize(text, attributes) },
      isSendable: [text, ...Object.values(attributes).map(({ StringValue }) => StringValue ?? '')].every(isXmlText),
    });
  }
}

/**
 * Publishes messages to a topic (ADR 0021): every delivery is a row written
 * before the publish answers, all of them in one transaction, so that a
 * message is with each of its subscribers, or the publish failed and it is
 * with none. A subscription gets the messages its filter policy wants; one
 * whose queue or function is gone fails alone; both are counted. Each message
 * in a queue is a request to that queue, as the one SNS makes to SQS; each to
 * a function is a call that doesn't wait, which its worker runs with the
 * function's own retries and destinations, as SNS calls Lambda.
 */
@Injectable()
export class TopicPublisher {
  private readonly base: string;
  private readonly region: string;

  constructor(
    private readonly dataSource: DataSource,
    private readonly queues: CustomerQueues,
    private readonly store: QueueStore,
    private readonly queueCounts: QueueRequestCounts,
    private readonly counts: TopicRequestCounts,
    private readonly signingKeys: TopicSigningKeys,
    config: ConfigService,
  ) {
    const sns = config.getOrThrow<{ base: string; region: string }>('sns');
    this.base = sns.base;
    this.region = sns.region;
  }

  async publish(topic: Topic, publications: Publication[], context: PublishContext): Promise<void> {
    if (publications.length === 0) return;
    // Before the transaction, whose connection a first key would wait for another one beside.
    const key = await this.signingKeys.current();
    const write = (manager: EntityManager) => this.write(topic, publications, key, context, manager);
    await (context.manager ? write(context.manager) : this.dataSource.transaction(write));
  }

  private async write(topic: Topic, publications: Publication[], key: SigningKey, { plan, trace }: PublishContext, manager: EntityManager): Promise<void> {
    const now = new Date();
    const arn = topicArn(this.region, topic.accountId, topic.name);
    const subscriptions = await manager.find(TopicSubscription, { where: { topicId: topic.id }, order: { id: 'ASC' } });
    const queues = await subscribedQueues(topic.accountId, subscriptions, manager);
    const functions = await subscribedFunctions(topic.accountId, subscriptions, manager);
    const context = {
      topicArn: arn,
      at: now,
      unsubscribeUrl: (subscription: string) => `${this.base}/?Action=Unsubscribe&SubscriptionArn=${subscription}`,
      sign: (fields: Parameters<typeof signatureOf>[0]) => signatureOf(fields, topic.signatureVersion ?? '1', key),
    };
    const published = publications.map((publication) => new Published(publication, context));
    const filters = new SubscriptionFilters();
    const sends: Array<{ queue: Queue; messages: Outgoing[] }> = [];
    const calls: KeptCall[] = [];
    for (const subscription of subscriptions) {
      const wanted = published.filter(({ publication }) => filters.want(subscription, publication));
      const queue = queues.get(subscription.endpoint);
      const called = functions.get(subscription.endpoint);
      if (queue) {
        const messages = (await Promise.all(wanted.map((one) => this.messageTo(subscription, queue, one, arn, trace)))).filter((message) => message !== null);
        if (messages.length > 0) sends.push({ queue, messages });
      }
      if (called) calls.push(...(await Promise.all(wanted.map((one) => this.callOf(subscription, called, one, arn, topic.name, trace)))).filter((call) => call !== null));
    }
    const queued = sends.reduce((sum, { messages }) => sum + messages.length, 0);
    await this.checkRoom(topic.accountId, plan, [...sends.flatMap(({ messages }) => messages.map(({ sizeBytes }) => sizeBytes)), ...calls.map(({ body }) => Buffer.byteLength(body))], manager);
    // The functions' first, then the queues': the order in which a call that ends hands its record on, so that neither waits for the other.
    await this.store.sendEvents(calls, eventExpiry(now), manager);
    await this.queues.sendToEach(sends, now, manager);
    afterCommit(manager, () => {
      for (const { queue, messages } of sends) {
        const sentSizes = messages.map(({ sizeBytes }) => sizeBytes);
        this.queueCounts.count({ queueId: queue.id, accountId: queue.accountId, queueName: queue.name, requests: sentSizes.reduce((sum, size) => sum + billedRequests(size), 0), sentSizes });
      }
      const delivered = queued + calls.length;
      const { filteredOut } = filters;
      const failed = publications.length * subscriptions.length - delivered - filteredOut;
      this.counts.count({ topic, publishedSizes: publications.map(({ sizeBytes }) => sizeBytes), delivered, failed, filteredOut });
    });
  }

  /**
   * The message a subscription's queue gets. The queue's own largest message
   * doesn't bound it, as on AWS; one with a character no queue takes goes to
   * none.
   */
  private async messageTo({ id, rawDelivery }: TopicSubscription, queue: Queue, one: Published, arn: string, trace: string | undefined): Promise<Outgoing | null> {
    const notification = rawDelivery ? null : await one.notification();
    if (!(notification ?? one.raw).isSendable) return null;
    const { attributes, messageGroupId } = one.publication;
    return {
      messageId: randomUUID(),
      ...(notification ? notification.for(subscriptionArn(arn, id)) : one.raw.sent),
      ...(messageGroupId === undefined ? {} : { messageGroupId }),
      meta: {
        senderId: arn,
        ...(rawDelivery && Object.keys(attributes).length > 0 ? { messageAttributes: attributes } : {}),
        ...(trace ? { systemAttributes: traceSystemAttributes(trace) } : {}),
      },
      delaySeconds: queue.delaySeconds,
    };
  }

  /** The call a subscription's function gets: SNS's event, in the trace the publish came with, else one of its own; null for an event larger than a call that doesn't wait takes. */
  private async callOf({ id }: TopicSubscription, { fn, qualifier }: SubscribedFunction, one: Published, arn: string, topic: string, trace: string | undefined): Promise<KeptCall | null> {
    const { body, sizeBytes } = (await one.event()).for(subscriptionArn(arn, id));
    if (sizeBytes > MAX_ASYNC_INPUT_BYTES) return null;
    return { fn, requestId: randomUUID(), body, attributes: { ...qualifierAttributes(qualifier), ...topicAttributes(topic), ...traceAttributes(trace ?? newTraceId()) } };
  }

  /** Whether the account's messages have room for these sizes together, within the plan's. */
  private async checkRoom(accountId: string, plan: PlanView, sizes: readonly number[], manager: EntityManager): Promise<void> {
    const bytes = sizes.reduce((sum, size) => sum + size, 0);
    const room = plan.limits.queueStorageMb;
    if (bytes > 0 && (await this.store.accountBytes(accountId, manager)) + bytes > room * MB) {
      throw overLimit(`The account's messages would hold more than the ${room} MB together of the ${plan.name} plan, its functions' asynchronous calls among them: publish again once some are deleted.`);
    }
  }
}
