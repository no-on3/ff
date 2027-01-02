import { Check, Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { Function } from '../functions/entities/function.entity';
import { TopicSubscription } from '../topics/topic-subscription.entity';

/** What a queue holds: a customer's messages, as SQS's queues do; a function's own asynchronous calls waiting to run; or what waits to be posted to the address a topic's subscription names. */
export enum QueueKind {
  CUSTOMER = 'customer',
  FUNCTION = 'function',
  SUBSCRIPTION = 'subscription',
}

/** SQS's redrive policy: after `maxReceiveCount` receives, a message goes to the dead-letter queue its ARN names. */
export interface RedrivePolicy {
  deadLetterTargetArn: string;
  maxReceiveCount: number;
}

/** SQS's RedriveAllowPolicy: which queues may name this one as their dead-letter queue, every one, none, or those of these ARNs. */
export interface RedriveAllowPolicy {
  redrivePermission: 'allowAll' | 'denyAll' | 'byQueue';
  sourceQueueArns?: string[];
}

/**
 * A queue (ADR 0010). A customer's, of the kind `customer`, is a queue of
 * Amazon SQS's, standard or FIFO, with SQS's attributes and their defaults. A
 * function's own, of the kind `function`, keeps its asynchronous calls until
 * they run: made at its first, it goes with the function. A subscription's,
 * of the kind `subscription`, keeps what goes to its address until it is
 * delivered, and goes with the subscription. No customer lists either. A
 * queue's messages are in queue_messages.
 */
@Entity('queues')
@Index(['accountId', 'name'], { unique: true, where: `"kind" = 'customer'` })
@Index(['functionId'], { unique: true, where: `"kind" = 'function'` })
@Index(['subscriptionId'], { unique: true, where: `"kind" = 'subscription'` })
@Index(['accountId'])
@Check(`"kind" IN ('customer', 'function', 'subscription')`)
@Check(`("kind" = 'function') = ("function_id" IS NOT NULL)`)
@Check(`("kind" = 'subscription') = ("subscription_id" IS NOT NULL)`)
@Check(`"visibility_timeout" BETWEEN 0 AND 43200`)
@Check(`"message_retention_seconds" BETWEEN 60 AND 1209600`)
@Check(`"delay_seconds" BETWEEN 0 AND 900`)
@Check(`"maximum_message_size" BETWEEN 1024 AND 1048576`)
@Check(`"receive_wait_seconds" BETWEEN 0 AND 20`)
@Check(`"fifo" = ("name" LIKE '%.fifo')`)
@Check(`"deduplication_scope" IN ('queue', 'messageGroup')`)
@Check(`"fifo_throughput_limit" IN ('perQueue', 'perMessageGroupId')`)
export class Queue {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'char', length: 12 })
  accountId: string;

  /** A customer's name for it; a function's own, or a subscription's, is named after its ID. */
  @Column({ type: 'text' })
  name: string;

  @Column({ type: 'text' })
  kind: QueueKind;

  @Column({ type: 'uuid', nullable: true })
  functionId: string | null;

  @ManyToOne(() => Function, { onDelete: 'CASCADE', nullable: true })
  @JoinColumn({ name: 'function_id' })
  function?: Function;

  @Column({ type: 'uuid', nullable: true })
  subscriptionId: string | null;

  @ManyToOne(() => TopicSubscription, { onDelete: 'CASCADE', nullable: true })
  @JoinColumn({ name: 'subscription_id' })
  subscription?: TopicSubscription;

  /**
   * Whether it is a FIFO queue, its name ending with .fifo as on SQS: each
   * group of its messages received in the order it was sent, and a message
   * sent again within five minutes kept once (FifoStore). Set when it is made.
   */
  @Column({ type: 'boolean', default: false })
  fifo: boolean;

  /** SQS's ContentBasedDeduplication, a FIFO queue's: a message sent with no deduplication ID gets its body's SHA-256. */
  @Column({ type: 'boolean', default: false })
  contentBasedDeduplication: boolean;

  /** SQS's DeduplicationScope, a FIFO queue's: whether one deduplication ID in two groups is one message, or two. */
  @Column({ type: 'text', default: 'queue' })
  deduplicationScope: 'queue' | 'messageGroup';

  /** SQS's FifoThroughputLimit, a FIFO queue's: kept and given back, without effect, as FF's rate is the account's. */
  @Column({ type: 'text', default: 'perQueue' })
  fifoThroughputLimit: 'perQueue' | 'perMessageGroupId';

  /** SQS's VisibilityTimeout, in seconds: how long a message received is hidden from other consumers. */
  @Column({ type: 'integer', default: 30 })
  visibilityTimeout: number;

  /** SQS's MessageRetentionPeriod, in seconds: how long a message is kept, handled or not. */
  @Column({ type: 'integer', default: 345_600 })
  messageRetentionSeconds: number;

  /** SQS's DelaySeconds: how long a new message waits before it can be received. */
  @Column({ type: 'integer', default: 0 })
  delaySeconds: number;

  /** SQS's MaximumMessageSize, in bytes: a message's body and attributes together. */
  @Column({ type: 'integer', default: 1_048_576 })
  maximumMessageSize: number;

  /** SQS's ReceiveMessageWaitTimeSeconds: how long a receive that names none waits for a message. */
  @Column({ type: 'integer', default: 0 })
  receiveWaitSeconds: number;

  /** SQS's RedrivePolicy; null: a message is received as often as it comes back. */
  @Column({ type: 'jsonb', nullable: true })
  redrivePolicy: RedrivePolicy | null;

  /** SQS's RedriveAllowPolicy, checked when another queue's redrive policy names this one; null: none, and any may. */
  @Column({ type: 'jsonb', nullable: true })
  redriveAllowPolicy: RedriveAllowPolicy | null;

  /** SQS's Policy, as it was sent: kept and given back for the move to AWS, without effect; null: none. */
  @Column({ type: 'text', nullable: true })
  policy: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
