import { Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { describeError } from '../../common/describe-error';
import { KubeApi, KubeApiError } from './kube-client';
import { cpuQuantityMillicores } from './manifests';
import { FUNCTION_CONTAINER } from './naming';
import { FunctionPod, PodView } from './pod-view';

/** What the boost's end reads of the view of the pods: the driver's side of it, which tests stand in for. */
export type ToldPods = Pick<PodView, 'onPod' | 'podsOf' | 'allPods'>;

/** How long after its container started a pod still on the CPU it started with is overdue, for the operator's gauge. */
export const START_CPU_OVERDUE_MS = 60_000;

/** What the boost's end says, for the operator's metrics. */
export interface StartCpuObserver {
  /** A resize down to a pod's size's CPU, made or failed. */
  resized(lowered: boolean): void;
  /** The pods still running with the CPU they started with a minute after their container started, at each sweep. */
  overdue(pods: number): void;
}

const millicores = (quantity: string | undefined): number => (quantity === undefined ? 0 : cpuQuantityMillicores(quantity));

/** Whether a pod's spec still gives it more CPU than its size's: the limit last written, not yet the one lowered. */
export function startsWithMore(pod: FunctionPod): boolean {
  return pod.cpuAfterStart !== undefined && millicores(pod.cpuLimitSet) > millicores(pod.cpuAfterStart);
}

/** Whether a pod runs with more CPU than its size's, as the kubelet last said: a resize asked and not applied counts. */
export function runsWithMore(pod: FunctionPod): boolean {
  return pod.cpuAfterStart !== undefined && millicores(pod.cpuLimit) > millicores(pod.cpuAfterStart);
}

/**
 * When a pod's CPU is lowered to its size's: as soon as its code has loaded, which its readiness says, or `seconds`
 * after its container started, whichever comes first; none while neither is known, before its container starts.
 */
export function startCpuEndsAt(pod: FunctionPod, seconds: number, now: number): number | undefined {
  if (pod.ready) return now;
  return pod.startedAt === undefined ? undefined : pod.startedAt + seconds * 1000;
}

const keyOf = (pod: FunctionPod) => `${pod.namespace}/${pod.name}`;

/**
 * The end of the CPU a function's pod starts with. A pod made with more CPU than its size's (its template's
 * `cpuAfterStart`) has its CPU limit lowered to its size's, in place, through the pod's resize subresource, once its code
 * has loaded or a few seconds after its container started: as the view of the pods tells each change, and at a timer
 * for a pod still loading. A resize that fails is counted and tried again a little later; a sweep each minute lowers
 * whatever was missed, a backend restarted among them, and counts the pods still on their start's CPU a minute after
 * their container started. Each backend does it for every pod: a second resize to the same limit changes nothing.
 */
export class StartCpu implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StartCpu.name);
  /** The pods waiting for their timer, by namespace and name. */
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** The pods whose resize is on its way, or was made and the view has not shown yet. */
  private readonly lowering = new Set<string>();
  private readonly lowered = new Set<string>();
  private sweeper?: NodeJS.Timeout;

  constructor(
    private readonly api: KubeApi,
    private readonly view: ToldPods,
    private readonly seconds: number,
    private readonly observer?: StartCpuObserver,
    private readonly options: { sweepMs?: number; retryMs?: number; now?: () => number } = {},
  ) {
    view.onPod((pod, gone) => (gone ? this.forget(pod) : this.consider(pod)));
  }

  onModuleInit(): void {
    this.sweeper = setInterval(() => this.sweep(), this.options.sweepMs ?? 60_000);
    this.sweeper.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.sweeper);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** A pod as the view has it: lowered now, at its timer, or left alone. */
  consider(pod: FunctionPod): void {
    const key = keyOf(pod);
    if (pod.stopping || !startsWithMore(pod)) {
      this.forget(pod);
      return;
    }
    if (this.lowering.has(key) || this.lowered.has(key)) return;
    const now = this.now();
    const endsAt = startCpuEndsAt(pod, this.seconds, now);
    if (endsAt === undefined) return;
    if (endsAt <= now) {
      this.clearTimer(key);
      void this.lower(pod);
    } else if (!this.timers.has(key)) {
      this.at(key, endsAt - now, pod);
    }
  }

  /** At its timer, the pod as the view has it then, unless it is gone. */
  private at(key: string, ms: number, pod: FunctionPod): void {
    const timer = setTimeout(() => {
      this.timers.delete(key);
      const now = this.view.podsOf(pod.namespace, pod.workload).find((p) => p.name === pod.name);
      if (now) this.consider(now);
    }, ms);
    timer.unref();
    this.timers.set(key, timer);
  }

  private async lower(pod: FunctionPod): Promise<void> {
    const key = keyOf(pod);
    this.lowering.add(key);
    try {
      await this.api.resizeCpu(pod.namespace, pod.name, FUNCTION_CONTAINER, pod.cpuAfterStart!);
      this.lowered.add(key);
      this.observer?.resized(true);
    } catch (error) {
      // A pod gone needs nothing more.
      if (error instanceof KubeApiError && error.status === 404) return;
      this.observer?.resized(false);
      this.logger.warn(`Could not lower pod ${key}'s CPU to ${pod.cpuAfterStart} once started: ${describeError(error)}; tried again`);
      this.at(key, this.options.retryMs ?? 2_000, pod);
    } finally {
      this.lowering.delete(key);
    }
  }

  private forget(pod: FunctionPod): void {
    const key = keyOf(pod);
    this.clearTimer(key);
    this.lowered.delete(key);
  }

  private clearTimer(key: string): void {
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
  }

  /**
   * Every pod the view holds: one past its end and not lowered, lowered; one whose resize was made and still shows its
   * start's CPU in its spec, tried again; and the pods overdue counted.
   */
  sweep(): void {
    const now = this.now();
    let overdue = 0;
    for (const pod of this.view.allPods()) {
      if (pod.stopping) continue;
      this.lowered.delete(keyOf(pod));
      this.consider(pod);
      if (runsWithMore(pod) && pod.startedAt !== undefined && now - pod.startedAt > START_CPU_OVERDUE_MS) overdue++;
    }
    this.observer?.overdue(overdue);
  }
}
