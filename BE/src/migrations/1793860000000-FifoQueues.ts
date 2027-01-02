import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * FIFO queues (ADR 0021), in the table every queue's messages are in:
 * - a queue's three settings beside whether it is one, which its name says;
 * - a message's deduplication ID and its number, from one sequence, with the
 *   index that reads a group in its order;
 * - a row for each group that has messages, the deduplication IDs remembered
 *   for five minutes, and the receives that named their attempt;
 * - the plans' limit on them, none in any plan: operators raise it.
 * "queues"."size_bytes" goes, which nothing has written or read since
 * queue_sizes keeps a queue's size.
 */
export class FifoQueues1793860000000 implements MigrationInterface {
  name = 'FifoQueues1793860000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "queues" DROP COLUMN "size_bytes"`);
    await queryRunner.query(`ALTER TABLE "queues" ADD "fifo" boolean NOT NULL DEFAULT false`);
    await queryRunner.query(`ALTER TABLE "queues" ADD "content_based_deduplication" boolean NOT NULL DEFAULT false`);
    await queryRunner.query(`ALTER TABLE "queues" ADD "deduplication_scope" text NOT NULL DEFAULT 'queue'`);
    await queryRunner.query(`ALTER TABLE "queues" ADD "fifo_throughput_limit" text NOT NULL DEFAULT 'perQueue'`);
    await queryRunner.query(`ALTER TABLE "queues" ADD CONSTRAINT "CHK_245336c2ffa482fe6e5e078f83" CHECK ("fifo" = ("name" LIKE '%.fifo'))`);
    await queryRunner.query(`ALTER TABLE "queues" ADD CONSTRAINT "CHK_4a549855535facff3afce3f9f5" CHECK ("deduplication_scope" IN ('queue', 'messageGroup'))`);
    await queryRunner.query(`ALTER TABLE "queues" ADD CONSTRAINT "CHK_f9fe9b0b8aff1e75c67bf70625" CHECK ("fifo_throughput_limit" IN ('perQueue', 'perMessageGroupId'))`);

    await queryRunner.query(`ALTER TABLE "queue_messages" ADD "deduplication_id" character varying(128)`);
    await queryRunner.query(`ALTER TABLE "queue_messages" ADD "sequence_number" bigint`);
    await queryRunner.query(
      `CREATE INDEX "IDX_4c0e7ab63f122cc4d94a62b194" ON "queue_messages" ("queue_id", "message_group_id", "sequence_number") WHERE "sequence_number" IS NOT NULL`,
    );
    await queryRunner.query(`CREATE SEQUENCE "queue_message_numbers"`);

    await queryRunner.query(
      `CREATE TABLE "queue_groups" ("queue_id" uuid NOT NULL, "group_id" character varying(128) NOT NULL, "free_at" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "PK_0ddad413328f3557babb2fa545f" PRIMARY KEY ("queue_id", "group_id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_bbace583ceccccc2828c74b0cb" ON "queue_groups" ("queue_id", "free_at")`);
    await queryRunner.query(
      `ALTER TABLE "queue_groups" ADD CONSTRAINT "FK_ad2956b150d44c2240af3269b72" FOREIGN KEY ("queue_id") REFERENCES "queues"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `CREATE TABLE "queue_deduplications" ("queue_id" uuid NOT NULL, "scope" character varying(128) NOT NULL, "deduplication_id" character varying(128) NOT NULL, "message_id" uuid NOT NULL, "sequence_number" bigint NOT NULL, "ends_at" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "PK_0b85d5848680361e3a34910c0c6" PRIMARY KEY ("queue_id", "scope", "deduplication_id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_18a5e5b722dfd2f71c54877e67" ON "queue_deduplications" ("ends_at")`);
    await queryRunner.query(
      `ALTER TABLE "queue_deduplications" ADD CONSTRAINT "FK_b44d98f776c989ae94a57ec8b1d" FOREIGN KEY ("queue_id") REFERENCES "queues"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `CREATE TABLE "queue_receive_attempts" ("queue_id" uuid NOT NULL, "attempt_id" character varying(128) NOT NULL, "receipts" jsonb NOT NULL, "hidden_until" TIMESTAMP WITH TIME ZONE NOT NULL, "ends_at" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "PK_0f22e410cc308ba8c4648596c3b" PRIMARY KEY ("queue_id", "attempt_id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_c53e6edf485ce611e3a94e97dd" ON "queue_receive_attempts" ("ends_at")`);
    await queryRunner.query(
      `ALTER TABLE "queue_receive_attempts" ADD CONSTRAINT "FK_9a6be8567ea95dfe9ff185d3a82" FOREIGN KEY ("queue_id") REFERENCES "queues"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );

    await queryRunner.query(`UPDATE "plans" SET "limits" = "limits" || '{"fifoQueues": 0}'::jsonb WHERE NOT ("limits" ? 'fifoQueues')`);
  }

  /** A FIFO queue made meanwhile stays, under its name, as a standard one: what kept its order is gone. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`UPDATE "plans" SET "limits" = "limits" - 'fifoQueues'`);
    await queryRunner.query(`DROP TABLE "queue_receive_attempts"`);
    await queryRunner.query(`DROP TABLE "queue_deduplications"`);
    await queryRunner.query(`DROP TABLE "queue_groups"`);
    await queryRunner.query(`DROP SEQUENCE "queue_message_numbers"`);
    await queryRunner.query(`DROP INDEX "IDX_4c0e7ab63f122cc4d94a62b194"`);
    await queryRunner.query(`ALTER TABLE "queue_messages" DROP COLUMN "sequence_number"`);
    await queryRunner.query(`ALTER TABLE "queue_messages" DROP COLUMN "deduplication_id"`);
    await queryRunner.query(`ALTER TABLE "queues" DROP COLUMN "fifo_throughput_limit"`);
    await queryRunner.query(`ALTER TABLE "queues" DROP COLUMN "deduplication_scope"`);
    await queryRunner.query(`ALTER TABLE "queues" DROP COLUMN "content_based_deduplication"`);
    await queryRunner.query(`ALTER TABLE "queues" DROP COLUMN "fifo"`);
    await queryRunner.query(`ALTER TABLE "queues" ADD "size_bytes" bigint NOT NULL DEFAULT '0'`);
  }
}
