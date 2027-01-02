import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { Queue } from './queue.entity';

/**
 * A deduplication ID a FIFO queue remembers, for five minutes from the first
 * message sent with it, received and deleted meanwhile or not: a message sent
 * with it again answers the first one's ID and number, and is not kept.
 */
@Entity('queue_deduplications')
@Index(['endsAt'])
export class QueueDeduplication {
  @PrimaryColumn({ type: 'uuid' })
  queueId: string;

  @ManyToOne(() => Queue, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'queue_id' })
  queue?: Queue;

  /** The group whose ID it is, in a queue whose DeduplicationScope is messageGroup; else empty: the whole queue's. */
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
