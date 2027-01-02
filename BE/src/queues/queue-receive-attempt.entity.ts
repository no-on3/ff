import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { Queue } from './queue.entity';

/** A message an attempt received, and the receive that gave it. */
export interface AttemptReceipt {
  id: string;
  receiveCount: number;
}

/**
 * A receive from a FIFO queue that named its attempt, SQS's
 * ReceiveRequestAttemptId, remembered for five minutes: asked again under that
 * ID, while its messages are as it left them, it answers them again.
 */
@Entity('queue_receive_attempts')
@Index(['endsAt'])
export class QueueReceiveAttempt {
  @PrimaryColumn({ type: 'uuid' })
  queueId: string;

  @ManyToOne(() => Queue, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'queue_id' })
  queue?: Queue;

  @PrimaryColumn({ type: 'varchar', length: 128 })
  attemptId: string;

  @Column({ type: 'jsonb' })
  receipts: AttemptReceipt[];

  /** When its messages are visible again, all at once: another time on one of them says that it was changed since. */
  @Column({ type: 'timestamptz' })
  hiddenUntil: Date;

  @Column({ type: 'timestamptz' })
  endsAt: Date;
}
