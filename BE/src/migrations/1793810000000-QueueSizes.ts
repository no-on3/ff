import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A standard queue under load: two things each message did that had every
 * writer to a queue, or to any, wait for the one before to commit.
 * - A queue's size was one number in its row, which each message written or
 *   deleted wrote. It is the sum of sixteen in queue_sizes, each connection
 *   adding to its own, once a statement.
 * - A trigger sent a NOTIFY in the writing transaction, and PostgreSQL commits
 *   the transactions that do one at a time. The backend sends it once the write
 *   has committed (QueueEvents), and the trigger goes.
 * "queues"."size_bytes" stays, unwritten, for the backend that runs while this
 * one is installed: a later migration drops it.
 */
export class QueueSizes1793810000000 implements MigrationInterface {
  name = 'QueueSizes1793810000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "queue_sizes" ("queue_id" uuid NOT NULL, "slot" smallint NOT NULL, "size_bytes" bigint NOT NULL, CONSTRAINT "PK_17e1d308a2aab6d315033bdb63b" PRIMARY KEY ("queue_id", "slot"))`,
    );
    // The triggers go first: that waits for every write under way, so that the sizes copied below miss none.
    await queryRunner.query(`DROP TRIGGER "queue_messages_size" ON "queue_messages"`);
    await queryRunner.query(`DROP TRIGGER "queue_messages_moved" ON "queue_messages"`);
    await queryRunner.query(`DROP TRIGGER "queue_messages_notify" ON "queue_messages"`);
    await queryRunner.query(`DROP FUNCTION "ff_queue_notify"()`);
    await queryRunner.query(`INSERT INTO "queue_sizes" ("queue_id", "slot", "size_bytes") SELECT "id", 0, "size_bytes" FROM "queues" WHERE "size_bytes" <> 0`);
    await queryRunner.query(
      `ALTER TABLE "queue_sizes" ADD CONSTRAINT "FK_c8df1f0754c70f4eef336c47a1e" FOREIGN KEY ("queue_id") REFERENCES "queues"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    // What a statement wrote or deleted, by queue, added once. A queue deleted takes its messages with it: it is there no
    // more when they go, and its counters go with it too. In one order, so that two statements over several queues never
    // wait for each other.
    await queryRunner.query(
      `CREATE OR REPLACE FUNCTION "ff_queue_size"() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         INSERT INTO "queue_sizes" AS s ("queue_id", "slot", "size_bytes")
         SELECT c."queue_id", pg_backend_pid() % 16, CASE TG_OP WHEN 'INSERT' THEN sum(c."size_bytes") ELSE -sum(c."size_bytes") END
           FROM "changed" c JOIN "queues" q ON q."id" = c."queue_id"
          GROUP BY c."queue_id" ORDER BY c."queue_id"
         ON CONFLICT ("queue_id", "slot") DO UPDATE SET "size_bytes" = s."size_bytes" + EXCLUDED."size_bytes";
         RETURN NULL;
       END $$`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "queue_messages_written" AFTER INSERT ON "queue_messages" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "ff_queue_size"()`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "queue_messages_deleted" AFTER DELETE ON "queue_messages" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "ff_queue_size"()`,
    );
    // A move is a row at a time: a trigger on one column can't have its statement's rows, and one on every column would
    // run at each receive.
    await queryRunner.query(
      `CREATE FUNCTION "ff_queue_move"() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         INSERT INTO "queue_sizes" AS s ("queue_id", "slot", "size_bytes")
         SELECT c."queue_id", pg_backend_pid() % 16, c."size_bytes"
           FROM (VALUES (OLD."queue_id", -OLD."size_bytes"), (NEW."queue_id", NEW."size_bytes")) AS c ("queue_id", "size_bytes")
          ORDER BY c."queue_id"
         ON CONFLICT ("queue_id", "slot") DO UPDATE SET "size_bytes" = s."size_bytes" + EXCLUDED."size_bytes";
         RETURN NULL;
       END $$`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "queue_messages_moved" AFTER UPDATE OF "queue_id" ON "queue_messages"
       FOR EACH ROW WHEN (OLD."queue_id" IS DISTINCT FROM NEW."queue_id") EXECUTE FUNCTION "ff_queue_move"()`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TRIGGER "queue_messages_moved" ON "queue_messages"`);
    await queryRunner.query(`DROP TRIGGER "queue_messages_deleted" ON "queue_messages"`);
    await queryRunner.query(`DROP TRIGGER "queue_messages_written" ON "queue_messages"`);
    await queryRunner.query(`DROP FUNCTION "ff_queue_move"()`);
    await queryRunner.query(
      `UPDATE "queues" q SET "size_bytes" = coalesce((SELECT sum(s."size_bytes") FROM "queue_sizes" s WHERE s."queue_id" = q."id"), 0)`,
    );
    await queryRunner.query(
      `CREATE OR REPLACE FUNCTION "ff_queue_size"() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF TG_OP IN ('DELETE', 'UPDATE') THEN
           UPDATE "queues" SET "size_bytes" = "size_bytes" - OLD."size_bytes" WHERE "id" = OLD."queue_id";
         END IF;
         IF TG_OP IN ('INSERT', 'UPDATE') THEN
           UPDATE "queues" SET "size_bytes" = "size_bytes" + NEW."size_bytes" WHERE "id" = NEW."queue_id";
         END IF;
         RETURN NULL;
       END $$`,
    );
    await queryRunner.query(`CREATE TRIGGER "queue_messages_size" AFTER INSERT OR DELETE ON "queue_messages" FOR EACH ROW EXECUTE FUNCTION "ff_queue_size"()`);
    await queryRunner.query(
      `CREATE TRIGGER "queue_messages_moved" AFTER UPDATE OF "queue_id" ON "queue_messages"
       FOR EACH ROW WHEN (OLD."queue_id" IS DISTINCT FROM NEW."queue_id") EXECUTE FUNCTION "ff_queue_size"()`,
    );
    await queryRunner.query(
      `CREATE FUNCTION "ff_queue_notify"() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         PERFORM pg_notify(CASE WHEN NEW."function_id" IS NULL THEN 'ff_queue' ELSE 'ff_async' END, NEW."queue_id"::text);
         RETURN NULL;
       END $$`,
    );
    await queryRunner.query(`CREATE TRIGGER "queue_messages_notify" AFTER INSERT OR UPDATE OF "queue_id" ON "queue_messages" FOR EACH ROW EXECUTE FUNCTION "ff_queue_notify"()`);
    await queryRunner.query(`DROP TABLE "queue_sizes"`);
  }
}
