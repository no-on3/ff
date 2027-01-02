import { MigrationInterface, QueryRunner } from 'typeorm';

/** The columns that name services FF gives an endpoint of: a function's list, a version's, and a key's use. */
const COLUMNS = [
  { table: 'functions', column: 'aws_endpoints', list: true, byDefault: true },
  { table: 'function_versions', column: 'aws_endpoints', list: true, byDefault: false },
  { table: 'key_uses', column: 'service', list: false, byDefault: false },
] as const;

const BEFORE = ['s3', 'sqs', 'sesv2', 'lambda'];
const WITH_SNS = [...BEFORE, 'sns'];

/**
 * SNS's endpoint among the services whose endpoint FF gives a function (ADR
 * 0021), as Lambda's became one: a function or a version that took every
 * endpoint there was takes SNS's too, as one made now does, and its pods get
 * AWS_ENDPOINT_URL_SNS at its next rollout, at the latest its key's renewal;
 * one that sent a service to AWS's own keeps its list as it was. And the
 * plans' three limits on topics: none in any plan, operators raise it, twenty
 * subscriptions to a topic, and a hundred requests a second. Down: SNS's
 * leaves every list, and the keys' uses of it go.
 */
export class SnsEndpoint1793880000000 implements MigrationInterface {
  name = 'SnsEndpoint1793880000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.retype(queryRunner, WITH_SNS);
    // Every endpoint there was, in their order, is every one there is now.
    for (const table of ['functions', 'function_versions']) {
      await queryRunner.query(`UPDATE "${table}" SET "aws_endpoints" = array_append("aws_endpoints", 'sns') WHERE "aws_endpoints" @> '{${BEFORE.join()}}'`);
    }
    await queryRunner.query(`UPDATE "plans" SET "limits" = '{"topics": 0, "subscriptionsPerTopic": 20, "topicRequestsPerSecond": 100}'::jsonb || "limits"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`UPDATE "plans" SET "limits" = "limits" - '{topics,subscriptionsPerTopic,topicRequestsPerSecond}'::text[]`);
    for (const table of ['functions', 'function_versions']) {
      await queryRunner.query(`UPDATE "${table}" SET "aws_endpoints" = array_remove("aws_endpoints", 'sns') WHERE 'sns' = ANY("aws_endpoints")`);
    }
    await queryRunner.query(`DELETE FROM "key_uses" WHERE "service" = 'sns'`);
    await this.retype(queryRunner, BEFORE);
  }

  /** Each column's type made again with these services: PostgreSQL can't use a value added to a type in the transaction that adds it. */
  private async retype(queryRunner: QueryRunner, services: string[]): Promise<void> {
    for (const { table, column, list, byDefault } of COLUMNS) {
      const name = `${table}_${column}_enum`;
      const type = `"public"."${name}"${list ? '[]' : ''}`;
      await queryRunner.query(`ALTER TYPE "public"."${name}" RENAME TO "${name}_old"`);
      await queryRunner.query(`CREATE TYPE "public"."${name}" AS ENUM(${services.map((service) => `'${service}'`).join(', ')})`);
      if (byDefault) await queryRunner.query(`ALTER TABLE "${table}" ALTER COLUMN "${column}" DROP DEFAULT`);
      await queryRunner.query(`ALTER TABLE "${table}" ALTER COLUMN "${column}" TYPE ${type} USING "${column}"::"text"::${type}`);
      if (byDefault) await queryRunner.query(`ALTER TABLE "${table}" ALTER COLUMN "${column}" SET DEFAULT '{${services.join()}}'`);
      await queryRunner.query(`DROP TYPE "public"."${name}_old"`);
    }
  }
}
