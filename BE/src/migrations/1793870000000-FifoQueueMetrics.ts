import { MigrationInterface, QueryRunner } from 'typeorm';

/** The metrics this migration gives alarms, which the code before it doesn't know. */
const NEW_METRICS = ['ApproximateNumberOfGroupsWithInflightMessages', 'NumberOfDeduplicatedSentMessages'];

/**
 * A FIFO queue's two metrics, as CloudWatch has SQS's: its groups with a
 * message in flight, in each minute's sample, and the messages sent that
 * repeated one and weren't kept, in each minute's counts. A standard queue has
 * 0 of both, and so has every row written before.
 */
export class FifoQueueMetrics1793870000000 implements MigrationInterface {
  name = 'FifoQueueMetrics1793870000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "queue_samples" ADD "groups_in_flight" integer NOT NULL DEFAULT '0'`);
    await queryRunner.query(`ALTER TABLE "queue_request_counts" ADD "repeated" integer NOT NULL DEFAULT '0'`);
  }

  /** The alarms on the two metrics go first. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DELETE FROM "alarms" WHERE "metric" = ANY($1)`, [NEW_METRICS]);
    await queryRunner.query(`ALTER TABLE "queue_request_counts" DROP COLUMN "repeated"`);
    await queryRunner.query(`ALTER TABLE "queue_samples" DROP COLUMN "groups_in_flight"`);
  }
}
