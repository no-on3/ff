import { Logger } from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import * as http from 'node:http';
import {
  ACCOUNT_AT_ITS_LIMIT,
  CallReport,
  FunctionLoadError,
  FunctionRuntimeError,
  FunctionThrottledError,
  FunctionTimeoutError,
  OrchestratorError,
  withInitMs,
} from '../orchestrator.errors';
import { describeError } from '../../common/describe-error';
import { REQUEST_ID_HEADER } from '../../common/request-context';
import { FunctionLogLine, FunctionLogsPage, FunctionRef, FunctionWorkload, InvokeOptions, InvokeResult, LogsFilter, LogsQuery, Orchestrator, PublishedVersion, QuotaAmounts, TenantLimits, WorkloadInstances } from '../orchestrator.types';
import { ColdStartMoments, ColdStartStages, RuntimeStart, startMoments, stagesOf } from './cold-start-stages';
import { KubeApi, KubeRequestTimeoutError, KubeResponse, isConflict, paths } from './kube-client';
import { KubernetesSettings } from './kubernetes.settings';
import { LogStore, namespaceFilter, pageQuery, quoted, tailQuery, toLine, toPage } from './log-store';
import { FunctionPod, PodWatch, countedWhileStopping } from './pod-view';
import { describeAmounts, sumOf } from '../quota-amounts';
import { QuotaStatus, Resources, podCharge, shortOf } from './quota-room';
import { EARLY_CALL_PROTOCOL } from '../runtime-protocol';
import {
  K8sObject,
  DATA_DB_CA_SECRET,
  RUNTIME_PORT,
  STOP_DELAY_SECONDS,
  TENANT_LIMITS_NAME,
  TENANT_NETWORK_POLICY_NAME,
  TENANT_QUOTA_NAME,
  cpuQuantityMillicores,
  dataDbCaSecretManifest,
  deploymentManifest,
  environmentSecretManifest,
  functionResources,
  RUNTIME_CALLS_AT_ONCE,
  hasEnvironment,
  initLimitMs,
  limitRangeManifest,
  maxQueueWaitMs,
  namespaceManifest,
  networkPolicyManifest,
  resourceQuotaManifest,
  serviceManifest,
} from './manifests';
import {
  ANNOTATIONS,
  EnvironmentSlot,
  FUNCTION_CONTAINER,
  LABELS,
  LATEST_VERSION,
  MANAGED_BY,
  accountNamespace,
  codeHash,
  environmentSecretName,
  environmentSlotOf,
  functionResourceName,
  isVersionLabelled,
  versionEnvironmentSecretName,
  versionResourceName,
  workloadResourceName,
} from './naming';

/** A Deployment's template, of what FF reads of it. */
interface PodTemplate {
  metadata?: Pick<K8sObject['metadata'], 'labels' | 'annotations'>;
  spec?: {
    containers?: Array<{ name?: string; envFrom?: Array<{ secretRef?: { name?: string } }>; resources?: Resources }>;
    volumes?: Array<{ name: string; configMap?: { name?: string }; image?: { reference?: string } }>;
  };
}

/** An account's quota, of what FF reads of it: its limits as written, and as Kubernetes compares a new pod with them. */
interface ResourceQuota extends K8sObject {
  spec?: { hard?: Record<string, string> };
  status?: QuotaStatus;
}

interface Deployment extends K8sObject {
  metadata: K8sObject['metadata'] & { generation?: number; resourceVersion?: string };
  spec?: {
    replicas?: number;
    template?: PodTemplate;
  };
  status?: {
    observedGeneration?: number;
    replicas?: number;
    updatedReplicas?: number;
    readyReplicas?: number;
    availableReplicas?: number;
    conditions?: Array<{ type: string; status: string; message?: string }>;
  };
}

/** How many times a cold start writes its raise from zero, each refused because the Deployment changed with its count still at zero. */
const RAISE_FROM_ZERO_ATTEMPTS = 3;

/**
 * A cold start's wait for room in its account's quota, its instances that ran no call stopped: each pod goes on
 * answering for the stop's delay, then ends, and the quota counts it until it has gone. The wait reads the quota
 * every `ROOM_READ_MS`, for `ROOM_WAIT_MS` at most.
 */
const ROOM_READ_MS = 250;
const ROOM_WAIT_MS = (STOP_DELAY_SECONDS + 10) * 1000;
/** How long the room a cold start found is held for it, at most, before its pod shows in the view, which the quota then counts. */
const ROOM_HELD_MS = 10_000;
/**
 * How long the room kept ahead of a cold start waits, at most, for the view to show the pods it stopped told to stop,
 * reading it every `STOPS_SEEN_READ_MS`: the account's next check counts them as room on its way from then.
 */
const STOPS_SEEN_MS = 2_000;
const STOPS_SEEN_READ_MS = 50;

/** The room a cold start found in its account's quota, held for it until its pod shows: a pod the view didn't show as it was found. */
interface HeldRoom {
  workload: string;
  need: QuotaAmounts;
  podsBefore: Set<string>;
  until: number;
}

/**
 * The quota's refusal of each pod the Deployment asks for, as its ReplicaSet's controller reports it, once the
 * Deployment's controller has seen its last change; none while it has a pod, or for another failure.
 */
function quotaRefusal(deployment: Deployment | null): string | undefined {
  if (!deployment || (deployment.status?.replicas ?? 0) > 0) return undefined;
  if ((deployment.status?.observedGeneration ?? 0) < (deployment.metadata.generation ?? 0)) return undefined;
  const failure = deployment.status?.conditions?.find((c) => c.type === 'ReplicaFailure' && c.status === 'True');
  return failure?.message?.includes('exceeded quota') ? failure.message : undefined;
}

/** What one of a template's pods counts against its quota once its code has loaded: its CPU limit lowered to its size's, where it started with more. */
function chargeOf(template: PodTemplate | undefined, overhead: FunctionPod['overhead']): QuotaAmounts | undefined {
  const resources = template?.spec?.containers?.find((container) => container.name === FUNCTION_CONTAINER)?.resources;
  if (!resources) return undefined;
  const afterStart = template?.metadata?.annotations?.[ANNOTATIONS.cpuAfterStart];
  return podCharge(afterStart ? { ...resources, limits: { ...resources.limits, cpu: afterStart } } : resources, overhead);
}

/** How long closing an account waits for its namespace to go, and for its log lines' deletion (P-45). */
export const TENANT_REMOVAL_TIMEOUT_MS = 120_000;
export const LOG_DELETION_TIMEOUT_MS = 120_000;

interface Listed extends K8sObject {
  metadata: K8sObject['metadata'] & { creationTimestamp?: string };
}

interface Service extends K8sObject {
  spec?: { selector?: Record<string, string> };
}

