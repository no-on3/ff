/**
 * L2: the migrations against a real PostgreSQL server: the compose database,
 * or whatever the DB_* variables (BE/.env) point to. Every case works in its own
 * scratch database, which is dropped afterwards, so the development database is
 * never touched.
 *   docker compose up -d --wait postgres && npm run test:db
 */
import 'dotenv/config';
import { DataSource } from 'typeorm';
import { Account, AccountStatus } from '../accounts/entities/account.entity';
import { LedgerTransactionKind } from '../billing/ledger/ledger-transaction.entity';
import { LedgerService } from '../billing/ledger/ledger.service';
import { databaseConfiguration } from '../config/configuration';
import { inlineCodeFacts } from '../functions/code-package';
import { FunctionInvocation, InvocationStatus } from '../functions/entities/function-invocation.entity';
import { Function, FunctionStatus, Runtime } from '../functions/entities/function.entity';
import { FunctionMetrics } from '../metrics/entities/function-metrics.entity';
import { MIGRATIONS } from '../migrations';
import { FIRST_PRICE_BOOK } from '../migrations/1792235773406-PriceBooks';
import { withStoragePrices } from '../migrations/1792727200566-DatabaseBilling';
import { withQueuePrices } from '../migrations/1792816013937-QueueBilling';
import { withCachePrices } from '../migrations/1793333328301-CacheMeasures';
import { withEmailPrices } from '../migrations/1793345460517-EmailBilling';
import { withEstimatePrices } from '../migrations/1793486079752-AwsEstimatePrices';
import { OWN_PRICES, replacedByOwnPrices } from '../migrations/1793780000000-OwnPrices';
import { replacedByServerPrices } from '../migrations/1793800000000-ServerPrices';
import { withTopicPrice } from '../migrations/1793940000000-TopicPrice';
import { Book, replacedBy } from '../migrations/price-book-change';
import { FIRST_OWN_BOOK, LAST_AWS_BOOK, OWN_BOOK, TOPIC_BOOK } from '../billing/test-fixtures';
import { DEFAULT_PLAN } from '../plans/plan-limits';
import { DEFAULT_LIMITS, DEFAULT_PLAN_NAME } from '../plans/test-fixtures';
import { PendingMigrationsError, assertSchemaUpToDate, pendingMigrations, schemaDrift } from './schema-check';
import { ScratchDatabase, createScratchDatabase, withScratchDatabase } from './scratch-database';

const run = process.env.FF_DB_IT === '1' ? describe : describe.skip;
// A test of a migration runs every migration up on a scratch database, then back down to its own: more steps with
// each migration added. The suite takes 90 s on GitHub's runners and 500 s on a loaded machine, where four of its
// tests took more than the 20 s the backend's tests are given each.
jest.setTimeout(120_000);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const migrationNames = MIGRATIONS.map((migration) => (new migration() as { name: string }).name);
/** A development account: functions belong to accounts since P-12. */
const ACCOUNT = '000000000001';

/** The plan every new account starts on, as the schema's migrations have left it: before the one that renamed it, "beta". */
async function defaultPlan(dataSource: DataSource): Promise<{ id: string; name: string; limits: Record<string, unknown> }> {
  const [plan] = await dataSource.query(`SELECT id, name, limits FROM plans WHERE id IN ($1, 'beta') ORDER BY id = 'beta' LIMIT 1`, [DEFAULT_PLAN]);
  return plan;
}

/** An account on the plan every new one starts on. */
const addAccount = async (dataSource: DataSource, id = ACCOUNT, name = 'A', status = 'active') =>
  dataSource.query(`INSERT INTO accounts (id, name, status, plan_id) VALUES ($1, $2, $3, $4)`, [id, name, status, (await defaultPlan(dataSource)).id]);

/** A plan "shop" beside the default one, with its limits but those given. */
const addShopPlan = async (dataSource: DataSource, own: Record<string, unknown>) =>
  dataSource.query(`INSERT INTO plans (id, name, limits) SELECT 'shop', 'Shop', limits || $2::jsonb FROM plans WHERE id = $1`, [(await defaultPlan(dataSource)).id, JSON.stringify(own)]);

/** A limit's value on the default plan and on "shop", null where a plan has none. */
async function limitOnBoth(dataSource: DataSource, limit: string): Promise<{ default: unknown; shop: unknown }> {
  const [shop] = await dataSource.query(`SELECT limits FROM plans WHERE id = 'shop'`);
  return { default: (await defaultPlan(dataSource)).limits[limit] ?? null, shop: shop.limits[limit] ?? null };
}

/** A book of FF's first own prices that hasn't started, as the migrations of the prices after them leave it: every other price FF's own, then the topics'. */
const withLastPrices = (book: Book) => replacedBy(withTopicPrice, replacedByServerPrices(book));

/**
 * A book with mail's prices that hasn't started, as the last migrations of the prices leave it: what AWS bills that FF
 * doesn't recorded, then FF's own prices in its place, its first five, then all the others.
 */
const withLatestPrices = (book: Parameters<typeof withEstimatePrices>[0]) => withLastPrices(replacedByOwnPrices(withEstimatePrices(book)));

/** Undoes migrations, newest first, until `name` is the newest one applied: later migrations don't change where a test starts. */
async function migrateDownTo(dataSource: DataSource, name: string): Promise<void> {
  for (;;) {
    const [newest] = await dataSource.query('SELECT name FROM migrations ORDER BY id DESC LIMIT 1');
    if (!newest) throw new Error(`${name} is not applied`);
    if (newest.name === name) return;
    await dataSource.undoLastMigration({ transaction: 'each' });
  }
}
/** Applies the migrations that wait up to the named one, as a database whose backend stops there has them. */
async function migrateUpTo(dataSource: DataSource, name: string): Promise<void> {
  const all = dataSource.migrations;
  const last = all.findIndex((migration) => migration.name === name);
  if (last < 0) throw new Error(`There is no migration ${name}`);
  Object.assign(dataSource, { migrations: all.slice(0, last + 1) });
  try {
    await dataSource.runMigrations({ transaction: 'each' });
  } finally {
    Object.assign(dataSource, { migrations: all });
  }
}
const BASELINE = migrationNames[0];
const FIFO_TOPICS = migrationNames.find((name) => name.startsWith('FifoTopics')) as string;
const TOPIC_PRICE = migrationNames.find((name) => name.startsWith('TopicPrice')) as string;
const FIFO_QUEUES = migrationNames.find((name) => /^FifoQueues\d/.test(name)) as string;
const SCALING_MODEL = migrationNames.find((name) => name.startsWith('ScalingModel')) as string;
const API_KEYS = migrationNames.find((name) => name.startsWith('ApiKeys')) as string;
const AUDIT_LOG = migrationNames.find((name) => name.startsWith('AuditLog')) as string;
const USAGE_RECORDS = migrationNames.find((name) => name.startsWith('UsageRecords')) as string;
const PRICE_BOOKS = migrationNames.find((name) => name.startsWith('PriceBooks')) as string;
const LEDGER = migrationNames.find((name) => name.startsWith('Ledger')) as string;
const RATING = migrationNames.find((name) => name.startsWith('Rating')) as string;
const CREDIT_CONTROLS = migrationNames.find((name) => name.startsWith('CreditControls')) as string;
const BANK_TRANSFERS = migrationNames.find((name) => name.startsWith('BankTransfers')) as string;
const INVOICES = migrationNames.find((name) => name.startsWith('Invoices')) as string;
const CANCELLED_PRO_FORMAS = migrationNames.find((name) => name.startsWith('CancelledProFormas')) as string;
const INVOCATION_HISTORY = migrationNames.find((name) => name.startsWith('InvocationHistory')) as string;
const CODE_IMAGE_FORMATS = migrationNames.find((name) => name.startsWith('CodeImageFormats')) as string;
const CLOSED_ACCOUNT_DELETION = migrationNames.find((name) => name.startsWith('ClosedAccountDeletion')) as string;
const ALARMS = migrationNames.find((name) => name.startsWith('Alarms')) as string;
const FUNCTION_ENVIRONMENTS = migrationNames.find((name) => name.startsWith('FunctionEnvironments')) as string;
const SCHEDULES = migrationNames.find((name) => name.startsWith('Schedules')) as string;
const CODE_IMAGES = migrationNames.find((name) => name.startsWith('CodeImages')) as string;
const DATABASES = migrationNames.find((name) => name.startsWith('Databases1')) as string;
const DATABASE_BILLING = migrationNames.find((name) => name.startsWith('DatabaseBilling')) as string;
const DATABASE_OPERATIONS = migrationNames.find((name) => name.startsWith('DatabaseOperations')) as string;
const FUNCTION_KEYS = migrationNames.find((name) => name.startsWith('FunctionKeys')) as string;
const QUEUE_LIMITS = migrationNames.find((name) => name.startsWith('QueueLimits')) as string;
const EVENT_INVOKE_CONFIGS = migrationNames.find((name) => name.startsWith('EventInvokeConfigs')) as string;
const CUSTOMER_QUEUES = migrationNames.find((name) => name.startsWith('CustomerQueues')) as string;
const ASYNC_NOTIFY = migrationNames.find((name) => name.startsWith('AsyncNotify')) as string;
const KEY_QUEUES = migrationNames.find((name) => name.startsWith('KeyQueues')) as string;
const EVENT_SOURCE_MAPPINGS = migrationNames.find((name) => name.startsWith('EventSourceMappings')) as string;
const BUCKET_NOTIFICATIONS = migrationNames.find((name) => name.startsWith('BucketNotifications')) as string;
const QUEUE_BILLING = migrationNames.find((name) => name.startsWith('QueueBilling')) as string;
const BUCKET_WEBSITES = migrationNames.find((name) => name.startsWith('BucketWebsites')) as string;
const DEPLOY_KEYS = migrationNames.find((name) => name.startsWith('DeployKeys')) as string;
const CACHES = migrationNames.find((name) => name.startsWith('Caches1')) as string;
const CACHE_MEASURES = migrationNames.find((name) => name.startsWith('CacheMeasures')) as string;
const EMAIL_IDENTITIES = migrationNames.find((name) => name.startsWith('EmailIdentities')) as string;
const EMAIL_MESSAGES = migrationNames.find((name) => name.startsWith('EmailMessages')) as string;
const KEY_USES = migrationNames.find((name) => name.startsWith('KeyUses')) as string;
const AWS_ESTIMATE_PRICES = migrationNames.find((name) => name.startsWith('AwsEstimatePrices')) as string;
const STARTER_PLAN = migrationNames.find((name) => name.startsWith('StarterPlan')) as string;
const OWN_PRICE_BOOK = migrationNames.find((name) => name.startsWith('OwnPrices')) as string;
const OLD_PLAN_ROW = migrationNames.find((name) => name.startsWith('OldPlanRow')) as string;
const FUNCTION_VERSIONS = migrationNames.find((name) => name.startsWith('FunctionVersions')) as string;
const FUNCTION_ALIASES = migrationNames.find((name) => name.startsWith('FunctionAliases')) as string;
const CODE_STORAGE = migrationNames.find((name) => name.startsWith('CodeStorage')) as string;
const INVOCATION_VERSIONS = migrationNames.find((name) => name.startsWith('InvocationVersions')) as string;
const CAPACITY_VERSIONS = migrationNames.find((name) => name.startsWith('CapacityVersions')) as string;
const URL_ALIASES = migrationNames.find((name) => name.startsWith('UrlAliases')) as string;
const TRIGGER_QUALIFIERS = migrationNames.find((name) => name.startsWith('TriggerQualifiers')) as string;
const ALARM_DIMENSIONS = migrationNames.find((name) => name.startsWith('AlarmDimensions')) as string;
const LAMBDA_ENDPOINT = migrationNames.find((name) => name.startsWith('LambdaEndpoint')) as string;
const SNS_ENDPOINT = migrationNames.find((name) => name.startsWith('SnsEndpoint')) as string;
const RESOURCE_TAGS = migrationNames.find((name) => name.startsWith('ResourceTags')) as string;
const FUNCTION_DESCRIPTIONS = migrationNames.find((name) => name.startsWith('FunctionDescriptions')) as string;
const SERVER_PRICES = migrationNames.find((name) => name.startsWith('ServerPrices')) as string;
const QUEUE_SIZES = migrationNames.find((name) => name.startsWith('QueueSizes')) as string;
/** A table's partition for the month `ahead` months from now, by the UTC calendar (P-20, P-21). */
function monthPartition(table: string, ahead = 0): string {
  const now = new Date();
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + ahead, 1));
  return `${table}_${month.toISOString().slice(0, 7).replace('-', '_')}`;
}
const usagePartition = (ahead = 0) => monthPartition('usage_records', ahead);
/** The partitions of a partitioned table, by name. */
const partitionsOf = (dataSource: DataSource, table: string) =>
  dataSource.query(`SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = $1::regclass ORDER BY 1`, [table]);
/** FF's own SQL functions. */
const ffFunctions = async (dataSource: DataSource) =>
  (await dataSource.query<Array<{ proname: string }>>(`SELECT proname FROM pg_proc WHERE proname LIKE 'ff\\_%' ORDER BY 1`)).map(
    (row) => row.proname,
  );

interface ColumnRow {
  table_name: string;
  column_name: string;
  data_type: string;
  column_default: string | null;
}

