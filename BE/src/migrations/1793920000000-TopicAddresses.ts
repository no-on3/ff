import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Subscriptions of addresses to topics (ADR 0021): whether each has confirmed
 * its own, and the token it does so with; how its messages are tried again,
 * the topic's way or its own; the dead-letter queue of a subscription,
 * whatever it is of; and a queue of its own for each address, of a new kind,
 * which keeps what goes there until it is delivered. Down: what waits for an
 * address is deleted with its queue, and so is every subscription of an
 * address, and those their links ended, which nothing would know from others.
 */
export class TopicAddresses1793920000000 implements MigrationInterface {
  name = 'TopicAddresses1793920000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "topics" ADD "delivery_policy" text`);
    await queryRunner.query(
      `ALTER TABLE "topic_subscriptions"
         ADD "delivery_policy" text, ADD "dead_letter_queue_arn" text, ADD "confirmed_at" timestamp with time zone,
         ADD "confirmation_authenticated" boolean NOT NULL DEFAULT true, ADD "authenticate_on_unsubscribe" boolean NOT NULL DEFAULT false,
         ADD "confirmation_token" text, ADD "confirmable_until" timestamp with time zone, ADD "paced_until" timestamp with time zone,
         ADD "deleted_at" timestamp with time zone,
         ADD CONSTRAINT "CHK_54940fb3e182774f3466fcde6e" CHECK (("confirmation_token" IS NULL) = ("confirmable_until" IS NULL))`,
    );
    // Those there are, of queues and of functions, were confirmed as they were made.
    await queryRunner.query(`UPDATE "topic_subscriptions" SET "confirmed_at" = "created_at"`);
    await queryRunner.query(`DROP INDEX "IDX_3807d44b4e88a92dc6d4d985d3"`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_1f6cd6a9cd390f26091781ae8a" ON "topic_subscriptions" ("topic_id", "protocol", "endpoint") WHERE "deleted_at" IS NULL`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_8dc0282287905f16418aa4feb9" ON "topic_subscriptions" ("confirmation_token") WHERE "confirmation_token" IS NOT NULL`);
    await queryRunner.query(`ALTER TABLE "queues" ADD "subscription_id" uuid`);
    await queryRunner.query(`ALTER TABLE "queues" DROP CONSTRAINT "CHK_d421f330200e6ab733ea6751f8"`);
    await queryRunner.query(
      `ALTER TABLE "queues"
         ADD CONSTRAINT "CHK_332bfc10536a26c4b927d01a79" CHECK ("kind" IN ('customer', 'function', 'subscription')),
         ADD CONSTRAINT "CHK_928bd9ee87e6bc654d1e1e821f" CHECK (("kind" = 'subscription') = ("subscription_id" IS NOT NULL)),
         ADD CONSTRAINT "FK_9a3f65967390e937fd899ad1ff9" FOREIGN KEY ("subscription_id") REFERENCES "topic_subscriptions"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_8aac8aca43006bbb9b6a95d007" ON "queues" ("subscription_id") WHERE "kind" = 'subscription'`);
    await queryRunner.query(`ALTER TABLE "topic_request_counts" ADD "redriven" integer NOT NULL DEFAULT 0`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "topic_request_counts" DROP COLUMN "redriven"`);
    await queryRunner.query(`DELETE FROM "topic_subscriptions" WHERE "protocol" = 'https' OR "deleted_at" IS NOT NULL`);
    await queryRunner.query(`DROP INDEX "IDX_8aac8aca43006bbb9b6a95d007"`);
    await queryRunner.query(
      `ALTER TABLE "queues"
         DROP CONSTRAINT "FK_9a3f65967390e937fd899ad1ff9", DROP CONSTRAINT "CHK_928bd9ee87e6bc654d1e1e821f", DROP CONSTRAINT "CHK_332bfc10536a26c4b927d01a79"`,
    );
    await queryRunner.query(`ALTER TABLE "queues" ADD CONSTRAINT "CHK_d421f330200e6ab733ea6751f8" CHECK ("kind" IN ('customer', 'function'))`);
    await queryRunner.query(`ALTER TABLE "queues" DROP COLUMN "subscription_id"`);
    await queryRunner.query(`DROP INDEX "IDX_8dc0282287905f16418aa4feb9"`);
    await queryRunner.query(`DROP INDEX "IDX_1f6cd6a9cd390f26091781ae8a"`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_3807d44b4e88a92dc6d4d985d3" ON "topic_subscriptions" ("topic_id", "protocol", "endpoint")`);
    await queryRunner.query(
      `ALTER TABLE "topic_subscriptions"
         DROP CONSTRAINT "CHK_54940fb3e182774f3466fcde6e", DROP COLUMN "deleted_at", DROP COLUMN "paced_until", DROP COLUMN "confirmable_until",
         DROP COLUMN "confirmation_token", DROP COLUMN "authenticate_on_unsubscribe", DROP COLUMN "confirmation_authenticated", DROP COLUMN "confirmed_at",
         DROP COLUMN "dead_letter_queue_arn", DROP COLUMN "delivery_policy"`,
    );
    await queryRunner.query(`ALTER TABLE "topics" DROP COLUMN "delivery_policy"`);
  }
}
