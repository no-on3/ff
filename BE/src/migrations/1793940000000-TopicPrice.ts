import { MigrationInterface, QueryRunner } from 'typeorm';
import { Book, areFfsOwn, changePriceBooks, revertPriceBooks } from './price-book-change';

/** A topic's requests, at the price of a queue's: what FF's own server carries is the same for both. Nothing free, and one price whatever the month's use. */
export const TOPIC_PRICES = { topicRequestsPerMillion: '2' } as const;

/** A book with the topics' price beside those it had. */
export const withTopicPrice = (book: Book): Book => ({ ...book, source: { kind: 'manual' }, prices: { ...book.prices, ...TOPIC_PRICES } });

/**
 * Topics' requests are rated and billed: a kind of their own in the hourly sums, and their price from the next whole
 * hour (UTC), in a book that follows the one in force, as FF's prices change (price-book-change.ts). Where an operator
 * has made a book of other prices, none gets it: topics cost nothing there until that operator gives them a price.
 * Down: refused once an hour of a topic is rated, as those are billed records.
 */
export class TopicPrice1793940000000 implements MigrationInterface {
  name = 'TopicPrice1793940000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "resource_usage_hourly" DROP CONSTRAINT "CHK_9bcd4c64a9be263f74c4b82073"`);
    await queryRunner.query(`ALTER TABLE "resource_usage_hourly" ADD CONSTRAINT "CHK_2eda43b9e8edabd0069c533061" CHECK ("kind" IN ('database', 'bucket', 'queue', 'cache', 'email', 'topic'))`);
    await changePriceBooks(queryRunner, areFfsOwn, withTopicPrice);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const [{ rated }] = (await queryRunner.query(`SELECT count(*)::int AS "rated" FROM "resource_usage_hourly" WHERE "kind" = 'topic'`)) as Array<{ rated: number }>;
    if (rated > 0) throw new Error(`${rated} hour(s) of topics were rated: they are billed records, and reverting would drop them`);
    await revertPriceBooks(queryRunner, { prices: TOPIC_PRICES });
    await queryRunner.query(`ALTER TABLE "resource_usage_hourly" DROP CONSTRAINT "CHK_2eda43b9e8edabd0069c533061"`);
    await queryRunner.query(`ALTER TABLE "resource_usage_hourly" ADD CONSTRAINT "CHK_9bcd4c64a9be263f74c4b82073" CHECK ("kind" IN ('database', 'bucket', 'queue', 'cache', 'email'))`);
  }
}
