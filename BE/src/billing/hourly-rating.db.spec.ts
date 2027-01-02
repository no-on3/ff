/**
 * L2: the hourly rating (client-readiness plan, P-32, D9) against a real
 * PostgreSQL server, in scratch databases that are dropped after: an hour's
 * charge is the account's month so far, rated and rounded once, less the
 * month's earlier charges; hours rated again, a price change at a whole hour,
 * the free tier at a month's start, minInstances and the monthly fee, shadow
 * mode, and the parent's reconciliation criterion (rated usage equals raw
 * usage); customers' databases, from their hourly samples to the month's
 * statement, their buckets, their queues, their caches and their mail; then the job: settling,
 * catching up, two backends at once, and what an account reads of its money.
 *   docker compose up -d --wait postgres && npm run test:db
 */
import 'dotenv/config';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { Account, AccountStatus } from '../accounts/entities/account.entity';
import { DEFAULT_SETTINGS } from '../admin/platform-settings';
import { PlatformSettingsService } from '../admin/platform-settings.service';
import { AuditEntry } from '../audit/audit-entry.entity';
import { AuditService } from '../audit/audit.service';
import { databaseConfiguration } from '../config/configuration';
import { createScratchDatabase } from '../database/scratch-database';
import { monthPartitions } from '../usage/usage.service';
import { ObjectStoreService } from '../object-store/object-store.service';
import { FIRST_PRICE_BOOK } from '../migrations/1792235773406-PriceBooks';
import { BillingService } from './billing.service';
import { CreditService } from './credit.service';
import { Currency } from './currency.entity';
import { HourlyRatingService } from './hourly-rating.service';
import { InvoicesService } from './invoices/invoices.service';
import { pdfRows } from './invoices/pdf-text';
import { LedgerEvents } from './ledger/ledger-events';
import { LedgerService } from './ledger/ledger.service';
import { PriceBook } from './price-book.entity';
import { PriceDocument } from './price-book';
import { PricingService } from './pricing.service';
import { HOUR_MS } from './rating-hours';
import { ReconciledAccount, reconcile, reconciled } from './reconciliation';
import { DEFAULT_PLAN } from '../plans/plan-limits';

const run = process.env.FF_DB_IT === '1' ? describe : describe.skip;
/**
 * The year after next: its books start in the future whenever the tests run, as the database requires of a new book,
 * and after those the migrations add from next month's first hour, which in December is next year's January 1st,
 * the very hour the January below starts its own book.
 */
const Y = new Date().getUTCFullYear() + 2;
const at = (iso: string) => new Date(`${Y}-${iso}Z`);
const MINUTE = 60_000;
const SETTLE = 33 * MINUTE;

/** A scratch database with the services the rating needs, shadow mode as each test sets it. */
async function ratingWorld() {
  const db = await createScratchDatabase(databaseConfiguration(), 'ff_test');
  await db.dataSource.runMigrations({ transaction: 'each' });
  await monthPartitions(
    db.dataSource,
    Array.from({ length: 9 }, (_unused, index) => `${Y}-${String(index + 1).padStart(2, '0')}`),
  );
  const ds = db.dataSource;
  const state = { shadow: true };
  const settings = { get: async () => ({ ...DEFAULT_SETTINGS, billingShadowMode: state.shadow }) } as unknown as PlatformSettingsService;
  const config = { get: (_key: string, fallback?: unknown) => fallback } as unknown as ConfigService; // a 90 s cold start: 33 min to settle
  const pricing = new PricingService(ds.getRepository(PriceBook), ds.getRepository(Currency));
  const ledger = new LedgerService(ds);
  const newRating = () => new HourlyRatingService(ds, pricing, ledger, settings, config);
  let n = 0;
  const query = <T = unknown>(sql: string, parameters?: unknown[]) => ds.query<T>(sql, parameters);
  return {
    db,
    state,
    pricing,
    ledger,
    rating: newRating(),
    newRating,
    billing: new BillingService(ds, new CreditService(ds, settings, new LedgerEvents(ds)), settings, new AuditService(ds.getRepository(AuditEntry))),
    query,
    async account(): Promise<string> {
      const id = String(600000000000 + ++n);
      await ds.getRepository(Account).save({ id, name: `Account ${n}`, planId: DEFAULT_PLAN, status: AccountStatus.ACTIVE });
      return id;
    },
    /** A call that started at `start`, billed as given. */
    call: (accountId: string, functionId: string, start: Date, fields: { billedMs?: number; memoryMb?: number; minInstances?: number; status?: string } = {}) =>
      query(
        `INSERT INTO usage_records (request_id, started_at, ended_at, account_id, function_id, function_name, runtime, memory_mb, min_instances, duration_ms, billed_ms, status)
         VALUES (gen_random_uuid(), $1, $1, $2, $3, 'fn', 'nodejs', $4, $5, $6::numeric, $6::int, $7)`,
        [start, accountId, functionId, fields.memoryMb ?? 128, fields.minInstances ?? 0, fields.billedMs ?? 0, fields.status ?? 'success'],
      ),
    /** A customer's database's hourly sample: its name and size then. */
    databaseSample: (accountId: string, databaseId: string, name: string, hour: Date, sizeBytes: bigint) =>
      query('INSERT INTO database_samples (database_id, hour, account_id, name, size_bytes, connections) VALUES ($1, $2, $3, $4, $5, 1)', [
        databaseId,
        hour,
        accountId,
        name,
        sizeBytes.toString(),
      ]),
    /** A customer's bucket's hourly sample: its name, what it held, and its objects then. */
    bucketSample: (accountId: string, bucketId: string, name: string, hour: Date, sizeBytes: bigint) =>
      query('INSERT INTO bucket_samples (bucket_id, hour, account_id, name, size_bytes, objects) VALUES ($1, $2, $3, $4, $5, 10)', [
        bucketId,
        hour,
        accountId,
        name,
        sizeBytes.toString(),
      ]),
    /** A bucket's requests of one class in one minute, as a front door writes them. */
    bucketRequests: (accountId: string, bucketId: string, name: string, minute: Date, kind: 'tier1' | 'tier2' | 'free', requests: number) =>
      query(
        `INSERT INTO storage_request_counts (bucket_id, minute, class, writer, account_id, name, requests, gets, puts, errors4xx, errors5xx, bytes_in, bytes_out)
         VALUES ($1, $2, $3, gen_random_uuid(), $4, $5, $6, 0, 0, 0, 0, 0, 0)`,
        [bucketId, minute, kind, accountId, name, requests],
      ),
    /** A customer's cache's hourly sample: its name and memory, the plan's, then; what its keys use doesn't count. */
    cacheSample: (accountId: string, cacheId: string, name: string, hour: Date, memoryMb: number) =>
      query(
        `INSERT INTO cache_samples (cache_id, hour, account_id, name, memory_mb, bytes_used, connections, hits, misses, evictions, process_started_at)
         VALUES ($1, $2, $3, $4, $5, 1000, 1, 0, 0, 0, $2)`,
        [cacheId, hour, accountId, name, memoryMb],
      ),
    /** A message's billing record: the domain or address it went from, its recipients and its attachments' bytes. */
    emailSend: (accountId: string, identity: string, sentAt: Date, recipients: number, attachmentBytes = 0) =>
      query(
        `INSERT INTO email_sends (message_id, sent_at, account_id, identity, recipients, attachment_bytes) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5)`,
        [sentAt, accountId, identity, recipients, attachmentBytes],
      ),
    queueRequests: (accountId: string, queueId: string, name: string, minute: Date, requests: number, deleted = 0) =>
      query(
        `INSERT INTO queue_request_counts (queue_id, minute, writer, account_id, name, requests, sent, received, deleted, empty_receives, sent_bytes, sent_max_bytes)
         VALUES ($1, $2, gen_random_uuid(), $3, $4, $5, 0, 0, $6, 0, 0, 0)`,
        [queueId, minute, accountId, name, requests, deleted],
      ),
    /** A topic's requests in one minute, as one backend counts them. */
    topicRequests: (accountId: string, topicId: string, name: string, minute: Date, requests: number, delivered = 0) =>
      query(
        `INSERT INTO topic_request_counts (topic_id, minute, writer, account_id, name, requests, published, published_bytes, published_max_bytes, delivered, failed)
         VALUES ($1, $2, gen_random_uuid(), $3, $4, $5, 0, 0, 0, $6, 0)`,
        [topicId, minute, accountId, name, requests, delivered],
      ),
    sample: (accountId: string, functionId: string, minute: Date, instances: number, minInstances: number, memoryMb: number) =>
      query('INSERT INTO capacity_samples (function_id, minute, account_id, instances, min_instances, memory_mb) VALUES ($1, $2, $3, $4, $5, $6)', [
        functionId,
        minute,
        accountId,
        instances,
        minInstances,
        memoryMb,
      ]),
    /** A book from `validFrom`, on the first book's, with these prices and free tier. */
    addBook: (validFrom: Date, prices: Partial<PriceDocument['prices']>, freeTier: PriceDocument['freeTier'] = { requests: 0, gbSeconds: 0 }) =>
      ds.getRepository(PriceBook).save({
        currency: 'TND',
        validFrom,
        prices: { ...FIRST_PRICE_BOOK, source: { kind: 'test' }, freeTier, prices: { ...FIRST_PRICE_BOOK.prices, ...prices } },
        createdBy: 'test',
      }),
    /** The hour before `first` rated, as a previous run leaves it: rating starts at `first`. */
    startAt: (first: Date) => query(`INSERT INTO rating_runs (hour, accounts, shadow) VALUES ($1, 0, true)`, [new Date(first.getTime() - HOUR_MS)]),
    /** An account's charges, hour by hour: [hour, charge, month so far, shadow, debited]. */
    charges: async (accountId: string) =>
      (
        await query<Array<{ hour: Date; amount: string; mtd: string; shadow: boolean; debited: boolean }>>(
          `SELECT hour, amount_minor::text AS amount, month_to_date_minor::text AS mtd, shadow, ledger_transaction_id IS NOT NULL AS debited
             FROM usage_charges WHERE account_id = $1 ORDER BY hour`,
          [accountId],
        )
      ).map((row) => [row.hour.toISOString().slice(5, 13), Number(row.amount), Number(row.mtd), row.shadow, row.debited]),
  };
}
/** Prices that make the arithmetic plain: only requests cost, at this price per million. */
const REQUESTS_ONLY = (perMillion: string): Partial<PriceDocument['prices']> => ({ requestsPerMillion: perMillion, gbSecond: [{ upToGbSeconds: null, price: '0' }] });

