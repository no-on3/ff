import { Injectable, Logger } from '@nestjs/common';
import { describeError } from '../common/describe-error';
import { NotificationRule, testEvent } from './bucket-notifications';

/** What a bucket's notifications send to a rule's destination: S3's event of an object, its records; or S3's test event, to a queue or a topic a configuration names. */
export interface BucketEvent {
  accountId: string;
  bucket: string;
  destination: Pick<NotificationRule, 'target' | 'arn'>;
  event: { Records: Array<Record<string, unknown>> } | ReturnType<typeof testEvent>;
}

/**
 * The events of customers' buckets, as the S3 front door sees them happen:
 * published here once the store answered, and delivered by whoever listens
 * (BucketEventDelivery), which writes a function's asynchronous calls, a
 * queue's messages and a topic's. A listener's failure is logged, and its
 * event is lost, as an event is when a backend stops before it is written.
 */
@Injectable()
export class BucketEvents {
  private readonly logger = new Logger(BucketEvents.name);
  private readonly listeners = new Set<(event: BucketEvent) => Promise<void>>();

  /** Hears every event published from now; the function returned stops it. */
  listen(listener: (event: BucketEvent) => Promise<void>): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Hands the event to each listener in turn, waiting for each. */
  async publish(event: BucketEvent): Promise<void> {
    for (const listener of this.listeners) {
      await listener(event).catch((error: unknown) =>
        this.logger.error(`An event of bucket ${event.bucket} was not delivered: ${describeError(error)}`),
      );
    }
  }
}
