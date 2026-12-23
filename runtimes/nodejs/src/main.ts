/**
 * FF Node.js runtime, protocol v4. The main thread serves HTTP and supervises
 * one worker thread that runs user code (worker.ts):
 *
 *   GET  /healthz   liveness: the main thread is responsive
 *   GET  /readyz    readiness: user code is loaded (503 with the error if not)
 *   POST /invoke    run the handler once; invocations are serialized, as on Lambda.
 *                   The body is the event (FF_EVENT_FORMAT=lambda, the default), or
 *                   goes in FF's original wrapper (wrapped), for older functions.
 *                   X-FF-Log-Type: Tail asks for the call's last 4 KB of log, answered
 *                   in X-FF-Log-Result; X-FF-Client-Context carries Lambda's ClientContext.
 *                   A call that comes while the code loads is held until it has loaded.
 *
 * The server listens, then the worker loads the code. Every answer to a call the runtime
 * took says how long the call waited inside it (X-FF-Queued-Ms), and the first says what the
 * start took: when the process started (X-FF-Started-At, epoch ms), its boot, to listening
 * (X-FF-Boot-Ms), and its load, from listening to the code loaded (X-FF-Load-Ms). The first
 * call's REPORT line ends with their sum, as Lambda's "Init Duration".
 *
 * A timeout, out-of-memory, or crash terminates the worker and starts a fresh
 * one, so even CPU-bound infinite loops are stopped and probes keep answering.
 * If that fresh worker can't load code that loaded before, the process exits,
 * so that Kubernetes restarts the container. Environment variables are never logged.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import { EVENT_FORMATS } from './protocol';
import type { EventFormat, FunctionError, WorkerConfig, WorkerMessage } from './protocol';
import { LogTail } from './log-tail';
import type { Stream } from './log-tail';
import { OutputRelay } from './relay';
import { traceIdOf } from './trace';

type ResultMessage = Extract<WorkerMessage, { type: 'result' }>;

const env = process.env;
const port = Number(env.PORT ?? 8080);
const timeoutMs = Number(env.FUNCTION_TIMEOUT ?? 30_000);
const memoryLimitMb = Number(env.FUNCTION_MEMORY_LIMIT ?? 128);
const initTimeoutMs = Number(env.FF_INIT_TIMEOUT_MS ?? Math.max(10_000, timeoutMs));
const maxQueue = Number(env.FF_MAX_QUEUE ?? 32);
/** What the handler gets: the payload itself, as on AWS Lambda, or FF's original wrapper (protocol.ts). */
const eventFormat = (env.FF_EVENT_FORMAT ?? 'lambda') as EventFormat;
if (!EVENT_FORMATS.includes(eventFormat)) {
  // A function given the wrong event would fail at every call, or worse, misread it: refuse to start instead.
  console.log(JSON.stringify({ time: new Date().toISOString(), level: 'error', msg: 'unknown FF_EVENT_FORMAT', expected: EVENT_FORMATS }));
  process.exit(1);
}
/**
 * How long a call may wait for the instance to be free. Then it gets 429, as on Lambda when no
 * environment is free. The backend waits this long plus the timeout, so it never gives up on
 * a call that is only queued (client-readiness plan, P-06).
 */
const maxQueueWaitMs = Number(env.FF_MAX_QUEUE_WAIT_MS ?? timeoutMs);
/** AWS Lambda's synchronous request and response limit. */
const MAX_PAYLOAD_BYTES = 6 * 1024 * 1024;
const MB = 1024 * 1024;
/** This thread's steady-state memory in the image. At start-up the container reads less. */
const MAIN_THREAD_MB = 35;
/** What a worker needs besides its heap: the isolate, Node's environment, and TypeScript for `.ts` code. */
const WORKER_BASELINE_MB = 12;
/** Room for this thread's share of an invocation (6 MB requests and replies, held more than once) and for Buffers, which V8's heap limits do not cover. */
const MARGIN_MB = 16;
const MIN_HEAP_MB = 32;
/**
 * How long END waits for the worker's end-of-call markers (protocol.ts) once the result has come: they
 * come within a millisecond unless work the handler left running blocks the worker. It must stay under
 * the 2 s the backend allows past a call's queue wait and timeout (kubernetes.orchestrator.ts).
 */
