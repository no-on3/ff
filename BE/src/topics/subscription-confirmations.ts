import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EntityManager } from 'typeorm';
import { MessageMeta } from '../queues/customer-messages';
import { CustomerQueues } from '../queues/customer-queues';
import { Queue, QueueKind } from '../queues/queue.entity';
import { NUMBER_ATTRIBUTES } from '../queues/sqs-attributes';
import { subscriptionArn, topicArn } from './sns-attributes';
import { SigningKey, signatureOf } from './sns-signing';
import { TopicSigningKeys } from './topic-signing-keys.service';
import { TopicSubscription } from './topic-subscription.entity';
import { Topic } from './topic.entity';

/** What a request to an address holds, by SNS's name for it, which a header of it says too. */
export type DeliveryType = 'Notification' | 'SubscriptionConfirmation' | 'UnsubscribeConfirmation';

/** What an address's queue keeps beside each body: what it is, and whether it is a message alone, without SNS's JSON around it. */
export interface DeliveryMeta extends MessageMeta {
  type: DeliveryType;
  raw?: true;
}

/** How long an address may take to confirm a subscription, or to take back one that its link ended: SNS's two days. */
const CONFIRMABLE_MS = 2 * 24 * 3600_000;

/** What FF keeps of a token: enough to know it again, and not to follow its link. */
export const tokenHash = (token: string): string => createHash('sha256').update(token).digest('hex');

/** What each asks of whoever reads it, in SNS's words. */
const ASKED: Record<Exclude<DeliveryType, 'Notification'>, (topic: string, subscription: string) => string> = {
  SubscriptionConfirmation: (topic) => `You have chosen to subscribe to the topic ${topic}.\nTo confirm the subscription, visit the SubscribeURL included in this message.`,
  UnsubscribeConfirmation: (_topic, subscription) =>
    `You have chosen to deactivate subscription ${subscription}.\nTo cancel this operation and restore the subscription, visit the SubscribeURL included in this message.`,
};

/**
 * Asks addresses whether they are to get a topic's messages (ADR 0021), as SNS
 * does: a request that holds a token, and the link that gives it back. Nobody
 * can have FF send messages to an address that doesn't answer for itself, and
 * whoever follows the link to unsubscribe can be undone by the address. Each
 * address has a queue of its own, where what goes to it waits: the worker
 * (AddressDeliveries) posts it, with the tries its delivery policy gives.
 */
@Injectable()
export class SubscriptionConfirmations {
  private readonly base: string;
  private readonly region: string;

  constructor(
    private readonly queues: CustomerQueues,
    private readonly signingKeys: TopicSigningKeys,
    config: ConfigService,
  ) {
    const sns = config.getOrThrow<{ base: string; region: string }>('sns');
    this.base = sns.base;
    this.region = sns.region;
  }

  /** The key that signs what is asked: got before the transaction that asks, which would hold its connection while a first key waits for another. */
  key(): Promise<SigningKey> {
    return this.signingKeys.current();
  }

  /** Gives the subscription a new token and sends it to its address, in place of all that waits for it; the token before it is no good any more. */
  async ask(manager: EntityManager, topic: Topic, subscription: Pick<TopicSubscription, 'id'>, type: keyof typeof ASKED, key: SigningKey, now: Date): Promise<void> {
    const queue = await this.queueOf(manager, topic.accountId, subscription.id);
    await manager.query('DELETE FROM "queue_messages" WHERE "queue_id" = $1', [queue.id]);
    const token = randomBytes(32).toString('hex');
    await manager.update(TopicSubscription, { id: subscription.id }, { confirmationToken: tokenHash(token), confirmableUntil: new Date(now.getTime() + CONFIRMABLE_MS) });
    const arn = topicArn(this.region, topic.accountId, topic.name);
    const messageId = randomUUID();
    const fields = {
      Type: type,
      MessageId: messageId,
      Token: token,
      TopicArn: arn,
      Message: ASKED[type](arn, subscriptionArn(arn, subscription.id)),
      SubscribeURL: `${this.base}/?Action=ConfirmSubscription&TopicArn=${arn}&Token=${token}`,
      Timestamp: now.toISOString(),
    };
    const body = JSON.stringify({ ...fields, ...(await signatureOf(fields, topic.signatureVersion ?? '1', key)) });
    const meta: DeliveryMeta = { type, senderId: arn };
    await this.queues.sendToEach([{ queue, messages: [{ messageId, body, meta, sizeBytes: Buffer.byteLength(body), delaySeconds: 0 }] }], now, manager);
  }

  /** The subscription's queue, made when it is first asked; what waits in it is kept as long as a queue may. */
  private async queueOf(manager: EntityManager, accountId: string, subscriptionId: string): Promise<Queue> {
    const queue = await manager.findOneBy(Queue, { subscriptionId, kind: QueueKind.SUBSCRIPTION });
    return queue ?? manager.save(Queue, manager.create(Queue, { accountId, name: subscriptionId, kind: QueueKind.SUBSCRIPTION, functionId: null, subscriptionId, messageRetentionSeconds: NUMBER_ATTRIBUTES.MessageRetentionPeriod.max }));
  }
}
