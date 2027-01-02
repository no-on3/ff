import { Check, Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** SNS's two scopes of a deduplication ID in a FIFO topic. */
export const FIFO_SCOPES = ['Topic', 'MessageGroup'] as const;
export type FifoThroughputScope = (typeof FIFO_SCOPES)[number];

/**
 * A topic (ADR 0021): a topic of Amazon SNS's, which sends each message
 * published to it to every subscription it has. What is null is as SNS's when
 * no one set it: used with SNS's default, and not given back.
 */
@Entity('topics')
@Index(['accountId', 'name'], { unique: true })
@Check(`"signature_version" IN ('1', '2')`)
@Check(`"maximum_message_size" BETWEEN 1024 AND 1048576`)
@Check(`"fifo" = ("name" LIKE '%.fifo')`)
@Check(`"fifo_throughput_scope" IN ('Topic', 'MessageGroup')`)
export class Topic {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'char', length: 12 })
  accountId: string;

  @Column({ type: 'text' })
  name: string;

  /**
   * Whether it is a FIFO topic, its name ending with .fifo as on SNS: the
   * messages of a group are in one order in every queue subscribed, and one
   * published again within five minutes goes to none (FifoTopics). Set when it
   * is made.
   */
  @Column({ type: 'boolean', default: false })
  fifo: boolean;

  /** SNS's ContentBasedDeduplication, a FIFO topic's: a message published without a deduplication ID has its SHA-256 for one. */
  @Column({ type: 'boolean', default: false })
  contentBasedDeduplication: boolean;

  /** SNS's FifoThroughputScope, a FIFO topic's: whether a deduplication ID is the whole topic's or its group's; null: the topic's. */
  @Column({ type: 'text', nullable: true })
  fifoThroughputScope: FifoThroughputScope | null;

  /** SNS's DisplayName: the name mail and text messages show; given back. */
  @Column({ type: 'text', default: '' })
  displayName: string;

  /** SNS's SignatureVersion: how its messages are signed, 1 with SHA1, 2 with SHA256; null: 1. */
  @Column({ type: 'text', nullable: true })
  signatureVersion: '1' | '2' | null;

  /** SNS's MaximumMessageSize, in bytes: a message and its attributes together; null: 256 KiB. */
  @Column({ type: 'integer', nullable: true })
  maximumMessageSize: number | null;

  /** SNS's DeliveryPolicy, as SNS gives it back: how its messages to addresses are tried again, and how fast they go; null: SNS's own way. */
  @Column({ type: 'text', nullable: true })
  deliveryPolicy: string | null;

  /** SNS's Policy, as it was sent: kept and given back for the move to AWS, without effect; null: the one SNS gives every topic. */
  @Column({ type: 'text', nullable: true })
  policy: string | null;

  /** SNS's attributes with no effect here, by name, as they were sent: its delivery logs' roles and sample rates, and its tracing. */
  @Column({ type: 'jsonb', default: {} })
  kept: Record<string, string>;

  /** How many of its subscriptions were deleted, which SNS gives among its counts. */
  @Column({ type: 'integer', default: 0 })
  subscriptionsDeleted: number;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