const OUTPUT_WAIT_MS = 1000;

/** The container's memory limit and use (cgroup v2), where this process runs in one. */
function containerMemoryMb(): { limitMb?: number; inUseMb?: number } {
  try {
    const max = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
    const inUseMb = Number(fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf8')) / MB;
    return { limitMb: max === 'max' ? undefined : Number(max) / MB, inUseMb };
  } catch {
    return {};
  }
}

/**
 * V8 heap limits for every worker. On Kubernetes the container limit equals the function's
 * memory, and reaching it gets the whole container killed (repeatedly: CrashLoopBackOff),
 * whereas a full heap only ends the worker, reported as Runtime.OutOfMemory. So the heap gets
 * the function's memory (or the container limit, if lower) minus what this thread uses, a
 * worker's baseline, and a margin. Measured once at start: after an out-of-memory, the old
 * worker's heap is still being freed when its replacement starts.
 */
const heapLimits = ((): { maxOldGenerationSizeMb: number; maxYoungGenerationSizeMb: number } => {
  const { limitMb, inUseMb } = containerMemoryMb();
  const totalMb = limitMb === undefined ? memoryLimitMb : Math.min(memoryLimitMb, limitMb);
  const usedMb = Math.max(inUseMb ?? 0, MAIN_THREAD_MB);
  const heapMb = Math.max(MIN_HEAP_MB, Math.floor(totalMb - usedMb - WORKER_BASELINE_MB - MARGIN_MB));
  const youngMb = Math.max(2, Math.min(16, Math.floor(heapMb / 8)));
  return { maxOldGenerationSizeMb: heapMb - youngMb, maxYoungGenerationSizeMb: youngMb };
})();

const workerConfig: WorkerConfig = {
  taskRoot: env.LAMBDA_TASK_ROOT ?? '/var/task',
  handler: env.FF_HANDLER ?? 'function.handler',
  functionName: env.FUNCTION_NAME ?? 'unknown',
  functionVersion: env.FUNCTION_VERSION ?? '$LATEST',
  memoryLimitMb,
};

// As on AWS Lambda, the function runs in its task root, so relative paths find the
// files next to its code. Worker threads can't change directory, and share this one.
try {
  process.chdir(workerConfig.taskRoot);
} catch {
  // A missing task root is reported when the worker loads the code.
}

interface Invocation {
  id: number;
  requestId: string;
  /** The call's trace: X-FF-Trace-Id's, else a new one (trace.ts). */
  traceId: string;
  event: unknown;
  res: http.ServerResponse;
  startedAt?: number;
  /** When the handler settled: the call's duration ends here, not when its output is all forwarded. */
  endedAt?: number;
  durationMs?: number;
  timer?: NodeJS.Timeout;
  /** The handler's result, held until the call's output is all forwarded. */
  result?: ResultMessage;
  /** The worker's streams whose end-of-call marker came: END waits for both, OUTPUT_WAIT_MS at most. */
  outputEnded?: Set<'stdout' | 'stderr'>;
  outputTimer?: NodeJS.Timeout;
  /** When the runtime took it, on performance.now()'s clock. */
  arrivedAt: number;
  /** Answers 429 if the call is still queued maxQueueWaitMs after the code loaded, or after it came if later. */
  queueTimer?: NodeJS.Timeout;
  /** The call's log, kept while it runs when the caller asked for its tail. */
  tail?: LogTail;
  /** Lambda's ClientContext, as the caller sent it. */
  clientContext?: unknown;
}

let worker: Worker | undefined;
/** Incremented whenever a worker is replaced; events from older workers are ignored. */
let generation = 0;
let state: 'starting' | 'ready' | 'failed' = 'starting';
/** The code has loaded at least once: a later load failure is a broken environment, not broken code. */
let everReady = false;
let initError: FunctionError | undefined;
let initTimer: NodeJS.Timeout | undefined;
let current: Invocation | undefined;
const queue: Invocation[] = [];
let nextId = 1;
let shuttingDown = false;
/** The current worker's stdout, forwarded by this thread: the runtime's own lines start a line of their own. */
let stdoutRelay: OutputRelay | undefined;

/**
 * The runtime's start, on performance.now()'s clock, which starts with this process (performance.timeOrigin): when the
 * server listened, and when the code's first load ended, loaded or failed. The first answer to a call tells them, and
 * so does the answer to every call that came while the code first loaded, as each waited for that load; the first
 * call's REPORT tells their sum.
 */
const start: { listeningAt?: number; loadEndedAt?: number; told: boolean; reported: boolean } = { told: false, reported: false };

/** The start's times once its first load has ended: the process's start, its boot (to listening) and its load (from listening). */
function startTimes(): { startedAt: number; bootMs: number; loadMs: number } | undefined {
  if (start.listeningAt === undefined || start.loadEndedAt === undefined) return undefined;
  return { startedAt: Math.round(performance.timeOrigin), bootMs: start.listeningAt, loadMs: Math.max(0, start.loadEndedAt - start.listeningAt) };
}

/** As the headers write it, so that the log line and the answer agree. */
const twoDecimals = (ms: number): number => Number(ms.toFixed(2));

/** One of the runtime's own lines, after any line the user's output left open; the call running's log keeps it. */
function line(text: string): void {
  stdoutRelay?.endLine();
  console.log(text);
  current?.tail?.line(text);
}

/** This process's stream the worker's output on it is forwarded to: the call running's log keeps what it gets. */
function keptBy(stream: Stream): { write(text: string): unknown } {
  return {
    write: (text: string) => {
      current?.tail?.add(stream, text);
      return process[stream].write(text);
    },
  };
}

function log(fields: Record<string, unknown>): void {
  line(JSON.stringify({ time: new Date().toISOString(), ...fields }));
}

/** The runtime's peak resident memory since it started, all threads together, as Lambda's "Max Memory Used". */
function maxMemoryUsedMb(): number {
  return Math.max(1, Math.round(process.resourceUsage().maxRSS / 1024)); // maxRSS is in KiB
}

function send(res: http.ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
  if (res.writableEnded || res.destroyed) return; // the client gave up
  // While the runtime stops, each answer closes its connection, so that the caller's next call opens a new one, which
  // the Service gives a ready pod: on a connection kept alive, it would come here again.
  const closing = shuttingDown ? { connection: 'close' } : {};
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...closing, ...headers });
  res.end(body);
}

