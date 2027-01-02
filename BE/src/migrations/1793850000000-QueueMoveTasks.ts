import { MigrationInterface, QueryRunner } from 'typeorm';

/** Moves of dead-letter queues' messages back to the queues they came from, as SQS's message move tasks: one running for each queue. */
export class QueueMoveTasks1793850000000 implements MigrationInterface {
  name = 'QueueMoveTasks1793850000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "queue_move_tasks" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "queue_id" uuid NOT NULL, "destination_arn" character varying(160), "reach" text array, "max_per_second" integer, "status" text NOT NULL DEFAULT 'RUNNING', "to_move" integer NOT NULL, "moved" integer NOT NULL DEFAULT '0', "failure_reason" text, "started_at" TIMESTAMP WITH TIME ZONE NOT NULL, "ended_at" TIMESTAMP WITH TIME ZONE, "holder" uuid, "held_until" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "CHK_c544fef0401e1b3f80f821b074" CHECK ("max_per_second" BETWEEN 1 AND 500), CONSTRAINT "CHK_2d2e330f98ac7785b14cc3d480" CHECK (("status" = 'RUNNING') = ("ended_at" IS NULL)), CONSTRAINT "CHK_dee5e1997668a08658df65ae42" CHECK ("status" IN ('RUNNING', 'COMPLETED', 'CANCELLED', 'FAILED')), CONSTRAINT "PK_58c2eee40fc75287344f6f08284" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_70bfc9403a0be509aee9f1a33c" ON "queue_move_tasks" ("queue_id", "started_at")`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_d9767ebfd072e17311c6931492" ON "queue_move_tasks" ("queue_id") WHERE "status" = 'RUNNING'`);
    await queryRunner.query(
      `ALTER TABLE "queue_move_tasks" ADD CONSTRAINT "FK_8a8f19e22ff7a13eddec5b409a5" FOREIGN KEY ("queue_id") REFERENCES "queues"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "queue_move_tasks"`);
  }
}
