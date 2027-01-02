import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import { bigintColumn } from '../database/bigint-column';

/**
 * A topic's requests in one minute, as one backend counted them: never a row
 * per request (ADR 0021). Written once, when the minute is over or the backend
 * stops, never changed (a trigger refuses UPDATE and DELETE), partitioned by
 * month on the minute, as the queues' are: topics' requests are billed from
 * these, and their metrics read them. No foreign key: a count outlives its
 * topic, its name with it.
 */
@Entity('topic_request_counts')
@Index(['accountId', 'minute'])
export class TopicRequestCount {
  @PrimaryColumn({ type: 'uuid' })
  topicId: string;

  /** The minute's start: the partition key, so part of the primary key. */
  @PrimaryColumn({ type: 'timestamptz' })
  minute: Date;

  /** The process that counted them. */
  @PrimaryColumn({ type: 'uuid' })
  writer: string;

  @Column({ type: 'char', length: 12 })
  accountId: string;

  /** The topic's name then, which the bill shows once it is deleted too. */
  @Column({ type: 'text' })
  name: string;

  /** Its requests as they are billed: each 64 KB of a request's messages one, one at least. */
  @Column({ type: 'int' })
  requests: number;

  /** Messages published (CloudWatch's NumberOfMessagesPublished), what they hold, and the largest (PublishSize's sum and maximum). */
  @Column({ type: 'int' })
  published: number;

  @Column({ type: 'bigint', transformer: bigintColumn })
  publishedBytes: bigint;

  @Column({ type: 'int' })
  publishedMaxBytes: number;

  /**
   * What became of them, a message to a subscription one: with its queue, its
   * function or its address, or not (NumberOfNotificationsDelivered,
   * NumberOfNotificationsFailed). Each try an address fails counts, as on SNS.
   */
  @Column({ type: 'int' })
  delivered: number;

  @Column({ type: 'int' })
  failed: number;

  /** Those a subscription's filter policy left out (NumberOfNotificationsFilteredOut). */
  @Column({ type: 'int', default: 0 })
  filteredOut: number;

  /** Those that failed for good and went to their subscription's dead-letter queue (NumberOfNotificationsRedrivenToDlq). */
  @Column({ type: 'int', default: 0 })
  redriven: number;
}
