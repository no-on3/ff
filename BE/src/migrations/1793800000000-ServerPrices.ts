import { MigrationInterface, QueryRunner } from 'typeorm';
import { Book, FoundBook, changePriceBooks, replacedBy, revertPriceBooks } from './price-book-change';

/**
 * The prices that were still AWS's in dinars, as FF's own: round figures, made from what FF's own server costs a month
 * and what it carries. A call to a function, a bucket's requests by their two classes, a queue's requests, a cache's
 * memory by the hour, and mail by the recipient and by the GB attached. One price each, whatever the month's use: the
 * queues' tiers go.
 */
export const SERVER_PRICES = {
  requestsPerMillion: '1',
  requestsTier1PerThousand: '0.01',
  requestsTier2PerThousand: '0.001',
  queueRequestsPerMillion: [{ upToRequests: null, price: '2' }],
  cacheGbHour: '0.07',
  emailRecipientsPerThousand: '1',
  emailAttachmentsGb: '0.4',
} as const;

/**
 * What an account uses free each month: running time alone, 10,000 GB-seconds of it. Calls, a bucket's storage and
 * its requests, a queue's requests and a database's storage are billed from the first unit: each of their sizes is 0
 * here, not left out, as a book that follows one with a size must have it too.
 */
export const SERVER_FREE_TIER = {
  gbSeconds: 10_000,
  requests: 0,
  databaseStorageGbMonths: 0,
  bucketStorageGbMonths: 0,
  requestsTier1: 0,
  requestsTier2: 0,
  queueRequests: 0,
} as const;

/** A book with these prices and these free sizes in place of what it had: its other prices as they were. */
export const withServerPrices = (book: Book): Book => ({
  ...book,
  source: { kind: 'manual' },
  freeTier: { ...book.freeTier, ...SERVER_FREE_TIER },
  prices: { ...book.prices, ...SERVER_PRICES },
});

/** The same for a book that hasn't started, which keeps what it was. */
export const replacedByServerPrices = (book: Book): Book => replacedBy(withServerPrices, book);

/** A book of FF's own prices, as the migration of its first own prices left it: made by it, or rewritten by it before it started. */
const ownAsLeft = ({ prices, createdBy }: FoundBook) => prices.source.kind === 'manual' && (createdBy === 'system' || 'replaced' in prices.source);

/** A book of AWS's prices in dinars that has started, as those of 2026: it keeps what it recorded. */
const startedIn2026 = ({ prices, scheduled }: FoundBook) => prices.source.kind === 'aws-lambda' && !scheduled;

/**
 * Every price FF asks is its own, and running time alone has a free size. Where FF has accounts, a book with these
 * prices and sizes follows the one in force from the next whole hour (UTC); on a new installation they come with the book that starts next; every book that hasn't
 * started takes them and keeps what it was. Where an operator has made a book of other prices, FF's prices are that
 * operator's already: nothing changes.
 * Down: the book made here goes, and the others get back what they were; one that has started stays.
 */
export class ServerPrices1793800000000 implements MigrationInterface {
  name = 'ServerPrices1793800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await changePriceBooks(queryRunner, (books) => books.every((book) => ownAsLeft(book) || startedIn2026(book)), withServerPrices);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await revertPriceBooks(queryRunner, { prices: SERVER_PRICES, freeTier: SERVER_FREE_TIER });
  }
}
