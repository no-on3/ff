import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { MinuteCounts } from '../common/minute-counts';
import { TopicRequestCount } from './topic-request-count.entity';
import { Topic } from './topic.entity';

/** What one request, or one publish, did to a topic, as it counts. */
export interface TopicUse {
  topic: Pick<Topic, 'id' | 'accountId' | 'name'>;
  /** Its requests as they are billed (billedRequests()); 0 for a publish counted with the request that made it. */
  requests?: number;
  /** The size of each message published, its attributes with it. */
  publishedSizes?: number[];
  /** What became of them, a message to a subscription one. */
  delivered?: number;
  failed?: number;
  filteredOut?: number;
  /** Those that failed for good and are in their subscription's dead-letter queue. */
  redriven?: number;
}

/** Topics' requests, a row for each topic and minute (MinuteCounts), each in the minute it was answered. */
@Injectable()
export class TopicRequestCounts extends MinuteCounts<TopicRequestCount> {
  constructor(@InjectRepository(TopicRequestCount) counts: Repository<TopicRequestCount>) {
    super(counts, TopicRequestCount, { what: "topics' requests", key: ['topicId'], largest: ['publishedMaxBytes'] });
  }

  /** What a request did to its topic, counted in this minute. */
  count({ topic, requests = 0, publishedSizes = [], delivered = 0, failed = 0, filteredOut = 0, redriven = 0 }: TopicUse): void {
    this.add({
      topicId: topic.id,
      accountId: topic.accountId,
      name: topic.name,
      requests,
      published: publishedSizes.length,
      publishedBytes: BigInt(publishedSizes.reduce((sum, size) => sum + size, 0)),
      publishedMaxBytes: Math.max(0, ...publishedSizes),
      delivered,
      failed,
      filteredOut,
      redriven,
    });
  }
}