run('the hourly rating (L2, P-32)', () => {
  let w: Awaited<ReturnType<typeof ratingWorld>>;
  /** Rates `count` hours from `first`, in order. */
  const rateHours = async (first: Date, count: number) => {
    for (let i = 0; i < count; i++) await w.rating.rateHour(new Date(first.getTime() + i * HOUR_MS));
  };

  beforeAll(async () => {
    w = await ratingWorld();
  });

  afterAll(async () => {
    await w?.db.drop();
  });

  describe('January: the month so far, rounded once, and debited', () => {
    const first = at('01-01T00:00:00');
    let a: string;
    let b: string;
    let idle: string;
    const fnA = randomUUID();

    beforeAll(async () => {
      await w.addBook(first, REQUESTS_ONLY('400')); // 0.0004 TND a request, no free tier
      [a, b, idle] = [await w.account(), await w.account(), await w.account()];
      // a: a call at 00:10, 01:10 and 02:10, none at 03:00, two at 04:10; b: three at 02:30.
      for (const time of ['00:10', '01:10', '02:10', '04:10', '04:20']) await w.call(a, fnA, at(`01-01T${time}:00`));
      const fnB = randomUUID();
      for (const time of ['02:30', '02:31', '02:32']) await w.call(b, fnB, at(`01-01T${time}:00`));
      await w.startAt(first);
      w.state.shadow = false;
      await rateHours(first, 5);
    });

    it('charges each hour the month so far, rounded once, less what earlier hours were charged: 0.0004 TND a call gives 0, 1, 0, -, 1 millimes', async () => {
      expect(await w.charges(a)).toEqual([
        ['01-01T00', 0, 0, false, false], // 0.0004: rounds to 0, and nothing is debited
        ['01-01T01', 1, 1, false, true], // 0.0008: 1 millime
        ['01-01T02', 0, 1, false, false], // 0.0012
        // 03:00: no usage, no charge
        ['01-01T04', 1, 2, false, true], // 0.0020; rounded hour by hour, the hours would give 1 in all
      ]);
      expect(await w.charges(b)).toEqual([['01-01T02', 1, 1, false, true]]); // 0.0012
      expect(await w.charges(idle)).toEqual([]);
    });

    it('debits each charge with one ledger transaction, keyed by account and hour, at the hour', async () => {
      const debits = await w.query(
        `SELECT t.kind, t.idempotency_key, t.occurred_at, t.metadata, e.amount_minor::text AS amount
           FROM ledger_transactions t JOIN ledger_entries e ON e.transaction_id = t.id
           JOIN ledger_accounts l ON l.id = e.ledger_account_id
          WHERE l.account_id = $1 ORDER BY t.occurred_at`,
        [a],
      );
      expect(debits).toEqual([
        { kind: 'usage', idempotency_key: `usage:${a}:${Y}-01-01T01`, occurred_at: at('01-01T01:00:00'), metadata: { hour: at('01-01T01:00:00').toISOString(), monthToDate: '0.001' }, amount: '-1' },
        { kind: 'usage', idempotency_key: `usage:${a}:${Y}-01-01T04`, occurred_at: at('01-01T04:00:00'), metadata: { hour: at('01-01T04:00:00').toISOString(), monthToDate: '0.002' }, amount: '-1' },
      ]);
      expect(await w.ledger.balance(a, 'TND')).toBe(-2n);
    });

    it('rates an hour once: again, it writes nothing', async () => {
      const count = () => w.query(`SELECT (SELECT count(*) FROM usage_hourly)::int AS h, (SELECT count(*) FROM usage_charges)::int AS c, (SELECT count(*) FROM ledger_transactions)::int AS t`);
      const before = await count();

      await w.rating.rateHour(at('01-01T04:00:00'));
      await w.rating.rateHour(at('01-01T00:00:00'));

      expect(await count()).toEqual(before);
      expect(await w.ledger.balance(a, 'TND')).toBe(-2n);
    });

    it("keeps each hour's sums, per function, as the rater takes them", async () => {
      const rows = await w.query(
        `SELECT hour, on_demand_requests::int AS requests, price_book_id = (SELECT id FROM price_books WHERE valid_from = $2) AS book
           FROM usage_hourly WHERE account_id = $1 ORDER BY hour`,
        [a, first],
      );
      expect(rows).toEqual([
        { hour: at('01-01T00:00:00'), requests: 1, book: true },
        { hour: at('01-01T01:00:00'), requests: 1, book: true },
        { hour: at('01-01T02:00:00'), requests: 1, book: true },
        { hour: at('01-01T04:00:00'), requests: 2, book: true },
      ]);
    });

    it('gives the account its balance and this month’s charges, and only its own transactions, newest first, a page at a time', async () => {
      const balance = await w.billing.balance(a, at('01-01T10:00:00'));
      expect(balance).toMatchObject({ currency: 'TND', balance: '-0.002', shadowMode: false, month: `${Y}-01`, charged: '0.002' });

      const firstPage = await w.billing.transactions(a, { limit: 1 });
      expect(firstPage.transactions.map((t) => [t.kind, t.occurredAt, t.amount, t.currency])).toEqual([['usage', at('01-01T04:00:00'), '-0.001', 'TND']]);
      const secondPage = await w.billing.transactions(a, { limit: 1, before: firstPage.next as string });
      expect([secondPage.transactions.map((t) => t.occurredAt), secondPage.next]).toEqual([[at('01-01T01:00:00')], null]);
      const ofB = await w.billing.transactions(b, { limit: 50 });
      expect([ofB.transactions.map((t) => [t.occurredAt, t.amount]), ofB.next]).toEqual([[[at('01-01T02:00:00'), '-0.001']], null]);
    });

    it('refuses an hour whose hour before is not rated: hours are rated in order', async () => {
      await expect(w.rating.rateHour(at('01-01T07:00:00'))).rejects.toThrow(
        `Rate ${at('01-01T06:00:00').toISOString()} before ${at('01-01T07:00:00').toISOString()}: hours are rated in order`,
      );
    });
  });

  describe('February: shadow mode, then debits', () => {
    it('records the charges of shadow mode without debiting them, and once it is off debits each hour its own charge only', async () => {
      const first = at('02-01T00:00:00');
      await w.addBook(first, REQUESTS_ONLY('1000000')); // 1 TND a request
      const a = await w.account();
      const fn = randomUUID();
      for (const time of ['00:05', '00:06', '01:05']) await w.call(a, fn, at(`02-01T${time}:00`));
      await w.startAt(first);

      w.state.shadow = true;
      await rateHours(first, 1);
      w.state.shadow = false;
      await rateHours(at('02-01T01:00:00'), 1);

      expect(await w.charges(a)).toEqual([
        ['02-01T00', 2000, 2000, true, false],
        ['02-01T01', 1000, 3000, false, true], // not 3.000: the shadow hour stays free
      ]);
      expect(await w.ledger.balance(a, 'TND')).toBe(-1000n);
      expect(await w.query(`SELECT hour, shadow FROM rating_runs WHERE hour >= $1 ORDER BY hour LIMIT 2`, [first])).toEqual([
        { hour: first, shadow: true },
        { hour: at('02-01T01:00:00'), shadow: false },
      ]);
    });
  });

  describe('March: a price change', () => {
    it("prices each hour with the book valid in it, either side of a change at a whole hour, and the month's fee with the first", async () => {
      await w.addBook(at('03-01T00:00:00'), REQUESTS_ONLY('1000000')); // 1 TND a request
      await w.addBook(at('03-10T12:00:00'), { ...REQUESTS_ONLY('2000000'), monthlyPlanFee: '9.000' }); // 2 TND from noon on the 10th; its fee from April
      const a = await w.account();
      const fn = randomUUID();
      await w.call(a, fn, at('03-10T11:59:59.999'));
      await w.call(a, fn, at('03-10T12:00:00'));
      await w.startAt(at('03-10T11:00:00'));
      w.state.shadow = false;

      await rateHours(at('03-10T11:00:00'), 2);

      expect(await w.charges(a)).toEqual([
        ['03-10T11', 1000, 1000, false, true],
        ['03-10T12', 2000, 3000, false, true],
      ]);
    });

    it('takes no book that starts within an hour: each hour has one book', async () => {
      for (const start of ['03-20T12:30:00', '03-20T12:00:00.500']) {
        await expect(w.addBook(at(start), REQUESTS_ONLY('1'))).rejects.toThrow(/violates check constraint/);
      }
    });
  });

  describe('April to May: the free tier', () => {
    it("counts the free tier again from a month's first hour", async () => {
      await w.addBook(at('04-01T00:00:00'), REQUESTS_ONLY('1000000'), { requests: 2, gbSeconds: 0 }); // 1 TND a request, the first two free
      const a = await w.account();
      const fn = randomUUID();
      for (const time of ['04-30T23:01', '04-30T23:02', '04-30T23:03', '05-01T00:01', '05-01T00:02', '05-01T00:03']) await w.call(a, fn, at(`${time}:00`));
      await w.startAt(at('04-30T23:00:00'));
      w.state.shadow = false;

      await rateHours(at('04-30T23:00:00'), 2);

      expect(await w.charges(a)).toEqual([
        ['04-30T23', 1000, 1000, false, true],
        ['05-01T00', 1000, 1000, false, true], // not 3.000: May's first two calls are free again
      ]);
    });
  });

  describe('June: minInstances and the monthly fee', () => {
    it('charges held minInstances and their calls at the provisioned prices, without the free tier, and the monthly fee once', async () => {
      const first = at('06-01T00:00:00');
      await w.addBook(
        first,
        {
          requestsPerMillion: '1000', // 0.001 TND a request
          gbSecond: [{ upToGbSeconds: null, price: '0.001' }],
          provisionedGbSecond: '0.001',
          provisionedDurationGbSecond: '0.002',
          monthlyPlanFee: '5.000',
        },
        { requests: 1_000_000, gbSeconds: 400_000 },
      );
      const a = await w.account();
      const [warm, cold] = [randomUUID(), randomUUID()];
      // warm: minInstances 1 of 1,024 MB, sampled at 00:00 and 00:01, then 01:00; two 1 s calls on it.
      for (const minute of ['00:00', '00:01', '01:00']) await w.sample(a, warm, at(`06-01T${minute}:00`), 1, 1, 1024);
      for (const time of ['00:10', '00:11']) await w.call(a, warm, at(`06-01T${time}:00`), { billedMs: 1000, memoryMb: 1024, minInstances: 1 });
      // cold: three calls the free tier covers; and a throttled one, which isn't billed.
      for (const time of ['00:20', '00:21', '00:22']) await w.call(a, cold, at(`06-01T${time}:00`), { billedMs: 100, memoryMb: 128 });
      await w.call(a, cold, at('06-01T00:23:00'), { billedMs: 5000, memoryMb: 128, status: 'throttled' });
      await w.startAt(first);
      w.state.shadow = false;

      await rateHours(first, 2);

      // 00:00: the fee 5.000, two held minutes 120 GB-s × 0.001 = 0.120, the warm calls 2 GB-s × 0.002 + 2 × 0.001 = 0.006.
      // 01:00: one held minute, 0.060.
      expect(await w.charges(a)).toEqual([
        ['06-01T00', 5126, 5126, false, true],
        ['06-01T01', 60, 5186, false, true],
      ]);
    });
  });

  describe('July: reconciliation', () => {
    const first = at('07-01T00:00:00');
    const accounts: string[] = [];

    beforeAll(async () => {
      // The first book's prices, three duration tiers, a minimum billed duration, and a small free tier, so every account pays something.
      await w.addBook(first, { minimumBilledMs: 1000 }, { requests: 10, gbSeconds: 1 });
      let seed = 42;
      const next = (below: number) => (seed = (seed * 16807) % 2147483647) % below; // Park and Miller: exact in a double
      const memories = [128, 256, 512, 1024, 2048];
      const statuses = ['success', 'success', 'success', 'error', 'timeout', 'throttled', 'lost', 'platform_error'];
      for (let i = 0; i < 3; i++) accounts.push(await w.account());
      for (const account of accounts) {
        const fns = [randomUUID(), randomUUID()];
        for (let hour = 0; hour < 6; hour++) {
          for (let c = 0; c < 4 + next(8); c++) {
            const start = new Date(first.getTime() + hour * HOUR_MS + next(3_600_000));
            await w.call(account, fns[next(2)], start, { billedMs: 1 + next(3000), memoryMb: memories[next(5)], minInstances: next(4) === 0 ? 1 : 0, status: statuses[next(8)] });
          }
          await w.sample(account, fns[0], new Date(first.getTime() + hour * HOUR_MS + next(60) * MINUTE), 2, 1, 512);
          await w.call(account, fns[1], new Date(first.getTime() + hour * HOUR_MS + 5 * MINUTE), { billedMs: 1, memoryMb: 10_240 }); // billed as 1 s: 0.0005 TND
        }
        await w.call(account, fns[0], at('07-01T09:00:00'), { billedMs: 600_000, memoryMb: 10_240 }); // after the last hour rated, not charged yet: 0.30 TND
      }
      await w.startAt(first);
      w.state.shadow = true;
      await rateHours(first, 6);
    });

    it("charges each account, to the millime, what its usage records and samples price to, and sums every billed call: the parent's criterion", async () => {
      const result = await reconcile(w.db.dataSource, w.pricing, `${Y}-07`);

      expect(result.ratedUntil).toEqual(at('07-01T06:00:00'));
      expect(result.accounts.map((account) => account.accountId)).toEqual(accounts);
      expect(result.accounts.filter((account) => !reconciled(account))).toEqual([]);
      expect(result.accounts.every((account) => account.chargedMinor > 0n && account.ratedRequests > 0n)).toBe(true);
    });

    it('shows a call whose record arrived after its hour was rated, which no charge includes', async () => {
      await w.call(accounts[1], randomUUID(), at('07-01T02:30:00'), { billedMs: 900_000, memoryMb: 10_240 }); // 9,000 GB-s: 0.4512 TND

      const result = await reconcile(w.db.dataSource, w.pricing, `${Y}-07`);

      const late = result.accounts[1];
      expect(reconciled(late)).toBe(false);
      // The month's total rounds once, so 0.4512 TND more moves it by 451 or 452 millimes.
      expect([late.rawRequests - late.ratedRequests, [451n, 452n].includes(late.estimatedMinor - late.chargedMinor)]).toEqual([1n, true]);
      expect(result.accounts.filter((account) => !reconciled(account)).map((account) => account.accountId)).toEqual([accounts[1]]);
    });
  });
});

