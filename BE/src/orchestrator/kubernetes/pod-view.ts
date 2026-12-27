import { Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { KubeApi } from './kube-client';
import { watch, WatchEventType } from './kube-watch';
import { QuotaAmounts } from '../orchestrator.types';
import { ANNOTATIONS, FUNCTION_CONTAINER, LABELS, isVersionLabelled, workloadResourceName } from './naming';
import { Resources, podCharge } from './quota-room';

/** A function's pod, as the view holds it: what a wait for an instance, and a start's stages, need of it. */
export interface FunctionPod {
  namespace: string;
  name: string;
  /** The workload it belongs to, by its Deployment's name: a function's $LATEST, or one of its versions. */
  workload: string;
  /** Pending, Running, Succeeded, Failed or Unknown. */
  phase: string;
  /** Its address in the cluster, from when the kubelet gives it one. */
  address?: string;
  /** When the scheduler placed it on a node, in whole seconds as Kubernetes keeps conditions. */
  placedAt?: number;
  /** When the function's container last started, in whole seconds as Kubernetes keeps it. */
  startedAt?: number;
  /** Whether its readiness probe passes. */
  ready: boolean;
  /** The CPU limit its container runs with: the one the kubelet reports once a resize has taken, else its spec's. */
  cpuLimit?: string;
  /** The CPU limit its spec asks for, the last one written, which the kubelet may not have applied yet. */
  cpuLimitSet?: string;
  /** On a pod that starts with more CPU than its size's: its size's, the limit it is lowered to once started. */
  cpuAfterStart?: string;
  /** The protocol its runtime speaks, from its label; none for a pod whose image's tag didn't say, or made before the label. */
  protocol?: number;
  /** What its RuntimeClass adds to its requests and limits, gVisor's sandbox, which its quota counts too; none without one. */
  overhead?: { cpu?: string; memory?: string };
  /**
   * What it counts against its account's quota: its container's requests and limits as its spec says them now, its
   * CPU limit lowered once started, with its RuntimeClass's overhead; none without them.
   */
  charge?: QuotaAmounts;
  /** Whether it has been told to stop: it may answer a little longer, and takes no new call. */
  stopping: boolean;
  /**
   * Once told to stop: when its quota stops counting it, gone or not, on the API server's clock: its deletion's time
   * and its grace period again, as Kubernetes stops counting a pod stuck stopping.
   */
  stopCountedUntil?: number;
  /** When the view learned of it as it is, on the backend's clock. */
  seenAt: number;
}

/** What the view says of its watch, for the operator's metrics. */
export interface PodViewObserver {
  heard(): void;
  restarted(relist: boolean, failed: boolean): void;
}

/** What a wait needs of the view: the driver's side of it, which tests stand in for. */
export interface PodWatch {
  /** Whether it holds the pods as Kubernetes last said them; while not, waits read Kubernetes themselves. */
  readonly current: boolean;
  podsOf(namespace: string, workload: string): FunctionPod[];
  /** The pods of every workload in the namespace, an account's: those told to stop among them, which its quota still counts. */
  podsIn(namespace: string): FunctionPod[];
  /** A number that grows with each change to the workload's pods, and with each time the view stops being current. */
  mark(namespace: string, workload: string): number;
  /**
   * Resolves true when the workload's pods next change, or have changed since `since` (a mark), or the view stops
   * being current; false after `ms`.
   */
  nextChange(namespace: string, workload: string, ms: number, options?: { since?: number; signal?: AbortSignal }): Promise<boolean>;
}

interface K8sPod {
  metadata: {
    name: string;
    namespace?: string;
    resourceVersion?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    deletionTimestamp?: string;
    deletionGracePeriodSeconds?: number;
  };
  spec?: { containers?: Array<{ name: string; resources?: Resources }>; overhead?: { cpu?: string; memory?: string } };
  status?: {
    phase?: string;
    podIP?: string;
    conditions?: Array<{ type: string; status: string; lastTransitionTime?: string }>;
    containerStatuses?: Array<{ name: string; state?: { running?: { startedAt?: string } }; resources?: { limits?: { cpu?: string } } }>;
  };
}

const time = (stamp: string | undefined): number | undefined => {
  const ms = stamp ? Date.parse(stamp) : NaN;
  return Number.isNaN(ms) ? undefined : ms;
};

const condition = (pod: K8sPod, type: string) => pod.status?.conditions?.find((c) => c.type === type && c.status === 'True');

/** The protocol a pod's label says its runtime speaks, as an entry's field; none without a label, or with one that isn't a number. */
function protocolOf(labels: Record<string, string> | undefined): Pick<FunctionPod, 'protocol'> {
  const protocol = Number(labels?.[LABELS.protocol] ?? NaN);
  return Number.isInteger(protocol) && protocol > 0 ? { protocol } : {};
}

/** The workload a pod belongs to, from its labels; none for a pod without FF's function label. */
export function workloadOf(labels: Record<string, string> | undefined): string | undefined {
  const id = labels?.[LABELS.functionId];
  if (!id) return undefined;
  return workloadResourceName({ id, version: isVersionLabelled(labels) ? Number(labels[LABELS.version]) : undefined });
}

/** A pod from Kubernetes, as the view holds it; none when it is no function's or is in no account's namespace. */
export function functionPod(pod: K8sPod, namespacePrefix: string, now = Date.now()): FunctionPod | undefined {
  const namespace = pod.metadata.namespace;
  const workload = workloadOf(pod.metadata.labels);
  if (!namespace?.startsWith(namespacePrefix) || !workload) return undefined;
  const status = pod.status?.containerStatuses?.find((c) => c.name === FUNCTION_CONTAINER);
  const spec = pod.spec?.containers?.find((c) => c.name === FUNCTION_CONTAINER);
  return {
    namespace,
    name: pod.metadata.name,
    workload,
    phase: pod.status?.phase ?? 'Pending',
    address: pod.status?.podIP || undefined,
    placedAt: time(condition(pod, 'PodScheduled')?.lastTransitionTime),
    startedAt: time(status?.state?.running?.startedAt),
    ready: condition(pod, 'Ready') !== undefined,
    cpuLimit: status?.resources?.limits?.cpu ?? spec?.resources?.limits?.cpu,
    cpuLimitSet: spec?.resources?.limits?.cpu,
    ...(pod.metadata.annotations?.[ANNOTATIONS.cpuAfterStart] ? { cpuAfterStart: pod.metadata.annotations[ANNOTATIONS.cpuAfterStart] } : {}),
    ...protocolOf(pod.metadata.labels),
    ...(pod.spec?.overhead ? { overhead: { ...pod.spec.overhead } } : {}),
    ...(spec?.resources ? { charge: podCharge(spec.resources, pod.spec?.overhead) } : {}),
    stopping: pod.metadata.deletionTimestamp !== undefined,
    ...stopCounted(pod.metadata),
    seenAt: now,
  };
}

function stopCounted({ deletionTimestamp, deletionGracePeriodSeconds }: K8sPod['metadata']): Pick<FunctionPod, 'stopCountedUntil'> {
  const deletion = time(deletionTimestamp);
  return deletion === undefined || deletionGracePeriodSeconds === undefined ? {} : { stopCountedUntil: deletion + deletionGracePeriodSeconds * 1000 };
}

/**
 * Whether a pod told to stop is still counted by its account's quota, which counts it until it has gone, as room on
 * its way: not once its containers have ended (Succeeded or Failed), which the kubelet says before the pod goes, nor
 * past its deletion's grace, as Kubernetes counts a pod stuck stopping.
 */
export function countedWhileStopping(pod: FunctionPod, now = Date.now()): boolean {
  if (!pod.stopping || pod.phase === 'Succeeded' || pod.phase === 'Failed') return false;
  return pod.stopCountedUntil === undefined || now <= pod.stopCountedUntil;
}

const key = (namespace: string, workload: string) => `${namespace}/${workload}`;

/**
 * One watch of the functions' pods, in every account's namespace, for as long as the backend runs; the pods held in
 * memory by workload, and whoever waits on a workload told when its pods change. While the watch is down, the view
 * is not current: `current` says so, and waits fall back to reading Kubernetes. Started with the backend, and stopped
 * as it closes.
 */
export class PodView implements PodWatch, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PodView.name);
  private readonly workloads = new Map<string, Map<string, FunctionPod>>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly listeners: Array<(pod: FunctionPod, gone: boolean) => void> = [];
  /** Each workload's mark at its last change, and every workload's at the view's last stop or list. */
  private readonly changedAt = new Map<string, number>();
  private allChangedAt = 0;
  private changes = 0;
  private controller?: AbortController;
  private running?: Promise<void>;
  private listedOnce = false;
  private up = false;

  constructor(
    private readonly api: KubeApi,
    private readonly namespacePrefix: string,
    private readonly observer?: PodViewObserver,
    /** How long one watch stays open, and how long it may be silent: Kubernetes' defaults but for tests. */
    private readonly watchOptions: { timeoutSeconds?: number; silenceMs?: number; retryMs?: { first: number; max: number } } = {},
  ) {}

  /** Whether the view holds the pods as Kubernetes last said them: listed, and its watch not broken since. */
  get current(): boolean {
    return this.listedOnce && this.up;
  }

  start(): void {
    if (this.controller) return;
    this.controller = new AbortController();
    this.running = watch<K8sPod>(
      this.api,
      { path: '/api/v1/pods', labelSelector: LABELS.functionId, ...this.watchOptions },
      {
        listed: (items) => this.listed(items),
        changed: (type, pod) => this.update(type, pod),
        heard: () => {
          if (!this.up) this.logger.log("Watching the functions' pods");
          this.up = true;
          this.observer?.heard();
        },
        restarted: (relist, reason, failed) => {
          this.observer?.restarted(relist, failed);
          if (!failed && !relist) return;
          if (this.up) this.logger.warn(`The watch of the functions' pods stopped (${reason}); it starts again`);
          this.up = false;
          this.tellAll();
        },
      },
      this.controller.signal,
    );
  }

  onModuleInit(): void {
    this.start();
  }

  onModuleDestroy(): Promise<void> {
    return this.stop();
  }

  async stop(): Promise<void> {
    this.controller?.abort();
    await this.running;
    this.controller = undefined;
    this.running = undefined;
    this.up = false;
    this.tellAll();
  }

  /** The workload's pods, as last seen. */
  podsOf(namespace: string, workload: string): FunctionPod[] {
    return [...(this.workloads.get(key(namespace, workload))?.values() ?? [])];
  }

  podsIn(namespace: string): FunctionPod[] {
    return [...this.workloads.entries()].filter(([at]) => at.startsWith(`${namespace}/`)).flatMap(([, pods]) => [...pods.values()]);
  }

  /** Every function's pods, as last seen. */
  allPods(): FunctionPod[] {
    return [...this.workloads.values()].flatMap((pods) => [...pods.values()]);
  }

  /** `listener` told of each pod as the view learns of it, listed or changed, and of each pod gone. */
  onPod(listener: (pod: FunctionPod, gone: boolean) => void): void {
    this.listeners.push(listener);
  }

  mark(namespace: string, workload: string): number {
    return Math.max(this.changedAt.get(key(namespace, workload)) ?? 0, this.allChangedAt);
  }

  /** As PodWatch says; `signal` ends the wait too, as a change would. */
  nextChange(namespace: string, workload: string, ms: number, { since, signal }: { since?: number; signal?: AbortSignal } = {}): Promise<boolean> {
    if (since !== undefined && this.mark(namespace, workload) > since) return Promise.resolve(true);
    return new Promise((resolve) => {
      const id = key(namespace, workload);
      const set = this.waiters.get(id) ?? new Set();
      this.waiters.set(id, set);
      const end = (told: boolean) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        set.delete(done);
        if (set.size === 0 && this.waiters.get(id) === set) this.waiters.delete(id);
        resolve(told);
      };
      const done = () => end(true);
      const timer = setTimeout(() => end(false), ms);
      signal?.addEventListener('abort', done, { once: true });
      set.add(done);
      if (signal?.aborted) done();
    });
  }

  private listed(items: K8sPod[]): void {
    this.workloads.clear();
    // tellAll() below gives every workload a newer mark than any of these.
    this.changedAt.clear();
    const now = Date.now();
    for (const item of items) {
      const pod = functionPod(item, this.namespacePrefix, now);
      if (pod) this.hold(pod);
    }
    this.listedOnce = true;
    this.up = true;
    this.tellAll();
    for (const pod of this.allPods()) this.told(pod, false);
  }

  private update(type: WatchEventType, item: K8sPod): void {
    const pod = functionPod(item, this.namespacePrefix);
    if (!pod) return;
    const id = key(pod.namespace, pod.workload);
    if (type === 'DELETED') {
      const pods = this.workloads.get(id);
      pods?.delete(pod.name);
      if (pods?.size === 0) this.workloads.delete(id);
    } else {
      this.hold(pod);
    }
    this.tell(id);
    this.told(pod, type === 'DELETED');
  }

  /** A listener's failure is its own: the view goes on. */
  private told(pod: FunctionPod, gone: boolean): void {
    for (const listener of this.listeners) {
      try {
        listener(pod, gone);
      } catch (error) {
        this.logger.error(`A listener of the functions' pods failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private hold(pod: FunctionPod): void {
    const id = key(pod.namespace, pod.workload);
    const pods = this.workloads.get(id) ?? new Map<string, FunctionPod>();
    pods.set(pod.name, pod);
    this.workloads.set(id, pods);
  }

  private tell(id: string): void {
    this.changedAt.set(id, ++this.changes);
    this.wake(id);
  }

  private tellAll(): void {
    this.allChangedAt = ++this.changes;
    for (const id of [...this.waiters.keys()]) this.wake(id);
  }

  private wake(id: string): void {
    for (const done of [...(this.waiters.get(id) ?? [])]) done();
  }
}
