import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { MinuteCounts } from '../common/minute-counts';
import { QueueRequestCount } from './queue-request-count.entity';
import { QueueUse } from './queue-use';

/**
 * Customers' queues' requests, a row for each queue and minute (MinuteCounts).
 * Each is counted in the minute it was answered, not the one it began in: a
 * long poll may wait 20 s.
 */
@Injectable()
export class QueueRequestCounts extends MinuteCounts<QueueRequestCount> {
  constructor(@InjectRepository(QueueRequestCount) counts: Repository<QueueRequestCount>) {
    super(counts, QueueRequestCount, { what: "queues' requests", key: ['queueId'], largest: ['sentMaxBytes'] });
  }

  /** What a request did to its queue, counted in this minute. */
  count(use: QueueUse): void {
    const sizes = use.sentSizes ?? [];
    this.add({
      queueId: use.queueId,
      accountId: use.accountId,
      name: use.queueName,
      requests: use.requests,
      sent: sizes.length,
      received: use.received ?? 0,
      deleted: use.deleted ?? 0,
      emptyReceives: use.emptyReceives ?? 0,
      sentBytes: BigInt(sizes.reduce((sum, size) => sum + size, 0)),
      sentMaxBytes: Math.max(0, ...sizes),
      repeated: use.repeated ?? 0,
    });
  }
}