function sendJson(res: http.ServerResponse, status: number, value: unknown, headers?: Record<string, string>): void {
  send(res, status, JSON.stringify(value), headers);
}

/**
 * What every answer to a call the runtime took says: how long it waited inside the runtime; the first one, and that of
 * every call that came while the code first loaded, the start's times.
 */
function waitHeaders(inv: Invocation): Record<string, string> {
  const waitedMs = (inv.startedAt ?? performance.now()) - inv.arrivedAt;
  let times = startTimes();
  if (times && start.told && inv.arrivedAt >= start.loadEndedAt!) times = undefined;
  if (times) start.told = true;
  return {
    'x-ff-queued-ms': waitedMs.toFixed(2),
    ...(times ? { 'x-ff-started-at': String(times.startedAt), 'x-ff-boot-ms': times.bootMs.toFixed(2), 'x-ff-load-ms': times.loadMs.toFixed(2) } : {}),
  };
}

function invocationHeaders(inv: Invocation): Record<string, string> {
  return {
    ...waitHeaders(inv),
    'x-ff-request-id': inv.requestId,
    'x-ff-duration-ms': (inv.durationMs ?? 0).toFixed(2),
    'x-ff-max-memory-used-mb': String(maxMemoryUsedMb()),
    ...(inv.tail ? { 'x-ff-log-result': inv.tail.base64() } : {}),
  };
}

function respondError(inv: Invocation, status: number, error: FunctionError): void {
  sendJson(inv.res, status, error, { ...invocationHeaders(inv), 'x-ff-function-error': 'Unhandled' });
}

/**
 * The headers of an answer that gives the error of a load that failed, the call not run: the backend tells it from the
 * function's own error by the second, as a cold start that failed.
 */
const LOAD_FAILED = { 'x-ff-function-error': 'Unhandled', 'x-ff-load-failed': 'true' } as const;

/** A call refused before it ran, as the header says, so that the caller may send it to another instance: the backend does. */
function refuseNotRun(res: http.ServerResponse, headers: Record<string, string> = {}): void {
  sendJson(res, 503, { errorType: 'ServiceUnavailableException', errorMessage: 'Runtime is shutting down' }, { ...headers, 'x-ff-not-run': 'shutting-down' });
}