interface Pod extends Listed {
  metadata: Listed['metadata'] & { deletionTimestamp?: string };
  status?: {
    phase?: string;
    containerStatuses?: Array<{
      ready?: boolean;
      restartCount?: number;
      state?: { waiting?: { reason?: string; message?: string }; terminated?: { reason?: string } };
    }>;
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Asks `check` until it gives a value, `intervalMs` apart, and gives that value back. A check that gives none past
 * `timeoutMs` ends the wait with the error `late` makes, after the check: a wait always looks once more at its end.
 */
async function pollUntil<T>(timeoutMs: number, pause: () => Promise<unknown>, check: () => Promise<T | undefined>, late: () => Error | Promise<Error>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw await late();
    await pause();
  }
}

/**
 * How soon a wait woken by a change to the pods reads the Deployment again, doubling up to the driver's poll: its status
 * follows the pods a moment later, and no change to them may come after.
 */
const FIRST_READ_AFTER_A_CHANGE_MS = 50;

/** The API server's own answer through its proxy, a Status, with its reason and its message; none for a runtime's answer. */
function proxyStatus(res: KubeResponse): { reason?: unknown; message: string } | undefined {
  if (res.headers[NOT_RUN_HEADER] !== undefined) return undefined;
  try {
    const answer = JSON.parse(res.body) as { kind?: unknown; reason?: unknown; message?: unknown };
    return answer?.kind === 'Status' && typeof answer.message === 'string' ? { reason: answer.reason, message: answer.message } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * k3s's word for a connection to a pod that couldn't be made: its API server reaches pods through a tunnel to their
 * node, whose own 502 says the dial failed, as when the pod refused it, and nothing was sent.
 */
const TUNNEL_DIAL_FAILED = /proxy error from \S+ while dialing \S+, code 502\b/;

/**
 * The API server's own answer that its proxy reached no pod, so that the call never ran: none ready behind the Service
 * yet, as for a moment after a pod becomes ready, or the pod refused the connection, as a direct call's ECONNREFUSED,
 * which k3s's tunnel to the node says as its dial failed. Its other 503s, such as a connection broken once the call
 * was sent, may follow a call that ran.
 */
function proxyReachedNoPod(res: KubeResponse): boolean {
  const message = res.status === 503 ? proxyStatus(res)?.message : undefined;
  return (
    message !== undefined &&
    (message.startsWith('no endpoints available for service') || message.includes('connect: connection refused') || TUNNEL_DIAL_FAILED.test(message))
  );
}

/**
 * The API server's answer, through a pod's proxy, that the call never reached the pod: the pod is no longer there, or
 * no connection to it could be made (its refusal is proxyReachedNoPod's).
 */
function proxyNeverReachedPod(res: KubeResponse): boolean {
  const status = proxyStatus(res);
  if (res.status === 404) return status?.reason === 'NotFound';
  return res.status === 503 && status !== undefined && status.message.includes('dial tcp');
}

/**
 * The connections direct calls keep open to functions' Services, each closed once unused for 5 seconds. A runtime that
 * stops waits as long for its callers to close theirs (CALLER_IDLE_CLOSE_MS in both runtimes): one it closed itself
 * could cross a call on its way, which would be lost.
 */
const functionConnections = new http.Agent({ keepAlive: true, timeout: 5_000 });

/** The runtimes' mark on a call they refused before running it, as they do while they stop: another instance may take it. */
const NOT_RUN_HEADER = 'x-ff-not-run';
/** The runtimes' mark on an answer that gives the error of a load that failed, the call not run (since protocol 4). */
const LOAD_FAILED_HEADER = 'x-ff-load-failed';
/** How soon a call that reached no ready pod through the Service is first tried again; each later wait doubles, to a second. */
const FIRST_RETRY_MS = 25;
/** How often a call to a pod still starting is tried again while its runtime refuses the connection, not listening yet. */
const STARTING_POD_RETRY_MS = 50;
/**
 * A direct call's errors, as its connection was being made, that say it never was, so that the call never reached a
 * runtime: refused, out of reach, or not made in time (postJson's own). Node names them for the `connect` call.
 */
const CONNECT_FAILURES = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ETIMEDOUT']);
/** What a call asks of both runtimes, as Lambda's LogType and ClientContext, and the log they give back (since their protocol 3). */
const LOG_TYPE_HEADER = 'x-ff-log-type';
const CLIENT_CONTEXT_HEADER = 'x-ff-client-context';
/** The call's trace, which both runtimes give the function in _X_AMZN_TRACE_ID, as Lambda does, and name in their log lines. */
const TRACE_ID_HEADER = 'x-ff-trace-id';
const LOG_RESULT_HEADER = 'x-ff-log-result';
/** A runtime's account of its start (since protocol 4), on its first answer and on that of every call held for its load: its process's start (epoch ms), its boot and its load. */
const STARTED_AT_HEADER = 'x-ff-started-at';
const BOOT_MS_HEADER = 'x-ff-boot-ms';
const LOAD_MS_HEADER = 'x-ff-load-ms';
/**
 * A start counts as a call's from a second before the call arrived: Kubernetes gives a container's start in whole
 * seconds, and a node's clock, by which a runtime tells its start, may be a little apart from the backend's.
 */
const START_WINDOW_MS = 1000;

/** The newest of the pods, by creation time; undefined when there are none. */
function newestOf<T extends Listed>(pods: T[]): T | undefined {
  return [...pods].sort((a, b) => (b.metadata.creationTimestamp ?? '').localeCompare(a.metadata.creationTimestamp ?? ''))[0];
}

/**
 * Whether a pod runs the code and runtime the Deployment's template names now,
 * which decide whether the code loads. A rollback's wait thus never takes the
 * load error of the version it replaces for its own.
 */
function runsTemplate(pod: Pod, deployment: Deployment): boolean {
  const template = deployment.spec?.template?.metadata;
  return (
    pod.metadata.annotations?.[ANNOTATIONS.codeSha256] === template?.annotations?.[ANNOTATIONS.codeSha256] &&
    pod.metadata.labels?.[LABELS.runtime] === template?.labels?.[LABELS.runtime]
  );
}

/** The environment Secret a Deployment's pods read, its slot, and the revision its template names; none without one. */
function environmentInUse(fn: FunctionWorkload, deployment: Deployment | null): { name: string; slot: EnvironmentSlot; revision?: string } | undefined {
  const template = deployment?.spec?.template;
  const name = template?.spec?.containers?.[0]?.envFrom?.find((source) => source.secretRef?.name)?.secretRef?.name;
  const slot = name === undefined ? undefined : environmentSlotOf(fn.id, name);
  if (name === undefined || slot === undefined) return undefined;
  return { name, slot, revision: template?.metadata?.annotations?.[ANNOTATIONS.environmentRevision] };
}

/** The code image a Deployment's template mounts; none for one mounting its code from elsewhere, as a code ConfigMap from before. */
function codeImageOf(template: PodTemplate | undefined): string | undefined {
  return template?.spec?.volumes?.find((volume) => volume.name === 'code')?.image?.reference;
}

/** The rollout is finished: every replica runs the new template and is available (as `kubectl rollout status`). */
export function isRolledOut(deployment: Deployment): boolean {
  const desired = deployment.spec?.replicas ?? 1;
  const status = deployment.status ?? {};
  return (
    (status.observedGeneration ?? 0) >= (deployment.metadata.generation ?? 0) &&
    (status.updatedReplicas ?? 0) >= desired &&
    (status.replicas ?? 0) <= (status.updatedReplicas ?? 0) &&
    (status.availableReplicas ?? 0) >= desired
  );
}

/** How the driver paces its waits and retries, its defaults in production and shorter in tests, and where it sees pods. */
export interface DriverOptions {
  /** How often a wait reads the Deployment. */
  pollIntervalMs?: number;
  /** How often a wait for instances looks in the log store for the runtime's load error, which reaches it a few seconds after the runtime writes it. */
  loadCheckIntervalMs?: number;
  /** How long a call the function never got keeps being tried, from its first refusal (post()). */
  refusedRetryMs?: number;
  /** How long a direct call waits for its connection to be made before it counts the call as never sent (postJson()). */
  connectTimeoutMs?: number;
  /**
   * How long a pod told to stop may still answer, from when the backend sees it told: the time it goes on answering,
   * and a second for the kubelet, which runs the pod's stop, to learn of it.
   */
  stopAnsweringMs?: number;
  /**
   * Where it sees the functions' pods change, so that a wait ends as its pods get there rather than at its next read:
   * without one, or while its watch is down, a wait reads the Deployment every `pollIntervalMs`.
   */
  view?: PodWatch;
  /**
   * Told each cold start's stages (cold-start-stages.ts), once, as the call is answered or fails: those whose two
   * moments the driver saw: the call's arrival, its write that asks for a pod, the call sent, and the container's start,
   * the runtime's listening and its load as the runtime's answer says them (protocol 4); else the container's
   * start in the view, in whole seconds, the boot and the load unknown.
   */
  coldStartStages?: (stages: ColdStartStages) => void;
}

/**
 * Runs each function as a Deployment in its account's namespace (one namespace
 * per user), its code's image mounted (ADR 0003), and a ClusterIP Service in
 * front (ADR 0001).
 */
export class KubernetesOrchestrator implements Orchestrator {
  private readonly logger = new Logger(KubernetesOrchestrator.name);
  private readonly logStore: LogStore;

  private readonly pollIntervalMs: number;
  private readonly loadCheckIntervalMs: number;
  private readonly refusedRetryMs: number;
  private readonly connectTimeoutMs: number;
  private readonly stopAnsweringMs: number;
  private readonly view?: PodWatch;
  private readonly coldStartStages?: (stages: ColdStartStages) => void;
  /**
   * The cold starts' calls sent to each pod as it started that wait for its answer, by namespace and pod: the next goes
   * to the starting pod with the fewest, up to what its runtime takes at once.
   */
  private readonly heldByPod = new Map<string, number>();
  /** Each account's room checks, by namespace: one at a time, so that two cold starts don't count the same room. */
  private readonly roomTurns = new Map<string, Promise<void>>();
  /** The room each account's cold starts found, by namespace, until their pods show. */
  private readonly heldRoom = new Map<string, HeldRoom[]>();

  constructor(
    private readonly settings: KubernetesSettings,
    private readonly api: KubeApi,
    options: DriverOptions = {},
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.loadCheckIntervalMs = options.loadCheckIntervalMs ?? 3000;
    this.refusedRetryMs = options.refusedRetryMs ?? 5000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 1000;
    this.stopAnsweringMs = options.stopAnsweringMs ?? (STOP_DELAY_SECONDS + 1) * 1000;
    this.view = options.view;
    this.coldStartStages = options.coldStartStages;
    this.logStore = new LogStore(settings.invokeMode, api);
  }

  private namespaceOf(fn: Pick<FunctionRef, 'accountId'>): string {
    return accountNamespace(this.settings.namespacePrefix, fn.accountId);
  }

  async deploy(fn: FunctionWorkload, tenant: TenantLimits): Promise<void> {
    await this.apply(fn, tenant);
  }

  async update(fn: FunctionWorkload, tenant: TenantLimits): Promise<void> {
    await this.apply(fn, tenant);
  }

  async applyTenantLimits(accountId: string, tenant: TenantLimits): Promise<void> {
    const ns = accountNamespace(this.settings.namespacePrefix, accountId);
    // Before its first function, an account has no namespace: that function's deploy applies the plan.
    if (!(await this.api.get(paths.namespace(ns)))) return;
    await this.applyQuota(ns, tenant);
    await this.api.apply(
      paths.networking(ns, 'networkpolicies', TENANT_NETWORK_POLICY_NAME),
      networkPolicyManifest(ns, this.settings, tenant.internetEgress),
    );
    await this.applyDataDbCa(ns);
  }

  /** The CA of customers' database server's certificate, for the tenant's pods: only when it isn't a public one. */
  private async applyDataDbCa(ns: string): Promise<void> {
    if (this.settings.dataDbCa) await this.api.apply(paths.core(ns, 'secrets', DATA_DB_CA_SECRET), dataDbCaSecretManifest(ns, this.settings.dataDbCa));
  }

  /** The account's quota, its plan's, with room for its pods to start with the start's CPU, before any pod is asked for. */
  private async applyQuota(ns: string, tenant: TenantLimits): Promise<void> {
    await this.api.apply(paths.core(ns, 'resourcequotas', TENANT_QUOTA_NAME), resourceQuotaManifest(ns, tenant.quota, this.settings.startCpu.millicores));
  }

  /**
   * Before a template is written outside a deploy, a key's renewal or a version's first call, which knows no plan:
   * the account's quota given room for its pods to start with more CPU, from the plan's values it holds, where it was
   * written without that room, before pods started with more. Nothing where they don't, or where it has the room.
   */
  private async roomToStart(ns: string): Promise<void> {
    if (this.settings.startCpu.millicores === 0) return;
    const path = paths.core(ns, 'resourcequotas', TENANT_QUOTA_NAME);
    const hard = (await this.api.get<ResourceQuota>(path))?.spec?.hard;
    if (!hard?.pods || !hard['requests.cpu'] || !hard['requests.memory']) return;
    const quota = { pods: Number(hard.pods), cpu: hard['requests.cpu'], memory: hard['requests.memory'] };
    const wanted = resourceQuotaManifest(ns, quota, this.settings.startCpu.millicores) as ResourceQuota;
    const limit = (hard: Record<string, string>) => cpuQuantityMillicores(hard['limits.cpu'] ?? '0');
    if (limit(hard) < limit(wanted.spec!.hard!)) await this.api.apply(path, wanted);
  }

  /**
   * The account's namespace and guardrails, with its plan's quota and its internet egress: written again on
   * every deploy and update.
   */
  private async ensureTenant(fn: FunctionWorkload, ns: string, tenant: TenantLimits): Promise<void> {
    await this.api.apply(paths.namespace(ns), namespaceManifest(ns, fn.accountId));
    await this.applyQuota(ns, tenant);
    await this.api.apply(paths.core(ns, 'limitranges', TENANT_LIMITS_NAME), limitRangeManifest(ns));
    await this.api.apply(
      paths.networking(ns, 'networkpolicies', TENANT_NETWORK_POLICY_NAME),
      networkPolicyManifest(ns, this.settings, tenant.internetEgress),
    );
    await this.applyDataDbCa(ns);
  }

  private async apply(fn: FunctionWorkload, tenant: TenantLimits): Promise<void> {
    const ns = this.namespaceOf(fn);
    const name = functionResourceName(fn.id);
    // The code is its image, inline code's too, which names its version (ADR 0003).
    if (!fn.codeImage) throw new OrchestratorError(`Function ${fn.id} has no code image: its code reaches its pods as one (ADR 0003)`);
    const hash = codeHash(fn.runtime, fn.codeImage);

    await this.ensureTenant(fn, ns, tenant);
    const servicePath = paths.core(ns, 'services', name);
    // Only a function with a version had its pods moved onto their label (deployVersion), which its Service keeps.
    const onItsLabel = (fn.lastVersion ?? 0) > 0 && (await this.api.get<Service>(servicePath))?.spec?.selector?.[LABELS.version] === LATEST_VERSION;
    await this.api.apply(servicePath, serviceManifest(fn, ns, onItsLabel));

    // Keep the current replica count (it may have been scaled since), never below
    // minInstances, and never below one: every deploy and update is checked by
    // waitUntilReady, which needs a pod, even for a function scaled to zero. The
    // idle sweep scales it back down after the idle window.
    const existing = await this.api.get<Deployment>(paths.apps(ns, 'deployments', name));
    const replicas = Math.max(existing?.spec?.replicas ?? 0, fn.minInstances, 1);
    if (!Number.isFinite(replicas)) throw new OrchestratorError(`Invalid minInstances ${fn.minInstances} for function ${fn.id}`);
    await this.applyTemplate(fn, ns, hash, existing, replicas);
    await this.collectOldConfigMaps(fn, ns, existing);
  }

  /**
   * The workload's environment Secret, then its Deployment with `replicas`: $LATEST's in the Secret its running
   * version doesn't read, a version's in its own, which its pods read as they start. Given the version of the
   * Deployment it was read at, the Deployment's write is refused (`isConflict`) when it has changed since.
   */
  private async applyTemplate(fn: FunctionWorkload, ns: string, hash: string, existing: Deployment | null, replicas: number, resourceVersion?: string): Promise<void> {
    const secret = fn.version === undefined ? await this.applyEnvironment(fn, ns, existing) : await this.applyVersionEnvironment(fn, ns);
    const manifest = deploymentManifest(fn, ns, hash, this.settings, replicas, secret);
    if (resourceVersion !== undefined) manifest.metadata.resourceVersion = resourceVersion;
    await this.api.apply(paths.apps(ns, 'deployments', workloadResourceName(fn)), manifest);
  }

  async renewEnvironment(fn: FunctionWorkload): Promise<boolean> {
    return this.rollEnvironment(fn);
  }

  /**
   * renewEnvironment, its Deployment given `replicas`, or keeping its own: false without one. Given the version of the
   * Deployment it was read at, refused (`isConflict`) when the Deployment has changed since.
   */
  private async rollEnvironment(fn: FunctionWorkload, replicas?: number, resourceVersion?: string): Promise<boolean> {
    if (!fn.codeImage) throw new OrchestratorError(`Function ${fn.id} has no code image: its code reaches its pods as one (ADR 0003)`);
    const ns = this.namespaceOf(fn);
    const existing = await this.api.get<Deployment>(paths.apps(ns, 'deployments', workloadResourceName(fn)));
    if (!existing) return false;
    await this.roomToStart(ns);
    await this.applyTemplate(fn, ns, codeHash(fn.runtime, fn.codeImage), existing, replicas ?? existing.spec?.replicas ?? 0, resourceVersion);
    return true;
  }

  /**
   * Writes the function's variables and secrets into the Secret that its running
   * version doesn't read, and returns that Secret's name for the Deployment: the
   * pods of the running version keep theirs during the rollout, and a rollback
   * finds the old values where they were. An environment that hasn't changed
   * stays where it is. Nothing for a function without one.
   */
  private async applyEnvironment(fn: FunctionWorkload, ns: string, existing: Deployment | null): Promise<string | undefined> {
    if (!hasEnvironment(fn)) return undefined;
    const inUse = environmentInUse(fn, existing);
    const slot: EnvironmentSlot = !inUse ? 0 : inUse.revision === fn.environment.revision ? inUse.slot : inUse.slot === 0 ? 1 : 0;
    const secret = environmentSecretName(fn.id, slot);
    await this.api.apply(paths.core(ns, 'secrets', secret), environmentSecretManifest(fn, ns, secret));
    return secret;
  }

  /**
   * Once a rollout is complete, deletes the environment Secret that no pod reads
   * any more, so that replaced and removed values leave the cluster; both, for a
   * function without an environment now. Best effort: a Secret left behind is
   * written over by the next change, and deleted with the function.
   */
  private async collectEnvironments(fn: FunctionWorkload, ns: string, deployment: Deployment): Promise<void> {
    const inUse = environmentInUse(fn, deployment)?.name;
    for (const slot of [0, 1] as const) {
      const secret = environmentSecretName(fn.id, slot);
      if (secret === inUse) continue;
      try {
        await this.api.delete(paths.core(ns, 'secrets', secret));
      } catch (error) {
        this.logger.warn(`Could not delete the unused environment Secret ${ns}/${secret}: ${describeError(error)}`);
      }
    }
  }

  /**
   * The code ConfigMaps of a function deployed before its code came as an
   * image: the one the replaced version mounts stays while its pods serve the
   * rollout, and a rollback finds it; the others go, and that one goes at the
   * next rollout, once no pod mounts any.
   */
  private async collectOldConfigMaps(fn: FunctionWorkload, ns: string, replaced: Deployment | null): Promise<void> {
    const mounted = replaced?.spec?.template?.spec?.volumes?.find((volume) => volume.name === 'code')?.configMap?.name;
    const configMaps = await this.api.list<Listed>(paths.core(ns, 'configmaps'), `${LABELS.functionId}=${fn.id}`);
    for (const cm of configMaps.filter((configMap) => configMap.metadata.name !== mounted)) {
      await this.api.delete(paths.core(ns, 'configmaps', cm.metadata.name));
    }
  }

  async remove(fn: FunctionWorkload, versions: number[] = []): Promise<void> {
    const ns = this.namespaceOf(fn);
    const name = functionResourceName(fn.id);
    for (const version of versions) await this.removeVersion({ ...fn, version });
    await this.api.delete(paths.apps(ns, 'deployments', name));
    await this.api.delete(paths.core(ns, 'services', name));
    await this.api.deleteCollection(paths.core(ns, 'configmaps'), `${LABELS.functionId}=${fn.id}`);
    // By name: the backend may delete Secrets, never list them.
    for (const slot of [0, 1] as const) await this.api.delete(paths.core(ns, 'secrets', environmentSecretName(fn.id, slot)));
  }

  /**
   * A version's Secret, Service and Deployment, `fn-<id>-v<n>`, with at least one instance, made of its workload as
   * it was published (ADR 0015): after $LATEST's pods and Service are on a label of their own, so that $LATEST's
   * Service never takes the version's pods for its own; the Deployment last, so that a version with one has all
   * three. Its environment's Secret is its own, never one of $LATEST's two. Idempotent. What waits on no other step
   * goes at once, as each is a round trip to the API server, slow where its store's disk is: the reads, the move onto
   * the label and the quota's room together; then the Secret and the Service together; then the Deployment.
   */
  async deployVersion(fn: FunctionWorkload): Promise<void> {
    const version = fn.version;
    if (version === undefined) throw new OrchestratorError(`deployVersion is for a version: function ${fn.id}'s $LATEST is deployed by deploy()`);
    if (!fn.codeImage) throw new OrchestratorError(`Function ${fn.id} has no code image: its code reaches its pods as one (ADR 0003)`);
    const ns = this.namespaceOf(fn);
    const name = versionResourceName(fn.id, version);
    // Two first calls at once both deploy: the second keeps what the scaler may have given the first since.
    const [, existing] = await Promise.all([
      this.moveLatestOntoItsLabel(fn, ns),
      this.api.get<Deployment>(paths.apps(ns, 'deployments', name)),
      this.roomToStart(ns),
    ]);
    const [secret] = await Promise.all([this.applyVersionEnvironment(fn, ns), this.api.apply(paths.core(ns, 'services', name), serviceManifest(fn, ns))]);
    const replicas = Math.max(existing?.spec?.replicas ?? 0, 1);
    await this.api.apply(paths.apps(ns, 'deployments', name), deploymentManifest(fn, ns, codeHash(fn.runtime, fn.codeImage), this.settings, replicas, secret));
  }

  /** A version's environment, written to its own Secret, whose name the Deployment takes; nothing without one. */
  private async applyVersionEnvironment(fn: FunctionWorkload, ns: string): Promise<string | undefined> {
    if (!hasEnvironment(fn) || fn.version === undefined) return undefined;
    const secret = versionEnvironmentSecretName(fn.id, fn.version);
    await this.api.apply(paths.core(ns, 'secrets', secret), environmentSecretManifest(fn, ns, secret));
    return secret;
  }

  /** A version's Deployment, Service and Secret, by name; nothing to do for one that has none. */
  async removeVersion(version: PublishedVersion): Promise<void> {
    const ns = this.namespaceOf(version);
    const name = versionResourceName(version.id, version.version);
    await this.api.delete(paths.apps(ns, 'deployments', name));
    await this.api.delete(paths.core(ns, 'services', name));
    await this.api.delete(paths.core(ns, 'secrets', versionEnvironmentSecretName(version.id, version.version)));
  }

  async labelLatest(fn: FunctionRef): Promise<void> {
    await this.labelLatestTemplate(fn, this.namespaceOf(fn));
  }

  /** LATEST_VERSION in $LATEST's Deployment's template, which rolls its pods, unless it is there; the Deployment as read. */
  private async labelLatestTemplate(fn: FunctionRef, ns: string): Promise<Deployment | null> {
    const path = paths.apps(ns, 'deployments', functionResourceName(fn.id));
    const deployment = await this.api.get<Deployment>(path);
    if (deployment && deployment.spec?.template?.metadata?.labels?.[LABELS.version] !== LATEST_VERSION) {
      await this.api.mergePatch(path, { spec: { template: { metadata: { labels: { [LABELS.version]: LATEST_VERSION } } } } });
    }
    return deployment;
  }

  /**
   * $LATEST's pods onto LATEST_VERSION (ADR 0015, 3): first in its Deployment's template, which rolls them, then, once
   * they all carry it, in its Service's selector, so that the Service never has no pod. Its Deployment's selector
   * stays. Each step is done once: for a function moved already, two reads.
   */
  private async moveLatestOntoItsLabel(fn: FunctionWorkload, ns: string): Promise<void> {
    const servicePath = paths.core(ns, 'services', functionResourceName(fn.id));
    const [deployment, service] = await Promise.all([this.labelLatestTemplate(fn, ns), this.api.get<Service>(servicePath)]);
    if (!service || service.spec?.selector?.[LABELS.version] === LATEST_VERSION) return;
    if (deployment) await this.waitFor({ ...fn, version: undefined }, this.settings.readyTimeoutSeconds * 1000, isRolledOut);
    await this.api.mergePatch(servicePath, { spec: { selector: { [LABELS.version]: LATEST_VERSION } } });
  }

  /**
   * Deletes the account's namespace, and with it everything left in it: its
   * quota, limits and network policy, and any function object (P-45). Waits
   * until the namespace is gone: one being deleted already is only waited for.
   */
  async removeTenant(accountId: string, timeoutMs = TENANT_REMOVAL_TIMEOUT_MS): Promise<void> {
    const ns = accountNamespace(this.settings.namespacePrefix, accountId);
    const current = await this.api.get<{ status?: { phase?: string } }>(paths.namespace(ns));
    if (!current) return;
    if (current.status?.phase !== 'Terminating') await this.api.delete(paths.namespace(ns));
    await pollUntil(
      timeoutMs,
      () => sleep(this.pollIntervalMs),
      async () => ((await this.api.get(paths.namespace(ns))) ? undefined : true),
      () => new OrchestratorError(`Namespace ${ns} is still being deleted after ${Math.round(timeoutMs / 1000)} s`),
    );
  }

  /**
   * Deletes every line of the account's namespace from the log store, with the
   * store's delete key (P-45), then checks that none is left. A deletion of the
   * same lines still running, from an earlier attempt, is waited for rather
   * than started again; one still running after `timeoutMs` throws.
   */
  async deleteLogs(accountId: string, timeoutMs = LOG_DELETION_TIMEOUT_MS): Promise<void> {
    const ns = accountNamespace(this.settings.namespacePrefix, accountId);
    const filter = namespaceFilter(ns);
    const key = await this.logStoreDeleteKey();
    const running = (await this.logStore.activeDeletions(key)).find((task) => task.filter === filter);
    const taskId = running?.task_id ?? (await this.logStore.startDeletion(filter, key));
    await pollUntil(
      timeoutMs,
      () => sleep(this.pollIntervalMs),
      async () => ((await this.logStore.activeDeletions(key)).some((task) => task.task_id === taskId) ? undefined : true),
      () => new OrchestratorError(`Deleting the log lines of ${ns} is still running after ${Math.round(timeoutMs / 1000)} s (task ${taskId})`),
    );
    if ((await this.logStore.query(`${filter} | limit 1 | fields _time`)).length > 0) {
      throw new OrchestratorError(`Log lines of ${ns} are still in the log store after their deletion (task ${taskId})`);
    }
  }

  /** The key, read each time from its file, so that a new one needs no restart. */
  private async logStoreDeleteKey(): Promise<string> {
    const file = this.settings.logStoreDeleteKeyFile;
    let key: string;
    try {
      key = (await readFile(file, 'utf8')).trim();
    } catch (error) {
      throw new OrchestratorError(`The log store's delete key can't be read from ${file}: ${describeError(error)}`);
    }
    if (!key) throw new OrchestratorError(`The log store's delete key file ${file} is empty`);
    return key;
  }

  async waitUntilReady(fn: FunctionWorkload, timeoutMs: number, { replacedMayAnswer = false } = {}): Promise<void> {
    const ns = this.namespaceOf(fn);
    const deployment = await this.waitFor(fn, timeoutMs, isRolledOut);
    if (!replacedMayAnswer) await this.waitWhileStoppingPodsAnswer(fn, ns);
    // $LATEST's two Secrets are its own: a version's rollout leaves them, and its Secret is the one it reads.
    if (fn.version === undefined) await this.collectEnvironments(fn, ns, deployment);
  }

  /**
   * A rollout is complete once its old pods are told to stop, and each goes on answering for a few seconds more with
   * what it ran, the code and the variables before the update (STOP_DELAY_SECONDS); then its runtime refuses what
   * still reaches it, saying the call never ran, and post() takes the call to another pod. Those seconds are waited
   * out, counted from now, as the pods were told before the rollout was seen complete: every call after an update
   * then runs what the update made, as on AWS Lambda.
   */
  private async waitWhileStoppingPodsAnswer(fn: FunctionWorkload, ns: string): Promise<void> {
    const pods = await this.podsOf(fn, ns);
    const answering = pods.some((pod) => pod.metadata.deletionTimestamp !== undefined && pod.status?.phase === 'Running');
    if (answering) await sleep(this.stopAnsweringMs);
  }

  /**
   * For a cold start: one ready instance is enough to serve the call. The view sees it ready before the Deployment's
   * status counts it, and post() takes the call again should the Service not list it yet.
   */
  /** `limitMs`, the whole wait's, which a wait that began elsewhere says in its error: `timeoutMs` by default. */
  private async waitForAnInstance(fn: FunctionWorkload, timeoutMs: number, limitMs = timeoutMs): Promise<void> {
    await this.waitFor(
      fn,
      timeoutMs,
      (deployment) => {
        this.throwIfRefusedRoom(fn, deployment);
        return this.readyInView(fn).length > 0 || (deployment.status?.readyReplicas ?? 0) >= 1;
      },
      limitMs,
    );
  }

  /**
   * A cold start whose pod the account's quota refused, though its check found room: another's pod took it first,
   * or the room stopped instances gave back was counted short. The call is refused at once, as Lambda's past its
   * account's limit, rather than waiting for the ReplicaSet's controller, whose pause before it tries again doubles.
   */
  private throwIfRefusedRoom(fn: FunctionWorkload, deployment: Deployment | null): void {
    const refusal = quotaRefusal(deployment);
    if (!refusal) return;
    this.logger.warn(`Cold start: ${fn.id}'s pod was refused by its account's quota: ${refusal}`);
    throw new FunctionThrottledError(ACCOUNT_AT_ITS_LIMIT, 'account');
  }

  /**
   * Waits until `done` holds for the function's Deployment, and returns it as it was then. Between two reads it waits for
   * the next change to the workload's pods, if the view is current, else `pollIntervalMs`.
   */
  private async waitFor(fn: FunctionWorkload, timeoutMs: number, done: (deployment: Deployment) => boolean, limitMs = timeoutMs): Promise<Deployment> {
    const ns = this.namespaceOf(fn);
    const name = workloadResourceName(fn);
    const deadline = Date.now() + timeoutMs;
    let nextLoadCheck = Date.now() + this.loadCheckIntervalMs;
    let last!: Deployment;
    // The view's mark as the last read began, so that a change while it ran ends the pause at once; and the pause,
    // short after a change, as long as the poll's when none came.
    let mark = 0;
    let readAfter = this.pollIntervalMs;
    const pause = async () => {
      const view = this.view;
      if (!view?.current) return sleep(this.pollIntervalMs);
      const told = await view.nextChange(ns, name, Math.min(readAfter, this.pollIntervalMs), { since: mark });
      readAfter = told ? FIRST_READ_AFTER_A_CHANGE_MS : 2 * readAfter;
    };
    return pollUntil(
      timeoutMs,
      pause,
      async () => {
        mark = this.view?.mark(ns, name) ?? 0;
        const deployment = await this.api.get<Deployment>(paths.apps(ns, 'deployments', name));
        if (!deployment) throw new OrchestratorError(`Deployment ${ns}/${name} does not exist`);
        last = deployment;
        if (done(deployment)) return deployment;
        // Code that fails to load never becomes ready, and its runtime says so within a second:
        // waiting out the timeout would only keep the caller waiting for the same answer.
        if (Date.now() < deadline && Date.now() >= nextLoadCheck) {
          const loadError = await this.loadErrorSoFar(fn, ns, deployment);
          if (loadError) throw loadError;
          nextLoadCheck = Date.now() + this.loadCheckIntervalMs;
        }
        return undefined;
      },
      async () => {
        const { details, loadError } = await this.diagnose(fn, ns, last);
        // The function's own error, which its owner may see; anything else is the platform's (D4).
        return (
          loadError ??
          new OrchestratorError(`Function "${fn.name}" did not become ready within ${Math.round(limitMs / 1000)} s${details ? `: ${details}` : ''}`)
        );
      },
    );
  }

  /**
   * Why pods are not ready: container waiting reasons plus the newest pod's last
   * log lines, and the load error its runtime reported, if it did.
   */
  private async diagnose(
    fn: FunctionWorkload,
    ns: string,
    deployment: Deployment,
  ): Promise<{ details: string; loadError?: FunctionLoadError }> {
    try {
      const pods = await this.podsOf(fn, ns);
      if (pods.length === 0) {
        // Pods that cannot even be created (quota exceeded, unknown RuntimeClass) show up here.
        const failure = deployment.status?.conditions?.find((c) => c.type === 'ReplicaFailure' && c.status === 'True');
        return {
          details: failure?.message
            ? `no pods were created: ${failure.message}`
            : 'no pods were created (check the tenant ResourceQuota and events)',
        };
      }
      const reasons = new Set<string>();
      for (const pod of pods) {
        for (const status of pod.status?.containerStatuses ?? []) {
          const waiting = status.state?.waiting;
          if (waiting?.reason) reasons.add(waiting.message ? `${waiting.reason}: ${waiting.message}` : waiting.reason);
          if (status.state?.terminated?.reason) reasons.add(`terminated: ${status.state.terminated.reason}`);
        }
        if (!pod.status?.containerStatuses?.length && pod.status?.phase) reasons.add(`pod ${pod.status.phase}`);
      }
      const log = await this.lastLines(fn, ns, newestOf(pods)!.metadata.name);
      return {
        details: [...reasons, log && `last log lines: ${log.split('\n').slice(-5).join(' | ')}`].filter(Boolean).join('; '),
        loadError: loadErrorIn(log),
      };
    } catch (err) {
      return { details: `diagnostics unavailable (${(err as Error).message})` };
    }
  }

  /** A page of the function's lines from the log store, in its account's namespace (P-43). */
  async logs(fn: FunctionWorkload, query: LogsQuery): Promise<FunctionLogsPage> {
    const rows = await this.logStore.query(pageQuery(this.namespaceOf(fn), fn.id, query));
    return toPage(rows, query.limit, query.cursor);
  }

  /** The function's lines as the log store gets them, in its account's namespace, until `signal` aborts (P-43). */
  tailLogs(fn: FunctionWorkload, filter: LogsFilter, signal: AbortSignal): AsyncIterable<FunctionLogLine> {
    const rows = this.logStore.tail(tailQuery(this.namespaceOf(fn), fn.id, filter), signal);
    return (async function* () {
      for await (const row of rows) yield toLine(row);
    })();
  }

  /**
   * A pod's last 20 lines of the past hour, from the log store, for the readiness
   * diagnosis. Best effort, as diagnostics are: '' when the store can't answer.
   */
  private async lastLines(fn: FunctionWorkload, ns: string, pod: string): Promise<string> {
    try {
      return await this.queryLastLines(fn, ns, pod);
    } catch (error) {
      this.logger.warn(`No log lines for the diagnosis of ${ns}/${pod}: ${(error as Error).message}`);
      return '';
    }
  }

  private async queryLastLines(fn: FunctionWorkload, ns: string, pod: string): Promise<string> {
    const rows = await this.logStore.query(
      `{namespace=${quoted(ns)}, function_id=${quoted(fn.id)}} pod:=${quoted(pod)} _time:1h | sort by (_time desc) limit 20 | fields _time, _msg`,
    );
    return rows
      .reverse()
      .map((row) => row._msg ?? '')
      .join('\n')
      .trim();
  }

  /**
   * The load error that the newest pod running the version being rolled out has
   * logged so far, while the wait goes on. Quiet when the pods or the log store
   * can't be read: the diagnosis at the deadline says so, once.
   */
  private async loadErrorSoFar(fn: FunctionWorkload, ns: string, deployment: Deployment): Promise<FunctionLoadError | undefined> {
    try {
      const pods = await this.podsOf(fn, ns);
      const newest = newestOf(pods.filter((pod) => runsTemplate(pod, deployment)));
      return newest && loadErrorIn(await this.queryLastLines(fn, ns, newest.metadata.name));
    } catch {
      return undefined;
    }
  }

  /**
   * The pods of what the workload runs: a version's, by their label; $LATEST's, those of the function's ID that run no
   * version, whether or not they carry LATEST_VERSION yet.
   */
  private async podsOf(fn: FunctionWorkload, ns: string): Promise<Pod[]> {
    if (fn.version !== undefined) return this.api.list<Pod>(paths.core(ns, 'pods'), `${LABELS.functionId}=${fn.id},${LABELS.version}=${fn.version}`);
    const pods = await this.api.list<Pod>(paths.core(ns, 'pods'), `${LABELS.functionId}=${fn.id}`);
    return pods.filter((pod) => !isVersionLabelled(pod.metadata.labels));
  }

  async scale(fn: FunctionWorkload, replicas: number): Promise<void> {
    // NaN would go out as "replicas": null, which Kubernetes takes as zero.
    if (!Number.isFinite(replicas)) throw new OrchestratorError(`Invalid replica count ${replicas} for function ${fn.id}`);
    await this.api.scaleDeployment(this.namespaceOf(fn), workloadResourceName(fn), Math.max(0, Math.floor(replicas)));
  }

  /** The workload's ready pods that the view shows, none told to stop; none when the view isn't current. */
  private readyInView(fn: FunctionWorkload): FunctionPod[] {
    const view = this.view;
    if (!view?.current) return [];
    return view.podsOf(this.namespaceOf(fn), workloadResourceName(fn)).filter((pod) => pod.ready && !pod.stopping);
  }

  /**
   * The Deployment's desired and ready replicas, in one read, whether it exists, and the version it was read at; zeros
   * when it doesn't exist.
   */
  private async instances(fn: FunctionWorkload): Promise<{ desired: number; ready: number; exists: boolean; resourceVersion?: string }> {
    const deployment = await this.api.get<Deployment>(paths.apps(this.namespaceOf(fn), 'deployments', workloadResourceName(fn)));
    return {
      desired: deployment?.spec?.replicas ?? 0,
      ready: deployment?.status?.readyReplicas ?? 0,
      exists: deployment !== null,
      resourceVersion: deployment?.metadata.resourceVersion,
    };
  }

  /**
   * Before a cold start asks for its pod: room for it in its account's quota (waitForRoom). Asked for without room, the
   * pod would be refused by the quota, and the ReplicaSet's controller would try again after a pause that doubles each
   * time, whatever room came meanwhile. Once the call has its room, the account keeps room for the next cold start
   * (keepRoomAhead), while the call goes on. An account's checks run one at a time, the room kept ahead in its check's
   * turn. Nothing is read without the view, which knows what a pod's RuntimeClass adds to it, or in an account with no
   * pod, where nothing holds room.
   */
  private async roomFor(fn: FunctionWorkload, room: Pick<InvokeOptions, 'makeRoom' | 'roomAheadMb'>, deadline: number): Promise<void> {
    const view = this.view;
    const ns = this.namespaceOf(fn);
    const pods = view?.current ? view.podsIn(ns) : [];
    if (pods.length === 0) return;
    const overhead = pods.find((pod) => pod.overhead)?.overhead;
    const need = this.startCharge(fn.memory, overhead);
    // The call goes on once it has its room, or ends with the turn's failure; the turn goes on for the room kept ahead.
    let roomFound!: () => void;
    const found = new Promise<void>((resolve) => (roomFound = resolve));
    const turn = this.inTurn(ns, async () => {
      const status = await this.waitForRoom(fn, need, room.makeRoom, deadline);
      this.holdRoom(ns, workloadResourceName(fn), need);
      // What the quota as read doesn't count yet, and what it counts still, as the call goes on.
      const after = { held: this.roomHeld(ns), stopping: this.podsStopping(ns) };
      roomFound();
      try {
        await this.keepRoomAhead(fn, status, after, overhead, room);
      } catch (error) {
        this.logger.error(`Cold start: ${fn.id}'s room kept ahead in its account's quota failed: ${describeError(error)}`);
      }
    });
    await Promise.race([found, turn]);
  }

  /**
   * Room for a cold start's pod, `need`, in its account's quota, beside the room other cold starts found a moment ago
   * for pods it doesn't count yet: at once where it has it. Else, where the pods told to stop wouldn't give it either
   * once gone, `makeRoom` stops instances of the account's that run no call; the call then waits for the room, which
   * the quota counts once their pods have gone. Where nothing can give it, or it hasn't come by the wait's end, the
   * call is refused, as Lambda refuses a call past its account's limit. The quota as last read, with the room.
   */
  private async waitForRoom(fn: FunctionWorkload, need: QuotaAmounts, makeRoom: InvokeOptions['makeRoom'], deadline: number): Promise<QuotaStatus | undefined> {
    const ns = this.namespaceOf(fn);
    const path = paths.core(ns, 'resourcequotas', TENANT_QUOTA_NAME);
    const read = async () => (await this.api.get<ResourceQuota>(path))?.status;
    let status = await read();
    const short = shortOf(status, need, this.roomHeld(ns));
    if (!short) return status;
    const beyond = shortOf(status, need, this.roomHeld(ns), sumOf([...this.podsStopping(ns).values()]));
    if (beyond && !(await makeRoom?.(beyond))) {
      this.logger.log(`Cold start: ${fn.id} refused, its account's quota ${describeAmounts(beyond)} short, and no instance of the account's free to stop`);
      throw new FunctionThrottledError(ACCOUNT_AT_ITS_LIMIT, 'account');
    }
    const freeing = beyond ? 'instances that ran no call stopped' : 'pods told to stop on their way';
    this.logger.log(`Cold start: ${fn.id} waits for room in its account's quota, ${describeAmounts(short)} short, ${freeing}`);
    const until = Math.min(deadline, Date.now() + ROOM_WAIT_MS);
    for (let left: QuotaAmounts | undefined = short; left; left = shortOf((status = await read()), need, this.roomHeld(ns))) {
      if (Date.now() + ROOM_READ_MS > until) {
        this.logger.warn(`Cold start: ${fn.id} refused, its account's quota still ${describeAmounts(left)} short when its wait for room ended`);
        throw new FunctionThrottledError(ACCOUNT_AT_ITS_LIMIT, 'account');
      }
      await sleep(ROOM_READ_MS);
    }
    return status;
  }

  /**
   * Once a cold start has its room: room kept for one more instance of the largest size the account may start, so
   * that the next cold start finds it at once rather than waiting for a stop, which takes the stop's delay and more.
   * Where the quota as the cold start last read it, with the room held, would lack it once the pods told to stop have
   * gone, `makeRoom` stops instances of the account's that run no call, the longest idle first, if they can give it.
   * Still in the account's turn: the next check waits until the view shows their pods told to stop, a moment at most,
   * and counts them as room on its way.
   */
  private async keepRoomAhead(
    fn: FunctionWorkload,
    status: QuotaStatus | undefined,
    after: { held: QuotaAmounts; stopping: Map<string, QuotaAmounts> },
    overhead: FunctionPod['overhead'],
    room: Pick<InvokeOptions, 'makeRoom' | 'roomAheadMb'>,
  ): Promise<void> {
    if (!status || !room.makeRoom || !room.roomAheadMb) return;
    const ns = this.namespaceOf(fn);
    const largestMb = await room.roomAheadMb();
    const next = this.startCharge(largestMb, overhead);
    // Pods told to stop since the quota was read are on their way too, and stay so once gone, which it counted.
    const lacking = () => {
      for (const [pod, charge] of this.podsStopping(ns)) after.stopping.set(pod, charge);
      return shortOf(status, next, after.held, sumOf([...after.stopping.values()]));
    };
    const short = lacking();
    if (!short || !(await room.makeRoom(short, true))) return;
    this.logger.log(`Cold start: ${fn.id} left its account's quota ${describeAmounts(short)} short of room for another ${largestMb} MB instance: instances that ran no call stopped`);
    const until = Date.now() + STOPS_SEEN_MS;
    while (lacking() && this.view?.current && Date.now() < until) await sleep(STOPS_SEEN_READ_MS);
  }

  /** What a pod of `memoryMb` counts against its account's quota as it starts, with what its RuntimeClass adds to it. */
  private startCharge(memoryMb: number, overhead: FunctionPod['overhead']): QuotaAmounts {
    return podCharge(functionResources(memoryMb, this.settings.startCpu.millicores), overhead);
  }

  /**
   * The account's pods told to stop that its quota counts still, by name, with what each counts until it has gone: not
   * one the quota counts no more, though it hasn't gone, whose room is there already.
   */
  private podsStopping(ns: string): Map<string, QuotaAmounts> {
    const now = Date.now();
    return new Map((this.view?.podsIn(ns) ?? []).flatMap((pod) => (pod.charge && countedWhileStopping(pod, now) ? [[pod.name, pod.charge] as const] : [])));
  }

  /** `work`, once the namespace's room checks before it have ended, whatever their outcome. */
  private inTurn<T>(ns: string, work: () => Promise<T>): Promise<T> {
    const mine = (this.roomTurns.get(ns) ?? Promise.resolve()).then(work);
    const ended = mine.then(
      () => undefined,
      () => undefined,
    );
    this.roomTurns.set(ns, ended);
    void ended.then(() => {
      if (this.roomTurns.get(ns) === ended) this.roomTurns.delete(ns);
    });
    return mine;
  }

  /** The room the account's cold starts found and hold, for pods the view doesn't show yet, which the quota doesn't count yet. */
  private roomHeld(ns: string): QuotaAmounts {
    const now = Date.now();
    const held = (this.heldRoom.get(ns) ?? []).filter(
      (room) => room.until > now && (this.view?.podsOf(ns, room.workload) ?? []).every((pod) => room.podsBefore.has(pod.name)),
    );
    if (held.length > 0) this.heldRoom.set(ns, held);
    else this.heldRoom.delete(ns);
    return sumOf(held.map((room) => room.need));
  }

  private holdRoom(ns: string, workload: string, need: QuotaAmounts): void {
    const podsBefore = new Set((this.view?.podsOf(ns, workload) ?? []).map((pod) => pod.name));
    this.heldRoom.set(ns, [...(this.heldRoom.get(ns) ?? []), { workload, need, podsBefore, until: Date.now() + ROOM_HELD_MS }]);
  }

  /**
   * Raises $LATEST's Deployment, read at zero at `resourceVersion`, to one instance, by a write that Kubernetes refuses
   * when the Deployment has changed since that read: an instance asked for meanwhile, by the burst scaler or another
   * call's cold start, is never taken back. A refused write is followed by a read. A count above zero is left as it is,
   * the call going on to wait for those instances. A count still at zero, the change having been another field's, such as
   * the Deployment's status, is raised again from the new read. A key due a renewal is renewed in the same write, while no
   * pod holds it (ADR 0014, 5), and stays due when another raised the count first.
   */
  private async raiseFromZero(fn: FunctionWorkload, resourceVersion: string | undefined, start: InvokeOptions['start']): Promise<void> {
    const fresh = await start?.();
    for (let attempt = 1, version = resourceVersion; ; attempt++) {
      try {
        if (fresh && (await this.rollEnvironment(fresh, 1, version))) {
          this.logger.log(`Cold start: starting ${fn.id} from zero with a fresh key`);
        } else {
          this.logger.log(`Cold start: scaling ${fn.id} from zero`);
          await this.api.scaleDeployment(this.namespaceOf(fn), workloadResourceName(fn), 1, version);
        }
        return;
      } catch (error) {
        if (!isConflict(error) || attempt === RAISE_FROM_ZERO_ATTEMPTS) throw error;
      }
      const now = await this.instances(fn);
      if (now.desired > 0) {
        this.logger.log(`Cold start: ${fn.id} was raised from zero meanwhile, to ${now.desired}`);
        return;
      }
      version = now.resourceVersion;
    }
  }

  async readyInstances(fn: FunctionWorkload): Promise<number> {
    return (await this.instances(fn)).ready;
  }

  async desiredInstances(fn: FunctionWorkload): Promise<number> {
    return (await this.instances(fn)).desired;
  }

  async ping(timeoutMs: number): Promise<void> {
    // /version needs no more than a login: every ServiceAccount may read it.
    const { status } = await this.api.request('GET', '/version', { timeoutMs });
    if (status !== 200) throw new Error(`the API server answered ${status}`);
  }

  async workloads(fn?: FunctionRef): Promise<WorkloadInstances[]> {
    // The function's, in its namespace, by its label; or FF's in every namespace, a read the backend's ClusterRole allows (deploy/k8s/README.md).
    const deployments = fn
      ? await this.api.list<Deployment>(paths.apps(this.namespaceOf(fn), 'deployments'), `${LABELS.managedBy}=${MANAGED_BY},${LABELS.functionId}=${fn.id}`)
      : await this.api.list<Deployment>(paths.allApps('deployments'), `${LABELS.managedBy}=${MANAGED_BY}`);
    return deployments.flatMap((deployment) => this.workloadIn(deployment) ?? []);
  }

  async accountWorkloads(accountId: string): Promise<WorkloadInstances[]> {
    const ns = this.namespaceOf({ accountId });
    const deployments = await this.api.list<Deployment>(paths.apps(ns, 'deployments'), `${LABELS.managedBy}=${MANAGED_BY}`);
    // Every pod of an account runs in the same RuntimeClass: what it adds to one, it adds to each.
    const overhead = this.view?.podsIn(ns).find((pod) => pod.overhead)?.overhead;
    return deployments.flatMap((deployment) => {
      const workload = this.workloadIn(deployment);
      return workload ? [{ ...workload, charge: chargeOf(deployment.spec?.template, overhead) }] : [];
    });
  }

  /** One of FF's Deployments, as a workload: none outside an account's namespace, or for a version FF doesn't name. */
  private workloadIn(deployment: Deployment): WorkloadInstances | undefined {
    const labels = deployment.metadata.labels;
    const functionId = labels?.[LABELS.functionId];
    // Only FF's tenant namespaces: a label is easy to copy.
    if (!functionId || !deployment.metadata.namespace?.startsWith(this.settings.namespacePrefix)) return undefined;
    const version = isVersionLabelled(labels) ? Number(labels?.[LABELS.version]) : undefined;
    if (version !== undefined && !(Number.isInteger(version) && version > 0)) return undefined; // no version FF names
    const template = deployment.spec?.template;
    return {
      functionId,
      version,
      desired: deployment.spec?.replicas ?? 0,
      ready: deployment.status?.readyReplicas ?? 0,
      revision: template?.metadata?.annotations?.[ANNOTATIONS.environmentRevision],
      codeImage: codeImageOf(template),
    };
  }

  async podRevisions(fn: FunctionRef): Promise<string[]> {
    const pods = await this.api.list<Pod>(paths.core(this.namespaceOf(fn), 'pods'), `${LABELS.functionId}=${fn.id}`);
    return pods
      .filter((pod) => pod.status?.phase !== 'Succeeded' && pod.status?.phase !== 'Failed')
      .map((pod) => pod.metadata.annotations?.[ANNOTATIONS.environmentRevision] ?? '');
  }

  async codeImagesByFunction(): Promise<Map<string, string>> {
    // The same one list of FF's Deployments in every namespace as above.
    const deployments = await this.api.list<Deployment>(paths.allApps('deployments'), `${LABELS.managedBy}=${MANAGED_BY}`);
    const images = new Map<string, string>();
    for (const deployment of deployments) {
      const functionId = deployment.metadata.labels?.[LABELS.functionId];
      if (!functionId || !deployment.metadata.namespace?.startsWith(this.settings.namespacePrefix)) continue;
      // $LATEST's alone: a version's Deployment is made of the registry's image at each first call, and goes when idle.
      if (isVersionLabelled(deployment.metadata.labels)) continue;
      const reference = codeImageOf(deployment.spec?.template);
      if (reference) images.set(functionId, reference);
    }
    return images;
  }

  async invoke(fn: FunctionWorkload, payload: unknown, options: InvokeOptions = {}): Promise<InvokeResult> {
    const { start } = options;
    const arrived = Date.now();
    let initMs: number | undefined;
    // A cold start's moments, as the driver sees them; none for a warm call. And what the runtime said of its start.
    let moments: ColdStartMoments | undefined;
    let told: RuntimeStart | undefined;
    // The answer of a cold start's call sent to its pod as it started, and when it was sent; none for any other call.
    let early: { res: KubeResponse; sentAt: number } | undefined;
    const sent = (at: number) => {
      if (moments) moments.given = at;
    };
    try {
      const { desired, ready, exists, resourceVersion } = await this.instances(fn);
      // The Deployment's status counts a pod ready a moment after the view shows it: a call in that moment is warm.
      if (ready === 0 && !(desired > 0 && this.readyInView(fn).length > 0)) {
        moments = { arrived };
        // A cold start: how long it takes is recorded, even when it fails (D7 doesn't bill it).
        const waitStarted = Date.now();
        const readyMs = this.settings.readyTimeoutSeconds * 1000;
        const deadline = waitStarted + readyMs;
        try {
          if (!exists && fn.version !== undefined) {
            // A version's first call, or its first since it went idle: its objects made, with one instance.
            const workload = await start?.();
            if (!workload) throw new OrchestratorError(`Version ${fn.version} of function ${fn.id} has no Deployment, and the call gave no way to make one`);
            await this.roomFor(fn, options, deadline);
            this.logger.log(`Cold start: deploying version ${fn.version} of ${fn.id}`);
            await this.deployVersion(workload);
            moments.podAsked = Date.now();
          } else if (desired === 0) {
            // Only raise from zero: an instance may already be starting, perhaps asked for by the scaler for a burst of
            // calls, and setting 1 here would take the others away again.
            await this.roomFor(fn, options, deadline);
            await this.raiseFromZero(fn, resourceVersion, start);
            moments.podAsked = Date.now();
          }
          early = await this.callAsItStarts(fn, payload, options, deadline, sent);
          if (!early) await this.waitForAnInstance(fn, Math.max(0, deadline - Date.now()), readyMs);
        } finally {
          initMs = Date.now() - waitStarted;
        }
        if (early) {
          told = runtimeStartIn(early.res.headers);
          const loadFailed = headerValue(early.res.headers[LOAD_FAILED_HEADER]) === 'true';
          if (!loadFailed && !waitedForLoad(told, arrived)) {
            // The pod had loaded the code before the call came, and the kubelet hadn't yet said it was ready: a warm
            // call, which took this way only because no instance was ready yet. No cold start is counted for it.
            initMs = undefined;
            moments = undefined;
          } else {
            // The call waited for its runtime to load the code, as the runtime says, or at least until it was sent.
            const loaded = told && told.startedAt >= arrived - START_WINDOW_MS ? startMoments(told).loaded! : early.sentAt;
            initMs = Math.max(early.sentAt, loaded) - waitStarted;
          }
          if (loadFailed) throw this.loadFailure(early.res);
        }
      }
      const res = early?.res ?? (await this.post(fn, payload, options, sent));
      if (moments) told ??= runtimeStartIn(res.headers);
      return { ...this.toResult(res), ...(initMs !== undefined ? { initMs } : {}) };
    } catch (error) {
      throw withInitMs(error, initMs);
    } finally {
      if (moments) this.tellColdStart(fn, moments, told);
    }
  }

  /**
   * A cold start's stages, to whoever counts them. The container's start, its listening and its load come from the
   * runtime, to the millisecond, when the answer was its first and its start began with the call (since protocol 4).
   * Else the container's start comes from the view: the first of the workload's pods to start since the call arrived,
   * told to stop or not; then its boot and its load are unknown.
   */
  private tellColdStart(fn: FunctionWorkload, moments: ColdStartMoments, told?: RuntimeStart): void {
    if (!this.coldStartStages) return;
    if (told && told.startedAt >= moments.arrived - START_WINDOW_MS) {
      Object.assign(moments, startMoments(told));
      // A call sent while the code loaded was held for the load: the function was given it as the code had loaded.
      if (moments.given !== undefined && moments.given < moments.loaded!) moments.given = moments.loaded;
    } else if (this.view?.current) {
      const starts = this.view
        .podsOf(this.namespaceOf(fn), workloadResourceName(fn))
        .map((pod) => pod.startedAt)
        .filter((at): at is number => at !== undefined && at >= moments.arrived - START_WINDOW_MS);
      if (starts.length > 0) moments.containerStarted = Math.min(...starts);
    }
    this.coldStartStages(stagesOf(moments));
  }

  /** `sent` is told as each attempt is sent: the last one is when the function was given the call. */
  private async post(fn: FunctionWorkload, payload: unknown, options: InvokeOptions, sent?: (at: number) => void): Promise<KubeResponse> {
    const ns = this.namespaceOf(fn);
    const name = workloadResourceName(fn);
    const body = JSON.stringify(payload);
    const headers = callHeaders(options);
    const timeoutMs = callTimeoutMs(fn);
    const direct = this.settings.invokeMode === 'direct';
    // Direct: the Service's own address; tried again, on a connection of its own, since one kept alive could lead back to
    // the pod that refused.
    const send = direct
      ? (again: boolean) =>
          postJson(`http://${name}.${ns}.svc:${RUNTIME_PORT}/invoke`, body, { timeoutMs, headers, fresh: again, connectTimeoutMs: this.connectTimeoutMs })
      : () => this.postThroughProxy(paths.serviceProxy(ns, name, 'http', '/invoke'), body, timeoutMs, headers);
    // To one pod, on a connection of its own, as a cold start's call goes to its starting pod.
    const sendToPod = (pod: FunctionPod) =>
      direct
        ? postJson(`http://${pod.address}:${RUNTIME_PORT}/invoke`, body, { timeoutMs, headers, fresh: true, connectTimeoutMs: this.connectTimeoutMs })
        : this.postThroughProxy(paths.podProxy(ns, pod.name, RUNTIME_PORT, '/invoke'), body, timeoutMs, headers);
    // A call the function never got is tried again, a little later each time, for a few seconds from the first refusal,
    // before it fails. A pod that has just become ready joins the Service's endpoints on each node a moment later, and
    // until then the Service refuses a direct call's connection: the first try again comes soon, as that moment is
    // short. A Service just made isn't known on each node for a moment either, and a connection made then goes out of
    // the cluster, out of reach or never made: the node keeps routing it as it routed its first packet, so it is tried
    // again on a connection of its own. A pod that stops refuses, saying the call never ran, what still reaches it (both
    // runtimes), while the others take it. A call that the Service didn't take, as no runtime refused it, goes at once to
    // a ready pod the view shows, which needs no endpoint: the Service's endpoints follow a pod's ready a moment later on
    // each node, a longer moment on a busy server. Refused there too, it goes back to the Service after the pause.
    let deadline: number | undefined;
    let pod: FunctionPod | undefined;
    for (let wait = FIRST_RETRY_MS; ; ) {
      let res: KubeResponse | undefined;
      let failure: unknown;
      try {
        sent?.(Date.now());
        res = await (pod ? sendToPod(pod) : send(deadline !== undefined));
      } catch (error) {
        failure = error;
      }
      const notRun = res !== undefined && res.status === 503 && res.headers[NOT_RUN_HEADER] !== undefined;
      const refused = res
        ? notRun || (!direct && (proxyReachedNoPod(res) || (pod !== undefined && proxyNeverReachedPod(res))))
        : direct && neverConnected(failure);
      deadline ??= Date.now() + this.refusedRetryMs;
      if (refused && !notRun && pod === undefined && Date.now() <= deadline) {
        const ready = this.readyInView(fn).filter((one) => one.address !== undefined);
        pod = ready[Math.floor(Math.random() * ready.length)];
        if (pod) {
          this.logger.log(`Calling ${fn.id} at its ready pod ${pod.name}: its Service didn't take the call`);
          continue;
        }
      }
      if (!refused || Date.now() + wait > deadline) {
        if (res) return res;
        throw failure;
      }
      pod = undefined;
      await sleep(wait);
      wait = Math.min(2 * wait, 1000);
    }
  }

  /**
   * A cold start's call sent to its pod while the pod starts, rather than once it is ready: as soon as the view shows a
   * pod of the workload with its address whose runtime holds a call for its load (protocol 4), with the start-up limit
   * left before `deadline` for that hold. A connection not made is tried again on a new one, 50 ms after, for the
   * start-up limit at most: refused, the runtime not listening yet; out of reach or not made in time, the pod's network
   * not up yet, as under gVisor, whose sandbox answers for the pod's address only once it has started. The call's own
   * limits count from the deadline, so that the whole wait is no longer than before. Undefined when the call never
   * reached a runtime, which leaves it to the wait for a ready instance: the early call turned off, the view not
   * current, an instance ready, the pods on protocol 3, no address within the time; the pod gone or told to stop; still
   * not reached at the limit; or refused unrun, as its runtime stops. A connection broken once the call was sent fails
   * the call, as a ready pod's does: it may have run.
   */
  private async callAsItStarts(
    fn: FunctionWorkload,
    payload: unknown,
    options: InvokeOptions,
    deadline: number,
    sent: (at: number) => void,
  ): Promise<{ res: KubeResponse; sentAt: number } | undefined> {
    if (!this.settings.earlyCall || !this.view) return undefined;
    const pod = await this.takeStartingPod(fn, deadline);
    if (!pod) return undefined;
    try {
      return await this.sendAsItStarts(fn, pod, payload, options, deadline, sent);
    } finally {
      this.hold(pod, -1);
    }
  }

  /** callAsItStarts's sending, to the pod it took. */
  private async sendAsItStarts(
    fn: FunctionWorkload,
    pod: FunctionPod,
    payload: unknown,
    options: InvokeOptions,
    deadline: number,
    sent: (at: number) => void,
  ): Promise<{ res: KubeResponse; sentAt: number } | undefined> {
    const ns = this.namespaceOf(fn);
    const body = JSON.stringify(payload);
    const headers = callHeaders(options);
    const direct = this.settings.invokeMode === 'direct';
    const refusedUntil = Math.min(Date.now() + initLimitMs(fn), deadline - initLimitMs(fn));
    this.logger.log(`Cold start: calling ${fn.id} at its pod ${pod.name} as it starts`);
    let notReached = '';
    for (;;) {
      const timeoutMs = deadline - Date.now() + callTimeoutMs(fn);
      const sentAt = Date.now();
      sent(sentAt);
      let res: KubeResponse | undefined;
      try {
        // Direct, on a connection of its own: the pod's address is its alone, and none is kept for it.
        res = direct
          ? await postJson(`http://${pod.address}:${RUNTIME_PORT}/invoke`, body, { timeoutMs, headers, fresh: true, connectTimeoutMs: this.connectTimeoutMs })
          : await this.postThroughProxy(paths.podProxy(ns, pod.name, RUNTIME_PORT, '/invoke'), body, timeoutMs, headers);
      } catch (error) {
        // A call that may have reached the runtime is not sent again: it may have run. One that never connected is
        // tried again below, on a new connection: giving the pod up for the Service would wait for it to be ready.
        if (!direct || !neverConnected(error)) throw error;
        notReached = error.code ?? '';
      }
      if (res && !proxyReachedNoPod(res)) {
        return res.headers[NOT_RUN_HEADER] !== undefined || proxyNeverReachedPod(res) ? undefined : { res, sentAt };
      }
      // Not reached: its runtime doesn't listen yet, or its network isn't up.
      if (Date.now() + STARTING_POD_RETRY_MS > refusedUntil) {
        this.logger.log(`Cold start: ${fn.id}'s pod ${pod.name} not reached as it starts (${notReached || 'refused'}): its call waits for a ready instance`);
        return undefined;
      }
      await sleep(STARTING_POD_RETRY_MS);
      if (!this.stillStarting(fn, pod)) return undefined;
    }
  }

  /**
   * Waits for a pod that can take a cold start's call as it starts (callAsItStarts), and counts the call as its: of
   * those starting, the one that holds the fewest of these calls, the first the view lists if several do, so that the
   * calls of a burst at zero spread over the pods it starts. Undefined as soon as the view can't say, an instance is
   * ready, the workload's pods all run an older protocol, every starting pod holds what its runtime takes at once, or
   * the time left before `deadline` is less than the start-up limit, which the runtime may hold the call for. The pod
   * is taken as it is chosen, so that two calls woken by one change to the view count each other.
   */
  private async takeStartingPod(fn: FunctionWorkload, deadline: number): Promise<FunctionPod | undefined> {
    const view = this.view!;
    const ns = this.namespaceOf(fn);
    const name = workloadResourceName(fn);
    const holdMs = initLimitMs(fn);
    for (;;) {
      if (!view.current || deadline - Date.now() < holdMs) return undefined;
      const mark = view.mark(ns, name);
      const pods = view.podsOf(ns, name).filter((pod) => !pod.stopping);
      if (pods.some((pod) => pod.ready)) return undefined;
      const starting = pods.filter((pod) => pod.address !== undefined && (pod.protocol ?? 0) >= EARLY_CALL_PROTOCOL);
      if (starting.length > 0) {
        const fewest = starting.reduce((chosen, pod) => (this.held(pod) < this.held(chosen) ? pod : chosen));
        if (this.held(fewest) >= RUNTIME_CALLS_AT_ONCE) return undefined;
        this.hold(fewest, 1);
        return fewest;
      }
      if (pods.length > 0 && pods.every((pod) => (pod.protocol ?? 0) < EARLY_CALL_PROTOCOL)) return undefined;
      const changed = await view.nextChange(ns, name, Math.min(deadline - holdMs - Date.now(), this.pollIntervalMs), { since: mark });
      // No pod for a while: the quota may have refused it.
      if (!changed && pods.length === 0) this.throwIfRefusedRoom(fn, await this.api.get<Deployment>(paths.apps(ns, 'deployments', name)));
    }
  }

  /** How many cold starts' calls sent to the pod as it started wait for its answer. */
  private held(pod: FunctionPod): number {
    return this.heldByPod.get(`${pod.namespace}/${pod.name}`) ?? 0;
  }

  /** Counts a call more, or less, as the pod's. */
  private hold(pod: FunctionPod, change: 1 | -1): void {
    const key = `${pod.namespace}/${pod.name}`;
    const count = (this.heldByPod.get(key) ?? 0) + change;
    if (count > 0) this.heldByPod.set(key, count);
    else this.heldByPod.delete(key);
  }

  /** Whether the view still shows the pod, not told to stop: a call it refused may be tried on it again. */
  private stillStarting(fn: FunctionWorkload, pod: FunctionPod): boolean {
    const view = this.view!;
    const now = view.current ? view.podsOf(this.namespaceOf(fn), workloadResourceName(fn)).find((other) => other.name === pod.name) : undefined;
    return now !== undefined && !now.stopping;
  }

  /** The error of a load that failed, as the runtime answered it to a call it held: the same as the wait for a ready pod reads in its log. */
  private loadFailure(res: KubeResponse): Error {
    const failure = runtimeError((() => {
      try {
        return JSON.parse(res.body) as unknown;
      } catch {
        return undefined;
      }
    })());
    return failure ? new FunctionLoadError(failure.errorType, failure.errorMessage) : new OrchestratorError(`The function failed to load: HTTP ${res.status}: ${res.body.slice(0, 300)}`);
  }

  /** Through the cluster API's proxy, to the function's Service or to one of its pods: development's path. */
  private async postThroughProxy(path: string, body: string, timeoutMs: number, headers: Record<string, string>): Promise<KubeResponse> {
    try {
      return await this.api.request('POST', path, { body, timeoutMs, headers });
    } catch (error) {
      // Giving up waiting is the same timeout in both modes, so development records what production does.
      if (error instanceof KubeRequestTimeoutError) throw noResponseWithin(timeoutMs);
      throw error;
    }
  }

  private toResult(res: KubeResponse): InvokeResult {
    const parsed = (() => {
      try {
        return res.body ? (JSON.parse(res.body) as unknown) : null;
      } catch {
        return undefined;
      }
    })();
    // The runtime measures every call it ran, failed ones too: what D7 bills for errors and timeouts (P-20).
    const logResult = headerValue(res.headers[LOG_RESULT_HEADER]);
    const report: CallReport = {
      durationMs: measure(res.headers['x-ff-duration-ms']),
      memoryUsedMb: measure(res.headers['x-ff-max-memory-used-mb']),
      ...(logResult !== undefined ? { logResult } : {}),
    };
    if (res.status === 200 && parsed !== undefined) {
      // The answer as the runtime sent it, which Lambda's Invoke gives back: none is null, as parsed.
      return { output: parsed, outputJson: res.body || 'null', ...report };
    }
    const failure = runtimeError(parsed);
    if (failure) {
      if (failure.errorType === 'Sandbox.Timedout') throw new FunctionTimeoutError(failure.errorMessage, report);
      if (res.headers['x-ff-function-error']) throw new FunctionRuntimeError(failure.errorType, failure.errorMessage, report);
      // The runtime's queue: full, or no instance was free within one timeout.
      if (res.status === 429 && failure.errorType === 'TooManyRequestsException') throw new FunctionThrottledError(failure.errorMessage);
    }
    throw new OrchestratorError(`Invocation failed with HTTP ${res.status}: ${res.body.slice(0, 300)}`);
  }
}

/**
 * The error the runtime logged when the function's code failed to load: its
 * last "function initialization failed" line (both runtimes log one, as JSON).
 */
export function loadErrorIn(log: string): FunctionLoadError | undefined {
  for (const line of log.split('\n').reverse()) {
    try {
      const entry = JSON.parse(line) as { msg?: unknown; errorType?: unknown; errorMessage?: unknown };
      if (entry?.msg === 'function initialization failed' && typeof entry.errorType === 'string') {
        return new FunctionLoadError(entry.errorType, typeof entry.errorMessage === 'string' ? entry.errorMessage : '');
      }
    } catch {
      // not a JSON line
    }
  }
  return undefined;
}

/** The runtime's error answer, { errorType, errorMessage }, when the body is one. */
function runtimeError(body: unknown): { errorType: string; errorMessage: string } | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const { errorType, errorMessage } = body as { errorType?: unknown; errorMessage?: unknown };
  if (typeof errorType !== 'string') return undefined;
  return { errorType, errorMessage: typeof errorMessage === 'string' ? errorMessage : '' };
}

/** The backend gave up waiting for the function's answer. */
function noResponseWithin(timeoutMs: number): FunctionTimeoutError {
  return new FunctionTimeoutError(`No response within ${timeoutMs} ms`);
}

/** A header's value: its first, when it came twice. */
const headerValue = (header: string | string[] | undefined): string | undefined => (Array.isArray(header) ? header[0] : header);

/** What a call asks of the runtime beside its payload, in its headers. */
function callHeaders({ requestId, traceId, logTail, clientContext }: InvokeOptions): Record<string, string> {
  return {
    // The runtime logs the call under this ID, and answers with it, so that its log, its record and its usage share it.
    ...(requestId ? { [REQUEST_ID_HEADER]: requestId } : {}),
    ...(traceId ? { [TRACE_ID_HEADER]: traceId } : {}),
    ...(logTail ? { [LOG_TYPE_HEADER]: 'Tail' } : {}),
    ...(clientContext !== undefined ? { [CLIENT_CONTEXT_HEADER]: clientContext } : {}),
  };
}

/**
 * How long the driver waits for a call's answer once its runtime has it: a call may wait for a free instance (the
 * runtime then answers 429), then runs up to its timeout. The 2 s past that include the second the Node.js runtime may
 * wait for the call's output (OUTPUT_WAIT_MS).
 */
function callTimeoutMs(fn: FunctionWorkload): number {
  return maxQueueWaitMs(fn) + fn.timeout * 1000 + 2000;
}

/** The start an answer tells of: its runtime's, on the runtime's first answer and on that of a call held for its load, since protocol 4; none on any other. */
function runtimeStartIn(headers: http.IncomingHttpHeaders): RuntimeStart | undefined {
  const startedAt = measure(headers[STARTED_AT_HEADER]);
  const bootMs = measure(headers[BOOT_MS_HEADER]);
  const loadMs = measure(headers[LOAD_MS_HEADER]);
  return startedAt !== undefined && bootMs !== undefined && loadMs !== undefined ? { startedAt, bootMs, loadMs } : undefined;
}

/**
 * Whether a call sent to a pod as it started waited for its code to load, by what the runtime's answer tells: a
 * runtime tells its start on its first answer and on that of every call it held for its load, so an answer that tells
 * none, or tells a load that had ended before the call arrived, came from a pod that was already running its code.
 */
function waitedForLoad(told: RuntimeStart | undefined, arrived: number): told is RuntimeStart {
  return told !== undefined && startMoments(told).loaded! > arrived;
}

/** A number the runtime measured, from its answer's header: 0 is a measure; a missing or garbled header is none. */
function measure(header: string | string[] | undefined): number | undefined {
  const text = headerValue(header);
  if (text === undefined || text.trim() === '') return undefined;
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** How a direct call is sent: its limits, its headers, and whether on a connection of its own rather than one kept alive. */
interface DirectCall {
  /** How long it waits for the answer, from when its connection is made. */
  timeoutMs: number;
  /** How long it waits for its connection to be made. */
  connectTimeoutMs: number;
  headers: Record<string, string>;
  fresh: boolean;
}

/**
 * Direct (in-cluster) call to a function's Service or pod. A connection not made within `connectTimeoutMs` fails the call
 * with the error Node gives a connection the system gave up on, ETIMEDOUT, the call never sent: inside the cluster one
 * is made within milliseconds, and some never are, as one made before its node knew of a Service just made. Without it a
 * connection's time would count only once made, and one never made would wait for the system to give up, two minutes on.
 */
function postJson(url: string, body: string, call: DirectCall): Promise<KubeResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      {
        method: 'POST',
        agent: call.fresh ? false : functionConnections,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...call.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
        );
        res.on('error', reject);
      },
    );
    req.once('socket', (socket) => {
      // A connection kept alive is made already.
      if (!socket.connecting) return;
      const timer = setTimeout(() => req.destroy(noConnectionWithin(url, call.connectTimeoutMs)), call.connectTimeoutMs);
      const made = () => clearTimeout(timer);
      socket.once('connect', made).once('close', made);
    });
    req.setTimeout(call.timeoutMs, () => req.destroy(noResponseWithin(call.timeoutMs)));
    req.on('error', reject);
    req.end(body);
  });
}

/** The error of a direct call whose connection wasn't made in time, named as Node names a connection the system gave up on. */
function noConnectionWithin(url: string, timeoutMs: number): NodeJS.ErrnoException {
  return Object.assign(new Error(`connect ETIMEDOUT ${new URL(url).host}: no connection within ${timeoutMs} ms`), { code: 'ETIMEDOUT', syscall: 'connect' });
}

/** Whether a direct call failed before its connection was made: the call never reached a runtime, and may be sent again. */
function neverConnected(error: unknown): error is NodeJS.ErrnoException {
  const { code, syscall } = error as NodeJS.ErrnoException;
  return syscall === 'connect' && CONNECT_FAILURES.has(code ?? '');
}