run('database schema (L2, real PostgreSQL)', () => {
  const settings = databaseConfiguration();

  it('a fresh database has every migration pending, and the startup check refuses it', async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      expect(await pendingMigrations(dataSource)).toEqual(migrationNames);
      expect(migrationNames[0]).toMatch(/^Baseline\d+$/);

      const refusal = assertSchemaUpToDate(dataSource);
      await expect(refusal).rejects.toBeInstanceOf(PendingMigrationsError);
      await expect(refusal).rejects.toThrow('npm run migration:run');
    });
  });

  it('the scaling-model migration keeps existing rows, and reverts with rows present (P-06)', async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, BASELINE);
      const [{ id }] = await dataSource.query(
        `INSERT INTO functions (name, user_id, runtime, code, memory, timeout, status)
         VALUES ('before', $1, 'nodejs', 'x', 128, 5, 'ACTIVE') RETURNING id`,
        [ACCOUNT],
      );
      await dataSource.query(
        `INSERT INTO function_metrics (function_id, "timestamp", cpu_usage, memory_usage, request_count,
           response_time_p50, response_time_p95, response_time_p99, error_count, active_instances)
         VALUES ($1, now(), 0, 30, 3, 1, 2, 2, 0, 1)`,
        [id],
      );
      await dataSource.query(`INSERT INTO function_invocations (function_id, status, cpu_used) VALUES ($1, 'COMPLETED', 0.5)`, [id]);

      await dataSource.runMigrations({ transaction: 'each' });

      const [before] = await dataSource.query('SELECT max_instances FROM functions WHERE id = $1', [id]);
      const [metrics] = await dataSource.query('SELECT max_concurrency, request_count FROM function_metrics');
      const [{ id: after }] = await dataSource.query(
        `INSERT INTO functions (name, account_id, runtime, code, memory, timeout) VALUES ('after', $1, 'nodejs', 'x', 128, 5) RETURNING id`,
        [ACCOUNT],
      );
      const [created] = await dataSource.query('SELECT max_instances FROM functions WHERE id = $1', [after]);
      expect({ before, metrics, created }).toEqual({
        before: { max_instances: 1 }, // existing functions keep their limit
        metrics: { max_concurrency: 0, request_count: 3 },
        created: { max_instances: 3 }, // new ones may scale to 3
      });
      expect(await dataSource.query('SELECT count(*)::int AS n FROM function_invocations')).toEqual([{ n: 1 }]);

      // The way back works with rows in every table, and so does the way forward again.
      await migrateDownTo(dataSource, BASELINE);
      expect(await dataSource.query('SELECT cpu, target_concurrency FROM functions WHERE id = $1', [id])).toEqual([
        { cpu: 100, target_concurrency: 100 },
      ]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it('the accounts migration makes each tenant an active account, keeps its functions, and reverts with rows present (P-12)', async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, SCALING_MODEL); // before the accounts
      const insert = (tenant: string) =>
        dataSource.query(
          `INSERT INTO functions (name, user_id, runtime, code, memory, timeout, status)
           VALUES ('f', $1, 'nodejs', 'x', 128, 5, 'ACTIVE') RETURNING id`,
          [tenant],
        );
      for (const tenant of ['000000000001', '000000000001', '000000000002']) await insert(tenant);

      await dataSource.runMigrations({ transaction: 'each' });

      expect(await dataSource.query(`SELECT id, status, plan_id, name FROM accounts ORDER BY id`)).toEqual([
        { id: '000000000001', status: 'active', plan_id: DEFAULT_PLAN, name: 'Account 000000000001' },
        { id: '000000000002', status: 'active', plan_id: DEFAULT_PLAN, name: 'Account 000000000002' },
      ]);
      expect(await dataSource.query(`SELECT account_id, count(*)::int AS n FROM functions GROUP BY 1 ORDER BY 1`)).toEqual([
        { account_id: '000000000001', n: 2 },
        { account_id: '000000000002', n: 1 },
      ]);
      // A function needs an account that exists.
      await expect(
        dataSource.query(`INSERT INTO functions (name, account_id, runtime, code, memory, timeout) VALUES ('x', '999999999999', 'nodejs', 'x', 128, 5)`),
      ).rejects.toThrow(/foreign key/);

      await migrateDownTo(dataSource, SCALING_MODEL);
      expect(await dataSource.query(`SELECT user_id, count(*)::int AS n FROM functions GROUP BY 1 ORDER BY 1`)).toEqual([
        { user_id: '000000000001', n: 2 },
        { user_id: '000000000002', n: 1 },
      ]);
      expect(await dataSource.query(`SELECT to_regclass('accounts') AS accounts`)).toEqual([{ accounts: null }]);

      // A tenant from before 2026-10-17 can't become an account: the migration stops, and changes nothing.
      await insert('1');
      await expect(dataSource.runMigrations({ transaction: 'each' })).rejects.toThrow(/not 12-digit account IDs/);
      expect(await dataSource.query(`SELECT to_regclass('plans') AS plans`)).toEqual([{ plans: null }]);
      expect(await dataSource.query(`SELECT count(*)::int AS n FROM functions WHERE user_id = '1'`)).toEqual([{ n: 1 }]);
    });
  });

  it('the plan-limits migration gives the default plan its limits and invocations THROTTLED, and reverts with one present', async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await defaultPlan(dataSource)).toEqual({ id: DEFAULT_PLAN, name: DEFAULT_PLAN_NAME, limits: DEFAULT_LIMITS });
      await addAccount(dataSource);
      const [{ id }] = await dataSource.query(
        `INSERT INTO functions (name, account_id, runtime, code, memory, timeout, status) VALUES ('f', $1, 'nodejs', 'x', 128, 5, 'ACTIVE') RETURNING id`,
        [ACCOUNT],
      );
      const throttled = () =>
        dataSource.query(`INSERT INTO function_invocations (function_id, input, status) VALUES ($1, '{}', 'THROTTLED')`, [id]);
      await throttled();

      await migrateDownTo(dataSource, API_KEYS);

      expect(await dataSource.query(`SELECT status FROM function_invocations`)).toEqual([{ status: 'ERROR' }]);
      expect((await defaultPlan(dataSource)).limits).toEqual({});
      await expect(throttled()).rejects.toThrow(/invalid input value for enum/);

      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
      await throttled();
    });
  });

  it("the usage-records migration adds LOST and the table with this month's and next month's partitions, and reverts with a LOST invocation present (P-20)", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      const partitions = () => partitionsOf(dataSource, 'usage_records');
      expect(await partitions()).toEqual([{ relname: usagePartition(0) }, { relname: usagePartition(1) }]);
      await addAccount(dataSource);
      const [{ id }] = await dataSource.query(
        `INSERT INTO functions (name, account_id, runtime, code, memory, timeout, status) VALUES ('f', $1, 'nodejs', 'x', 128, 5, 'ACTIVE') RETURNING id`,
        [ACCOUNT],
      );
      const lost = () => dataSource.query(`INSERT INTO function_invocations (function_id, input, status) VALUES ($1, '{}', 'LOST')`, [id]);
      await lost();

      await migrateDownTo(dataSource, AUDIT_LOG);

      expect(await dataSource.query(`SELECT status FROM function_invocations`)).toEqual([{ status: 'ERROR' }]);
      expect(await dataSource.query(`SELECT to_regclass('usage_records') AS t, to_regclass('${usagePartition(0)}') AS p`)).toEqual([{ t: null, p: null }]);
      expect(await ffFunctions(dataSource)).toEqual(['ff_refuse_change']);
      await expect(lost()).rejects.toThrow(/invalid input value for enum/);

      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
      expect(await partitions()).toEqual([{ relname: usagePartition(0) }, { relname: usagePartition(1) }]);
      await lost();
    });
  });

  it("the capacity-samples migration replaces P-20's partition function, and reverts with samples present (P-21)", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      // The price book's guard, the ledger's check and its NOTIFY, inline code's hash, and the queues' sizes too, which reverting their migrations removes.
      expect(await ffFunctions(dataSource)).toEqual(['ff_check_ledger_transaction', 'ff_ensure_month_partition', 'ff_guard_price_book', 'ff_inline_code_facts', 'ff_notify_ledger', 'ff_own_request', 'ff_queue_move', 'ff_queue_size', 'ff_refuse_change']);
      expect(await partitionsOf(dataSource, 'capacity_samples')).toEqual([
        { relname: monthPartition('capacity_samples', 0) },
        { relname: monthPartition('capacity_samples', 1) },
      ]);
      await dataSource.query(
        `INSERT INTO capacity_samples VALUES (gen_random_uuid(), date_trunc('minute', now()), $1, 1, 0, 128)`,
        [ACCOUNT],
      );

      await migrateDownTo(dataSource, USAGE_RECORDS);

      expect(await dataSource.query(`SELECT to_regclass('capacity_samples') AS t`)).toEqual([{ t: null }]);
      expect(await ffFunctions(dataSource)).toEqual(['ff_ensure_usage_partition', 'ff_refuse_change']);
      expect(await dataSource.query(`SELECT ff_ensure_usage_partition('2031-01-01') AS p`)).toEqual([{ p: 'usage_records_2031_01' }]);
      expect(await dataSource.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid = 'usage_records_2031_01'::regclass`)).toEqual([{ n: 2 }]);

      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
      expect(await ffFunctions(dataSource)).toEqual(['ff_check_ledger_transaction', 'ff_ensure_month_partition', 'ff_guard_price_book', 'ff_inline_code_facts', 'ff_notify_ledger', 'ff_own_request', 'ff_queue_move', 'ff_queue_size', 'ff_refuse_change']);
    });
  });

  it('the invoices migration loads the tax rates, and refuses to revert while an invoice exists, as issued invoices are legal records (P-36)', async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await dataSource.query(`SELECT kind, valid_from::text AS "from", percent, amount_minor::int AS amount, currency FROM tax_rates ORDER BY kind`)).toEqual([
        { kind: 'stamp_duty', from: '2023-01-01', percent: null, amount: 1000, currency: 'TND' },
        { kind: 'vat', from: '2018-01-01', percent: 19, amount: null, currency: null },
      ]);
      await addAccount(dataSource);
      await dataSource.query(
        `INSERT INTO invoices (id, account_id, kind, number, fiscal_year, sequence, month, issued_on, issued_by, currency, subtotal_minor, vat_minor, stamp_duty_minor, total_minor, buyer_name, pdf_key)
         VALUES (gen_random_uuid(), $1, 'invoice', 'FAC-2026-000001', 2026, 1, '2026-10', '2026-11-02', 'operator:kc-op-1', 'TND', 50000, 9500, 0, 59500, 'A', 'invoices/FAC-2026-000001.pdf')`,
        [ACCOUNT],
      );
      await migrateDownTo(dataSource, INVOICES);

      await expect(dataSource.undoLastMigration({ transaction: 'each' })).rejects.toThrow('1 invoice(s) or credit note(s) were issued: they are legal records, and reverting would drop them');
      expect(await dataSource.query(`SELECT count(*)::int AS n FROM invoices`)).toEqual([{ n: 1 }]); // nothing undone

      await withScratchDatabase(settings, 'ff_test', async (fresh) => {
        await fresh.runMigrations({ transaction: 'each' });
        await fresh.query(`INSERT INTO invoice_counters (series, fiscal_year, last_number) VALUES ('FAC', 2026, 0)`);
        await fresh.query(`INSERT INTO invoice_notices (month, kind, waiting) VALUES ('2026-10', 'ready', 0)`);

        await migrateDownTo(fresh, BANK_TRANSFERS);

        expect(await fresh.query(`SELECT to_regclass('invoices') AS i, to_regclass('invoice_counters') AS c, to_regclass('tax_rates') AS t`)).toEqual([{ i: null, c: null, t: null }]);
        await fresh.runMigrations({ transaction: 'each' });
        expect(await schemaDrift(fresh)).toEqual([]);
      });
    });
  });

  it('the cancelled-pro-formas migration refuses to revert while a pro-forma was cancelled, and reverts with pending and paid ones present (P-74)', async () => {
    const proForma = (status: string, cancelled: boolean) =>
      `INSERT INTO payments (account_id, method, reference, status, currency, credit_minor, vat_percent, vat_minor, total_minor, buyer_name, requested_by, cancelled_at, cancelled_by)
       VALUES ('${ACCOUNT}', 'bank_transfer', 'FF-${status.slice(0, 4).toUpperCase()}-EFGH', '${status}', 'TND', 50000, 19, 9500, 59500, 'A', 'dev',
               ${cancelled ? "now(), 'user:x'" : 'NULL, NULL'})`;
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await addAccount(dataSource);
      await dataSource.query(proForma('cancelled', true));
      await migrateDownTo(dataSource, CANCELLED_PRO_FORMAS);

      await expect(dataSource.undoLastMigration({ transaction: 'each' })).rejects.toThrow('1 pro-forma(s) were cancelled: reverting would lose that');
      expect(await dataSource.query(`SELECT status FROM payments`)).toEqual([{ status: 'cancelled' }]); // nothing undone

      await withScratchDatabase(settings, 'ff_test', async (fresh) => {
        await fresh.runMigrations({ transaction: 'each' });
        await addAccount(fresh);
        await fresh.query(proForma('pending', false));

        await migrateDownTo(fresh, INVOICES);

        expect(await fresh.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'payments' AND column_name LIKE 'cancelled%'`)).toEqual([]);
        await expect(fresh.query(`UPDATE payments SET status = 'cancelled'`)).rejects.toThrow(/violates check constraint/);
        await fresh.runMigrations({ transaction: 'each' });
        expect(await schemaDrift(fresh)).toEqual([]);
      });
    });
  });

  it('the invocation-history migration marks no invocation already kept as truncated, and reverts with a truncated one present, its value kept (P-45)', async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, CANCELLED_PRO_FORMAS);
      await addAccount(dataSource);
      const [{ id }] = await dataSource.query(
        `INSERT INTO functions (name, account_id, runtime, code, memory, timeout, status) VALUES ('f', $1, 'nodejs', 'x', 128, 5, 'ACTIVE') RETURNING id`,
        [ACCOUNT],
      );
      // Kept before P-45: an output of 100 KB, whole.
      await dataSource.query(`INSERT INTO function_invocations (function_id, input, output, status) VALUES ($1, '{}', to_jsonb(repeat('x', 100000)), 'COMPLETED')`, [id]);
      const flags = `SELECT input_truncated, output_truncated, error_truncated, octet_length(output #>> '{}') AS bytes FROM function_invocations ORDER BY created_at`;

      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, INVOCATION_HISTORY);

      expect(await dataSource.query(flags)).toEqual([{ input_truncated: false, output_truncated: false, error_truncated: false, bytes: 100000 }]);
      await dataSource.query(
        `INSERT INTO function_invocations (function_id, input, output, status, output_truncated) VALUES ($1, '{}', to_jsonb('{"rows":[1,2'::text), 'COMPLETED', true)`,
        [id],
      );

      await migrateDownTo(dataSource, CANCELLED_PRO_FORMAS);

      expect(await dataSource.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'function_invocations' AND column_name LIKE '%truncated'`)).toEqual([]);
      expect(await dataSource.query(`SELECT output #>> '{}' AS output FROM function_invocations ORDER BY created_at`)).toEqual([{ output: 'x'.repeat(100000) }, { output: '{"rows":[1,2' }]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the async-invoke migration gives each call its own ID as its request's, the first of its attempts, and reverts with an asynchronous call and a waiting event present", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, QUEUE_LIMITS);
      await addAccount(dataSource);
      const [{ id }] = await dataSource.query(
        `INSERT INTO functions (name, account_id, runtime, code, memory, timeout, status) VALUES ('f', $1, 'nodejs', 'x', 128, 5, 'ACTIVE') RETURNING id`,
        [ACCOUNT],
      );
      const [{ id: before }] = await dataSource.query(`INSERT INTO function_invocations (function_id, input, status, source) VALUES ($1, '{}', 'COMPLETED', 'url') RETURNING id`, [id]);

      await dataSource.runMigrations({ transaction: 'each' });

      expect(await dataSource.query(`SELECT id, request_id, attempt, source FROM function_invocations`)).toEqual([{ id: before, request_id: before, attempt: 1, source: 'url' }]);
      // A row that names no request is its own, as every call before.
      const [{ id: own, request_id: itsRequest }] = await dataSource.query(`INSERT INTO function_invocations (function_id, input, status) VALUES ($1, '{}', 'COMPLETED') RETURNING id, request_id`, [id]);
      expect(itsRequest).toBe(own);
      await dataSource.query(`DELETE FROM function_invocations WHERE id = $1`, [own]);
      await dataSource.query(
        `INSERT INTO function_invocations (function_id, request_id, attempt, input, status, source) VALUES ($1, $2, 2, '{}', 'ERROR', 'async')`,
        [id, before],
      );
      const [{ id: queue }] = await dataSource.query(`INSERT INTO queues (account_id, name, kind, function_id) VALUES ($1, $2::text, 'function', $2::uuid) RETURNING id`, [ACCOUNT, id]);
      await dataSource.query(`INSERT INTO queue_messages (queue_id, function_id, message_id, body, size_bytes, expires_at) VALUES ($1, $2, gen_random_uuid(), '{}', 2, now() + interval '1 hour')`, [queue, id]);

      await migrateDownTo(dataSource, QUEUE_LIMITS);

      expect(await dataSource.query(`SELECT source FROM function_invocations ORDER BY created_at`)).toEqual([{ source: 'url' }, { source: 'api' }]);
      expect(await dataSource.query(`SELECT to_regclass('queues') AS q, to_regclass('queue_messages') AS m`)).toEqual([{ q: null, m: null }]);
      expect(await ffFunctions(dataSource)).not.toEqual(expect.arrayContaining(['ff_own_request']));
      expect(await ffFunctions(dataSource)).not.toEqual(expect.arrayContaining(['ff_queue_size']));
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the customer-queues migration gives each queue SQS's defaults, moves a message's size with it, tells the queue's consumers, and reverts with customers' queues present", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, EVENT_INVOKE_CONFIGS);
      await addAccount(dataSource);
      const [{ id: orders }] = await dataSource.query(`INSERT INTO queues (account_id, name, kind) VALUES ($1, 'orders', 'customer') RETURNING id`, [ACCOUNT]);
      const [{ id: dead }] = await dataSource.query(`INSERT INTO queues (account_id, name, kind) VALUES ($1, 'orders-dlq', 'customer') RETURNING id`, [ACCOUNT]);
      const message = `INSERT INTO queue_messages (queue_id, message_id, body, size_bytes, expires_at) VALUES ($1, gen_random_uuid(), 'harissa', 7, now() + interval '1 day') RETURNING id`;
      const [{ id: kept }] = await dataSource.query(message, [orders]);

      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, SERVER_PRICES); // a later migration keeps the sizes, and tells the consumers, another way

      expect(
        await dataSource.query(
          `SELECT visibility_timeout, message_retention_seconds, delay_seconds, maximum_message_size, receive_wait_seconds, redrive_policy, size_bytes FROM queues WHERE id = $1`,
          [orders],
        ),
      ).toEqual([{ visibility_timeout: 30, message_retention_seconds: 345600, delay_seconds: 0, maximum_message_size: 1048576, receive_wait_seconds: 0, redrive_policy: null, size_bytes: '7' }]);
      await dataSource.query(`UPDATE queue_messages SET queue_id = $2 WHERE id = $1`, [kept, dead]);
      expect(await dataSource.query(`SELECT name, size_bytes FROM queues ORDER BY name`)).toEqual([
        { name: 'orders', size_bytes: '0' },
        { name: 'orders-dlq', size_bytes: '7' },
      ]);
      // Each message written, or moved, NOTIFYs ff_queue with its queue's ID as its write commits.
      const runner = dataSource.createQueryRunner();
      const client = (await runner.connect()) as { on(event: 'notification', listener: (message: { channel: string; payload?: string }) => void): void };
      const heard: string[] = [];
      client.on('notification', (notification) => heard.push(`${notification.channel} ${notification.payload}`));
      await runner.query('LISTEN ff_queue');
      await dataSource.query(message, [orders]);
      await dataSource.query(`UPDATE queue_messages SET queue_id = $2 WHERE id = $1`, [kept, orders]);
      await runner.query('SELECT 1');
      expect(heard).toEqual([`ff_queue ${orders}`, `ff_queue ${orders}`]);
      await runner.query('UNLISTEN ff_queue');
      await runner.release();
      await expect(dataSource.query(`UPDATE queues SET visibility_timeout = 43201 WHERE id = $1`, [orders])).rejects.toThrow(/violates check constraint/);

      await migrateDownTo(dataSource, EVENT_INVOKE_CONFIGS);

      expect(await dataSource.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'queues' AND column_name IN ('visibility_timeout', 'redrive_policy', 'updated_at')`)).toEqual([]);
      expect(await ffFunctions(dataSource)).not.toEqual(expect.arrayContaining(['ff_queue_notify']));
      expect(await dataSource.query(`SELECT name, size_bytes FROM queues ORDER BY name`)).toEqual([
        { name: 'orders', size_bytes: '14' },
        { name: 'orders-dlq', size_bytes: '0' },
      ]);
      await dataSource.query(`DELETE FROM queue_messages WHERE id = $1`, [kept]);
      expect(await dataSource.query(`SELECT size_bytes FROM queues WHERE id = $1`, [orders])).toEqual([{ size_bytes: '7' }]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the async-notify migration tells a function's asynchronous calls on a channel of their own, ff_async, and customers' messages on ff_queue, and reverts", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, SERVER_PRICES); // a later migration leaves the telling to the backend
      await addAccount(dataSource);
      const [{ id: fn }] = await dataSource.query(
        `INSERT INTO functions (name, account_id, runtime, code, memory, timeout, status) VALUES ('f', $1, 'nodejs', 'x', 128, 5, 'ACTIVE') RETURNING id`,
        [ACCOUNT],
      );
      const [{ id: own }] = await dataSource.query(`INSERT INTO queues (account_id, name, kind, function_id) VALUES ($1, $2::text, 'function', $2::uuid) RETURNING id`, [ACCOUNT, fn]);
      const [{ id: orders }] = await dataSource.query(`INSERT INTO queues (account_id, name, kind) VALUES ($1, 'orders', 'customer') RETURNING id`, [ACCOUNT]);
      const write = async () => {
        await dataSource.query(`INSERT INTO queue_messages (queue_id, message_id, body, size_bytes, expires_at) VALUES ($1, gen_random_uuid(), 'm', 1, now() + interval '1 day')`, [orders]);
        await dataSource.query(`INSERT INTO queue_messages (queue_id, function_id, message_id, body, size_bytes, expires_at) VALUES ($1, $2, gen_random_uuid(), '{}', 2, now() + interval '1 day')`, [
          own,
          fn,
        ]);
      };
      const heard = async (): Promise<string[]> => {
        const runner = dataSource.createQueryRunner();
        const client = (await runner.connect()) as { on(event: 'notification', listener: (message: { channel: string; payload?: string }) => void): void };
        const notes: string[] = [];
        client.on('notification', (note) => notes.push(`${note.channel} ${note.payload}`));
        await runner.query('LISTEN ff_queue');
        await runner.query('LISTEN ff_async');
        await write();
        await runner.query('SELECT 1');
        await runner.query('UNLISTEN *');
        await runner.release();
        return notes;
      };

      expect(await heard()).toEqual([`ff_queue ${orders}`, `ff_async ${own}`]);

      await migrateDownTo(dataSource, CUSTOMER_QUEUES);
      expect(await heard()).toEqual([`ff_queue ${orders}`, `ff_queue ${own}`]);

      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the queue-sizes migration takes each queue's size as it stands into counters that follow what is written, moved and deleted, leaves the old column to the backend it replaces, and reverts with the sizes as they are then", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, SERVER_PRICES);
      await addAccount(dataSource);
      const made = async (name: string): Promise<string> => (await dataSource.query(`INSERT INTO queues (account_id, name, kind) VALUES ($1, $2, 'customer') RETURNING id`, [ACCOUNT, name]))[0].id;
      const [orders, dead] = [await made('orders'), await made('orders-dlq')];
      const write = async (queue: string, size: number): Promise<string> =>
        (await dataSource.query(`INSERT INTO queue_messages (queue_id, message_id, body, size_bytes, expires_at) VALUES ($1, gen_random_uuid(), 'harissa', $2, now() + interval '1 day') RETURNING id`, [queue, size]))[0].id;
      const before = await write(orders, 7);

      await migrateUpTo(dataSource, QUEUE_SIZES);

      const sizes = async () => Object.fromEntries((await dataSource.query(`SELECT q.name, sum(s.size_bytes)::int AS size FROM queues q JOIN queue_sizes s ON s.queue_id = q.id GROUP BY q.name`)).map((row: { name: string; size: number }) => [row.name, row.size]));
      const former = () => dataSource.query(`SELECT name, size_bytes FROM queues ORDER BY name`);
      expect(await sizes()).toEqual({ orders: 7 });
      await write(orders, 5);
      const moved = await write(orders, 3);
      await dataSource.query(`UPDATE queue_messages SET queue_id = $2 WHERE id = $1`, [moved, dead]);
      await dataSource.query(`DELETE FROM queue_messages WHERE id = $1`, [before]);
      expect(await sizes()).toEqual({ orders: 5, 'orders-dlq': 3 });
      expect(await former()).toEqual([
        { name: 'orders', size_bytes: '7' },
        { name: 'orders-dlq', size_bytes: '0' },
      ]);

      await migrateDownTo(dataSource, SERVER_PRICES);

      expect(await former()).toEqual([
        { name: 'orders', size_bytes: '5' },
        { name: 'orders-dlq', size_bytes: '3' },
      ]);
      await write(dead, 4);
      expect(await former()).toEqual([
        { name: 'orders', size_bytes: '5' },
        { name: 'orders-dlq', size_bytes: '7' },
      ]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the key-queues migration gives each key the queues it names, none for a key made before it, and reverts revoking a key that named queues alone, which would reach every bucket", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, ASYNC_NOTIFY);
      await addAccount(dataSource);
      await dataSource.query(`INSERT INTO storage_keys (id, account_id, secret, buckets) VALUES ('AKFFAAAAAAAAAAAAAAAA', $1, '{}', '{photos}')`, [ACCOUNT]);

      await dataSource.runMigrations({ transaction: 'each' });

      expect(await dataSource.query(`SELECT buckets, queues FROM storage_keys`)).toEqual([{ buckets: ['photos'], queues: null }]);
      await dataSource.query(`INSERT INTO storage_keys (id, account_id, secret, queues) VALUES ('AKFFBBBBBBBBBBBBBBBB', $1, '{}', '{orders}')`, [ACCOUNT]);

      await migrateDownTo(dataSource, ASYNC_NOTIFY);

      expect(await dataSource.query(`SELECT id, buckets, revoked_at IS NOT NULL AS revoked FROM storage_keys ORDER BY id`)).toEqual([
        { id: 'AKFFAAAAAAAAAAAAAAAA', buckets: ['photos'], revoked: false },
        { id: 'AKFFBBBBBBBBBBBBBBBB', buckets: null, revoked: true },
      ]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the event-source-mappings migration maps a function to a queue once, the pair going with either, gives the history its source sqs, and reverts with both, a queue's call becoming an asynchronous one", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await addAccount(dataSource);
      const [{ id: fn }] = await dataSource.query(
        `INSERT INTO functions (name, account_id, runtime, code, memory, timeout, status) VALUES ('reader', $1, 'nodejs', 'x', 128, 5, 'ACTIVE') RETURNING id`,
        [ACCOUNT],
      );
      const queue = async (name: string) =>
        (await dataSource.query<Array<{ id: string }>>(`INSERT INTO queues (account_id, name, kind) VALUES ($1, $2, 'customer') RETURNING id`, [ACCOUNT, name]))[0].id;
      const [orders, invoices] = [await queue('orders'), await queue('invoices')];
      const map = (queueId: string, batch = 10, window = 0) =>
        dataSource.query(`INSERT INTO event_source_mappings (account_id, function_id, queue_id, batch_size, maximum_batching_window_in_seconds) VALUES ($1, $2, $3, $4, $5)`, [
          ACCOUNT,
          fn,
          queueId,
          batch,
          window,
        ]);
      await map(orders);
      await map(invoices, 100, 5);
      await expect(map(orders)).rejects.toThrow(/duplicate key/);
      await expect(map(await queue('more'), 11)).rejects.toThrow(/violates check constraint/);
      await dataSource.query(`INSERT INTO function_invocations (function_id, input, status, source) VALUES ($1, '{}', 'COMPLETED', 'sqs')`, [fn]);

      await dataSource.query(`DELETE FROM queues WHERE id = $1`, [invoices]);
      expect(await dataSource.query(`SELECT queue_id FROM event_source_mappings`)).toEqual([{ queue_id: orders }]);

      await migrateDownTo(dataSource, KEY_QUEUES);
      expect(await dataSource.query(`SELECT to_regclass('event_source_mappings') AS mappings, (SELECT source FROM function_invocations) AS source`)).toEqual([
        { mappings: null, source: 'async' },
      ]);

      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
      await map(orders);
      await dataSource.query(`DELETE FROM functions WHERE id = $1`, [fn]);
      expect(await dataSource.query(`SELECT count(*)::int AS mappings FROM event_source_mappings`)).toEqual([{ mappings: 0 }]);
    });
  });

  it("the bucket-notifications migration gives every bucket there is no notification, and reverts with a bucket's configuration present", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, EVENT_SOURCE_MAPPINGS);
      await addAccount(dataSource);
      await dataSource.query(`INSERT INTO buckets (account_id, name, store_name) VALUES ($1, 'before', 'ff-0123456789abcdef01234567')`, [ACCOUNT]);

      await dataSource.runMigrations({ transaction: 'each' });

      expect(await dataSource.query(`SELECT notifications FROM buckets WHERE name = 'before'`)).toEqual([{ notifications: null }]);
      await dataSource.query(`UPDATE buckets SET notifications = $1 WHERE name = 'before'`, [
        JSON.stringify([{ id: 'r', target: 'queue', arn: `arn:aws:sqs:tn-tunis-1:${ACCOUNT}:q`, events: ['s3:ObjectCreated:*'], prefix: null, suffix: null }]),
      ]);
      await migrateDownTo(dataSource, EVENT_SOURCE_MAPPINGS);
      expect(await dataSource.query(`SELECT name FROM buckets`)).toEqual([{ name: 'before' }]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the queue-billing migration counts queues' requests by month, append-only, gives books not started yet SQS's SKU, adds its own from next month's first hour, and reverts unless a queue's hour is rated", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, BUCKET_NOTIFICATIONS);
      // As after the database-billing migration, in a month later than its own: no book starts next month yet.
      const now = new Date();
      const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
      await dataSource.query(`DELETE FROM price_books WHERE valid_from > now()`);
      const [{ id: future }] = await dataSource.query(`INSERT INTO price_books (currency, valid_from, prices, created_by) VALUES ('TND', '2099-01-01T00:00:00Z', $1, 'test') RETURNING id`, [
        JSON.stringify(withStoragePrices(FIRST_PRICE_BOOK)),
      ]);
      const [{ prices: current }] = await dataSource.query(`SELECT prices FROM price_books WHERE valid_from <= now() ORDER BY valid_from DESC LIMIT 1`);

      await dataSource.runMigrations({ transaction: 'each' });

      // The migrations of the prices after it give both ElastiCache's SKU and SES's, then FF's own prices.
      expect(await dataSource.query(`SELECT valid_from, prices, created_by FROM price_books WHERE valid_from > now() ORDER BY valid_from`)).toEqual([
        { valid_from: next, prices: withLatestPrices(withEmailPrices(withCachePrices(withQueuePrices(current)))), created_by: 'system' },
        {
          valid_from: new Date('2099-01-01T00:00:00Z'),
          prices: withLatestPrices(withEmailPrices(withCachePrices(withQueuePrices(withStoragePrices(FIRST_PRICE_BOOK))))),
          created_by: 'test',
        },
      ]);
      const minute = `date_trunc('minute', now())`;
      await dataSource.query(
        `INSERT INTO queue_request_counts (queue_id, minute, writer, account_id, name, requests, sent, received, deleted, empty_receives, sent_bytes, sent_max_bytes)
         VALUES (gen_random_uuid(), ${minute}, gen_random_uuid(), $1, 'orders', 3, 1, 1, 1, 0, 70000, 70000)`,
        [ACCOUNT],
      );
      await expect(dataSource.query(`UPDATE queue_request_counts SET requests = 0`)).rejects.toThrow(/is append-only: UPDATE refused/);
      await expect(dataSource.query(`DELETE FROM queue_request_counts`)).rejects.toThrow(/is append-only: DELETE refused/);
      expect(await partitionsOf(dataSource, 'queue_request_counts')).toEqual([{ relname: monthPartition('queue_request_counts', 0) }, { relname: monthPartition('queue_request_counts', 1) }]);

      // Reverted with counts present: the book it made goes, the other loses SQS's SKU.
      await migrateDownTo(dataSource, BUCKET_NOTIFICATIONS);

      expect(await dataSource.query(`SELECT to_regclass('queue_request_counts') AS c, (SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'resource_usage_hourly' AND column_name = 'requests') AS r`)).toEqual([
        { c: null, r: 0 },
      ]);
      expect(await dataSource.query(`SELECT id, prices FROM price_books WHERE valid_from > now() ORDER BY valid_from`)).toEqual([{ id: future, prices: withStoragePrices(FIRST_PRICE_BOOK) }]);

      // Once a queue's hour is rated, it refuses: those are billed records.
      await dataSource.runMigrations({ transaction: 'each' });
      await dataSource.query(
        `INSERT INTO resource_usage_hourly (account_id, hour, resource_id, kind, name, price_book_id, byte_hours, hours, tier1_requests, tier2_requests, requests)
         VALUES ($1, date_trunc('hour', now()), gen_random_uuid(), 'queue', 'orders', (SELECT id FROM price_books LIMIT 1), 0, 0, 0, 0, 3)`,
        [ACCOUNT],
      );
      await expect(migrateDownTo(dataSource, BUCKET_NOTIFICATIONS)).rejects.toThrow('1 hour(s) of queues were rated: they are billed records, and reverting would drop them');
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the queue-metrics migration samples queues and counts asynchronous calls by month, append-only, lets an alarm watch a queue and go with it, and reverts dropping the alarms on what it adds", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await addAccount(dataSource);
      const queue = async (name: string) => (await dataSource.query(`INSERT INTO queues (account_id, name, kind) VALUES ($1, $2, 'customer') RETURNING id`, [ACCOUNT, name]))[0].id as string;
      const alarm = (queueId: string | null, metric: string, statistic: string) =>
        dataSource.query(
          `INSERT INTO alarms (account_id, queue_id, name, metric, statistic, period, comparison, threshold, evaluation_periods, datapoints_to_alarm, actions)
           VALUES ($1, $2, $3, $3, $4, 60, 'GreaterThanThreshold', 0, 1, 1, '{"email": true, "webhookUrls": []}')`,
          [ACCOUNT, queueId, metric, statistic],
        );
      const gone = await queue('gone');
      await alarm(gone, 'ApproximateNumberOfMessagesVisible', 'Maximum');
      await dataSource.query(`DELETE FROM queues WHERE id = $1`, [gone]);
      expect(await dataSource.query(`SELECT count(*)::int AS n FROM alarms`)).toEqual([{ n: 0 }]); // it went with its queue
      const minute = `date_trunc('minute', now())`;
      const kept = await queue('kept');
      await dataSource.query(`INSERT INTO queue_samples (queue_id, minute, account_id, visible, not_visible, delayed, oldest_age_seconds) VALUES ($1, ${minute}, $2, 1, 0, 0, 5)`, [kept, ACCOUNT]);
      await dataSource.query(
        `INSERT INTO async_event_counts (function_id, minute, writer, account_id, received, dropped, destination_failures, attempts, age_ms_sum, age_ms_max)
         VALUES (gen_random_uuid(), ${minute}, gen_random_uuid(), $1, 1, 0, 0, 1, 10, 10)`,
        [ACCOUNT],
      );
      for (const table of ['queue_samples', 'async_event_counts']) {
        await expect(dataSource.query(`UPDATE ${table} SET account_id = account_id`)).rejects.toThrow(/is append-only: UPDATE refused/);
        await expect(dataSource.query(`DELETE FROM ${table}`)).rejects.toThrow(/is append-only: DELETE refused/);
        expect(await partitionsOf(dataSource, table)).toEqual([{ relname: monthPartition(table, 0) }, { relname: monthPartition(table, 1) }]);
      }
      await alarm(kept, 'NumberOfMessagesSent', 'Sum');
      await alarm(null, 'AsyncEventsDropped', 'Sum');
      await alarm(null, 'Errors', 'Sum');

      await migrateDownTo(dataSource, QUEUE_BILLING);

      // The alarms the code before it doesn't know go; the others stay.
      expect(await dataSource.query(`SELECT metric FROM alarms`)).toEqual([{ metric: 'Errors' }]);
      expect(await dataSource.query(`SELECT to_regclass('queue_samples') AS s, to_regclass('async_event_counts') AS c`)).toEqual([{ s: null, c: null }]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the FIFO queues' metrics come with 0 in the samples and counts there are, and revert dropping the alarms on them alone", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await migrateUpTo(dataSource, FIFO_QUEUES);
      await addAccount(dataSource);
      const [{ id }] = await dataSource.query(`INSERT INTO queues (account_id, name, kind, fifo) VALUES ($1, 'orders.fifo', 'customer', true) RETURNING id`, [ACCOUNT]);
      const minute = `date_trunc('minute', now())`;
      // As the backend before it writes them, which an install keeps running while the migration does.
      const sampled = (at: string) =>
        dataSource.query(`INSERT INTO queue_samples (queue_id, minute, account_id, visible, not_visible, delayed, oldest_age_seconds) VALUES ($1, ${at}, $2, 1, 0, 0, 5)`, [id, ACCOUNT]);
      await sampled(minute);

      await dataSource.runMigrations({ transaction: 'each' });
      await sampled(`${minute} + interval '1 minute'`);

      expect(await dataSource.query(`SELECT groups_in_flight AS n FROM queue_samples`)).toEqual([{ n: 0 }, { n: 0 }]);
      for (const metric of ['ApproximateNumberOfGroupsWithInflightMessages', 'NumberOfDeduplicatedSentMessages', 'NumberOfMessagesSent']) {
        await dataSource.query(
          `INSERT INTO alarms (account_id, queue_id, name, metric, statistic, period, comparison, threshold, evaluation_periods, datapoints_to_alarm, actions)
           VALUES ($1, $2, $3, $3, 'Sum', 60, 'GreaterThanThreshold', 0, 1, 1, '{"email": true, "webhookUrls": []}')`,
          [ACCOUNT, id, metric],
        );
      }
      await migrateDownTo(dataSource, FIFO_QUEUES);
      expect(await dataSource.query(`SELECT metric FROM alarms`)).toEqual([{ metric: 'NumberOfMessagesSent' }]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the sites' migration counts their requests in a class of their own, gives every plan its monthly limit, and reverts dropping the sites' minutes alone", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await addAccount(dataSource);
      const [{ id: bucket }] = await dataSource.query(`INSERT INTO buckets (account_id, name, store_name) VALUES ($1, 'shop', 'ff-000000000000000000000001') RETURNING id`, [ACCOUNT]);
      const counted = (kind: string) =>
        dataSource.query(
          `INSERT INTO storage_request_counts (bucket_id, minute, class, writer, account_id, name, requests, gets, puts, errors4xx, errors5xx, bytes_in, bytes_out)
           VALUES ($1, date_trunc('minute', now()), $2, gen_random_uuid(), $3, 'shop', 1, 1, 0, 0, 0, 0, 100)`,
          [bucket, kind, ACCOUNT],
        );
      await counted('tier2');
      await counted('website');
      await expect(counted('cdn')).rejects.toThrow(/violates check constraint/);
      expect((await defaultPlan(dataSource)).limits.siteTransferGbPerMonth).toBe(10);

      await migrateDownTo(dataSource, BUCKET_WEBSITES);

      expect(await dataSource.query(`SELECT class FROM storage_request_counts`)).toEqual([{ class: 'tier2' }]);
      await expect(counted('website')).rejects.toThrow(/violates check constraint/);
      await expect(dataSource.query(`DELETE FROM storage_request_counts`)).rejects.toThrow(/is append-only: DELETE refused/);
      expect((await defaultPlan(dataSource)).limits.siteTransferGbPerMonth).toBeUndefined();
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the caches' migration gives every plan one cache of 64 MB, keeps a cache's name its account's once, its port and its name on the server the server's once, and reverts", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      const cache = (accountId: string, name: string, serverName: string, port: number, status = 'active') =>
        dataSource.query(
          `INSERT INTO caches (account_id, name, server_name, port, memory_mb, password_sha256, status) VALUES ($1, $2, $3, $4, 64, repeat('0', 64), $5)`,
          [accountId, name, serverName, port, status],
        );
      await cache(ACCOUNT, 'sessions', 'fc-000000000000000000000001', 6400);
      await cache('000000000002', 'sessions', 'fc-000000000000000000000002', 6401); // another account's, of the same name
      await expect(cache(ACCOUNT, 'sessions', 'fc-000000000000000000000003', 6402)).rejects.toThrow(/duplicate key/);
      await expect(cache(ACCOUNT, 'rates', 'fc-000000000000000000000003', 6400)).rejects.toThrow(/duplicate key/);
      await expect(cache(ACCOUNT, 'rates', 'fc-000000000000000000000001', 6402)).rejects.toThrow(/duplicate key/);
      await expect(cache(ACCOUNT, 'rates', 'fc-000000000000000000000003', 6402, 'read_only')).rejects.toThrow(/violates check constraint/);
      expect((await defaultPlan(dataSource)).limits).toMatchObject({ caches: 1, cacheMb: 64 });

      await migrateDownTo(dataSource, DEPLOY_KEYS);

      expect(await dataSource.query(`SELECT to_regclass('caches') AS t`)).toEqual([{ t: null }]);
      const { limits } = await defaultPlan(dataSource);
      expect([limits.caches, limits.cacheMb]).toEqual([undefined, undefined]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the mail-billing migration keeps each message's billing record by month, append-only, rates mail's hours beside the others', gives books not started yet SES's SKUs, adds its own from next month's first hour, and reverts unless an hour of mail is rated", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, EMAIL_MESSAGES);
      // As after the mail-sending migration, in a month later than its own: no book starts next month yet.
      const now = new Date();
      const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
      await dataSource.query(`DELETE FROM price_books WHERE valid_from > now()`);
      const cached = withCachePrices(withQueuePrices(withStoragePrices(FIRST_PRICE_BOOK)));
      const [{ id: future }] = await dataSource.query(`INSERT INTO price_books (currency, valid_from, prices, created_by) VALUES ('TND', '2099-01-01T00:00:00Z', $1, 'test') RETURNING id`, [
        JSON.stringify(cached),
      ]);
      const [{ prices: current }] = await dataSource.query(`SELECT prices FROM price_books WHERE valid_from <= now() ORDER BY valid_from DESC LIMIT 1`);

      await dataSource.runMigrations({ transaction: 'each' });

      // The migrations of the prices after it give both FF's own.
      expect(await dataSource.query(`SELECT valid_from, prices, created_by FROM price_books WHERE valid_from > now() ORDER BY valid_from`)).toEqual([
        { valid_from: next, prices: withLatestPrices(withEmailPrices(current)), created_by: 'system' },
        { valid_from: new Date('2099-01-01T00:00:00Z'), prices: withLatestPrices(withEmailPrices(cached)), created_by: 'test' },
      ]);
      await addAccount(dataSource);
      await dataSource.query(
        `INSERT INTO email_sends (message_id, sent_at, account_id, identity, recipients, attachment_bytes) VALUES (gen_random_uuid(), now(), $1, 'shop.example.tn', 3, 12)`,
        [ACCOUNT],
      );
      await expect(dataSource.query(`UPDATE email_sends SET recipients = 0`)).rejects.toThrow(/is append-only: UPDATE refused/);
      await expect(dataSource.query(`DELETE FROM email_sends`)).rejects.toThrow(/is append-only: DELETE refused/);
      expect(await partitionsOf(dataSource, 'email_sends')).toEqual([{ relname: monthPartition('email_sends', 0) }, { relname: monthPartition('email_sends', 1) }]);
      const alarm = (metric: string, statistic: string) =>
        dataSource.query(
          `INSERT INTO alarms (account_id, name, metric, statistic, period, comparison, threshold, evaluation_periods, datapoints_to_alarm, actions)
           VALUES ($1, $2, $2, $3, 3600, 'GreaterThanThreshold', 0, 1, 1, '{"email": true, "webhookUrls": []}')`,
          [ACCOUNT, metric, statistic],
        );
      await alarm('Reputation.BounceRate', 'Average');
      await alarm('Errors', 'Sum');

      // Reverted with records present: the alarms the code before it doesn't know go, the book it made goes, the other loses SES's SKUs.
      await migrateDownTo(dataSource, EMAIL_MESSAGES);

      expect(await dataSource.query(`SELECT metric FROM alarms`)).toEqual([{ metric: 'Errors' }]);
      expect(await dataSource.query(`SELECT to_regclass('email_sends') AS s, (SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'resource_usage_hourly' AND column_name = 'bytes') AS b`)).toEqual([
        { s: null, b: 0 },
      ]);
      expect(await dataSource.query(`SELECT id, prices FROM price_books WHERE valid_from > now() ORDER BY valid_from`)).toEqual([{ id: future, prices: cached }]);

      // Once an hour of mail is rated, it refuses: those are billed records.
      await dataSource.runMigrations({ transaction: 'each' });
      await dataSource.query(
        `INSERT INTO resource_usage_hourly (account_id, hour, resource_id, kind, name, price_book_id, byte_hours, hours, tier1_requests, tier2_requests, requests, bytes)
         VALUES ($1, date_trunc('hour', now()), gen_random_uuid(), 'email', 'shop.example.tn', (SELECT id FROM price_books LIMIT 1), 0, 0, 0, 0, 3, 36)`,
        [ACCOUNT],
      );
      await expect(migrateDownTo(dataSource, EMAIL_MESSAGES)).rejects.toThrow('1 hour(s) of mail were rated: they are billed records, and reverting would drop them');
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the estimate prices' migration gives books of AWS's prices not started yet what AWS bills that FF doesn't, with AWS's free tier and the price lists, adds its own from next month's first hour, leaves a book of other prices and every price of FF's as they were, and reverts", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, KEY_USES);
      // As after the key-uses migration, in a month later than its own: no book starts next month yet.
      const now = new Date();
      const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
      await dataSource.query(`DELETE FROM price_books WHERE valid_from > now()`);
      const emailed = withEmailPrices(withCachePrices(withQueuePrices(withStoragePrices(FIRST_PRICE_BOOK))));
      const manual = { ...emailed, source: { kind: 'manual' } };
      const book = async (validFrom: string, prices: unknown) =>
        (await dataSource.query(`INSERT INTO price_books (currency, valid_from, prices, created_by) VALUES ('TND', $1, $2, 'test') RETURNING id`, [validFrom, JSON.stringify(prices)]))[0].id as string;
      const future = await book('2099-01-01T00:00:00Z', emailed);
      const own = await book('2099-02-01T00:00:00Z', manual);
      const [{ prices: current }] = await dataSource.query(`SELECT prices FROM price_books WHERE valid_from <= now() ORDER BY valid_from DESC LIMIT 1`);

      await dataSource.runMigrations({ transaction: 'each' });

      const books = await dataSource.query(`SELECT valid_from, prices, created_by FROM price_books WHERE valid_from > now() ORDER BY valid_from`);
      expect(books).toEqual([
        { valid_from: next, prices: withEstimatePrices(current), created_by: 'system' },
        { valid_from: new Date('2099-01-01T00:00:00Z'), prices: withEstimatePrices(emailed), created_by: 'test' },
        { valid_from: new Date('2099-02-01T00:00:00Z'), prices: manual, created_by: 'test' },
      ]);
      expect(books.map((row: { prices: { prices: unknown; freeTier: unknown } }) => [row.prices.prices, row.prices.freeTier])).toEqual([
        [current.prices, current.freeTier],
        [emailed.prices, emailed.freeTier],
        [manual.prices, manual.freeTier],
      ]);

      // Reverted: the book it made goes, the other loses what it gained.
      await migrateDownTo(dataSource, KEY_USES);

      expect(await dataSource.query(`SELECT id, prices FROM price_books WHERE valid_from > now() ORDER BY valid_from`)).toEqual([
        { id: future, prices: emailed },
        { id: own, prices: manual },
      ]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the function-versions migration gives each function there a revision of its own and no version, a version going with its function, and reverts with versions present", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, AWS_ESTIMATE_PRICES);
      await addAccount(dataSource);
      for (const name of ['a', 'b']) {
        await dataSource.query(`INSERT INTO functions (name, account_id, runtime, code, memory, timeout) VALUES ($1, $2, 'nodejs', 'v1', 128, 5)`, [name, ACCOUNT]);
      }

      await dataSource.runMigrations({ transaction: 'each' });

      const functions = await dataSource.query<Array<{ id: string; revision_id: string; last_version: number }>>(`SELECT id, revision_id, last_version FROM functions ORDER BY name`);
      expect(functions.map((row) => row.last_version)).toEqual([0, 0]);
      expect(new Set(functions.map((row) => row.revision_id)).size).toBe(2);
      const version = `INSERT INTO function_versions (function_id, version, account_id, runtime, handler, package_type, code, code_sha256, code_size, package_sha256, memory, timeout, event_format, aws_endpoints)
        VALUES ($1, $2, $3, 'nodejs', 'function.handler', 'inline', 'v1', 'x', 2, 'y', 128, 5, 'lambda', '{}')`;
      await dataSource.query(version, [functions[0].id, 1, ACCOUNT]);
      await expect(dataSource.query(version, [functions[0].id, 1, ACCOUNT])).rejects.toThrow(/duplicate key/);
      await dataSource.query(version, [functions[1].id, 1, ACCOUNT]);
      await dataSource.query(`DELETE FROM functions WHERE id = $1`, [functions[1].id]);
      expect(await dataSource.query(`SELECT function_id, revision_id IS NOT NULL AS revised FROM function_versions`)).toEqual([{ function_id: functions[0].id, revised: true }]);

      await migrateDownTo(dataSource, AWS_ESTIMATE_PRICES);
      expect(await dataSource.query(`SELECT count(*)::int AS n FROM functions`)).toEqual([{ n: 1 }]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it('the function-aliases migration keeps an alias its function\'s once, going with it, and reverts with aliases present, the versions they named kept', async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, FUNCTION_VERSIONS);
      await addAccount(dataSource);
      const [{ id }] = await dataSource.query(`INSERT INTO functions (name, account_id, runtime, code, memory, timeout) VALUES ('f', $1, 'nodejs', 'v1', 128, 5) RETURNING id`, [ACCOUNT]);
      await dataSource.query(
        `INSERT INTO function_versions (function_id, version, account_id, runtime, handler, package_type, code, code_sha256, code_size, package_sha256, memory, timeout, event_format, aws_endpoints)
         VALUES ($1, 1, $2, 'nodejs', 'function.handler', 'inline', 'v1', 'x', 2, 'y', 128, 5, 'lambda', '{}')`,
        [id, ACCOUNT],
      );

      await dataSource.runMigrations({ transaction: 'each' });

      const alias = `INSERT INTO function_aliases (function_id, name, account_id, version) VALUES ($1, $2, $3, 1)`;
      await dataSource.query(alias, [id, 'live', ACCOUNT]);
      await expect(dataSource.query(alias, [id, 'live', ACCOUNT])).rejects.toThrow(/duplicate key/);
      await dataSource.query(alias, [id, 'dev', ACCOUNT]);
      expect(await dataSource.query(`SELECT name, revision_id IS NOT NULL AS revised FROM function_aliases ORDER BY name`)).toEqual([
        { name: 'dev', revised: true },
        { name: 'live', revised: true },
      ]);

      await migrateDownTo(dataSource, FUNCTION_VERSIONS);
      expect(await dataSource.query(`SELECT count(*)::int AS n FROM function_versions`)).toEqual([{ n: 1 }]);
      await dataSource.runMigrations({ transaction: 'each' });
      await dataSource.query(alias, [id, 'live', ACCOUNT]);
      await dataSource.query(`DELETE FROM functions WHERE id = $1`, [id]);
      expect(await dataSource.query(`SELECT count(*)::int AS n FROM function_aliases`)).toEqual([{ n: 0 }]);
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the code-storage migration gives every plan 5 GB, keeps a plan's own, and reverts", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, FUNCTION_ALIASES);
      await addShopPlan(dataSource, { codeStorageMb: 20480 });

      await dataSource.runMigrations({ transaction: 'each' });
      expect(await limitOnBoth(dataSource, 'codeStorageMb')).toEqual({ default: 5120, shop: 20480 });

      await migrateDownTo(dataSource, FUNCTION_ALIASES);
      expect(await limitOnBoth(dataSource, 'codeStorageMb')).toEqual({ default: null, shop: null });
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the invocation-versions migration says what ran each call, $LATEST and no alias for the calls before, a usage record still never changed, and reverts", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, CODE_STORAGE);
      await addAccount(dataSource);
      const [{ id }] = await dataSource.query(`INSERT INTO functions (name, account_id, runtime, code, memory, timeout) VALUES ('before', $1, 'nodejs', 'x', 128, 5) RETURNING id`, [
        ACCOUNT,
      ]);
      const [{ request_id: requestId }] = await dataSource.query(
        `INSERT INTO function_invocations (function_id, input, status) VALUES ($1, '{}', 'COMPLETED') RETURNING request_id`,
        [id],
      );
      await dataSource.query(
        `INSERT INTO usage_records (request_id, started_at, ended_at, account_id, function_id, function_name, runtime, memory_mb, duration_ms, billed_ms, status)
         VALUES ($1, now(), now(), $2, $3, 'before', 'nodejs', 128, 2, 2, 'success')`,
        [requestId, ACCOUNT, id],
      );

      await dataSource.runMigrations({ transaction: 'each' });
      const ran = () =>
        dataSource.query(
          `SELECT i.version AS "called", i.alias AS "calledThrough", u.version AS "billed", u.alias AS "billedThrough"
             FROM function_invocations i JOIN usage_records u USING (request_id) WHERE i.function_id = $1`,
          [id],
        );
      expect(await ran()).toEqual([{ called: null, calledThrough: null, billed: null, billedThrough: null }]);
      await expect(dataSource.query(`UPDATE usage_records SET version = 1 WHERE request_id = $1`, [requestId])).rejects.toThrow('append-only: UPDATE refused');

      await migrateDownTo(dataSource, CODE_STORAGE);
      expect(await dataSource.query(`SELECT count(*)::int AS n FROM usage_records WHERE request_id = $1`, [requestId])).toEqual([{ n: 1 }]);
      await expect(ran()).rejects.toThrow('column i.version does not exist');
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the capacity-versions migration keeps the samples before as $LATEST's, samples a version's Deployment beside them, and refuses to revert once one was", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, INVOCATION_VERSIONS);
      const fn = '6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b'; // a sample has no foreign key: it outlives its function
      const sampleOf = (version: number, instances: number, memoryMb: number) =>
        dataSource.query(
          `INSERT INTO capacity_samples (function_id, version, minute, account_id, instances, min_instances, memory_mb) VALUES ($1, $2, date_trunc('minute', now()), $3, $4, 0, $5)`,
          [fn, version, ACCOUNT, instances, memoryMb],
        );
      await dataSource.query(
        `INSERT INTO capacity_samples (function_id, minute, account_id, instances, min_instances, memory_mb) VALUES ($1, date_trunc('minute', now()), $2, 2, 1, 256)`,
        [fn, ACCOUNT],
      );

      await dataSource.runMigrations({ transaction: 'each' });
      const samples = () => dataSource.query(`SELECT version, instances, memory_mb FROM capacity_samples WHERE function_id = $1 ORDER BY version`, [fn]);
      expect(await samples()).toEqual([{ version: 0, instances: 2, memory_mb: 256 }]);
      // While only $LATEST's Deployments were sampled, it reverts.
      await migrateDownTo(dataSource, INVOCATION_VERSIONS);
      await expect(samples()).rejects.toThrow('column "version" does not exist');
      await dataSource.runMigrations({ transaction: 'each' });

      // A version's Deployment the same minute: a row of its own, at its memory, append-only as the others.
      await sampleOf(1, 3, 1024);
      await expect(sampleOf(1, 4, 1024)).rejects.toThrow('duplicate key value violates unique constraint "capacity_samples_');
      expect(await samples()).toEqual([
        { version: 0, instances: 2, memory_mb: 256 },
        { version: 1, instances: 3, memory_mb: 1024 },
      ]);
      await expect(dataSource.query(`UPDATE capacity_samples SET instances = 1 WHERE function_id = $1 AND version = 1`, [fn])).rejects.toThrow('append-only: UPDATE refused');
      await migrateDownTo(dataSource, CAPACITY_VERSIONS);
      await expect(dataSource.undoLastMigration({ transaction: 'each' })).rejects.toThrow(
        "1 capacity sample(s) of versions were taken: reverting would lose them, or count them at $LATEST's memory",
      );
      expect(await samples()).toHaveLength(2);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the URL-aliases migration keeps a function's URL as $LATEST's, its domains on it, gives an alias a URL of its own, gone with it, and refuses to revert once one has", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, CAPACITY_VERSIONS);
      await addAccount(dataSource);
      const [{ id }] = await dataSource.query(`INSERT INTO functions (name, account_id, runtime, code, memory, timeout) VALUES ('before', $1, 'nodejs', 'x', 128, 5) RETURNING id`, [
        ACCOUNT,
      ]);
      const urlOf = (urlId: string, alias: string | null) =>
        dataSource.query(`INSERT INTO function_urls (function_id, account_id, url_id, auth_type${alias ? ', alias' : ''}) VALUES ($1, $2, $3, 'NONE'${alias ? ', $4' : ''})`, [
          id,
          ACCOUNT,
          urlId,
          ...(alias ? [alias] : []),
        ]);
      await urlOf('a'.repeat(32), null);
      await dataSource.query(`INSERT INTO custom_domains (domain, account_id, function_id, token) VALUES ('shop.example.tn', $1, $2, $3)`, [ACCOUNT, id, 't'.repeat(32)]);

      await dataSource.runMigrations({ transaction: 'each' });
      const urls = () => dataSource.query(`SELECT url_id, alias FROM function_urls WHERE function_id = $1 ORDER BY alias NULLS FIRST`, [id]);
      expect(await urls()).toEqual([{ url_id: 'a'.repeat(32), alias: null }]);
      expect(await dataSource.query(`SELECT url_id FROM custom_domains WHERE domain = 'shop.example.tn'`)).toEqual([{ url_id: 'a'.repeat(32) }]);
      // $LATEST's once, as before; an alias's once, and only the function's own aliases.
      await expect(urlOf('b'.repeat(32), null)).rejects.toThrow('duplicate key value violates unique constraint "UQ_function_urls_latest"');
      await expect(urlOf('b'.repeat(32), 'live')).rejects.toThrow('violates foreign key constraint');
      await dataSource.query(`INSERT INTO function_aliases (function_id, account_id, name) VALUES ($1, $2, 'live')`, [id, ACCOUNT]);
      await urlOf('b'.repeat(32), 'live');
      await expect(urlOf('c'.repeat(32), 'live')).rejects.toThrow('duplicate key value violates unique constraint');
      await dataSource.query(`INSERT INTO custom_domains (domain, account_id, function_id, url_id, token) VALUES ('live.example.tn', $1, $2, $3, $4)`, [
        ACCOUNT,
        id,
        'b'.repeat(32),
        't'.repeat(32),
      ]);
      await migrateDownTo(dataSource, URL_ALIASES);
      await expect(dataSource.undoLastMigration({ transaction: 'each' })).rejects.toThrow(
        '1 alias(es) have a URL: reverting would delete them, as a function has one URL at most before',
      );

      // The alias goes, and its URL with it, and that URL's domain; then it reverts, $LATEST's URL and its domain kept.
      await dataSource.query(`DELETE FROM function_aliases WHERE function_id = $1`, [id]);
      expect(await urls()).toEqual([{ url_id: 'a'.repeat(32), alias: null }]);
      expect(await dataSource.query(`SELECT domain FROM custom_domains ORDER BY domain`)).toEqual([{ domain: 'shop.example.tn' }]);
      await migrateDownTo(dataSource, CAPACITY_VERSIONS);
      await expect(urls()).rejects.toThrow('column "alias" does not exist');
      expect(await dataSource.query(`SELECT domain FROM custom_domains WHERE function_id = $1`, [id])).toEqual([{ domain: 'shop.example.tn' }]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it('the trigger-qualifiers migration lets a schedule and a mapping name a version or an alias, those before running $LATEST, and refuses to revert once one does', async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, URL_ALIASES);
      await addAccount(dataSource);
      const [{ id }] = await dataSource.query(`INSERT INTO functions (name, account_id, runtime, code, memory, timeout) VALUES ('before', $1, 'nodejs', 'x', 128, 5) RETURNING id`, [
        ACCOUNT,
      ]);
      const [{ id: queue }] = await dataSource.query(`INSERT INTO queues (account_id, name, kind) VALUES ($1, 'orders', 'customer') RETURNING id`, [ACCOUNT]);
      await dataSource.query(`INSERT INTO schedules (account_id, function_id, name, expression) VALUES ($1, $2, 'nightly', 'rate(1 day)')`, [ACCOUNT, id]);
      await dataSource.query(`INSERT INTO event_source_mappings (account_id, function_id, queue_id, batch_size, maximum_batching_window_in_seconds) VALUES ($1, $2, $3, 10, 0)`, [
        ACCOUNT,
        id,
        queue,
      ]);

      await dataSource.runMigrations({ transaction: 'each' });
      const qualifiers = async () => [...(await dataSource.query(`SELECT qualifier FROM schedules`)), ...(await dataSource.query(`SELECT qualifier FROM event_source_mappings`))];
      expect(await qualifiers()).toEqual([{ qualifier: null }, { qualifier: null }]);
      await dataSource.query(`UPDATE schedules SET qualifier = 'live'`);
      await dataSource.query(`UPDATE event_source_mappings SET qualifier = '2'`);
      await migrateDownTo(dataSource, TRIGGER_QUALIFIERS);
      await expect(dataSource.undoLastMigration({ transaction: 'each' })).rejects.toThrow(
        '2 schedule(s) and mapping(s) name a version or an alias: reverting would have them run $LATEST instead',
      );

      // Back on $LATEST, both revert.
      await dataSource.query(`UPDATE schedules SET qualifier = NULL`);
      await dataSource.query(`UPDATE event_source_mappings SET qualifier = NULL`);
      await migrateDownTo(dataSource, URL_ALIASES);
      await expect(qualifiers()).rejects.toThrow('column "qualifier" does not exist');
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the access-key-functions migration names each of an account's own keys its ID, a deploy's none, gives no key a function, every plan 10 keys but one with its own, and reverts revoking a key that named functions alone", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, ALARM_DIMENSIONS);
      await addAccount(dataSource);
      await addShopPlan(dataSource, { accessKeys: 3 });
      const key = (id: string, more = '') => dataSource.query(`INSERT INTO storage_keys (id, account_id, secret${more ? ', expires_at' : ''}) VALUES ($1, $2, '{}'${more})`, [id, ACCOUNT]);
      await key('AKFFAAAAAAAAAAAAAAAA');
      await key('AKFFBBBBBBBBBBBBBBBB', ", now() + interval '1 hour'");

      await dataSource.runMigrations({ transaction: 'each' });
      const keys = () => dataSource.query(`SELECT id, name, functions, function_access AS "functionAccess", revoked_at IS NOT NULL AS revoked FROM storage_keys ORDER BY id`);
      expect(await keys()).toEqual([
        { id: 'AKFFAAAAAAAAAAAAAAAA', name: 'AKFFAAAAAAAAAAAAAAAA', functions: null, functionAccess: null, revoked: false },
        { id: 'AKFFBBBBBBBBBBBBBBBB', name: null, functions: null, functionAccess: null, revoked: false },
      ]);
      expect(await limitOnBoth(dataSource, 'accessKeys')).toEqual({ default: 10, shop: 3 });
      // A name once among the account's working keys; functions with their level, and a level with functions, alone.
      const named = (id: string, columns: string, values: string) => dataSource.query(`INSERT INTO storage_keys (id, account_id, secret, ${columns}) VALUES ($1, $2, '{}', ${values})`, [id, ACCOUNT]);
      await expect(named('AKFFCCCCCCCCCCCCCCCC', 'name', `'AKFFAAAAAAAAAAAAAAAA'`)).rejects.toThrow('UQ_storage_keys_name');
      await expect(named('AKFFCCCCCCCCCCCCCCCC', 'name, functions', `'c', '{orders}'`)).rejects.toThrow('violates check constraint');
      await expect(named('AKFFCCCCCCCCCCCCCCCC', 'name, function_access', `'c', 'invoke'`)).rejects.toThrow('violates check constraint');
      await expect(named('AKFFCCCCCCCCCCCCCCCC', 'name, functions, function_access', `'c', '{orders}', 'run'`)).rejects.toThrow('violates check constraint');
      await named('AKFFCCCCCCCCCCCCCCCC', 'name, functions, function_access', `'functions', '{*}', 'write'`);
      await named('AKFFDDDDDDDDDDDDDDDD', 'name, buckets, functions, function_access', `'photos', '{photos}', '{orders}', 'invoke'`);

      await migrateDownTo(dataSource, ALARM_DIMENSIONS);
      expect((await dataSource.query(`SELECT id, revoked_at IS NOT NULL AS revoked FROM storage_keys ORDER BY id`)).map(({ id, revoked }: { id: string; revoked: boolean }) => `${id} ${revoked}`)).toEqual([
        'AKFFAAAAAAAAAAAAAAAA false',
        'AKFFBBBBBBBBBBBBBBBB false',
        'AKFFCCCCCCCCCCCCCCCC true',
        'AKFFDDDDDDDDDDDDDDDD false',
      ]);
      expect(await limitOnBoth(dataSource, 'accessKeys')).toEqual({ default: null, shop: null });
      await expect(keys()).rejects.toThrow('column "name" does not exist');
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it.each([
    { added: 'lambda', migration: LAMBDA_ENDPOINT, every: 's3,sqs,sesv2' },
    { added: 'sns', migration: SNS_ENDPOINT, every: 's3,sqs,sesv2,lambda' },
  ])("the $added endpoint's migration gives it to a function and a version that took every one there was, leaves one that sends a service to AWS as it was, and reverts with it in a list and a key's use of it", async ({ added, migration, every: before }) => {
    const previous = migrationNames[migrationNames.indexOf(migration) - 1];
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, previous);
      await addAccount(dataSource);
      const fn = async (name: string, endpoints?: string): Promise<string> => {
        const columns = endpoints === undefined ? '' : ', aws_endpoints';
        const values = endpoints === undefined ? [name, ACCOUNT] : [name, ACCOUNT, endpoints];
        const [{ id }] = await dataSource.query(
          `INSERT INTO functions (name, account_id, runtime, code, memory, timeout${columns}) VALUES ($1, $2, 'nodejs', 'v1', 128, 5${endpoints === undefined ? '' : ', $3'}) RETURNING id`,
          values,
        );
        return id;
      };
      const every = await fn('every');
      await fn('mail-at-aws', '{s3,sqs}');
      const version = (number: number, endpoints: string) =>
        dataSource.query(
          `INSERT INTO function_versions (function_id, version, account_id, runtime, handler, package_type, code, code_sha256, code_size, package_sha256, memory, timeout, event_format, aws_endpoints)
           VALUES ($1, $2, $3, 'nodejs', 'index.handler', 'inline', 'v1', 'sha', 2, 'sha', 128, 5, 'lambda', $4)`,
          [every, number, ACCOUNT, endpoints],
        );
      await version(1, `{${before}}`);
      await version(2, '{sqs}');
      const use = (service: string) =>
        dataSource.query(`INSERT INTO key_uses (holder, service, resource, operation, account_id, first_day, last_day) VALUES ('AKFFAAAAAAAAAAAAAAAA', $1, 'orders', 'Get', $2, current_date, current_date)`, [service, ACCOUNT]);
      await use('s3');
      const lists = async () => [
        ...(await dataSource.query(`SELECT name, aws_endpoints::text AS endpoints FROM functions ORDER BY name`)).map((row: { name: string; endpoints: string }) => `${row.name} ${row.endpoints}`),
        ...(await dataSource.query(`SELECT version, aws_endpoints::text AS endpoints FROM function_versions ORDER BY version`)).map((row: { version: number; endpoints: string }) => `${row.version} ${row.endpoints}`),
      ];

      await migrateUpTo(dataSource, migration);

      const now = `{${before},${added}}`;
      expect(await lists()).toEqual([`every ${now}`, 'mail-at-aws {s3,sqs}', `1 ${now}`, '2 {sqs}']);
      await fn('made-now');
      await fn('it-alone', `{${added}}`);
      await use(added);
      expect((await lists()).filter((row) => /^(made-now|it-alone) /.test(row))).toEqual([`it-alone {${added}}`, `made-now ${now}`]);

      await migrateDownTo(dataSource, previous);
      expect(await lists()).toEqual([`every {${before}}`, 'it-alone {}', `made-now {${before}}`, 'mail-at-aws {s3,sqs}', `1 {${before}}`, '2 {sqs}']);
      expect(await dataSource.query(`SELECT service::text FROM key_uses`)).toEqual([{ service: 's3' }]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the SNS endpoint's migration gives every plan its three limits on topics, none of them on, and reverts without them", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      const topics = async () => (({ topics, subscriptionsPerTopic, topicRequestsPerSecond }) => [topics, subscriptionsPerTopic, topicRequestsPerSecond])((await defaultPlan(dataSource)).limits);
      expect(await topics()).toEqual([0, 20, 100]);

      await migrateDownTo(dataSource, migrationNames[migrationNames.indexOf(SNS_ENDPOINT) - 1]);
      expect(await topics()).toEqual([undefined, undefined, undefined]);
    });
  });

  it("the resource-tags migration keeps a function's tags, each key once, going with their function; reverted, they go", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, LAMBDA_ENDPOINT);
      expect(await dataSource.query(`SELECT to_regclass('resource_tags') AS t`)).toEqual([{ t: null }]);
      await dataSource.runMigrations({ transaction: 'each' });
      await addAccount(dataSource);
      const [{ id }] = await dataSource.query(`INSERT INTO functions (name, account_id, runtime, code, memory, timeout) VALUES ('tagged', $1, 'nodejs', 'v1', 128, 5) RETURNING id`, [ACCOUNT]);
      const tag = (key: string, value: string) => dataSource.query(`INSERT INTO resource_tags (account_id, function_id, key, value) VALUES ($1, $2, $3, $4)`, [ACCOUNT, id, key, value]);
      await tag('team', 'shop');
      await tag('stage', '');

      await expect(tag('team', 'again')).rejects.toThrow(/duplicate key value violates unique constraint/);
      expect(await dataSource.query(`SELECT key, value FROM resource_tags ORDER BY key`)).toEqual([
        { key: 'stage', value: '' },
        { key: 'team', value: 'shop' },
      ]);
      await dataSource.query(`DELETE FROM functions WHERE id = $1`, [id]);
      expect(await dataSource.query(`SELECT count(*)::int AS n FROM resource_tags`)).toEqual([{ n: 0 }]);

      await migrateDownTo(dataSource, LAMBDA_ENDPOINT);
      expect(await dataSource.query(`SELECT to_regclass('resource_tags') AS t`)).toEqual([{ t: null }]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it('the function-descriptions migration gives every function there is an empty description and no role, and reverts with both set', async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, RESOURCE_TAGS);
      await addAccount(dataSource);
      await dataSource.query(`INSERT INTO functions (name, account_id, runtime, code, memory, timeout) VALUES ('before', $1, 'nodejs', 'v1', 128, 5)`, [ACCOUNT]);
      await dataSource.runMigrations({ transaction: 'each' });

      expect(await dataSource.query(`SELECT description, role FROM functions`)).toEqual([{ description: '', role: null }]);
      await dataSource.query(`UPDATE functions SET description = $1, role = $2`, ['é'.repeat(256), `arn:aws:iam::${ACCOUNT}:role/orders`]);
      await expect(dataSource.query(`UPDATE functions SET description = $1`, ['d'.repeat(257)])).rejects.toThrow(/value too long/);

      await migrateDownTo(dataSource, RESOURCE_TAGS);
      expect(await dataSource.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'functions' AND column_name IN ('description', 'role')`)).toEqual([]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the function-updates migration gives a function being created its change under way since its creation, one in ERROR its last update Failed for its error, every other one Successful, and reverts with all three", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, FUNCTION_DESCRIPTIONS);
      await addAccount(dataSource);
      const insert = (name: string, status: string, error: string | null) =>
        dataSource.query(`INSERT INTO functions (name, account_id, runtime, code, memory, timeout, status, error, created_at) VALUES ($1, $2, 'nodejs', 'v1', 128, 5, $3, $4, '2026-11-02T12:00:00Z')`, [
          name,
          ACCOUNT,
          status,
          error,
        ]);
      await insert('active', 'ACTIVE', null);
      await insert('creating', 'CREATING', null);
      await insert('failed', 'ERROR', 'Runtime.ImportModuleError: no module');
      await dataSource.runMigrations({ transaction: 'each' });

      expect(await dataSource.query(`SELECT name, update_status, update_reason, update_started_at FROM functions ORDER BY name`)).toEqual([
        { name: 'active', update_status: 'Successful', update_reason: null, update_started_at: null },
        { name: 'creating', update_status: 'InProgress', update_reason: null, update_started_at: new Date('2026-11-02T12:00:00Z') },
        { name: 'failed', update_status: 'Failed', update_reason: 'Runtime.ImportModuleError: no module', update_started_at: null },
      ]);
      await expect(dataSource.query(`UPDATE functions SET update_status = 'Pending'`)).rejects.toThrow(/invalid input value for enum/);

      await migrateDownTo(dataSource, FUNCTION_DESCRIPTIONS);
      expect(await dataSource.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'functions' AND column_name IN ('update_status', 'update_reason', 'update_started_at')`)).toEqual([]);
      expect(await dataSource.query(`SELECT to_regtype('functions_update_status_enum') AS t`)).toEqual([{ t: null }]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the cache-measures migration samples caches by month, append-only, rates their hours beside the others', lets an alarm watch a cache and go with it, gives books not started yet ElastiCache's SKU, adds its own from next month's first hour, and reverts unless a cache's hour is rated", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, CACHES);
      // As after the queue-billing migration, in a month later than its own: no book starts next month yet.
      const now = new Date();
      const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
      await dataSource.query(`DELETE FROM price_books WHERE valid_from > now()`);
      const queued = withQueuePrices(withStoragePrices(FIRST_PRICE_BOOK));
      const [{ id: future }] = await dataSource.query(`INSERT INTO price_books (currency, valid_from, prices, created_by) VALUES ('TND', '2099-01-01T00:00:00Z', $1, 'test') RETURNING id`, [
        JSON.stringify(queued),
      ]);
      const [{ prices: current }] = await dataSource.query(`SELECT prices FROM price_books WHERE valid_from <= now() ORDER BY valid_from DESC LIMIT 1`);

      await dataSource.runMigrations({ transaction: 'each' });

      expect(await dataSource.query(`SELECT valid_from, prices, created_by FROM price_books WHERE valid_from > now() ORDER BY valid_from`)).toEqual([
        // The migrations of the prices after it give both SES's SKUs, then FF's own prices.
        { valid_from: next, prices: withLatestPrices(withEmailPrices(withCachePrices(current))), created_by: 'system' },
        { valid_from: new Date('2099-01-01T00:00:00Z'), prices: withLatestPrices(withEmailPrices(withCachePrices(queued))), created_by: 'test' },
      ]);
      await addAccount(dataSource);
      const cache = async (name: string, port: number) =>
        (
          await dataSource.query(
            `INSERT INTO caches (account_id, name, server_name, port, memory_mb, password_sha256, status) VALUES ($1, $2, $3, $4, 64, repeat('0', 64), 'active') RETURNING id`,
            [ACCOUNT, name, `fc-${String(port).padStart(24, '0')}`, port],
          )
        )[0].id as string;
      const alarm = (cacheId: string | null, metric: string, statistic: string) =>
        dataSource.query(
          `INSERT INTO alarms (account_id, cache_id, name, metric, statistic, period, comparison, threshold, evaluation_periods, datapoints_to_alarm, actions)
           VALUES ($1, $2, $3, $3, $4, 3600, 'GreaterThanThreshold', 0, 1, 1, '{"email": true, "webhookUrls": []}')`,
          [ACCOUNT, cacheId, metric, statistic],
        );
      const gone = await cache('gone', 6400);
      await alarm(gone, 'Evictions', 'Sum');
      await dataSource.query(`DELETE FROM caches WHERE id = $1`, [gone]);
      expect(await dataSource.query(`SELECT count(*)::int AS n FROM alarms`)).toEqual([{ n: 0 }]); // it went with its cache
      const sessions = await cache('sessions', 6401);
      await dataSource.query(
        `INSERT INTO cache_samples (cache_id, hour, account_id, name, memory_mb, bytes_used, connections, hits, misses, evictions, process_started_at)
         VALUES ($1, date_trunc('hour', now()), $2, 'sessions', 64, 1000, 1, 0, 0, 0, now())`,
        [sessions, ACCOUNT],
      );
      await expect(dataSource.query(`UPDATE cache_samples SET bytes_used = 0`)).rejects.toThrow(/is append-only: UPDATE refused/);
      await expect(dataSource.query(`DELETE FROM cache_samples`)).rejects.toThrow(/is append-only: DELETE refused/);
      expect(await partitionsOf(dataSource, 'cache_samples')).toEqual([{ relname: monthPartition('cache_samples', 0) }, { relname: monthPartition('cache_samples', 1) }]);
      await alarm(sessions, 'BytesUsedForCache', 'Maximum');
      await alarm(null, 'Errors', 'Sum');

      // Reverted with samples present: the alarms the code before it doesn't know go, the book it made goes, the other loses ElastiCache's SKU.
      await migrateDownTo(dataSource, CACHES);

      expect(await dataSource.query(`SELECT metric FROM alarms`)).toEqual([{ metric: 'Errors' }]);
      expect(await dataSource.query(`SELECT to_regclass('cache_samples') AS s, (SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'alarms' AND column_name = 'cache_id') AS a`)).toEqual([
        { s: null, a: 0 },
      ]);
      expect(await dataSource.query(`SELECT id, prices FROM price_books WHERE valid_from > now() ORDER BY valid_from`)).toEqual([{ id: future, prices: queued }]);

      // Once a cache's hour is rated, it refuses: those are billed records.
      await dataSource.runMigrations({ transaction: 'each' });
      await dataSource.query(
        `INSERT INTO resource_usage_hourly (account_id, hour, resource_id, kind, name, price_book_id, byte_hours, hours, tier1_requests, tier2_requests, requests)
         VALUES ($1, date_trunc('hour', now()), $2, 'cache', 'sessions', (SELECT id FROM price_books LIMIT 1), 67108864, 1, 0, 0, 0)`,
        [ACCOUNT, sessions],
      );
      await expect(migrateDownTo(dataSource, CACHES)).rejects.toThrow('1 hour(s) of caches were rated: they are billed records, and reverting would drop them');
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the mail migration gives every plan the sandbox's limits, keeps an identity its account's once and an address once on its list, and reverts", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      const identity = (accountId: string, name: string, type = 'DOMAIN') =>
        dataSource.query(`INSERT INTO email_identities (account_id, identity, type) VALUES ($1, $2, $3)`, [accountId, name, type]);
      const suppressed = (address: string, reason: string) => dataSource.query(`INSERT INTO email_suppressions (account_id, address, reason) VALUES ($1, $2, $3)`, [ACCOUNT, address, reason]);
      await identity(ACCOUNT, 'shop.example.tn');
      await identity('000000000002', 'shop.example.tn'); // another account's, of the same name
      await expect(identity(ACCOUNT, 'shop.example.tn')).rejects.toThrow(/duplicate key/);
      await expect(identity(ACCOUNT, '192.0.2.1', 'IP_ADDRESS')).rejects.toThrow(/violates check constraint/);
      await suppressed('gone@example.tn', 'BOUNCE');
      await expect(suppressed('gone@example.tn', 'COMPLAINT')).rejects.toThrow(/duplicate key/);
      await expect(suppressed('angry@example.tn', 'SPAM')).rejects.toThrow(/violates check constraint/);
      expect((await defaultPlan(dataSource)).limits).toMatchObject({ emailIdentities: 2, emailsPerDay: 200, emailsPerSecond: 1 });

      await migrateDownTo(dataSource, CACHE_MEASURES);

      expect(await dataSource.query(`SELECT to_regclass('email_identities') AS i, to_regclass('email_suppressions') AS s`)).toEqual([{ i: null, s: null }]);
      const { limits } = await defaultPlan(dataSource);
      expect([limits.emailIdentities, limits.emailsPerDay, limits.emailsPerSecond]).toEqual([undefined, undefined, undefined]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the mail-sending migration keeps a message once by its ID, in one of its three states, an account's sending once, a new one's SES's defaults, and reverts with both present", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      const message = (id: string, status = 'QUEUED') =>
        dataSource.query(
          `INSERT INTO email_messages (id, account_id, identity, from_address, return_path, recipients, recipient_count, size_bytes, status)
           VALUES ($1, $2, 'shop.example.tn', 'orders@shop.example.tn', 'b-x@bounces.mail.localhost', '[]', 1, 10, $3)`,
          [id, ACCOUNT, status],
        );
      await message('3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b');
      await expect(message('3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b')).rejects.toThrow(/duplicate key/);
      await expect(message('4f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b', 'DELIVERED')).rejects.toThrow(/violates check constraint/);
      await dataSource.query(`INSERT INTO email_sending (account_id) VALUES ($1)`, [ACCOUNT]);
      await expect(dataSource.query(`INSERT INTO email_sending (account_id) VALUES ($1)`, [ACCOUNT])).rejects.toThrow(/duplicate key/);
      await expect(dataSource.query(`UPDATE email_sending SET enforcement_status = 'BANNED'`)).rejects.toThrow(/violates check constraint/);
      expect(await dataSource.query(`SELECT production_access, sending_enabled, enforcement_status FROM email_sending`)).toEqual([
        { production_access: false, sending_enabled: true, enforcement_status: 'HEALTHY' },
      ]);

      await migrateDownTo(dataSource, EMAIL_IDENTITIES);

      expect(await dataSource.query(`SELECT to_regclass('email_messages') AS m, to_regclass('email_sending') AS s`)).toEqual([{ m: null, s: null }]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it('the closed-account-deletion migration gives an account closed before it the whole default notice from now, one not closed none, and reverts with a deletion recorded', async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, INVOCATION_HISTORY);
      await addAccount(dataSource, '000000000001', 'Open');
      await addAccount(dataSource, '000000000002', 'Shut', 'closed');

      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, CLOSED_ACCOUNT_DELETION);

      const rows = await dataSource.query<Array<{ id: string; days: string | null; deleted: Date | null }>>(
        `SELECT id, round(extract(epoch FROM data_deletion_due_at - now()) / 86400)::text AS days, data_deleted_at AS deleted FROM accounts ORDER BY id`,
      );
      expect(rows).toEqual([
        { id: '000000000001', days: null, deleted: null },
        { id: '000000000002', days: '30', deleted: null },
      ]);
      await dataSource.query(`UPDATE accounts SET data_deleted_at = now() WHERE id = '000000000002'`);

      await migrateDownTo(dataSource, INVOCATION_HISTORY);

      expect(await dataSource.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'accounts' AND column_name LIKE 'data_%'`)).toEqual([]);
      expect(await dataSource.query(`SELECT id, status FROM accounts ORDER BY id`)).toEqual([
        { id: '000000000001', status: 'active' },
        { id: '000000000002', status: 'closed' },
      ]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the unique-function-names migration renames all but the oldest of an account's functions with one name, records each in its audit log, and reverts keeping the names", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, ALARMS);
      await addAccount(dataSource, '000000000001');
      await addAccount(dataSource, '000000000002', 'B');
      const created = async (accountId: string, name: string, minutesAgo: number): Promise<string> => {
        const [{ id }] = await dataSource.query(
          `INSERT INTO functions (name, account_id, runtime, code, memory, timeout, status, created_at)
           VALUES ($1, $2, 'nodejs', 'x', 128, 5, 'ERROR', now() - make_interval(mins => $3)) RETURNING id`,
          [name, accountId, minutesAgo],
        );
        return id;
      };
      const oldest = await created('000000000001', 'test', 30);
      const second = await created('000000000001', 'test', 20);
      const third = await created('000000000001', 'test', 10);
      const elsewhere = await created('000000000002', 'test', 5);
      const alone = await created('000000000001', 'testing', 1);
      const printed = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      const indexes = () => dataSource.query(`SELECT indexdef FROM pg_indexes WHERE tablename = 'functions' AND indexname NOT LIKE 'PK_%'`);
      const names = () => dataSource.query(`SELECT id, name FROM functions ORDER BY created_at`);

      let lines: unknown[];
      try {
        await dataSource.runMigrations({ transaction: 'each' });
      } finally {
        lines = printed.mock.calls.map(([line]) => line); // before the restore, which forgets them
        printed.mockRestore();
      }

      const renamed = { [second]: `test-${second.slice(0, 8)}`, [third]: `test-${third.slice(0, 8)}` };
      expect(await names()).toEqual([
        { id: oldest, name: 'test' },
        { id: second, name: renamed[second] },
        { id: third, name: renamed[third] },
        { id: elsewhere, name: 'test' },
        { id: alone, name: 'testing' },
      ]);
      expect(await dataSource.query(`SELECT account_id, actor, actor_label, action, resource, details FROM audit_log ORDER BY resource`)).toEqual(
        [second, third].sort().map((id) => ({
          account_id: '000000000001',
          actor: 'system',
          actor_label: 'FF',
          action: 'function.update',
          resource: `function:${id}`,
          details: {
            changed: ['name'],
            name: renamed[id],
            outcome: "renamed by FF: another of the account's functions had the same name, and names are now unique",
          },
        })),
      );
      // The migrations after it print their own lines too: this one's are the renames.
      expect(lines.filter((line) => String(line).startsWith('Renamed ')).sort()).toEqual(
        [second, third].sort().map((id) => `Renamed function:${id} of account 000000000001 to "${renamed[id]}": another of its functions had the same name`),
      );
      expect(await indexes()).toEqual([{ indexdef: expect.stringMatching(/^CREATE UNIQUE INDEX .* ON public\.functions USING btree \(account_id, name\)$/) }]);
      const another = await dataSource
        .query(`INSERT INTO functions (name, account_id, runtime, code, memory, timeout) VALUES ('test', '000000000001', 'nodejs', 'x', 128, 5)`)
        .then(() => 'accepted', (error: Error) => error.message);
      expect(another).toMatch(/^duplicate key value violates unique constraint/);

      await migrateDownTo(dataSource, ALARMS);

      expect(await indexes()).toEqual([{ indexdef: expect.stringMatching(/^CREATE INDEX .* ON public\.functions USING btree \(account_id\)$/) }]);
      expect((await names()).map((row: { name: string }) => row.name)).toEqual(['test', renamed[second], renamed[third], 'test', 'testing']);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the event-format migration gives every function that exists FF's original wrapper, a new one Lambda's event, and reverts with both present", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, FUNCTION_ENVIRONMENTS);
      await addAccount(dataSource, '000000000001');
      const insert = (name: string) =>
        dataSource.query(`INSERT INTO functions (name, account_id, runtime, code, memory, timeout) VALUES ($1, '000000000001', 'nodejs', 'x', 128, 5)`, [name]);
      await insert('reads-event-body');
      const printed = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      try {
        await dataSource.runMigrations({ transaction: 'each' });
        expect(printed).toHaveBeenCalledWith("1 function(s) keep the event they had, FF's original wrapper: each moves to AWS Lambda's with an update");
      } finally {
        printed.mockRestore();
      }
      await insert('made-after');

      expect(await dataSource.query(`SELECT name, event_format FROM functions ORDER BY created_at, name`)).toEqual([
        { name: 'reads-event-body', event_format: 'wrapped' },
        { name: 'made-after', event_format: 'lambda' },
      ]);

      await migrateDownTo(dataSource, FUNCTION_ENVIRONMENTS);
      expect((await dataSource.query(`SELECT count(*)::int AS n FROM functions`))[0].n).toBe(2);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the function-packages migration gives every function that exists its code's hash and size as the backend computes them, inline with function.handler, and reverts keeping the code", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, SCHEDULES);
      await addAccount(dataSource, '000000000001');
      // A letter outside ASCII: the size counts the bytes of its UTF-8, two.
      const code = "export const handler = async () => 'café';\n";
      await dataSource.query(`INSERT INTO functions (name, account_id, runtime, code, memory, timeout) VALUES ('made-before', '000000000001', 'nodejs', $1, 128, 5)`, [code]);

      await dataSource.runMigrations({ transaction: 'each' });

      const { codeSha256, codeSize } = inlineCodeFacts(code);
      expect(codeSize).toBe(code.length + 1);
      expect(await dataSource.query(`SELECT package_type, handler, code_sha256, code_size FROM functions`)).toEqual([
        { package_type: 'inline', handler: 'function.handler', code_sha256: codeSha256, code_size: codeSize },
      ]);

      await migrateDownTo(dataSource, SCHEDULES);
      expect(await dataSource.query(`SELECT code FROM functions`)).toEqual([{ code }]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("keeps inline code's hash and size with its code, whatever writes the row, and a package's as the backend gives them", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await addAccount(dataSource, '000000000001');
      const facts = async (name: string) => (await dataSource.query(`SELECT code_sha256, code_size FROM functions WHERE name = $1`, [name]))[0];
      const of = (code: string) => {
        const { codeSha256, codeSize } = inlineCodeFacts(code);
        return { code_sha256: codeSha256, code_size: codeSize };
      };

      // Written without them, or with others: inline code's are its code's.
      await dataSource.query(`INSERT INTO functions (name, account_id, runtime, code, memory, timeout) VALUES ('raw', '000000000001', 'nodejs', 'v1', 128, 5)`);
      await dataSource.query(
        `INSERT INTO functions (name, account_id, runtime, code, code_sha256, code_size, memory, timeout) VALUES ('wrong', '000000000001', 'nodejs', 'v1', 'not it', 7, 128, 5)`,
      );
      expect(await facts('raw')).toEqual(of('v1'));
      expect(await facts('wrong')).toEqual(of('v1'));
      await dataSource.query(`UPDATE functions SET code = 'é' WHERE name = 'raw'`);
      await dataSource.query(`UPDATE functions SET code_size = 0 WHERE name = 'wrong'`);
      expect(await facts('raw')).toEqual(of('é'));
      expect(await facts('wrong')).toEqual(of('v1'));

      // A package's are the backend's, from the package: its inline code, if any, says nothing of them.
      const zip = { code_sha256: 'n4bQgYhMfWWaL+qgxVrQFaO/TxsrC4Is0V1sFbDwCgg=', code_size: 4_096 };
      await dataSource.query(
        `INSERT INTO functions (name, account_id, runtime, code, package_type, code_sha256, code_size, memory, timeout) VALUES ('zipped', '000000000001', 'python', '', 'zip', $1, $2, 128, 5)`,
        [zip.code_sha256, zip.code_size],
      );
      expect(await facts('zipped')).toEqual(zip);
      // Back to inline code: its code's again.
      await dataSource.query(`UPDATE functions SET package_type = 'inline', code = 'v2' WHERE name = 'zipped'`);
      expect(await facts('zipped')).toEqual(of('v2'));
    });
  });

  it("the inline-code-packages migration names each package function's package, an inline one's at its next rollout, makes no package inline, and reverts with both named", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, CODE_IMAGES);
      await addAccount(dataSource);
      const zipped = 'n4bQgYhMfWWaL+qgxVrQFaO/TxsrC4Is0V1sFbDwCgg=';
      await dataSource.query(
        `INSERT INTO functions (name, account_id, runtime, code, package_type, code_sha256, code_size, memory, timeout) VALUES ('zipped', $1, 'python', '', 'zip', $2, 4096, 128, 5)`,
        [ACCOUNT, zipped],
      );
      await dataSource.query(`INSERT INTO functions (name, account_id, runtime, code, memory, timeout) VALUES ('inline', $1, 'nodejs', 'v1', 128, 5)`, [ACCOUNT]);
      await dataSource.query(
        `INSERT INTO packages (account_id, code_sha256, code_size, unpacked_size, file_count, files) VALUES ($1, $2, 4096, 9000, 1, '{app.py}')`,
        [ACCOUNT, zipped],
      );

      await dataSource.runMigrations({ transaction: 'each' });

      expect(await dataSource.query(`SELECT name, package_sha256 FROM functions ORDER BY name`)).toEqual([
        { name: 'inline', package_sha256: null },
        { name: 'zipped', package_sha256: zipped },
      ]);
      expect(await dataSource.query(`SELECT code_sha256, inline FROM packages`)).toEqual([{ code_sha256: zipped, inline: false }]);

      await dataSource.query(`UPDATE functions SET package_sha256 = 'its own package' WHERE name = 'inline'`);
      await migrateDownTo(dataSource, CODE_IMAGES);
      expect(await dataSource.query(`SELECT count(*)::int AS n FROM functions`)).toEqual([{ n: 2 }]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it('the bank-transfers migration reverts with a pro-forma present, unless a withholding receivable exists, which the ledger keeps (P-35)', async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await addAccount(dataSource);
      await dataSource.query(
        `INSERT INTO payments (account_id, method, reference, currency, credit_minor, vat_percent, vat_minor, total_minor, buyer_name, requested_by)
         VALUES ($1, 'bank_transfer', 'FF-ABCD-EFGH', 'TND', 50000, 19, 9500, 59500, 'A', 'dev')`,
        [ACCOUNT],
      );
      await dataSource.query(`INSERT INTO ledger_accounts (type, currency) VALUES ('withholding_receivable', 'TND')`);
      await migrateDownTo(dataSource, BANK_TRANSFERS);

      await expect(dataSource.undoLastMigration({ transaction: 'each' })).rejects.toThrow(/violated by some row/);
      expect(await dataSource.query(`SELECT count(*)::int AS n FROM payments`)).toEqual([{ n: 1 }]); // nothing undone

      await withScratchDatabase(settings, 'ff_test', async (fresh) => {
        await fresh.runMigrations({ transaction: 'each' });
        await addAccount(fresh);
        await fresh.query(
          `INSERT INTO payments (account_id, method, reference, currency, credit_minor, vat_percent, vat_minor, total_minor, buyer_name, requested_by)
           VALUES ($1, 'bank_transfer', 'FF-ABCD-EFGH', 'TND', 50000, 19, 9500, 59500, 'A', 'dev')`,
          [ACCOUNT],
        );

        await migrateDownTo(fresh, CREDIT_CONTROLS);

        expect(await fresh.query(`SELECT to_regclass('payments') AS t`)).toEqual([{ t: null }]);
        await expect(fresh.query(`INSERT INTO ledger_accounts (type, currency) VALUES ('withholding_receivable', 'TND')`)).rejects.toThrow(/violates check constraint/);
        await fresh.runMigrations({ transaction: 'each' });
        expect(await schemaDrift(fresh)).toEqual([]);
      });
    });
  });

  it("the credit-controls migration reverts with e-mails sent and an owner's shares, and the ledger stops notifying (P-33)", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await dataSource.query(`INSERT INTO accounts (id, name, status, plan_id, low_balance_percents) VALUES ($1, 'A', 'active', '${DEFAULT_PLAN}', '{80,20}')`, [ACCOUNT]);
      const posted = await new LedgerService(dataSource).grantCredit({ accountId: ACCOUNT, currency: 'TND', amountMinor: 5000n, kind: LedgerTransactionKind.PROMO, idempotencyKey: 'promo:1' });
      await dataSource.query(`INSERT INTO low_balance_notices (account_id, credit_transaction_id, percent, balance_minor) VALUES ($1, $2, 80, 4000)`, [ACCOUNT, posted.transaction.id]);

      await migrateDownTo(dataSource, RATING);

      const left = await dataSource.query(
        `SELECT to_regclass('low_balance_notices') AS t, (SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'accounts' AND column_name = 'low_balance_percents') AS c`,
      );
      expect(left).toEqual([{ t: null, c: 0 }]);
      expect(await ffFunctions(dataSource)).toEqual(['ff_check_ledger_transaction', 'ff_ensure_month_partition', 'ff_guard_price_book', 'ff_refuse_change']);

      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it('the rating migration reverts with charges present; applied again, it refuses a price book that starts within an hour, naming it (P-32)', async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await addAccount(dataSource);
      const hour = `date_trunc('hour', now())`;
      await dataSource.query(`INSERT INTO rating_runs (hour, accounts, shadow) VALUES (${hour}, 1, true)`);
      await dataSource.query(
        `INSERT INTO usage_hourly (account_id, hour, function_id, price_book_id, on_demand_requests, on_demand_mb_ms, provisioned_requests, provisioned_mb_ms, provisioned_time_mb_ms, reserved_mb_ms)
         VALUES ($1, ${hour}, gen_random_uuid(), (SELECT id FROM price_books LIMIT 1), 1, 128, 0, 0, 0, 0)`,
        [ACCOUNT],
      );
      await dataSource.query(`INSERT INTO usage_charges (account_id, hour, currency, amount_minor, month_to_date_minor, shadow) VALUES ($1, ${hour}, 'TND', 0, 0, true)`, [ACCOUNT]);

      await migrateDownTo(dataSource, LEDGER);

      const tables = await dataSource.query(`SELECT to_regclass('usage_hourly') AS h, to_regclass('usage_charges') AS c, to_regclass('rating_runs') AS r`);
      expect(tables).toEqual([{ h: null, c: null, r: null }]);
      const [{ id }] = await dataSource.query(`INSERT INTO price_books (currency, valid_from, prices, created_by) VALUES ('TND', '2099-01-01T10:30:00Z', '{}', 'test') RETURNING id`);
      await expect(dataSource.runMigrations({ transaction: 'each' })).rejects.toThrow(
        `Price books must start at a whole hour, UTC, for the hourly rating (P-32), and these don't: ${id} (2099-01-01T10:30:00.000Z).`,
      );

      await dataSource.query(`DELETE FROM price_books WHERE id = $1`, [id]); // it hasn't started
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it('the ledger migration reverts with entries present, though its tables refuse every change but an insert (P-31)', async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await addAccount(dataSource);
      await new LedgerService(dataSource).grantCredit({ accountId: ACCOUNT, currency: 'TND', amountMinor: 5000n, kind: LedgerTransactionKind.PROMO, idempotencyKey: 'promo:1' });

      await migrateDownTo(dataSource, PRICE_BOOKS);

      const tables = await dataSource.query(`SELECT to_regclass('ledger_accounts') AS a, to_regclass('ledger_transactions') AS t, to_regclass('ledger_entries') AS e`);
      expect(tables).toEqual([{ a: null, t: null, e: null }]);
      expect(await ffFunctions(dataSource)).toEqual(['ff_ensure_month_partition', 'ff_guard_price_book', 'ff_refuse_change']);

      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the database-billing migration gives books not started yet databases' and buckets' SKUs, adds its own from next month's first hour, keeps samples append-only, and reverts with them present", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await addAccount(dataSource);
      const [{ id: database }] = await dataSource.query(
        `INSERT INTO databases (account_id, name, db_name, status, storage_notice) VALUES ($1, 'orders', 'ff_0123456789abcdef01234567', 'read_only', 100) RETURNING id`,
        [ACCOUNT],
      );
      const hour = `date_trunc('hour', now())`;
      await dataSource.query(`INSERT INTO database_samples (database_id, hour, account_id, name, size_bytes, connections) VALUES ($1, ${hour}, $2, 'orders', 7634423, 2)`, [database, ACCOUNT]);
      await dataSource.query(
        `INSERT INTO resource_usage_hourly (account_id, hour, resource_id, kind, name, price_book_id, byte_hours, hours, tier1_requests, tier2_requests)
         VALUES ($1, ${hour}, $2, 'database', 'orders', (SELECT id FROM price_books LIMIT 1), 7634423, 1, 0, 0)`,
        [ACCOUNT, database],
      );
      await expect(dataSource.query(`UPDATE database_samples SET size_bytes = 0`)).rejects.toThrow(/is append-only: UPDATE refused/);
      await expect(dataSource.query(`DELETE FROM resource_usage_hourly`)).rejects.toThrow('resource_usage_hourly is append-only: DELETE refused');
      await expect(dataSource.query(`UPDATE databases SET storage_notice = 90`)).rejects.toThrow(/violates check constraint/);

      await migrateDownTo(dataSource, DATABASES);

      const left = await dataSource.query(
        `SELECT to_regclass('database_samples') AS s, to_regclass('resource_usage_hourly') AS r,
                (SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'databases' AND column_name = 'storage_notice') AS c,
                (SELECT count(*)::int FROM price_books WHERE prices -> 'source' ? 'storagePriceLists') AS b`,
      );
      expect(left).toEqual([{ s: null, r: null, c: 0, b: 0 }]);
      // A book that hasn't started, without the SKUs, as an operator may have added one: applied again, it gains them.
      const [{ id: future }] = await dataSource.query(`INSERT INTO price_books (currency, valid_from, prices, created_by) VALUES ('TND', '2099-01-01T00:00:00Z', $1, 'test') RETURNING id`, [
        JSON.stringify(FIRST_PRICE_BOOK),
      ]);

      await dataSource.runMigrations({ transaction: 'each' });

      const now = new Date();
      const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
      const books = await dataSource.query(`SELECT id, valid_from, prices, created_by FROM price_books WHERE valid_from > now() ORDER BY valid_from`);
      // Before them, a book of FF's own prices from the next hour, as FF has an account here.
      expect(books.slice(-2)).toEqual([
        // The migrations of the prices after it give both SQS's SKU, ElastiCache's and SES's, then FF's own prices.
        { id: expect.any(String), valid_from: next, prices: withLatestPrices(withEmailPrices(withCachePrices(withQueuePrices(withStoragePrices(FIRST_PRICE_BOOK))))), created_by: 'system' },
        { id: future, valid_from: new Date('2099-01-01T00:00:00Z'), prices: withLatestPrices(withEmailPrices(withCachePrices(withQueuePrices(withStoragePrices(FIRST_PRICE_BOOK))))), created_by: 'test' },
      ]);
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the database-operations migration lets an alarm watch a database and go with it, and an account's storage be off with its reason only; it reverts with both present", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await dataSource.query(`INSERT INTO accounts (id, name, status, plan_id, storage_disabled_at, storage_disabled_reason) VALUES ($1, 'A', 'active', '${DEFAULT_PLAN}', now(), 'Abuse')`, [ACCOUNT]);
      await expect(dataSource.query(`UPDATE accounts SET storage_disabled_reason = NULL`)).rejects.toThrow(/violates check constraint/);
      const database = async (name: string, dbName: string) =>
        (await dataSource.query(`INSERT INTO databases (account_id, name, db_name, status) VALUES ($1, $2, $3, 'active') RETURNING id`, [ACCOUNT, name, dbName]))[0].id as string;
      const alarm = (databaseId: string | null, metric: string, period: number) =>
        dataSource.query(
          `INSERT INTO alarms (account_id, database_id, name, metric, statistic, period, comparison, threshold, evaluation_periods, datapoints_to_alarm, actions)
           VALUES ($1, $2, $3, $3, 'Maximum', $4, 'GreaterThanThreshold', 8, 1, 1, '{"email": true, "webhookUrls": []}')`,
          [ACCOUNT, databaseId, metric, period],
        );
      const gone = await database('gone', 'ff_0123456789abcdef01234567');
      await alarm(gone, 'DatabaseConnections', 3600);
      await dataSource.query(`DELETE FROM databases WHERE id = $1`, [gone]);
      expect(await dataSource.query(`SELECT count(*)::int AS n FROM alarms`)).toEqual([{ n: 0 }]); // it went with its database
      await alarm(await database('kept', 'ff_0123456789abcdef01234568'), 'VolumeBytesUsed', 3600);
      await alarm(null, 'Instances', 60);

      await migrateDownTo(dataSource, DATABASE_BILLING);

      expect(await dataSource.query(`SELECT metric FROM alarms`)).toEqual([{ metric: 'Instances' }]); // the account's alarm stays
      const columns = await dataSource.query(
        `SELECT table_name, column_name FROM information_schema.columns
          WHERE table_name IN ('alarms', 'accounts') AND column_name IN ('database_id', 'storage_disabled_at', 'storage_disabled_reason') ORDER BY 1, 2`,
      );
      expect(columns).toEqual([]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the buckets migration keeps a bucket's name once across FF, a key's secret sealed, and buckets' requests counted by month, append-only; it reverts with all three present", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      const bucket = (account: string, name: string, storeName: string) =>
        dataSource.query(`INSERT INTO buckets (account_id, name, store_name) VALUES ($1, $2, $3) RETURNING id, status`, [account, name, storeName]);
      const [photos] = await bucket(ACCOUNT, 'photos', 'ff-0123456789abcdef01234567');
      expect(photos.status).toBe('active');
      await expect(bucket('000000000002', 'photos', 'ff-0123456789abcdef01234568')).rejects.toThrow(/duplicate key value violates unique constraint/);
      await expect(bucket(ACCOUNT, 'other', 'ff-0123456789abcdef01234567')).rejects.toThrow(/duplicate key value violates unique constraint/);
      await expect(dataSource.query(`UPDATE buckets SET status = 'gone'`)).rejects.toThrow(/violates check constraint/);
      await dataSource.query(`INSERT INTO storage_keys (id, account_id, secret, buckets, read_only) VALUES ('AKFFAAAAAAAAAAAAAAAA', $1, '{"v": 1}', '{photos}', true)`, [ACCOUNT]);
      const minute = `date_trunc('minute', now())`;
      await dataSource.query(
        `INSERT INTO storage_request_counts (bucket_id, minute, class, writer, account_id, name, requests, gets, puts, errors4xx, errors5xx, bytes_in, bytes_out)
         VALUES ($1, ${minute}, 'tier1', gen_random_uuid(), $2, 'photos', 3, 0, 3, 0, 0, 3000, 0)`,
        [photos.id, ACCOUNT],
      );
      await expect(dataSource.query(`UPDATE storage_request_counts SET requests = 0`)).rejects.toThrow(/is append-only: UPDATE refused/);
      await expect(dataSource.query(`DELETE FROM storage_request_counts`)).rejects.toThrow(/is append-only: DELETE refused/);
      expect(await partitionsOf(dataSource, 'storage_request_counts')).toEqual([{ relname: monthPartition('storage_request_counts', 0) }, { relname: monthPartition('storage_request_counts', 1) }]);

      await migrateDownTo(dataSource, DATABASE_OPERATIONS);

      expect(await dataSource.query(`SELECT to_regclass('buckets') AS b, to_regclass('storage_keys') AS k, to_regclass('storage_request_counts') AS c`)).toEqual([{ b: null, k: null, c: null }]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  it("the bucket samples migration keeps each bucket's hours by month, append-only, and an account's buckets' storage notice at 80 or 100; it reverts", async () => {
    await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await dataSource.getRepository(Account).save({ id: ACCOUNT, name: 'Samples', planId: DEFAULT_PLAN, status: AccountStatus.ACTIVE });
      const hour = `date_trunc('hour', now())`;
      await dataSource.query(
        `INSERT INTO bucket_samples (bucket_id, hour, account_id, name, size_bytes, objects) VALUES (gen_random_uuid(), ${hour}, $1, 'photos', 161480253, 1204)`,
        [ACCOUNT],
      );
      await expect(dataSource.query(`UPDATE bucket_samples SET size_bytes = 0`)).rejects.toThrow(/is append-only: UPDATE refused/);
      await expect(dataSource.query(`DELETE FROM bucket_samples`)).rejects.toThrow(/is append-only: DELETE refused/);
      expect(await partitionsOf(dataSource, 'bucket_samples')).toEqual([{ relname: monthPartition('bucket_samples', 0) }, { relname: monthPartition('bucket_samples', 1) }]);
      await dataSource.query(`UPDATE accounts SET bucket_storage_notice = 100 WHERE id = $1`, [ACCOUNT]);
      await expect(dataSource.query(`UPDATE accounts SET bucket_storage_notice = 90 WHERE id = $1`, [ACCOUNT])).rejects.toThrow(/violates check constraint/);

      await migrateDownTo(dataSource, FUNCTION_KEYS);

      expect(await dataSource.query(`SELECT to_regclass('bucket_samples') AS s`)).toEqual([{ s: null }]);
      expect(await dataSource.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'accounts' AND column_name = 'bucket_storage_notice'`)).toEqual([]);
      await dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(dataSource)).toEqual([]);
    });
  });

  describe("the migrations that rename the default plan", () => {
    const before = async (dataSource: DataSource) => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, CODE_IMAGE_FORMATS);
    };
    const accounts = (dataSource: DataSource) => dataSource.query(`SELECT id, status, plan_id AS plan FROM accounts ORDER BY id`);
    const plans = async (dataSource: DataSource) => (await dataSource.query<Array<{ id: string; name: string }>>(`SELECT id, name FROM plans ORDER BY id`)).map(({ id, name }) => `${id} ${name}`);

    it('move every account on it, closed ones too, leave the other plans alone, and revert', async () => {
      await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
        await before(dataSource);
        await dataSource.query(`UPDATE plans SET limits = limits || '{"functions": 40}' WHERE id = 'beta'`); // as an operator changed it
        await addShopPlan(dataSource, { functions: 3 });
        await addAccount(dataSource, '000000000001');
        await addAccount(dataSource, '000000000002', 'Closed');
        await addAccount(dataSource, '000000000003', 'Shop');
        await dataSource.query(`UPDATE accounts SET status = 'closed', data_deletion_due_at = now() WHERE id = '000000000002'`);
        await dataSource.query(`UPDATE accounts SET plan_id = 'shop' WHERE id = '000000000003'`);

        await dataSource.runMigrations({ transaction: 'each' });
        expect(await accounts(dataSource)).toEqual([
          { id: '000000000001', status: 'active', plan: 'starter' },
          { id: '000000000002', status: 'closed', plan: 'starter' },
          { id: '000000000003', status: 'active', plan: 'shop' },
        ]);
        expect(await plans(dataSource)).toEqual(['shop Shop', 'starter Starter']);
        expect((await defaultPlan(dataSource)).limits).toEqual({ ...DEFAULT_LIMITS, functions: 40 });

        // An operator's change since goes back with the accounts, and the limits that came after these migrations go.
        const laterLimits = { fifoQueues: undefined, topics: undefined, subscriptionsPerTopic: undefined, topicRequestsPerSecond: undefined };
        await dataSource.query(`UPDATE plans SET limits = limits || '{"functions": 50}' WHERE id = 'starter'`);
        await migrateDownTo(dataSource, CODE_IMAGE_FORMATS);
        expect((await accounts(dataSource)).map(({ plan }: { plan: string }) => plan)).toEqual(['beta', 'beta', 'shop']);
        expect(await plans(dataSource)).toEqual(['beta Beta', 'shop Shop']);
        expect((await defaultPlan(dataSource)).limits).toEqual({ ...DEFAULT_LIMITS, ...laterLimits, functions: 50 });
      });
    });

    it('keep the old row until the second, for the backend still running, whose accounts made on it in the meantime move then', async () => {
      await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
        await dataSource.runMigrations({ transaction: 'each' });
        await migrateDownTo(dataSource, OWN_PRICE_BOOK);
        expect(await plans(dataSource)).toEqual(['beta Beta', 'starter Starter']);
        await addAccount(dataSource);
        await dataSource.query(`UPDATE accounts SET plan_id = 'beta'`);

        await dataSource.runMigrations({ transaction: 'each' });

        expect(await plans(dataSource)).toEqual(['starter Starter']);
        expect((await accounts(dataSource)).map(({ plan }: { plan: string }) => plan)).toEqual([DEFAULT_PLAN]);
      });
    });

    it('keep a name an operator gave the plan, both ways', async () => {
      await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
        await before(dataSource);
        await dataSource.query(`UPDATE plans SET name = 'Pilots' WHERE id = 'beta'`);
        await dataSource.runMigrations({ transaction: 'each' });
        expect(await plans(dataSource)).toEqual(['starter Pilots']);
        await migrateDownTo(dataSource, CODE_IMAGE_FORMATS);
        expect(await plans(dataSource)).toEqual(['beta Pilots']);
      });
    });

    it('refuse, changing nothing, where a plan of that ID exists already', async () => {
      await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
        await before(dataSource);
        await addAccount(dataSource);
        await dataSource.query(`INSERT INTO plans (id, name, limits) SELECT 'starter', 'Mine', limits FROM plans WHERE id = 'beta'`);
        await expect(dataSource.runMigrations({ transaction: 'each' })).rejects.toThrow('A plan "starter" exists already');
        expect(await plans(dataSource)).toEqual(['beta Beta', 'starter Mine']);
        expect(await dataSource.query(`SELECT plan_id AS plan FROM accounts`)).toEqual([{ plan: 'beta' }]);
      });
    });
  });

  describe("the migration that gives FF its own prices, in place of AWS's", () => {
    const latest = LAST_AWS_BOOK;
    const LATER = new Date('2099-01-01T00:00:00Z');
    /** FF as it was before it, with one book of AWS's prices valid and one that starts later; that one's ID. */
    const before = async (dataSource: DataSource, prices: unknown = latest): Promise<string> => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, STARTER_PLAN);
      await dataSource.query(`DELETE FROM price_books WHERE valid_from > now()`);
      const [{ id }] = await dataSource.query(`INSERT INTO price_books (currency, valid_from, prices, created_by) VALUES ('TND', $1, $2, 'test') RETURNING id`, [LATER, JSON.stringify(prices)]);
      return id;
    };
    const scheduled = (dataSource: DataSource) => dataSource.query(`SELECT valid_from, prices, created_by FROM price_books WHERE valid_from > now() ORDER BY valid_from`);

    it("starts them at the next whole hour where FF has accounts, gives them to the books that haven't started, and reverts", async () => {
      await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
        const later = await before(dataSource);
        await addAccount(dataSource);
        const [{ prices: valid }] = await dataSource.query(`SELECT prices FROM price_books WHERE valid_from <= now() ORDER BY valid_from DESC LIMIT 1`);
        const nextHour = new Date((Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000);

        await dataSource.runMigrations({ transaction: 'each' });

        // The migration of the prices after it gives both every other price of FF's own, each keeping what this one made of it.
        expect(await scheduled(dataSource)).toEqual([
          { valid_from: nextHour, prices: withLastPrices({ ...valid, source: { kind: 'manual' }, prices: { ...valid.prices, ...OWN_PRICES } }), created_by: 'system' },
          {
            valid_from: LATER,
            prices: withLastPrices({ ...latest, source: { kind: 'manual', replaced: latest }, prices: { ...latest.prices, ...OWN_PRICES } }),
            created_by: 'test',
          },
        ]);

        await migrateDownTo(dataSource, STARTER_PLAN);
        expect(await dataSource.query(`SELECT id, prices FROM price_books WHERE valid_from > now()`)).toEqual([{ id: later, prices: latest }]);
        await dataSource.runMigrations({ transaction: 'each' });
        expect(await schemaDrift(dataSource)).toEqual([]);
      });
    });

    it('leaves a new installation, which has no account, the book it has until the next one starts', async () => {
      await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
        await before(dataSource);

        await dataSource.runMigrations({ transaction: 'each' });

        expect(await scheduled(dataSource)).toEqual([{ valid_from: LATER, prices: withLastPrices(replacedByOwnPrices(latest)), created_by: 'test' }]);
      });
    });

    it("changes nothing where an operator has set other prices than AWS's", async () => {
      await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
        const manual = { ...latest, source: { kind: 'manual' } };
        await before(dataSource, manual);
        await addAccount(dataSource);

        await dataSource.runMigrations({ transaction: 'each' });

        expect(await scheduled(dataSource)).toEqual([{ valid_from: LATER, prices: manual, created_by: 'test' }]);
      });
    });
  });

  describe("the migration that makes FF's own the prices that were still AWS's, and leaves running time alone a free size", () => {
    const latest = LAST_AWS_BOOK;
    /** A book of FF's first own prices, as their migration makes one where FF has accounts. */
    const own = FIRST_OWN_BOOK;
    const LATER = new Date('2099-01-01T00:00:00Z');
    /**
     * FF as it was before it, where it had accounts when its first own prices came: their book in force, and one that
     * starts later, that one's ID. A book starts in the future, so its guard steps aside for the one in force.
     */
    const before = async (dataSource: DataSource, prices: unknown = replacedByOwnPrices(latest)): Promise<string> => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, OLD_PLAN_ROW);
      await dataSource.query(`DELETE FROM price_books WHERE valid_from > now()`);
      await dataSource.query(`ALTER TABLE price_books DISABLE TRIGGER price_books_guard`);
      await dataSource.query(`INSERT INTO price_books (currency, valid_from, prices, created_by) VALUES ('TND', date_trunc('hour', now()) - interval '1 hour', $1, 'system')`, [JSON.stringify(own)]);
      await dataSource.query(`ALTER TABLE price_books ENABLE TRIGGER price_books_guard`);
      const [{ id }] = await dataSource.query(`INSERT INTO price_books (currency, valid_from, prices, created_by) VALUES ('TND', $1, $2, 'test') RETURNING id`, [LATER, JSON.stringify(prices)]);
      return id;
    };
    const scheduled = (dataSource: DataSource) => dataSource.query(`SELECT valid_from, prices, created_by FROM price_books WHERE valid_from > now() ORDER BY valid_from`);

    it("starts them at the next whole hour where FF has accounts, gives them to the books that haven't started, and reverts", async () => {
      await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
        const later = await before(dataSource);
        await addAccount(dataSource);
        const nextHour = new Date((Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000);

        await dataSource.runMigrations({ transaction: 'each' });

        expect(await scheduled(dataSource)).toEqual([
          // The migration of the topics' price, after this one, rewrote it: it hadn't started.
          { valid_from: nextHour, prices: replacedBy(withTopicPrice, OWN_BOOK), created_by: 'system' },
          { valid_from: LATER, prices: withLastPrices(replacedByOwnPrices(latest)), created_by: 'test' },
        ]);
        // The book in force stays as it was: the hours it priced keep their prices.
        expect(await dataSource.query(`SELECT prices FROM price_books WHERE valid_from <= now() ORDER BY valid_from DESC LIMIT 1`)).toEqual([{ prices: own }]);

        await migrateDownTo(dataSource, OLD_PLAN_ROW);
        expect(await dataSource.query(`SELECT id, prices FROM price_books WHERE valid_from > now()`)).toEqual([{ id: later, prices: replacedByOwnPrices(latest) }]);
        await dataSource.runMigrations({ transaction: 'each' });
        expect(await schemaDrift(dataSource)).toEqual([]);
      });
    });

    it('leaves a new installation, which has no account, the book it has until the next one starts', async () => {
      await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
        await before(dataSource);

        await dataSource.runMigrations({ transaction: 'each' });

        expect(await scheduled(dataSource)).toEqual([{ valid_from: LATER, prices: withLastPrices(replacedByOwnPrices(latest)), created_by: 'test' }]);
      });
    });

    it('changes nothing where an operator has made a book of other prices', async () => {
      await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
        const operators = { ...own, prices: { ...own.prices, requestsPerMillion: '0.5' } };
        await before(dataSource, operators);
        await addAccount(dataSource);

        await dataSource.runMigrations({ transaction: 'each' });

        expect(await scheduled(dataSource)).toEqual([{ valid_from: LATER, prices: operators, created_by: 'test' }]);
      });
    });
  });

  describe("the migration that gives topics' requests a price, and a kind of their own in the hourly sums", () => {
    /** FF as it was before it, every price its own: their book in force, as where FF has accounts. */
    const before = async (dataSource: DataSource, prices: Book = OWN_BOOK, createdBy = 'system'): Promise<void> => {
      await dataSource.runMigrations({ transaction: 'each' });
      await migrateDownTo(dataSource, FIFO_TOPICS);
      await dataSource.query(`DELETE FROM price_books WHERE valid_from > now()`);
      await dataSource.query(`ALTER TABLE price_books DISABLE TRIGGER price_books_guard`);
      await dataSource.query(`INSERT INTO price_books (currency, valid_from, prices, created_by) VALUES ('TND', date_trunc('hour', now()) - interval '1 hour', $1, $2)`, [JSON.stringify(prices), createdBy]);
      await dataSource.query(`ALTER TABLE price_books ENABLE TRIGGER price_books_guard`);
      await addAccount(dataSource);
    };
    const scheduled = (dataSource: DataSource) => dataSource.query(`SELECT valid_from, prices, created_by FROM price_books WHERE valid_from > now() ORDER BY valid_from`);

    it('starts it at the next whole hour, the book in force as it was, and reverts', async () => {
      await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
        await before(dataSource);
        const nextHour = new Date((Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000);

        await dataSource.runMigrations({ transaction: 'each' });

        expect(await scheduled(dataSource)).toEqual([{ valid_from: nextHour, prices: TOPIC_BOOK, created_by: 'system' }]);
        expect(await dataSource.query(`SELECT prices FROM price_books WHERE valid_from <= now() ORDER BY valid_from DESC LIMIT 1`)).toEqual([{ prices: OWN_BOOK }]);

        await migrateDownTo(dataSource, FIFO_TOPICS);
        expect(await scheduled(dataSource)).toEqual([]);
        await dataSource.runMigrations({ transaction: 'each' });
        expect(await schemaDrift(dataSource)).toEqual([]);
      });
    });

    it('adds none where an operator has made a book of other prices, and is not reverted once a topic is billed', async () => {
      await withScratchDatabase(settings, 'ff_test', async (dataSource) => {
        await before(dataSource, { ...OWN_BOOK, prices: { ...OWN_BOOK.prices, queueRequestsPerMillion: [{ upToRequests: null, price: '3' }] } }, 'someone');

        await dataSource.runMigrations({ transaction: 'each' });

        expect(await scheduled(dataSource)).toEqual([]);
        await dataSource.query(
          `INSERT INTO resource_usage_hourly (account_id, hour, resource_id, kind, name, price_book_id, byte_hours, hours, tier1_requests, tier2_requests, requests)
           SELECT $1, date_trunc('hour', now()), gen_random_uuid(), 'topic', 'news', id, 0, 0, 0, 0, 1 FROM price_books ORDER BY valid_from DESC LIMIT 1`,
          [ACCOUNT],
        );
        await migrateDownTo(dataSource, TOPIC_PRICE);
        await expect(dataSource.undoLastMigration({ transaction: 'each' })).rejects.toThrow('1 hour(s) of topics were rated');
      });
    });
  });

  describe('after the migrations', () => {
    let db: ScratchDatabase;

    beforeAll(async () => {
      db = await createScratchDatabase(settings, 'ff_test');
      await db.dataSource.runMigrations({ transaction: 'each' });
      // Functions belong to accounts (P-12).
      await db.dataSource.getRepository(Account).save({ id: ACCOUNT, name: 'Test', planId: DEFAULT_PLAN, status: AccountStatus.ACTIVE });
    });

    afterAll(async () => {
      await db?.drop();
    });

    const columns = (): Promise<ColumnRow[]> =>
      db.dataSource.query(
        `SELECT table_name, column_name, data_type, column_default FROM information_schema.columns
          WHERE table_schema = 'public' ORDER BY table_name, ordinal_position`,
      );

    it('nothing is pending, and the schema is exactly what the entities describe', async () => {
      await expect(assertSchemaUpToDate(db.dataSource)).resolves.toBeUndefined();
      expect(await schemaDrift(db.dataSource)).toEqual([]);
    });

    it('names tables and columns in snake_case, defaults UUIDs to gen_random_uuid(), and keeps time zones', async () => {
      const rows = await columns();
      const tables = [...new Set(rows.map((row) => row.table_name))].sort();
      const monthly = /^(usage_records|capacity_samples|database_samples|bucket_samples|storage_request_counts|queue_request_counts|queue_samples|async_event_counts|topic_request_counts|cache_samples|email_sends)_\d{4}_\d{2}$/; // their partitions, one per month

      expect(tables.filter((table) => !monthly.test(table))).toEqual([
        'accounts',
        'alarms',
        'api_keys',
        'async_event_counts',
        'audit_log',
        'bucket_samples',
        'buckets',
        'cache_samples',
        'caches',
        'capacity_samples',
        'currencies',
        'custom_domains',
        'database_samples',
        'databases',
        'email_identities',
        'email_messages',
        'email_sending',
        'email_sends',
        'email_suppressions',
        'event_source_mappings',
        'function_aliases',
        'function_environments',
        'function_event_invoke_configs',
        'function_invocations',
        'function_metrics',
        'function_policies',
        'function_urls',
        'function_versions',
        'functions',
        'invitations',
        'invoice_counters',
        'invoice_lines',
        'invoice_notices',
        'invoices',
        'key_uses',
        'ledger_accounts',
        'ledger_entries',
        'ledger_transactions',
        'low_balance_notices',
        'memberships',
        'migrations',
        'notification_deliveries',
        'packages',
        'payments',
        'plans',
        'platform_settings',
        'price_books',
        'queue_deduplications',
        'queue_groups',
        'queue_messages',
        'queue_move_tasks',
        'queue_receive_attempts',
        'queue_request_counts',
        'queue_samples',
        'queue_sizes',
        'queues',
        'rate_limited_invocations',
        'rating_runs',
        'resource_tags',
        'resource_usage_hourly',
        'schedules',
        'stack_resources',
        'stacks',
        'storage_keys',
        'storage_request_counts',
        'tax_rates',
        'topic_deduplications',
        'topic_request_counts',
        'topic_signing_keys',
        'topic_subscriptions',
        'topics',
        'usage_charges',
        'usage_hourly',
        'usage_records',
        'users',
        'webhook_secrets',
      ]);
      expect(tables.filter((table) => monthly.test(table))).toEqual([
        monthPartition('async_event_counts', 0),
        monthPartition('async_event_counts', 1),
        monthPartition('bucket_samples', 0),
        monthPartition('bucket_samples', 1),
        monthPartition('cache_samples', 0),
        monthPartition('cache_samples', 1),
        monthPartition('capacity_samples', 0),
        monthPartition('capacity_samples', 1),
        monthPartition('database_samples', 0),
        monthPartition('database_samples', 1),
        monthPartition('email_sends', 0),
        monthPartition('email_sends', 1),
        monthPartition('queue_request_counts', 0),
        monthPartition('queue_request_counts', 1),
        monthPartition('queue_samples', 0),
        monthPartition('queue_samples', 1),
        monthPartition('storage_request_counts', 0),
        monthPartition('storage_request_counts', 1),
        monthPartition('topic_request_counts', 0),
        monthPartition('topic_request_counts', 1),
        usagePartition(0),
        usagePartition(1),
      ]);
      expect(rows.filter((row) => !/^[a-z][a-z0-9_]*$/.test(row.column_name))).toEqual([]);
      for (const table of ['functions', 'function_invocations', 'function_metrics', 'users', 'invitations', 'price_books', 'ledger_accounts', 'ledger_transactions', 'payments', 'notification_deliveries', 'alarms', 'packages', 'buckets', 'queues', 'email_identities']) {
        expect(rows.find((row) => row.table_name === table && row.column_name === 'id')?.column_default).toBe(
          'gen_random_uuid()',
        );
      }
      const appTimestamps = rows.filter((row) => row.table_name !== 'migrations' && /^timestamp/.test(row.data_type));
      expect(appTimestamps.length).toBeGreaterThanOrEqual(6);
      expect(appTimestamps.filter((row) => row.data_type !== 'timestamp with time zone')).toEqual([]);
    });

    it('stores and reads entities through the repositories, with the API field names unchanged', async () => {
      const functions = db.dataSource.getRepository(Function);
      const invocations = db.dataSource.getRepository(FunctionInvocation);
      const fn = await functions.save(
        functions.create({
          name: 'hello',
          accountId: ACCOUNT,
          runtime: Runtime.PYTHON,
          code: 'def handler(event, context):\n    return 1\n',
          memory: 128,
          timeout: 5,
          status: FunctionStatus.ACTIVE,
        }),
      );
      await invocations.save(
        invocations.create({ functionId: fn.id, input: { a: 1 }, status: InvocationStatus.COMPLETED, duration: 1.5 }),
      );

      const [page, total] = await invocations.findAndCount({
        where: { functionId: fn.id },
        order: { createdAt: 'DESC' },
      });
      expect(fn.id).toMatch(UUID);
      expect(total).toBe(1);
      expect(page[0]).toMatchObject({ functionId: fn.id, input: { a: 1 }, status: 'COMPLETED', duration: 1.5 });
      expect(page[0].createdAt).toBeInstanceOf(Date);
      expect(await functions.findOneBy({ id: fn.id })).toMatchObject({
        accountId: ACCOUNT,
        minInstances: 0,
        maxInstances: 3,
        scaleToZero: true,
        packageType: 'inline',
        handler: 'function.handler',
        codeSize: 42,
      });
      const [raw] = await db.dataSource.query(
        'SELECT account_id, min_instances, scale_to_zero, code_size FROM functions WHERE id = $1',
        [fn.id],
      );
      expect(raw).toEqual({ account_id: ACCOUNT, min_instances: 0, scale_to_zero: true, code_size: 42 });
    });

    it('deletes a function with its invocations and metrics, and keeps its usage records (P-20)', async () => {
      const functions = db.dataSource.getRepository(Function);
      const fn = await functions.save(
        functions.create({ name: 'doomed', accountId: ACCOUNT, runtime: Runtime.NODEJS, code: 'x', memory: 128, timeout: 5 }),
      );
      await db.dataSource
        .getRepository(FunctionInvocation)
        .save({ functionId: fn.id, status: InvocationStatus.ERROR, duration: 2 });
      await db.dataSource.getRepository(FunctionMetrics).save({
        functionId: fn.id,
        timestamp: new Date(),
        memoryUsage: 0,
        requestCount: 1,
        responseTimeP50: 2,
        responseTimeP95: 2,
        responseTimeP99: 2,
        errorCount: 1,
        activeInstances: 1,
        maxConcurrency: 1,
      });

      await db.dataSource.query(
        `INSERT INTO usage_records (request_id, started_at, ended_at, account_id, function_id, function_name, runtime, memory_mb,
           duration_ms, billed_ms, status) VALUES (gen_random_uuid(), now(), now(), $1, $2, 'doomed', 'nodejs', 128, 2, 2, 'error')`,
        [ACCOUNT, fn.id],
      );

      await functions.delete(fn.id);

      const [counts] = await db.dataSource.query(
        `SELECT (SELECT count(*)::int FROM function_invocations WHERE function_id = $1) AS invocations,
                (SELECT count(*)::int FROM function_metrics WHERE function_id = $1) AS metrics,
                (SELECT count(*)::int FROM usage_records WHERE function_id = $1) AS usage`,
        [fn.id],
      );
      expect(counts).toEqual({ invocations: 0, metrics: 0, usage: 1 });
    });

    it('running the migrations again changes nothing', async () => {
      expect(await db.dataSource.runMigrations({ transaction: 'each' })).toEqual([]);
    });

    it('every migration reverts, newest first, and applies again', async () => {
      for (let i = 0; i < MIGRATIONS.length; i++) await db.dataSource.undoLastMigration({ transaction: 'each' });

      expect([...new Set((await columns()).map((row) => row.table_name))]).toEqual(['migrations']);
      const enums = await db.dataSource.query(
        `SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE n.nspname = 'public' AND t.typtype = 'e'`,
      );
      expect(enums).toEqual([]);
      expect(await ffFunctions(db.dataSource)).toEqual([]);
      expect(await pendingMigrations(db.dataSource)).toEqual(migrationNames);

      await db.dataSource.runMigrations({ transaction: 'each' });
      expect(await schemaDrift(db.dataSource)).toEqual([]);
    });
  });
});