function startWorker(): void {
  const gen = ++generation;
  state = 'starting';
  initError = undefined;
  // The worker's output comes to this thread, which forwards it: only then can END follow a call's last line.
  const w = new Worker(path.join(__dirname, 'worker.js'), {
    workerData: workerConfig,
    resourceLimits: heapLimits,
    stdout: true,
    stderr: true,
  });
  worker = w;
  const relays = {
    stdout: new OutputRelay(keptBy('stdout'), (id) => gen === generation && onEndOfCall(id, 'stdout')),
    stderr: new OutputRelay(keptBy('stderr'), (id) => gen === generation && onEndOfCall(id, 'stderr')),
  };
  stdoutRelay = relays.stdout;
  for (const name of ['stdout', 'stderr'] as const) {
    const stream = w[name];
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => relays[name].write(chunk));
    stream.on('end', () => relays[name].flush());
  }
  w.on('message', (message: WorkerMessage) => gen === generation && onMessage(message));
  w.on('error', (err: NodeJS.ErrnoException) => {
    if (gen !== generation) return;
    onCrash(err.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'Runtime.OutOfMemory' : 'Runtime.ExitError', err.message);
  });
  w.on('exit', (code) => {
    if (gen === generation) onCrash('Runtime.ExitError', `Runtime exited with error: exit status ${code}`);
  });
  clearTimeout(initTimer);
  initTimer = setTimeout(() => {
    if (gen !== generation || state !== 'starting') return;
    generation++;
    void w.terminate();
    fail({ errorType: 'Sandbox.Timedout', errorMessage: `Init phase timed out after ${(initTimeoutMs / 1000).toFixed(2)} seconds` });
  }, initTimeoutMs);
}

function replaceWorker(): void {
  const old = worker;
  generation++;
  worker = undefined;
  void old?.terminate();
  if (shuttingDown) exitIfDrained(); // no new worker: that was the last call
  else startWorker();
}

/**
 * User code cannot be loaded: report it on /readyz and to every caller. If it
 * loaded before, the code is fine and this environment is not (a reload that
 * timed out at 0.1 CPU, for example). /readyz would stay 503 while /healthz
 * stays 200, so kubelet would never restart the container: exit instead.
 */
function fail(error: FunctionError): void {
  clearTimeout(initTimer);
  if (!everReady) start.loadEndedAt ??= performance.now();
  state = 'failed';
  initError = error;
  log({ level: 'error', msg: 'function initialization failed', ...error });
  const pending = current ? [current, ...queue] : [...queue];
  queue.length = 0;
  current = undefined;
  for (const inv of pending) {
    if (inv.timer) clearTimeout(inv.timer);
    if (inv.queueTimer) clearTimeout(inv.queueTimer);
    clearTimeout(inv.outputTimer);
    sendJson(inv.res, 500, error, { ...invocationHeaders(inv), ...LOAD_FAILED });
  }
  if (everReady) {
    log({ level: 'error', msg: 'function reload failed; exiting so the container restarts', ...error });
    server.close();
    setTimeout(() => process.exit(1), 200); // let the answers above reach their callers
  }
}

function onMessage(message: WorkerMessage): void {
  if (message.type === 'ready') {
    clearTimeout(initTimer);
    const first = !everReady;
    if (first) start.loadEndedAt = performance.now();
    state = 'ready';
    everReady = true;
    const times = first ? startTimes() : undefined;
    log({
      level: 'info',
      msg: 'function initialized',
      handler: workerConfig.handler,
      ...(times ? { startedAt: times.startedAt, bootMs: twoDecimals(times.bootMs), loadMs: twoDecimals(times.loadMs) } : {}),
      typescriptLoaded: message.typescriptLoaded,
      ...(message.typescriptLoaded ? { typescriptCacheTaken: message.typescriptCacheTaken } : {}),
    });
    // The calls that came during the load: their wait for their turn starts now.
    for (const waiting of queue) waiting.queueTimer ??= queueClock(waiting);
    dispatch();
  } else if (message.type === 'init_error') {
    fail({ errorType: message.errorType, errorMessage: message.errorMessage });
  } else if (current && current.id === message.id && !current.result) {
    // The handler has settled: no timeout from now on. END waits for the call's output, whose end the worker marks.
    const inv = current;
    clearTimeout(inv.timer);
    inv.endedAt = performance.now();
    inv.result = message;
    if (inv.outputEnded?.size === 2) settle(inv);
    else inv.outputTimer = setTimeout(() => settle(inv), OUTPUT_WAIT_MS);
  }
}

