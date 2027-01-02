import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager, IsNull, Not } from 'typeorm';
import { isXmlText } from '../common/xml';
import { afterCommit } from '../database/after-commit';
import { transactionPastDeadlocks } from '../database/deadlock';
import { MAX_ASYNC_INPUT_BYTES, eventExpiry, qualifierAttributes, topicAttributes } from '../functions/async-invoke';
import { newTraceId, traceAttributes, traceSystemAttributes } from '../functions/trace';
import { PlanView } from '../plans/plan-limits';
import { Outgoing } from '../queues/customer-messages';
import { KeptCall, QueueStore } from '../queues/queue-store';
import { Queue, QueueKind } from '../queues/queue.entity';
import { messageSize } from '../queues/sqs-messages';
import { subscriptionArn, topicArn } from './sns-attributes';
import { overLimit } from './sns-error';
import { Notification, NotificationEvent, Publication, textFor } from './sns-messages';
import { SigningKey, signatureOf } from './sns-signing';
import { DeliveryMeta } from './subscription-confirmations';
import { SubscriptionFilters } from './subscription-filters';
import { FifoTopics } from './fifo-topics';
import { SubscribedFunction, addressQueues, functionsNamed, queuesNamed } from './topic-endpoints';
import { TopicQueues, requestsOf } from './topic-queues';
import { TopicRequestCounts } from './topic-request-counts.service';
import { TopicSigningKeys } from './topic-signing-keys.service';
import { SubscriptionProtocol, TopicSubscription } from './topic-subscription.entity';
import { Topic } from './topic.entity';

/** A megabyte, as the plans count what messages hold. */
const MB = 1024 * 1024;

/** What a publish goes with: its account's plan, and the trace it came with, which its messages keep. */
export interface PublishContext {
  plan: PlanView;
  trace?: string;
}

/** A message published, as its publish answers: in a FIFO topic the first one's ID and number when it repeats it. */
export interface PublishedMessage {
  messageId: string;
  sequenceNumber?: string;
}

/** How a topic's messages say where they are from, when, and by whom they are signed. */
type MessageContext = Parameters<typeof Notification.of>[2];

/** A message published, in each of the shapes its subscribers get it in, each made once, when the first of them wants it. */
class Published {
  private readonly documents = new Map<string, Promise<Notification>>();
  private forFunctions?: Promise<NotificationEvent>;

  constructor(
    readonly publication: Publication,
    readonly context: MessageContext,
  ) {}

  /** In SNS's JSON, signed: as those who get it by this protocol read it, when it has a text for each. */
  notification(protocol: SubscriptionProtocol): Promise<Notification> {
    const text = textFor(protocol, this.publication);
    const made = this.documents.get(text) ?? Notification.of(this.publication, text, this.context);
    this.documents.set(text, made);
    return made;
  }

  /** SNS's event, signed. */
  event(): Promise<NotificationEvent> {
    return (this.forFunctions ??= NotificationEvent.of(this.publication, textFor('lambda', this.publication), this.context));
  }

  /** Its text, its attributes beside it; whether a queue takes them. */
  raw(protocol: SubscriptionProtocol): { sent: Pick<Outgoing, 'body' | 'sizeBytes'>; isSendable: boolean } {
    const { attributes } = this.publication;
    const text = textFor(protocol, this.publication);
    return {
      sent: { body: text, sizeBytes: messageSize(text, attributes) },
      isSendable: [text, ...Object.values(attributes).map(({ StringValue }) => StringValue ?? '')].every(isXmlText),
    };
  }
}

/** What a topic's subscriptions reach, as it is while a publish is written. */
interface Reached {
  queues: Map<string, Queue>;
  functions: Map<string, SubscribedFunction>;
  addresses: Map<string, Queue>;
}

/** What a publish writes, and what became of its messages, a message to a subscription one. */
class Deliveries {
  readonly sends = new Map<Queue, Outgoing[]>();
  readonly calls: KeptCall[] = [];
  readonly counts = { delivered: 0, failed: 0, filteredOut: 0, redriven: 0 };

  send(queue: Queue, message: Outgoing): void {
    const messages = this.sends.get(queue);
    if (messages) messages.push(message);
    else this.sends.set(queue, [message]);
  }

  /** The messages that wait for addresses: no queue's requests, they are the topic's. */
  get toAddresses(): Outgoing[] {
    return [...this.sends].flatMap(([{ kind }, messages]) => (kind === QueueKind.SUBSCRIPTION ? messages : []));
  }

  /** What each write holds. */
  get sizes(): number[] {
    return [...[...this.sends.values()].flatMap((messages) => messages.map(({ sizeBytes }) => sizeBytes)), ...this.calls.map(({ body }) => Buffer.byteLength(body))];
  }
}

