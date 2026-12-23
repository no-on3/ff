import { KubeApi, KubeApiError } from './kube-client';
import { FunctionPod } from './pod-view';
import { START_CPU_OVERDUE_MS, StartCpu, ToldPods, runsWithMore, startCpuEndsAt, startsWithMore } from './start-cpu';

const T0 = Date.parse('2026-12-23T10:00:00Z');

/** A function's pod that starts with a whole CPU, its size's 100m; running, its code loading, unless told otherwise. */
const pod = (overrides: Partial<FunctionPod> = {}): FunctionPod => ({
  namespace: 'ff-t-abc',
  name: 'fn-a-1',
  workload: 'fn-a',
  phase: 'Running',
  startedAt: T0,
  ready: false,
  cpuLimit: '1',
  cpuLimitSet: '1',
  cpuAfterStart: '100m',
  stopping: false,
  seenAt: T0,
  ...overrides,
});

/** The view as the boost's end reads it: the pods it holds, and its listener, told by `tell`. */
class Pods implements ToldPods {
  pods = new Map<string, FunctionPod>();
  private listener?: (pod: FunctionPod, gone: boolean) => void;
  onPod(listener: (pod: FunctionPod, gone: boolean) => void): void {
    this.listener = listener;
  }
  podsOf(namespace: string, workload: string): FunctionPod[] {
    return [...this.pods.values()].filter((p) => p.namespace === namespace && p.workload === workload);
  }
  allPods(): FunctionPod[] {
    return [...this.pods.values()];
  }
  tell(p: FunctionPod, gone = false): void {
    if (gone) this.pods.delete(p.name);
    else this.pods.set(p.name, p);
    this.listener?.(p, gone);
  }
}

/** The cluster's API as the boost's end uses it: each resize asked, answered by `answer`. */
const resizing = (answer: () => Promise<void> = async () => undefined) => {
  const asked: string[] = [];
  const api = {
    resizeCpu: async (namespace: string, name: string, container: string, limit: string) => {
      asked.push(`${namespace}/${name} ${container} ${limit}`);
      return answer();
    },
  } as unknown as KubeApi;
  return { api, asked };
};

const counting = () => {
  const seen = { lowered: 0, failed: 0, overdue: [] as number[] };
  return { seen, resized: (lowered: boolean) => (lowered ? seen.lowered++ : seen.failed++), overdue: (pods: number) => seen.overdue.push(pods) };
};

/** Lets the resizes asked so far answer. */
const settle = () => jest.advanceTimersByTimeAsync(0);

describe('the CPU a pod starts with', () => {
  it("tells a pod that starts with more by its spec, and one that runs with more by the kubelet's word", () => {
    expect([pod(), pod({ cpuLimitSet: '100m' }), pod({ cpuAfterStart: undefined }), pod({ cpuLimitSet: '1000m', cpuAfterStart: '1' })].map(startsWithMore)).toEqual([
      true,
      false,
      false,
      false,
    ]);
    expect([pod({ cpuLimitSet: '100m' }), pod({ cpuLimitSet: '100m', cpuLimit: '100m' })].map(runsWithMore)).toEqual([true, false]);
  });

  it('ends once its code has loaded, or its seconds after its container started; unknown before it starts', () => {
    expect(startCpuEndsAt(pod({ ready: true }), 10, T0 + 2_000)).toBe(T0 + 2_000);
    expect(startCpuEndsAt(pod(), 10, T0 + 2_000)).toBe(T0 + 10_000);
    expect(startCpuEndsAt(pod({ startedAt: undefined, phase: 'Pending' }), 10, T0)).toBeUndefined();
  });
});

