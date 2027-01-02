import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { Topic } from './topic.entity';

/**
 * A deduplication ID a FIFO topic remembers, for five minutes from the first
 * message published with it: one published with it again answers the first
 * one's ID and number, and goes to no subscription.
 */
@Entity('topic_deduplications')
@Index(['endsAt'])
export class TopicDeduplication {
  @PrimaryColumn({ type: 'uuid' })
  topicId: string;

  @ManyToOne(() => Topic, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'topic_id' })
  topic?: Topic;

  /** The group whose ID it is, in a topic whose FifoThroughputScope is MessageGroup; else empty: the whole topic's. */
  @PrimaryColumn({ type: 'varchar', length: 128 })
  scope: string;

  @PrimaryColumn({ type: 'varchar', length: 128 })
  deduplicationId: string;

  @Column({ type: 'uuid' })
  messageId: string;

  @Column({ type: 'bigint' })
  sequenceNumber: string;

  @Column({ type: 'timestamptz' })
  endsAt: Date;
}