/**
 * Publishes messages to a topic (ADR 0021): every delivery is a row written
 * before the publish answers, all of them in one transaction, so that a
 * message is with each of its subscribers, or the publish failed and it is
 * with none. A subscription gets the messages its filter policy wants; one
 * whose queue or function is gone fails alone, its message in its dead-letter
 * queue if it has one; all are counted. Each message in a queue is a request
 * to that queue, as the one SNS makes to SQS; each to a function is a call
 * that doesn't wait, which its worker runs with the function's own retries and
 * destinations, as SNS calls Lambda; each to an address waits in a queue of
 * the subscription's own, which a worker posts (AddressDeliveries). A FIFO
 * topic's messages are taken in first, in their groups' order, and one that
 * repeats another goes nowhere (FifoTopics).
 */
@Injectable()
export class TopicPublisher {
  private readonly base: string;
  private readonly region: string;

  constructor(
    private readonly dataSource: DataSource,
    private readonly topicQueues: TopicQueues,
    private readonly store: QueueStore,
    private readonly counts: TopicRequestCounts,
    private readonly signingKeys: TopicSigningKeys,
    private readonly fifo: FifoTopics,
    config: ConfigService,
  ) {
    const sns = config.getOrThrow<{ base: string; region: string }>('sns');
    this.base = sns.base;
    this.region = sns.region;
  }

  /** Answers what each message was published as, in the order given. */
  async publish(topic: Topic, publications: Publication[], context: PublishContext): Promise<PublishedMessage[]> {
    if (publications.length === 0) return [];
    return transactionPastDeadlocks(this.dataSource, await this.writer(topic, publications, context));
  }

  /** What publishes them in the transaction it is given, which waits for no other connection: a first key is read here. Refused, it has written nothing. */
  async writer(topic: Topic, publications: Publication[], context: PublishContext): Promise<(manager: EntityManager) => Promise<PublishedMessage[]>> {
    // A FIFO topic's messages are not signed, as SNS's.
    const key = topic.fifo ? null : await this.signingKeys.current();
    return async (manager) => {
      const now = new Date();
      if (!topic.fifo) {
        await this.write(topic, publications, key, now, context, manager);
        return publications;
      }
      const taken = await this.fifo.take(topic, publications, now, manager);
      const firsts = publications.map((publication, place) => ({ ...publication, sequenceNumber: taken[place].sequenceNumber })).filter((_, place) => !taken[place].repeated);
      if (firsts.length > 0) await this.write(topic, firsts, key, now, context, manager);
      return taken;
    };
  }

  private async write(topic: Topic, publications: Publication[], key: SigningKey | null, now: Date, { plan, trace }: PublishContext, manager: EntityManager): Promise<void> {
    const context = {
      topicArn: topicArn(this.region, topic.accountId, topic.name),
      at: now,
      unsubscribeUrl: (subscription: string) => `${this.base}/?Action=Unsubscribe&SubscriptionArn=${subscription}`,
      sign: async (fields: Parameters<typeof signatureOf>[0]) => (key ? signatureOf(fields, topic.signatureVersion ?? '1', key) : {}),
    };
    const published = publications.map((publication) => new Published(publication, context));
    // Those that wait for their address to confirm them get nothing, and count for nothing.
    const subscriptions = await manager.find(TopicSubscription, { where: { topicId: topic.id, confirmedAt: Not(IsNull()) }, order: { id: 'ASC' } });
    const reached = await this.reached(topic.accountId, subscriptions, manager);
    const filters = new SubscriptionFilters();
    const deliveries = new Deliveries();
    for (const subscription of subscriptions) {
      for (const one of published) {
        const verdict = filters.verdict(subscription, one.publication);
        if (verdict === 'unwanted') deliveries.counts.filteredOut += 1;
        else if (verdict !== 'wanted' || !(await this.deliver(subscription, one, reached, deliveries, topic, trace))) await this.fail(subscription, one, reached, deliveries, trace);
      }
    }
    await this.checkRoom(topic.accountId, plan, deliveries.sizes, manager);
    // The functions' first, then the queues': the order in which a call that ends hands its record on, so that neither waits for the other.
    await this.store.sendEvents(deliveries.calls, eventExpiry(now), manager);
    await this.topicQueues.send(deliveries.sends, now, manager);
    afterCommit(manager, () =>
      this.counts.count({ topic, requests: requestsOf(deliveries.toAddresses), publishedSizes: publications.map(({ sizeBytes }) => sizeBytes), ...deliveries.counts }),
    );
  }

