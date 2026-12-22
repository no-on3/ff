/**
 * The cold start plan's spike of the kubelet's delay and of a call sent early, on the dev cluster. A function is
 * deployed by the backend's driver and scaled from zero by it, as a cold start does, while a watch follows its pod, as
 * the plan has the driver do. In each trial, the first call goes one of four ways:
 *   inside     posted to the pod's address as soon as the watch shows it, from a pod in the cluster, as the backend
 *              would in production; again every 50 ms while the connection is refused;
 *   outside    the same through the API server's proxy to the pod, as a backend outside the cluster would;
 *   ready-2s   through the function's Service once the watch shows the pod ready, its readiness probe every 2 s as
 *              today: what a watch alone would give;
 *   ready-1s   the same with the probe every second: what the plan compares a call sent early against.
 * Each trial's moments, in milliseconds from the scale's write: the watch's first sight of the pod, of its address,
 * of its container running and of it ready; the runtime's lines as the node stamped them; the call's answer.
 *   hack/spikes/early-call/run.sh [--calls 5] [--sandbox gvisor|none]
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { EventFormat, Runtime } from '../../../BE/src/functions/entities/function.entity';
import { inlineCodeImage } from '../../../BE/src/functions/test-fixtures';
import { summarize } from '../../../BE/src/orchestrator/kubernetes/cold-start-stages';
import { KubeClient, paths } from '../../../BE/src/orchestrator/kubernetes/kube-client';
import { KubernetesOrchestrator } from '../../../BE/src/orchestrator/kubernetes/kubernetes.orchestrator';
import { KubernetesSettings } from '../../../BE/src/orchestrator/kubernetes/kubernetes.settings';
import { RUNTIME_PORT } from '../../../BE/src/orchestrator/kubernetes/manifests';
import { FUNCTION_CONTAINER, LABELS, accountNamespace, workloadResourceName } from '../../../BE/src/orchestrator/kubernetes/naming';
import { FunctionWorkload } from '../../../BE/src/orchestrator/orchestrator.types';

const REPO = path.resolve(__dirname, '../../..');
const MODES = ['inside', 'outside', 'ready-2s', 'ready-1s'] as const;
type Mode = (typeof MODES)[number];
const CLIENT_NS = 'ff-spike-early-call';
const POD_NETWORK = '10.42.0.0/16';

const CASES = {
  'inline-ts': { runtime: Runtime.NODEJS, handler: 'function.handler', code: 'export const handler = async (event: unknown) => ({ ok: true, event });\n' },
  'inline-python': { runtime: Runtime.PYTHON, handler: 'function.handler', code: 'def handler(event, context):\n    return {"ok": True, "event": event}\n' },
} as const;

interface Options {
  calls: number;
  sandbox: string;
  out: string;
  /** A `kubectl proxy` with the cluster's admin credentials, for the API server's proxy to a pod and the pods' logs. */
  proxy: string;
}

function parseArgs(args: string[]): Options {
  const options: Options = { calls: 5, sandbox: 'gvisor', out: path.join(REPO, 'hack/.spikes/early-call'), proxy: '' };
  for (let i = 0; i < args.length; i += 2) {
    const [name, value] = [args[i], args[i + 1]];
    if (name === '--calls') options.calls = Number(value);
    else if (name === '--sandbox') options.sandbox = value === 'none' ? '' : value;
    else if (name === '--out') options.out = value;
    else if (name === '--proxy') options.proxy = value;
    else throw new Error(`unknown option ${name}`);
  }
  if (!Number.isInteger(options.calls) || options.calls < 1) throw new Error('--calls takes a whole number from 1');
  if (!options.proxy) throw new Error('--proxy is required: run.sh starts one');
  return options;
}

interface Trial {
  case: string;
  mode: Mode;
  call: number;
  /** From the scale's write answered, on this machine's clock: the watch's sights of the pod. */
  seen?: number;
  address?: number;
  running?: number;
  ready?: number;
  /** The runtime's lines, as the node stamped them. */
  listening?: number;
  loaded?: number;
  started?: number;
  /** The first call: when its connection was first taken, when its answer came, and how often it was refused before. */
  accepted?: number;
  answered?: number;
  refused: number;
  status?: number;
  error?: string;
  /** A second call the same way, warm. */
  warm?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const kubectl = (...args: string[]) => execFileSync('kubectl', args, { encoding: 'utf8' });

/** A node's log stamp, RFC 3339 to the nanosecond, in milliseconds. */
const stampOf = (line: string) => Date.parse(line.slice(0, line.indexOf(' ')).replace(/(\.\d{3})\d*Z$/, '$1Z'));

async function until(what: string, check: () => Promise<boolean> | boolean, timeoutMs = 180_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`still waiting for ${what}`);
    await sleep(100);
  }
}

