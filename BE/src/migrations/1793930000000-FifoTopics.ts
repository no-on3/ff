import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * FIFO topics (ADR 0021): whether a topic is one, which its name says, and
 * its two settings; and the deduplication IDs it remembers for five minutes.
 * Their messages' numbers are from the FIFO queues' sequence. The topics
 * there are are standard ones. Down: a FIFO topic is deleted, its
 * subscriptions with it: under its name, it can't be a standard one.
 */
export class FifoTopics1793930000000 implements MigrationInterface {
  name = 'FifoTopics1793930000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "topics"
         ADD "fifo" boolean NOT NULL DEFAULT false, ADD "content_based_deduplication" boolean NOT NULL DEFAULT false, ADD "fifo_throughput_scope" text,
         ADD CONSTRAINT "CHK_58b5e8fab8ac802c6479823509" CHECK ("fifo" = ("name" LIKE '%.fifo')),
         ADD CONSTRAINT "CHK_47bfafaa35508edb36a3596fc4" CHECK ("fifo_throughput_scope" IN ('Topic', 'MessageGroup'))`,
    );
    await queryRunner.query(
      `CREATE TABLE "topic_deduplications" ("topic_id" uuid NOT NULL, "scope" character varying(128) NOT NULL, "deduplication_id" character varying(128) NOT NULL, "message_id" uuid NOT NULL, "sequence_number" bigint NOT NULL, "ends_at" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "PK_a1d9399b8285b93e45f3200dcc1" PRIMARY KEY ("topic_id", "scope", "deduplication_id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_f42d2f2ee0751ac4dde40cacbf" ON "topic_deduplications" ("ends_at")`);
    await queryRunner.query(
      `ALTER TABLE "topic_deduplications" ADD CONSTRAINT "FK_3dfb127bb8cd5fad7760d15a9c0" FOREIGN KEY ("topic_id") REFERENCES "topics"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DELETE FROM "topics" WHERE "fifo"`);
    await queryRunner.query(`DROP TABLE "topic_deduplications"`);
    await queryRunner.query(
      `ALTER TABLE "topics" DROP CONSTRAINT "CHK_47bfafaa35508edb36a3596fc4", DROP CONSTRAINT "CHK_58b5e8fab8ac802c6479823509",
         DROP COLUMN "fifo_throughput_scope", DROP COLUMN "content_based_deduplication", DROP COLUMN "fifo"`,
    );
  }
}