/** A worker stream's end-of-call marker: everything the call wrote to that stream is forwarded. */
function onEndOfCall(id: number, stream: 'stdout' | 'stderr'): void {
  const inv = current;
  if (!inv || inv.id !== id) return; // a marker that came after its call's wait ended
  (inv.outputEnded ??= new Set()).add(stream);
  if (inv.result && inv.outputEnded.size === 2) settle(inv);
}

/** Completes a call whose result came, and starts the next one. */
function settle(inv: Invocation): void {
  if (current !== inv) return;
  complete(inv);
  dispatch();
}

/** A call whose result came, once its output is in the log: its error line, END and REPORT, then its answer. */
function complete(inv: Invocation): void {
  const message = inv.result!;
  if (!message.ok && message.stackTrace) {
    // The handler threw: the same line as the Python runtime writes, before END.
    log({
      level: 'error',
      msg: 'function error',
      requestId: inv.requestId,
      traceId: inv.traceId,
      errorType: message.errorType,
      errorMessage: message.errorMessage,
      stackTrace: message.stackTrace,
    });
  }
  finish(inv);
  if (!message.ok) {
    respondError(inv, 500, { errorType: message.errorType, errorMessage: message.errorMessage });
  } else if (typeof message.body !== 'string') {
    // The worker never sends anything else; this keeps a bad message from crashing this thread.
    respondError(inv, 500, { errorType: 'Runtime.MarshalError', errorMessage: 'Unable to marshal response' });
  } else if (Buffer.byteLength(message.body) > MAX_PAYLOAD_BYTES) {
    respondError(inv, 500, {
      errorType: 'Function.ResponseSizeTooLarge',
      errorMessage: `Response payload size exceeded maximum allowed payload size (${MAX_PAYLOAD_BYTES} bytes)`,
    });
  } else {
    send(inv.res, 200, message.body, invocationHeaders(inv));
  }
}

function onCrash(errorType: string, errorMessage: string): void {
  if (state === 'failed') return;
  if (state === 'starting') {
    fail({ errorType, errorMessage }); // died while loading user code
    return;
  }
  let inv = current;
  if (inv?.result) {
    // The handler had returned, and its call keeps its answer: what crashed is work it left running.
    complete(inv);
    inv = undefined;
  }
  log({ level: 'error', msg: 'function worker crashed; restarting', errorType, errorMessage, requestId: inv?.requestId, traceId: inv?.traceId });
  if (inv) {
    finish(inv);
    respondError(inv, 500, { errorType, errorMessage });
  }
  replaceWorker();
}

function finish(inv: Invocation): void {
  if (inv.timer) clearTimeout(inv.timer);
  clearTimeout(inv.outputTimer);
  inv.durationMs = inv.startedAt === undefined ? 0 : (inv.endedAt ?? performance.now()) - inv.startedAt;
  // The first call to run reports the start too, as Lambda's first call after its init phase: the process's start to the code loaded.
  const init = start.reported ? undefined : startTimes();
  if (init) start.reported = true;
  line(`END RequestId: ${inv.requestId}`);
  line(
    `REPORT RequestId: ${inv.requestId}\tDuration: ${inv.durationMs.toFixed(2)} ms\t` +
      `Billed Duration: ${Math.ceil(inv.durationMs)} ms\tMemory Size: ${memoryLimitMb} MB\t` +
      `Max Memory Used: ${maxMemoryUsedMb()} MB` +
      (init ? `\tInit Duration: ${(init.bootMs + init.loadMs).toFixed(2)} ms` : ''),
  );
  // Its log ends with its REPORT: what comes after is no call's, or the next one's.
  if (current === inv) current = undefined;
}

