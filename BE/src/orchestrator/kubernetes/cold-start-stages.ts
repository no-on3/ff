/**
 * Where a cold start's time goes: the five stages between a call's arrival at the driver and the moment the function
 * begins to run it, made from the moments seen on the way. The benchmark reads them, and the operator's metrics.
 *
 *   asked   the call's arrival, to the pod asked of Kubernetes (the driver's reads and writes before it)
 *   placed  to the container's start (the controllers, the scheduler, the sandbox, the network, the code's volume)
 *   booted  to the runtime listening
 *   loaded  to the function's code loaded
 *   seen    to the call given to the function (the probe, the poll, the Service's endpoints)
 */
export const STAGES = ['asked', 'placed', 'booted', 'loaded', 'seen'] as const;
export type Stage = (typeof STAGES)[number];

/**
 * The moments seen of one cold start, in milliseconds since the epoch. Only the call's arrival is always known; any
 * other may be missing, as when a pod's container never started or its runtime's line was not read.
 */
export interface ColdStartMoments {
  arrived: number;
  podAsked?: number;
  containerStarted?: number;
  listening?: number;
  loaded?: number;
  given?: number;
}

/**
 * What a runtime says its start took, since protocol 4, in the headers of its first answer and of every call it held
 * for its load, and in its "function initialized" line: when its process started, in milliseconds since the epoch; its
 * boot, to listening; and its load, to the code loaded.
 */
export interface RuntimeStart {
  startedAt: number;
  bootMs: number;
  loadMs: number;
}

/**
 * The moments a runtime's own account of its start gives: its container's start, which its process's is, to the
 * millisecond where Kubernetes gives it in whole seconds; its listening; and its code loaded.
 */
export function startMoments({ startedAt, bootMs, loadMs }: RuntimeStart): Pick<ColdStartMoments, 'containerStarted' | 'listening' | 'loaded'> {
  return { containerStarted: startedAt, listening: startedAt + bootMs, loaded: startedAt + bootMs + loadMs };
}

/** Each stage's milliseconds, and the whole wait's; undefined where a moment at either end is missing. */
export type ColdStartStages = Record<Stage | 'total', number | undefined>;

/** Each stage's two ends, in the order the stages come. */
const BOUNDS: ReadonlyArray<[Stage | 'total', keyof ColdStartMoments, keyof ColdStartMoments]> = [
  ['asked', 'arrived', 'podAsked'],
  ['placed', 'podAsked', 'containerStarted'],
  ['booted', 'containerStarted', 'listening'],
  ['loaded', 'listening', 'loaded'],
  ['seen', 'loaded', 'given'],
  ['total', 'arrived', 'given'],
];

/**
 * The stages of one cold start. A stage is known only when both its ends were seen: a missing moment leaves the two
 * stages beside it unknown, never shared out between them. An end before its start, which clocks that disagree can
 * give (Kubernetes gives a container's start in whole seconds), leaves its stage unknown too, rather than negative.
 */
export function stagesOf(moments: ColdStartMoments): ColdStartStages {
  const stages = {} as ColdStartStages;
  for (const [stage, from, to] of BOUNDS) {
    const start = moments[from];
    const end = moments[to];
    stages[stage] = start !== undefined && end !== undefined && Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : undefined;
  }
  return stages;
}

/** Fewer values than this, and no 95th percentile is claimed: with twenty, it is the second slowest. */
export const P95_MIN_VALUES = 20;

/** What a set of times says: how many, their median and the slowest; the 95th percentile from twenty on. */
export interface Summary {
  count: number;
  median?: number;
  p95?: number;
  slowest?: number;
}

/** The value at a nearest rank: the smallest of the sorted values with at least `fraction` of them at or below it. */
function nearestRank(sorted: number[], fraction: number): number {
  return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)];
}

/** Summarizes the values given, leaving out those unknown. */
export function summarize(values: ReadonlyArray<number | undefined>): Summary {
  const known = values.filter((value): value is number => value !== undefined && Number.isFinite(value)).sort((a, b) => a - b);
  if (known.length === 0) return { count: 0 };
  const middle = Math.floor(known.length / 2);
  const median = known.length % 2 === 1 ? known[middle] : (known[middle - 1] + known[middle]) / 2;
  return {
    count: known.length,
    median,
    ...(known.length >= P95_MIN_VALUES ? { p95: nearestRank(known, 0.95) } : {}),
    slowest: known[known.length - 1],
  };
}
