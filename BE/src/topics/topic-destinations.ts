import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, EntityManager } from 'typeorm';
import { QueryInput } from '../common/query-protocol';
import { afterCommit } from '../database/after-commit';
import { transactionPastDeadlocks } from '../database/deadlock';
import { PlansService } from '../plans/plans.service';
import { billedRequests } from '../queues/queue-use';
import { MessageAttribute } from '../queues/sqs-messages';
import { CustomerTopics } from './customer-topics';
import { parseTopicArn } from './sns-attributes';
import { refusalOf } from './sns-error';
import { publicationOf } from './sns-messages';
import { TopicPublisher } from './topic-publisher';
import { TopicRequestCounts } from './topic-request-counts.service';
import { Topic } from './topic.entity';

/** What FF itself sends to a topic. */
export interface SentToTopic {
  message: string;
  subject?: string;
  attributes?: Record<string, MessageAttribute>;
  trace?: string;
}

/** Told why a message wasn't published. */
type Refused = (reason: string) => void;

/**
 * Customers' topics as the destination of what FF sends of itself: a bucket's
 * events, a call's record, a call that failed, as S3 and Lambda publish them
 * to SNS. Each is a publish as a customer's own, checked, counted and sent to
 * the topic's subscribers in the same way; one that is refused is its
 * sender's to say.
 */
@Injectable()
export class TopicDestinations {
  private readonly region: string;

  constructor(
    private readonly dataSource: DataSource,
    private readonly topics: CustomerTopics,
    private readonly publisher: TopicPublisher,
    private readonly plans: PlansService,
    private readonly counts: TopicRequestCounts,
    config: ConfigService,
  ) {
    this.region = config.getOrThrow<{ region: string }>('sns').region;
  }

  /** The account's topic that an ARN names, if it is there. */
  async find(accountId: string, arn: string): Promise<Topic | undefined> {
    const named = parseTopicArn(arn);
    if (!named || named.accountId !== accountId || named.region !== this.region) return undefined;
    return (await this.topics.find(accountId, named.name)) ?? undefined;
  }

  async publish(topic: Topic, sent: SentToTopic, refused: Refused): Promise<void> {
    const write = await this.writer(topic, sent, refused);
    if (write) await transactionPastDeadlocks(this.dataSource, write);
  }

  /**
   * What publishes it in a transaction of the caller's, all it needs read
   * before: the transaction waits for no other connection. Undefined, and
   * `refused` told, when the topic takes no such message; told once the
   * transaction has committed when the account's messages have no room for it,
   * the rest of the transaction standing.
   */
  async writer(topic: Topic, { message, subject, attributes = {}, trace }: SentToTopic, refused: Refused): Promise<((manager: EntityManager) => Promise<void>) | undefined> {
    const entry = Object.entries(attributes).map(([Name, { DataType, StringValue }]) => ({ Name, Value: { DataType, StringValue } }));
    try {
      const publication = publicationOf(QueryInput.of({ Message: message, Subject: subject, MessageAttributes: { entry } }), topic);
      const write = await this.publisher.writer(topic, [publication], { plan: await this.plans.forAccount(topic.accountId), trace });
      return async (manager) => {
        try {
          await write(manager);
          afterCommit(manager, () => this.counts.count({ topic, requests: billedRequests(publication.sizeBytes) }));
        } catch (error) {
          // Refused before it wrote anything.
          const reason = reasonOf(error);
          afterCommit(manager, () => refused(reason));
        }
      };
    } catch (error) {
      refused(reasonOf(error));
      return undefined;
    }
  }
}

/** A refusal in SNS's words; what isn't one is a failure, thrown on. */
function reasonOf(error: unknown): string {
  const refusal = refusalOf(error);
  if (!refusal) throw error;
  return refusal.message;
}
