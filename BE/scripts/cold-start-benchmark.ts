/**
 * The cold start benchmark: how long a call to a function at zero waits, stage by stage, as the backend's own
 * Kubernetes driver serves it, with the ff-controller token. Each function is deployed, then for each call scaled to
 * zero (a version's objects removed, for a version's first call), and called through the driver's invoke. The stages
 * (src/orchestrator/kubernetes/cold-start-stages.ts) come from what the call saw, on this machine's clock: the call's
 * arrival; the driver's write that asked for the pod, which a wrapper of its Kubernetes client notes; the container's
 * start, its listening and its code loaded, as a runtime of protocol 4 tells them in its "function initialized" line,
 * to the millisecond (before it, the container's start as Kubernetes gives it, in whole seconds, and the runtime's lines
 * "runtime listening" and "function initialized" as the node stamped them); and the call's START line, as the node
 * stamped it. Then one warm call, for the floor.
 *
 * Each function's code reaches its pods as an image (ADR 0003), pushed to the development registry as the cluster's
 * suites push one; the packaged cases' zips are made by ff package, which hack/k8s/cold-start-benchmark.sh runs. It
 * prints a table per cell (a case, a size, a sandbox, $LATEST or a version), each stage's median and slowest, and its
 * 95th percentile from twenty calls on; and writes them, with the machine, the commit and the images, as JSON and
 * Markdown into --out. It deletes what it made. Run it through hack/k8s/cold-start-benchmark.sh, which sets the
 * cluster and the registry up; K8S_RUNTIME_IMAGE_NODEJS and K8S_RUNTIME_IMAGE_PYTHON measure other images.
 *   hack/k8s/cold-start-benchmark.sh [--case inline-ts,inline-python|all] [--memory 128,512,1024]
 *     [--sandbox gvisor,none] [--target latest,version] [--calls 5] [--at-once 1] [--out hack/.cold-start]
 *     [--start-cpu 0,1000] [--cpu 100m,250m,500m,1,2] [--view on|off] [--early-call on|off]
 * --start-cpu starts each pod at that CPU, in millicores, and lowers it in place to its size's once its code has loaded
 * or 10 s after its container started, as the backend does (K8S_START_CPU_MILLICORES): 1000 by default, as the
 * backend's; 0 makes each pod at its size's CPU throughout, as before; each value a cell of its own.
 * --cpu sets $LATEST's pods to each CPU given, its request and its limit, in place of its size's share, for the curve of
 * a start's time by CPU; the size's memory stays, and its cells start at that CPU, not --start-cpu's.
 * --package <zip>:<nodejs|python>:<handler>[,...] times a zip of your own, a case named after its file; alone unless
 * --case is given too.
 * The driver's waits follow a view of the pods, as the backend's do; --view off times them as they were before it, a
 * read of the Deployment each second. A cold start's call goes to its pod as soon as the view shows the pod's address
 * and its runtime holds a call for its load (protocol 4), as the backend's does; --early-call off sends it once a pod is
 * ready, as before. The CPU a pod starts with is lowered as the view tells of the pod: with --view off, none is boosted.
 * With --api, through an FF's API instead (scripts/cold-start-api.ts): one inline case, its calls' whole wait, a cell
 * for each size and target; --at-once calls that many functions from zero together.
 *   hack/k8s/cold-start-benchmark.sh --api https://api.example --key-file <file> [--case inline-ts] [--calls 20]
 *     [--memory 128,512] [--target latest,version] [--at-once 1] [--idle-wait 150]
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { Logger } from '@nestjs/common';
import { describeError } from '../src/common/describe-error';
import { API_HEADER, ApiCall, apiRow, apiSummary, codeOfThisRun, measureThroughApi } from './cold-start-api';
import { EventFormat, Runtime } from '../src/functions/entities/function.entity';
import { inlineCodeImage, pushToDevRegistry } from '../src/functions/test-fixtures';
import { initMsOf } from '../src/orchestrator/orchestrator.errors';
import { FunctionWorkload, TenantLimits } from '../src/orchestrator/orchestrator.types';
import { ColdStartMoments, ColdStartStages, STAGES, Summary, startMoments, stagesOf, summarize } from '../src/orchestrator/kubernetes/cold-start-stages';
import { KubeApi, KubeClient, KubeResponse, RequestOptions, paths } from '../src/orchestrator/kubernetes/kube-client';
import { KubernetesOrchestrator } from '../src/orchestrator/kubernetes/kubernetes.orchestrator';
import { KubernetesSettings } from '../src/orchestrator/kubernetes/kubernetes.settings';
import { PodView, PodWatch } from '../src/orchestrator/kubernetes/pod-view';
import { StartCpu } from '../src/orchestrator/kubernetes/start-cpu';
import { LABELS, accountNamespace, isVersionLabelled, workloadResourceName } from '../src/orchestrator/kubernetes/naming';

const REPO = path.resolve(__dirname, '../..');
/** Where the benchmark was started from, which its script leaves for BE/: the folder its paths are relative to. */
const CALLER = process.env.FF_CALLER_DIR ?? process.cwd();