function onTimeout(inv: Invocation): void {
  if (current !== inv) return;
  // Before END, as the Python runtime writes it: the log store tags a call's lines up to its REPORT.
  log({ level: 'error', msg: 'task timed out; restarting worker', requestId: inv.requestId, traceId: inv.traceId, timeoutMs });
  finish(inv);
  respondError(inv, 504, {
    errorType: 'Sandbox.Timedout',
    errorMessage: `Task timed out after ${(timeoutMs / 1000).toFixed(2)} seconds`,
  });
  replaceWorker();
}

function dispatch(): void {
  if (shuttingDown) {
    exitIfDrained(); // nothing starts any more: shutdown() refused the calls that waited
    return;
  }
  if (current || state !== 'ready' || !worker) return;
  let inv = queue.shift();
  while (inv && inv.res.destroyed) {
    clearTimeout(inv.queueTimer);
    inv = queue.shift(); // callers that gave up while queued
  }
  if (!inv) return;
  clearTimeout(inv.queueTimer);
  current = inv;
  inv.startedAt = performance.now();
  line(`START RequestId: ${inv.requestId} Version: ${workerConfig.functionVersion}`);
  const target = inv;
  inv.timer = setTimeout(() => onTimeout(target), timeoutMs);
  worker.postMessage({
    type: 'invoke',
    id: inv.id,
    requestId: inv.requestId,
    traceId: inv.traceId,
    event: inv.event,
    deadlineMs: Date.now() + timeoutMs,
    clientContext: inv.clientContext,
  });
}

function readBody(req: http.IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_PAYLOAD_BYTES) chunks.push(chunk);
      else if (size > 2 * MAX_PAYLOAD_BYTES) req.destroy(); // stop draining abusive uploads
    });
    req.on('end', () => resolve(size > MAX_PAYLOAD_BYTES ? null : Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** A header's one value: the first, when it came twice. */
const headerOf = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value);

/**
 * Lambda's ClientContext from X-FF-Client-Context: the base64 of a JSON object, as the caller sent it to Lambda's
 * Invoke, its padding optional as Lambda's; undefined without the header, null when it isn't one.
 */
function clientContextOf(header: string | undefined): Record<string, unknown> | undefined | null {
  if (header === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function flattenHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) flat[name] = Array.isArray(value) ? value.join(',') : value;
  }
  return flat;
}

async function acceptInvocation(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  const raw = await readBody(req);
  if (raw === null) {
    sendJson(res, 413, {
      errorType: 'RequestEntityTooLargeException',
      errorMessage: `Request must be smaller than ${MAX_PAYLOAD_BYTES} bytes`,
    });
    return;
  }
  let body: unknown = {};
  if (raw.length > 0) {
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      sendJson(res, 400, { errorType: 'InvalidRequestContentException', errorMessage: 'Could not parse request body into json' });
      return;
    }
  }
  const clientContext = clientContextOf(headerOf(req.headers['x-ff-client-context']));
  if (clientContext === null) {
    sendJson(res, 400, { errorType: 'InvalidRequestContentException', errorMessage: 'Client context must be a valid Base64-encoded JSON object.' });
    return;
  }
  if (state === 'failed' && initError) {
    sendJson(res, 500, initError, LOAD_FAILED);
    return;
  }
  if (shuttingDown) {
    refuseNotRun(res);
    return;
  }
  // One call running, or held for the load, and maxQueue waiting behind it.
  if (queue.length + (current ? 1 : 0) > maxQueue) {
    sendJson(res, 429, { errorType: 'TooManyRequestsException', errorMessage: 'Rate exceeded' });
    return;
  }
  const inv: Invocation = {
    id: nextId++,
    arrivedAt: performance.now(),
    requestId: headerOf(req.headers['x-ff-request-id']) || randomUUID(),
    traceId: traceIdOf(headerOf(req.headers['x-ff-trace-id'])),
    res,
    ...(headerOf(req.headers['x-ff-log-type']) === 'Tail' ? { tail: new LogTail() } : {}),
    ...(clientContext !== undefined ? { clientContext } : {}),
    event:
      eventFormat === 'wrapped'
        ? { body, headers: flattenHeaders(req.headers), method: req.method ?? 'POST', query: Object.fromEntries(url.searchParams), path: url.pathname }
        : body,
  };
  queue.push(inv);
  // A call that comes while the code loads is held for the load: its wait for its turn starts once the code has loaded.
  if (state === 'ready') inv.queueTimer = queueClock(inv);
  dispatch();
}

