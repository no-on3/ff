import { Injectable } from '@nestjs/common';
import { parseFunctionArn } from '../functions/arns';
import { CustomerQueues } from '../queues/customer-queues';
import { QueueMoveTasks } from '../queues/queue-move-tasks';
import { parseQueueArn } from '../queues/sqs-attributes';
import { CustomerTopics } from '../topics/customer-topics';
import { TopicSubscription } from '../topics/topic-subscription.entity';
import { AdminQueueView, AdminTopicView } from './admin-accounts.dto';

const queueNamed = (arn: string | null | undefined): string | null => (arn ? (parseQueueArn(arn)?.name ?? null) : null);

/**
 * What a subscription sends to, as an operator reads it: a queue or a function
 * by its name; an address by its scheme and host alone, as the rest of it may
 * hold what lets someone in.
 */
function endpointShown({ protocol, endpoint }: Pick<TopicSubscription, 'protocol' | 'endpoint'>): string {
  if (protocol === 'https') return new URL(endpoint).origin;
  if (protocol === 'sqs') return queueNamed(endpoint) ?? endpoint;
  const named = parseFunctionArn(endpoint);
  return named ? [named.name, named.qualifier].filter(Boolean).join(':') : endpoint;
}

/** An account's queues and topics, for FF's operators: what each holds and where it stands now, never a message. */
@Injectable()
export class AccountMessaging {
  constructor(
    private readonly queues: CustomerQueues,
    private readonly moves: QueueMoveTasks,
    private readonly topics: CustomerTopics,
  ) {}

  /** The account's queues by name, each with its messages counted now, what they hold, its dead-letter queue, and the move of its own messages that runs. */
  async queuesOf(accountId: string): Promise<AdminQueueView[]> {
    const { queues } = await this.queues.list(accountId, '', 1000);
    const [counts, bytes, moves] = await Promise.all([this.queues.countsOf(accountId, new Date()), this.queues.bytesOf(accountId), this.moves.running(accountId)]);
    return queues.map(({ id, name, fifo, redrivePolicy, createdAt }) => {
      const count = counts.get(id) ?? { visible: 0, notVisible: 0, delayed: 0 };
      const move = moves.get(id);
      return {
        name,
        fifo,
        messages: { available: count.visible, inFlight: count.notVisible, delayed: count.delayed },
        sizeBytes: bytes.get(id) ?? 0,
        deadLetterQueue: queueNamed(redrivePolicy?.deadLetterTargetArn),
        move: move ? { to: queueNamed(move.destinationArn), moved: move.moved, toMove: move.toMove, startedAt: move.startedAt } : null,
        createdAt,
      };
    });
  }

  /** The account's topics by name, each with its subscriptions, and what waits for an address. */
  async topicsOf(accountId: string): Promise<AdminTopicView[]> {
    const [topics, subscriptions, waiting] = await Promise.all([
      this.topics.all(accountId),
      this.topics.allSubscriptions({ accountId, topics: null }),
      this.topics.waiting(accountId, new Date()),
    ]);
    return topics.map(({ id, name, fifo, createdAt }) => ({
      name,
      fifo,
      subscriptions: subscriptions
        .filter(({ topicId }) => topicId === id)
        .map((subscription) => ({
          protocol: subscription.protocol,
          endpoint: endpointShown(subscription),
          confirmed: subscription.confirmedAt !== null,
          filtered: subscription.filterPolicy !== null,
          deadLetterQueue: queueNamed(subscription.deadLetterQueueArn),
          waiting: subscription.protocol === 'https' ? (waiting.get(subscription.id)?.messages ?? 0) : null,
          waitingSince: waiting.get(subscription.id)?.since ?? null,
          createdAt: subscription.createdAt,
        })),
      createdAt,
    }));
  }
}
