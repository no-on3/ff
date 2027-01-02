import { Check, Column, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { Queue } from './queue.entity';

/** How a move stands, by SQS's names. SQS's CANCELLING is none of FF's: a cancel waits for the batch under way, and the task has ended. */
export type MoveTaskStatus = 'RUNNING' | 'COMPLETED' | 'CANCELLED' | 'FAILED';

/** The most messages a second a move may be told to keep to, SQS's. */
export const MAX_MOVES_PER_SECOND = 500;

/**
 * A move of a dead-letter queue's messages back to the queues they came from,
 * or to one queue: SQS's message move task (ADR 0010). One backend works on it
 * at a time, holding it by a lease that each batch renews: a backend that
 * stops leaves it to another. It goes with its dead-letter queue.
 */
@Entity('queue_move_tasks')
@Index(['queueId'], { unique: true, where: `"status" = 'RUNNING'` })
@Index(['queueId', 'startedAt'])
@Check(`"status" IN ('RUNNING', 'COMPLETED', 'CANCELLED', 'FAILED')`)
@Check(`("status" = 'RUNNING') = ("ended_at" IS NULL)`)
@Check(`"max_per_second" BETWEEN 1 AND 500`)
export class QueueMoveTask {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** The dead-letter queue whose messages go. */
  @Column({ type: 'uuid' })
  queueId: string;

  @ManyToOne(() => Queue, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'queue_id' })
  queue?: Queue;

  /** The queue they go to, by its ARN; null: each to the queue it came from. */
  @Column({ type: 'varchar', length: 160, nullable: true })
  destinationArn: string | null;

  /** The queues they may go to, those the access key that started the move names; null: any of the account. */
  @Column({ type: 'text', array: true, nullable: true })
  reach: string[] | null;

  /** The most messages it moves in a second; null: as fast as its batches go. */
  @Column({ type: 'int', nullable: true })
  maxPerSecond: number | null;

  @Column({ type: 'text', default: 'RUNNING' })
  status: MoveTaskStatus;

  /** The messages the queue held when it started, and those it moved since. */
  @Column({ type: 'int' })
  toMove: number;

  @Column({ type: 'int', default: 0 })
  moved: number;

  /** Why it failed, by SQS's name for the reason. */
  @Column({ type: 'text', nullable: true })
  failureReason: string | null;

  @Column({ type: 'timestamptz' })
  startedAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  endedAt: Date | null;

  /** The backend's process that works on it, until when: then another may take it. */
  @Column({ type: 'uuid', nullable: true })
  holder: string | null;

  @Column({ type: 'timestamptz' })
  heldUntil: Date;
}