describe('StartCpu', () => {
  let pods: Pods;
  let starts: StartCpu | undefined;
  beforeEach(() => {
    jest.useFakeTimers({ now: T0 });
    pods = new Pods();
  });
  afterEach(() => {
    starts?.onModuleDestroy();
    starts = undefined;
    jest.useRealTimers();
  });

  const startCpu = (api: KubeApi, observer = counting(), view: ToldPods = pods) => {
    const made = new StartCpu(api, view, 10, observer, { sweepMs: 60_000, retryMs: 2_000 });
    made.onModuleInit();
    return made;
  };

  it("lowers a pod to its size's CPU as soon as its code has loaded, once, and counts it", async () => {
    const { api, asked } = resizing();
    const observer = counting();
    starts = startCpu(api, observer);

    pods.tell(pod());
    await settle();
    expect(asked).toEqual([]);

    jest.setSystemTime(T0 + 1_500);
    pods.tell(pod({ ready: true }));
    await settle();
    pods.tell(pod({ ready: true, seenAt: T0 + 1_600 }));
    await settle();
    expect(asked).toEqual(['ff-t-abc/fn-a-1 function 100m']);
    expect(observer.seen.lowered).toBe(1);

    // The view then shows its spec lowered: nothing more, even past its seconds.
    pods.tell(pod({ ready: true, cpuLimitSet: '100m' }));
    await jest.advanceTimersByTimeAsync(20_000);
    expect(asked).toHaveLength(1);
  });

  it('lowers a pod still loading its seconds after its container started, not before', async () => {
    const { api, asked } = resizing();
    starts = startCpu(api);
    jest.setSystemTime(T0 + 3_000);

    pods.tell(pod());
    await jest.advanceTimersByTimeAsync(6_900);
    expect(asked).toEqual([]);

    await jest.advanceTimersByTimeAsync(100);
    expect(asked).toEqual(['ff-t-abc/fn-a-1 function 100m']);
  });

  it("waits for a pod's container to start before counting its seconds", async () => {
    const { api, asked } = resizing();
    starts = startCpu(api);

    pods.tell(pod({ phase: 'Pending', startedAt: undefined }));
    await jest.advanceTimersByTimeAsync(30_000);
    expect(asked).toEqual([]);

    pods.tell(pod({ startedAt: T0 + 30_000 }));
    await jest.advanceTimersByTimeAsync(10_000);
    expect(asked).toEqual(['ff-t-abc/fn-a-1 function 100m']);
  });

  it("leaves alone a pod at its size's CPU, one made without more, one told to stop, and one gone before its time", async () => {
    const { api, asked } = resizing();
    starts = startCpu(api);

    pods.tell(pod({ name: 'fn-a-2', ready: true, cpuLimitSet: '100m', cpuLimit: '100m' }));
    pods.tell(pod({ name: 'fn-a-3', ready: true, cpuAfterStart: undefined, cpuLimit: '100m', cpuLimitSet: '100m' }));
    pods.tell(pod({ name: 'fn-a-4', ready: true, stopping: true }));
    pods.tell(pod({ name: 'fn-a-5' }));
    pods.tell(pod({ name: 'fn-a-5' }), true);
    await jest.advanceTimersByTimeAsync(20_000);

    expect(asked).toEqual([]);
  });

  it('counts a resize that fails and tries it again a little later; one of a pod gone is neither', async () => {
    const answers = [new KubeApiError(500, 'InternalError', 'etcd timed out'), undefined, new KubeApiError(404, 'NotFound', 'pods "fn-a-2" not found')];
    const { api, asked } = resizing(async () => {
      const answer = answers.shift();
      if (answer) throw answer;
    });
    const observer = counting();
    starts = startCpu(api, observer);

    pods.tell(pod({ ready: true }));
    await settle();
    expect([asked.length, observer.seen.failed, observer.seen.lowered]).toEqual([1, 1, 0]);

    await jest.advanceTimersByTimeAsync(2_000);
    expect([asked.length, observer.seen.failed, observer.seen.lowered]).toEqual([2, 1, 1]);

    pods.tell(pod({ name: 'fn-a-2', ready: true }));
    await jest.advanceTimersByTimeAsync(10_000);
    expect([asked.length, observer.seen.failed, observer.seen.lowered]).toEqual([3, 1, 1]);
  });

  it('two backends lower the same pod to the same limit, each once: the second write changes nothing', async () => {
    const { api, asked } = resizing();
    const other = new Pods();
    starts = startCpu(api);
    const second = startCpu(api, counting(), other);

    pods.tell(pod({ ready: true }));
    other.tell(pod({ ready: true }));
    await settle();
    second.onModuleDestroy();

    expect(asked).toEqual(['ff-t-abc/fn-a-1 function 100m', 'ff-t-abc/fn-a-1 function 100m']);
  });

  it('sweeps each minute: lowers a pod it was never told of, and writes again one whose spec still shows its start', async () => {
    const { api, asked } = resizing();
    starts = startCpu(api);
    // Held before the boost's end listened, as when it starts with a backend: never told.
    pods.pods.set('fn-a-1', pod({ ready: true }));

    await jest.advanceTimersByTimeAsync(START_CPU_OVERDUE_MS - 1);
    expect(asked).toEqual([]);
    await jest.advanceTimersByTimeAsync(1);
    expect(asked).toEqual(['ff-t-abc/fn-a-1 function 100m']);

    // A minute on, the view still shows its spec at its start's CPU.
    await jest.advanceTimersByTimeAsync(START_CPU_OVERDUE_MS);
    expect(asked).toHaveLength(2);
  });

  it("counts, at each sweep, the pods the kubelet still runs on their start's CPU a minute after their container started", async () => {
    const { api, asked } = resizing();
    const observer = counting();
    starts = startCpu(api, observer);
    const lowered = { ready: true, cpuLimitSet: '100m' };
    pods.pods.set('fn-a-1', pod({ name: 'fn-a-1', ...lowered, startedAt: T0 - 1_000 }));
    pods.pods.set('fn-a-2', pod({ name: 'fn-a-2', ...lowered, startedAt: T0 + 30_000 }));
    pods.pods.set('fn-a-3', pod({ name: 'fn-a-3', ...lowered, cpuLimit: '100m', startedAt: T0 - 1_000 }));
    pods.pods.set('fn-a-4', pod({ name: 'fn-a-4', ...lowered, startedAt: T0 - 1_000, stopping: true }));

    await jest.advanceTimersByTimeAsync(START_CPU_OVERDUE_MS);
    pods.pods.delete('fn-a-1');
    await jest.advanceTimersByTimeAsync(START_CPU_OVERDUE_MS);

    // fn-a-1 61 s after its start, then gone; fn-a-2 30 s, then 90 s; fn-a-3 applied; fn-a-4 stopping.
    expect(observer.seen.overdue).toEqual([1, 1]);
    expect(asked).toEqual([]);
  });
});
