import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * What each package's code image holds, as a number the backend raises each time it puts more in one, so that an
 * image made before is made again and its functions moved onto it. Images made before have none, which counts as the
 * package's files alone. Down: it goes, and the images stay as they are.
 */
export class CodeImageFormats1793760000000 implements MigrationInterface {
  name = 'CodeImageFormats1793760000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "packages" ADD "image_format" smallint`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "packages" DROP COLUMN "image_format"`);
  }
}
