import { QueryRunner } from 'typeorm';

/** A price book's document, as a migration changes it: src/billing/price-book.ts checks it whole. */
export type Book = { source: Record<string, unknown>; freeTier: Record<string, unknown>; prices: Record<string, unknown> };

/** A book as a change of prices finds it. */
export interface FoundBook {
  prices: Book;
  /** "system" for a book a migration made, else the operator who made it. */
  createdBy: string;
  /** It hasn't started: it can still be rewritten. */
  scheduled: boolean;
}

/** A book of FF's own prices, as the migrations that made them left it: made by one, or rewritten by one before it started. */
const ownAsLeft = ({ prices, createdBy }: FoundBook) => prices.source.kind === 'manual' && (createdBy === 'system' || 'replaced' in prices.source);

/** A book of AWS's prices in dinars that has started, as those of 2026: it keeps what it recorded. */
const startedIn2026 = ({ prices, scheduled }: FoundBook) => prices.source.kind === 'aws-lambda' && !scheduled;

/** Whether every book is FF's own, or of 2026: where an operator has made one of other prices, FF's prices are that operator's, and a migration changes none. */
export const areFfsOwn = (books: FoundBook[]): boolean => books.every((book) => ownAsLeft(book) || startedIn2026(book));

/** A book that hasn't started, changed: it keeps what it was in its source, for the way back. */
export const replacedBy = (change: (book: Book) => Book, book: Book): Book => {
  const changed = change(book);
  return { ...changed, source: { ...changed.source, replaced: book } };
};

/**
 * FF's prices change from the next whole hour (UTC), since a book that has started never changes. Every book that
 * hasn't started takes the change, and keeps what it was in its source. Where FF has accounts, a book with the change
 * follows the one in force, from that hour. Where it has none, a new installation, nothing is used yet, and the change
 * comes with the book that starts next, as each price after the first came. Where `applies` refuses the books found,
 * nothing changes.
 */
export async function changePriceBooks(queryRunner: QueryRunner, applies: (books: FoundBook[]) => boolean, change: (book: Book) => Book): Promise<void> {
  const books = (await queryRunner.query(
    `SELECT "id", "currency", "prices", "created_by", "valid_from" > now() AS "scheduled", "valid_from" > n."next" AS "later", "valid_from" = n."next" AS "starts_then", n."next",
            EXISTS (SELECT 1 FROM "accounts") AS "accounts"
       FROM "price_books", (SELECT (date_trunc('hour', now() AT TIME ZONE 'UTC') + interval '1 hour') AT TIME ZONE 'UTC' AS "next") n
      ORDER BY "valid_from"`,
  )) as Array<{ id: string; currency: string; prices: Book; created_by: string; scheduled: boolean; later: boolean; starts_then: boolean; next: Date; accounts: boolean }>;
  if (!applies(books.map((book) => ({ prices: book.prices, createdBy: book.created_by, scheduled: book.scheduled })))) return;
  for (const { id, prices } of books.filter((book) => book.scheduled)) {
    await queryRunner.query(`UPDATE "price_books" SET "prices" = $2 WHERE "id" = $1`, [id, JSON.stringify(replacedBy(change, prices))]);
  }
  const [valid] = books.filter((book) => !book.later).slice(-1);
  if (!valid?.accounts || valid.starts_then) return;
  await queryRunner.query(`INSERT INTO "price_books" ("currency", "valid_from", "prices", "created_by") VALUES ($1, $2, $3, 'system')`, [
    valid.currency,
    valid.next,
    JSON.stringify(change(valid.prices)),
  ]);
}

/**
 * The way back from a change: the books that haven't started get back what they were, and the one the change made
 * goes. `left` is what the change left in a book, which only its books contain. A book that has started stays, as its
 * trigger refuses to let it go.
 */
export async function revertPriceBooks(queryRunner: QueryRunner, left: Partial<Book>): Promise<void> {
  const holds = JSON.stringify(left);
  await queryRunner.query(`UPDATE "price_books" SET "prices" = "prices" -> 'source' -> 'replaced' WHERE "valid_from" > now() AND "prices" -> 'source' ? 'replaced' AND "prices" @> $1::jsonb`, [
    holds,
  ]);
  await queryRunner.query(
    `DELETE FROM "price_books" WHERE "valid_from" > now() AND "created_by" = 'system' AND "prices" -> 'source' = '{"kind": "manual"}' AND "prices" @> $1::jsonb`,
    [holds],
  );
}