run("the hourly rating of customers' databases (L2, ADR 0008)", () => {
  let w: Awaited<ReturnType<typeof ratingWorld>>;
  const first = at('09-01T00:00:00');
  const GIB = 1_073_741_824n;
  const [orders, audit] = [randomUUID(), randomUUID()];
  let a: string;

  beforeAll(async () => {
    w = await ratingWorld();
    // RDS's gp3 storage at its US$ price times 3.0080, 1 GB-month free, and calls free: only storage costs here.
    await w.addBook(first, { ...REQUESTS_ONLY('0'), databaseStorageGbMonth: '0.34592' }, { requests: 0, gbSeconds: 0, databaseStorageGbMonths: 1 });
    a = await w.account();
    // September has 720 hours: 720 GB for an hour is 1 GB-month. "orders" at 00:00 and 01:00; "audit", deleted since, at 01:00 only.
    await w.databaseSample(a, orders, 'orders', first, 720n * GIB);
    await w.databaseSample(a, orders, 'orders', at('09-01T01:00:00'), 720n * GIB);
    await w.databaseSample(a, audit, 'audit', at('09-01T01:00:00'), 360n * GIB);
    await w.call(a, randomUUID(), at('09-01T01:30:00'));
    await w.startAt(first);
    w.state.shadow = false;
    for (let i = 0; i < 3; i++) await w.rating.rateHour(new Date(first.getTime() + i * HOUR_MS));
  });

  afterAll(async () => {
    await w?.db.drop();
  });

  it('rates each database sampled in an hour by its size for the hour and its name then, beside the functions', async () => {
    const rows = await w.query(
      `SELECT hour, resource_id AS id, kind, name, byte_hours::text AS "byteHours", hours, price_book_id = (SELECT id FROM price_books WHERE valid_from = $2) AS book
         FROM resource_usage_hourly WHERE account_id = $1 ORDER BY hour, name`,
      [a, first],
    );

    expect(rows).toEqual([
      { hour: first, id: orders, kind: 'database', name: 'orders', byteHours: String(720n * GIB), hours: 1, book: true },
      { hour: at('09-01T01:00:00'), id: audit, kind: 'database', name: 'audit', byteHours: String(360n * GIB), hours: 1, book: true },
      { hour: at('09-01T01:00:00'), id: orders, kind: 'database', name: 'orders', byteHours: String(720n * GIB), hours: 1, book: true },
    ]);
    expect(await w.query(`SELECT on_demand_requests::int AS requests FROM usage_hourly WHERE account_id = $1`, [a])).toEqual([{ requests: 1 }]);
  });

  it('charges each hour the month so far less the free GB-month: nothing for the first, then 1.5 GB-months, and nothing for an hour without a sample', async () => {
    // 00:00: 1 GB-month, all free. 01:00: 2.5 GB-months, 1.5 past the free one: 0.51888 TND.
    expect(await w.charges(a)).toEqual([
      ['09-01T00', 0, 0, false, false],
      ['09-01T01', 519, 519, false, true],
    ]);
    expect(await w.ledger.balance(a, 'TND')).toBe(-519n);
  });

  it("lists them on the month's statement, by the name each had, with its GB-months and amount, and the free tier taken off", async () => {
    const config = { getOrThrow: () => ({ seller: { name: 'FF SARL', taxId: null, address: '1 rue du Lac, 1053 Tunis' }, bank: null }) } as unknown as ConfigService;
    const invoices = new InvoicesService(w.db.dataSource, w.ledger, w.pricing, {} as AuditService, {} as never, {} as ObjectStoreService, config);
    const now = at('09-02T00:00:00');

    const statement = await invoices.statementIn(w.db.dataSource.manager, a, `${Y}-09`, now);

    expect(statement.resources.map((r) => [r.kind, r.name, r.gbMonths, r.amountMinor])).toEqual([
      ['database', 'audit', '0.5', 173n], // 0.17296 TND
      ['database', 'orders', '2', 692n], // 0.69184 TND
    ]);
    expect([statement.usageMinor, statement.freeTierMinor, statement.totalMinor, statement.debitedMinor]).toEqual([865n, -346n, 519n, 519n]);
    const [page] = pdfRows(await invoices.statementPdf(a, `${Y}-09`, now)).map((rows) => rows.map((row) => row.replaceAll(String.fromCharCode(0xa0), ' ')));
    expect(page).toEqual(expect.arrayContaining(['Base de données | Go-mois | Montant HT', 'audit | 0,5 | 0,173 TND', 'orders | 2 | 0,692 TND', 'Total HT | 0,519 TND']));
  });

  it('reconciles them: the storage rated equals the storage sampled, and a sample written after its hour was rated shows', async () => {
    const before = await reconcile(w.db.dataSource, w.pricing, `${Y}-09`);
    expect(before.accounts.map((account) => [account.accountId, reconciled(account), account.ratedByteHours === 1800n * GIB])).toEqual([[a, true, true]]);

    await w.databaseSample(a, randomUUID(), 'late', first, 720n * GIB);

    const after = await reconcile(w.db.dataSource, w.pricing, `${Y}-09`);
    expect([reconciled(after.accounts[0]), after.accounts[0].sampledByteHours - after.accounts[0].ratedByteHours, after.accounts[0].estimatedMinor - after.accounts[0].chargedMinor]).toEqual([
      false,
      720n * GIB,
      346n,
    ]);
  });
});

