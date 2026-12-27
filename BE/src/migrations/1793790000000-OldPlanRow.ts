import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The plan "beta" goes: StarterPlan moved its accounts to "starter" and left its row for the backend that ran while it
 * did. An account that backend made on it in the meantime moves first.
 *
 * Down: the row comes back with the limits "starter" has then, and the name StarterPlan's own way back expects.
 */
export class OldPlanRow1793790000000 implements MigrationInterface {
  name = 'OldPlanRow1793790000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`UPDATE "accounts" SET "plan_id" = 'starter' WHERE "plan_id" = 'beta'`);
    await queryRunner.query(`DELETE FROM "plans" WHERE "id" = 'beta'`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `INSERT INTO "plans" ("id", "name", "limits") SELECT 'beta', CASE "name" WHEN 'Starter' THEN 'Beta' ELSE "name" END, "limits" FROM "plans" WHERE "id" = 'starter'`,
    );
  }
}
