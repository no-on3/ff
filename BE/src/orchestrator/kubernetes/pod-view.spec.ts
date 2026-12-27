import { ANNOTATIONS, FUNCTION_CONTAINER, LABELS, LATEST_VERSION, functionResourceName, versionResourceName } from './naming';
import { FunctionPod, PodView, countedWhileStopping, functionPod } from './pod-view';
import { WatchingApi, listAnswer, until, watchLine } from './test-fixtures';

const NS = 'ff-t-abc';
const ID = '3f9c2a1e-8b7d-4c6a-9e5f-1a2b3c4d5e6f';
const LATEST = functionResourceName(ID);
const V3 = versionResourceName(ID, 3);

interface Life {
  namespace?: string;
  labels?: Record<string, string>;
  version?: string;
  phase?: string;
  ip?: string;
  scheduled?: string;
  started?: string;
  ready?: boolean;
  cpu?: string;
  /** Its container's memory, requested and limited; none said where not given. */
  memory?: string;
  runningCpu?: string;
  cpuAfterStart?: string;
  stopping?: boolean;
  /** The grace period its deletion gave it, in seconds, once told to stop. */
  grace?: number;
  overhead?: { cpu?: string; memory?: string };
}

/** A function's pod as Kubernetes gives it, at one point of its life. */
function k8sPod(name: string, life: Life = {}) {
  const conditions = [
    ...(life.scheduled ? [{ type: 'PodScheduled', status: 'True', lastTransitionTime: life.scheduled }] : []),
    ...(life.ready !== undefined ? [{ type: 'Ready', status: life.ready ? 'True' : 'False' }] : []),
  ];
  return {
    metadata: {
      name,
      namespace: life.namespace ?? NS,
      resourceVersion: '1',
      labels: life.labels ?? { [LABELS.functionId]: ID, ...(life.version ? { [LABELS.version]: life.version } : {}) },
      ...(life.cpuAfterStart ? { annotations: { [ANNOTATIONS.cpuAfterStart]: life.cpuAfterStart } } : {}),
      ...(life.stopping ? { deletionTimestamp: '2026-12-21T10:00:30Z' } : {}),
      ...(life.stopping && life.grace !== undefined ? { deletionGracePeriodSeconds: life.grace } : {}),
    },
    spec: {
      containers: [{ name: FUNCTION_CONTAINER, resources: { ...(life.memory ? { requests: { memory: life.memory } } : {}), limits: { cpu: life.cpu ?? '100m', ...(life.memory ? { memory: life.memory } : {}) } } }],
      ...(life.overhead ? { overhead: life.overhead } : {}),
    },
    status: {
      phase: life.phase ?? 'Pending',
      ...(life.ip ? { podIP: life.ip } : {}),
      conditions,
      containerStatuses: life.started
        ? [{ name: FUNCTION_CONTAINER, state: { running: { startedAt: life.started } }, ...(life.runningCpu ? { resources: { limits: { cpu: life.runningCpu } } } : {}) }]
        : [],
    },
  };
}

const observer = () => {
  const seen = { heard: 0, restarts: [] as Array<[boolean, boolean]> };
  return { seen, heard: () => seen.heard++, restarted: (relist: boolean, failed: boolean) => seen.restarts.push([relist, failed]) };
};

/** A view on the stand-in, started and current; `stop` ends it, as the backend does as it closes. */
async function started(api: WatchingApi, watchOptions = {}) {
  const watching = observer();
  const view = new PodView(api.asApi, 'ff-t-', watching, { retryMs: { first: 1, max: 4 }, ...watchOptions });
  view.start();
  await until(() => view.current && api.watches.length > 0, 'the view to be current');
  return { view, watching };
}

