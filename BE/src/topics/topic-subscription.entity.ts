import { Check, Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { FILTER_SCOPES, FilterScope } from './filter-policy';
import { Topic } from './topic.entity';

/** Where a subscription's messages go: a queue of the account's, a function of its, or an address. */
export type SubscriptionProtocol = 'sqs' | 'lambda' | 'https';

/**
 * A subscription to a topic (ADR 0021): what gets the topic's messages, and
 * how. It names its queue or its function by ARN, as SNS's does, and stays
 * when that one is deleted: messages reach the next one of that name.
 */
@Entity('topic_subscriptions')
@Index(['topicId', 'protocol', 'endpoint'], { unique: true })
@Index(['accountId'])
@Check(`"protocol" IN ('sqs', 'lambda', 'https')`)
@Check(`"filter_policy_scope" IN ('MessageAttributes', 'MessageBody')`)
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

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
