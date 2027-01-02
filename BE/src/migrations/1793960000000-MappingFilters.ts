import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A mapping's filters, as Lambda's FilterCriteria (ADR 0010): the patterns of
 * which a queue's message must satisfy one for its function to get it. A
 * mapping there already has none, and its function gets every message, as
 * before.
 */
export class MappingFilters1793960000000 implements MigrationInterface {
  name = 'MappingFilters1793960000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "event_source_mappings" ADD "filter_patterns" text array NOT NULL DEFAULT '{}'`);
  }

  /** The functions get every message again. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "event_source_mappings" DROP COLUMN "filter_patterns"`);
  }
}
