// L1 tests for the runtime protocol: each test starts `node dist/main.js`
// against one fixture on a random port. No Docker needed. Run: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, describe, it } from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
/** A trace as the backend sends one in X-FF-Trace-Id. */
const TRACE = '1-6730a1f2-0123456789abcdef01234567';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const running = new Set();

/**
 * A fixture's files in a folder of their own, with a .js beside each .ts, as a code image's second layer holds it:
 * the JavaScript the backend makes when it makes the image, which is this runtime's transpile (the table of
 * fixtures/transpile/cases.json holds both to the same output). Its path, for LAMBDA_TASK_ROOT.
 */
function withJavaScript(fixture) {
  const require = createRequire(import.meta.url);
  const { transpile } = require(path.join(root, 'dist/ts-hook.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ff-runtime-${fixture}-`));
  fs.cpSync(path.join(root, 'test/fixtures', fixture), dir, { recursive: true });
  for (const name of fs.readdirSync(dir, { recursive: true }).filter((file) => file.endsWith('.ts'))) {
    const file = path.join(dir, name);
    fs.writeFileSync(file.replace(/\.ts$/, '.js'), transpile(require('typescript'), fs.readFileSync(file, 'utf8'), file));
  }
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

after(async () => {
  for (const runtime of running) await runtime.stop();
});

async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * One request on a connection of its own, closed after it: a probe leaves no connection open, which a runtime that
 * stops would wait for (fetch keeps its connections for as long as the runtime's Keep-Alive says, 130 seconds).
 * `agent` sends it on that agent's connections instead.
 */
function request(base, method, path, body, agent = false) {
  return new Promise((resolve, reject) => {
    const headers = body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) };
    const req = http.request(`${base}${path}`, { method, headers, agent }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: text ? JSON.parse(text) : undefined }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * Starts the runtime on a fixture. With `oneFile`, its stdout and stderr are one file, as `2>&1` would make
 * them: the lines keep the order in which the runtime wrote them, across the two streams.
 */
async function startRuntime(fixture, env = {}, { oneFile = false } = {}) {
  const port = await freePort();
  const dir = oneFile ? fs.mkdtempSync(path.join(os.tmpdir(), 'ff-runtime-test-')) : undefined;
  const fd = dir ? fs.openSync(path.join(dir, 'output.log'), 'w') : undefined;
  const proc = spawn(process.execPath, [path.join(root, 'dist/main.js')], {
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      LAMBDA_TASK_ROOT: path.join(root, 'test/fixtures', fixture),
      FUNCTION_NAME: fixture,
      FUNCTION_TIMEOUT: '1000',
      FUNCTION_MEMORY_LIMIT: '128',
      ...env,
    },
    stdio: dir ? ['ignore', fd, fd] : ['ignore', 'pipe', 'pipe'],
  });
  if (fd !== undefined) fs.closeSync(fd);
  let logs = '';
  let stdout = '';
  proc.stdout?.on('data', (chunk) => {
    logs += chunk;
    stdout += chunk;
  });
  proc.stderr?.on('data', (chunk) => (logs += chunk));
  const base = `http://127.0.0.1:${port}`;
  const exited = new Promise((resolve) => proc.once('exit', (code) => resolve(code)));
  const runtime = {
    base,
    logs: () => (dir ? fs.readFileSync(path.join(dir, 'output.log'), 'utf8') : logs),
    /** What the runtime wrote to stdout alone. Not with `oneFile`. */
    stdout: () => stdout,
    /** The exit code once the process exits, or 'running' after waitMs. */
    exitCode: (waitMs) => Promise.race([exited, sleep(waitMs).then(() => 'running')]),
    signal: (name) => proc.kill(name),
    async stop() {
      running.delete(runtime);
      if (proc.exitCode === null) {
        proc.kill('SIGKILL');
        await once(proc, 'exit');
      }
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  running.add(runtime);
  for (let i = 0; i < 100; i++) {
    try {
      if ((await request(base, 'GET', '/healthz')).status === 200) return runtime;
    } catch {
      // not listening yet
    }
    await sleep(50);
  }
  throw new Error(`runtime for ${fixture} did not start:\n${logs}`);
}

async function readyzUntil(runtime, predicate, timeoutMs = 5000) {
  const until = Date.now() + timeoutMs;
  let last;
  while (Date.now() < until) {
    const res = await request(runtime.base, 'GET', '/readyz');
    last = { status: res.status, body: res.json };
    if (predicate(last)) return last;
    await sleep(50);
  }
  assert.fail(`readyz never reached the expected state; last: ${JSON.stringify(last)}`);
}

const readyz = (runtime, expected, timeoutMs) => readyzUntil(runtime, (r) => r.status === expected, timeoutMs);

/** The runtime's one-line JSON logs whose `msg` is `msg`. */
function logLines(runtime, msg) {
  return runtime
    .logs()
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.msg === msg);
}

/** The lines of these calls that aren't between their call's START and END, from the `output` fixture. */
function outsideTheirCall(output, calls) {
  const outside = [];
  for (const { id, lines = 20, errors = 1, open = true } of calls) {
    const start = output.indexOf(`START RequestId: ${id} `);
    const end = output.indexOf(`END RequestId: ${id}\n`);
    const own = [
      ...Array.from({ length: lines }, (_, i) => `${id}: line ${i + 1}\n`),
      ...Array.from({ length: errors }, (_, i) => `${id}: error ${i + 1}\n`),
      ...(open ? [`${id}: left open`] : []),
    ];
    for (const text of own) {
      const at = output.indexOf(text);
      if (!(start >= 0 && start < at && at < end)) outside.push(text.trim());
    }
  }
  return outside;
}

async function invoke(runtime, body, headers = {}) {
  const res = await fetch(`${runtime.base}/invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, json: text ? JSON.parse(text) : undefined };
}

describe('successful invocations', () => {
  it('runs a TypeScript handler with event, context and Lambda-style logs', async () => {
    const rt = await startRuntime('hello');
    await readyz(rt, 200);

    const res = await invoke(rt, { name: 'FF' }, { 'x-ff-request-id': 'req-123' });

    assert.equal(res.status, 200);
    assert.equal(res.json.message, 'Hello FF');
    assert.equal(res.json.functionName, 'hello');
    assert.equal(res.json.memoryLimitInMB, '128');
    assert.equal(res.json.requestId, 'req-123');
    assert.ok(res.json.remainingMs > 0 && res.json.remainingMs <= 1000, `remainingMs=${res.json.remainingMs}`);
    assert.equal(res.json.hasCallbackWaitsForEmptyEventLoop, false); // removed in Node.js 24, as on Lambda
    assert.equal(res.headers.get('x-ff-request-id'), 'req-123');
    assert.ok(Number(res.headers.get('x-ff-duration-ms')) >= 0);
    assert.ok(Number(res.headers.get('x-ff-max-memory-used-mb')) > 0);
    assert.equal(res.headers.get('x-ff-function-error'), null);
    assert.match(rt.logs(), /START RequestId: req-123 Version: \$LATEST/);
    assert.match(rt.logs(), /END RequestId: req-123/);
    assert.match(rt.logs(), /REPORT RequestId: req-123\tDuration: [\d.]+ ms\tBilled Duration: \d+ ms\tMemory Size: 128 MB/);
    await rt.stop();
  });

  it('runs a plain JavaScript handler and generates a request ID when none is given', async () => {
    const rt = await startRuntime('js-function');
    await readyz(rt, 200);

    const res = await invoke(rt, { a: 1 });

    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { js: true, echo: { a: 1 }, typescriptLoaded: false });
    assert.match(res.headers.get('x-ff-request-id'), /^[0-9a-f-]{36}$/);
    await rt.stop();
  });

  it("sets _X_AMZN_TRACE_ID for each call, as Lambda does: X-FF-Trace-Id's trace, else a new one, each call's Parent its own", async () => {
    const rt = await startRuntime('trace');
    await readyz(rt, 200);
    const other = '1-6730a1f3-fedcba9876543210fedcba98';
    const lambdaValue = (root) => new RegExp(`^Root=${root};Parent=[0-9a-f]{16};Sampled=0$`);

    const given = await invoke(rt, {}, { 'x-ff-trace-id': TRACE });
    const again = await invoke(rt, {}, { 'x-ff-trace-id': TRACE });
    const next = await invoke(rt, {}, { 'x-ff-trace-id': other });
    const seconds = Math.floor(Date.now() / 1000);
    const none = await invoke(rt, {});
    const malformed = await invoke(rt, {}, { 'x-ff-trace-id': 'Root=1-6730a1f2-0123456789abcdef01234567' });

    assert.match(given.json.trace, lambdaValue(TRACE));
    assert.match(again.json.trace, lambdaValue(TRACE));
    assert.notEqual(again.json.trace, given.json.trace);
    assert.match(next.json.trace, lambdaValue(other));
    for (const res of [none, malformed]) {
      const [, root, time] = res.json.trace.match(/^Root=(1-([0-9a-f]{8})-[0-9a-f]{24});/) ?? [];
      assert.match(res.json.trace, lambdaValue(root));
      assert.ok(Math.abs(parseInt(time, 16) - seconds) <= 5, res.json.trace);
    }
    assert.notEqual(none.json.trace.slice(0, 40), malformed.json.trace.slice(0, 40));
    await rt.stop();
  });

  // The compiler is about 9 MB of JavaScript, the longest step of a cold start at 0.1 CPU: only a .ts file loads it.
  it("loads the TypeScript compiler for a .ts handler only, and its start's log line says so", async () => {
    const rt = await startRuntime('ts-compiler');
    await readyz(rt, 200);

    const res = await invoke(rt, {});

    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { typescriptLoaded: true });
    // No code cache outside the runtime's image, which the container smoke test checks is taken there.
    const [initialized] = logLines(rt, 'function initialized');
    assert.deepEqual([initialized.typescriptLoaded, initialized.typescriptCacheTaken], [true, false]);
    await rt.stop();
  });

  it("takes the JavaScript a code image holds beside a .ts file, never loading the compiler, and its start's log line says so", async () => {
    const rt = await startRuntime('ts-compiler', { LAMBDA_TASK_ROOT: withJavaScript('ts-compiler') });
    await readyz(rt, 200);

    const res = await invoke(rt, {});

    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { typescriptLoaded: false });
    const [initialized] = logLines(rt, 'function initialized');
    assert.equal(initialized.typescriptLoaded, false);
    assert.equal('typescriptCacheTaken' in initialized, false);
    await rt.stop();
  });

  it('takes the JavaScript beside each .ts file the handler imports, in a subfolder too; with none, transpiles them all', async () => {
    const prepared = await startRuntime('ts-modules', { LAMBDA_TASK_ROOT: withJavaScript('ts-modules') });
    const alone = await startRuntime('ts-modules');
    await Promise.all([readyz(prepared, 200), readyz(alone, 200)]);

    const answers = await Promise.all([invoke(prepared, { name: 'Tunis' }), invoke(alone, { name: 'Tunis' })]);

    assert.deepEqual(
      answers.map((res) => res.json),
      [
        { message: 'Hello Tunis', typescriptLoaded: false },
        { message: 'Hello Tunis', typescriptLoaded: true },
      ],
    );
    await Promise.all([prepared.stop(), alone.stop()]);
  });

  // As AWS Lambda's Node.js runtime finds a handler, so that a package made for it runs unchanged.
  describe("finds the handler as AWS Lambda's runtime does", () => {
    it('imports a .mjs handler as an ES module, its top-level await run before the first call', async () => {
      const rt = await startRuntime('esm-mjs');
      await readyz(rt, 200);

      const res = await invoke(rt, { name: 'Tunis' });

      assert.equal(res.status, 200);
      assert.deepEqual(res.json, { message: 'Hello Tunis', esModule: true });
      await rt.stop();
    });

    it('imports a .js handler as an ES module where its package.json says "type": "module"', async () => {
      const rt = await startRuntime('esm-js');
      await readyz(rt, 200);

      const res = await invoke(rt, {});

      assert.deepEqual(res.json, { message: 'Hello', esModule: true });
      await rt.stop();
    });

    it('takes a file in a folder of the package, and a path through its exports', async () => {
      const created = await startRuntime('subfolder', { FF_HANDLER: 'src/handlers/orders.create' });
      const nested = await startRuntime('subfolder', { FF_HANDLER: 'src/handlers/orders.api.v1.get' });
      await readyz(created, 200);
      await readyz(nested, 200);

      assert.deepEqual((await invoke(created, { id: 7 })).json, { created: 7, file: 'src/handlers/orders.js' });
      assert.equal((await invoke(nested, {})).json, 'got');
      await created.stop();
      await nested.stop();
    });

    it('loads .js before .ts, as Lambda would, which knows no .ts', async () => {
      const rt = await startRuntime('order');
      await readyz(rt, 200);

      assert.equal((await invoke(rt, {})).json, 'js');
      await rt.stop();
    });
  });

  it('returns JSON null when the handler returns nothing', async () => {
    const rt = await startRuntime('void');
    await readyz(rt, 200);

    const res = await invoke(rt, {});

    assert.equal(res.status, 200);
    assert.equal(res.text, 'null');
    await rt.stop();
  });

  it('treats an empty request body as {}', async () => {
    const rt = await startRuntime('js-function');
    await readyz(rt, 200);

    const res = await invoke(rt, '');

    assert.deepEqual(res.json.echo, {});
    await rt.stop();
  });

  it('hands the payload to the handler as the event itself, any JSON value, as on AWS Lambda', async () => {
    const rt = await startRuntime('js-function');
    await readyz(rt, 200);

    for (const payload of [{ a: 1 }, 'text', 42, [1, 'two'], null, true]) {
      const res = await invoke(rt, JSON.stringify(payload));
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.echo, payload);
    }
    await rt.stop();
  });

  it("wraps the payload in FF's original event for a function made before protocol 3 (FF_EVENT_FORMAT=wrapped)", async () => {
    const rt = await startRuntime('js-function', { FF_EVENT_FORMAT: 'wrapped' });
    await readyz(rt, 200);

    const res = await invoke(rt, { name: 'old' }, { 'x-ff-request-id': 'req-wrapped' });

    assert.equal(res.status, 200);
    assert.deepEqual(res.json.echo.body, { name: 'old' });
    assert.deepEqual([res.json.echo.method, res.json.echo.path, res.json.echo.query], ['POST', '/invoke', {}]);
    assert.equal(res.json.echo.headers['x-ff-request-id'], 'req-wrapped');
    await rt.stop();
  });

  it('refuses to start with an event format it does not know, rather than misread every call', async () => {
    const proc = spawn(process.execPath, [path.join(root, 'dist/main.js')], {
      env: { PATH: process.env.PATH, PORT: String(await freePort()), LAMBDA_TASK_ROOT: path.join(root, 'test/fixtures/js-function'), FF_EVENT_FORMAT: 'v2' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    proc.stdout.on('data', (chunk) => (out += chunk));

    const [code] = await once(proc, 'exit');

    assert.equal(code, 1);
    assert.match(out, /"msg":"unknown FF_EVENT_FORMAT","expected":\["lambda","wrapped"\]/);
  });

  it('serializes concurrent invocations: one at a time, as on Lambda', async () => {
    const rt = await startRuntime('slow-echo');
    await readyz(rt, 200);

    const [first, second] = await Promise.all([invoke(rt, { n: 1 }), invoke(rt, { n: 2 })]);

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const [a, b] = [first.json, second.json].sort((x, y) => x.start - y.start);
    assert.ok(b.start >= a.end, `overlap: ${JSON.stringify([a, b])}`);
    await rt.stop();
  });

  it('runs in the task root, so relative paths find the files next to the code', async () => {
    const rt = await startRuntime('cwd');
    await readyz(rt, 200);

    const res = await invoke(rt, {});

    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { cwd: path.join(root, 'test/fixtures/cwd'), data: 'next to the code' });
    await rt.stop();
  });

  it('reports the peak memory, not what is left when the invocation ends, as Max Memory Used', async () => {
    const rt = await startRuntime('peak-memory', { FUNCTION_TIMEOUT: '10000' });
    await readyz(rt, 200);

    const res = await invoke(rt, { mb: 64 }, { 'x-ff-request-id': 'req-peak' });
    const reported = Number(res.headers.get('x-ff-max-memory-used-mb'));

    assert.equal(res.status, 200);
    // The 64 MB were freed before the invocation ended; the peak still counts them.
    assert.ok(reported >= res.json.rssMb + 48, `reported ${reported} MB, resident afterwards ${res.json.rssMb} MB`);
    assert.match(rt.logs(), new RegExp(`REPORT RequestId: req-peak\t.*Max Memory Used: ${reported} MB`));
    await rt.stop();
  });
});

describe('function errors', () => {
  it('maps a thrown error to 500 with errorType and errorMessage', async () => {
    const rt = await startRuntime('throws');
    await readyz(rt, 200);

    const res = await invoke(rt, {});

    assert.equal(res.status, 500);
    assert.deepEqual(res.json, { errorType: 'TypeError', errorMessage: 'bad input' });
    assert.equal(res.headers.get('x-ff-function-error'), 'Unhandled');
    // Only the error of a load that failed says so, which the backend tells from the function's own.
    assert.equal(res.headers.get('x-ff-load-failed'), null);
    await rt.stop();
  });

  it('logs the error as the Python runtime does, with the stack trace of the TypeScript source, before END', async () => {
    const rt = await startRuntime('throws');
    await readyz(rt, 200);

    await invoke(rt, {}, { 'x-ff-request-id': 'req-err', 'x-ff-trace-id': TRACE });

    const [line] = logLines(rt, 'function error');
    assert.ok(line, `no "function error" line in:\n${rt.logs()}`);
    assert.deepEqual(
      { requestId: line.requestId, traceId: line.traceId, errorType: line.errorType, errorMessage: line.errorMessage, level: line.level },
      { requestId: 'req-err', traceId: TRACE, errorType: 'TypeError', errorMessage: 'bad input', level: 'error' },
    );
    // Line 2 of function.ts: the source map is applied, and the runtime's own frames are left out.
    assert.match(line.stackTrace[0], /function\.ts:2:\d+/);
    assert.ok(line.stackTrace.every((frame) => !frame.includes('/dist/') && !frame.includes('node:internal')), line.stackTrace.join('\n'));
    assert.ok(rt.logs().indexOf('"function error"') < rt.logs().indexOf('END RequestId: req-err'));
    await rt.stop();
  });

  it("names the TypeScript source's line in the trace of an error thrown from the JavaScript a code image holds, by its inline map", async () => {
    const root = withJavaScript('throws');
    const rt = await startRuntime('throws', { LAMBDA_TASK_ROOT: root });
    await readyz(rt, 200);

    const res = await invoke(rt, {}, { 'x-ff-request-id': 'req-err' });

    assert.equal(res.json.errorType, 'TypeError');
    const [line] = logLines(rt, 'function error');
    assert.match(line.stackTrace[0], new RegExp(`${path.join(root, 'function.ts').replaceAll('/', '\\/')}:2:\\d+`));
    assert.equal(logLines(rt, 'function initialized')[0].typescriptLoaded, false);
    await rt.stop();
  });

  it('answers Runtime.MarshalError for a result JSON cannot hold, and keeps serving', async () => {
    const rt = await startRuntime('unmarshalable');
    await readyz(rt, 200);

    for (const [kind, reason] of [
      ['function', /a function has no JSON representation/],
      ['symbol', /a symbol has no JSON representation/],
      ['bigint', /BigInt/],
      ['circular', /circular/i],
    ]) {
      const res = await invoke(rt, { kind });
      assert.equal(res.status, 500, `${kind}: ${res.text}`);
      assert.equal(res.json.errorType, 'Runtime.MarshalError', kind);
      assert.match(res.json.errorMessage, /^Unable to marshal response: /);
      assert.match(res.json.errorMessage, reason);
    }
    const after = await invoke(rt, { kind: 'none' });

    assert.deepEqual([after.status, after.json], [200, 'ok']);
    assert.deepEqual(logLines(rt, 'function error'), []); // not the function's own error
    await rt.stop();
  });

  it('rejects responses above 6 MB with Function.ResponseSizeTooLarge', async () => {
    const rt = await startRuntime('big-response');
    await readyz(rt, 200);

    const res = await invoke(rt, {});

    assert.equal(res.status, 500);
    assert.equal(res.json.errorType, 'Function.ResponseSizeTooLarge');
    await rt.stop();
  });
});

describe('timeouts and crashes recycle the worker', () => {
  it('times out an async handler with Sandbox.Timedout', async () => {
    const rt = await startRuntime('async-timeout', { FUNCTION_TIMEOUT: '500' });
    await readyz(rt, 200);

    const started = Date.now();
    const res = await invoke(rt, {});
    const elapsed = Date.now() - started;

    assert.equal(res.status, 504);
    assert.deepEqual(res.json, { errorType: 'Sandbox.Timedout', errorMessage: 'Task timed out after 0.50 seconds' });
    assert.ok(elapsed >= 450 && elapsed < 1500, `elapsed=${elapsed}ms`);
    await rt.stop();
  });

  it("logs a timeout before the call's END, as the Python runtime does", async () => {
    const rt = await startRuntime('async-timeout', { FUNCTION_TIMEOUT: '300' });
    await readyz(rt, 200);

    await invoke(rt, {}, { 'x-ff-request-id': 'req-slow', 'x-ff-trace-id': TRACE });

    const [line] = logLines(rt, 'task timed out; restarting worker');
    assert.deepEqual([line?.requestId, line?.traceId, line?.timeoutMs], ['req-slow', TRACE, 300]);
    const stdout = rt.stdout();
    assert.ok(stdout.indexOf('"task timed out') < stdout.indexOf('END RequestId: req-slow'), stdout);
    await rt.stop();
  });

  it('stops a CPU-bound infinite loop, keeps probes responsive, and recovers', async () => {
    const rt = await startRuntime('busy-loop', { FUNCTION_TIMEOUT: '700' });
    await readyz(rt, 200);

    const spinning = invoke(rt, { spin: true });
    await sleep(200);
    const health = await fetch(`${rt.base}/healthz`); // main thread must still answer
    const res = await spinning;
    await readyz(rt, 200); // a fresh worker was started
    const after = await invoke(rt, { spin: false });

    assert.equal(health.status, 200);
    assert.equal(res.status, 504);
    assert.equal(res.json.errorType, 'Sandbox.Timedout');
    assert.equal(after.status, 200);
    assert.equal(after.json, 'ok');
    await rt.stop();
  });

  it('reports out-of-memory as Runtime.OutOfMemory and recovers', async () => {
    const rt = await startRuntime('oom', { FUNCTION_MEMORY_LIMIT: '64', FUNCTION_TIMEOUT: '10000' });
    await readyz(rt, 200);

    const res = await invoke(rt, {}, { 'x-ff-request-id': 'req-oom' });
    const ready = await readyz(rt, 200);

    assert.equal(res.status, 500);
    assert.equal(res.json.errorType, 'Runtime.OutOfMemory');
    assert.equal(ready.status, 200);
    assert.deepEqual(
      logLines(rt, 'function worker crashed; restarting').map(({ errorType, requestId }) => ({ errorType, requestId })),
      [{ errorType: 'Runtime.OutOfMemory', requestId: 'req-oom' }],
    );
    await rt.stop();
  });

  it('budgets the function memory minus what the runtime uses', async () => {
    const rt = await startRuntime('allocate', { FUNCTION_MEMORY_LIMIT: '256', FUNCTION_TIMEOUT: '10000' });
    await readyz(rt, 200);

    const fits = await invoke(rt, { mb: 100 });
    const tooBig = await invoke(rt, { mb: 230 }); // 256 MB minus the runtime's ~45 MB, a worker's 12 MB and a 16 MB margin is less
    await readyz(rt, 200);
    const after = await invoke(rt, { mb: 50 });

    assert.deepEqual([fits.status, fits.json], [200, 100]);
    assert.equal(tooBig.status, 500);
    assert.equal(tooBig.json.errorType, 'Runtime.OutOfMemory');
    assert.deepEqual([after.status, after.json], [200, 50]);
    await rt.stop();
  });

  it('reports process.exit() in user code as Runtime.ExitError and recovers', async () => {
    const rt = await startRuntime('exit');
    await readyz(rt, 200);

    const res = await invoke(rt, {});
    const ready = await readyz(rt, 200);

    assert.equal(res.status, 500);
    assert.equal(res.json.errorType, 'Runtime.ExitError');
    assert.match(res.json.errorMessage, /exit status 3/);
    assert.equal(ready.status, 200);
    await rt.stop();
  });
});

describe('initialization failures keep the pod unready', () => {
  const cases = [
    ['init-error', 'Runtime.ImportModuleError', /boom at init/],
    ['syntax-error', 'Runtime.UserCodeSyntaxError', /SyntaxError/],
    // The TypeScript transpiler would recover from this and run `return {}`.
    ['ts-syntax-error', 'Runtime.UserCodeSyntaxError', /function\.ts:3:\d+ Property assignment expected/],
    ['no-handler', 'Runtime.HandlerNotFound', /function\.handler is undefined/],
    ['not-a-function', 'Runtime.HandlerNotFound', /^function\.handler is not a function$/],
    ['esm-syntax-error', 'Runtime.UserCodeSyntaxError', /SyntaxError/],
    ['esm-missing-import', 'Runtime.ImportModuleError', /Cannot find package 'ff-test-not-installed'/],
    ['empty', 'Runtime.ImportModuleError', /^Cannot find module 'function' in .*: no function\.js, \.mjs, \.cjs or \.ts there$/],
    ['callback', 'Runtime.CallbackHandlerDeprecated', /function\.handler declares a third parameter, a callback.*async \(event, context\)/],
  ];
  for (const [fixture, errorType, message] of cases) {
    it(`${fixture} → ${errorType} on /readyz and /invoke`, async () => {
      const rt = await startRuntime(fixture);

      // 503 is also returned while starting, so wait for the terminal state.
      const ready = await readyzUntil(rt, (r) => r.body.status === 'failed');
      const res = await invoke(rt, {});

      assert.equal(ready.body.status, 'failed');
      assert.equal(ready.body.error.errorType, errorType);
      assert.match(ready.body.error.errorMessage, message);
      assert.equal(res.status, 500);
      assert.equal(res.json.errorType, errorType);
      assert.deepEqual([res.headers.get('x-ff-function-error'), res.headers.get('x-ff-load-failed')], ['Unhandled', 'true']);
      // A first load that fails is the code's fault: the runtime stays up and reports it.
      assert.equal(await rt.exitCode(300), 'running');
      await rt.stop();
    });
  }

  it("refuses a handler that isn't <file>.<export>, or that leaves the package, with Runtime.MalformedHandlerName", async () => {
    for (const [handler, errorMessage] of [
      ['handler', 'Bad handler "handler": expected <file>.<export>'],
      ['src/.handler', 'Bad handler "src/.handler": expected <file>.<export>'],
      ['../hello/function.handler', `Bad handler "../hello/function.handler": '..' is not allowed, the file is in the package`],
    ]) {
      const rt = await startRuntime('hello', { FF_HANDLER: handler });

      const ready = await readyzUntil(rt, (r) => r.body.status === 'failed');

      assert.deepEqual(ready.body.error, { errorType: 'Runtime.MalformedHandlerName', errorMessage });
      await rt.stop();
    }
  });

  it('exits, so the container restarts, when a replacement worker cannot load code that loaded before', async () => {
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-rt-')), 'loaded');
    const rt = await startRuntime('reload-fails', { FF_TEST_MARKER: marker });
    await readyz(rt, 200);

    const crashed = await invoke(rt, { crash: true });
    const code = await rt.exitCode(5000);

    assert.equal(crashed.status, 500);
    assert.equal(crashed.json.errorType, 'Runtime.ExitError');
    assert.equal(code, 1);
    assert.deepEqual(
      logLines(rt, 'function reload failed; exiting so the container restarts').map((l) => l.errorMessage),
      ['Error: reload fails'],
    );
    fs.rmSync(path.dirname(marker), { recursive: true, force: true });
  });

  it('fails initialization that never finishes with Sandbox.Timedout', async () => {
    const rt = await startRuntime('init-hang', { FF_INIT_TIMEOUT_MS: '500' });

    const health = await fetch(`${rt.base}/healthz`); // the hang is confined to the worker
    const failed = await readyzUntil(rt, (r) => r.body.status === 'failed', 3000);

    assert.equal(health.status, 200);
    assert.equal(failed.status, 503);
    assert.equal(failed.body.error.errorType, 'Sandbox.Timedout');
    assert.match(failed.body.error.errorMessage, /Init phase timed out after 0\.50 seconds/);
    await rt.stop();
  });
});

describe('calls that arrive while the code loads', () => {
  /** The runtime on code that takes `ms` to load, called as soon as it listens, the load still under way. */
  const loading = async (env = {}) => {
    const rt = await startRuntime('slow-init', { FF_TEST_INIT_MS: '800', ...env });
    const status = await request(rt.base, 'GET', '/readyz');
    assert.deepEqual([status.status, status.json.status], [503, 'starting']);
    return rt;
  };

  it('queues a call that arrives while the code loads and runs it once the code has loaded', async () => {
    const rt = await loading({ FF_MAX_QUEUE_WAIT_MS: '5000' });

    const res = await invoke(rt, { n: 1 });

    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { loadedFor: 800, event: { n: 1 } });
    const output = rt.logs();
    assert.ok(output.indexOf('"msg":"function initialized"') < output.indexOf('START RequestId:'), output);
    await rt.stop();
  });

  it("starts a waiting call's limit once the code has loaded: calls held for a load longer than FF_MAX_QUEUE_WAIT_MS all run", async () => {
    const rt = await loading({ FF_MAX_QUEUE_WAIT_MS: '300' });

    const results = await Promise.all([1, 2].map((n) => invoke(rt, { n })));

    assert.deepEqual(
      results.map((r) => [r.status, r.json.event?.n]),
      [
        [200, 1],
        [200, 2],
      ],
    );
    await rt.stop();
  });

  it('holds one call for the load and queues FF_MAX_QUEUE more behind it, as while a call runs, and answers 429 past them', async () => {
    const rt = await loading({ FF_MAX_QUEUE: '2', FF_MAX_QUEUE_WAIT_MS: '5000' });

    const results = await Promise.all([1, 2, 3, 4].map((n) => invoke(rt, { n })));

    assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 200, 429]);
    assert.deepEqual(results.find((r) => r.status === 429).json, { errorType: 'TooManyRequestsException', errorMessage: 'Rate exceeded' });
    await rt.stop();
  });

  it('tells its start on the answer to every call that came while the code loaded, each having waited for that load, and on no later one', async () => {
    const rt = await loading({ FF_MAX_QUEUE_WAIT_MS: '5000' });

    const held = await Promise.all([1, 2, 3].map((n) => invoke(rt, { n })));
    const later = await invoke(rt, { n: 4 });

    const starts = held.map((res) => ['x-ff-started-at', 'x-ff-boot-ms', 'x-ff-load-ms'].map((name) => res.headers.get(name)));
    assert.deepEqual(held.map((res) => res.status), [200, 200, 200]);
    assert.ok(starts[0].every((value) => value !== null), `the first answer's start: ${starts[0]}`);
    assert.deepEqual(starts, [starts[0], starts[0], starts[0]]);
    assert.equal(later.headers.get('x-ff-started-at'), null);
    await rt.stop();
  });

  it('tells on its first answer what its start took, and on every answer how long the call waited in it', async () => {
    const before = Date.now();
    const rt = await loading({ FF_MAX_QUEUE_WAIT_MS: '5000' });

    const first = await invoke(rt, { n: 1 });
    const second = await invoke(rt, { n: 2 });

    const startedAt = Number(first.headers.get('x-ff-started-at'));
    const bootMs = Number(first.headers.get('x-ff-boot-ms'));
    const loadMs = Number(first.headers.get('x-ff-load-ms'));
    assert.ok(Number.isInteger(startedAt) && startedAt <= before + 1000 && startedAt > before - 10_000, `started at ${startedAt}`);
    assert.ok(bootMs > 0 && bootMs < 10_000, `boot ${bootMs}`);
    assert.ok(loadMs >= 790 && loadMs < 10_000, `load ${loadMs}`); // the code's 800 ms, the worker's own start before them
    assert.ok(Number(first.headers.get('x-ff-queued-ms')) >= 500, `the first call waited ${first.headers.get('x-ff-queued-ms')} ms for the load`);
    assert.equal(second.headers.get('x-ff-started-at'), null);
    assert.ok(Number(second.headers.get('x-ff-queued-ms')) < 250, `the second call waited ${second.headers.get('x-ff-queued-ms')} ms`);

    // The same times in the start's log line; their sum at the end of the first call's REPORT, as Lambda's Init Duration.
    assert.deepEqual(logLines(rt, 'runtime listening').map((l) => l.protocol), [4]);
    const [initialized] = logLines(rt, 'function initialized');
    assert.deepEqual([initialized.startedAt, initialized.bootMs, initialized.loadMs], [startedAt, bootMs, loadMs]);
    const reports = rt.logs().split('\n').filter((l) => l.startsWith('REPORT RequestId: '));
    assert.equal(reports.length, 2);
    const init = Number(/\tMax Memory Used: \d+ MB\tInit Duration: ([\d.]+) ms$/.exec(reports[0])?.[1]);
    assert.ok(Math.abs(init - (bootMs + loadMs)) <= 0.02, `${reports[0]}: boot ${bootMs} and load ${loadMs}`);
    assert.match(reports[1], /\tMax Memory Used: \d+ MB$/);
    await rt.stop();
  });

  it("answers every call waiting for a load that fails with the load's error", async () => {
    const rt = await loading({ FF_TEST_INIT_FAILS: '1', FF_MAX_QUEUE_WAIT_MS: '5000' });

    const results = await Promise.all([1, 2].map((n) => invoke(rt, { n })));
    const failed = await readyzUntil(rt, (r) => r.body.status === 'failed');

    for (const res of results) {
      assert.equal(res.status, 500);
      assert.deepEqual(res.json, failed.body.error);
      assert.deepEqual([res.headers.get('x-ff-function-error'), res.headers.get('x-ff-load-failed')], ['Unhandled', 'true']);
      assert.ok(Number(res.headers.get('x-ff-queued-ms')) >= 500, `waited ${res.headers.get('x-ff-queued-ms')} ms for the load`);
    }
    // Each answer tells the start, its load up to the failure: both calls came while the code loaded.
    const loads = results.map((r) => Number(r.headers.get('x-ff-load-ms')));
    assert.ok(loads.every((ms) => ms >= 790) && loads[0] === loads[1], `loads ${loads}`);
    assert.equal(failed.body.error.errorType, 'Runtime.ImportModuleError');
    assert.match(failed.body.error.errorMessage, /boom after loading a while/);
    await rt.stop();
  });

  it('answers a call waiting for a load that outlasts the start-up limit with Sandbox.Timedout', async () => {
    const rt = await loading({ FF_TEST_INIT_MS: '3000', FF_INIT_TIMEOUT_MS: '500', FF_MAX_QUEUE_WAIT_MS: '5000' });

    const res = await invoke(rt, { n: 1 });

    assert.equal(res.status, 500);
    assert.deepEqual(res.json, { errorType: 'Sandbox.Timedout', errorMessage: 'Init phase timed out after 0.50 seconds' });
    assert.equal(res.headers.get('x-ff-load-failed'), 'true');
    await rt.stop();
  });
});

describe('request validation and limits', () => {
  it('rejects bodies above 6 MB with 413', async () => {
    const rt = await startRuntime('js-function');
    await readyz(rt, 200);

    const res = await invoke(rt, JSON.stringify({ data: 'x'.repeat(6 * 1024 * 1024 + 1) }));

    assert.equal(res.status, 413);
    assert.equal(res.json.errorType, 'RequestEntityTooLargeException');
    await rt.stop();
  });

  it('rejects invalid JSON with 400 InvalidRequestContentException', async () => {
    const rt = await startRuntime('js-function');
    await readyz(rt, 200);

    const res = await invoke(rt, '{not json');

    assert.equal(res.status, 400);
    assert.equal(res.json.errorType, 'InvalidRequestContentException');
    await rt.stop();
  });

  it('returns 429 when the queue is full', async () => {
    const rt = await startRuntime('slow-echo', { FF_MAX_QUEUE: '1' });
    await readyz(rt, 200);

    // One runs, one waits in the queue, the third overflows it.
    const results = await Promise.all([invoke(rt, { n: 1 }), invoke(rt, { n: 2 }), invoke(rt, { n: 3 })]);
    const statuses = results.map((r) => r.status).sort();

    assert.deepEqual(statuses, [200, 200, 429]);
    await rt.stop();
  });

  it('answers 429 to a call that waited longer than FF_MAX_QUEUE_WAIT_MS for the instance', async () => {
    const rt = await startRuntime('slow-echo', { FF_MAX_QUEUE_WAIT_MS: '100' }); // each call takes 200 ms
    await readyz(rt, 200);

    const results = await Promise.all([invoke(rt, { n: 1 }), invoke(rt, { n: 2 })]);

    assert.deepEqual(results.map((r) => r.status).sort(), [200, 429]);
    const throttled = results.find((r) => r.status === 429);
    assert.deepEqual(throttled.json, {
      errorType: 'TooManyRequestsException',
      errorMessage: 'Rate exceeded: no instance was free within 0.10 seconds',
    });
    assert.ok(Number(throttled.headers.get('x-ff-queued-ms')) >= 95, `waited ${throttled.headers.get('x-ff-queued-ms')} ms`);
    await rt.stop();
  });

  it('lets a call wait at most one function timeout by default', async () => {
    const rt = await startRuntime('slow-echo', { FUNCTION_TIMEOUT: '300' }); // each call takes 200 ms
    await readyz(rt, 200);

    // The second call waits about 200 ms, the third about 400 ms: more than the 300 ms timeout.
    const results = await Promise.all([invoke(rt, { n: 1 }), invoke(rt, { n: 2 }), invoke(rt, { n: 3 })]);

    assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 429]);
    await rt.stop();
  });

  it('answers unknown routes with 404', async () => {
    const rt = await startRuntime('js-function');

    const res = await fetch(`${rt.base}/nope`);

    assert.equal(res.status, 404);
    await rt.stop();
  });
});

describe("logs: a call's output comes before its END", () => {
  // The collector tags each line with the call between its pod's START and REPORT lines (ADR 0005), so a
  // line that came after END would go untagged. The worker's output reaches this process through the main
  // thread, which prints END once the worker has marked the end of the call's output on both streams.
  it('writes every line of a call before its END, on stdout and stderr, and never the end-of-call markers', async () => {
    const rt = await startRuntime('output', { FUNCTION_TIMEOUT: '5000' }, { oneFile: true });
    await readyz(rt, 200);

    // Calls that write mostly to stdout, and calls that write only to stderr: END waits for both streams.
    const calls = Array.from({ length: 20 }, (_, i) =>
      i % 2 ? { id: `req-order-${i + 1}`, lines: 0, errors: 20, open: false } : { id: `req-order-${i + 1}`, lines: 20, errors: 1 },
    );
    for (const { id, ...body } of calls) assert.equal((await invoke(rt, body, { 'x-ff-request-id': id })).status, 200);

    const output = rt.logs();
    assert.ok(!output.includes('ff-end-of-call'), 'an end-of-call marker reached the output');
    assert.deepEqual(outsideTheirCall(output, calls), [], `lines outside their call's START and END:\n${output}`);
    await rt.stop();
  });

  it('starts its own lines on a line of their own when the call left one open, and adds no empty line otherwise', async () => {
    const rt = await startRuntime('output', { FUNCTION_TIMEOUT: '5000' });
    await readyz(rt, 200);

    await invoke(rt, { lines: 1 }, { 'x-ff-request-id': 'req-open' });
    await invoke(rt, { lines: 1, open: false }, { 'x-ff-request-id': 'req-closed' });

    const stdout = rt.stdout();
    assert.match(stdout, /\nreq-open: line 1\nreq-open: left open\nEND RequestId: req-open\nREPORT RequestId: req-open\t/);
    assert.match(stdout, /\nSTART RequestId: req-closed Version: \$LATEST\nreq-closed: line 1\nEND RequestId: req-closed\nREPORT /);
    await rt.stop();
  });

  it('waits a second at most for output that work left running holds up, and leaves the wait out of the duration', async () => {
    const rt = await startRuntime('output', { FUNCTION_TIMEOUT: '5000' }, { oneFile: true });
    await readyz(rt, 200);

    // The handler returns, then blocks its worker for 3 s: the end of its output can't come before that.
    const started = Date.now();
    const blocked = await invoke(rt, { lines: 1, busyMs: 3000 }, { 'x-ff-request-id': 'req-blocked' });
    const elapsed = Date.now() - started;
    const next = { id: 'req-next', lines: 20, errors: 20, open: false };
    const { id: nextId, ...nextBody } = next;
    const answer = await invoke(rt, nextBody, { 'x-ff-request-id': nextId });

    assert.equal(blocked.status, 200);
    assert.ok(elapsed >= 1000 && elapsed < 2500, `answered after ${elapsed} ms`);
    assert.ok(Number(blocked.headers.get('x-ff-duration-ms')) < 500, `duration ${blocked.headers.get('x-ff-duration-ms')} ms`);
    // The blocked call's late output is kept, its markers taken out, and they don't end the next call early.
    assert.equal(answer.status, 200);
    const output = rt.logs();
    assert.ok(!output.includes('ff-end-of-call'), 'an end-of-call marker reached the output');
    assert.ok(output.includes('req-blocked: left open'), "the blocked call's late output was lost");
    assert.deepEqual(outsideTheirCall(output, [next]), [], `lines outside their call's START and END:\n${output}`);
    await rt.stop();
  });

  it("marks the end of a call's output even when the code replaced process.stdout.write", async () => {
    const rt = await startRuntime('prefixed-stdout', { FUNCTION_TIMEOUT: '5000' });
    await readyz(rt, 200);

    const started = Date.now();
    for (const id of ['req-prefixed-1', 'req-prefixed-2']) await invoke(rt, {}, { 'x-ff-request-id': id });
    const elapsed = Date.now() - started;

    // The markers don't go through the replacement, so they neither leave a prefix behind nor get lost.
    assert.match(rt.stdout(), /\[app\] req-prefixed-1: hello\nEND RequestId: req-prefixed-1\n/);
    assert.ok(!rt.stdout().includes('ff-end-of-call'), 'an end-of-call marker reached the output');
    assert.ok(elapsed < 1000, `two calls took ${elapsed} ms`);
    await rt.stop();
  });

  it('keeps the answer of a call whose handler returned when work it left running then fills the heap', async () => {
    const rt = await startRuntime('late-oom', { FUNCTION_TIMEOUT: '10000' });
    await readyz(rt, 200);

    const res = await invoke(rt, {}, { 'x-ff-request-id': 'req-late' });
    await readyz(rt, 200);
    const next = await invoke(rt, { hoard: false }, { 'x-ff-request-id': 'req-after-crash' });

    assert.deepEqual([res.status, res.json], [200, 'answered']);
    assert.deepEqual([next.status, next.json], [200, 'answered']);
    // The crash is the worker's, after the call: logged after its REPORT, with no request ID.
    const [crash] = logLines(rt, 'function worker crashed; restarting');
    assert.deepEqual([crash?.errorType, crash?.requestId], ['Runtime.OutOfMemory', undefined]);
    assert.ok(rt.logs().indexOf('REPORT RequestId: req-late') < rt.logs().indexOf('function worker crashed'));
    await rt.stop();
  });
});

describe("what a caller of Lambda's Invoke asks for: the call's log's tail, its client context", () => {
  /** The call's log as X-FF-Log-Result gives it back, decoded from its base64. */
  const tailOf = (res) => Buffer.from(res.headers.get('x-ff-log-result') ?? '', 'base64');

  it("gives back the call's log from its START to its REPORT, both streams, when asked, and nothing when not", async () => {
    const rt = await startRuntime('output', { FUNCTION_TIMEOUT: '5000' });
    await readyz(rt, 200);

    const asked = await invoke(rt, { lines: 2, errors: 1 }, { 'x-ff-request-id': 'req-tail', 'x-ff-log-type': 'Tail' });
    const notAsked = await invoke(rt, { lines: 1 }, { 'x-ff-request-id': 'req-none' });

    assert.equal(asked.status, 200);
    const lines = tailOf(asked).toString('utf8').split('\n');
    assert.equal(lines[0], 'START RequestId: req-tail Version: $LATEST');
    // Each stream's lines come whole, in either stream's order, forwarded apart; the line left open last.
    assert.deepEqual(lines.slice(1, 4).sort(), ['req-tail: error 1', 'req-tail: line 1', 'req-tail: line 2']);
    assert.deepEqual(lines.slice(4, 6), ['req-tail: left open', 'END RequestId: req-tail']);
    // The runtime's first call: its REPORT ends with the start's Init Duration.
    assert.match(lines[6], /^REPORT RequestId: req-tail\tDuration: [\d.]+ ms\t.*\tMax Memory Used: \d+ MB\tInit Duration: [\d.]+ ms$/);
    assert.deepEqual(lines.slice(7), ['']);
    assert.equal(notAsked.headers.get('x-ff-log-result'), null);
    await rt.stop();
  });

  it("keeps a long call's last 4 KB, its REPORT last", async () => {
    const rt = await startRuntime('output', { FUNCTION_TIMEOUT: '5000' });
    await readyz(rt, 200);

    const res = await invoke(rt, { lines: 400, errors: 0, open: false }, { 'x-ff-request-id': 'req-long', 'x-ff-log-type': 'Tail' });

    const tail = tailOf(res);
    assert.equal(tail.length, 4096);
    assert.ok(!tail.toString('utf8').includes('START RequestId'));
    assert.match(tail.toString('utf8'), /req-long: line 400\nEND RequestId: req-long\nREPORT RequestId: req-long\t[^\n]+\n$/);
    await rt.stop();
  });

  it('gives back the log of a call that threw, with its error, and of one that timed out, with the timeout', async () => {
    const throws = await startRuntime('throws');
    const timesOut = await startRuntime('async-timeout', { FUNCTION_TIMEOUT: '300' });
    await readyz(throws, 200);
    await readyz(timesOut, 200);

    const threw = await invoke(throws, {}, { 'x-ff-request-id': 'req-threw', 'x-ff-log-type': 'Tail' });
    const late = await invoke(timesOut, {}, { 'x-ff-request-id': 'req-late', 'x-ff-log-type': 'Tail' });

    assert.equal(threw.status, 500);
    assert.match(tailOf(threw).toString('utf8'), /"msg":"function error","requestId":"req-threw","traceId":"1-[0-9a-f]{8}-[0-9a-f]{24}","errorType":"TypeError"[^\n]*\nEND RequestId: req-threw\n/);
    assert.equal(late.status, 504);
    assert.match(tailOf(late).toString('utf8'), /"msg":"task timed out; restarting worker","requestId":"req-late","traceId":"1-[0-9a-f]{8}-[0-9a-f]{24}"[\s\S]*\nEND RequestId: req-late\n/);
    await throws.stop();
    await timesOut.stop();
  });

  it("hands the caller's client context to the handler as context.clientContext, and refuses one that isn't a JSON object in base64", async () => {
    const rt = await startRuntime('client-context');
    await readyz(rt, 200);
    const said = { client: { installation_id: 'i-1', app_title: 'shop' }, custom: { cart: '7' }, env: { locale: 'ar-TN' } };
    const base64 = (text) => Buffer.from(text).toString('base64');

    const given = await invoke(rt, {}, { 'x-ff-client-context': base64(JSON.stringify(said)) });
    const none = await invoke(rt, {});
    const unpadded = await invoke(rt, {}, { 'x-ff-client-context': 'e30' }); // "{}", its padding left out, as Lambda takes it
    const refusals = await Promise.all([base64('not json'), base64('[1]'), base64('null'), base64('NaN')].map((header) => invoke(rt, {}, { 'x-ff-client-context': header })));

    assert.deepEqual(given.json, { clientContext: said, given: true });
    assert.deepEqual(none.json, { clientContext: null, given: true });
    assert.deepEqual(unpadded.json, { clientContext: {}, given: true });
    assert.deepEqual(
      refusals.map((res) => [res.status, res.json.errorType, res.json.errorMessage]),
      Array(4).fill([400, 'InvalidRequestContentException', 'Client context must be a valid Base64-encoded JSON object.']),
    );
    await rt.stop();
  });
});

describe('connections', () => {
  it("answers a call on a connection left idle past Node.js's 5 seconds, as the cluster's proxy reuses them", async () => {
    const rt = await startRuntime('js-function');
    await readyz(rt, 200);
    const socket = net.connect(Number(new URL(rt.base).port), '127.0.0.1');
    let got = '';
    socket.on('data', (chunk) => (got += chunk));
    const healthz = 'GET /healthz HTTP/1.1\r\nHost: runtime\r\n\r\n';

    socket.write(healthz);
    await sleep(200);
    assert.match(got, /^HTTP\/1\.1 200 .*\r\nKeep-Alive: timeout=130\r\n/s);
    got = '';
    await sleep(6_000);
    assert.equal(socket.destroyed, false, 'the runtime closed the idle connection');
    socket.write(healthz);
    await sleep(200);

    assert.match(got, /^HTTP\/1\.1 200 /);
    socket.destroy();
    await rt.stop();
  });
});

describe('stopping, as Kubernetes asks before it replaces or removes the pod', () => {
  /** A call on `agent`'s connections, which it keeps open between calls. */
  const call = (rt, agent, event) => request(rt.base, 'POST', '/invoke', JSON.stringify(event), agent);
  const notRun = (res) => [res.status, res.json, res.headers['x-ff-not-run'], res.headers.connection];
  const refused = [503, { errorType: 'ServiceUnavailableException', errorMessage: 'Runtime is shutting down' }, 'shutting-down', 'close'];

  it('answers the call it runs, refuses at once the one waiting its turn as never run, closes both connections, and exits', async () => {
    const rt = await startRuntime('slow-echo'); // each call takes 200 ms
    await readyz(rt, 200);
    const [first, second] = [new http.Agent({ keepAlive: true }), new http.Agent({ keepAlive: true })];

    const answered = (res) => ({ ...res, at: Date.now() });
    const running = call(rt, first, { n: 1 }).then(answered);
    await sleep(25);
    const waiting = call(rt, second, { n: 2 }).then(answered);
    await sleep(25);
    rt.signal('SIGTERM');
    const [answer, refusal] = await Promise.all([running, waiting]);
    const code = await rt.exitCode(2_000);

    assert.deepEqual([answer.status, answer.json.n, answer.headers.connection], [200, 1, 'close']);
    assert.deepEqual(notRun(refusal), refused);
    assert.ok(refusal.at < answer.at, 'the call waiting was refused only after the one before it ended');
    assert.equal(code, 0);
    assert.deepEqual(
      logLines(rt, 'shutting down; draining invocations').map(({ signal, inFlight, queued }) => ({ signal, inFlight, queued })),
      [{ signal: 'SIGTERM', inFlight: 1, queued: 1 }],
    );
    await rt.stop();
  });

  it('leaves an idle connection for its caller to close, refuses as never run a call that comes on it, then exits', async () => {
    const rt = await startRuntime('js-function');
    await readyz(rt, 200);
    const agent = new http.Agent({ keepAlive: true });
    const before = await call(rt, agent, { n: 1 });

    rt.signal('SIGTERM');
    const waitedFor = await rt.exitCode(500);
    const newConnection = await request(rt.base, 'GET', '/healthz').catch((error) => error.code);
    const onTheIdleOne = await call(rt, agent, { n: 2 });
    const code = await rt.exitCode(2_000);

    assert.deepEqual([before.status, before.headers.connection], [200, 'keep-alive']);
    assert.equal(waitedFor, 'running', 'the runtime exited with a connection still open, which a call could have been crossing');
    assert.equal(newConnection, 'ECONNREFUSED');
    assert.deepEqual(notRun(onTheIdleOne), refused);
    assert.equal(code, 0);
    await rt.stop();
  });

  it('exits at once when it runs nothing and no connection is open', async () => {
    const rt = await startRuntime('hello');
    await readyz(rt, 200);

    rt.signal('SIGTERM');

    assert.equal(await rt.exitCode(1_000), 0);
    await rt.stop();
  });
});

describe('secrets hygiene', () => {
  it('never writes environment variables to the logs', async () => {
    const sentinel = 's3cr3t-value-7f1d';
    const rt = await startRuntime('hello', { DATABASE_PASSWORD: sentinel });
    await readyz(rt, 200);

    await invoke(rt, { name: 'x' });

    assert.ok(!rt.logs().includes(sentinel), 'an environment value leaked into the logs');
    await rt.stop();
  });
});