/** The wait for its turn a call is allowed: maxQueueWaitMs, from now. */
function queueClock(inv: Invocation): NodeJS.Timeout {
  return setTimeout(() => expireQueued(inv), maxQueueWaitMs);
}

/** A call that waited maxQueueWaitMs without the instance becoming free: 429, as on Lambda. */
function expireQueued(inv: Invocation): void {
  const index = queue.indexOf(inv);
  if (index === -1) return; // it started, or was answered
  queue.splice(index, 1);
  sendJson(
    inv.res,
    429,
    { errorType: 'TooManyRequestsException', errorMessage: `Rate exceeded: no instance was free within ${(maxQueueWaitMs / 1000).toFixed(2)} seconds` },
    waitHeaders(inv),
  );
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://runtime');
  if (req.method === 'GET' && url.pathname === '/healthz') {
    sendJson(res, 200, { status: 'ok' });
  } else if (req.method === 'GET' && url.pathname === '/readyz') {
    if (state === 'ready') sendJson(res, 200, { status: 'ready' });
    else sendJson(res, 503, initError ? { status: state, error: initError } : { status: state });
  } else if (req.method === 'POST' && url.pathname === '/invoke') {
    acceptInvocation(req, res, url).catch((err: Error) => {
      sendJson(res, 400, { errorType: 'InvalidRequestContentException', errorMessage: err.message });
    });
  } else {
    sendJson(res, 404, { errorType: 'ResourceNotFoundException', errorMessage: `No route for ${req.method} ${url.pathname}` });
  }
});

// An idle connection stays open longer than the clients that pool connections keep theirs: the cluster API's service
// proxy keeps its own 90 seconds and ignores the Keep-Alive hint. A runtime that closes first races the proxy's next
// call on that connection, which then fails as "error trying to reach service: EOF". Node.js's default is 5 seconds;
// shutdown() waits no longer than its own limit, so the longer wait never holds a pod.
server.keepAliveTimeout = 130_000;

/**
 * How long the backend keeps a connection to a function unused before it closes it (kubernetes.orchestrator.ts): a
 * runtime that stops waits as long for its callers to close their connections.
 */
const CALLER_IDLE_CLOSE_MS = 5_000;
/** The connections open to the server, which a runtime that stops leaves to their callers to close. */
const connections = new Set<net.Socket>();
server.on('connection', (socket: net.Socket) => {
  connections.add(socket);
  socket.once('close', () => {
    connections.delete(socket);
    exitIfDrained();
  });
});

/**
 * Kubernetes stops the runtime to replace or remove its pod. The call running is answered; every other one, waiting or
 * still to come, is refused as never run, and the backend sends it to another instance. Each answer closes its
 * connection, and the runtime closes no other: a call could be on its way on one, and would be lost. The callers close
 * them, the backend each one it leaves unused for CALLER_IDLE_CLOSE_MS. The runtime exits once nothing runs and no
 * connection is open, or when the time for both is up.
 */
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  log({ level: 'info', msg: 'shutting down; draining invocations', signal, inFlight: Number(Boolean(current)), queued: queue.length });
  for (const inv of queue.splice(0)) {
    clearTimeout(inv.queueTimer);
    refuseNotRun(inv.res, waitHeaders(inv));
  }
  // net.Server's close, which stops accepting connections: http.Server's would also close those that are idle.
  net.Server.prototype.close.call(server);
  setTimeout(() => process.exit(0), Math.max(timeoutMs, CALLER_IDLE_CLOSE_MS) + 1_000).unref();
  exitIfDrained();
}

/** While stopping: exits once nothing runs and every connection is closed. */
function exitIfDrained(): void {
  if (shuttingDown && !current && queue.length === 0 && connections.size === 0) process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// The server listens, then the worker loads the code: the start's boot ends where its load begins.
server.listen(port, () => {
  start.listeningAt = performance.now();
  log({
    level: 'info',
    msg: 'runtime listening',
    port,
    timeoutMs,
    maxQueueWaitMs,
    memoryLimitMb,
    heapLimitMb: heapLimits.maxOldGenerationSizeMb + heapLimits.maxYoungGenerationSizeMb,
    handler: workerConfig.handler,
    protocol: 4,
    eventFormat,
  });
  startWorker();
});
