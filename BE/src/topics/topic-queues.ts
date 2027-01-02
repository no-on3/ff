import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { afterCommit } from '../database/after-commit';
import { Outgoing } from '../queues/customer-messages';
import { CustomerQueues } from '../queues/customer-queues';
import { QueueRequestCounts } from '../queues/queue-request-counts.service';
import { billedRequests } from '../queues/queue-use';
import { Queue, QueueKind } from '../queues/queue.entity';

/** Messages to keep, by the queue each goes to. */
export type QueueSends = ReadonlyMap<Queue, Outgoing[]>;

/** What the messages are billed as, each 64 KB of each one a request. */
export const requestsOf = (messages: readonly Pick<Outgoing, 'sizeBytes'>[]): number => messages.reduce((sum, { sizeBytes }) => sum + billedRequests(sizeBytes), 0);

/**
 * Writes what a topic sends into queues (ADR 0021), in the transaction given:
 * the account's own, a subscription's or its dead-letter queue, where each
 * message is a request to that queue, as the one SNS makes to SQS, though a
 * FIFO queue that has it already keeps none; and those
 * where messages wait for an address, which no customer calls and whose
 * messages the topic counts.
 */
@Injectable()
export class TopicQueues {
  constructor(
    private readonly queues: CustomerQueues,
    private readonly counts: QueueRequestCounts,
  ) {}

  async send(sends: QueueSends, now: Date, manager: EntityManager): Promise<void> {
    const sent = await this.queues.sendToEach([...sends].map(([queue, messages]) => ({ queue, messages })), now, manager);
    afterCommit(manager, () => {
      for (const [place, [queue, messages]] of [...sends].entries()) {
        if (queue.kind !== QueueKind.CUSTOMER) continue;
        const sentSizes = messages.filter((_, n) => !sent[place][n].repeated).map(({ sizeBytes }) => sizeBytes);
        this.counts.count({ queueId: queue.id, accountId: queue.accountId, queueName: queue.name, requests: requestsOf(messages), sentSizes, repeated: messages.length - sentSizes.length });
      }
    });
  }
}