/** The functions measured: as the console makes one in each runtime, and as zips, with and without a library. */
const CASES = {
  'inline-ts': {
    runtime: Runtime.NODEJS,
    handler: 'function.handler',
    inline: `export async function handler(event: { name?: string }) {
  return { message: 'Hello ' + (event.name ?? 'world') };
}`,
  },
  'zip-js': { runtime: Runtime.NODEJS, handler: 'index.handler', inline: undefined },
  'zip-js-s3': { runtime: Runtime.NODEJS, handler: 'index.handler', inline: undefined },
  'inline-python': {
    runtime: Runtime.PYTHON,
    handler: 'function.handler',
    inline: 'def handler(event, context):\n    return {"message": "Hello " + event.get("name", "world")}\n',
  },
  'zip-python-boto3': { runtime: Runtime.PYTHON, handler: 'app.handler', inline: undefined },
} as const;
type CaseName = keyof typeof CASES;

/** A case as it runs: its name, its runtime and handler, and its code, inline or a zip's file. */
interface Case {
  name: string;
  runtime: Runtime;
  handler: string;
  inline?: string;
  zip?: string;
}
const TARGETS = ['latest', 'version'] as const;
/** How long after its container started a pod still loading keeps the CPU it started with: the backend's default. */
const START_CPU_SECONDS = 10;
type Target = (typeof TARGETS)[number];

interface Options {
  cases: CaseName[];
  /** Zips of the caller's own, given by --package. */
  ownPackages: Case[];
  memories: number[];
  /** CPUs to set the pods to, in Kubernetes' quantities; none for the size's own. */
  cpus: string[];
  /** The CPUs pods start with, in millicores, lowered to their size's once started; 0 for none. */
  startCpus: number[];
  /** RuntimeClass names; '' for none. */
  sandboxes: string[];
  targets: Target[];
  calls: number;
  atOnce: number;
  packages: string;
  out: string;
  /** Through an FF's API, its address; with the key's file or a development account. */
  api?: string;
  keyFile?: string;
  devAccount?: string;
  idleWaitSeconds: number;
  /** Whether the driver's waits follow a view of the pods, as the backend's do. */
  view: boolean;
  /** Whether a cold start's call goes to its pod as it starts, as the backend's does (K8S_EARLY_CALL); it needs the view. */
  earlyCall: boolean;
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    cases: ['inline-ts', 'inline-python'],
    ownPackages: [],
    memories: [128],
    cpus: [],
    startCpus: [1000],
    sandboxes: ['gvisor'],
    targets: ['latest'],
    calls: 5,
    atOnce: 1,
    packages: path.join(REPO, 'hack/.cold-start/packages'),
    out: path.join(REPO, 'hack/.cold-start'),
    idleWaitSeconds: 150,
    view: true,
    earlyCall: true,
  };
  const list = (value: string) => value.split(',').filter((item) => item !== '');
  const bad = (name: string, value: string) => new Error(`Unknown or bad argument ${name} ${value}: see the usage at the top of scripts/cold-start-benchmark.ts`);
  let casesGiven = false;
  for (let i = 0; i < args.length; i += 2) {
    const [name, value] = [args[i], args[i + 1] ?? ''];
    if (name === '--case') {
      const cases = value === 'all' ? (Object.keys(CASES) as CaseName[]) : list(value);
      if (cases.length === 0 || !cases.every((item) => item in CASES)) throw bad(name, value);
      options.cases = cases as CaseName[];
      casesGiven = true;
    } else if (name === '--package') {
      for (const item of list(value)) {
        const [file, runtime, handler] = item.split(':');
        if (!file?.endsWith('.zip') || (runtime !== 'nodejs' && runtime !== 'python') || !handler) throw bad(name, item);
        const zip = path.resolve(CALLER, file);
        options.ownPackages.push({ name: path.basename(zip, '.zip'), runtime: runtime === 'nodejs' ? Runtime.NODEJS : Runtime.PYTHON, handler, zip });
      }
    } else if (name === '--memory') {
      const memories = list(value).map(Number);
      if (memories.length === 0 || !memories.every((mb) => Number.isInteger(mb) && mb >= 128 && mb <= 10_240)) throw bad(name, value);
      options.memories = memories;
    } else if (name === '--cpu') {
      options.cpus = list(value);
      if (options.cpus.length === 0 || !options.cpus.every((cpu) => /^(\d+m|\d+(\.\d+)?)$/.test(cpu))) throw bad(name, value);
    } else if (name === '--start-cpu') {
      options.startCpus = list(value).map(Number);
      if (options.startCpus.length === 0 || !options.startCpus.every((m) => Number.isInteger(m) && m >= 0 && m <= 4000)) throw bad(name, value);
    } else if (name === '--sandbox') {
      options.sandboxes = list(value).map((item) => (item === 'none' ? '' : item));
      if (options.sandboxes.length === 0) throw bad(name, value);
    } else if (name === '--target') {
      const targets = list(value);
      if (targets.length === 0 || !targets.every((item) => (TARGETS as readonly string[]).includes(item))) throw bad(name, value);
      options.targets = targets as Target[];
    } else if (name === '--calls' && Number.isInteger(Number(value)) && Number(value) >= 1) options.calls = Number(value);
    else if (name === '--at-once' && Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 6) options.atOnce = Number(value);
    else if (name === '--packages' && value) options.packages = path.resolve(CALLER, value);
    else if (name === '--out' && value) options.out = path.resolve(CALLER, value);
    else if (name === '--api' && /^https?:\/\//.test(value)) options.api = value;
    else if (name === '--key-file' && value) options.keyFile = path.resolve(CALLER, value);
    else if (name === '--dev-account' && value) options.devAccount = value;
    else if (name === '--idle-wait' && Number.isInteger(Number(value)) && Number(value) >= 0) options.idleWaitSeconds = Number(value);
    else if (name === '--view' && (value === 'on' || value === 'off')) options.view = value === 'on';
    else if (name === '--early-call' && (value === 'on' || value === 'off')) options.earlyCall = value === 'on';
    else throw bad(name, value);
  }
  if (options.ownPackages.length > 0 && !casesGiven) options.cases = [];
  // The boost ends as the view tells of each pod: without it, a pod would keep the CPU it started with.
  if (!options.view) options.startCpus = [0];
  if (options.cpus.length > 0 && options.targets.includes('version')) {
    throw new Error("--cpu sets $LATEST's pods: a version's are made again at each of its first calls");
  }
  if (options.api && (options.cases.length !== 1 || options.ownPackages.length > 0 || CASES[options.cases[0]].inline === undefined)) {
    throw new Error('--api measures one inline case at a time: --case inline-ts or --case inline-python');
  }
  if (options.api && (options.cpus.length > 0 || options.sandboxes.join() !== 'gvisor' || options.startCpus.join() !== '1000' || !options.view || !options.earlyCall)) {
    throw new Error("--api measures the FF as it runs: --cpu, --sandbox, --start-cpu, --view and --early-call are its settings, not the benchmark's");
  }
  return options;
}