  /** The queues, the functions and the addresses' queues the subscriptions name, their dead-letter queues among the first. */
  private async reached(accountId: string, subscriptions: readonly TopicSubscription[], manager: EntityManager): Promise<Reached> {
    const by = (protocol: SubscriptionProtocol) => subscriptions.filter((subscription) => subscription.protocol === protocol);
    const endpoints = (protocol: SubscriptionProtocol) => by(protocol).map(({ endpoint }) => endpoint);
    const deadLetterQueues = subscriptions.map(({ deadLetterQueueArn }) => deadLetterQueueArn).filter((arn) => arn !== null);
    return {
      queues: await queuesNamed(accountId, [...endpoints('sqs'), ...deadLetterQueues], manager),
      functions: await functionsNamed(accountId, endpoints('lambda'), manager),
      addresses: await addressQueues(by('https').map(({ id }) => id), manager),
    };
  }

  /** Adds the message to what is written for a subscription that wants it; false when it can't get it: what it names is gone, or doesn't take such a message. */
  private async deliver(subscription: TopicSubscription, one: Published, { queues, functions, addresses }: Reached, deliveries: Deliveries, topic: Topic, trace: string | undefined): Promise<boolean> {
    const { protocol, endpoint, id, rawDelivery } = subscription;
    if (protocol === 'lambda') {
      const called = functions.get(endpoint);
      const call = called ? await this.callOf(subscription, called, one, topic, trace) : null;
      if (call) deliveries.calls.push(call);
      if (call) deliveries.counts.delivered += 1;
      return call !== null;
    }
    const queue = protocol === 'sqs' ? queues.get(endpoint) : addresses.get(id);
    const message = queue ? await this.messageOf(subscription, one, queue, trace) : null;
    if (!queue || !message) return false;
    if (protocol === 'https') {
      // Delivered once its address has answered, which the worker sees and counts.
      const meta: DeliveryMeta = { ...message.meta, type: 'Notification', ...(rawDelivery ? { raw: true } : {}) };
      deliveries.send(queue, { ...message, messageId: one.publication.messageId, meta });
      return true;
    }
    deliveries.send(queue, { ...message, delaySeconds: queue.delaySeconds });
    deliveries.counts.delivered += 1;
    return true;
  }

  /** A message a subscription can't get, or whose filter can't say: counted, and in its dead-letter queue when it has one that takes it. */
  private async fail(subscription: TopicSubscription, one: Published, { queues }: Reached, deliveries: Deliveries, trace: string | undefined): Promise<void> {
    deliveries.counts.failed += 1;
    const queue = subscription.deadLetterQueueArn === null ? undefined : queues.get(subscription.deadLetterQueueArn);
    const message = queue ? await this.messageOf(subscription, one, queue, trace) : null;
    if (!queue || !message) return;
    deliveries.send(queue, { ...message, delaySeconds: queue.delaySeconds });
    deliveries.counts.redriven += 1;
  }

  /**
   * The message as the subscription has it, for a queue: SNS's JSON, or what
   * was published alone. The queue's own largest message doesn't bound it, as
   * on AWS; one with a character no queue takes goes to none. A FIFO topic's
   * group and deduplication ID go to a FIFO queue alone.
   */
  private async messageOf({ id, protocol, rawDelivery }: TopicSubscription, one: Published, queue: Queue, trace: string | undefined): Promise<Outgoing | null> {
    const notification = rawDelivery ? null : await one.notification(protocol);
    const raw = one.raw(protocol);
    if (!(notification ?? raw).isSendable) return null;
    const { attributes, messageGroupId, deduplicationId } = one.publication;
    const isGrouped = messageGroupId !== undefined && (queue.fifo || deduplicationId === undefined);
    const arn = one.context.topicArn;
    return {
      messageId: randomUUID(),
      ...(notification ? notification.for(subscriptionArn(arn, id)) : raw.sent),
      ...(isGrouped ? { messageGroupId, deduplicationId } : {}),
      meta: {
        senderId: arn,
        ...(rawDelivery && Object.keys(attributes).length > 0 ? { messageAttributes: attributes } : {}),
        ...(trace ? { systemAttributes: traceSystemAttributes(trace) } : {}),
      },
      delaySeconds: 0,
    };
  }

  /** The call a subscription's function gets: SNS's event, in the trace the publish came with, else one of its own; null for an event larger than a call that doesn't wait takes. */
  private async callOf({ id }: TopicSubscription, { fn, qualifier }: SubscribedFunction, one: Published, { name }: Topic, trace: string | undefined): Promise<KeptCall | null> {
    const { body, sizeBytes } = (await one.event()).for(subscriptionArn(one.context.topicArn, id));
    if (sizeBytes > MAX_ASYNC_INPUT_BYTES) return null;
    return { fn, requestId: randomUUID(), body, attributes: { ...qualifierAttributes(qualifier), ...topicAttributes(name), ...traceAttributes(trace ?? newTraceId()) } };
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