describe('PodView', () => {
  let view: PodView | undefined;
  afterEach(async () => {
    await view?.stop();
    view = undefined;
  });

  it("follows a pod's life, made, placed, started, ready, told to stop and gone, and tells who waits on its workload at each change", async () => {
    const api = new WatchingApi([listAnswer('10', [])]);
    ({ view } = await started(api));
    const pods = view;

    /** The workload's pods after one change sent, once its waiter has been told. */
    const after = async (life: Life | 'gone', type = 'MODIFIED'): Promise<FunctionPod[]> => {
      const told = pods.nextChange(NS, LATEST, 2_000);
      const at = Date.now();
      api.send(watchLine(life === 'gone' ? 'DELETED' : type, k8sPod('fn-a', life === 'gone' ? {} : life)));
      await told;
      // Told by the change, not by the end of its wait.
      expect(Date.now() - at).toBeLessThan(1_000);
      return pods.podsOf(NS, LATEST);
    };

    expect(await after({}, 'ADDED')).toMatchObject([{ name: 'fn-a', workload: LATEST, phase: 'Pending', ready: false, stopping: false, cpuLimit: '100m' }]);
    const [made] = view.podsOf(NS, LATEST);
    expect([made.address, made.placedAt, made.startedAt]).toEqual([undefined, undefined, undefined]);

    const scheduled = '2026-12-21T10:00:01Z';
    expect((await after({ scheduled }))[0].placedAt).toBe(Date.parse(scheduled));

    const started_ = '2026-12-21T10:00:03Z';
    expect(await after({ scheduled, phase: 'Running', ip: '10.42.0.7', started: started_, ready: false })).toMatchObject([
      { phase: 'Running', address: '10.42.0.7', startedAt: Date.parse(started_), ready: false },
    ]);
    expect(await after({ scheduled, phase: 'Running', ip: '10.42.0.7', started: started_, ready: true })).toMatchObject([{ ready: true, stopping: false }]);
    expect(await after({ scheduled, phase: 'Running', ip: '10.42.0.7', started: started_, ready: true, stopping: true })).toMatchObject([
      { ready: true, stopping: true },
    ]);
    expect(await after('gone')).toEqual([]);
  });

  it("holds a version's pods apart from $LATEST's, whether or not they carry its label, and no pod of another namespace or of no function", async () => {
    const api = new WatchingApi([
      listAnswer('10', [
        k8sPod('fn-old'),
        k8sPod('fn-new', { version: LATEST_VERSION }),
        k8sPod('fn-v3', { version: '3' }),
        k8sPod('elsewhere', { namespace: 'kube-system' }),
        k8sPod('no-function', { labels: { app: 'other' } }),
      ]),
    ]);
    ({ view } = await started(api));

    expect(view.podsOf(NS, LATEST).map((pod) => pod.name)).toEqual(['fn-old', 'fn-new']);
    expect(view.podsOf(NS, V3).map((pod) => pod.name)).toEqual(['fn-v3']);
    expect(view.podsOf('kube-system', LATEST)).toEqual([]);
    // An account's pods, every workload's; and none of another namespace whose name begins with its own.
    expect(view.podsIn(NS).map((pod) => pod.name)).toEqual(['fn-old', 'fn-new', 'fn-v3']);
    expect(view.podsIn('ff-t-ab')).toEqual([]);

    // A change to $LATEST's pods tells $LATEST's waiters only.
    let versionTold = false;
    void view.nextChange(NS, V3, 100).then(() => (versionTold = true));
    const latestTold = view.nextChange(NS, LATEST, 2_000);
    api.send(watchLine('MODIFIED', k8sPod('fn-old', { phase: 'Running' })));
    await latestTold;
    await new Promise((resolve) => setImmediate(resolve));
    expect(versionTold).toBe(false);
  });

  it("marks each change to a workload's pods, tells a wait at once of a change since the mark it gives, and says whether it was told or its time ran out", async () => {
    const api = new WatchingApi([listAnswer('10', [k8sPod('fn-a')])]);
    ({ view } = await started(api));
    const before = view.mark(NS, LATEST);
    const otherBefore = view.mark(NS, V3);

    api.send(watchLine('MODIFIED', k8sPod('fn-a', { phase: 'Running' })));
    await until(() => view!.podsOf(NS, LATEST)[0]?.phase === 'Running', 'the change');

    expect(view.mark(NS, LATEST)).toBeGreaterThan(before);
    expect(view.mark(NS, V3)).toBe(otherBefore);
    // A change since the mark: told at once, however long it would wait.
    const at = Date.now();
    expect(await view.nextChange(NS, LATEST, 10_000, { since: before })).toBe(true);
    expect(Date.now() - at).toBeLessThan(100);
    // None since: its time runs out.
    expect(await view.nextChange(NS, LATEST, 30, { since: view.mark(NS, LATEST) })).toBe(false);
  });

  it("gives every workload a newer mark when its watch is cut, as their pods may have changed unseen", async () => {
    const api = new WatchingApi([listAnswer('10', [k8sPod('fn-a')])], [{}]);
    ({ view } = await started(api, { retryMs: { first: 50, max: 50 } }));
    const [latest, version] = [view.mark(NS, LATEST), view.mark(NS, V3)];

    api.bodies[0].destroy(new Error('socket hang up'));
    await until(() => !view!.current, 'the cut');

    expect(view.mark(NS, LATEST)).toBeGreaterThan(latest);
    expect(view.mark(NS, V3)).toBeGreaterThan(version);
  });

  it("gives the CPU limit the kubelet reports once a resize has taken, else the spec's, the spec's apart, and the CPU it is lowered to", () => {
    expect(functionPod(k8sPod('fn-a', { started: '2026-12-21T10:00:03Z', cpu: '1', runningCpu: '100m' }), 'ff-t-')).toMatchObject({ cpuLimit: '100m', cpuLimitSet: '1' });
    expect(functionPod(k8sPod('fn-a', { started: '2026-12-21T10:00:03Z', cpu: '100m', runningCpu: '1' }), 'ff-t-')).toMatchObject({ cpuLimit: '1', cpuLimitSet: '100m' });
    expect(functionPod(k8sPod('fn-a', { started: '2026-12-21T10:00:03Z', cpu: '1' }), 'ff-t-')?.cpuLimit).toBe('1');
    expect(functionPod(k8sPod('fn-a', { cpu: '1', cpuAfterStart: '100m' }), 'ff-t-')?.cpuAfterStart).toBe('100m');
    expect(functionPod(k8sPod('fn-a'), 'ff-t-')).not.toHaveProperty('cpuAfterStart');
  });

  it("gives what the pod's RuntimeClass adds to it, which its quota counts, and nothing without one", () => {
    expect(functionPod(k8sPod('fn-a', { overhead: { memory: '40Mi', cpu: '25m' } }), 'ff-t-')?.overhead).toEqual({ memory: '40Mi', cpu: '25m' });
    expect(functionPod(k8sPod('fn-a'), 'ff-t-')).not.toHaveProperty('overhead');
  });

  it("gives what the pod counts against its account's quota: its container's requests and limits as its spec says them now, with its RuntimeClass's overhead", () => {
    const MIB = 1024 ** 2;
    expect(functionPod(k8sPod('fn-a', { memory: '512Mi', cpu: '1', overhead: { memory: '40Mi', cpu: '25m' } }), 'ff-t-')?.charge).toEqual({
      pods: 1,
      'requests.memory': 552 * MIB,
      'limits.cpu': 1025,
      'limits.memory': 552 * MIB,
    });
    // Its CPU limit lowered once started, as the resize writes it in its spec.
    expect(functionPod(k8sPod('fn-a', { memory: '128Mi', cpu: '72m', stopping: true }), 'ff-t-')).toMatchObject({ stopping: true, charge: { pods: 1, 'requests.memory': 128 * MIB, 'limits.cpu': 72 } });
  });

  it("says whether a pod told to stop is counted by its quota still: until its containers have ended, or its deletion's grace has passed again", () => {
    const deleted = Date.parse('2026-12-21T10:00:30Z');
    const stopping = functionPod(k8sPod('fn-a', { phase: 'Running', stopping: true, grace: 16 }), 'ff-t-')!;

    expect(stopping.stopCountedUntil).toBe(deleted + 16_000);
    expect(countedWhileStopping(stopping, deleted + 16_000)).toBe(true);
    // Stuck past its grace, as Kubernetes counts it: the quota counts it no more.
    expect(countedWhileStopping(stopping, deleted + 16_001)).toBe(false);
    // Its containers ended: the kubelet says so before the pod goes, and the quota counts it no more.
    for (const phase of ['Succeeded', 'Failed']) expect(countedWhileStopping({ ...stopping, phase }, deleted)).toBe(false);
    // Running, it is no room on its way; without a grace said, counted until it goes.
    expect(countedWhileStopping(functionPod(k8sPod('fn-a', { phase: 'Running' }), 'ff-t-')!, deleted)).toBe(false);
    expect(countedWhileStopping(functionPod(k8sPod('fn-a', { phase: 'Running', stopping: true }), 'ff-t-')!, deleted + 3_600_000)).toBe(true);
  });

  it('tells its listeners of each pod listed, changed and gone, a listener that fails leaving the others told', async () => {
    const api = new WatchingApi([listAnswer('10', [k8sPod('fn-a', { phase: 'Running' })])]);
    const watching = new PodView(api.asApi, 'ff-t-', undefined, { retryMs: { first: 1, max: 4 } });
    const told: string[] = [];
    watching.onPod(() => {
      throw new Error('a listener of its own');
    });
    watching.onPod((pod, gone) => told.push(`${pod.name} ${pod.phase}${gone ? ' gone' : ''}`));
    view = watching;
    watching.start();
    await until(() => watching.current && api.watches.length > 0, 'the view to be current');

    api.send(watchLine('ADDED', k8sPod('fn-b')));
    api.send(watchLine('MODIFIED', k8sPod('fn-b', { phase: 'Running' })));
    api.send(watchLine('DELETED', k8sPod('fn-a', { phase: 'Running' })));
    await until(() => told.length === 4, 'four pods told');

    expect(told).toEqual(['fn-a Running', 'fn-b Pending', 'fn-b Running', 'fn-a Running gone']);
    expect(watching.allPods().map((pod) => pod.name)).toEqual(['fn-b']);
  });

  it('keeps the protocol its label says the runtime speaks; none without the label, or with one that is no number', () => {
    const labelled = (protocol?: string) =>
      functionPod(k8sPod('fn-a', { labels: { [LABELS.functionId]: ID, ...(protocol !== undefined ? { [LABELS.protocol]: protocol } : {}) } }), 'ff-t-');
    expect(labelled('4')?.protocol).toBe(4);
    expect(labelled('3')?.protocol).toBe(3);
    expect([labelled(), labelled(''), labelled('four'), labelled('0')].map((pod) => pod && 'protocol' in pod)).toEqual([false, false, false, false]);
  });

  it('is not current while its watch is cut, tells its waiters so, keeps the pods it had, and is current again once the watch resumes', async () => {
    const api = new WatchingApi([listAnswer('10', [k8sPod('fn-a', { phase: 'Running' })])], [{}]);
    let watching: ReturnType<typeof observer>;
    ({ view, watching } = await started(api, { retryMs: { first: 50, max: 50 } }));
    const told = view.nextChange(NS, LATEST, 5_000);
    const at = Date.now();

    api.bodies[0].destroy(new Error('socket hang up'));
    await told;

    expect(Date.now() - at).toBeLessThan(1_000);
    expect(view.current).toBe(false);
    expect(view.podsOf(NS, LATEST).map((pod) => pod.name)).toEqual(['fn-a']);
    await until(() => view!.current, 'the view to be current again');
    expect(api.watches.map((query) => query.resourceVersion)).toEqual(['10', '10']);
    expect(api.listings).toBe(1);
    expect(watching.seen.restarts).toEqual([[false, true]]);
  });

  it('holds what a new list says when Kubernetes says the version is gone: a pod gone meanwhile dropped', async () => {
    const gone = watchLine('ERROR', { code: 410, message: 'too old resource version: 10 (20)' });
    const api = new WatchingApi([listAnswer('10', [k8sPod('fn-a'), k8sPod('fn-b')]), listAnswer('20', [k8sPod('fn-a')])], [{ play: (body) => body.push(gone) }]);
    ({ view } = await started(api));

    await until(() => api.listings === 2 && view!.current, 'the second list');

    expect(view.podsOf(NS, LATEST).map((pod) => pod.name)).toEqual(['fn-a']);
  });

  it('stops with the backend: its watch closed, no longer current, its waiters told', async () => {
    const api = new WatchingApi([listAnswer('10', [])]);
    const { view: stopping } = await started(api);
    const told = stopping.nextChange(NS, LATEST, 10_000);

    await stopping.stop();
    await told;

    expect(stopping.current).toBe(false);
    expect(api.bodies[0].destroyed).toBe(true);
  });
});