run("the hourly rating of customers' buckets (L2, ADR 0009)", () => {
  let w: Awaited<ReturnType<typeof ratingWorld>>;
  const first = at('09-01T00:00:00');
  const GIB = 1_073_741_824n;
  const [photos, gone] = [randomUUID(), randomUUID()];
  let a: string;

  beforeAll(async () => {
    w = await ratingWorld();
    // Plain prices: storage 0.1 TND a GB-month, 0.01 a thousand of S3's first class of request, 0.001 of its second; free
    // each month, 1 GB-month, 1,000 and 10,000 of them; calls free: only buckets cost here.
    await w.addBook(
      first,
      { ...REQUESTS_ONLY('0'), bucketStorageGbMonth: [{ upToGbMonths: null, price: '0.1' }], requestsTier1PerThousand: '0.01', requestsTier2PerThousand: '0.001' },
      { requests: 0, gbSeconds: 0, bucketStorageGbMonths: 1, requestsTier1: 1000, requestsTier2: 10000 },
    );
    a = await w.account();
    // September has 720 hours: 720 GB for an hour is 1 GB-month. "photos" at 00:00 and 01:00; "gone", deleted since, at
    // 01:00 only; at 02:00 "photos" has requests and no sample. Deletes are free, and make no row of their own.
    await w.bucketSample(a, photos, 'photos', first, 720n * GIB);
    await w.bucketSample(a, photos, 'photos', at('09-01T01:00:00'), 720n * GIB);
    await w.bucketSample(a, gone, 'gone', at('09-01T01:00:00'), 360n * GIB);
    await w.bucketRequests(a, photos, 'photos', at('09-01T00:10:00'), 'tier1', 600);
    await w.bucketRequests(a, photos, 'photos', at('09-01T00:59:00'), 'tier2', 4000);
    await w.bucketRequests(a, photos, 'photos', at('09-01T01:20:00'), 'tier1', 900);
    await w.bucketRequests(a, photos, 'photos', at('09-01T01:21:00'), 'tier2', 8000);
    await w.bucketRequests(a, photos, 'photos', at('09-01T01:22:00'), 'free', 50);
    await w.bucketRequests(a, photos, 'photos', at('09-01T02:05:00'), 'tier1', 100);
    await w.bucketRequests(a, gone, 'gone', at('09-01T02:06:00'), 'free', 7);
    await w.startAt(first);
    w.state.shadow = false;
    for (let i = 0; i < 3; i++) await w.rating.rateHour(new Date(first.getTime() + i * HOUR_MS));
  });

  afterAll(async () => {
    await w?.db.drop();
  });

  it("rates each bucket's hour: what it held, sampled, and its requests by S3's two classes, deletes free; its name then", async () => {
    const rows = await w.query(
      `SELECT hour, resource_id AS id, kind, name, byte_hours::text AS "byteHours", hours, tier1_requests::int AS tier1, tier2_requests::int AS tier2
         FROM resource_usage_hourly WHERE account_id = $1 ORDER BY hour, name`,
      [a],
    );

    expect(rows).toEqual([
      { hour: first, id: photos, kind: 'bucket', name: 'photos', byteHours: String(720n * GIB), hours: 1, tier1: 600, tier2: 4000 },
      { hour: at('09-01T01:00:00'), id: gone, kind: 'bucket', name: 'gone', byteHours: String(360n * GIB), hours: 1, tier1: 0, tier2: 0 },
      { hour: at('09-01T01:00:00'), id: photos, kind: 'bucket', name: 'photos', byteHours: String(720n * GIB), hours: 1, tier1: 900, tier2: 8000 },
      { hour: at('09-01T02:00:00'), id: photos, kind: 'bucket', name: 'photos', byteHours: '0', hours: 0, tier1: 100, tier2: 0 },
    ]);
  });

  it('charges each hour the month so far less the free tier, storage and each class of request alike', async () => {
    // 00:00: everything within the free tier. 01:00: 2.5 GB-months, 1.5 past the free one (0.15 TND), 1,500 of the first class,
    // 500 past (0.005), 12,000 of the second, 2,000 past (0.002): 0.157. 02:00: 100 more of the first class, 0.001 more.
    expect(await w.charges(a)).toEqual([
      ['09-01T00', 0, 0, false, false],
      ['09-01T01', 157, 157, false, true],
      ['09-01T02', 1, 158, false, true],
    ]);
    expect(await w.ledger.balance(a, 'TND')).toBe(-158n);
  });

  it("lists them on the month's statement and its PDF, by the name each had, with GB-months, each class's requests and the amount", async () => {
    const config = { getOrThrow: () => ({ seller: { name: 'FF SARL', taxId: null, address: '1 rue du Lac, 1053 Tunis' }, bank: null }) } as unknown as ConfigService;
    const invoices = new InvoicesService(w.db.dataSource, w.ledger, w.pricing, {} as AuditService, {} as never, {} as ObjectStoreService, config);
    const now = at('09-02T00:00:00');

    const statement = await invoices.statementIn(w.db.dataSource.manager, a, `${Y}-09`, now);

    expect(statement.resources.map((r) => [r.kind, r.name, r.gbMonths, r.tier1Requests, r.tier2Requests, r.amountMinor])).toEqual([
      ['bucket', 'gone', '0.5', 0n, 0n, 50n],
      ['bucket', 'photos', '2', 1600n, 12000n, 228n], // 0.2 of storage, 0.016 and 0.012 of requests
    ]);
    expect([statement.usageMinor, statement.freeTierMinor, statement.totalMinor, statement.debitedMinor]).toEqual([278n, -120n, 158n, 158n]);
    const [page] = pdfRows(await invoices.statementPdf(a, `${Y}-09`, now)).map((rows) => rows.map((row) => row.replaceAll(String.fromCharCode(0xa0), ' ')));
    expect(page).toEqual(
      expect.arrayContaining(['Bucket | Go-mois | PUT, LIST… | GET… | Montant HT', 'gone | 0,5 | 0 | 0 | 0,050 TND', 'photos | 2 | 1 600 | 12 000 | 0,228 TND', 'Total HT | 0,158 TND']),
    );
    expect(page).not.toContain('Aucune consommation ce mois-ci.');
  });

  it("reconciles them: storage and requests rated equal those sampled and counted; a count written after its hour was rated shows", async () => {
    const before = await reconcile(w.db.dataSource, w.pricing, `${Y}-09`);
    expect(before.accounts.map((account) => [account.accountId, reconciled(account), account.ratedByteHours === 1800n * GIB, account.ratedStorageRequests])).toEqual([
      [a, true, true, 13600n],
    ]);

    await w.bucketRequests(a, photos, 'photos', at('09-01T00:30:00'), 'tier2', 500);

    const [after] = (await reconcile(w.db.dataSource, w.pricing, `${Y}-09`)).accounts;
    expect([reconciled(after), after.countedStorageRequests - after.ratedStorageRequests]).toEqual([false, 500n]);
  });
});

