/**
 * L2: asynchronous calls on a real PostgreSQL (ADR 0010): an event kept in its
 * function's queue, which its first call makes, its size on the queue; two
 * workers never running an event at once; a stopped worker's event back once
 * its lease ends, its attempt counted as failed; a failing call retried a
 * minute, then two minutes later, then dropped, each attempt in the history
 * under the event's request ID, with a usage record each, through the real
 * call path (the orchestrator is a stand-in); an event past its age dropped;
 * messages gone with their function, or past their expiry; a lost attempt
 * marked under its request; a function's own settings, and the record of a
 * call that ended handed to its destination function in the transaction that
 * deletes it, which then runs it, or to a queue of the account, its body
 * Lambda's record; a call kept, which PostgreSQL's NOTIFY has the worker claim
 * at once; a schedule's run, the schedule's call; an event through an alias
 * run as its version, leased for the longest timeout of the function and its
 * versions, and dropped once its alias is gone; the counts of Lambda's
 * metrics of them; each call's trace, which its retries, its record and the
 * record's call keep. Each run works in a scratch database, dropped afterwards.
 *   docker compose up -d --wait postgres && npm run test:db
 */
import 'dotenv/config';
import { Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EntityManager } from 'typeorm';
import { Account, AccountStatus } from '../accounts/entities/account.entity';
import { databaseConfiguration } from '../config/configuration';
import { ScratchDatabase, createScratchDatabase } from '../database/scratch-database';
import { FunctionRuntimeError } from '../orchestrator/orchestrator.errors';
import { InvokeResult, Orchestrator } from '../orchestrator/orchestrator.types';
import { DEFAULT_PLAN_NAME, onePlan } from '../plans/test-fixtures';
import { AsyncEventCount } from '../queues/async-event-count.entity';
import { AsyncEventCounts } from '../queues/async-event-counts.service';
import { CustomerQueues } from '../queues/customer-queues';
import { QueueEvents } from '../queues/queue-events';
import { QueueStore } from '../queues/queue-store';
import { customerQueuesOf } from '../queues/test-fixtures';
import { DEFAULT_SETTINGS, queueArn } from '../queues/sqs-attributes';
import { UsageRecord } from '../usage/usage-record.entity';
import { UsageService } from '../usage/usage.service';
import { AsyncInvocationsService } from './async-invocations.service';
import { AsyncInvokeWorker } from './async-invoke.worker';
import { FunctionEventInvokeConfig } from './entities/function-event-invoke-config.entity';
import { EventInvokeConfigService } from './event-invoke-config.service';
import { Schedule } from '../schedules/schedule.entity';
import { FunctionInvocation, InvocationSource, InvocationStatus } from './entities/function-invocation.entity';
import { Function, FunctionStatus, Runtime } from './entities/function.entity';
import { FunctionsService } from './functions.service';
import { eventually, memoryEnvironments, noFunctionKeys, noPackages } from './test-fixtures';
import { DEFAULT_PLAN } from '../plans/plan-limits';

const run = process.env.FF_DB_IT === '1' ? describe : describe.skip;
const ACCOUNT = '400000000051';
const HOUR = 3600_000;

