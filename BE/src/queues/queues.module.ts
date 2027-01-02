import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AuditModule } from '../audit/audit.module';
import { AuditService } from '../audit/audit.service';
import { BillingModule } from '../billing/billing.module';
import { PlansModule } from '../plans/plans.module';
import { Function } from '../functions/entities/function.entity';
import { StorageModule } from '../storage/storage.module';
import { TagsModule } from '../tags/tags.module';
import { ResourceTagsService } from '../tags/resource-tags.service';
import { AsyncEventCount } from './async-event-count.entity';
import { AsyncEventCounts } from './async-event-counts.service';
import { BucketEventDelivery } from './bucket-event-delivery';
import { CustomerQueues } from './customer-queues';
import { FifoStore } from './fifo-store';
import { QueueEvents } from './queue-events';
import { QueueMessage } from './queue-message.entity';
import { QueueMoveTasks } from './queue-move-tasks';
import { QueueRequestCount } from './queue-request-count.entity';
import { QueueRequestCounts } from './queue-request-counts.service';
import { QueueSamples } from './queue-samples.service';
import { QueueStore } from './queue-store';
import { Queue } from './queue.entity';
import { QueuesController } from './queues.controller';
import { QueuesService } from './queues.service';
import { SqsFrontDoor } from './sqs-front-door';
import { SqsOperations } from './sqs-operations';

/**
 * The queue in FF's database (ADR 0010): its store, which functions'
 * asynchronous calls use, customers' queues, FIFO ones' messages in a store of
 * their own (ADR 0021), and their two ways in, the SQS
 * endpoint that answers AWS's SDKs and CLI on a port of its own, with the keys
 * that reach the account's buckets, and FF's API, both running SQS's
 * operations; the moves of dead-letter queues' messages back to their queues;
 * and the delivery of buckets' events to functions and queues.
 * Queues' requests are counted for the bill and the metrics, and queues are
 * sampled each minute; functions' asynchronous calls are counted for theirs.
 */
@Module({
  // Buckets' events go to the account's functions and queues: a function by its row.
  imports: [TypeOrmModule.forFeature([Queue, QueueMessage, QueueRequestCount, AsyncEventCount, Function]), StorageModule, PlansModule, BillingModule, AuditModule, TagsModule],
  controllers: [QueuesController],
  providers: [
    QueueStore,
    QueueEvents,
    {
      provide: FifoStore,
      inject: [DataSource, QueueEvents, ConfigService],
      useFactory: (dataSource: DataSource, events: QueueEvents, config: ConfigService) => new FifoStore(dataSource, events, config.getOrThrow<boolean>('sqs.lockGroups')),
    },
    CustomerQueues,
    QueueMoveTasks,
    QueueRequestCounts,
    QueueSamples,
    AsyncEventCounts,
    {
      provide: SqsOperations,
      inject: [CustomerQueues, QueueStore, QueueEvents, AuditService, QueueRequestCounts, ResourceTagsService, QueueMoveTasks, ConfigService],
      useFactory: (
        queues: CustomerQueues,
        store: QueueStore,
        events: QueueEvents,
        audit: AuditService,
        counts: QueueRequestCounts,
        tags: ResourceTagsService,
        moves: QueueMoveTasks,
        config: ConfigService,
      ) => {
        const sqs = config.getOrThrow<{ base: string; region: string }>('sqs');
        return new SqsOperations(queues, store, events, audit, counts, tags, moves, sqs.base, sqs.region);
      },
    },
    SqsFrontDoor,
    QueuesService,
    BucketEventDelivery,
  ],
  exports: [QueueStore, FifoStore, QueueEvents, CustomerQueues, QueueRequestCounts, AsyncEventCounts, SqsFrontDoor],
})
export class QueuesModule {}
