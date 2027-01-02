import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Customers' topics (ADR 0021): a topic and its subscriptions, their tags
 * among the other resources', the topics a key names, and the topics' requests
 * counted by the minute. The columns, keys, indexes and checks are TypeORM's;
 * topic_request_counts is partitioned by month on its minute, and append-only
 * through ff_refuse_change(), as the queues' are: topics' requests are billed
 * from it. This month's partition and the next are made here; the backend
 * makes the next ones ahead. Down: a key that names topics alone would name
 * nothing, and so reach everything: it goes, as the topics do.
 */
export class Topics1793890000000 implements MigrationInterface {
  name = 'Topics1793890000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "topics" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "account_id" character(12) NOT NULL, "name" text NOT NULL, "display_name" text NOT NULL DEFAULT '', "signature_version" text, "maximum_message_size" integer, "policy" text, "kept" jsonb NOT NULL DEFAULT '{}', "subscriptions_deleted" integer NOT NULL DEFAULT '0', "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "CHK_6b7a1451aa4973d3d3a894af5b" CHECK ("maximum_message_size" BETWEEN 1024 AND 1048576), CONSTRAINT "CHK_75955b2189854ece3d167a809a" CHECK ("signature_version" IN ('1', '2')), CONSTRAINT "PK_e4aa99a3fa60ec3a37d1fc4e853" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_92f87563e8de2db65988f2dc84" ON "topics" ("account_id", "name") `);
    await queryRunner.query(
      `CREATE TABLE "topic_subscriptions" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "topic_id" uuid NOT NULL, "account_id" character(12) NOT NULL, "protocol" text NOT NULL, "endpoint" text NOT NULL, "raw_delivery" boolean NOT NULL DEFAULT false, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "CHK_09970a5f6831c722292f406f1d" CHECK ("protocol" IN ('sqs', 'lambda', 'https')), CONSTRAINT "PK_e7134698b5cf1a14b3b34b98c39" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_15b7ba7b02f8af2e457aa31382" ON "topic_subscriptions" ("account_id") `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_3807d44b4e88a92dc6d4d985d3" ON "topic_subscriptions" ("topic_id", "protocol", "endpoint") `);
    await queryRunner.query(
      `ALTER TABLE "topic_subscriptions" ADD CONSTRAINT "FK_40725f5aa33e04840c850ec5f18" FOREIGN KEY ("topic_id") REFERENCES "topics"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `CREATE TABLE "topic_request_counts" ("topic_id" uuid NOT NULL, "minute" TIMESTAMP WITH TIME ZONE NOT NULL, "writer" uuid NOT NULL, "account_id" character(12) NOT NULL, "name" text NOT NULL, "requests" integer NOT NULL, "published" integer NOT NULL, "published_bytes" bigint NOT NULL, "published_max_bytes" integer NOT NULL, "delivered" integer NOT NULL, "failed" integer NOT NULL, CONSTRAINT "PK_2ec2fef43d08d670e1df221d62f" PRIMARY KEY ("topic_id", "minute", "writer")) PARTITION BY RANGE ("minute")`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_6d6540722ac4bf8332ddfade88" ON "topic_request_counts" ("account_id", "minute") `);
    await queryRunner.query(`CREATE TRIGGER "topic_request_counts_append_only" BEFORE UPDATE OR DELETE ON "topic_request_counts" FOR EACH ROW EXECUTE FUNCTION "ff_refuse_change"()`);
    await queryRunner.query(`CREATE TRIGGER "topic_request_counts_no_truncate" BEFORE TRUNCATE ON "topic_request_counts" FOR EACH STATEMENT EXECUTE FUNCTION "ff_refuse_change"()`);
    await queryRunner.query(`SELECT "ff_ensure_month_partition"('topic_request_counts', (now() AT TIME ZONE 'UTC')::date)`);
    await queryRunner.query(`SELECT "ff_ensure_month_partition"('topic_request_counts', ((now() AT TIME ZONE 'UTC') + interval '1 month')::date)`);
    await queryRunner.query(`ALTER TABLE "resource_tags" DROP CONSTRAINT "CHK_ea1b4c2701395ed73d3e0cb7df"`);
    await queryRunner.query(`ALTER TABLE "resource_tags" ADD "topic_id" uuid`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_40bbbfee360a3456a5a3dba59c" ON "resource_tags" ("topic_id", "key") `);
    await queryRunner.query(
      `ALTER TABLE "resource_tags" ADD CONSTRAINT "CHK_6c9dc4bd782f57984f40588261" CHECK (num_nonnulls("function_id", "bucket_id", "queue_id", "topic_id") = 1)`,
    );
    await queryRunner.query(
      `ALTER TABLE "resource_tags" ADD CONSTRAINT "FK_75efc383844b10ceeba22020cff" FOREIGN KEY ("topic_id") REFERENCES "topics"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(`ALTER TABLE "storage_keys" ADD "topics" text array`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DELETE FROM "storage_keys" WHERE "topics" IS NOT NULL AND num_nonnulls("buckets", "queues", "functions") = 0`);
    await queryRunner.query(`ALTER TABLE "storage_keys" DROP COLUMN "topics"`);
    await queryRunner.query(`DELETE FROM "resource_tags" WHERE "topic_id" IS NOT NULL`);
    await queryRunner.query(`ALTER TABLE "resource_tags" DROP CONSTRAINT "FK_75efc383844b10ceeba22020cff"`);
    await queryRunner.query(`ALTER TABLE "resource_tags" DROP CONSTRAINT "CHK_6c9dc4bd782f57984f40588261"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_40bbbfee360a3456a5a3dba59c"`);
    await queryRunner.query(`ALTER TABLE "resource_tags" DROP COLUMN "topic_id"`);
    await queryRunner.query(`ALTER TABLE "resource_tags" ADD CONSTRAINT "CHK_ea1b4c2701395ed73d3e0cb7df" CHECK (num_nonnulls("function_id", "bucket_id", "queue_id") = 1)`);
    await queryRunner.query(`DROP TABLE "topic_request_counts"`);
    await queryRunner.query(`DROP TABLE "topic_subscriptions"`);
    await queryRunner.query(`DROP TABLE "topics"`);
  }
}
