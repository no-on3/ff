import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A subscription's filter policy, SNS's (ADR 0021): which of its topic's
 * messages it gets, none for every one, and what the policy reads of them;
 * and how many each minute's policies left out. Down: every subscription gets
 * every message again.
 */
export class TopicFilters1793910000000 implements MigrationInterface {
  name = 'TopicFilters1793910000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "topic_subscriptions" ADD "filter_policy" text`);
    await queryRunner.query(`ALTER TABLE "topic_subscriptions" ADD "filter_policy_scope" text NOT NULL DEFAULT 'MessageAttributes'`);
    await queryRunner.query(`ALTER TABLE "topic_subscriptions" ADD CONSTRAINT "CHK_b51febe0b13ce62c0247db8839" CHECK ("filter_policy_scope" IN ('MessageAttributes', 'MessageBody'))`);
    await queryRunner.query(`ALTER TABLE "topic_request_counts" ADD "filtered_out" integer NOT NULL DEFAULT 0`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "topic_request_counts" DROP COLUMN "filtered_out"`);
    await queryRunner.query(`ALTER TABLE "topic_subscriptions" DROP CONSTRAINT "CHK_b51febe0b13ce62c0247db8839"`);
    await queryRunner.query(`ALTER TABLE "topic_subscriptions" DROP COLUMN "filter_policy_scope"`);
    await queryRunner.query(`ALTER TABLE "topic_subscriptions" DROP COLUMN "filter_policy"`);
  }
}
