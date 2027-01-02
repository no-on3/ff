import { MigrationInterface, QueryRunner } from 'typeorm';

/** The metrics this migration gives alarms, which the code before it doesn't know. */
const NEW_METRICS = [
  'NumberOfMessagesPublished',
  'NumberOfNotificationsDelivered',
  'NumberOfNotificationsFailed',
  'NumberOfNotificationsFilteredOut',
  'NumberOfNotificationsRedrivenToDlq',
  'PublishSize',
];

/**
 * An alarm that names a topic, as one names a queue, and goes with it
 * (ADR 0021): its metrics, by SNS's names, are read from the topic's counts by
 * the minute, which are there already. The column, its index and its key are
 * TypeORM's, as the drift check printed them.
 */
export class TopicAlarms1793950000000 implements MigrationInterface {
  name = 'TopicAlarms1793950000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "alarms" ADD "topic_id" uuid`);
    await queryRunner.query(`CREATE INDEX "IDX_7b7240f6ea33251b3c17aa514f" ON "alarms" ("topic_id") `);
    await queryRunner.query(`ALTER TABLE "alarms" ADD CONSTRAINT "FK_7b7240f6ea33251b3c17aa514f1" FOREIGN KEY ("topic_id") REFERENCES "topics"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
  }

  /** The alarms on a topic go first. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DELETE FROM "alarms" WHERE "topic_id" IS NOT NULL OR "metric" = ANY($1)`, [NEW_METRICS]);
    await queryRunner.query(`ALTER TABLE "alarms" DROP CONSTRAINT "FK_7b7240f6ea33251b3c17aa514f1"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_7b7240f6ea33251b3c17aa514f"`);
    await queryRunner.query(`ALTER TABLE "alarms" DROP COLUMN "topic_id"`);
  }
}
