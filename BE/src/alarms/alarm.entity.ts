import { Check, Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { Account } from '../accounts/entities/account.entity';
import { Cache } from '../caches/cache.entity';
import { Database } from '../databases/database.entity';
import { Function } from '../functions/entities/function.entity';
import { Queue } from '../queues/queue.entity';
import { Bucket } from '../storage/bucket.entity';
import { Topic } from '../topics/topic.entity';
import type { AlarmState, Comparison, Evaluation, Metric, MissingData, Statistic } from './alarm-rules';

/** Who an alarm tells when its state changes: the owners' e-mail, each in their language, and signed webhooks. */
export interface AlarmActions {
  email: boolean;
  webhookUrls: string[];
}

/**
 * An alarm on a metric, as CloudWatch's: a function's, a database's, a
 * bucket's, a queue's, a cache's, or the account's when it names none;
 * evaluated every minute, telling its actions when it goes into ALARM and
 * when it leaves it. It goes with its function, database, bucket, queue or
 * cache. A function's may watch some of its calls, by what they named and
 * what ran them, as CloudWatch's Resource and ExecutedVersion dimensions.
 */
@Entity('alarms')
@Check(`"state" IN ('OK', 'ALARM', 'INSUFFICIENT_DATA')`)
@Check(`"treat_missing_data" IN ('missing', 'notBreaching', 'breaching', 'ignore')`)
@Check(`"period" IN (60, 300, 3600)`)
@Check(`"datapoints_to_alarm" BETWEEN 1 AND "evaluation_periods" AND "evaluation_periods" <= 60`)
export class Alarm {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'char', length: 12 })
  accountId: string;

  @ManyToOne(() => Account)
  @JoinColumn({ name: 'account_id' })
  account?: Account;

  /** null: the account's, all its functions together, or its money. */
  @Index()
  @Column({ type: 'uuid', nullable: true })
  functionId: string | null;

  @ManyToOne(() => Function, { onDelete: 'CASCADE', nullable: true })
  @JoinColumn({ name: 'function_id' })
  function?: Function;

  /** A customer's database, for DatabaseConnections and VolumeBytesUsed; null otherwise. */
  @Index()
  @Column({ type: 'uuid', nullable: true })
  databaseId: string | null;

  @ManyToOne(() => Database, { onDelete: 'CASCADE', nullable: true })
  @JoinColumn({ name: 'database_id' })
  database?: Database;

  /** A customer's bucket, for its storage and its requests; null otherwise. */
  @Index()
  @Column({ type: 'uuid', nullable: true })
  bucketId: string | null;

  @ManyToOne(() => Bucket, { onDelete: 'CASCADE', nullable: true })
  @JoinColumn({ name: 'bucket_id' })
  bucket?: Bucket;

  /** A customer's queue, for its messages and its requests; null otherwise. */
  @Index()
  @Column({ type: 'uuid', nullable: true })
  queueId: string | null;

  @ManyToOne(() => Queue, { onDelete: 'CASCADE', nullable: true })
  @JoinColumn({ name: 'queue_id' })
  queue?: Queue;

  /** A customer's cache, for its memory, connections, hits, misses and evictions; null otherwise. */
  @Index()
  @Column({ type: 'uuid', nullable: true })
  cacheId: string | null;

  @ManyToOne(() => Cache, { onDelete: 'CASCADE', nullable: true })
  @JoinColumn({ name: 'cache_id' })
  cache?: Cache;

  /** A customer's topic, for its messages and their deliveries; null otherwise. */
  @Index()
  @Column({ type: 'uuid', nullable: true })
  topicId: string | null;

  @ManyToOne(() => Topic, { onDelete: 'CASCADE', nullable: true })
  @JoinColumn({ name: 'topic_id' })
  topic?: Topic;

  /** The calls of its function it watches by what they named: an alias, a version, or $LATEST for those naming neither; null: all of them. */
  @Column({ type: 'varchar', length: 128, nullable: true })
  resource: string | null;

  /** The calls of its function it watches by what ran them: a version, or $LATEST; null: all of them. */
  @Column({ type: 'varchar', length: 10, nullable: true })
  executedVersion: string | null;

  @Column({ type: 'text' })
  name: string;

  @Column({ type: 'text' })
  metric: Metric;

  @Column({ type: 'text' })
  statistic: Statistic;

  /** Seconds per datapoint. */
  @Column({ type: 'int' })
  period: number;

  @Column({ type: 'text' })
  comparison: Comparison;

  @Column({ type: 'double precision' })
  threshold: number;

  /** N: the periods judged. */
  @Column({ type: 'int' })
  evaluationPeriods: number;

  /** M: how many of them must breach. */
  @Column({ type: 'int' })
  datapointsToAlarm: number;

  @Column({ type: 'text', default: 'missing' })
  treatMissingData: MissingData;

  @Column({ type: 'jsonb' })
  actions: AlarmActions;

  @Column({ type: 'text', default: 'INSUFFICIENT_DATA' })
  state: AlarmState;

  /** Why, in English, as CloudWatch's StateReason. */
  @Column({ type: 'text', nullable: true })
  stateReason: string | null;

  /** The evaluation's parts, which each language's e-mail is written from. */
  @Column({ type: 'jsonb', nullable: true })
  stateReasonData: Evaluation | null;

  @Column({ type: 'timestamptz', nullable: true })
  stateChangedAt: Date | null;

  /** The last evaluation; a backend takes the alarm again a minute after. */
  @Column({ type: 'timestamptz', nullable: true })
  evaluatedAt: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
