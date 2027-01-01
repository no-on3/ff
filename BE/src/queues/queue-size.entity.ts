import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { Queue } from './queue.entity';

/**
 * What a queue's messages hold together, in bytes, as the plan's limit counts
 * them: the sum of its rows here, sixteen at most. A trigger keeps them with
 * each statement that writes, moves or deletes messages, each connection to
 * the database adding to the row of its own number: writers to one queue at
 * once wait for each other only when they share one, where a single row would
 * have each wait for the one before to commit. One row alone means nothing: a
 * message may be added in one and taken off in another.
 */
@Entity('queue_sizes')
export class QueueSize {
  @PrimaryColumn({ type: 'uuid' })
  queueId: string;

  @ManyToOne(() => Queue, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'queue_id' })
  queue?: Queue;

  /** The writing connection's process number in PostgreSQL, modulo 16. */
  @PrimaryColumn({ type: 'smallint' })
  slot: number;

  @Column({ type: 'bigint' })
  sizeBytes: string;
}