/** The cases a run times: the named ones, a packaged one's zip made by the script, then the caller's own. */
function casesOf(options: Options): Case[] {
  const named = options.cases.map((name): Case => {
    const spec = CASES[name];
    return { name, runtime: spec.runtime, handler: spec.handler, ...(spec.inline ? { inline: spec.inline } : { zip: path.join(options.packages, `${name}.zip`) }) };
  });
  return [...named, ...options.ownPackages];
}

/** The driver's Kubernetes client, noting when each write to a Deployment was answered: when its pod was asked for. */
class NotingApi implements KubeApi {
  private readonly writes: Array<{ path: string; at: number }> = [];

  constructor(private readonly api: KubeApi) {}

  /** The last write to the workload's Deployment answered at or after `since`. */
  podAskedAt(ns: string, name: string, since: number): number | undefined {
    const target = paths.apps(ns, 'deployments', name);
    return this.writes.filter((write) => write.path === target && write.at >= since).at(-1)?.at;
  }

  private noted<T>(target: string, write: Promise<T>): Promise<T> {
    return write.then((result) => {
      this.writes.push({ path: target.split('?')[0], at: Date.now() });
      return result;
    });
  }

  request(method: string, target: string, options?: RequestOptions): Promise<KubeResponse> {
    return this.api.request(method, target, options);
  }
  apply<T>(target: string, manifest: object): Promise<T> {
    return this.noted(target, this.api.apply<T>(target, manifest));
  }
  get<T>(target: string): Promise<T | null> {
    return this.api.get<T>(target);
  }
  delete(target: string): Promise<boolean> {
    return this.api.delete(target);
  }
  deleteCollection(target: string, labelSelector: string): Promise<void> {
    return this.api.deleteCollection(target, labelSelector);
  }
  scaleDeployment(namespace: string, name: string, replicas: number): Promise<void> {
    return this.noted(paths.apps(namespace, 'deployments', name), this.api.scaleDeployment(namespace, name, replicas));
  }
  mergePatch(target: string, patch: object): Promise<void> {
    return this.noted(target, this.api.mergePatch(target, patch));
  }
  resizeCpu(namespace: string, pod: string, container: string, limit: string): Promise<void> {
    return this.api.resizeCpu(namespace, pod, container, limit);
  }
  list<T>(target: string, labelSelector: string): Promise<T[]> {
    return this.api.list<T>(target, labelSelector);
  }
  stream(target: string, signal: AbortSignal): Promise<{ status: number; body: Readable }> {
    return this.api.stream(target, signal);
  }
}

