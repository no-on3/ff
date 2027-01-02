import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A dead-letter queue's messages keep where they came from and how often they
 * were received there, and a queue says which others may use it as their
 * dead-letter queue, as SQS's RedriveAllowPolicy.
 */
export class DeadLetterSources1793840000000 implements MigrationInterface {
  name = 'DeadLetterSources1793840000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "queue_messages" ADD "source_queue_arn" character varying(160)`);
    await queryRunner.query(`ALTER TABLE "queue_messages" ADD "earlier_receives" integer NOT NULL DEFAULT '0'`);
    await queryRunner.query(`ALTER TABLE "queues" ADD "redrive_allow_policy" jsonb`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "queues" DROP COLUMN "redrive_allow_policy"`);
    await queryRunner.query(`ALTER TABLE "queue_messages" DROP COLUMN "earlier_receives"`);
    await queryRunner.query(`ALTER TABLE "queue_messages" DROP COLUMN "source_queue_arn"`);
  }
}
