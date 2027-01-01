import { Logger } from '@nestjs/common';
import { EntityManager, EntitySubscriberInterface, EventSubscriber, QueryRunner, TransactionCommitEvent, TransactionRollbackEvent } from 'typeorm';
import { describeError } from '../common/describe-error';

/** What waits for each transaction under way to commit, by the connection it runs on. */
const waiting = new WeakMap<QueryRunner, Array<() => void>>();

/**
 * Runs `work` once the transaction `manager` writes in has committed, and
 * never when it rolled back; at once when it writes in none, each of its
 * statements having committed by itself. For what the rest of the platform is
 * told of a write, or counts of it, which is true only once the write is kept:
 * whoever writes says it there, and whoever opened the transaction has nothing
 * to remember.
 */
export function afterCommit(manager: EntityManager, work: () => void): void {
  const runner = manager.queryRunner;
  if (!runner?.isTransactionActive) return work();
  const works = waiting.get(runner);
  if (works) works.push(work);
  else waiting.set(runner, [work]);
}

/** Tells afterCommit() how each transaction of the backend's connection ended; registered with the connection (database.options.ts). */
@EventSubscriber()
export class AfterCommitSubscriber implements EntitySubscriberInterface {
  private readonly logger = new Logger(AfterCommitSubscriber.name);

  afterTransactionCommit({ queryRunner }: TransactionCommitEvent): void {
    // A transaction inside another ends as a savepoint: what it wrote waits for the one around it.
    if (queryRunner.isTransactionActive) return;
    const works = waiting.get(queryRunner) ?? [];
    waiting.delete(queryRunner);
    for (const work of works) {
      try {
        work();
      } catch (error) {
        // Thrown on, it would make a transaction that committed look as if it had not.
        this.logger.error(`What follows a write failed, and the write stands: ${describeError(error)}`);
      }
    }
  }

  /** The works of a savepoint rolled back stay with the transaction around it: they tell more than was written, never less. */
  afterTransactionRollback({ queryRunner }: TransactionRollbackEvent): void {
    if (!queryRunner.isTransactionActive) waiting.delete(queryRunner);
  }
}
