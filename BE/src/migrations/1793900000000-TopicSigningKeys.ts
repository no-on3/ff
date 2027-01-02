import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The keys that customers' topics sign their messages with (ADR 0021), each
 * with its certificate: none until the first message is published. Down: the
 * messages already sent name certificates that are served no more.
 */
export class TopicSigningKeys1793900000000 implements MigrationInterface {
  name = 'TopicSigningKeys1793900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "topic_signing_keys" ("id" character(32) NOT NULL, "private_key" jsonb NOT NULL, "certificate" text NOT NULL, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_a327e698220112a334d5d358a92" PRIMARY KEY ("id"))`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "topic_signing_keys"`);
  }
}
