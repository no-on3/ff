import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuditModule } from '../audit/audit.module';
import { BillingModule } from '../billing/billing.module';
import { EncryptionModule } from '../encryption/encryption.module';
import { PlansModule } from '../plans/plans.module';
import { QueuesModule } from '../queues/queues.module';
import { StorageModule } from '../storage/storage.module';
import { TagsModule } from '../tags/tags.module';
import { AddressDeliveries } from './address-deliveries';
import { CustomerTopics } from './customer-topics';
import { FifoTopics } from './fifo-topics';
import { SnsFrontDoor } from './sns-front-door';
import { SnsOperations } from './sns-operations';
import { SubscriptionConfirmations } from './subscription-confirmations';
import { TopicDeduplication } from './topic-deduplication.entity';
import { TopicDestinations } from './topic-destinations';
import { TopicPublisher } from './topic-publisher';
import { TopicQueues } from './topic-queues';
import { TopicRequestCount } from './topic-request-count.entity';
import { TopicRequestCounts } from './topic-request-counts.service';
import { TopicSigningKey } from './topic-signing-key.entity';
import { TopicSigningKeys } from './topic-signing-keys.service';
import { TopicSubscription } from './topic-subscription.entity';
import { Topic } from './topic.entity';
import { SubscriptionsController, TopicsController } from './topics.controller';
import { TopicsService } from './topics.service';

/**
 * Customers' topics (ADR 0021), as Amazon SNS's: the topics and their
 * subscriptions, the publish that writes each message to every subscriber, the
 * worker that posts those of the addresses, the keys that sign them, and their
 * two ways in, the SNS endpoint that answers AWS's SDKs, CLI and Terraform's
 * provider on a port of its own, with the keys that reach the account's
 * buckets and queues, and FF's API, both running SNS's operations; and what FF
 * itself publishes to them, for buckets and functions.
 */
@Module({
  imports: [TypeOrmModule.forFeature([Topic, TopicSubscription, TopicDeduplication, TopicRequestCount, TopicSigningKey]), EncryptionModule, StorageModule, PlansModule, BillingModule, QueuesModule, AuditModule, TagsModule],
  controllers: [TopicsController, SubscriptionsController],
  providers: [CustomerTopics, SubscriptionConfirmations, TopicQueues, FifoTopics, TopicPublisher, TopicDestinations, AddressDeliveries, TopicRequestCounts, TopicSigningKeys, SnsOperations, SnsFrontDoor, TopicsService],
  exports: [SnsFrontDoor, CustomerTopics, FifoTopics, TopicDestinations],
})
export class TopicsModule {}
