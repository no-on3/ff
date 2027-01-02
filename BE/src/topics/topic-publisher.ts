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
import { Notification, NotificationEvent, Publication } from './sns-messages';
import { SigningKey, signatureOf } from './sns-signing';
import { SubscribedFunction, subscribedFunctions, subscribedQueues } from './topic-endpoints';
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

/**
 * A message published, as its subscribers get it: whole, in SNS's JSON,
 * signed, or SNS's event for a function, each null when no subscription needs
 * it; or raw, its text with its attributes.
 */
interface Published {
  publication: Publication;
  notification: Notification | null;
  event: NotificationEvent | null;
  raw: { sent: Pick<Outgoing, 'body' | 'sizeBytes'>; isSendable: boolean };
}

/**
 * Publishes messages to a topic (ADR 0021): every delivery is a row written
 * before the publish answers, all of them in one transaction, so that a
 * message is with each of its subscribers, or the publish failed and it is
 * with none. A subscription whose queue or function is gone fails alone, and
 * is counted. Each message in a queue is a request to that queue, as the one
 * SNS makes to SQS; each to a function is a call that doesn't wait, which its
 * worker runs with the function's own retries and destinations, as SNS calls
 * Lambda.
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
    const shapes = {
      notification: subscriptions.some(({ endpoint, rawDelivery }) => !rawDelivery && queues.has(endpoint)),
      event: functions.size > 0,
    };
    const published = await Promise.all(publications.map((publication) => this.published(publication, topic, shapes, key, arn, now)));
    const sends: Array<{ queue: Queue; messages: Outgoing[] }> = [];
    const calls: KeptCall[] = [];
    for (const subscription of subscriptions) {
      const queue = queues.get(subscription.endpoint);
      const called = functions.get(subscription.endpoint);
      const messages = queue ? published.flatMap((one) => this.messageTo(subscription, queue, one, arn, trace)) : [];
      if (queue && messages.length > 0) sends.push({ queue, messages });
      if (called) calls.push(...published.flatMap((one) => this.callOf(subscription, called, one, arn, topic.name, trace)));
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
      this.counts.count({ topic, publishedSizes: publications.map(({ sizeBytes }) => sizeBytes), delivered, failed: publications.length * subscriptions.length - delivered });
    });
  }

  /** A message as its subscribers get it, in the shapes they need, what doesn't change from one to the next made once. */
  private async published(publication: Publication, { signatureVersion }: Topic, shapes: { notification: boolean; event: boolean }, key: SigningKey, arn: string, now: Date): Promise<Published> {
    const { attributes, message, perProtocol } = publication;
    const text = perProtocol.sqs ?? message;
    const context = {
      topicArn: arn,
      at: now,
      unsubscribeUrl: (subscription: string) => `${this.base}/?Action=Unsubscribe&SubscriptionArn=${subscription}`,
      sign: (fields: Parameters<typeof signatureOf>[0]) => signatureOf(fields, signatureVersion ?? '1', key),
    };
    return {
      publication,
      notification: shapes.notification ? await Notification.of(publication, text, context) : null,
      event: shapes.event ? await NotificationEvent.of(publication, perProtocol.lambda ?? message, context) : null,
      raw: { sent: { body: text, sizeBytes: messageSize(text, attributes) }, isSendable: [text, ...Object.values(attributes).map(({ StringValue }) => StringValue ?? '')].every(isXmlText) },
    };
  }

  /**
   * The message a subscription's queue gets. The queue's own largest message
   * doesn't bound it, as on AWS; one with a character no queue takes goes to
   * none.
   */
  private messageTo({ id, rawDelivery }: TopicSubscription, queue: Queue, { publication, notification, raw }: Published, arn: string, trace: string | undefined): Outgoing[] {
    const sent = rawDelivery ? raw.isSendable && raw.sent : notification?.isSendable && notification.for(subscriptionArn(arn, id));
    if (!sent) return [];
    const { attributes, messageGroupId } = publication;
    return [
      {
        messageId: randomUUID(),
        ...sent,
        ...(messageGroupId === undefined ? {} : { messageGroupId }),
        meta: {
          senderId: arn,
          ...(rawDelivery && Object.keys(attributes).length > 0 ? { messageAttributes: attributes } : {}),
          ...(trace ? { systemAttributes: traceSystemAttributes(trace) } : {}),
        },
        delaySeconds: queue.delaySeconds,
      },
    ];
  }

  /** The call a subscription's function gets: SNS's event, in the trace the publish came with, else one of its own; none for an event larger than a call that doesn't wait takes. */
  private callOf({ id }: TopicSubscription, { fn, qualifier }: SubscribedFunction, { event }: Published, arn: string, topic: string, trace: string | undefined): KeptCall[] {
    const sent = event?.for(subscriptionArn(arn, id));
    if (!sent || sent.sizeBytes > MAX_ASYNC_INPUT_BYTES) return [];
    return [{ fn, requestId: randomUUID(), body: sent.body, attributes: { ...qualifierAttributes(qualifier), ...topicAttributes(topic), ...traceAttributes(trace ?? newTraceId()) } }];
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