run("the hourly rating of customers' queues (L2, ADR 0010)", () => {
  let w: Awaited<ReturnType<typeof ratingWorld>>;
  const first = at('09-01T00:00:00');
  const [orders, gone] = [randomUUID(), randomUUID()];
  let a: string;

  beforeAll(async () => {
    w = await ratingWorld();
    // Plain prices: 0.4 TND a million requests, 0.2 past 3 million in the month; the first million free; calls free: only
    // queues cost here.
    await w.addBook(
      first,
      { ...REQUESTS_ONLY('0'), queueRequestsPerMillion: [{ upToRequests: 3_000_000, price: '0.4' }, { upToRequests: null, price: '0.2' }] },
      { requests: 0, gbSeconds: 0, queueRequests: 1_000_000 },
    );
    a = await w.account();
    // 00:00: 900,000 requests; 01:00: 2,100,000, two backends counting one minute; 02:00: 1,000,000. "gone" had only FF's
    // deletes after a function's batch, which aren't billed, and makes no row.
    await w.queueRequests(a, orders, 'orders', at('09-01T00:10:00'), 600_000);
    await w.queueRequests(a, orders, 'orders', at('09-01T00:59:00'), 300_000);
    await w.queueRequests(a, orders, 'orders', at('09-01T01:20:00'), 2_000_000);
    await w.queueRequests(a, orders, 'orders', at('09-01T01:20:00'), 100_000);
    await w.queueRequests(a, gone, 'gone', at('09-01T01:30:00'), 0, 5);
    await w.queueRequests(a, orders, 'orders', at('09-01T02:05:00'), 1_000_000);
    await w.startAt(first);
    w.state.shadow = false;
    for (let i = 0; i < 3; i++) await w.rating.rateHour(new Date(first.getTime() + i * HOUR_MS));
  });

  afterAll(async () => {
    await w?.db.drop();
  });

  it("rates each queue's hour by its requests, as SQS bills them, with its name then; one without any billed, none", async () => {
    const rows = await w.query(
      `SELECT hour, resource_id AS id, kind, name, byte_hours::int AS "byteHours", hours, tier1_requests::int AS tier1, tier2_requests::int AS tier2, requests::int AS requests
         FROM resource_usage_hourly WHERE account_id = $1 ORDER BY hour, name`,
      [a],
    );

    const row = (hour: Date, requests: number) => ({ hour, id: orders, kind: 'queue', name: 'orders', byteHours: 0, hours: 0, tier1: 0, tier2: 0, requests });
    expect(rows).toEqual([row(first, 900_000), row(at('09-01T01:00:00'), 2_100_000), row(at('09-01T02:00:00'), 1_000_000)]);
  });

  it('charges each hour the month so far less the free million, the requests past 3 million at the tier above', async () => {
    // 00:00: within the free million. 01:00: 3,000,000 so far, 2,000,000 past the free ones: 0.8 TND. 02:00: 1,000,000 more,
    // at 0.2: 0.2.
    expect(await w.charges(a)).toEqual([
      ['09-01T00', 0, 0, false, false],
      ['09-01T01', 800, 800, false, true],
      ['09-01T02', 200, 1000, false, true],
    ]);
    expect(await w.ledger.balance(a, 'TND')).toBe(-1000n);
  });

  it("lists them on the month's statement and its PDF, by name, with their requests and the amount before the free tier", async () => {
    const config = { getOrThrow: () => ({ seller: { name: 'FF SARL', taxId: null, address: '1 rue du Lac, 1053 Tunis' }, bank: null }) } as unknown as ConfigService;
    const invoices = new InvoicesService(w.db.dataSource, w.ledger, w.pricing, {} as AuditService, {} as never, {} as ObjectStoreService, config);
    const now = at('09-02T00:00:00');

    const statement = await invoices.statementIn(w.db.dataSource.manager, a, `${Y}-09`, now);

    expect(statement.resources.map((r) => [r.kind, r.name, r.requests, r.amountMinor])).toEqual([['queue', 'orders', 4_000_000n, 1_600n]]);
    expect([statement.usageMinor, statement.freeTierMinor, statement.volumeTiersMinor, statement.totalMinor, statement.debitedMinor]).toEqual([1_600n, -400n, -200n, 1_000n, 1_000n]);
    const [page] = pdfRows(await invoices.statementPdf(a, `${Y}-09`, now)).map((rows) => rows.map((row) => row.replaceAll(String.fromCharCode(0xa0), ' ')));
    expect(page).toEqual(expect.arrayContaining(["File d'attente | Requêtes | Montant HT", 'orders | 4 000 000 | 1,600 TND', 'Paliers de volume | -0,200 TND', 'Total HT | 1,000 TND']));
  });

  it('reconciles them: the requests rated equal those counted; a count written after its hour was rated shows', async () => {
    const before = await reconcile(w.db.dataSource, w.pricing, `${Y}-09`);
    expect(before.accounts.map((account) => [account.accountId, reconciled(account), account.ratedQueueRequests, account.countedQueueRequests])).toEqual([
      [a, true, 4_000_000n, 4_000_000n],
    ]);

    await w.queueRequests(a, orders, 'orders', at('09-01T00:30:00'), 500);

    const [after] = (await reconcile(w.db.dataSource, w.pricing, `${Y}-09`)).accounts;
    expect([reconciled(after), after.countedQueueRequests - after.ratedQueueRequests]).toEqual([false, 500n]);
  });

  it("counts the account among those that used something in the month, a price book's preview prices; not one whose queue had only deletes that cost nothing", async () => {
    const b = await w.account();
    await w.queueRequests(b, randomUUID(), 'drained', at('09-01T03:00:00'), 0, 5);

    expect(await w.pricing.accountsWithUsage(`${Y}-09`)).toEqual([a]);
  });
});

