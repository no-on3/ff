/** What waits for a transaction to commit, on TypeORM's own transactions (L2). */
import { Logger } from '@nestjs/common';
import { databaseConfiguration } from '../config/configuration';
import { afterCommit } from './after-commit';
import { ScratchDatabase, createScratchDatabase } from './scratch-database';

const run = process.env.FF_DB_IT === '1' ? describe : describe.skip;

run('afterCommit, in the database (L2)', () => {
  let db: ScratchDatabase;
  let done: string[];

  beforeAll(async () => {
    db = await createScratchDatabase(databaseConfiguration(), 'ff_test');
  });
  beforeEach(() => void (done = []));
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => db?.drop());

  it('runs at once outside a transaction, and inside one only once it has committed, in order', async () => {
    afterCommit(db.dataSource.manager, () => done.push('at once'));
    expect(done).toEqual(['at once']);

    await db.dataSource.transaction(async (manager) => {
      afterCommit(manager, () => done.push('first'));
      await manager.query('SELECT 1');
      afterCommit(manager, () => done.push('second'));
      expect(done).toEqual(['at once']);
    });
    expect(done).toEqual(['at once', 'first', 'second']);
  });

  it('never runs for a transaction rolled back, and nothing of it is left for the next on the same connection', async () => {
    const runner = db.dataSource.createQueryRunner();
    await runner.startTransaction();
    afterCommit(runner.manager, () => done.push('rolled back'));
    await runner.rollbackTransaction();
    await runner.startTransaction();
    afterCommit(runner.manager, () => done.push('committed'));
    await runner.commitTransaction();
    await runner.release();
    expect(done).toEqual(['committed']);
  });

  it('waits for the outer transaction when one runs inside another', async () => {
    await db.dataSource.transaction(async (outer) => {
      await outer.transaction(async (inner) => afterCommit(inner, () => done.push('inner')));
      expect(done).toEqual([]);
      await outer.transaction(async () => Promise.reject(new Error('the savepoint alone'))).catch(() => undefined);
      expect(done).toEqual([]);
    });
    expect(done).toEqual(['inner']);
  });

  it('says what failed after a commit, and lets the transaction stand and the others run', async () => {
    const said = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await expect(
      db.dataSource.transaction(async (manager) => {
        afterCommit(manager, () => {
          throw new Error('a counter');
        });
        afterCommit(manager, () => done.push('the next'));
        return 'kept';
      }),
    ).resolves.toBe('kept');
    expect([done, said.mock.calls]).toEqual([['the next'], [['What follows a write failed, and the write stands: a counter']]]);
  });
});
