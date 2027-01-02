import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager, In } from 'typeorm';
import { isXmlText } from '../common/xml';
import { afterCommit } from '../database/after-commit';
import { traceSystemAttributes } from '../functions/trace';
import { PlanView } from '../plans/plan-limits';
import { Outgoing } from '../queues/customer-messages';
import { CustomerQueues } from '../queues/customer-queues';
import { QueueRequestCounts } from '../queues/queue-request-counts.service';
import { QueueStore } from '../queues/queue-store';
import { billedRequests } from '../queues/queue-use';
import { Queue, QueueKind } from '../queues/queue.entity';
import { parseQueueArn } from '../queues/sqs-attributes';
import { messageSize } from '../queues/sqs-messages';
import { subscriptionArn, topicArn } from './sns-attributes';
import { overLimit } from './sns-error';
import { Notification, Publication } from './sns-messages';
import { SigningKey, signatureOf } from './sns-signing';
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

/** A message published, as its queues get it: whole, in SNS's JSON, signed, which a topic whose every subscription is raw has no use for; or raw, its text with its attributes. */
interface Published {
  publication: Publication;
  notification: Notification | null;
  raw: { sent: Pick<Outgoing, 'body' | 'sizeBytes'>; isSendable: boolean };
}

/**
 * Publishes messages to a topic (ADR 0021): every delivery is a row written
 * before the publish answers, all of them in one transaction, so that a
 * message is with each of its subscribers, or the publish failed and it is
 * with none. A subscription whose queue is gone fails alone, and is counted.
 * Each message in a queue is a request to that queue, as the one SNS makes to
 * SQS.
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
    const whole = subscriptions.some(({ rawDelivery }) => !rawDelivery);
    const published = await Promise.all(publications.map((publication) => this.published(publication, topic, whole ? key : null, arn, now)));
    const queues = await this.queuesOf(topic.accountId, subscriptions, manager);
    const sends: Array<{ queue: Queue; messages: Outgoing[] }> = [];
    let failed = 0;
    for (const subscription of subscriptions) {
      const queue = queues.get(subscription.endpoint);
      const messages = queue ? published.flatMap((one) => this.messageTo(subscription, queue, one, arn, trace)) : [];
      failed += publications.length - messages.length;
      if (queue && messages.length > 0) sends.push({ queue, messages });
    }
    await this.checkRoom(topic.accountId, plan, sends, manager);
    await this.queues.sendToEach(sends, now, manager);
    afterCommit(manager, () => {
      for (const { queue, messages } of sends) {
        const sentSizes = messages.map(({ sizeBytes }) => sizeBytes);
        this.queueCounts.count({ queueId: queue.id, accountId: queue.accountId, queueName: queue.name, requests: sentSizes.reduce((sum, size) => sum + billedRequests(size), 0), sentSizes });
      }
      const delivered = sends.reduce((sum, { messages }) => sum + messages.length, 0);
      this.counts.count({ topic, publishedSizes: publications.map(({ sizeBytes }) => sizeBytes), delivered, failed });
    });
  }

  /**
   * The queues the subscriptions name, by their ARNs, those the account has
   * now: held until the publish ends, with the lock that writing a message
   * takes, so that none goes between this look and the write.
   */
  private async queuesOf(accountId: string, subscriptions: TopicSubscription[], manager: EntityManager): Promise<Map<string, Queue>> {
    const names = new Map(subscriptions.filter(({ protocol }) => protocol === 'sqs').map(({ endpoint }) => [parseQueueArn(endpoint)?.name ?? '', endpoint]));
    if (names.size === 0) return new Map();
    const queues = await manager.find(Queue, {
      where: { accountId, kind: QueueKind.CUSTOMER, name: In([...names.keys()]) },
      order: { id: 'ASC' },
      lock: { mode: 'for_key_share' },
    });
    return new Map(queues.map((queue) => [names.get(queue.name) as string, queue]));
  }

  /** A message as its queues get it, what doesn't change from one to the next made once. */
  private async published(publication: Publication, { signatureVersion }: Topic, key: SigningKey | null, arn: string, now: Date): Promise<Published> {
    const { attributes } = publication;
    const text = publication.perProtocol.sqs ?? publication.message;
    return {
      publication,
      notification:
        key &&
        (await Notification.of(publication, text, {
          topicArn: arn,
          at: now,
          unsubscribeUrl: (subscription) => `${this.base}/?Action=Unsubscribe&SubscriptionArn=${subscription}`,
          sign: (fields) => signatureOf(fields, signatureVersion ?? '1', key),
        })),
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

  /** Whether the account's messages have room for these, all of them, within the plan's. */
  private async checkRoom(accountId: string, plan: PlanView, sends: Array<{ messages: Outgoing[] }>, manager: EntityManager): Promise<void> {
    const bytes = sends.reduce((sum, { messages }) => messages.reduce((total, { sizeBytes }) => total + sizeBytes, sum), 0);
    const room = plan.limits.queueStorageMb;
    if (bytes > 0 && (await this.store.accountBytes(accountId, manager)) + bytes > room * MB) {
      throw overLimit(`The account's messages would hold more than the ${room} MB together of the ${plan.name} plan, its functions' asynchronous calls among them: publish again once some are deleted.`);
    }
  }
}
