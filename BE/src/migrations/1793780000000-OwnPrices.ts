import { MigrationInterface, QueryRunner } from 'typeorm';
import { Book, changePriceBooks, replacedBy, revertPriceBooks } from './price-book-change';

/**
 * FF's own prices, in TND, as its owner set them on 2026-12-26: a function's running time by the GB-second, on demand,
 * kept warm, and running on an instance kept warm; and what a bucket and a database hold, by the GB-month. One price
 * each, whatever the month's use.
 */
export const OWN_PRICES = {
  gbSecond: [{ upToGbSeconds: null, price: '0.00006' }],
  provisionedGbSecond: '0.000015',
  provisionedDurationGbSecond: '0.000035',
  bucketStorageGbMonth: [{ upToGbMonths: null, price: '0.4' }],
  databaseStorageGbMonth: '0.4',
} as const;

/** A book with FF's own prices in place of AWS's: its other prices and its free tier as they were, and nothing of AWS's in its source. */
export const withOwnPrices = (book: Book): Book => ({ ...book, source: { kind: 'manual' }, prices: { ...book.prices, ...OWN_PRICES } });

/** The same for a book that hasn't started, which keeps what it was. */
export const replacedByOwnPrices = (book: Book): Book => replacedBy(withOwnPrices, book);

/**
 * FF's prices stop being AWS's in dinars. Where FF has accounts, a book of FF's own follows from the next whole hour
 * (UTC), since a started book never changes. Where it has none, a new installation, nothing is used yet, and FF's own
 * come with the book that starts next month, as each price after the first came. Either way every book that hasn't
 * started yet takes FF's own, and keeps what it was in its source, for the way back. Where an operator has made a book
 * of other prices than AWS's, FF's prices are that operator's already: nothing changes.
 * Down: the book made here goes, and the others get back what they were; one that has started stays, as its trigger
 * refuses to let it go.
 */
export class OwnPrices1793780000000 implements MigrationInterface {
  name = 'OwnPrices1793780000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await changePriceBooks(queryRunner, (books) => books.every((book) => book.prices.source.kind === 'aws-lambda'), withOwnPrices);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await revertPriceBooks(queryRunner, { prices: OWN_PRICES });
  }
}