run("the hourly rating of customers' topics (L2, ADR 0021)", () => {
  let w: Awaited<ReturnType<typeof ratingWorld>>;
  const first = at('09-01T00:00:00');
  const [news, late] = [randomUUID(), randomUUID()];
  let a: string;

  beforeAll(async () => {
    w = await ratingWorld();
    // 2 TND a million requests to a topic, 1 to a queue; calls free: only topics and queues cost here.
    await w.addBook(first, { ...REQUESTS_ONLY('0'), queueRequestsPerMillion: [{ upToRequests: null, price: '1' }], topicRequestsPerMillion: '2' });
    a = await w.account();
    // 00:00: 500,000 requests, two backends counting; 01:00: 250,000, and a queue's 1,000,000. "late" only delivered a
    // message published before, which costs nothing, and makes no row.
    await w.topicRequests(a, news, 'news', at('09-01T00:10:00'), 300_000);
    await w.topicRequests(a, news, 'news', at('09-01T00:10:00'), 200_000);
    await w.topicRequests(a, news, 'news', at('09-01T01:20:00'), 250_000);
    await w.topicRequests(a, late, 'late', at('09-01T01:30:00'), 0, 3);
    await w.queueRequests(a, randomUUID(), 'orders', at('09-01T01:40:00'), 1_000_000);
    await w.startAt(first);
    w.state.shadow = false;
    for (let i = 0; i < 2; i++) await w.rating.rateHour(new Date(first.getTime() + i * HOUR_MS));
  });

  afterAll(async () => {
    await w?.db.drop();
  });

  it("rates each topic's hour by its requests, apart from the queues', and charges them at their own price", async () => {
    const rows = await w.query(`SELECT hour, kind, name, requests::int AS requests FROM resource_usage_hourly WHERE account_id = $1 ORDER BY hour, kind`, [a]);

    expect(rows).toEqual([
      { hour: first, kind: 'topic', name: 'news', requests: 500_000 },
      { hour: at('09-01T01:00:00'), kind: 'queue', name: 'orders', requests: 1_000_000 },
      { hour: at('09-01T01:00:00'), kind: 'topic', name: 'news', requests: 250_000 },
    ]);
    expect(await w.charges(a)).toEqual([
      ['09-01T00', 1000, 1000, false, true],
      ['09-01T01', 1500, 2500, false, true],
    ]);
  });

  it('reconciles them, apart from the queues\' requests; a count written after its hour was rated shows', async () => {
    const counts = (account: ReconciledAccount) => [reconciled(account), account.ratedTopicRequests, account.countedTopicRequests, account.ratedQueueRequests, account.countedQueueRequests];
    const before = await reconcile(w.db.dataSource, w.pricing, `${Y}-09`);
    expect(before.accounts.map(counts)).toEqual([[true, 750_000n, 750_000n, 1_000_000n, 1_000_000n]]);

    await w.topicRequests(a, news, 'news', at('09-01T00:30:00'), 500);

    const after = await reconcile(w.db.dataSource, w.pricing, `${Y}-09`);
    expect(after.accounts.map(counts)).toEqual([[false, 750_000n, 750_500n, 1_000_000n, 1_000_000n]]);
  });

  it('counts an account among those that used something for its topics\' requests alone; not for a delivery alone', async () => {
    const [asked, told] = [await w.account(), await w.account()];
    await w.topicRequests(asked, randomUUID(), 'asked', at('09-01T03:00:00'), 1);
    await w.topicRequests(told, randomUUID(), 'told', at('09-01T03:00:00'), 0, 1);

    expect((await w.pricing.accountsWithUsage(`${Y}-09`)).sort()).toEqual([a, asked].sort());
  });
});

