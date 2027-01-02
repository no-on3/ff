import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Function } from '../functions/entities/function.entity';
import { PlansModule } from '../plans/plans.module';
import { QueuesModule } from '../queues/queues.module';
import { StorageModule } from '../storage/storage.module';
import { TopicsModule } from '../topics/topics.module';
import { BucketEventDelivery } from './bucket-event-delivery';

/** The delivery of buckets' events (ADR 0010) to the account's functions, queues and topics: above all three, which know nothing of it. */
@Module({
  imports: [TypeOrmModule.forFeature([Function]), StorageModule, PlansModule, QueuesModule, TopicsModule],
  providers: [BucketEventDelivery],
})
export class BucketEventsModule {}