interface Pod {
  metadata: { name: string; creationTimestamp: string; labels?: Record<string, string> };
  status?: { containerStatuses?: Array<{ state?: { running?: { startedAt: string } } }> };
}

/** One cold call: its stages, what its caller waited, the driver's init_ms, and a warm call's time after it. */
interface Call {
  case: string;
  memory: number;
  sandbox: string;
  target: Target;
  cpu?: string;
  startCpu: number;
  call: number;
  stages: ColdStartStages;
  waitedMs: number;
  initMs?: number;
  warmMs?: number;
  error?: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, check: () => Promise<boolean>, timeoutMs = 180_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`${what}: not within ${timeoutMs / 1000} s`);
    await sleep(250);
  }
}

/** The workload's pods: a version's by its label, $LATEST's those without one. */
async function podsOf(api: KubeApi, ns: string, fn: FunctionWorkload): Promise<Pod[]> {
  if (fn.version !== undefined) return api.list<Pod>(paths.core(ns, 'pods'), `${LABELS.functionId}=${fn.id},${LABELS.version}=${fn.version}`);
  return (await api.list<Pod>(paths.core(ns, 'pods'), `${LABELS.functionId}=${fn.id}`)).filter((pod) => !isVersionLabelled(pod.metadata.labels));
}

/** A line's time as the node stamped it (RFC 3339 with nanoseconds), in milliseconds. */
function stampOf(line: string): number {
  const stamp = /^(\S+?)(\.\d{1,3})?\d*(Z|[+-]\d\d:\d\d) /.exec(line);
  return stamp ? Date.parse(`${stamp[1]}${stamp[2] ?? ''}${stamp[3]}`) : Number.NaN;
}

/** The moments the pod saw: its container's start, and when its runtime wrote each of the three lines. */
async function podMoments(api: KubeApi, ns: string, fn: FunctionWorkload, since: number, requestId: string): Promise<Partial<ColdStartMoments>> {
  // Kubernetes gives a pod's creation in whole seconds: one made in the second of the call counts as the call's.
  const pod = (await podsOf(api, ns, fn))
    .filter((candidate) => Date.parse(candidate.metadata.creationTimestamp) >= Math.floor(since / 1000) * 1000)
    .sort((a, b) => Date.parse(b.metadata.creationTimestamp) - Date.parse(a.metadata.creationTimestamp))[0];
  if (!pod) return {};
  const startedAt = pod.status?.containerStatuses?.[0]?.state?.running?.startedAt;
  const lines = (): string[] =>
    // The pod's log needs more than the backend may read: the benchmark reads it as the cluster's admin.
    execFileSync('kubectl', ['-n', ns, 'logs', pod.metadata.name, '--timestamps'], { encoding: 'utf8' }).split('\n');
  const find = (log: string[], test: (content: string) => boolean) => {
    const found = log.find((line) => test(line.slice(line.indexOf(' ') + 1)));
    return found === undefined ? undefined : stampOf(found);
  };
  const entry = (content: string): { msg?: unknown; startedAt?: unknown; bootMs?: unknown; loadMs?: unknown } | undefined => {
    try {
      return (JSON.parse(content) as { msg?: unknown } | null) ?? undefined;
    } catch {
      return undefined; // a line of the function's own
    }
  };
  const message = (text: string) => (content: string) => entry(content)?.msg === text;
  let log = lines();
  // The START line reaches the node's log a moment after the call is given: once more, half a second on.
  if (find(log, (content) => content.startsWith(`START RequestId: ${requestId} `)) === undefined) {
    await sleep(500);
    log = lines();
  }
  // Since protocol 4 the runtime says its start itself, in its "function initialized" line.
  const initialized = log.map((line) => entry(line.slice(line.indexOf(' ') + 1))).find((content) => content?.msg === 'function initialized');
  const { startedAt: processStart, bootMs, loadMs } = initialized ?? {};
  const told = typeof processStart === 'number' && typeof bootMs === 'number' && typeof loadMs === 'number' ? startMoments({ startedAt: processStart, bootMs, loadMs }) : {};
  return {
    containerStarted: startedAt ? Date.parse(startedAt) : undefined,
    listening: find(log, message('runtime listening')),
    loaded: find(log, message('function initialized')),
    ...told,
    given: find(log, (content) => content.startsWith(`START RequestId: ${requestId} `)),
  };
}

