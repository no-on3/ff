import { MigrationInterface, QueryRunner } from 'typeorm';

/** A message's group, as SQS's MessageGroupId: kept beside the message, for one sent with one. */
export class MessageGroups1793820000000 implements MigrationInterface {
  name = 'MessageGroups1793820000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "queue_messages" ADD "message_group_id" character varying(128)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "queue_messages" DROP COLUMN "message_group_id"`);
  }
}
