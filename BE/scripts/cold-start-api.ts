/**
 * The cold start benchmark through FF's API, for an FF it doesn't run beside (the development server's): what a
 * caller waits for a function at zero, as a customer calls one. Copies of one function are made in an account of its
 * own, whose plan's idle window is a few seconds; they go idle together, the backend's sweep scaling each to zero;
 * then each is called once, one after the other, so that many cold calls cost one wait, and once more warm. A call
 * counts only if the function's metrics count its cold start. The stages need the cluster's view, which the API
 * doesn't give: through it, only the whole wait. Each function is deleted at the end.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describeError } from '../src/common/describe-error';
import { Summary, summarize } from '../src/orchestrator/kubernetes/cold-start-stages';

export interface ApiOptions {
  api: string;
  /** A file holding the account's API key, read and never printed; or, against a development stack, its account's ID. */
  keyFile?: string;
  devAccount?: string;
  runtime: 'nodejs' | 'python';
  code: string;
  calls: number;
  /** How long to leave the functions idle before looking at whether they are at zero. */
  idleWaitSeconds: number;
}

export interface ApiCall {
  call: number;
  waitedMs: number;
  warmMs?: number;
  /** Whether the function's metrics count this call's cold start. */
  cold: boolean;
  error?: string;
  /** Why the warm call after it failed: the cold call answered, and still counts. */
  warmError?: string;
}

/**
 * The inline code with the run's moment in a comment: code the account never deployed, so that the FF measured makes
 * its package and its code image now, with what it now puts in one, and never reuses an image an earlier version made.
 */
export function codeOfThisRun(code: string, runtime: ApiOptions['runtime'], date: string): string {
  return `${code.replace(/\n*$/, '\n')}${runtime === 'nodejs' ? '//' : '#'} the cold start benchmark's run of ${date}\n`;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Metrics {
  timestamps: string[];
  metrics: { ColdStarts: number[]; Instances?: { Maximum: number[] } };
}

class Api {
  private readonly headers: Record<string, string>;

  constructor(private readonly options: ApiOptions) {
    if (options.keyFile) this.headers = { authorization: `Bearer ${readFileSync(options.keyFile, 'utf8').trim()}` };
    else if (options.devAccount) this.headers = { 'x-ff-dev-account': options.devAccount };
    else throw new Error('--api needs --key-file, a file with the account\'s API key, or --dev-account against a development stack');
  }

  async call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
    const res = await fetch(`${this.options.api.replace(/\/$/, '')}${path}`, {
      method,
      headers: { ...this.headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
  }

  async expect<T>(status: number, method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.call<T & { message?: unknown }>(method, path, body);
    if (res.status !== status) throw new Error(`${method} ${path} answered ${res.status}: ${JSON.stringify(res.body?.message ?? res.body)}`);
    return res.body;
  }
}

/**
 * Whether the function ran no instance in its last two minutes: the one under way, which may not be sampled yet, and
 * the one before it, which is.
 */
async function idle(api: Api, id: string): Promise<boolean> {
  const since = new Date(Date.now() - 5 * 60_000).toISOString();
  const { metrics } = await api.expect<Metrics>(200, 'GET', `/functions/${id}/metrics?period=60&start=${encodeURIComponent(since)}`);
  const instances = metrics.Instances?.Maximum ?? [];
  return instances.length >= 2 && instances.slice(-2).every((count) => count === 0);
}

async function coldStartsSince(api: Api, id: string, since: number): Promise<number> {
  const start = new Date(Math.floor(since / 60_000) * 60_000).toISOString();
  const { metrics } = await api.expect<Metrics>(200, 'GET', `/functions/${id}/metrics?period=60&start=${encodeURIComponent(start)}`);
  return metrics.ColdStarts.reduce((sum, count) => sum + count, 0);
}

/** Makes the functions, leaves them to go idle, calls each from zero, and deletes them. */
export async function measureThroughApi(options: ApiOptions, log: (line: string) => void): Promise<ApiCall[]> {
  const api = new Api(options);
  const run = randomUUID().slice(0, 8);
  const ids: string[] = [];
  try {
    for (let i = 0; i < options.calls; i++) {
      const made = await api.expect<{ id: string }>(201, 'POST', '/functions', {
        name: `cold-start-${run}-${i}`,
        runtime: options.runtime,
        code: options.code,
        memory: 128,
        timeout: 10,
      });
      ids.push(made.id);
    }
    log(`${ids.length} function(s) made; left idle ${options.idleWaitSeconds} s, then until each is at zero`);
    await sleep(options.idleWaitSeconds * 1000);
    const deadline = Date.now() + 10 * 60_000;
    for (const id of ids) {
      while (!(await idle(api, id))) {
        if (Date.now() > deadline) throw new Error(`function ${id} was still running instances ten minutes after its idle wait`);
        await sleep(15_000);
      }
    }
    const calls: ApiCall[] = [];
    for (const [index, id] of ids.entries()) {
      const arrived = Date.now();
      let error: string | undefined;
      let warmMs: number | undefined;
      let warmError: string | undefined;
      try {
        await api.expect(201, 'POST', `/functions/${id}/invoke`, { input: { name: 'benchmark' } });
      } catch (failure) {
        error = describeError(failure);
      }
      const waitedMs = Date.now() - arrived;
      if (!error) {
        // A warm call that fails is a finding, kept beside the cold one, not the run's end.
        const warm = Date.now();
        try {
          await api.expect(201, 'POST', `/functions/${id}/invoke`, { input: { name: 'benchmark' } });
          warmMs = Date.now() - warm;
        } catch (failure) {
          warmError = describeError(failure);
        }
      }
      calls.push({ call: index + 1, waitedMs, warmMs, cold: false, ...(error ? { error } : {}), ...(warmError ? { warmError } : {}) });
    }
    // The metrics count a call's cold start from its record, a moment after it.
    await sleep(5_000);
    for (const [index, id] of ids.entries()) calls[index].cold = (await coldStartsSince(api, id, Date.now() - 30 * 60_000)) >= 1;
    for (const call of calls) log(apiRow(call));
    return calls;
  } finally {
    for (const id of ids) await api.call('DELETE', `/functions/${id}`).catch(() => undefined);
  }
}

export const API_HEADER = ['| call | waited | warm | cold start counted |', '| --- | --- | --- | --- |'];

export function apiRow(call: ApiCall): string {
  const said = (text: string) => text.replace(/\|/g, '/');
  return `| ${call.call} | ${call.waitedMs} | ${call.warmMs ?? '?'} | ${call.cold ? 'yes' : 'no'} |${call.error ? ` ${said(call.error)}` : ''}${call.warmError ? ` the warm call: ${said(call.warmError)}` : ''}`;
}

/** The summary of the calls whose cold start was counted and that answered. */
export function apiSummary(calls: ApiCall[]): { waited: Summary; warm: Summary } {
  const counted = calls.filter((call) => call.cold && !call.error);
  return { waited: summarize(counted.map((call) => call.waitedMs)), warm: summarize(counted.map((call) => call.warmMs)) };
}