/**
 * Brings a workload to zero: $LATEST scaled down, a version's objects removed; waits until none of its pods is left,
 * and its Deployment, if it has one, counts none ready, as the driver reads it before a call.
 */
async function toZero(orchestrator: KubernetesOrchestrator, api: KubeApi, ns: string, fn: FunctionWorkload): Promise<void> {
  if (fn.version === undefined) await orchestrator.scale(fn, 0);
  else await orchestrator.removeVersion({ id: fn.id, accountId: fn.accountId, version: fn.version });
  await until(`${workloadResourceName(fn)} at zero`, async () => {
    if ((await podsOf(api, ns, fn)).length > 0) return false;
    const deployment = await api.get<{ spec?: { replicas?: number }; status?: { readyReplicas?: number } }>(paths.apps(ns, 'deployments', workloadResourceName(fn)));
    return deployment === null || ((deployment.spec?.replicas ?? 0) === 0 && (deployment.status?.readyReplicas ?? 0) === 0);
  });
}

interface Cell {
  case: string;
  memory: number;
  /** The CPU its pods were set to, else its size's own. */
  cpu?: string;
  /** The CPU, in millicores, its pods start with, lowered to their size's once started; 0 for none. */
  startCpu: number;
  sandbox: string;
  target: Target;
}

async function measure(cell: Cell, spec: Case, options: Options, settings: KubernetesSettings, client: KubeClient, accountId: string, codeImage: string, view?: PodWatch): Promise<Call[]> {
  const api = new NotingApi(client);
  const orchestrator = new KubernetesOrchestrator(
    { ...settings, runtimeClass: cell.sandbox, startCpu: { millicores: cell.startCpu, seconds: START_CPU_SECONDS } },
    api,
    { view },
  );
  const ns = accountNamespace(settings.namespacePrefix, accountId);
  const tenant: TenantLimits = { quota: { pods: 10, cpu: '8', memory: '8Gi' }, internetEgress: false };
  const latest: FunctionWorkload[] = Array.from({ length: options.atOnce }, (_, i) => ({
    id: randomUUID(),
    name: `cold-start-${cell.case}-${i}`,
    accountId,
    runtime: spec.runtime,
    code: spec.inline ?? '',
    codeImage,
    handler: spec.handler,
    memory: cell.memory,
    timeout: 10,
    minInstances: 0,
    maxInstances: 1,
    eventFormat: EventFormat.LAMBDA,
  }));
  // A version is $LATEST as it was published: its own pods, made at its first call.
  const workloads = cell.target === 'latest' ? latest : latest.map((fn) => ({ ...fn, version: 1, lastVersion: 1 }));
  const calls: Call[] = [];
  try {
    await Promise.all(
      latest.map(async (fn) => {
        await orchestrator.deploy(fn, tenant);
        try {
          await orchestrator.waitUntilReady(fn, 180_000);
        } catch (failure) {
          // Code that can't load at this size fails each cold call the same way: those failures are the measure.
          console.log(`${fn.name} did not become ready (${describeError(failure)}): its cold calls are timed as they fail`);
        }
        // Another CPU than the size's: the template's request and limit replaced, its pods rolled out on them.
        if (cell.cpu) {
          const resources = { requests: { cpu: cell.cpu, memory: `${cell.memory}Mi` }, limits: { cpu: cell.cpu, memory: `${cell.memory}Mi` } };
          const patched = await client.request('PATCH', paths.apps(ns, 'deployments', workloadResourceName(fn)), {
            body: JSON.stringify([{ op: 'replace', path: '/spec/template/spec/containers/0/resources', value: resources }]),
            contentType: 'application/json-patch+json',
          });
          if (patched.status !== 200) throw new Error(`setting ${fn.name}'s CPU to ${cell.cpu}: ${patched.status} ${patched.body.slice(0, 300)}`);
          await orchestrator.waitUntilReady(fn, 180_000);
        }
        // The version's calls start it from nothing: $LATEST is labelled as a publish labels it, then left at zero, out
        // of their way. The backend's start of a version also reads its record and checks its image in the registry,
        // which this mode doesn't do: the API mode does.
        if (cell.target === 'version') {
          await orchestrator.labelLatest(fn);
          await toZero(orchestrator, api, ns, fn);
        }
      }),
    );
    for (let call = 1; call <= options.calls; call++) {
      await Promise.all(workloads.map((fn) => toZero(orchestrator, api, ns, fn)));
      const results = await Promise.all(
        workloads.map(async (fn): Promise<Call> => {
          const requestId = randomUUID();
          const arrived = Date.now();
          let initMs: number | undefined;
          let error: string | undefined;
          try {
            const start = fn.version === undefined ? undefined : () => Promise.resolve(fn);
            initMs = (await orchestrator.invoke({ ...fn, ...(fn.version !== undefined ? { codeImage: undefined } : {}) }, { name: 'benchmark' }, { requestId, start })).initMs;
          } catch (failure) {
            error = describeError(failure);
            initMs = initMsOf(failure);
          }
          const waitedMs = Date.now() - arrived;
          const moments: ColdStartMoments = {
            arrived,
            podAsked: api.podAskedAt(ns, workloadResourceName(fn), arrived),
            ...(await podMoments(client, ns, fn, arrived, requestId)),
          };
          let warmMs: number | undefined;
          if (!error) {
            const warm = Date.now();
            await orchestrator.invoke(fn, { name: 'benchmark' });
            warmMs = Date.now() - warm;
          }
          return { ...cell, call, stages: stagesOf(moments), waitedMs, initMs, warmMs, ...(error ? { error } : {}) };
        }),
      );
      for (const result of results) {
        calls.push(result);
        console.log(row(result));
      }
    }
  } finally {
    for (const fn of latest) await orchestrator.remove(fn, cell.target === 'version' ? [1] : []).catch(() => undefined);
  }
  return calls;
}

