import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The plan every new account starts on becomes "starter", named Starter, with the limits it had as "beta", and every
 * account on it moves. A name an operator gave the plan is kept.
 *
 * The row "beta" stays, with no account on it, for the backend that runs while this migration does: it holds the plan's
 * old ID for as long as it caches an account, and would fail that account's requests without the row. A later migration
 * removes it.
 *
 * Down: the accounts move back to "beta", with the limits and the name as they are then.
 */
export class StarterPlan1793770000000 implements MigrationInterface {
  name = 'StarterPlan1793770000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const taken = (await queryRunner.query(`SELECT 1 FROM "plans" WHERE "id" = 'starter'`)) as unknown[];
    if (taken.length > 0) throw new Error('A plan "starter" exists already: move its accounts to a plan of another ID, delete it, then migrate again');
    await queryRunner.query(
      `INSERT INTO "plans" ("id", "name", "limits") SELECT 'starter', CASE "name" WHEN 'Beta' THEN 'Starter' ELSE "name" END, "limits" FROM "plans" WHERE "id" = 'beta'`,
    );
    await queryRunner.query(`UPDATE "accounts" SET "plan_id" = 'starter' WHERE "plan_id" = 'beta'`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "plans" SET "name" = CASE s."name" WHEN 'Starter' THEN 'Beta' ELSE s."name" END, "limits" = s."limits" FROM "plans" s WHERE "plans"."id" = 'beta' AND s."id" = 'starter'`,
    );
    await queryRunner.query(`UPDATE "accounts" SET "plan_id" = 'beta' WHERE "plan_id" = 'starter'`);
    await queryRunner.query(`DELETE FROM "plans" WHERE "id" = 'starter'`);
  }
}