run('asynchronous calls, in the database (L2)', () => {
  let db: ScratchDatabase;
  let queues: QueueStore;
  let asyncCounts: AsyncEventCounts;
  let functions: FunctionsService;
  let usage: UsageService;
  let configs: EventInvokeConfigService;
  let customerQueues: CustomerQueues;
  let events: QueueEvents;
  const invoke = jest.fn<Promise<InvokeResult>, Parameters<Orchestrator['invoke']>>();
  const settings = (intervalSeconds: number) =>
    ({
      getOrThrow: () => ({ intervalSeconds, concurrency: 10 }),
      get: (_key: string, fallback?: unknown) => fallback,
    }) as unknown as ConfigService;
  const config = settings(0);
  let n = 0;

  /** A worker of its own, as each backend runs one; `calls` stands in for the real call path when given. */
  const worker = (calls?: Pick<FunctionsService, 'call'>, intervalSeconds = 0) =>
    new AsyncInvokeWorker(
      settings(intervalSeconds),
      queues,
      calls
        ? ({
            findOne: (accountId: string, id: string) => functions.findOne(accountId, id),
            callTarget: (fn: Function, qualifier?: string) => functions.callTarget(fn, qualifier),
            call: calls.call,
          } as unknown as FunctionsService)
        : functions,
      { admit: async () => undefined } as never,
      db.dataSource.getRepository(Account),
      configs,
      db.dataSource.getRepository(Schedule),
      events,
      customerQueues,
      // No call here goes to a topic: topics.db.spec.ts publishes in such a transaction.
      {} as never,
      onePlan(),
      { count: () => undefined } as never,
      asyncCounts,
    );
  const send = (fn: Function, requestId: string, body = '{"order":1}', expiresAt = new Date(Date.now() + 7 * HOUR), attributes?: Record<string, string>) =>
    queues.sendEvent(fn, requestId, body, expiresAt, { attributes });
  /** A function's asynchronous calls as counted for Lambda's metrics, once the counts are written: an attempt's age past three minutes the oldest. */
  const asyncCountsOf = async (functionId: string) => {
    await asyncCounts.flush();
    const [row] = await db.dataSource.query<Array<{ received: number; attempts: number; dropped: number; failures: number; oldest: boolean }>>(
      `SELECT sum("received")::int AS "received", sum("attempts")::int AS "attempts", sum("dropped")::int AS "dropped",
              sum("destination_failures")::int AS "failures", coalesce(max("age_ms_max"), 0) > 180000 AS "oldest"
         FROM "async_event_counts" WHERE "function_id" = $1`,
      [functionId],
    );
    return row;
  };
  const message = async (requestId: string) =>
    (
      await db.dataSource.query<Array<{ visible_at: Date; receive_count: number; attributes: Record<string, unknown> | null }>>(
        'SELECT visible_at, receive_count, attributes FROM queue_messages WHERE message_id = $1',
        [requestId],
      )
    )[0];
  const uuid = (k: number) => `00000000-0000-4000-8000-${String(k).padStart(12, '0')}`;

  async function newFunction(timeout = 5): Promise<Function> {
    return db.dataSource.getRepository(Function).save({
      name: `fn-${++n}`,
      accountId: ACCOUNT,
      runtime: Runtime.NODEJS,
      code: 'export const handler = async () => 1;',
      memory: 128,
      timeout,
      status: FunctionStatus.ACTIVE,
    });
  }

  /** Version 1 of `fn`, as published with this memory and timeout, and its alias live. */
  async function publishLive(fn: Function, memory: number, timeout: number): Promise<void> {
    await db.dataSource.query(
      `INSERT INTO function_versions (function_id, version, account_id, runtime, handler, package_type, code, code_sha256, code_size, package_sha256, memory, timeout, event_format, aws_endpoints)
       VALUES ($1, 1, $2, 'nodejs', 'function.handler', 'inline', $3, $4, 37, $4, $5, $6, 'lambda', '{}')`,
      [fn.id, ACCOUNT, fn.code, 'n4bQgYhMfWWaL+qgxVrQFaO/TxsrC4Is0V1sFbDwCgg=', memory, timeout],
    );
    await db.dataSource.query(`INSERT INTO function_aliases (function_id, name, account_id, version) VALUES ($1, 'live', $2, 1)`, [fn.id, ACCOUNT]);
  }

  beforeAll(async () => {
    db = await createScratchDatabase(databaseConfiguration(), 'ff_test');
    await db.dataSource.runMigrations({ transaction: 'each' });
    await db.dataSource.getRepository(Account).save({ id: ACCOUNT, name: 'Async', planId: DEFAULT_PLAN, status: AccountStatus.ACTIVE });
    asyncCounts = new AsyncEventCounts(db.dataSource.getRepository(AsyncEventCount));
    events = new QueueEvents(db.dataSource);
    queues = new QueueStore(db.dataSource, asyncCounts, events);
    usage = new UsageService(db.dataSource.getRepository(UsageRecord), db.dataSource, config);
    await usage.ensurePartitions();
    functions = new FunctionsService(
      db.dataSource.getRepository(Function),
      db.dataSource.getRepository(FunctionInvocation),
      {} as never, // calls only: no code storage
      { invoke } as unknown as Orchestrator,
      config,
      { invocationStarted: () => undefined, invocationFinished: () => undefined, recordMetric: () => undefined } as never,
      {} as never, // no plans: calls only
      { record: async () => undefined } as never,
      usage,
      { admit: async () => undefined } as never, // every call admitted
      memoryEnvironments(),
      ...noPackages(),
      noFunctionKeys(),
    );
    customerQueues = customerQueuesOf(db.dataSource, events);
    configs = new EventInvokeConfigService(db.dataSource.getRepository(FunctionEventInvokeConfig), functions, customerQueues, {} as never, { record: async () => undefined } as never, {
      getOrThrow: () => 'tn-tunis-1',
    } as unknown as ConfigService);
    await events.onModuleInit();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await events?.onModuleDestroy();
    await db?.drop();
  });

  beforeEach(async () => {
    invoke.mockReset();
    await db.dataSource.query('DELETE FROM queue_messages');
  });

  it("keeps each event in its function's own queue, made at its first call, and counts what the account's messages hold", async () => {
    const fn = await newFunction();

    await send(fn, uuid(1), '{"order":1}');
    await send(fn, uuid(2), '{"order":22}');

    const rows = await db.dataSource.query(`SELECT account_id, name, kind, function_id FROM queues WHERE function_id = $1`, [fn.id]);
    expect(rows).toEqual([{ account_id: ACCOUNT, name: fn.id, kind: 'function', function_id: fn.id }]);
    expect(await db.dataSource.query(`SELECT message_id, body, function_id, receive_count FROM queue_messages ORDER BY id`)).toEqual([
      { message_id: uuid(1), body: '{"order":1}', function_id: fn.id, receive_count: 0 },
      { message_id: uuid(2), body: '{"order":22}', function_id: fn.id, receive_count: 0 },
    ]);
    expect(await queues.accountBytes(ACCOUNT)).toBe(23);
  });

  it('never runs an event twice, though two workers tick at once', async () => {
    const fn = await newFunction();
    for (let k = 0; k < 20; k++) await send(fn, uuid(100 + k));
    const ran: string[] = [];
    const call = async (_fn: unknown, _payload: unknown, options: { requestId?: string }) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      ran.push(options.requestId as string);
      return { ok: true, output: null, invocation: {} };
    };
    const [a, b] = [worker({ call } as never), worker({ call } as never)];
    // Every claim counted, the workers' own too: a worker whose claim took all its room claims again by itself as its
    // attempts end, so that what the test's ticks return needn't add up to all of the events.
    const claimed: number[] = [];
    const claimEvents = queues.claimEvents.bind(queues);
    const claims = jest.spyOn(queues, 'claimEvents').mockImplementation(async (...args) => {
      const events = await claimEvents(...args);
      claimed.push(events.length);
      return events;
    });

    const now = new Date(Date.now() + 1000);
    await Promise.all([a.tick(now), b.tick(now)]);
    await Promise.all([a.settled(), b.settled()]);
    await a.tick(now);
    await b.tick(now);
    await eventually(async () => ran.length >= 20, 10_000);
    await Promise.all([a.settled(), b.settled()]);
    claims.mockRestore();

    expect(claimed.reduce((sum, k) => sum + k, 0)).toBe(20);
    expect(new Set(ran).size).toBe(20);
    expect(ran).toHaveLength(20);
    expect(await db.dataSource.query('SELECT count(*)::int AS n FROM queue_messages')).toEqual([{ n: 0 }]);
    expect(await queues.accountBytes(ACCOUNT)).toBe(0);
  });

  it("brings a stopped worker's event back once its lease ends, the lost attempt counted as failed; the stopped one's late outcome changes nothing", async () => {
    const fn = await newFunction(5);
    await send(fn, uuid(200));
    let finishLate!: () => void;
    const stopped = worker({ call: () => new Promise((resolve) => (finishLate = () => resolve({ ok: true, output: null, invocation: {} }))) } as never);
    const attempts: number[] = [];
    const next = worker({
      call: async (_fn: unknown, _payload: unknown, options: { attempt?: number }) => {
        attempts.push(options.attempt as number);
        return { ok: false, error: new FunctionRuntimeError('Error', 'boom'), invocation: {} } as never;
      },
    });

    const claimedAt = new Date(Date.now() + 1000);
    expect(await stopped.tick(claimedAt)).toBe(1);
    // Its lease: twice the timeout, a cold start of 90 s, and a minute.
    expect((await message(uuid(200))).visible_at.getTime() - claimedAt.getTime()).toBe((2 * 5 + 90 + 60) * 1000);
    expect(await next.tick(new Date(claimedAt.getTime() + 159_000))).toBe(0);

    const afterLease = new Date(claimedAt.getTime() + 161_000);
    expect(await next.tick(afterLease)).toBe(1);
    await next.settled();
    finishLate();
    await stopped.settled();

    expect(attempts).toEqual([2]);
    const kept = await message(uuid(200));
    // Its second failure, the lost one first: retried two minutes after, in the trace its first claim gave it.
    expect([kept.receive_count, kept.attributes, kept.visible_at.getTime() - afterLease.getTime()]).toEqual([
      2,
      {
        trace: expect.stringMatching(/^1-[0-9a-f]{8}-[0-9a-f]{24}$/),
        failures: 2,
        throttles: 0,
        settled: 2,
        lastResponse: { statusCode: 200, functionError: 'Unhandled', executedVersion: '$LATEST', payload: { errorType: 'Error', errorMessage: 'boom' } },
      },
      expect.any(Number),
    ]);
    expect(Math.round((kept.visible_at.getTime() - afterLease.getTime()) / 1000)).toBe(120);
  });

  it("retries a failing call a minute, then two minutes later, then drops it, each attempt in the history under the event's request ID with a usage record", async () => {
    const fn = await newFunction();
    const requestId = uuid(300);
    await send(fn, requestId, '{"order":3}');
    invoke.mockRejectedValue(new FunctionRuntimeError('Error', 'boom', { durationMs: 12 }));
    const w = worker();

    let now = new Date(Date.now() + 1000);
    const delays: number[] = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect(await w.tick(now)).toBe(1);
      await w.settled();
      const kept = await message(requestId);
      if (!kept) break;
      delays.push(Math.round((kept.visible_at.getTime() - now.getTime()) / 1000));
      now = new Date(kept.visible_at.getTime() + 1000);
    }

    expect(delays).toEqual([60, 120]);
    expect(await message(requestId)).toBeUndefined();
    expect(invoke.mock.calls.map(([, payload, options]) => [payload, options?.requestId])).toEqual([
      [{ order: 3 }, requestId],
      [{ order: 3 }, requestId],
      [{ order: 3 }, requestId],
    ]);
    const history = await db.dataSource.getRepository(FunctionInvocation).find({ where: { functionId: fn.id }, order: { attempt: 'ASC' } });
    expect(history.map(({ requestId: request, attempt, source, status }) => ({ request, attempt, source, status }))).toEqual([1, 2, 3].map((attempt) => ({ request: requestId, attempt, source: InvocationSource.ASYNC, status: InvocationStatus.ERROR })));
    // The first attempt is the invocation of the request's ID; each retry an invocation of its own.
    expect(history[0].id).toBe(requestId);
    expect(new Set(history.map(({ id }) => id)).size).toBe(3);
    // In one trace: the event, kept without one as before calls had traces, was given one at its first claim, which
    // its retries keep.
    expect([...new Set(history.map(({ traceId }) => traceId))]).toEqual([expect.stringMatching(/^1-[0-9a-f]{8}-[0-9a-f]{24}$/)]);
    expect(await db.dataSource.query(`SELECT status, billed_ms FROM usage_records WHERE request_id = $1 ORDER BY started_at`, [requestId])).toEqual([
      { status: 'error', billed_ms: 12 },
      { status: 'error', billed_ms: 12 },
      { status: 'error', billed_ms: 12 },
    ]);
    // As Lambda's metrics count it: the event received once, its three attempts each with its age, the last past three
    // minutes on the claims' clock, and the event dropped.
    expect(await asyncCountsOf(fn.id)).toEqual({ received: 1, attempts: 3, dropped: 1, failures: 0, oldest: true });
  });

  it('runs an event that succeeds once, its attempt the history of its request ID, and deletes it', async () => {
    const fn = await newFunction();
    const requestId = uuid(400);
    await send(fn, requestId, '"hello"');
    invoke.mockResolvedValueOnce({ output: { done: true }, durationMs: 3, memoryUsedMb: 40 });
    const w = worker();

    await w.tick(new Date(Date.now() + 1000));
    await w.settled();

    expect(await message(requestId)).toBeUndefined();
    expect(await db.dataSource.getRepository(FunctionInvocation).findOneByOrFail({ id: requestId })).toMatchObject({
      requestId,
      attempt: 1,
      source: InvocationSource.ASYNC,
      status: InvocationStatus.COMPLETED,
      input: 'hello',
      output: { done: true },
    });
  });

  it("runs an Event through an alias as the version it names, whatever $LATEST's state, the history and the bill naming both; drops one whose alias is gone", async () => {
    const fn = await newFunction(5);
    await publishLive(fn, 1024, 30);
    await db.dataSource.query(`UPDATE functions SET status = 'ERROR' WHERE id = $1`, [fn.id]);
    invoke.mockResolvedValue({ output: { done: true }, durationMs: 3, memoryUsedMb: 40 });
    const calls = new AsyncInvocationsService(functions, { admit: async () => undefined } as never, onePlan(), queues);
    const w = worker();

    const { requestId, traceId } = await calls.queue(ACCOUNT, fn.id, { order: 7 }, 'live');
    expect((await message(requestId)).attributes).toEqual({ qualifier: 'live', trace: traceId });
    await w.tick(new Date(Date.now() + 1000));
    await w.settled();

    expect(invoke.mock.calls[0][0]).toMatchObject({ id: fn.id, version: 1, memory: 1024, timeout: 30 });
    expect(await db.dataSource.getRepository(FunctionInvocation).findOneByOrFail({ id: requestId })).toMatchObject({
      source: InvocationSource.ASYNC,
      status: InvocationStatus.COMPLETED,
      version: 1,
      alias: 'live',
    });
    expect(await db.dataSource.query('SELECT version, alias, memory_mb FROM usage_records WHERE request_id = $1', [requestId])).toEqual([
      { version: 1, alias: 'live', memory_mb: 1024 },
    ]);

    // Deleted before its attempt: dropped without a call, and counted so.
    const gone = await calls.queue(ACCOUNT, fn.id, {}, 'live');
    await db.dataSource.query('DELETE FROM function_aliases WHERE function_id = $1', [fn.id]);
    await w.tick(new Date(Date.now() + 1000));
    await w.settled();

    expect([await message(gone.requestId), invoke.mock.calls.length, (await asyncCountsOf(fn.id)).dropped]).toEqual([undefined, 1, 1]);
    await expect(calls.queue(ACCOUNT, fn.id, {}, 'live')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('leases an event for the longest timeout of its function and its versions, which an event naming one runs', async () => {
    const fn = await newFunction(5);
    await publishLive(fn, 128, 30);
    await send(fn, uuid(450));

    const claimedAt = new Date(Date.now() + 1000);
    expect(await queues.claimEvents(10, claimedAt, 90)).toHaveLength(1);

    // Twice the version's 30 s, a cold start of 90 s, and a minute.
    expect((await message(uuid(450))).visible_at.getTime() - claimedAt.getTime()).toBe((2 * 30 + 90 + 60) * 1000);
  });

  it('drops an event past its maximum age without a call', async () => {
    const fn = await newFunction();
    await send(fn, uuid(500));
    await db.dataSource.query(`UPDATE queue_messages SET sent_at = now() - interval '6 hours 1 minute'`);
    const w = worker();

    expect(await w.tick(new Date(Date.now() + 1000))).toBe(1);
    await w.settled();

    expect([invoke.mock.calls.length, await message(uuid(500))]).toEqual([0, undefined]);
    // Dropped without an attempt: no age.
    expect(await asyncCountsOf(fn.id)).toEqual({ received: 1, attempts: 0, dropped: 1, failures: 0, oldest: false });
  });

  it('keeps the size with the messages: deleted with their function, its queue going too, or past their expiry', async () => {
    const [kept, going] = [await newFunction(), await newFunction()];
    await send(kept, uuid(600), '{"a":1}', new Date(Date.now() - 1000));
    await send(kept, uuid(601), '{"a":22}');
    await send(going, uuid(602), '{"a":333}');
    const before = await queues.accountBytes(ACCOUNT);

    await db.dataSource.getRepository(Function).delete({ id: going.id });
    const purged = await queues.purgeExpired();

    expect(purged).toBe(1);
    expect(await db.dataSource.query(`SELECT count(*)::int AS n FROM queues WHERE function_id = $1`, [going.id])).toEqual([{ n: 0 }]);
    expect(await db.dataSource.query(`SELECT message_id FROM queue_messages`)).toEqual([{ message_id: uuid(601) }]);
    expect([before - (await queues.accountBytes(ACCOUNT)), await queues.accountBytes(ACCOUNT)]).toEqual([7 + 9, 8]);
  });

  it("marks an attempt its backend stopped during LOST, the record naming the event's request", async () => {
    const fn = await newFunction();
    const requestId = uuid(700);
    await db.dataSource.query(
      `INSERT INTO function_invocations (function_id, request_id, attempt, input, status, source, created_at) VALUES ($1, $2, 2, '{}', 'RUNNING', 'async', now() - interval '1 hour')`,
      [fn.id, requestId],
    );

    expect(await usage.reapLost()).toBe(1);

    expect(await db.dataSource.query(`SELECT status FROM usage_records WHERE request_id = $1`, [requestId])).toEqual([{ status: 'lost' }]);
    expect(await db.dataSource.query(`SELECT status FROM function_invocations WHERE request_id = $1`, [requestId])).toEqual([{ status: 'LOST' }]);
  });
  it("hands the record of a call whose retries are used up to its destination function, in the transaction that deletes it, which then runs it", async () => {
    const [orders, failed] = [await newFunction(), await newFunction()];
    await configs.put(ACCOUNT, orders.id, { maximumRetryAttempts: 0, destinationConfig: { onFailure: { destination: configs.arnOf(failed) } } });
    const requestId = uuid(800);
    await send(orders, requestId, '{"order":8}', undefined, { trace: '1-5759e988-bd862e3fe1be46a994272793' });
    invoke.mockImplementation(async (fn) => {
      if (fn.id === orders.id) throw new FunctionRuntimeError('TypeError', 'x is undefined', { durationMs: 2 });
      return { output: 'recorded', durationMs: 1 };
    });
    const w = worker();

    await w.tick(new Date(Date.now() + 1000));
    await w.settled();

    expect(await message(requestId)).toBeUndefined();
    const [handed] = await db.dataSource.query<Array<{ message_id: string; body: string }>>(`SELECT message_id, body FROM queue_messages WHERE function_id = $1`, [failed.id]);
    expect(JSON.parse(handed.body)).toEqual({
      version: '1.0',
      timestamp: expect.any(String),
      requestContext: { requestId, functionArn: `${configs.arnOf(orders)}:$LATEST`, condition: 'RetriesExhausted', approximateInvokeCount: 1 },
      requestPayload: { order: 8 },
      responseContext: { statusCode: 200, executedVersion: '$LATEST', functionError: 'Unhandled' },
      responsePayload: { errorType: 'TypeError', errorMessage: 'x is undefined' },
    });

    await w.tick(new Date(Date.now() + 1000));
    await w.settled();

    const ran = await db.dataSource.getRepository(FunctionInvocation).findOneByOrFail({ requestId: handed.message_id });
    expect([ran.functionId, ran.source, ran.status, (ran.input as { requestContext: { requestId: string } }).requestContext.requestId]).toEqual([
      failed.id,
      InvocationSource.ASYNC,
      InvocationStatus.COMPLETED,
      requestId,
    ]);
    // In the call's trace, naming the call whose record it ran.
    const called = await db.dataSource.getRepository(FunctionInvocation).findOneByOrFail({ requestId });
    expect([called.traceId, called.trigger, ran.traceId, ran.trigger]).toEqual(['1-5759e988-bd862e3fe1be46a994272793', null, '1-5759e988-bd862e3fe1be46a994272793', { recordOf: requestId }]);
    invoke.mockReset();
  });

  it("hands the record of a call that failed for good to a queue of the account, its body Lambda's record, in the transaction that deletes it", async () => {
    const orders = await newFunction();
    const { queue: failed } = await customerQueues.create(ACCOUNT, `failed-${++n}`, {}, { limit: 10, name: DEFAULT_PLAN_NAME }, 'tn-tunis-1');
    await configs.put(ACCOUNT, orders.id, { maximumRetryAttempts: 0, destinationConfig: { onFailure: { destination: queueArn('tn-tunis-1', ACCOUNT, failed.name) } } });
    const requestId = uuid(850);
    await send(orders, requestId, '{"order":85}', undefined, { trace: '1-5759e988-bd862e3fe1be46a994272793' });
    invoke.mockRejectedValue(new FunctionRuntimeError('TypeError', 'x is undefined', { durationMs: 2 }));
    const w = worker();

    await w.tick(new Date(Date.now() + 1000));
    await w.settled();

    expect(await message(requestId)).toBeUndefined();
    // Received on the clock of the claim, a second ahead, as the worker sent it.
    const [received] = await customerQueues.receive(failed, 10, 30, new Date(Date.now() + 2000));
    expect(JSON.parse(received.body)).toMatchObject({
      requestContext: { requestId, functionArn: `${configs.arnOf(orders)}:$LATEST`, condition: 'RetriesExhausted', approximateInvokeCount: 1 },
      requestPayload: { order: 85 },
      responsePayload: { errorType: 'TypeError', errorMessage: 'x is undefined' },
    });
    // The call's trace, as SQS keeps a message's AWSTraceHeader.
    expect(received.meta).toEqual({ senderId: configs.arnOf(orders), systemAttributes: { AWSTraceHeader: { DataType: 'String', StringValue: 'Root=1-5759e988-bd862e3fe1be46a994272793' } } });
    expect(await db.dataSource.query(`SELECT sum(size_bytes)::int AS size FROM queue_sizes WHERE queue_id = $1`, [failed.id])).toEqual([{ size: Buffer.byteLength(received.body) }]);
    // Its retention is the queue's, from when the record was sent.
    const [{ kept }] = await db.dataSource.query<Array<{ kept: number }>>(`SELECT extract(epoch FROM expires_at - sent_at)::int AS kept FROM queue_messages WHERE queue_id = $1`, [failed.id]);
    expect(kept).toBe(DEFAULT_SETTINGS.messageRetentionSeconds);
    invoke.mockReset();
  });

  it("claims a call as soon as it is kept, PostgreSQL telling the worker, not at its next look a minute later", async () => {
    const fn = await newFunction();
    invoke.mockResolvedValue({ output: 'woken', durationMs: 1 });
    const w = worker(undefined, 60);
    w.onModuleInit();
    try {
      const requestId = uuid(860);
      const sentAt = Date.now();
      await send(fn, requestId);
      for (let tries = 0; tries < 100 && (await message(requestId)); tries++) await new Promise((resolve) => setTimeout(resolve, 20));

      expect(await message(requestId)).toBeUndefined();
      expect(Date.now() - sentAt).toBeLessThan(2_000);
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      w.onModuleDestroy();
      await w.settled();
      invoke.mockReset();
    }
  });

  it('hands nothing over for a claim another has taken since, and deletes a function\'s settings with it', async () => {
    const [orders, failed] = [await newFunction(), await newFunction()];
    await send(orders, uuid(900));
    const [{ id }] = await db.dataSource.query<Array<{ id: string }>>(`SELECT id FROM queue_messages WHERE message_id = $1`, [uuid(900)]);

    const handOver = (manager: EntityManager) => queues.sendEvent(failed, uuid(901), '{}', new Date(Date.now() + HOUR), { manager });
    expect(await queues.deleteEventAnd({ id, receiveCount: 5 }, handOver)).toBe(false);
    expect([await message(uuid(900)), await message(uuid(901))]).toEqual([expect.anything(), undefined]);

    await configs.put(ACCOUNT, orders.id, { maximumEventAgeInSeconds: 60 });
    await db.dataSource.getRepository(Function).delete({ id: orders.id });
    expect(await db.dataSource.getRepository(FunctionEventInvokeConfig).countBy({ functionId: orders.id })).toBe(0);
  });
  it("runs a schedule's run as the schedule's call, its outcome on the schedule", async () => {
    const fn = await newFunction();
    const requestId = uuid(1000);
    const schedule = await db.dataSource.getRepository(Schedule).save({
      accountId: ACCOUNT,
      functionId: fn.id,
      name: 'nightly',
      expression: 'rate(1 hour)',
      lastRequestId: requestId,
      lastOutcome: 'running',
    });
    await queues.sendEvent(fn, requestId, '{"detail-type":"Scheduled Event"}', new Date(Date.now() + 7 * HOUR), {
      attributes: { origin: 'schedule', scheduleId: schedule.id },
    });
    invoke.mockResolvedValueOnce({ output: 'reported', durationMs: 1 });
    const w = worker();

    await w.tick(new Date(Date.now() + 1000));
    await w.settled();

    const call = await db.dataSource.getRepository(FunctionInvocation).findOneByOrFail({ requestId });
    expect([call.id, call.source, call.attempt, call.status]).toEqual([requestId, InvocationSource.SCHEDULE, 1, InvocationStatus.COMPLETED]);
    expect((await db.dataSource.getRepository(Schedule).findOneByOrFail({ id: schedule.id })).lastOutcome).toBe('success');
  });
});