const COLUMNS = [...STAGES, 'total', 'waited', 'init_ms', 'warm'] as const;
const ms = (value: number | undefined) => (value === undefined ? '?' : String(Math.round(value)));

function row(call: Call): string {
  const values = [...STAGES.map((stage) => call.stages[stage]), call.stages.total, call.waitedMs, call.initMs, call.warmMs];
  return `| ${call.call} | ${values.map(ms).join(' | ')} |${call.error ? ` ${call.error.replace(/\|/g, '/')}` : ''}`;
}

function cellTitle(cell: Cell): string {
  return `${cell.case}, ${cell.memory} MB${cell.cpu ? ` at ${cell.cpu} CPU` : ''}${cell.startCpu ? `, starting at ${cell.startCpu}m CPU` : ''}, ${cell.sandbox ? `RuntimeClass ${cell.sandbox}` : 'no sandbox'}, ${cell.target === 'latest' ? '$LATEST from zero' : "a version's first call"}`;
}

function summaries(calls: Call[]): Record<(typeof COLUMNS)[number], Summary> {
  const ok = calls.filter((call) => !call.error);
  const of = (pick: (call: Call) => number | undefined) => summarize(ok.map(pick));
  return {
    ...(Object.fromEntries(STAGES.map((stage) => [stage, of((call) => call.stages[stage])])) as Record<(typeof STAGES)[number], Summary>),
    total: of((call) => call.stages.total),
    waited: of((call) => call.waitedMs),
    init_ms: of((call) => call.initMs),
    warm: of((call) => call.warmMs),
  };
}

function summaryRows(summary: Record<(typeof COLUMNS)[number], Summary>): string[] {
  if (summary.waited.count === 0) return [`| every call failed |${' |'.repeat(COLUMNS.length)}`];
  const line = (label: string, pick: (s: Summary) => number | undefined) => `| ${label} | ${COLUMNS.map((column) => ms(pick(summary[column]))).join(' | ')} |`;
  return [line('median', (s) => s.median), line('slowest', (s) => s.slowest), ...(summary.total.p95 !== undefined ? [line('95th percentile', (s) => s.p95)] : [])];
}

const HEADER = [`| call | ${COLUMNS.join(' | ')} |`, `|${' --- |'.repeat(COLUMNS.length + 1)}`];

