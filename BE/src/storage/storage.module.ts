import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Account } from '../accounts/entities/account.entity';
import { AuditModule } from '../audit/audit.module';
import { BillingModule } from '../billing/billing.module';
import { EncryptionModule } from '../encryption/encryption.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PlansModule } from '../plans/plans.module';
import { Function } from '../functions/entities/function.entity';
import { Queue } from '../queues/queue.entity';
import { Topic } from '../topics/topic.entity';
import { BucketEvents } from './bucket-events';
import { BucketNotificationsService } from './bucket-notifications.service';
import { BucketSamplesService } from './bucket-samples.service';
import { BucketWebsitesService } from './bucket-websites.service';
import { BucketAccessService } from './bucket-access.service';
import { Bucket } from './bucket.entity';
import { BucketsController } from './buckets.controller';
import { BucketsService } from './buckets.service';
import { DeployKeysController } from './deploy-keys.controller';
import { FunctionKeys } from './function-keys.service';
import { S3FrontDoor } from './front-door';
import { KeyUse } from './key-use.entity';
import { KeyUses } from './key-uses.service';
import { SiteTransfer } from './site-transfer.service';
import { StorageDirectory } from './storage-directory.service';
import { StorageKey } from './storage-key.entity';
import { StorageKeysController } from './storage-keys.controller';
import { StorageKeysService } from './storage-keys.service';
import { StorageRequestCount } from './storage-request-count.entity';
import { StorageRequestCountsService } from './storage-request-counts.service';
import { StoreBuckets } from './store-buckets';
import { WebsiteServer } from './website-server';
import { TagsModule } from '../tags/tags.module';

/**
 * Customers' buckets (ADR 0009): their records and the API that makes them,
 * the keys that reach them, the account's and each function's own, and what
 * each key uses, which the S3 front door, the SQS endpoint and the SES
 * endpoint note; the S3 front door that answers AWS's SDKs and CLI on a port
 * of its own, counting their requests, and their hourly measures; their notifications, which the
 * front door publishes for BucketEventsModule to deliver; and their website
 * configurations, which make a bucket a site, and the server that answers sites
 * to browsers on a port of its own, counting what they send.
 */
@Module({
  // A notification's destinations are the account's functions, queues and topics, looked up by their rows.
  imports: [TypeOrmModule.forFeature([Bucket, StorageKey, StorageRequestCount, KeyUse, Account, Function, Queue, Topic]), EncryptionModule, AuditModule, PlansModule, BillingModule, NotificationsModule, TagsModule],
  controllers: [BucketsController, StorageKeysController, DeployKeysController],
  providers: [StorageDirectory, StorageRequestCountsService, KeyUses, S3FrontDoor, StoreBuckets, BucketsService, StorageKeysService, FunctionKeys, BucketSamplesService, BucketEvents, BucketNotificationsService, BucketWebsitesService, BucketAccessService, SiteTransfer, WebsiteServer],
  exports: [StorageDirectory, KeyUses, S3FrontDoor, StoreBuckets, BucketsService, StorageKeysService, FunctionKeys, BucketEvents, WebsiteServer],
})
export class StorageModule {}
