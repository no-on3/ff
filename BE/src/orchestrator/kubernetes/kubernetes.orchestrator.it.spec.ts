/**
 * L3: the Kubernetes driver against the live dev cluster. Requires the cluster
 * (hack/k8s/cluster-up.sh) and the runtime images (hack/k8s/load-images.sh).
 * Uses the least-privilege ff-controller token, like the backend.
 *   npm run test:it
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { Runtime } from '../../functions/entities/function.entity';
import { ACCOUNT_AT_ITS_LIMIT, FunctionLoadError, FunctionThrottledError, OrchestratorError } from '../orchestrator.errors';
import { ColdStartStages } from './cold-start-stages';
import { paths } from './kube-client';
import { KubernetesOrchestrator } from './kubernetes.orchestrator';
import { LABELS, functionResourceName, accountNamespace } from './naming';
import { TENANT_QUOTA_NAME } from './manifests';
import { PodView } from './pod-view';
import { amountOf } from './quota-room';
import { FunctionWorkload } from '../orchestrator.types';
import { runtimeProtocolOf } from '../runtime-protocol';
import { eventually, inlineCodeImage } from '../../functions/test-fixtures';
import { TRANSPILE_CASES } from '../../packages/test-fixtures';
import { DEV_KUBE_DIR, devCluster, tenant as limits, workload } from './test-fixtures';

const run = process.env.K8S_IT === '1' ? describe : describe.skip;
// Set by hack/k8s/test-it.sh when the gvisor RuntimeClass exists (hack/k8s/gvisor-up.sh).
const sandboxClass = process.env.K8S_IT_RUNTIME_CLASS;
const itSandboxed = sandboxClass ? it : it.skip;
// Set by hack/k8s/test-it.sh when the host reaches the internet, through which the cluster's pods do.
const itOnline = process.env.K8S_IT_INTERNET === '1' ? it : it.skip;
// Set by hack/k8s/test-it.sh to the last release's Node.js runtime, when it has the image: a runtime of the protocol
// before this one's, which pods started before an upgrade keep running.
const previousNodejs = process.env.K8S_IT_PREVIOUS_NODEJS;
const itBesidePrevious = previousNodejs ? it : it.skip;
// Set by hack/k8s/test-it.sh when the development server of customers' databases runs (hack/k8s/data-db-up.sh): its
// address, and the CA of its certificate.
const dataDbAddress = process.env.K8S_IT_DATA_DB;
const dataDbRuns = process.env.K8S_IT === '1' && Boolean(dataDbAddress);
const runDataDb = dataDbRuns ? describe : describe.skip;

const greeter = (version: number) => `
export async function handler(event: { name?: string }) {
  return { version: ${version}, message: 'Hello ' + (event.name ?? 'world') };
}`;

const pythonGreeter = `
import os


def handler(event, context):
    if event.get("fail"):
        raise ValueError("no thanks")
    return {
        "message": "Hello " + event.get("name", "world"),
        "memoryLimitInMB": context.memory_limit_in_mb,
        "cwd": os.getcwd(),
    }
`;

// Hoards memory until the runtime stops it.
const pythonHog = `
def handler(event, context):
    hoard = []
    while event.get("hog"):
        hoard.append(bytearray(4 * 1024 * 1024))
    return "ok"
`;

const nodeHog = `
const hoard: string[][] = [];
export async function handler(event: { hog?: boolean }) {
  while (event.hog) hoard.push(new Array(100_000).fill('x'.repeat(8)));
  return 'ok';
}`;

// Reads a file next to its code through a relative path: Lambda runs functions in their task root.
const readsItsOwnCode = `
import * as fs from 'node:fs';
export async function handler() {
  return { cwd: process.cwd(), readsItself: fs.readFileSync('function.ts', 'utf8').includes('readsItself') };
}`;

// gVisor reports its own kernel version ("4.19.0-gvisor"), not the node's.
const kernelProbe: Record<Runtime, string> = {
  [Runtime.NODEJS]: `import * as os from 'node:os';
export async function handler() { return { kernel: os.release() }; }`,
  [Runtime.PYTHON]: 'import platform\n\n\ndef handler(event, context):\n    return {"kernel": platform.release()}\n',
};

interface PodStatus {
  status?: { containerStatuses?: Array<{ restartCount: number }> };
}

// Whether a TCP connection opens, from inside a function pod.
const reachable = `
import * as net from 'node:net';

function reachable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(1500, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}`;

// Checks from inside a function pod which destinations the tenant NetworkPolicy allows.
const networkProbe = `
import * as dns from 'node:dns/promises';
${reachable}

export async function handler() {
  const resolved = await dns.lookup('kube-dns.kube-system.svc.cluster.local').catch(() => null);
  return {
    dnsLookup: resolved !== null,
    kubeDnsTcp53: resolved ? await reachable(resolved.address, 53) : false,
    apiServer: await reachable('10.43.0.1', 443),
  };
}`;

// The internet (Cloudflare's resolver, by address: no name to resolve), and FF's own network (the API server).
const egressProbe = `${reachable}

export async function handler() {
  return { internet: await reachable('1.1.1.1', 443), apiServer: await reachable('10.43.0.1', 443) };
}`;

// Customers' database server, from inside a function pod: its port, and its certificate as Node.js checks it once
// PostgreSQL's SSLRequest has opened TLS, against Node.js's CAs and those NODE_EXTRA_CA_CERTS names.
const dataDbProbe = (host: string) => `
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as tls from 'node:tls';
${reachable}

function certificate(host: string, port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    socket.setTimeout(3000, () => { socket.destroy(); resolve('timeout'); });
    socket.once('error', (error) => resolve(error.message));
    socket.once('connect', () => socket.write(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47])));
    socket.once('data', (answer) => {
      if (answer.toString() !== 'S') return resolve('no TLS');
      const secure = tls.connect({ socket, host });
      secure.once('secureConnect', () => { resolve(secure.authorized ? 'trusted' : String(secure.authorizationError)); secure.destroy(); });
      secure.once('error', (error) => resolve(error.message));
    });
  });
}

export async function handler() {
  const ca = process.env.NODE_EXTRA_CA_CERTS;
  return {
    server: await reachable('${host}', 5432),
    certificate: await certificate('${host}', 5432),
    caFile: ca !== undefined && fs.existsSync(ca) && fs.readFileSync(ca, 'utf8').includes('BEGIN CERTIFICATE'),
  };
}`;

run('KubernetesOrchestrator against the dev cluster (L3)', () => {
  jest.setTimeout(180_000);

  const { settings: s, client } = devCluster();
  const orchestrator = new KubernetesOrchestrator(s, client);
  const tenant = `it-${randomUUID()}`;
  const ns = accountNamespace(s.namespacePrefix, tenant);
  const fn = workload({ id: randomUUID(), accountId: tenant, name: 'it-greeter', code: greeter(1), memory: 128, timeout: 5 });
  const deploymentPath = paths.apps(ns, 'deployments', functionResourceName(fn.id));
  // A function's code reaches its pods as an image (ADR 0003): each version's, made and pushed to the development registry.
  const imaged = async (overrides: Partial<FunctionWorkload>): Promise<FunctionWorkload> => {
    const made = workload(overrides);
    return { ...made, codeImage: await inlineCodeImage(made.code, made.runtime, made.accountId) };
  };
  const withCode = async (target: FunctionWorkload, code: string): Promise<void> => {
    target.code = code;
    target.codeImage = await inlineCodeImage(code, target.runtime, target.accountId);
  };

  beforeAll(async () => {
    await withCode(fn, fn.code);
  });

  afterAll(async () => {
    await orchestrator.remove(fn).catch(() => undefined);
    await client.delete(paths.namespace(ns)).catch(() => undefined); // allowed: managed ff-t-* namespace
  });

  it('deploys a function and serves invocations through the API server proxy', async () => {
    await orchestrator.deploy(fn, limits());
    await orchestrator.waitUntilReady(fn, 90_000);

    const result = await orchestrator.invoke(fn, { name: 'Kubernetes' });

    expect(result.output).toEqual({ version: 1, message: 'Hello Kubernetes' });
    expect(result.durationMs).toBeGreaterThan(0);
    expect(result.memoryUsedMb).toBeGreaterThan(0);
  });

  it("sizes the account namespace's quota from its plan, and a plan change rewrites it at once", async () => {
    const hard = async () =>
      (await client.get<{ spec: { hard: Record<string, string> } }>(paths.core(ns, 'resourcequotas', TENANT_QUOTA_NAME)))?.spec.hard;
    expect(await hard()).toMatchObject({ pods: '20', 'requests.cpu': '8', 'limits.cpu': '8', 'limits.memory': '8Gi' });

    await orchestrator.applyTenantLimits(tenant, limits({ pods: 30, cpu: '12', memory: '12Gi' }));
    expect(await hard()).toMatchObject({ pods: '30', 'requests.cpu': '12', 'requests.memory': '12Gi', 'limits.memory': '12Gi' });

    await orchestrator.applyTenantLimits(tenant, limits()); // back to the default plan's, for the next tests
    expect(await hard()).toMatchObject({ pods: '20' });
  });

  it('rolls out new code with zero downtime semantics', async () => {
    await withCode(fn, greeter(2));
    await orchestrator.update(fn, limits());
    await orchestrator.waitUntilReady(fn, 90_000);

    expect((await orchestrator.invoke(fn, {})).output).toEqual({ version: 2, message: 'Hello world' });
  });

  it("runs a version in pods of its own beside $LATEST, each call answered by the one it names; $LATEST's Service keeps its label through an update; both counted together, each scaled apart", async () => {
    const tellsItsVersion = (code: string) => `
export async function handler(_event: unknown, context: { functionVersion: string }) {
  return { version: context.functionVersion, code: '${code}' };
}`;
    const latest = await imaged({ id: randomUUID(), accountId: tenant, name: 'it-versions', code: tellsItsVersion('a'), memory: 128, timeout: 5 });
    const servicePath = paths.core(ns, 'services', functionResourceName(latest.id));
    const selector = async () => (await client.get<{ spec: { selector: Record<string, string> } }>(servicePath))?.spec.selector;
    try {
      await orchestrator.deploy(latest, limits());
      await orchestrator.waitUntilReady(latest, 90_000);
      // Published: version 1 is the function as it is, whose pods carry no version label yet.
      const version1 = { ...latest, version: 1, lastVersion: 1 };

      const first = await orchestrator.invoke({ ...version1, codeImage: undefined }, {}, { start: async () => version1 });

      expect(first.output).toEqual({ version: '1', code: 'a' });
      expect(first.initMs).toBeGreaterThan(0);
      expect(await selector()).toEqual({ [LABELS.functionId]: latest.id, [LABELS.version]: 'latest' });
      // $LATEST's code moves on, its pods keeping their label, which its apply now names too.
      latest.lastVersion = 1;
      await withCode(latest, tellsItsVersion('b'));
      await orchestrator.update(latest, limits());
      await orchestrator.waitUntilReady(latest, 90_000);
      // The apply left the label in its Service's selector, which another field manager set.
      expect(await selector()).toEqual({ [LABELS.functionId]: latest.id, [LABELS.version]: 'latest' });
      // A hundred calls each, each answered by the version it names: $LATEST's Service never takes version 1's pod.
      for (let i = 0; i < 100; i++) {
        expect((await orchestrator.invoke(latest, {})).output).toEqual({ version: '$LATEST', code: 'b' });
        expect((await orchestrator.invoke(version1, {})).output).toEqual({ version: '1', code: 'a' });
      }
      // The function's ready instances, its Deployments' together.
      const ready = async () => (await orchestrator.workloads(latest)).reduce((sum, workload) => sum + workload.ready, 0);
      await eventually(async () => (await ready()) === 2, 90_000);
      // The version scales on its own calls, its function's Deployments listed apart, each with its instances.
      const byVersion = (a: { version?: number }, b: { version?: number }) => (a.version ?? 0) - (b.version ?? 0);
      await orchestrator.scale(version1, 2);
      await eventually(async () => (await ready()) === 3, 90_000);
      expect((await orchestrator.workloads(latest)).sort(byVersion)).toMatchObject([
        { functionId: latest.id, version: undefined, desired: 1, ready: 1, codeImage: latest.codeImage },
        { functionId: latest.id, version: 1, desired: 2, ready: 2 },
      ]);

      await orchestrator.removeVersion(version1);
      expect(await client.get(paths.apps(ns, 'deployments', `${functionResourceName(latest.id)}-v1`))).toBeNull();
      await eventually(async () => (await ready()) === 1, 90_000);
      expect(await orchestrator.workloads(latest)).toMatchObject([{ functionId: latest.id, version: undefined, desired: 1, ready: 1 }]);
      expect((await orchestrator.invoke(latest, {})).output).toEqual({ version: '$LATEST', code: 'b' });
    } finally {
      await orchestrator.remove(latest, [1]);
    }
    expect(await client.get(servicePath)).toBeNull();
  });

  it("rolls a new key out to a function at two instances, called without pause, losing no call; one at zero starts on a fresh key", async () => {
    const tellsItsKey = `
export async function handler() {
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { key: process.env.AWS_ACCESS_KEY_ID };
}`;
    const keyed = (key: string): FunctionWorkload['environment'] => ({ revision: `${key}.0`, values: { AWS_ACCESS_KEY_ID: key } });
    const renewing = await imaged({ id: randomUUID(), accountId: tenant, name: 'it-renewal', code: tellsItsKey, memory: 128, timeout: 5, environment: keyed('first') });
    try {
      await orchestrator.deploy(renewing, limits());
      await orchestrator.waitUntilReady(renewing, 90_000);
      await orchestrator.scale(renewing, 2);
      await eventually(async () => (await orchestrator.readyInstances(renewing)) === 2, 90_000);
      expect((await orchestrator.workloads(renewing))[0]).toMatchObject({ desired: 2, ready: 2, revision: 'first.0', codeImage: renewing.codeImage });

      // Four callers without pause, as the renewal will find a busy function, each call's answer or error kept.
      const answers: string[] = [];
      const errors: string[] = [];
      let calling = true;
      const caller = async () => {
        while (calling) {
          try {
            answers.push(((await orchestrator.invoke(renewing, {})).output as { key: string }).key);
          } catch (error) {
            errors.push(String(error));
          }
        }
      };
      const callers = [caller(), caller(), caller(), caller()];
      const renewed = { ...renewing, environment: keyed('second') };
      expect(await orchestrator.renewEnvironment(renewed)).toBe(true);
      await orchestrator.waitUntilReady(renewed, 90_000);
      // Calls on, a while after the last old pod went, then stop.
      await new Promise((resolve) => setTimeout(resolve, 2000));
      calling = false;
      await Promise.all(callers);

      expect(errors).toEqual([]);
      expect(answers.length).toBeGreaterThan(20);
      expect(answers.at(-1)).toBe('second');
      expect(new Set(answers)).toEqual(new Set(['first', 'second']));
      // Its two pods are new.
      expect((await orchestrator.workloads(renewing))[0]).toMatchObject({ desired: 2, ready: 2, revision: 'second.0' });

      // At zero, a call that brings a fresh key starts the function on it; one that brings none, on the key it had.
      await orchestrator.scale(renewing, 0);
      await eventually(async () => (await orchestrator.readyInstances(renewing)) === 0, 90_000);
      const cold = await orchestrator.invoke(renewed, {}, { start: async () => ({ ...renewing, environment: keyed('third') }) });
      expect(cold.output).toEqual({ key: 'third' });
      expect(cold.initMs).toBeGreaterThan(0);
      await orchestrator.scale(renewing, 0);
      await eventually(async () => (await orchestrator.readyInstances(renewing)) === 0, 90_000);
      expect((await orchestrator.invoke(renewed, {}, { start: async () => undefined })).output).toEqual({ key: 'third' });
    } finally {
      await orchestrator.remove(renewing);
    }
  });

  it("lists the function's Deployment in one cluster-wide list, as the capacity samples read it, at 1, 2 and 0 replicas", async () => {
    const counted = async () => (await orchestrator.workloads()).find((workload) => workload.functionId === fn.id);
    expect(await counted()).toMatchObject({ functionId: fn.id, version: undefined, desired: 1, ready: 1 });

    await orchestrator.scale(fn, 2);
    await eventually(async () => (await counted())?.ready === 2, 90_000);

    await orchestrator.scale(fn, 0);
    await eventually(async () => (await counted())?.ready === 0, 90_000);
    expect((await counted())?.desired).toBe(0);

    await orchestrator.scale(fn, 1); // as the next test expects
    await eventually(async () => (await counted())?.ready === 1, 90_000);
  });

  it('scales to zero and cold-starts on the next invocation', async () => {
    await orchestrator.scale(fn, 0);
    await eventually(async () => (await orchestrator.readyInstances(fn)) === 0, 60_000);

    const result = await orchestrator.invoke(fn, {});

    expect(result.output).toMatchObject({ version: 2 });
    expect(await orchestrator.readyInstances(fn)).toBeGreaterThanOrEqual(1);
  });

  it("ends a rollout's wait and a cold start's as the view of the pods sees them done, not at the Deployment's next read", async () => {
    const view = new PodView(client, s.namespacePrefix);
    view.start();
    try {
      await eventually(async () => view.current, 15_000);
      // The Deployment read every 30 s: a wait that needed a second read would take that long.
      const watching = new KubernetesOrchestrator(s, client, { pollIntervalMs: 30_000, view });
      await withCode(fn, greeter(3));
      await watching.update(fn, limits());
      let started = Date.now();
      await watching.waitUntilReady(fn, 90_000);
      const rollout = Date.now() - started;

      await watching.scale(fn, 0);
      await eventually(async () => (await watching.readyInstances(fn)) === 0, 60_000);
      started = Date.now();
      const result = await watching.invoke(fn, {});
      const coldStart = Date.now() - started;

      expect(result.output).toMatchObject({ version: 3 });
      expect({ rollout: rollout < 25_000, coldStart: coldStart < 25_000 }).toEqual({ rollout: true, coldStart: true });
    } finally {
      await view.stop();
    }
  });

  itBesidePrevious("labels each pod with its runtime's protocol, which the view keeps: one on the last release's -v3 beside one on -v4, each served from zero; the -v4's cold start alone says its boot and its load", async () => {
    // A release whose runtime speaks this checkout's protocol would leave nothing older to test beside it.
    expect([runtimeProtocolOf(previousNodejs as string), runtimeProtocolOf(s.runtimeImages.nodejs)]).toEqual([3, 4]);
    const view = new PodView(client, s.namespacePrefix);
    view.start();
    const told: Record<string, ColdStartStages[]> = { v3: [], v4: [] };
    const driver = (runtimeImages: Record<string, string>, stages: ColdStartStages[]) =>
      new KubernetesOrchestrator({ ...s, runtimeImages }, client, { view, coldStartStages: (seen) => stages.push(seen) });
    const onV3 = driver({ ...s.runtimeImages, nodejs: previousNodejs as string }, told.v3);
    const onV4 = driver(s.runtimeImages, told.v4);
    const older = await imaged({ id: randomUUID(), accountId: tenant, name: 'it-protocol-3', code: greeter(1), memory: 128, timeout: 5 });
    const newer = await imaged({ id: randomUUID(), accountId: tenant, name: 'it-protocol-4', code: greeter(1), memory: 128, timeout: 5 });
    const pairs: Array<[KubernetesOrchestrator, FunctionWorkload]> = [
      [onV3, older],
      [onV4, newer],
    ];
    try {
      await eventually(async () => view.current, 15_000);
      for (const [onIt, target] of pairs) {
        await onIt.deploy(target, limits());
        await onIt.waitUntilReady(target, 90_000);
        await onIt.scale(target, 0);
        await eventually(async () => (await onIt.readyInstances(target)) === 0, 60_000);
      }

      const results = await Promise.all(pairs.map(([onIt, target]) => onIt.invoke(target, { name: target.name })));

      expect(results.map((result) => result.output)).toEqual([
        { version: 1, message: 'Hello it-protocol-3' },
        { version: 1, message: 'Hello it-protocol-4' },
      ]);
      const protocols = pairs.map(([, target]) =>
        view
          .podsOf(ns, functionResourceName(target.id))
          .filter((pod) => !pod.stopping)
          .map((pod) => pod.protocol),
      );
      expect(protocols).toEqual([[3], [4]]);
      expect([told.v3.length, told.v4.length]).toEqual([1, 1]);
      const [v3, v4] = [told.v3[0], told.v4[0]];
      expect([v3.booted, v3.loaded]).toEqual([undefined, undefined]);
      // The runtime's start, after the pod was asked for; its boot and its load, then the call given as the code had loaded.
      expect([v4.placed! > 0, v4.booted! > 0, v4.loaded! > 0, v4.seen! >= 0, v4.total! > 0]).toEqual([true, true, true, true, true]);
      expect(v4.asked! + v4.placed! + v4.booted! + v4.loaded! + v4.seen!).toBeCloseTo(v4.total!, 0);
    } finally {
      for (const [onIt, target] of pairs) await onIt.remove(target).catch(() => undefined);
      await view.stop();
    }
  });

  it('answers three calls at once to a function at zero from the one pod it starts, each sent to the pod as it starts and held for its load, each a cold start to the code loaded', async () => {
    const view = new PodView(client, s.namespacePrefix);
    view.start();
    const told: ColdStartStages[] = [];
    const driver = new KubernetesOrchestrator(s, client, { view, coldStartStages: (seen) => told.push(seen) });
    const burst = await imaged({ id: randomUUID(), accountId: tenant, name: 'it-burst-at-zero', code: greeter(1), memory: 128, timeout: 5 });
    const podsOfIt = () => view.podsOf(ns, functionResourceName(burst.id));
    try {
      await eventually(async () => view.current, 15_000);
      await driver.deploy(burst, limits());
      await driver.waitUntilReady(burst, 90_000);
      await driver.scale(burst, 0);
      await eventually(async () => podsOfIt().length === 0 && (await driver.readyInstances(burst)) === 0, 60_000);

      const results = await Promise.all([1, 2, 3].map((n) => driver.invoke(burst, { name: `call ${n}` })));

      expect(results.map((result) => result.output)).toEqual([1, 2, 3].map((n) => ({ version: 1, message: `Hello call ${n}` })));
      // One pod, the one the first call asked for: the driver adds none for a burst, which the scaler would.
      expect(podsOfIt().filter((pod) => !pod.stopping)).toHaveLength(1);
      // Each answer tells the runtime's start, which only a call that came during the load gets: each was held for it,
      // given to the function as the code had loaded, and waited the same cold start.
      expect(told.map((stages) => [stages.loaded! > 0, stages.seen])).toEqual([
        [true, 0],
        [true, 0],
        [true, 0],
      ]);
      const inits = results.map((result) => result.initMs!);
      expect(Math.max(...inits) - Math.min(...inits)).toBeLessThan(500);
    } finally {
      await driver.remove(burst).catch(() => undefined);
      await view.stop();
    }
  });

  it("answers a cold start before the kubelet's probe says its pod is ready, the probe's first check put a minute off; a call after it, to the pod still not ready, is no cold start", async () => {
    const view = new PodView(client, s.namespacePrefix);
    view.start();
    const told: ColdStartStages[] = [];
    const driver = new KubernetesOrchestrator(s, client, { view, coldStartStages: (seen) => told.push(seen) });
    const late = await imaged({ id: randomUUID(), accountId: tenant, name: 'it-early-call', code: greeter(1), memory: 128, timeout: 5 });
    const podsOfIt = () => view.podsOf(ns, functionResourceName(late.id));
    try {
      await eventually(async () => view.current, 15_000);
      await driver.deploy(late, limits());
      await driver.waitUntilReady(late, 90_000);
      await driver.scale(late, 0);
      await eventually(async () => podsOfIt().length === 0 && (await driver.readyInstances(late)) === 0, 60_000);
      // At zero, so that no pod rolls: the next pod's probe first checks it a minute after its container starts.
      const probe = '/spec/template/spec/containers/0/readinessProbe';
      const patched = await client.request('PATCH', `${paths.apps(ns, 'deployments', functionResourceName(late.id))}?fieldManager=it`, {
        body: JSON.stringify([
          { op: 'add', path: `${probe}/initialDelaySeconds`, value: 60 },
          { op: 'replace', path: `${probe}/periodSeconds`, value: 60 },
        ]),
        contentType: 'application/json-patch+json',
      });
      expect(patched.status).toBe(200);

      const started = Date.now();
      const result = await driver.invoke(late, { name: 'early' });
      const took = Date.now() - started;

      expect(result.output).toEqual({ version: 1, message: 'Hello early' });
      expect(took).toBeLessThan(40_000);
      expect(result.initMs).toBeGreaterThan(0);
      expect(podsOfIt().filter((pod) => !pod.stopping).map((pod) => pod.ready)).toEqual([false]);

      // The next call finds no instance ready, as the first did, and goes to the same pod, which runs it at once.
      const next = await driver.invoke(late, { name: 'again' });

      expect(next.output).toEqual({ version: 1, message: 'Hello again' });
      expect(next).not.toHaveProperty('initMs');
      expect(podsOfIt().filter((pod) => !pod.stopping).map((pod) => pod.ready)).toEqual([false]);
      expect(told).toHaveLength(1);
    } finally {
      await driver.remove(late).catch(() => undefined);
      await view.stop();
    }
  });

  it("answers a cold start whose code fails to load with the load's error as the runtime gives it, not from the log store", async () => {
    const view = new PodView(client, s.namespacePrefix);
    view.start();
    const told: ColdStartStages[] = [];
    const driver = new KubernetesOrchestrator(s, client, { view, coldStartStages: (seen) => told.push(seen) });
    const broken = await imaged({ id: randomUUID(), accountId: tenant, name: 'it-early-broken', code: 'throw new Error("boom at init");', timeout: 3 });
    const podsOfIt = () => view.podsOf(ns, functionResourceName(broken.id));
    try {
      await eventually(async () => view.current, 15_000);
      await driver.deploy(broken, limits());
      await driver.scale(broken, 0);
      await eventually(async () => podsOfIt().length === 0, 60_000);

      const failure = await driver.invoke(broken, {}).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(FunctionLoadError);
      expect(failure).toMatchObject({ errorType: 'Runtime.ImportModuleError', message: 'Error: boom at init' });
      // The call was given to the runtime, which answered it as the load failed: a wait for a ready pod sends none.
      expect(told).toHaveLength(1);
      expect([told[0].loaded! > 0, told[0].seen !== undefined]).toEqual([true, true]);
    } finally {
      await driver.remove(broken).catch(() => undefined);
      await view.stop();
    }
  });

  it('enforces the tenant NetworkPolicy: DNS allowed, cluster-internal addresses blocked', async () => {
    await withCode(fn, networkProbe);
    await orchestrator.update(fn, limits());
    await orchestrator.waitUntilReady(fn, 90_000);

    const { output } = await orchestrator.invoke(fn, {});

    expect(output).toEqual({ dnsLookup: true, kubeDnsTcp53: true, apiServer: false });
  });

  // Off for every account until the operator turns it on in the admin dashboard.
  itOnline("keeps an account's functions off the internet until its egress is on, and off FF's own network either way", async () => {
    const probe = async () => (await orchestrator.invoke(fn, {})).output as { internet: boolean; apiServer: boolean };
    await withCode(fn, egressProbe);
    await orchestrator.update(fn, limits());
    await orchestrator.waitUntilReady(fn, 90_000);
    const off = await probe();

    let on = off;
    await orchestrator.applyTenantLimits(tenant, limits({}, true));
    await eventually(async () => (on = await probe()).internet, 30_000);
    let offAgain = on;
    await orchestrator.applyTenantLimits(tenant, limits());
    await eventually(async () => !(offAgain = await probe()).internet, 30_000);

    expect([off, on, offAgain]).toEqual([
      { internet: false, apiServer: false },
      { internet: true, apiServer: false },
      { internet: false, apiServer: false },
    ]);
  });

  it("reports the function's own load error, from its runtime's log, as soon as it's there rather than at the timeout", async () => {
    const broken = await imaged({ id: randomUUID(), accountId: tenant, name: 'it-broken', code: 'throw new Error("boom at init");', timeout: 3 });
    try {
      await orchestrator.deploy(broken, limits());
      const started = Date.now();
      const failure = await orchestrator.waitUntilReady(broken, 90_000).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(FunctionLoadError);
      expect(failure).toMatchObject({ errorType: 'Runtime.ImportModuleError', message: 'Error: boom at init' });
      // The pod starts in seconds and the log store has its lines about 5 s later; the timeout is 90 s.
      expect(Date.now() - started).toBeLessThan(30_000);
    } finally {
      await orchestrator.remove(broken);
    }
  });

  // A code image holds the JavaScript of inline TypeScript beside it, as the runtime would transpile it, its map inline.
  it("starts a function written in the console from the JavaScript its image holds, never loading the compiler, its stack naming the TypeScript's lines", async () => {
    const code = [
      'interface Event { name?: string }',
      'export async function handler(event: Event): Promise<{ message: string; typescriptLoaded: boolean; at: string }> {',
      "  const where = new Error('where').stack ?? '';",
      '  return {',
      '    message: `Hello ${event.name ?? "world"}`,',
      "    typescriptLoaded: Object.keys(require.cache).some((file) => file.includes('/node_modules/typescript/')),",
      "    at: where.split('\\n')[1].trim(),",
      '  };',
      '}',
    ].join('\n');
    const prepared = await imaged({ id: randomUUID(), accountId: tenant, name: 'it-javascript', code, timeout: 5 });
    try {
      await orchestrator.deploy(prepared, limits());
      await orchestrator.waitUntilReady(prepared, 90_000);

      const { output } = await orchestrator.invoke(prepared, { name: 'L3' });

      expect(output).toEqual({ message: 'Hello L3', typescriptLoaded: false, at: expect.stringMatching(/^at handler \(\/var\/task\/function\.ts:3:\d+\)$/) });
    } finally {
      await orchestrator.remove(prepared);
    }
  });

  it("reports a function whose TypeScript doesn't transpile as before: no JavaScript made of it, the runtime's own error, its type and words", async () => {
    const syntaxError = TRANSPILE_CASES.find((c) => c.name.startsWith('a syntax error'))!;
    const broken = await imaged({ id: randomUUID(), accountId: tenant, name: 'it-syntax-error', code: syntaxError.source.join('\n'), timeout: 3 });
    try {
      await orchestrator.deploy(broken, limits());
      const failure = await orchestrator.waitUntilReady(broken, 90_000).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(FunctionLoadError);
      expect(failure).toMatchObject({ errorType: 'Runtime.UserCodeSyntaxError', message: `SyntaxError: ${syntaxError.error}` });
    } finally {
      await orchestrator.remove(broken);
    }
  });

  it('runs a Python function with the Lambda handler signature and error names', async () => {
    const py = await imaged({ id: randomUUID(), accountId: tenant, name: 'it-python', runtime: Runtime.PYTHON, code: pythonGreeter, memory: 128, timeout: 5 });
    try {
      await orchestrator.deploy(py, limits());
      await orchestrator.waitUntilReady(py, 90_000);

      const result = await orchestrator.invoke(py, { name: 'Python' });
      const failure = await orchestrator.invoke(py, { fail: true }).catch((error: unknown) => error);

      expect(result.output).toEqual({ message: 'Hello Python', memoryLimitInMB: '128', cwd: '/var/task' });
      expect(result.durationMs).toBeGreaterThan(0);
      expect(result.memoryUsedMb).toBeGreaterThan(0);
      expect(failure).toMatchObject({ errorType: 'ValueError', message: 'no thanks' });
    } finally {
      await orchestrator.remove(py);
    }
  });

  it('turns a Python memory hog into Runtime.OutOfMemory without restarting the container', async () => {
    // The container limit equals the function memory, as on Lambda. Reaching it would get
    // the whole container killed, so the runtime must stop the worker first.
    const hog = await imaged({ id: randomUUID(), accountId: tenant, name: 'it-python-hog', runtime: Runtime.PYTHON, code: pythonHog, memory: 128, timeout: 10 });
    try {
      await orchestrator.deploy(hog, limits());
      await orchestrator.waitUntilReady(hog, 90_000);

      const failure = await orchestrator.invoke(hog, { hog: true }).catch((error: unknown) => error);
      const after = await orchestrator.invoke(hog, {});
      const pods = await client.list<PodStatus>(paths.core(ns, 'pods'), `${LABELS.functionId}=${hog.id}`);

      expect(failure).toMatchObject({ errorType: 'Runtime.OutOfMemory', message: 'Runtime exceeded its memory limit' });
      expect(after.output).toBe('ok');
      expect(pods.map((pod) => pod.status?.containerStatuses?.[0]?.restartCount)).toEqual([0]);
    } finally {
      await orchestrator.remove(hog);
    }
  });

  it('runs a Node.js function in /var/task, where a relative path finds the files next to its code', async () => {
    const reader = await imaged({ id: randomUUID(), accountId: tenant, name: 'it-cwd', code: readsItsOwnCode, memory: 128, timeout: 5 });
    try {
      await orchestrator.deploy(reader, limits());
      await orchestrator.waitUntilReady(reader, 90_000);

      expect((await orchestrator.invoke(reader, {})).output).toEqual({ cwd: '/var/task', readsItself: true });
    } finally {
      await orchestrator.remove(reader);
    }
  });

  it('turns a Node.js heap hog into Runtime.OutOfMemory without restarting the container', async () => {
    // 30 s, not 10: at 0.1 CPU, V8's last collections near the heap limit once took
    // longer than 10 s, and the invocation timed out first.
    const hog = await imaged({ id: randomUUID(), accountId: tenant, name: 'it-node-hog', code: nodeHog, memory: 128, timeout: 30 });
    try {
      await orchestrator.deploy(hog, limits());
      await orchestrator.waitUntilReady(hog, 90_000);

      const failure = await orchestrator.invoke(hog, { hog: true }).catch((error: unknown) => error);
      const after = await orchestrator.invoke(hog, {});
      const pods = await client.list<PodStatus>(paths.core(ns, 'pods'), `${LABELS.functionId}=${hog.id}`);

      expect(failure).toMatchObject({ errorType: 'Runtime.OutOfMemory' });
      expect(after.output).toBe('ok');
      expect(pods.map((pod) => pod.status?.containerStatuses?.[0]?.restartCount)).toEqual([0]);
    } finally {
      await orchestrator.remove(hog);
    }
  });

  itSandboxed(`runs Node.js and Python functions inside the ${sandboxClass} sandbox, network policy intact`, async () => {
    const sandboxed = new KubernetesOrchestrator({ ...s, runtimeClass: sandboxClass! }, client);
    const fns = await Promise.all([
      ...[Runtime.NODEJS, Runtime.PYTHON].map((runtime) =>
        imaged({ id: randomUUID(), accountId: tenant, name: `it-sandbox-${runtime}`, runtime, code: kernelProbe[runtime], memory: 128, timeout: 5 }),
      ),
      imaged({ id: randomUUID(), accountId: tenant, name: 'it-sandbox-network', code: networkProbe, memory: 128, timeout: 10 }),
    ]);
    try {
      for (const f of fns) await sandboxed.deploy(f, limits());
      for (const f of fns) await sandboxed.waitUntilReady(f, 90_000);
      const outputs: unknown[] = [];
      for (const f of fns) outputs.push((await sandboxed.invoke(f, {})).output);

      expect(outputs).toEqual([
        { kernel: expect.stringContaining('gvisor') },
        { kernel: expect.stringContaining('gvisor') },
        { dnsLookup: true, kubeDnsTcp53: true, apiServer: false },
      ]);
    } finally {
      for (const f of fns) await sandboxed.remove(f);
    }
  });

  it("makes room in a full account's quota for a cold start from an instance that runs no call, refuses one at once when none can give it, and sees the quota's own refusal", async () => {
    // In gVisor where the cluster has it, so that its overhead is counted: room for two 128 MB instances, not three.
    const sized = sandboxClass ? { ...s, runtimeClass: sandboxClass } : s;
    const plan = limits({ pods: 10, cpu: '2', memory: '350Mi' });
    const account = `it-${randomUUID()}`;
    const accountNs = accountNamespace(s.namespacePrefix, account);
    const view = new PodView(client, s.namespacePrefix);
    view.start();
    const driver = new KubernetesOrchestrator(sized, client, { view });
    const [a, b, c] = await Promise.all(
      ['a', 'b', 'c'].map((letter) => imaged({ id: randomUUID(), accountId: account, name: `it-room-${letter}`, code: greeter(1), memory: 128, timeout: 5 })),
    );
    const used = async () =>
      (await client.get<{ status?: { used?: Record<string, string> } }>(paths.core(accountNs, 'resourcequotas', TENANT_QUOTA_NAME)))?.status?.used ?? {};
    const quotaUsed = async () => (await used()).pods;
    try {
      await eventually(async () => view.current, 15_000);
      // c at zero, a and b each with its instance: the quota full.
      await driver.deploy(c, plan);
      await driver.waitUntilReady(c, 90_000);
      await driver.scale(c, 0);
      await eventually(async () => (await quotaUsed()) === '0', 60_000);
      for (const f of [a, b]) await driver.deploy(f, plan);
      for (const f of [a, b]) await driver.waitUntilReady(f, 90_000);
      // What the driver counts for each instance is what the quota counts, its RuntimeClass's overhead with it.
      await eventually(async () => (await quotaUsed()) === '2', 30_000);
      const charges = (await driver.accountWorkloads(account)).filter((workload) => workload.desired > 0).map((workload) => workload.charge!);
      expect(charges).toHaveLength(2);
      const counted = await used();
      for (const resource of ['requests.memory', 'limits.memory', 'requests.cpu']) {
        expect([resource, charges[0][resource] + charges[1][resource]]).toEqual([resource, amountOf(resource, counted[resource])]);
      }

      const asked: Array<Record<string, number>> = [];
      const makeRoom = async (short: Record<string, number>) => {
        asked.push(short);
        await driver.scale(a, 0);
        return true;
      };
      let started = Date.now();
      const answer = await driver.invoke(c, { name: 'room' }, { makeRoom });
      const withRoom = Date.now() - started;

      expect(answer.output).toEqual({ version: 1, message: 'Hello room' });
      expect(asked).toEqual([expect.objectContaining({ 'requests.memory': expect.any(Number) })]);
      expect(await driver.desiredInstances(a)).toBe(0);
      // a's pod answers on for the stop's delay, then ends: then c's pod starts.
      expect(withRoom).toBeLessThan(30_000);

      // b and c now hold the room, and nothing can give it: a is refused at once, no pod asked for.
      started = Date.now();
      const refusal = await driver.invoke(a, {}, { makeRoom: async () => false }).catch((error: unknown) => error);
      const refusedIn = Date.now() - started;
      expect(refusal).toBeInstanceOf(FunctionThrottledError);
      expect(refusal).toMatchObject({ limit: 'account', message: ACCOUNT_AT_ITS_LIMIT });
      expect(await driver.desiredInstances(a)).toBe(0);
      expect(refusedIn).toBeLessThan(3_000);

      // Without the view no room is read, and the quota refuses the pod itself: that is seen, and the call refused.
      const blind = new KubernetesOrchestrator(sized, client, { pollIntervalMs: 250 });
      started = Date.now();
      await expect(blind.invoke(a, {})).rejects.toMatchObject({ limit: 'account' });
      expect(Date.now() - started).toBeLessThan(20_000);
      console.log(`A cold start at its account's quota: answered in ${withRoom} ms with room made; refused in ${refusedIn} ms without; the quota's own refusal seen in ${Date.now() - started} ms`);
    } finally {
      await view.stop();
      for (const f of [a, b, c]) await driver.remove(f).catch(() => undefined);
      await client.delete(paths.namespace(accountNs)).catch(() => undefined);
    }
  });

  it("keeps room in an account's quota for the next cold start: a cold start that leaves too little stops an instance that runs no call, which the next finds gone", async () => {
    // Room for three 128 MB instances, not four, in gVisor (168 MiB each) or not (128): a and b running, c and d at zero.
    const sized = sandboxClass ? { ...s, runtimeClass: sandboxClass } : s;
    const plan = limits({ pods: 10, cpu: '2', memory: '508Mi' });
    const instanceMi = sandboxClass ? 168 : 128;
    const account = `it-${randomUUID()}`;
    const accountNs = accountNamespace(s.namespacePrefix, account);
    const view = new PodView(client, s.namespacePrefix);
    view.start();
    const driver = new KubernetesOrchestrator(sized, client, { view });
    const [a, b, c, d] = await Promise.all(
      ['a', 'b', 'c', 'd'].map((letter) => imaged({ id: randomUUID(), accountId: account, name: `it-ahead-${letter}`, code: greeter(1), memory: 128, timeout: 5 })),
    );
    const quotaUsed = async () =>
      (await client.get<{ status?: { used?: Record<string, string> } }>(paths.core(accountNs, 'resourcequotas', TENANT_QUOTA_NAME)))?.status?.used?.pods;
    try {
      await eventually(async () => view.current, 15_000);
      for (const f of [c, d]) await driver.deploy(f, plan);
      for (const f of [c, d]) await driver.waitUntilReady(f, 90_000);
      for (const f of [c, d]) await driver.scale(f, 0);
      await eventually(async () => (await quotaUsed()) === '0', 60_000);
      for (const f of [a, b]) await driver.deploy(f, plan);
      for (const f of [a, b]) await driver.waitUntilReady(f, 90_000);
      await eventually(async () => (await quotaUsed()) === '2', 30_000);
      const charge = (await driver.accountWorkloads(account)).find((workload) => workload.functionId === a.id)!.charge!;

      // The longest idle first: a, then b.
      const asked: Array<[Record<string, number>, boolean | undefined]> = [];
      const idle = [a, b];
      const makeRoom = async (short: Record<string, number>, ahead?: boolean) => {
        asked.push([short, ahead]);
        const stopping = idle.shift();
        if (!stopping) return false;
        await driver.scale(stopping, 0);
        return true;
      };
      const room = { makeRoom, roomAheadMb: async () => 128 };
      let started = Date.now();
      expect((await driver.invoke(c, { name: 'c' }, room)).output).toEqual({ version: 1, message: 'Hello c' });
      const first = Date.now() - started;

      // c found room at once, and left too little for another 128 MB instance: a was stopped for the next.
      await eventually(async () => asked.length === 1, 10_000);
      expect(asked).toEqual([[expect.objectContaining({ 'requests.memory': (instanceMi - (508 - 3 * instanceMi)) * 1024 ** 2 }), true]]);
      expect(await driver.desiredInstances(a)).toBe(0);
      // While it goes, the view counts a's pod as the quota does, as room on its way.
      await eventually(async () => view.podsIn(accountNs).some((pod) => pod.stopping), 10_000);
      const going = view.podsIn(accountNs).find((pod) => pod.stopping)?.charge ?? {};
      for (const resource of ['pods', 'requests.memory', 'limits.memory', 'requests.cpu']) expect([resource, going[resource]]).toEqual([resource, charge[resource]]);
      await eventually(async () => (await quotaUsed()) === '2', 60_000);

      // d finds the room a gave back at once, asking for none for itself, and keeps room again, from b.
      started = Date.now();
      expect((await driver.invoke(d, { name: 'd' }, room)).output).toEqual({ version: 1, message: 'Hello d' });
      const next = Date.now() - started;
      await eventually(async () => asked.length === 2, 10_000);
      expect(asked.map(([, ahead]) => ahead)).toEqual([true, true]);
      expect(await driver.desiredInstances(b)).toBe(0);
      expect(next).toBeLessThan(15_000);
      console.log(`Room kept ahead at an account's quota: c answered in ${first} ms, a stopped for the next; d answered in ${next} ms, its room there, b stopped for the next`);
    } finally {
      await view.stop();
      for (const f of [a, b, c, d]) await driver.remove(f).catch(() => undefined);
      await client.delete(paths.namespace(accountNs)).catch(() => undefined);
    }
  });

  it('explains a missing RuntimeClass instead of waiting silently', async () => {
    const misconfigured = new KubernetesOrchestrator({ ...s, runtimeClass: 'ff-missing' }, client);
    const lost = await imaged({ id: randomUUID(), accountId: tenant, name: 'it-no-runtimeclass', code: greeter(1), timeout: 3 });
    try {
      await misconfigured.deploy(lost, limits());
      const failure = misconfigured.waitUntilReady(lost, 15_000);
      // A platform failure: the details are for the server's log, not its caller.
      await expect(failure).rejects.toBeInstanceOf(OrchestratorError);
      await expect(failure).rejects.toThrow(/no pods were created: .*RuntimeClass "ff-missing" not found/);
    } finally {
      await misconfigured.remove(lost);
    }
  });

  it('removes every resource of the function', async () => {
    await orchestrator.remove(fn);

    expect(await client.get(deploymentPath)).toBeNull();
    expect(await client.get(paths.core(ns, 'services', functionResourceName(fn.id)))).toBeNull();
    expect(await client.list(paths.core(ns, 'configmaps'), `${LABELS.functionId}=${fn.id}`)).toHaveLength(0);
  });
});

runDataDb("functions and customers' database server (ADR 0008, L3)", () => {
  jest.setTimeout(180_000);

  const address = dataDbAddress as string;
  const { settings: s, client } = devCluster({
    platformEgress: [{ cidrs: [`${address}/32`], port: 5432 }],
    // Read only when the case runs: Jest builds a skipped describe's body too, and without the server there is no CA.
    dataDbCa: dataDbRuns ? fs.readFileSync(process.env.K8S_IT_DATA_DB_CA ?? `${DEV_KUBE_DIR}/../.data-db/ca.crt`, 'utf8') : '',
  });
  const orchestrator = new KubernetesOrchestrator(s, client);
  const tenant = `it-${randomUUID()}`;
  const fn = workload({ id: randomUUID(), accountId: tenant, name: 'it-data-db', code: dataDbProbe(address), memory: 128, timeout: 10 });
  const probe = async () => (await orchestrator.invoke(fn, {})).output as { server: boolean; certificate: string; caFile: boolean };

  beforeAll(async () => {
    fn.codeImage = await inlineCodeImage(fn.code, fn.runtime, fn.accountId);
  });

  afterAll(async () => {
    await orchestrator.remove(fn).catch(() => undefined);
    await client.delete(paths.namespace(accountNamespace(s.namespacePrefix, tenant))).catch(() => undefined);
  });

  it("reaches the server on its port, the account's internet access off, and trusts its certificate through NODE_EXTRA_CA_CERTS", async () => {
    await orchestrator.deploy(fn, limits());
    await orchestrator.waitUntilReady(fn, 90_000);

    expect(await probe()).toEqual({ server: true, certificate: 'trusted', caFile: true });
  });

  it("reaches it no more once the platform's rule is gone from the account's policy, the rest unchanged", async () => {
    await new KubernetesOrchestrator({ ...s, platformEgress: [] }, client).applyTenantLimits(tenant, limits());
    let found = await probe();
    await eventually(async () => !(found = await probe()).server, 30_000);

    expect(found).toMatchObject({ server: false, caFile: true });
  });
});
