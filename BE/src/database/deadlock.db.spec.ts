/** A transaction run again once PostgreSQL ended it to break a deadlock, on two real ones (L2). */
import { EntityManager, QueryFailedError } from 'typeorm';
import { databaseConfiguration } from '../config/configuration';
import { afterCommit } from './after-commit';
import { transactionPastDeadlocks } from './deadlock';
import { ScratchDatabase, createScratchDatabase } from './scratch-database';

const run = process.env.FF_DB_IT === '1' ? describe : describe.skip;

run('a transaction past its deadlocks (L2)', () => {
  let db: ScratchDatabase;
  const add = (manager: EntityManager, name: string) => manager.query('UPDATE counters SET total = total + 1 WHERE name = $1', [name]);
  const totals = async () => (await db.dataSource.query<Array<{ total: number }>>('SELECT total FROM counters ORDER BY name')).map(({ total }) => total);

  beforeAll(async () => {
    db = await createScratchDatabase(databaseConfiguration(), 'ff_test');
    await db.dataSource.query('CREATE TABLE counters (name text PRIMARY KEY, total integer NOT NULL)');
  });
  beforeEach(() => db.dataSource.query(`INSERT INTO counters VALUES ('a', 0), ('b', 0) ON CONFLICT (name) DO UPDATE SET total = 0`));
  afterAll(() => db?.drop());

  it('keeps both of two that wait for each other, each written once, and what follows each run once', async () => {
    const release = { a: () => {}, b: () => {} };
    const held = { a: new Promise<void>((resolve) => (release.a = resolve)), b: new Promise<void>((resolve) => (release.b = resolve)) };
    const followed: string[] = [];
    let tries = 0;
    const cross = (first: 'a' | 'b', second: 'a' | 'b') =>
      transactionPastDeadlocks(db.dataSource, async (manager) => {
        tries += 1;
        await add(manager, first);
        afterCommit(manager, () => followed.push(first));
        release[first]();
        await held[second];
        await add(manager, second);
        return first;
      });

    expect(await Promise.all([cross('a', 'b'), cross('b', 'a')])).toEqual(['a', 'b']);
    expect([tries, await totals(), followed.sort()]).toEqual([3, [2, 2], ['a', 'b']]);
  });

  it('gives up on one that is ended each time, and never runs again what failed of itself', async () => {
    let tries = 0;
    const failing = (error: Error) =>
      transactionPastDeadlocks(db.dataSource, async (manager) => {
        tries += 1;
        await add(manager, 'a');
        throw error;
      });
    const deadlock = new QueryFailedError('UPDATE', [], Object.assign(new Error('deadlock detected'), { code: '40P01' }));

    await expect(failing(deadlock)).rejects.toBe(deadlock);
    expect(tries).toBe(3);
    await expect(failing(new Error('of itself'))).rejects.toThrow('of itself');
    expect([tries, await totals()]).toEqual([4, [0, 0]]);
  });
});
