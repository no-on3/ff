import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import { ColdStartStages, STAGES } from '../orchestrator/kubernetes/cold-start-stages';

/**
 * The operator's metrics, in Prometheus's text format on an internal port
 * (MonitoringService), never through the API: customers never see them. One
 * registry for the process; the services count into it as things happen, and
 * the gauges read the database at each scrape.
 */
export const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: 'ff_backend_' });

/** Every invocation that ended, by its usage record's status: success, error, timeout, throttled, platform_error or lost. */
export const invocations = new Counter({ name: 'ff_invocations_total', help: 'Invocations ended, by outcome', labelNames: ['outcome'], registers: [registry] });

/** Invocations refused before they reached a function: the account's rate limit, or its credit. */
export const refusals = new Counter({ name: 'ff_invocations_refused_total', help: 'Invocations refused before running, by reason', labelNames: ['reason'], registers: [registry] });

/** How long the function ran, as the runtime measured it. */
export const invocationSeconds = new Histogram({
  name: 'ff_invocation_duration_seconds',
  help: 'Invocation duration, as the runtime measured it',
  buckets: [0.005, 0.025, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300],
  registers: [registry],
});

/** How long a call that scaled from zero waited, from its arrival until its new instance had loaded the code: the usage record's init_ms. */
export const coldStartSeconds = new Histogram({
  name: 'ff_cold_start_seconds',
  help: 'Cold starts: the wait of a call that scaled from zero, from its arrival until its new instance had loaded the code',
  buckets: [0.1, 0.25, 0.5, 1, 2, 4, 8, 15, 30, 60],
  registers: [registry],
});

/**
 * Where cold starts' time goes, stage by stage (src/orchestrator/kubernetes/cold-start-stages.ts): each stage of each
 * cold start whose two moments the driver saw. Every stage's series is there from the start, at zero, so that the
 * store holds them before the first cold start.
 */
export const coldStartStageSeconds = new Histogram({
  name: 'ff_cold_start_stage_seconds',
  help: 'Cold starts, stage by stage: asked (the driver), placed (to the container), booted, loaded, seen (to the call)',
  labelNames: ['stage'],
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8, 15, 30],
  registers: [registry],
});
for (const stage of STAGES) coldStartStageSeconds.zero({ stage });

/** One cold start's stages, each known one observed. */
export function observeColdStartStages(stages: ColdStartStages): void {
  for (const stage of STAGES) {
    const ms = stages[stage];
    if (ms !== undefined) coldStartStageSeconds.observe({ stage }, ms / 1000);
  }
}

/** Each attempt to deliver a notification: delivered, to be retried, or failed for good. */
export const notificationAttempts = new Counter({
  name: 'ff_notification_attempts_total',
  help: 'Notification delivery attempts, by channel and result',
  labelNames: ['channel', 'result'],
  registers: [registry],
});

/** Each alarm evaluated, and each change of state. */
export const alarmEvaluations = new Counter({ name: 'ff_alarm_evaluations_total', help: 'Alarms evaluated', registers: [registry] });
export const alarmChanges = new Counter({ name: 'ff_alarm_state_changes_total', help: 'Alarm state changes, by the state entered', labelNames: ['state'], registers: [registry] });

/** The API's answers, by status class: 2xx, 3xx, 4xx, 5xx. */
export const httpResponses = new Counter({ name: 'ff_http_responses_total', help: "The API's answers, by status class", labelNames: ['class'], registers: [registry] });
/**
 * Function URLs' answers, by status class, apart from the API's: a 5xx there is
 * mostly a function's own error (502), which says nothing of the platform.
 */
export const urlResponses = new Counter({
  name: 'ff_function_url_responses_total',
  help: "Function URLs' answers, by status class",
  labelNames: ['class'],
  registers: [registry],
});

/** Read at each scrape (MonitoringService sets how). */
export const ratingLagSeconds = new Gauge({
  name: 'ff_rating_lag_seconds',
  help: 'Seconds since the end of the last hour rated (before the first, since the first price book began)',
  registers: [registry],
});
export const alarmLagSeconds = new Gauge({ name: 'ff_alarm_evaluator_lag_seconds', help: 'Seconds since the alarm judged longest ago was judged', registers: [registry] });
export const deliveriesPending = new Gauge({ name: 'ff_notification_deliveries_pending', help: 'Notification deliveries waiting to be sent', registers: [registry] });
export const reconciliationMismatches = new Gauge({
  name: 'ff_reconciliation_mismatches',
  help: "Accounts whose month's charges don't match their usage (computed at most once an hour)",
  registers: [registry],
});