interface WatchedPod {
  metadata: { name: string; deletionTimestamp?: string };
  status?: {
    podIP?: string;
    conditions?: Array<{ type: string; status: string }>;
    containerStatuses?: Array<{ name: string; state?: { running?: object } }>;
  };
}

/** The pod's sights, as a watch of the function's pods gives them; `opened` once Kubernetes has answered the watch. */
async function follow(client: KubeClient, ns: string, fn: FunctionWorkload, signal: AbortSignal, sight: (what: 'seen' | 'address' | 'running' | 'ready', pod: WatchedPod) => void) {
  const { status, body } = await client.stream(`/api/v1/namespaces/${ns}/pods?watch=1&labelSelector=${encodeURIComponent(`${LABELS.functionId}=${fn.id}`)}`, signal);
  if (status !== 200) throw new Error(`watching the pods answered ${status}`);
  const had = new Set<string>();
  const once = (what: 'seen' | 'address' | 'running' | 'ready', pod: WatchedPod) => {
    if (had.has(what)) return;
    had.add(what);
    sight(what, pod);
  };
  let rest = '';
  body.setEncoding('utf8');
  void (async () => {
    try {
      for await (const chunk of body as AsyncIterable<string>) {
        const lines = (rest + chunk).split('\n');
        rest = lines.pop() ?? '';
        for (const line of lines.filter((l) => l.trim())) {
          const { type, object: pod } = JSON.parse(line) as { type: string; object: WatchedPod };
          if (type === 'DELETED' || pod.metadata.deletionTimestamp) continue;
          once('seen', pod);
          if (pod.status?.podIP) once('address', pod);
          if (pod.status?.containerStatuses?.some((c) => c.name === FUNCTION_CONTAINER && c.state?.running)) once('running', pod);
          if (pod.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True')) once('ready', pod);
        }
      }
    } catch {
      // Ended by the trial's end.
    }
  })();
}

async function proxied(options: Options, pathname: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) {
  const res = await fetch(`${options.proxy}${pathname}`, init);
  return { status: res.status, notRun: res.headers.get('x-ff-not-run') !== null, body: await res.text() };
}

/** Posts the call until it is not refused, every 50 ms: the API server's proxy says a refusal as a 502 or 503 of its own. */
async function postUntilTaken(options: Options, pathname: string, requestId: string): Promise<{ answeredAt: number; refused: number; status: number; body: string }> {
  for (let refused = 0; ; refused++) {
    const res = await proxied(options, pathname, { method: 'POST', body: '{"spike":"early-call"}', headers: { 'content-type': 'application/json', 'x-ff-request-id': requestId } });
    const answeredAt = Date.now();
    const proxyRefused = (res.status === 502 || res.status === 503) && !res.notRun && /refused|no endpoints|unavailable/i.test(res.body);
    if (!proxyRefused || refused >= 400) return { answeredAt, refused, status: res.status, body: res.body.slice(0, 300) };
    await sleep(50);
  }
}

async function toZero(orchestrator: KubernetesOrchestrator, client: KubeClient, ns: string, fn: FunctionWorkload): Promise<void> {
  await orchestrator.scale(fn, 0);
  await until(`${fn.name} at zero`, async () => (await client.list(paths.core(ns, 'pods'), `${LABELS.functionId}=${fn.id}`)).length === 0);
}

async function trial(options: Options, client: KubeClient, orchestrator: KubernetesOrchestrator, ns: string, fn: FunctionWorkload, mode: Mode, call: number): Promise<Trial> {
  const result: Trial = { case: fn.name, mode, call, refused: 0 };
  await toZero(orchestrator, client, ns, fn);
  const controller = new AbortController();
  let pod: WatchedPod | undefined;
  let asked = 0;
  const sights: Partial<Record<'seen' | 'address' | 'running' | 'ready', number>> = {};
  const woken: Record<string, () => void> = {};
  const sightOf = (what: 'address' | 'ready') => new Promise<void>((resolve) => (sights[what] !== undefined ? resolve() : (woken[what] = resolve)));
  await follow(client, ns, fn, controller.signal, (what, seen) => {
    sights[what] = Date.now();
    pod ??= seen;
    if (what === 'address') pod = seen;
    woken[what]?.();
  });
  const requestId = randomUUID();
  try {
    await orchestrator.scale(fn, 1);
    asked = Date.now();
    const workload = workloadResourceName(fn);
    const servicePath = `/api/v1/namespaces/${ns}/services/${workload}:http/proxy/invoke`;
    if (mode === 'inside') {
      await sightOf('address');
      await proxied(options, `/api/v1/namespaces/${CLIENT_NS}/pods/client:8080/proxy/call`, {
        method: 'POST',
        body: JSON.stringify({ address: pod!.status!.podIP, port: RUNTIME_PORT, requestId }),
      });
      let answer: { acceptedAt?: number; answeredAt?: number; refused?: number; status?: number; error?: string } = {};
      await until('the client to be answered', async () => {
        answer = JSON.parse((await proxied(options, `/api/v1/namespaces/${CLIENT_NS}/pods/client:8080/proxy/result`)).body) as typeof answer;
        return answer.answeredAt !== undefined;
      }, 60_000);
      Object.assign(result, { accepted: answer.acceptedAt! - asked, answered: answer.answeredAt! - asked, refused: answer.refused ?? 0, status: answer.status, error: answer.error });
    } else {
      const podPath = () => `/api/v1/namespaces/${ns}/pods/${pod!.metadata.name}:${RUNTIME_PORT}/proxy/invoke`;
      if (mode === 'outside') await sightOf('address');
      else await sightOf('ready');
      const answer = await postUntilTaken(options, mode === 'outside' ? podPath() : servicePath, requestId);
      Object.assign(result, { answered: answer.answeredAt - asked, refused: answer.refused, status: answer.status, ...(answer.status >= 300 ? { error: answer.body } : {}) });
      const warmAt = Date.now();
      await postUntilTaken(options, mode === 'outside' ? podPath() : servicePath, randomUUID());
      result.warm = Date.now() - warmAt;
    }
    await sightOf('ready');
    for (const what of ['seen', 'address', 'running', 'ready'] as const) if (sights[what] !== undefined) result[what] = sights[what]! - asked;
    const log = (await proxied(options, `/api/v1/namespaces/${ns}/pods/${pod!.metadata.name}/log?container=${FUNCTION_CONTAINER}&timestamps=true`)).body.split('\n');
    const at = (match: (line: string) => boolean) => {
      const line = log.find(match);
      return line ? stampOf(line) - asked : undefined;
    };
    result.listening = at((line) => line.includes('"runtime listening"'));
    result.loaded = at((line) => line.includes('"function initialized"'));
    result.started = at((line) => line.includes(`START RequestId: ${requestId}`));
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  } finally {
    controller.abort();
  }
  return result;
}

const COLUMNS = ['seen', 'address', 'running', 'ready', 'listening', 'loaded', 'started', 'accepted', 'answered', 'refused', 'warm'] as const;
const cell = (value: number | undefined) => (value === undefined ? '' : String(Math.round(value)));
const row = (t: Trial) => `| ${t.call} | ${COLUMNS.map((c) => cell(t[c] as number | undefined)).join(' | ')} | ${t.status ?? ''} ${t.error ? t.error.slice(0, 80) : ''} |`;

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const kubeDir = path.join(REPO, 'hack/.kube');
  const settings: KubernetesSettings = {
    apiUrl: process.env.K8S_API_URL ?? 'https://127.0.0.1:6550',
    tokenFile: process.env.K8S_TOKEN_FILE ?? path.join(kubeDir, 'ff-controller.token'),
    caFile: process.env.K8S_CA_FILE ?? path.join(kubeDir, 'ca.crt'),
    invokeMode: 'proxy',
    namespacePrefix: 'ff-t-',
    runtimeImages: { nodejs: process.env.K8S_RUNTIME_IMAGE_NODEJS ?? 'ff-runtime-nodejs:24-v3', python: process.env.K8S_RUNTIME_IMAGE_PYTHON ?? 'ff-runtime-python:3.13-v3' },
    imagePullPolicy: 'IfNotPresent',
    runtimeClass: options.sandbox,
    readyTimeoutSeconds: 120,
    egressInternet: false,
    // The spike's client, a pod of the cluster's network, may call the function's pod, as the backend's pods may.
    ingressAllowCidrs: [POD_NETWORK],
    logStoreDeleteKeyFile: '/nonexistent',
    platformEgress: [],
    dataDbCa: '',
  };
  const client = new KubeClient({ server: settings.apiUrl, tokenFile: settings.tokenFile, caFile: settings.caFile });
  const orchestrator = new KubernetesOrchestrator(settings, client);
  const accountId = `early-call-${randomUUID()}`;
  const ns = accountNamespace(settings.namespacePrefix, accountId);
  const trials: Trial[] = [];
  const kubernetes = (await client.get<{ gitVersion?: string }>('/version'))?.gitVersion ?? 'unknown';
  const markdown = [
    `# A call sent early, ${new Date().toISOString()}`,
    '',
    `Kubernetes ${kubernetes}, ${options.sandbox ? `RuntimeClass ${options.sandbox}` : 'no sandbox'}, 128 MB, ${options.calls} call(s) a way. Milliseconds from the scale's write; the runtime's lines as the node stamped them.`,
    '',
  ];
  kubectl('create', 'namespace', CLIENT_NS);
  try {
    kubectl('-n', CLIENT_NS, 'run', 'client', `--image=${settings.runtimeImages.nodejs}`, '--image-pull-policy=IfNotPresent', '--restart=Never', '--command', '--', 'node', '--input-type=module', '-e', readFileSync(path.join(__dirname, 'client.mjs'), 'utf8'));
    kubectl('-n', CLIENT_NS, 'wait', '--for=condition=Ready', 'pod/client', '--timeout=120s');
    for (const [name, spec] of Object.entries(CASES)) {
      const fn: FunctionWorkload = {
        id: randomUUID(),
        name,
        accountId,
        runtime: spec.runtime,
        code: spec.code,
        codeImage: await inlineCodeImage(spec.code, spec.runtime, accountId),
        handler: spec.handler,
        memory: 128,
        timeout: 10,
        minInstances: 0,
        maxInstances: 1,
        eventFormat: EventFormat.LAMBDA,
      };
      await orchestrator.deploy(fn, { quota: { pods: 10, cpu: '8', memory: '8Gi' }, internetEgress: false });
      for (const mode of MODES) {
        if (mode === 'ready-1s') {
          kubectl('-n', ns, 'patch', 'deployment', workloadResourceName(fn), '--type', 'json', '-p', '[{"op":"replace","path":"/spec/template/spec/containers/0/readinessProbe/periodSeconds","value":1}]');
        }
        const title = `${name}, ${mode}`;
        const header = [`| call | ${COLUMNS.join(' | ')} | answer |`, `|${' --- |'.repeat(COLUMNS.length + 2)}`];
        console.log(`\n${title}\n${header.join('\n')}`);
        const done: Trial[] = [];
        for (let call = 1; call <= options.calls; call++) {
          const t = await trial(options, client, orchestrator, ns, fn, mode, call);
          done.push(t);
          console.log(row(t));
        }
        const median = (column: (typeof COLUMNS)[number]) => cell(summarize(done.map((t) => t[column] as number | undefined)).median);
        const summary = `| median | ${COLUMNS.map(median).join(' | ')} | |`;
        console.log(summary);
        markdown.push(`## ${title}`, '', ...header, ...done.map(row), summary, '');
        trials.push(...done);
      }
    }
  } finally {
    await client.delete(paths.namespace(ns)).catch(() => undefined);
    kubectl('delete', 'namespace', CLIENT_NS, '--wait=false');
    mkdirSync(options.out, { recursive: true });
    writeFileSync(path.join(options.out, 'early-call.json'), JSON.stringify(trials, null, 2));
    writeFileSync(path.join(options.out, 'early-call.md'), markdown.join('\n'));
    console.log(`\nwritten: ${path.join(options.out, 'early-call.md')}`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exit(1);
});
