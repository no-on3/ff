import { Module } from '@nestjs/common';
import { PlansModule } from '../plans/plans.module';
import { StorageModule } from '../storage/storage.module';
import { SnsFrontDoor } from './sns-front-door';
import { SnsOperations } from './sns-operations';

/**
 * Customers' topics (ADR 0021), as Amazon SNS's: the SNS endpoint that
 * answers AWS's SDKs, CLI and Terraform's provider on a port of its own, with
 * the keys that reach the account's buckets and queues.
 */
@Module({
  imports: [StorageModule, PlansModule],
  providers: [SnsOperations, SnsFrontDoor],
  exports: [SnsFrontDoor],
})
export class TopicsModule {}
