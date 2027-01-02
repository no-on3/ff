import { Check, Column, CreateDateColumn, DeleteDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { FILTER_SCOPES, FilterScope } from '../common/filter-policy';
import { Topic } from './topic.entity';

/** Where a subscription's messages go: a queue of the account's, a function of its, or an address. */
export type SubscriptionProtocol = 'sqs' | 'lambda' | 'https';

/**
 * A subscription to a topic (ADR 0021): what gets the topic's messages, and
 * how. It names its queue or its function by ARN, as SNS's does, and stays
 * when that one is deleted: messages reach the next one of that name. An
 * address's gets none until the address has confirmed it, with the token FF
 * posts there. Ended by the link in its messages, an address's is kept for as
 * long as a token lasts, out of every list, to be taken back with a new one.
 */
@Entity('topic_subscriptions')
@Index(['topicId', 'protocol', 'endpoint'], { unique: true, where: `"deleted_at" IS NULL` })
@Index(['confirmationToken'], { unique: true, where: `"confirmation_token" IS NOT NULL` })
@Index(['accountId'])
@Check(`"protocol" IN ('sqs', 'lambda', 'https')`)
@Check(`"filter_policy_scope" IN ('MessageAttributes', 'MessageBody')`)
@Check(`("confirmation_token" IS NULL) = ("confirmable_until" IS NULL)`)
export class TopicSubscription {
  /** The last part of its ARN, after its topic's. */
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  topicId: string;

  @ManyToOne(() => Topic, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'topic_id' })
  topic?: Topic;

  @Column({ type: 'char', length: 12 })
  accountId: string;

  @Column({ type: 'text' })
  protocol: SubscriptionProtocol;

  /** A queue's or a function's ARN, or an address. */
  @Column({ type: 'text' })
  endpoint: string;

  /** SNS's RawMessageDelivery: the message alone, as it was published, not SNS's JSON around it. */
  @Column({ type: 'boolean', default: false })
  rawDelivery: boolean;

  /** SNS's FilterPolicy, as it was sent: which messages it gets; null for every one. */
  @Column({ type: 'text', nullable: true })
  filterPolicy: string | null;

  /** What its filter policy reads, kept while it has none, as SNS keeps it. */
  @Column({ type: 'text', default: FILTER_SCOPES[0] })
  filterPolicyScope: FilterScope;

  /** SNS's DeliveryPolicy, an address's alone, as SNS gives it back: how its messages are tried again, and how fast they go; null: as its topic's. */
  @Column({ type: 'text', nullable: true })
  deliveryPolicy: string | null;

  /** The dead-letter queue its RedrivePolicy names, by its ARN: where a message goes that can't be delivered; null: nowhere. */
  @Column({ type: 'text', nullable: true })
  deadLetterQueueArn: string | null;

  /** When it was confirmed: an address's with its token, a queue's or a function's when it was made; null while it waits. */
  @Column({ type: 'timestamptz', nullable: true })
  confirmedAt: Date | null;

  /** SNS's ConfirmationWasAuthenticated: whether one of the account's keys signed for it, and not the link alone. */
  @Column({ type: 'boolean', default: true })
  confirmationAuthenticated: boolean;

  /** SNS's AuthenticateOnUnsubscribe, asked for when it was confirmed: the link in its messages doesn't end it. */
  @Column({ type: 'boolean', default: false })
  authenticateOnUnsubscribe: boolean;

  /** The SHA-256 of the token that confirms it, or takes it back once its link has ended it: the token itself is only in the message that holds it. */
  @Column({ type: 'text', nullable: true })
  confirmationToken: string | null;

  /** When its token ends, and with it a subscription that waits for it. */
  @Column({ type: 'timestamptz', nullable: true })
  confirmableUntil: Date | null;

  /** Up to when the messages sent to its address have used the rate its delivery policy gives it; null without one. */
  @Column({ type: 'timestamptz', nullable: true })
  pacedUntil: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  /** When the link in its messages ended it: every look for subscriptions passes over it, but the one by its token. */
  @DeleteDateColumn({ type: 'timestamptz' })
  deletedAt: Date | null;
}