function gitCommit(): string {
  try {
    const commit = execFileSync('git', ['-C', REPO, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['-C', REPO, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).trim() !== '';
    return dirty ? `${commit}, with changes` : commit;
  } catch {
    return 'unknown';
  }
}

/** A zip's image, pushed to the development registry, its code's SHA-256 as the backend keeps it. */
function zipImage(accountId: string, file: string): Promise<string> {
  const zip = readFileSync(file);
  return pushToDevRegistry(accountId, { zip, codeSha256: createHash('sha256').update(zip).digest('base64') });
}

function write(out: string, date: string, record: object, markdown: string[]): void {
  mkdirSync(out, { recursive: true });
  const base = path.join(out, `cold-start-${date.replace(/[:.]/g, '-')}`);
  writeFileSync(`${base}.json`, JSON.stringify(record, null, 2) + '\n');
  writeFileSync(`${base}.md`, markdown.join('\n'));
  console.log(`\nwritten: ${base}.json and .md`);
}

/**
 * Through an FF's API: one inline case, a cell for each size and target, each call's whole wait and a warm call's,
 * beside whether each was cold.
 */
async function mainThroughApi(options: Options & { api: string }): Promise<void> {
  const name = options.cases[0];
  const spec = CASES[name];
  const date = new Date().toISOString();
  // The address's host alone: a path or a query could hold what isn't to be published.
  const meta = { date, commit: gitCommit(), api: new URL(options.api).host, case: name, calls: options.calls, atOnce: options.atOnce, precision: "milliseconds on this machine's clock, from the request's start to its answer" };
  console.log(`Cold starts through ${meta.api}, ${date}, ${name}, ${options.calls} call(s) a cell, ${options.atOnce} at once. Milliseconds.`);
  const runtime = spec.runtime === Runtime.NODEJS ? 'nodejs' : 'python';
  const cells: Array<{ memory: number; target: Target; calls: ApiCall[] }> = [];
  const markdown = [`# Cold starts through ${meta.api}, ${date}`, '', `${name}, commit ${meta.commit}; ${options.calls} call(s) a cell, ${options.atOnce} at once. ${meta.precision}.`, ''];
  for (const memory of options.memories) {
    for (const target of options.targets) {
      const title = `${name}, ${memory} MB, ${target === 'latest' ? '$LATEST from zero' : "a version's first call"}`;
      console.log(`\n${title}`);
      const calls = await measureThroughApi(
        { api: options.api, keyFile: options.keyFile, devAccount: options.devAccount, runtime, code: codeOfThisRun(spec.inline ?? '', runtime, date), calls: options.calls, idleWaitSeconds: options.idleWaitSeconds, memory, target, atOnce: options.atOnce },
        (line) => console.log(line),
      );
      const { waited, warm } = apiSummary(calls);
      const summary = [
        `| median | ${waited.median ?? '?'} | ${warm.median ?? '?'} | ${waited.count} of ${calls.length} |`,
        `| slowest | ${waited.slowest ?? '?'} | ${warm.slowest ?? '?'} | |`,
        ...(waited.p95 !== undefined ? [`| 95th percentile | ${waited.p95} | ${warm.p95 ?? '?'} | |`] : []),
      ];
      console.log(`${API_HEADER.join('\n')}\n${summary.join('\n')}`);
      cells.push({ memory, target, calls });
      markdown.push(`## ${title}`, '', ...API_HEADER, ...calls.map(apiRow), ...summary, '');
    }
  }
  write(options.out, date, { meta, cells }, markdown);
  // Written down first, with the cold calls' figures: the run then fails, as a call failed.
  const calls = cells.flatMap((cell) => cell.calls);
  const uncounted = calls.filter((call) => call.error || !call.cold);
  if (uncounted.length > 0) throw new Error(`${uncounted.length} of ${calls.length} call(s) failed or weren't cold: ${uncounted[0].error ?? 'its cold start not counted'}`);
  const warmFailed = calls.filter((call) => call.warmError);
  if (warmFailed.length > 0) throw new Error(`${warmFailed.length} of ${calls.length} warm call(s) failed: ${warmFailed[0].warmError}`);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.api) return mainThroughApi({ ...options, api: options.api });
  // The driver says each cold start in its log; the tables say more.
  Logger.overrideLogger(['error', 'warn']);
  const kubeDir = path.join(REPO, 'hack/.kube');
  const settings: KubernetesSettings = {
    apiUrl: process.env.K8S_API_URL ?? 'https://127.0.0.1:6550',
    tokenFile: process.env.K8S_TOKEN_FILE ?? path.join(kubeDir, 'ff-controller.token'),
    caFile: process.env.K8S_CA_FILE ?? path.join(kubeDir, 'ca.crt'),
    invokeMode: 'proxy',
    namespacePrefix: 'ff-t-',
    // Another image can be measured against the current one, as the backend would be set.
    runtimeImages: {
      nodejs: process.env.K8S_RUNTIME_IMAGE_NODEJS ?? 'ff-runtime-nodejs:24-v4',
      python: process.env.K8S_RUNTIME_IMAGE_PYTHON ?? 'ff-runtime-python:3.13-v4',
    },
    imagePullPolicy: 'IfNotPresent',
    runtimeClass: '',
    readyTimeoutSeconds: 120,
    earlyCall: options.earlyCall,
    // Each cell's own, as it says.
    startCpu: { millicores: 0, seconds: START_CPU_SECONDS },
    egressInternet: false,
    ingressAllowCidrs: [],
    logStoreDeleteKeyFile: '/nonexistent',
    // The benchmark's functions reach no service of the platform.
    platformEgress: [],
    dataDbCa: '',
  };
  const cases = casesOf(options);
  for (const { zip } of cases) {
    if (zip && !existsSync(zip)) throw new Error(`${zip} is missing: hack/k8s/cold-start-benchmark.sh makes the packaged cases' with ff package`);
  }
  const client = new KubeClient({ server: settings.apiUrl, tokenFile: settings.tokenFile, caFile: settings.caFile });
  const kubernetes = (await client.get<{ gitVersion?: string }>('/version'))?.gitVersion ?? 'unknown';
  const meta = {
    date: new Date().toISOString(),
    commit: gitCommit(),
    machine: `${os.cpus().length} × ${os.cpus()[0]?.model ?? 'unknown CPU'}, ${Math.round(os.totalmem() / 2 ** 30)} GiB, Linux ${os.release()}`,
    kubernetes,
    images: settings.runtimeImages,
    calls: options.calls,
    atOnce: options.atOnce,
    precision:
      "milliseconds on this machine's clock; the container's start too where the runtime tells it (protocol 4), else as Kubernetes gives it, in whole seconds, and placed and booted then share up to a second between them",
    waits: `${options.view ? "on a view of the pods, as the backend's" : 'a read of the Deployment each second'}, ${options.view && options.earlyCall ? 'the call sent to its pod as it starts' : 'the call sent once a pod is ready'}`,
  };
  console.log(`Cold starts, ${meta.date}, commit ${meta.commit}, ${meta.machine}, Kubernetes ${kubernetes}; ${options.calls} call(s), ${options.atOnce} at once; the driver's waits ${meta.waits}. Milliseconds.`);
  const accountId = `cold-start-${randomUUID()}`;
  const ns = accountNamespace(settings.namespacePrefix, accountId);
  const all: Call[] = [];
  const markdown: string[] = [`# Cold starts, ${meta.date}`, '', `Commit ${meta.commit}; ${meta.machine}; Kubernetes ${kubernetes}; images ${Object.values(settings.runtimeImages).join(', ')}; ${options.calls} call(s) a cell, ${options.atOnce} at once; the driver's waits ${meta.waits}. ${meta.precision}.`, ''];
  // On the plain client: the view's reads are not the driver's writes, which the stages note.
  const view = options.view ? new PodView(client, settings.namespacePrefix) : undefined;
  // The boost's end, as the backend runs it: told of each pod by the view, from its first list.
  const startCpu = view ? new StartCpu(client, view, START_CPU_SECONDS) : undefined;
  try {
    if (view) await watching(view);
    for (const spec of cases) {
      const name = spec.name;
      const codeImage = spec.inline ? await inlineCodeImage(spec.inline, spec.runtime, accountId) : await zipImage(accountId, spec.zip!);
      for (const memory of options.memories) {
        for (const sandbox of options.sandboxes) {
          for (const target of options.targets) {
            for (const cpu of options.cpus.length > 0 ? options.cpus : [undefined]) {
              for (const startsWith of cpu ? [0] : options.startCpus) {
                const cell: Cell = { case: name, memory, sandbox, target, ...(cpu ? { cpu } : {}), startCpu: startsWith };
                console.log(`\n${cellTitle(cell)}\n${HEADER.join('\n')}`);
                const calls = await measure(cell, spec, options, settings, client, accountId, codeImage, view);
                all.push(...calls);
                const summary = summaryRows(summaries(calls));
                console.log(summary.join('\n'));
                markdown.push(`## ${cellTitle(cell)}`, '', ...HEADER, ...calls.map(row), ...summary, '');
              }
            }
          }
        }
      }
    }
  } finally {
    startCpu?.onModuleDestroy();
    await view?.stop();
    await client.delete(paths.namespace(ns)).catch(() => undefined);
    if (all.length > 0) write(options.out, meta.date, { meta, calls: all }, markdown);
  }
  const failed = all.filter((call) => call.error);
  if (failed.length > 0) throw new Error(`${failed.length} of ${all.length} cold call(s) failed: ${failed[0].error}`);
}

/** Starts the view, and waits until it holds the cluster's pods. */
async function watching(view: PodView): Promise<void> {
  view.start();
  const deadline = Date.now() + 15_000;
  while (!view.current) {
    if (Date.now() > deadline) throw new Error("The view of the functions' pods didn't start within 15 s: see the backend's token's rights");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

main().catch((error: unknown) => {
  console.error(`cold-start benchmark could not run: ${describeError(error)}`);
  process.exit(1);
});
