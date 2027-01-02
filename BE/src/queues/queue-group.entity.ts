import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { Queue } from './queue.entity';

/**
 * A group of a FIFO queue that has messages (ADR 0021): one row, which every
 * sender and every receiver of the group locks first, so that one of them
 * at a time has the group. It holds one fact, when the group can next be
 * received, worked out again from its messages at each write; all else about
 * a group is read from them. FifoStore alone reads and writes it.
 */
@Entity('queue_groups')
@Index(['queueId', 'freeAt'])
export class QueueGroup {
  @PrimaryColumn({ type: 'uuid' })
  queueId: string;

  @ManyToOne(() => Queue, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'queue_id' })
  queue?: Queue;

  /** SQS's MessageGroupId. */
  @PrimaryColumn({ type: 'varchar', length: 128 })
  groupId: string;

  /** When the first of its messages that remain is visible. */
  @Column({ type: 'timestamptz' })
  freeAt: Date;
}