run("the hourly rating of customers' mail (L2, ADR 0012)", () => {
  let w: Awaited<ReturnType<typeof ratingWorld>>;
  const first = at('09-01T00:00:00');
  let a: string;

  beforeAll(async () => {
    w = await ratingWorld();
    // Plain prices: 0.01 TND a recipient, 1 TND a GB of attachments; calls free: only mail costs here.
    await w.addBook(first, { ...REQUESTS_ONLY('0'), emailRecipientsPerThousand: '10', emailAttachmentsGb: '1' });
    a = await w.account();
    // 00:00: 100 recipients from the domain, 10 from an address; 01:00: 50 more from the domain, each with 1 MB attached.
    await w.emailSend(a, 'shop.example.tn', at('09-01T00:10:00'), 100);
    await w.emailSend(a, 'ana@example.tn', at('09-01T00:30:00'), 10);
    await w.emailSend(a, 'shop.example.tn', at('09-01T01:20:00'), 50, 1_048_576);
    await w.startAt(first);
    w.state.shadow = false;
    for (let i = 0; i < 2; i++) await w.rating.rateHour(new Date(first.getTime() + i * HOUR_MS));
  });

  afterAll(async () => {
    await w?.db.drop();
  });

  it("rates each hour's mail by the domain or address it went from: its recipients, and its attachments' bytes, each recipient's copy", async () => {
    const rows = await w.query(
      `SELECT hour, kind, name, byte_hours::int AS "byteHours", hours, requests::int AS requests, bytes::text AS bytes
         FROM resource_usage_hourly WHERE account_id = $1 ORDER BY hour, name`,
      [a],
    );

    const row = (hour: Date, name: string, requests: number, bytes: number) => ({ hour, kind: 'email', name, byteHours: 0, hours: 0, requests, bytes: String(bytes) });
    expect(rows).toEqual([row(first, 'ana@example.tn', 10, 0), row(first, 'shop.example.tn', 100, 0), row(at('09-01T01:00:00'), 'shop.example.tn', 50, 50 * 1_048_576)]);
    // One line in the bill for each identity, the same from hour to hour.
    const [{ lines }] = await w.query<Array<{ lines: number }>>(`SELECT count(DISTINCT resource_id)::int AS lines FROM resource_usage_hourly WHERE account_id = $1`, [a]);
    expect(lines).toBe(2);
  });

  it('charges each hour its recipients and its attachments by the GB, without a free tier', async () => {
    // 110 recipients: 1.100 TND; then 50 more and 50 MB attached: 0.500 + 0.048828125, the month 1.649 once rounded.
    expect(await w.charges(a)).toEqual([
      ['09-01T00', 1_100, 1_100, false, true],
      ['09-01T01', 549, 1_649, false, true],
    ]);
  });

  it("lists it on the month's statement and its PDF, by the domain or address, with its recipients, attachments' GB and amount", async () => {
    const config = { getOrThrow: () => ({ seller: { name: 'FF SARL', taxId: null, address: '1 rue du Lac, 1053 Tunis' }, bank: null }) } as unknown as ConfigService;
    const invoices = new InvoicesService(w.db.dataSource, w.ledger, w.pricing, {} as AuditService, {} as never, {} as ObjectStoreService, config);
    const now = at('09-02T00:00:00');

    const statement = await invoices.statementIn(w.db.dataSource.manager, a, `${Y}-09`, now);

    expect(statement.resources.map((r) => [r.kind, r.name, r.requests, r.attachmentsGb, r.amountMinor])).toEqual([
      ['email', 'ana@example.tn', 10n, '0', 100n],
      ['email', 'shop.example.tn', 150n, '0.048828', 1_549n],
    ]);
    const [page] = pdfRows(await invoices.statementPdf(a, `${Y}-09`, now)).map((rows) => rows.map((row) => row.replaceAll(String.fromCharCode(0xa0), ' ')));
    expect(page).toEqual(
      expect.arrayContaining([
        'Courrier envoyé de | Destinataires | Go joints | Montant HT',
        'ana@example.tn | 10 | 0 | 0,100 TND',
        'shop.example.tn | 150 | 0,048828 | 1,549 TND',
        'Total HT | 1,649 TND',
      ]),
    );
  });

  it('reconciles it: the recipients rated equal those sent; a message written after its hour was rated shows', async () => {
    const [before] = (await reconcile(w.db.dataSource, w.pricing, `${Y}-09`)).accounts;
    expect([before.accountId, reconciled(before), before.ratedEmailRecipients, before.countedEmailRecipients, before.ratedQueueRequests]).toEqual([a, true, 160n, 160n, 0n]);

    await w.emailSend(a, 'shop.example.tn', at('09-01T00:50:00'), 5);

    const [after] = (await reconcile(w.db.dataSource, w.pricing, `${Y}-09`)).accounts;
    expect([reconciled(after), after.countedEmailRecipients - after.ratedEmailRecipients]).toEqual([false, 5n]);
  });
});

