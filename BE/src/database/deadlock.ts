import { DataSource, EntityManager, QueryFailedError } from 'typeorm';

/** PostgreSQL's code for the transaction it ends when two wait for each other. */
const DEADLOCK_DETECTED = '40P01';
/** One that is ended this often in a row is no chance meeting: its error is its caller's. */
const MOST_TRIES = 3;

const isDeadlock = (error: unknown): boolean => error instanceof QueryFailedError && (error.driverError as { code?: unknown }).code === DEADLOCK_DETECTED;

/**
 * Runs `write` in a transaction, and from its start again when PostgreSQL
 * ended it so that another one, which it waited for and which waited for it,
 * could go on: nothing it wrote was kept, nor is what it left for its commit
 * (afterCommit). For a transaction that writes to several queues in more than
 * one statement: their counters are taken in one order within a statement, and
 * in none across them.
 */
export async function transactionPastDeadlocks<T>(dataSource: DataSource, write: (manager: EntityManager) => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await dataSource.transaction(write);
    } catch (error) {
      if (tries >= MOST_TRIES || !isDeadlock(error)) throw error;
    }
  }
}
