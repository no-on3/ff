/**
 * L3: the CPU a function's pod starts with, against the live dev cluster, in the gVisor sandbox where
 * hack/k8s/test-it.sh finds its RuntimeClass: a pod made at a whole CPU, lowered in place to its size's by the backend
 * once its code has loaded or a few seconds after its container started; what a handler gets done before and after;
 * an account's quota with room for each of its pods starting at once; a pod the boost doesn't concern left as it was.
 *   hack/k8s/test-it.sh start-cpu
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Runtime } from '../../functions/entities/function.entity';
import { eventually, inlineCodeImage } from '../../functions/test-fixtures';
import { FunctionWorkload, TenantLimits } from '../orchestrator.types';
import { KubeApi, KubeClient, paths } from './kube-client';
import { KubernetesOrchestrator } from './kubernetes.orchestrator';
import { cpuQuantityMillicores, TENANT_QUOTA_NAME } from './manifests';
import { ANNOTATIONS, FUNCTION_CONTAINER, LABELS, accountNamespace, functionResourceName } from './naming';
import { PodView } from './pod-view';
import { StartCpu } from './start-cpu';
import { DEV_KUBE_DIR, devCluster, tenant as limits, workload } from './test-fixtures';

const run = process.env.K8S_IT === '1' ? describe : describe.skip;
// Set by hack/k8s/test-it.sh when the gvisor RuntimeClass exists (hack/k8s/gvisor-up.sh); without it the pods run
// without a sandbox, which follows a resize as well.
const runtimeClass = process.env.K8S_IT_RUNTIME_CLASS ?? '';
const BOOST = { millicores: 1000, seconds: 10 };
// The figures measured, one line each, for the record: beside the cold start benchmark's, which hack/k8s/test-it.sh runs after.
const FIGURES = path.resolve(DEV_KUBE_DIR, '../.cold-start/l3/start-cpu.jsonl');

function record(what: string, figures: object): void {
  fs.mkdirSync(path.dirname(FIGURES), { recursive: true });
  fs.appendFileSync(FIGURES, JSON.stringify({ at: new Date().toISOString(), what, sandbox: runtimeClass || 'none', ...figures }) + '\n');
}

// How much a handler gets done in a window of the wall clock: rounds of work per millisecond, read inside the pod.
const loop = `
export async function handler(event: { ms?: number }) {
  const ms = event.ms ?? 2000;
  const started = performance.now();
  let rounds = 0;
  let x = 0;
  while (performance.now() - started < ms) {
    for (let i = 0; i < 1000; i++) x = (x * 31 + i) % 1000003;
    rounds++;
  }
  return { perMs: rounds / ms, x };
}`;

const greeter = `
export async function handler() {
  return 'hello';
}`;

// Sleeps while it loads, longer than the boost lasts for a pod still loading, well within the runtime's 10 s for a load.
const slowLoader = `import time

time.sleep(6)


def handler(event, context):
    return "loaded"
`;

interface Pod {
  metadata: { name: string; annotations?: Record<string, string>; deletionTimestamp?: string };
  spec: { containers: Array<{ name: string; resources: { requests?: { cpu?: string }; limits?: { cpu?: string } } }> };
  status?: { qosClass?: string; containerStatuses?: Array<{ name: string; resources?: { limits?: { cpu?: string } } }> };
}

interface Deployment {
  status?: { readyReplicas?: number; conditions?: Array<{ type: string; status: string; message?: string }> };
}

interface Quota {
  spec?: { hard?: Record<string, string> };
  status?: { used?: Record<string, string> };
}

const millicores = (quantity: string | undefined) => (quantity === undefined ? undefined : cpuQuantityMillicores(quantity));

/** A pod's function container's CPU, in millicores: its request and its limit as its spec says, and the limit it runs with. */
function cpuOf(pod: Pod) {
  const spec = pod.spec.containers.find((c) => c.name === FUNCTION_CONTAINER)!.resources;
  const status = pod.status?.containerStatuses?.find((c) => c.name === FUNCTION_CONTAINER)?.resources;
  return {
    request: millicores(spec.requests?.cpu),
    limit: millicores(spec.limits?.cpu),
    running: millicores(status?.limits?.cpu),
    afterStart: pod.metadata.annotations?.[ANNOTATIONS.cpuAfterStart],
    qos: pod.status?.qosClass,
  };
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** Each resize the boost's end asks for: the pod, when, and whether its code had loaded and when its container started, as the view said. */
interface Resize {
  pod: string;
  at: number;
  ready: boolean;
  startedAt?: number;
}

run('the CPU a pod starts with, against the dev cluster (L3)', () => {
  jest.setTimeout(240_000);

  const { settings: s, client } = devCluster({ runtimeClass });
  const atSize = new KubernetesOrchestrator(s, client);
  const boosted = new KubernetesOrchestrator({ ...s, startCpu: BOOST }, client);
  const tenant = `it-${randomUUID()}`;
  const ns = accountNamespace(s.namespacePrefix, tenant);
  const small = `it-${randomUUID()}`;
  const smallNs = accountNamespace(s.namespacePrefix, small);
  // What each case made, undone once it ends: the node holds few pods, and the boost's end of one case would race another's.
  const undo: Array<() => Promise<unknown>> = [];

  const imaged = async (overrides: Partial<FunctionWorkload>): Promise<FunctionWorkload> => {
    const made = workload({ id: randomUUID(), accountId: tenant, memory: 128, timeout: 10, ...overrides });
    return { ...made, codeImage: await inlineCodeImage(made.code, made.runtime, made.accountId) };
  };
  const deployed = async (driver: KubernetesOrchestrator, fn: FunctionWorkload, plan: TenantLimits = limits()) => {
    undo.push(() => driver.remove(fn));
    await driver.deploy(fn, plan);
    await driver.waitUntilReady(fn, 90_000);
    return fn;
  };
  const podsOf = async (fn: FunctionWorkload) =>
    (await client.list<Pod>(paths.core(accountNamespace(s.namespacePrefix, fn.accountId), 'pods'), `${LABELS.functionId}=${fn.id}`)).filter(
      (pod) => !pod.metadata.deletionTimestamp,
    );
  const onlyPod = async (fn: FunctionWorkload) => {
    const pods = await podsOf(fn);
    expect(pods).toHaveLength(1);
    return pods[0];
  };
  /** The loop's rate in the function's one pod: the median of three calls of 2 s each. */
  const rate = async (driver: KubernetesOrchestrator, fn: FunctionWorkload) => {
    const rates: number[] = [];
    for (let i = 0; i < 3; i++) rates.push(((await driver.invoke(fn, { ms: 2000 })).output as { perMs: number }).perMs);
    return median(rates);
  };

  /**
   * The boost's end as the backend runs it, from a view of the pods of its own, started after it so that it is told of
   * the pods already there as a backend just started is: each resize it asks for recorded, with the view's pod then.
   */
  const ends = async (seconds: number) => {
    const view = new PodView(client, s.namespacePrefix);
    const resizes: Resize[] = [];
    const failures: number[] = [];
    const api = Object.assign(Object.create(client) as KubeClient, {
      resizeCpu: async (namespace: string, pod: string, container: string, limit: string) => {
        const seen = view.allPods().find((p) => p.namespace === namespace && p.name === pod);
        resizes.push({ pod, at: Date.now(), ready: seen?.ready ?? false, startedAt: seen?.startedAt });
        return client.resizeCpu(namespace, pod, container, limit);
      },
    }) as KubeApi;
    const startCpu = new StartCpu(api, view, seconds, {
      resized: (lowered) => {
        if (!lowered) failures.push(Date.now());
      },
      overdue: () => undefined,
    });
    view.start();
    await eventually(async () => view.current, 15_000);
    undo.push(async () => {
      startCpu.onModuleDestroy();
      await view.stop();
    });
    return { resizes, failures, view };
  };

  afterEach(async () => {
    for (const step of undo.splice(0).reverse()) await step().catch(() => undefined);
  });

  afterAll(async () => {
    for (const namespace of [ns, smallNs]) await client.delete(paths.namespace(namespace)).catch(() => undefined); // allowed: managed ff-t-* namespaces
  });

  it("starts a 128 MB pod at a whole CPU, Burstable, its request its size's less a millicore, and lowers it in place to its size's; a loop inside runs at a whole CPU before and as in a pod made at its size after", async () => {
    const reference = await deployed(atSize, await imaged({ name: 'it-boost-reference', code: loop }));
    const fn = await deployed(boosted, await imaged({ name: 'it-boost-loop', code: loop }));
    const before = cpuOf(await onlyPod(fn));
    const atSizeRate = await rate(atSize, reference);
    // Nothing ends the boost yet: the pod keeps its whole CPU until the boost's end starts below.
    const boostedRate = await rate(boosted, fn);

    const { resizes } = await ends(BOOST.seconds);
    await eventually(async () => cpuOf(await onlyPod(fn)).running === 100, 15_000, 250);
    // From the resize's write to the kubelet saying it applied it, to within the check's quarter of a second.
    const appliedInMs = Date.now() - resizes[0].at;
    const after = cpuOf(await onlyPod(fn));
    const loweredRate = await rate(boosted, fn);

    expect(cpuOf(await onlyPod(reference))).toEqual({ request: 100, limit: 100, running: 100, afterStart: undefined, qos: 'Guaranteed' });
    expect(before).toEqual({ request: 99, limit: 1000, running: 1000, afterStart: '100m', qos: 'Burstable' });
    expect(after).toEqual({ request: 99, limit: 100, running: 100, afterStart: '100m', qos: 'Burstable' });
    // Told of the pod as the view listed it, its code loaded: lowered at once, and once.
    expect(resizes.map((r) => r.ready)).toEqual([true]);
    const tenth = (rate: number) => Math.round(rate * 10) / 10;
    const rates = { atSize: tenth(atSizeRate), boosted: tenth(boostedRate), lowered: tenth(loweredRate) };
    record("the loop's rounds a millisecond, a pod made at 100m, one at a whole CPU, the same lowered to 100m; ms to the lowered limit applied", { ...rates, appliedInMs });
    // A tenth of a CPU against a whole one: about ten times less done in the same time.
    expect({ ...rates, boostedOverAtSize: boostedRate / atSizeRate > 5 }).toEqual({ ...rates, boostedOverAtSize: true });
    // Once lowered, what a pod made at its size gets: no less, the CPU its plan sells, and no more.
    expect({ ...rates, loweredOverAtSize: loweredRate / atSizeRate > 0.7 && loweredRate / atSizeRate < 1.5 }).toEqual({ ...rates, loweredOverAtSize: true });
  });

  it("lowers a pod as soon as its code has loaded, and one still loading the boost's seconds after its container started, which then loads as before", async () => {
    const seconds = 3;
    const { resizes, failures } = await ends(seconds);
    const fast = await deployed(boosted, await imaged({ name: 'it-boost-fast', code: greeter }));
    const slow = await deployed(boosted, await imaged({ name: 'it-boost-slow', runtime: Runtime.PYTHON, code: slowLoader }));
    await eventually(async () => resizes.length >= 2, 15_000, 250);
    const [fastPod, slowPod] = [await onlyPod(fast), await onlyPod(slow)];

    const atLoad = resizes.find((r) => r.pod === fastPod.metadata.name)!;
    const atTimer = resizes.find((r) => r.pod === slowPod.metadata.name)!;
    expect([resizes.length, failures.length]).toEqual([2, 0]);
    expect([atLoad.ready, atTimer.ready]).toEqual([true, false]);
    // Its container's start in whole seconds, as Kubernetes keeps it: the timer from it, plus the view's and the call's time.
    const afterStart = atTimer.at - atTimer.startedAt!;
    record("a pod still loading, lowered this many ms after its container's start in whole seconds", { afterStart, seconds });
    expect({ afterStart, inBound: afterStart >= seconds * 1000 && afterStart < seconds * 1000 + 2000 }).toEqual({ afterStart, inBound: true });
    await eventually(async () => cpuOf(await onlyPod(slow)).running === 100 && cpuOf(await onlyPod(fast)).running === 100, 15_000, 250);
    expect((await boosted.invoke(slow, {})).output).toBe('loaded');
    expect((await boosted.invoke(fast, {})).output).toBe('hello');
  });

  it("starts as many pods at once as a small plan allows, each at a whole CPU, none refused by the account's quota, whose CPU limits then fall back as each is lowered", async () => {
    // Four pods, one CPU: the quota's CPU limit the plan's CPU and a whole CPU for each pod, 5.
    const plan = limits({ pods: 4, cpu: '1', memory: '1Gi' });
    const fn = await deployed(boosted, await imaged({ accountId: small, name: 'it-boost-plan', code: greeter, maxInstances: 4 }), plan);
    const deployment = paths.apps(smallNs, 'deployments', functionResourceName(fn.id));
    const quota = paths.core(smallNs, 'resourcequotas', TENANT_QUOTA_NAME);
    const refusals = new Set<string>();
    let peak = 0;

    await boosted.scale(fn, 4);
    await eventually(
      async () => {
        const [now, used] = [await client.get<Deployment>(deployment), await client.get<Quota>(quota)];
        const failure = now?.status?.conditions?.find((c) => c.type === 'ReplicaFailure' && c.status === 'True');
        if (failure) refusals.add(failure.message ?? 'ReplicaFailure');
        peak = Math.max(peak, millicores(used?.status?.used?.['limits.cpu']) ?? 0);
        return now?.status?.readyReplicas === 4;
      },
      120_000,
      250,
    );
    const hard = (await client.get<Quota>(quota))?.spec?.hard ?? {};
    const pods = await podsOf(fn);

    expect([...refusals]).toEqual([]);
    expect([millicores(hard['limits.cpu']), millicores(hard['requests.cpu'])]).toEqual([5000, 1000]);
    expect(pods.map((pod) => cpuOf(pod).limit)).toEqual([1000, 1000, 1000, 1000]);
    // Each pod counted at its whole CPU, and the sandbox's overhead for each, while they start.
    expect({ peak, eachAtACpu: peak >= 4000 && peak <= 5000 }).toEqual({ peak, eachAtACpu: true });
    record("four pods at once: the quota's CPU limits used at most, in millicores, of its hard limit", { peak, hard: millicores(hard['limits.cpu']) });

    await ends(BOOST.seconds);
    await eventually(async () => (millicores((await client.get<Quota>(quota))?.status?.used?.['limits.cpu']) ?? 0) <= 1000, 30_000, 500);
    expect((await podsOf(fn)).map((pod) => cpuOf(pod).running)).toEqual([100, 100, 100, 100]);
  });

  it("leaves a pod whose size has the boost's CPU or more as it was: Guaranteed, its request its limit, never resized", async () => {
    // The dev cluster's node can't hold a pod of 1,769 MB, a whole CPU's size: a boost of the 128 MB size's own CPU, 100m,
    // takes the same path.
    const atItsSize = new KubernetesOrchestrator({ ...s, startCpu: { millicores: 100, seconds: BOOST.seconds } }, client);
    const { resizes } = await ends(BOOST.seconds);
    const fn = await deployed(atItsSize, await imaged({ name: 'it-boost-untouched', code: greeter }));
    // Its code loaded: a boosted pod would be lowered within a second or so.
    await new Promise((resolve) => setTimeout(resolve, 3000));

    expect(cpuOf(await onlyPod(fn))).toEqual({ request: 100, limit: 100, running: 100, afterStart: undefined, qos: 'Guaranteed' });
    expect(resizes.filter((r) => r.pod.startsWith(functionResourceName(fn.id)))).toEqual([]);
    expect((await atItsSize.invoke(fn, {})).output).toBe('hello');
  });
});
