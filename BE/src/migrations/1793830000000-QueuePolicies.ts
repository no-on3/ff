import { MigrationInterface, QueryRunner } from 'typeorm';

/** A queue's access policy, as SQS's Policy attribute: the document as it was sent, kept without effect. */
export class QueuePolicies1793830000000 implements MigrationInterface {
  name = 'QueuePolicies1793830000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "queues" ADD "policy" text`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "queues" DROP COLUMN "policy"`);
  }
}