run("the hourly rating of customers' caches (L2, ADR 0013)", () => {
  let w: Awaited<ReturnType<typeof ratingWorld>>;
  const first = at('09-01T00:00:00');
  const sessions = randomUUID();
  let a: string;

  beforeAll(async () => {
    w = await ratingWorld();
    // Plain prices: 0.8 TND a GB-hour of a cache's memory, so 0.05 an hour of 64 MB; calls free: only caches cost here.
    await w.addBook(first, { ...REQUESTS_ONLY('0'), cacheGbHour: '0.8' });
    a = await w.account();
    // 00:00 and 01:00 at 64 MB; 02:00 not sampled, its server down; 03:00 at 128 MB, its plan's memory raised.
    await w.cacheSample(a, sessions, 'sessions', first, 64);
    await w.cacheSample(a, sessions, 'sessions', at('09-01T01:00:00'), 64);
    await w.cacheSample(a, sessions, 'sessions', at('09-01T03:00:00'), 128);
    await w.startAt(first);
    w.state.shadow = false;
    for (let i = 0; i < 4; i++) await w.rating.rateHour(new Date(first.getTime() + i * HOUR_MS));
  });

  afterAll(async () => {
    await w?.db.drop();
  });

  it("rates each hour a cache was sampled in by its memory for that hour, as ElastiCache bills a node, with its name then; an hour not sampled, none", async () => {
    const rows = await w.query(
      `SELECT hour, resource_id AS id, kind, name, byte_hours::text AS "byteHours", hours, tier1_requests::int AS tier1, tier2_requests::int AS tier2, requests::int AS requests
         FROM resource_usage_hourly WHERE account_id = $1 ORDER BY hour`,
      [a],
    );

    const row = (hour: Date, mb: number) => ({ hour, id: sessions, kind: 'cache', name: 'sessions', byteHours: String(mb * 1_048_576), hours: 1, tier1: 0, tier2: 0, requests: 0 });
    expect(rows).toEqual([row(first, 64), row(at('09-01T01:00:00'), 64), row(at('09-01T03:00:00'), 128)]);
  });

  it('charges each hour sampled its memory by the GB-hour, without a free tier', async () => {
    expect(await w.charges(a)).toEqual([
      ['09-01T00', 50, 50, false, true],
      ['09-01T01', 50, 100, false, true],
      ['09-01T03', 100, 200, false, true],
    ]);
  });

  it("lists it on the month's statement and its PDF, by name, with its hours, GB-hours and amount", async () => {
    const config = { getOrThrow: () => ({ seller: { name: 'FF SARL', taxId: null, address: '1 rue du Lac, 1053 Tunis' }, bank: null }) } as unknown as ConfigService;
    const invoices = new InvoicesService(w.db.dataSource, w.ledger, w.pricing, {} as AuditService, {} as never, {} as ObjectStoreService, config);
    const now = at('09-02T00:00:00');

    const statement = await invoices.statementIn(w.db.dataSource.manager, a, `${Y}-09`, now);

    expect(statement.resources.map((r) => [r.kind, r.name, r.hours, r.gbHours, r.amountMinor])).toEqual([['cache', 'sessions', 3n, '0.25', 200n]]);
    const [page] = pdfRows(await invoices.statementPdf(a, `${Y}-09`, now)).map((rows) => rows.map((row) => row.replaceAll(String.fromCharCode(0xa0), ' ')));
    expect(page).toEqual(expect.arrayContaining(['Cache | Heures | Go-heures | Montant HT', 'sessions | 3 | 0,25 | 0,200 TND', 'Total HT | 0,200 TND']));
  });

  it('reconciles it: the memory rated equals the memory sampled; a sample written after its hour was rated shows', async () => {
    const [before] = (await reconcile(w.db.dataSource, w.pricing, `${Y}-09`)).accounts;
    expect([before.accountId, reconciled(before), before.ratedByteHours, before.sampledByteHours]).toEqual([a, true, 256n * 1_048_576n, 256n * 1_048_576n]);

    await w.cacheSample(a, sessions, 'sessions', at('09-01T02:00:00'), 64);

    const [after] = (await reconcile(w.db.dataSource, w.pricing, `${Y}-09`)).accounts;
    expect([reconciled(after), after.sampledByteHours - after.ratedByteHours]).toEqual([false, 64n * 1_048_576n]);
  });
});

run('the hourly rating, interrupted (L2, P-32)', () => {
  let w: Awaited<ReturnType<typeof ratingWorld>>;

  beforeAll(async () => {
    w = await ratingWorld();
  });

  afterAll(async () => {
    await w?.db.drop();
  });

  it('finishes an hour that a failure stopped half way, charging each account once', async () => {
    const hour = at('08-01T00:00:00');
    await w.addBook(hour, REQUESTS_ONLY('1000000'));
    const first = await w.account();
    const second = String(699999999999); // usage of an account that the database doesn't have yet: its charge fails
    await w.call(first, randomUUID(), at('08-01T00:10:00'));
    await w.call(second, randomUUID(), at('08-01T00:20:00'));
    await w.startAt(hour);
    w.state.shadow = false;

    await expect(w.rating.rateHour(hour)).rejects.toThrow(/violates foreign key constraint/);
    expect([await w.charges(first), await w.query(`SELECT count(*)::int AS n FROM rating_runs WHERE hour = $1`, [hour])]).toEqual([[['08-01T00', 1000, 1000, false, true]], [{ n: 0 }]]);

    await w.db.dataSource.getRepository(Account).save({ id: second, name: 'Late', planId: DEFAULT_PLAN, status: AccountStatus.ACTIVE });
    await w.rating.rateHour(hour);

    expect([await w.charges(first), await w.charges(second)]).toEqual([[['08-01T00', 1000, 1000, false, true]], [['08-01T00', 1000, 1000, false, true]]]);
    expect(await w.ledger.balance(first, 'TND')).toBe(-1000n);
  });
});

run('the hourly rating job (L2, P-32)', () => {
  let w: Awaited<ReturnType<typeof ratingWorld>>;
  let a: string;
  const fn = randomUUID();

  beforeAll(async () => {
    w = await ratingWorld();
    a = await w.account();
    // A call in each hour from 10:00 to 20:00, in January.
    for (let hour = 10; hour <= 20; hour++) await w.call(a, fn, at(`01-01T${hour}:30:00`));
  });

  afterAll(async () => {
    await w?.db.drop();
  });

  it('starts, on its first run, at the first book’s start, 1 October 2026', async () => {
    const hours = await w.rating.dueHours(new Date('2026-10-01T05:00:00Z'));

    expect(hours.map((hour) => hour.toISOString())).toEqual(['2026-10-01T00:00:00.000Z', '2026-10-01T01:00:00.000Z', '2026-10-01T02:00:00.000Z', '2026-10-01T03:00:00.000Z']);
  });

  it('rates an hour once it has settled, 33 minutes after its end, and not before', async () => {
    await w.startAt(at('01-01T10:00:00'));

    expect(await w.rating.rateDueHours(new Date(at('01-01T11:00:00').getTime() + SETTLE - 1))).toBe(0);
    expect(await w.rating.rateDueHours(new Date(at('01-01T11:00:00').getTime() + SETTLE))).toBe(1);
    expect(await w.query(`SELECT hour FROM usage_hourly WHERE account_id = $1`, [a])).toEqual([{ hour: at('01-01T10:00:00') }]);
  });

  it('catches up every hour it missed, in order, after a stop', async () => {
    expect(await w.rating.rateDueHours(at('01-01T15:40:00'))).toBe(4);

    expect((await w.query<Array<{ hour: Date }>>(`SELECT hour FROM rating_runs WHERE hour >= $1 ORDER BY hour`, [at('01-01T10:00:00')])).map((row) => row.hour)).toEqual(
      ['10', '11', '12', '13', '14'].map((hour) => at(`01-01T${hour}:00:00`)),
    );
  });

  it('rates each hour once when two backends take their turn at the same moment, or two turns come here at once', async () => {
    const [other, now] = [w.newRating(), at('01-01T20:40:00')];

    const [here, there] = await Promise.all([w.rating.rateDueHours(now), other.rateDueHours(now)]);

    expect([here + there, Math.min(here, there)]).toEqual([5, 0]);
    expect(await w.query(`SELECT hour::text FROM usage_charges WHERE account_id = $1 GROUP BY hour HAVING count(*) > 1`, [a])).toEqual([]);
    const [busy, idle] = await Promise.all([w.rating.rateDueHours(at('01-01T21:40:00')), w.rating.rateDueHours(at('01-01T21:40:00'))]);
    expect([busy, idle]).toEqual([1, 0]);
  });

  it('says how far the rating has come, in the balance', async () => {
    expect(await w.billing.balance(a, at('01-01T22:00:00'))).toMatchObject({ shadowMode: true, ratedUntil: at('01-01T21:00:00'), charged: '0.000' });
  });
});