/**
 * The database's size, and the disk it is on as the deployment says (0 when it doesn't): the database
 * server is outside the cluster, so nothing else there sees its disk.
 */
export const databaseSizeBytes = new Gauge({ name: 'ff_database_size_bytes', help: "The database's size on disk", registers: [registry] });
export const databaseDiskBytes = new Gauge({
  name: 'ff_database_disk_bytes',
  help: "The database server's disk, as FF_DATABASE_DISK_BYTES says; 0 when it isn't set",
  registers: [registry],
});

/** The status class of an HTTP status: "2xx". */
/** The backend's watch of the functions' pods: each time it starts again, and why. */
export const podWatchRestarts = new Counter({
  name: 'ff_pod_watch_restarts_total',
  help: "Restarts of the backend's watch of the functions' pods, by reason: time (Kubernetes ended it at its time), failure (its connection broke or failed), relist (the version it resumed from was gone)",
  labelNames: ['reason'],
  registers: [registry],
});

let podWatchHeardAt: number | undefined;
/** Seconds since the watch of the functions' pods last heard from Kubernetes: absent before it first did. */
export const podWatchAgeSeconds = new Gauge({
  name: 'ff_pod_watch_age_seconds',
  help: "Seconds since the backend's watch of the functions' pods last heard from Kubernetes: a list, a watch accepted, a change or a bookmark",
  registers: [registry],
  collect() {
    if (podWatchHeardAt !== undefined) this.set((Date.now() - podWatchHeardAt) / 1000);
  },
});

/** What the view of the functions' pods says of its watch, into the two metrics above. */
export const podWatchObserver = {
  heard: () => {
    podWatchHeardAt = Date.now();
  },
  restarted: (relist: boolean, failed: boolean) => podWatchRestarts.inc({ reason: relist ? 'relist' : failed ? 'failure' : 'time' }),
};

/**
 * The CPU a function's pod starts with, lowered to its size's once its code has loaded (StartCpu). Both results' series
 * are there from the start, at zero, as the stages' are: the store then holds them before the first resize.
 */
export const RESIZE_RESULTS = ['lowered', 'failed'] as const;
export const startCpuResizes = new Counter({
  name: 'ff_start_cpu_resizes_total',
  help: "Resizes of a function's pod's CPU limit, from the CPU it started with down to its size's, by result: lowered, failed (tried again)",
  labelNames: ['result'],
  registers: [registry],
});
for (const result of RESIZE_RESULTS) startCpuResizes.inc({ result }, 0);
export const startCpuOverduePods = new Gauge({
  name: 'ff_start_cpu_overdue_pods',
  help: "Functions' pods still running with the CPU they started with a minute after their container started, at the backend's last sweep",
  registers: [registry],
});

/** What the end of the start's CPU says, into the two metrics above. */
export const startCpuObserver = {
  resized: (lowered: boolean) => startCpuResizes.inc({ result: lowered ? 'lowered' : 'failed' }),
  overdue: (pods: number) => startCpuOverduePods.set(pods),
};

/**
 * Instances of an account's functions stopped for room in its quota, by reason: a cold start that waits for it
 * (cold_start), or the room kept for the next cold start (ahead). Each may be one more cold start for its function, at
 * its next call. Both series are there from the start, at zero.
 */
export const ROOM_REASONS = ['cold_start', 'ahead'] as const;
export const instancesStoppedForRoom = new Counter({
  name: 'ff_instances_stopped_for_room_total',
  help: "Instances of an account's functions that ran no call, stopped for room in the account's quota, by reason: cold_start (a cold start waited for it), ahead (kept for the next cold start)",
  labelNames: ['reason'],
  registers: [registry],
});
for (const reason of ROOM_REASONS) instancesStoppedForRoom.inc({ reason }, 0);

export const statusClass = (status: number): string => `${Math.floor(status / 100)}xx`;
