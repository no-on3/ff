import { Logger } from '@nestjs/common';
import { mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  ACCOUNT_AT_ITS_LIMIT,
  FunctionLoadError,
  FunctionRuntimeError,
  FunctionThrottledError,
  FunctionTimeoutError,
  InvalidLogCursorError,
  LogStoreUnavailableError,
  OrchestratorError,
  initMsOf,
} from '../orchestrator.errors';
import { ColdStartStages } from './cold-start-stages';
import { KubeApi, KubeApiError, KubeRequestTimeoutError, KubeResponse, RequestOptions } from './kube-client';
import { DriverOptions, KubernetesOrchestrator, isRolledOut, loadErrorIn } from './kubernetes.orchestrator';
import { KubernetesSettings } from './kubernetes.settings';
import { StoredLine, decodeCursor, pageQuery, tailQuery } from './log-store';
import { FunctionPod, PodWatch } from './pod-view';
import {
  BLOCKED_EGRESS_CIDRS,
  DATA_DB_CA_SECRET,
  INTERNET_PORTS,
  RUNTIME_PORT,
  TENANT_NETWORK_POLICY_NAME,
  TENANT_QUOTA_NAME,
  deploymentManifest,
  functionResources,
} from './manifests';
import { podCharge } from './quota-room';
import { ANNOTATIONS, LABELS, functionResourceName, accountNamespace } from './naming';
import { settings, tenant, until, workload } from './test-fixtures';

/* eslint-disable @typescript-eslint/no-explicit-any */
const rolledOut = (replicas: number) => ({
  metadata: { name: 'd', generation: 1 },
  spec: { replicas },
  status: { observedGeneration: 1, replicas, updatedReplicas: replicas, readyReplicas: replicas, availableReplicas: replicas },
});

/** A Deployment read at zero, at the version given. */
const atZero = (resourceVersion: string) => ({ metadata: { name: 'd', generation: 1, resourceVersion }, spec: { replicas: 0 }, status: { readyReplicas: 0 } });
/** A Deployment whose `replicas` instances are ready, at the version given. */
const readyAt = (replicas: number, resourceVersion: string) => ({ ...rolledOut(replicas), metadata: { name: 'd', generation: 1, resourceVersion } });
/** The API server's refusal of a write made on a version that is no longer the object's. */
const conflict = () =>
  new KubeApiError(409, 'Conflict', 'Operation cannot be fulfilled on deployments.apps "d": the object has been modified; please apply your changes to the latest version and try again');

/** Where the log store's queries go through the API server (P-43). */
const STORE_QUERY = '/api/v1/namespaces/ff-system/services/victoria-logs:9428/proxy/select/logsql/query?';

/** A runtime's lines in the log store, newest first: started, then failed to load the code; or started only. */
const LISTENING: StoredLine = { _time: '2026-10-16T10:00:00Z', _msg: '{"level":"info","msg":"runtime listening","port":8080}' };
const LOAD_FAILED: StoredLine[] = [
  {
    _time: '2026-10-16T10:00:01Z',
    _msg: '{"level":"error","msg":"function initialization failed","errorType":"Runtime.ImportModuleError","errorMessage":"Cannot find module \'lodash\'"}',
  },
  LISTENING,
];

/** A JSON merge patch applied, as RFC 7386 says: objects merged key by key, anything else replaced. */
function merged(target: any, patch: any): any {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) return patch;
  const result = typeof target === 'object' && target !== null && !Array.isArray(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) result[key] = merged(result[key], value);
  return result;
}

/** In-memory stand-in for the API server. */
class FakeKubeApi implements KubeApi {
  objects = new Map<string, any>();
  lists = new Map<string, any[]>();
  applied: Array<{ path: string; manifest: any }> = [];
  deleted: string[] = [];
  deletedCollections: Array<{ path: string; selector: string }> = [];
  listed: Array<{ path: string; selector: string }> = [];
  scaled: number[] = [];
  /** The version of the Deployment that each scale, and each apply of a Deployment, was made on, refused or not; undefined for none. */
  scaledOn: Array<string | undefined> = [];
  appliedOn: Array<string | undefined> = [];
  /**
   * What the next writes of a Deployment, a scale or an apply, do in its place: each throws what it returns, having
   * changed what it will first, as the API server refuses a write made on a version that is no longer the object's.
   */
  refusals: Array<() => Error> = [];
  requests: Array<{ method: string; path: string; options?: RequestOptions }> = [];
  /** What request() answers next; an Error is thrown, as the client would. */
  responses: Array<KubeResponse | Error> = [];
  /**
   * The log store's answer to every query through its Service proxy (P-43): rows,
   * newest first, as it sorts them, or the rows for a given query; an Error is
   * thrown. By default, the runtime's lines when its code failed to load: one
   * JSON object per line.
   */
  storeRows: StoredLine[] | Error | ((query: string) => StoredLine[]) = LOAD_FAILED;
  storeQueries: string[] = [];

  async apply<T>(path: string, manifest: object): Promise<T> {
    if (path.includes('/deployments/')) {
      this.appliedOn.push((manifest as any).metadata?.resourceVersion);
      const refusal = this.refusals.shift();
      if (refusal) throw refusal();
    }
    this.applied.push({ path, manifest });
    return manifest as T;
  }
  async get<T>(path: string): Promise<T | null> {
    return (this.objects.get(path) as T) ?? null;
  }
  async delete(path: string): Promise<boolean> {
    this.deleted.push(path);
    return true;
  }
  async deleteCollection(path: string, selector: string): Promise<void> {
    this.deletedCollections.push({ path, selector });
  }
  async scaleDeployment(namespace: string, name: string, replicas: number, resourceVersion?: string): Promise<void> {
    this.scaledOn.push(resourceVersion);
    const refusal = this.refusals.shift();
    if (refusal) throw refusal();
    this.scaled.push(replicas);
    // Pretend the rollout completes immediately.
    this.objects.set(`/apis/apps/v1/namespaces/${namespace}/deployments/${name}`, rolledOut(replicas));
  }
  async list<T>(path: string, selector: string): Promise<T[]> {
    this.listed.push({ path, selector });
    return (this.lists.get(path) as T[]) ?? [];
  }
  /** The merge patches sent, in order; each merged into the object at its path, if any, as the API server merges it. */
  patched: Array<{ path: string; patch: any }> = [];
  async mergePatch(path: string, patch: object): Promise<void> {
    this.patched.push({ path, patch });
    const current = this.objects.get(path);
    if (current) this.objects.set(path, merged(current, patch));
  }
  /** The CPU resizes asked, in order. */
  resized: Array<{ namespace: string; pod: string; container: string; limit: string }> = [];
  async resizeCpu(namespace: string, pod: string, container: string, limit: string): Promise<void> {
    this.resized.push({ namespace, pod, container, limit });
  }
  /** The store's live tail: what it sends, and the paths asked for. */
  tailText = '';
  streamed: string[] = [];
  async stream(path: string): Promise<{ status: number; body: Readable }> {
    this.streamed.push(path);
    return { status: 200, body: Readable.from([Buffer.from(this.tailText)], { objectMode: false }) };
  }
  async request(method: string, path: string, options?: RequestOptions): Promise<KubeResponse> {
    if (path.startsWith(STORE_QUERY)) {
      const query = new URLSearchParams(path.slice(path.indexOf('?') + 1)).get('query') ?? '';
      this.storeQueries.push(query);
      if (this.storeRows instanceof Error) throw this.storeRows;
      const rows = typeof this.storeRows === 'function' ? this.storeRows(query) : this.storeRows;
      return { status: 200, headers: {}, body: rows.map((row) => JSON.stringify(row)).join('\n') };
    }
    this.requests.push({ method, path, options });
    const next = this.responses.shift() ?? { status: 200, headers: {}, body: 'null' };
    if (next instanceof Error) throw next;
    return next;
  }
}

/** A view of the pods that a test changes by hand: `change` gives the workload its pods and wakes who waits. */
class HandView implements PodWatch {
  current = true;
  /** How many pauses asked it for a change. */
  waits = 0;
  private pods: FunctionPod[] = [];
  /** The pods of the account's other workloads, which only an account's list shows. */
  others: FunctionPod[] = [];
  private changes = 0;
  private readonly wakers = new Set<() => void>();

  podsOf(): FunctionPod[] {
    return this.pods;
  }
  podsIn(): FunctionPod[] {
    return [...this.pods, ...this.others];
  }
  mark(): number {
    return this.changes;
  }
  change(pods: FunctionPod[]): void {
    this.pods = pods;
    this.changes += 1;
    for (const wake of [...this.wakers]) wake();
  }
  nextChange(_namespace: string, _workload: string, ms: number, { since }: { since?: number } = {}): Promise<boolean> {
    this.waits += 1;
    if (since !== undefined && this.changes > since) return Promise.resolve(true);
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.wakers.delete(wake);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.wakers.delete(wake);
        resolve(false);
      }, ms);
      this.wakers.add(wake);
    });
  }
}

describe('KubernetesOrchestrator', () => {
  const fn = workload();
  const ns = accountNamespace('ff-t-', fn.accountId);
  const name = functionResourceName(fn.id);
  const deploymentPath = `/apis/apps/v1/namespaces/${ns}/deployments/${name}`;
  let api: FakeKubeApi;
  let orchestrator: KubernetesOrchestrator;

  beforeEach(() => {
    api = new FakeKubeApi();
    orchestrator = new KubernetesOrchestrator(settings(), api, { pollIntervalMs: 5 });
  });

  describe('deploy', () => {
    it('applies tenant guardrails first, then the Service and the Deployment, which mounts the code image', async () => {
      await orchestrator.deploy(fn, tenant());

      expect(api.applied.map((a) => a.manifest.kind)).toEqual(['Namespace', 'ResourceQuota', 'LimitRange', 'NetworkPolicy', 'Service', 'Deployment']);
      expect(api.applied[0].path).toBe(`/api/v1/namespaces/${ns}`);
      expect(api.applied.every((a) => a.manifest.metadata.namespace === ns || a.manifest.kind === 'Namespace')).toBe(true);
    });

    it("sizes the namespace's quota from the account's plan (D5)", async () => {
      await orchestrator.deploy(fn, tenant({ pods: 7, cpu: '2', memory: '3Gi' }));

      const quota = api.applied.find((a) => a.manifest.kind === 'ResourceQuota')!;
      expect(quota.path).toBe(`/api/v1/namespaces/${ns}/resourcequotas/${TENANT_QUOTA_NAME}`);
      expect(quota.manifest.spec.hard).toMatchObject({
        pods: '7',
        'requests.cpu': '2',
        'limits.cpu': '2',
        'requests.memory': '3Gi',
        'limits.memory': '3Gi',
      });
    });

    it("gives the quota's CPU limits room for each pod to start with the start's CPU, where the settings give one", async () => {
      const starting = new KubernetesOrchestrator(settings({ startCpu: { millicores: 1000, seconds: 10 } }), api, { pollIntervalMs: 5 });

      await starting.deploy(fn, tenant({ pods: 7, cpu: '2', memory: '3Gi' }));
      api.objects.set(`/api/v1/namespaces/${ns}`, { metadata: { name: ns } });
      await starting.applyTenantLimits(fn.accountId, tenant({ pods: 7, cpu: '2', memory: '3Gi' }));

      const quotas = api.applied.filter((a) => a.manifest.kind === 'ResourceQuota').map((a) => a.manifest.spec.hard);
      expect(quotas.map((hard) => [hard['requests.cpu'], hard['limits.cpu']])).toEqual([
        ['2', '9000m'],
        ['2', '9000m'],
      ]);
    });

    it('starts new functions with max(1, minInstances) replicas', async () => {
      await orchestrator.deploy(workload({ minInstances: 0 }), tenant());
      await orchestrator.deploy(workload({ minInstances: 2 }), tenant());

      const replicas = api.applied.filter((a) => a.manifest.kind === 'Deployment').map((a) => a.manifest.spec.replicas);
      expect(replicas).toEqual([1, 2]);
    });

    it("mounts the code's image, inline code's as a package's, and writes no ConfigMap", async () => {
      const image = 'ff-dev-registry:5000/ff-code/123456789012@sha256:' + 'e'.repeat(64);

      await orchestrator.deploy(workload({ codeImage: image }), tenant());

      const deployment = api.applied.find((a) => a.manifest.kind === 'Deployment')!.manifest;
      expect(deployment.spec.template.spec.volumes[0]).toEqual({ name: 'code', image: { reference: image, pullPolicy: 'IfNotPresent' } });
      expect(api.applied.some((a) => a.manifest.kind === 'ConfigMap')).toBe(false);
    });

    it('refuses a function without an image of its code before touching the cluster', async () => {
      await expect(orchestrator.deploy(workload({ codeImage: undefined }), tenant())).rejects.toThrow(`Function ${fn.id} has no code image`);
      expect(api.applied).toHaveLength(0);
    });
  });

  describe('applyTenantLimits: a plan change, or internet egress turned on or off', () => {
    const internetRule = (manifest: any) => manifest.spec.egress.some((rule: any) => rule.to?.[0]?.ipBlock?.cidr === '0.0.0.0/0');

    it("rewrites the quota and the NetworkPolicy of the account's namespace at once, and nothing else", async () => {
      api.objects.set(`/api/v1/namespaces/${ns}`, { metadata: { name: ns } });

      await orchestrator.applyTenantLimits(fn.accountId, tenant({ pods: 40, cpu: '16', memory: '16Gi' }, true));
      await orchestrator.applyTenantLimits(fn.accountId, tenant({ pods: 40, cpu: '16', memory: '16Gi' }, false));

      expect(api.applied.map((a) => a.path)).toEqual([
        `/api/v1/namespaces/${ns}/resourcequotas/${TENANT_QUOTA_NAME}`,
        `/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies/${TENANT_NETWORK_POLICY_NAME}`,
        `/api/v1/namespaces/${ns}/resourcequotas/${TENANT_QUOTA_NAME}`,
        `/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies/${TENANT_NETWORK_POLICY_NAME}`,
      ]);
      expect(api.applied[0].manifest.spec.hard).toMatchObject({ pods: '40', 'limits.cpu': '16', 'limits.memory': '16Gi' });
      expect([internetRule(api.applied[1].manifest), internetRule(api.applied[3].manifest)]).toEqual([true, false]);
    });

    it("leaves an account without a namespace alone: its first function's deploy applies the plan", async () => {
      await orchestrator.applyTenantLimits(fn.accountId, tenant({ pods: 40 }));

      expect(api.applied).toEqual([]);
    });
  });

  describe("customers' database server (ADR 0008)", () => {
    const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
    const caPath = `/api/v1/namespaces/${ns}/secrets/${DATA_DB_CA_SECRET}`;

    it("writes the CA of the server's certificate into the tenant namespace before the Deployment, which mounts it", async () => {
      orchestrator = new KubernetesOrchestrator(settings({ dataDbCa: pem }), api, { pollIntervalMs: 5 });
      await orchestrator.deploy(fn, tenant());

      expect(api.applied.map((a) => a.manifest.kind)).toEqual(['Namespace', 'ResourceQuota', 'LimitRange', 'NetworkPolicy', 'Secret', 'Service', 'Deployment']);
      expect(api.applied[4].path).toBe(caPath);
      expect(Buffer.from(api.applied[4].manifest.data['ca.crt'], 'base64').toString()).toBe(pem);
    });

    it('writes it again with a plan or egress change, for the namespaces that exist', async () => {
      orchestrator = new KubernetesOrchestrator(settings({ dataDbCa: pem }), api, { pollIntervalMs: 5 });
      api.objects.set(`/api/v1/namespaces/${ns}`, { metadata: { name: ns } });
      await orchestrator.applyTenantLimits(fn.accountId, tenant());

      expect(api.applied.map((a) => a.path)).toContain(caPath);
    });

    it('writes no Secret when its certificate is a public one, as production has', async () => {
      await orchestrator.deploy(fn, tenant());

      expect(api.applied.some((a) => a.manifest.kind === 'Secret')).toBe(false);
    });
  });

  describe('update', () => {
    it("writes the plan's quota and the account's internet egress again, so a change reaches the namespace with the next update", async () => {
      await orchestrator.update(fn, tenant({ pods: 9 }, true));

      expect(api.applied.find((a) => a.manifest.kind === 'ResourceQuota')!.manifest.spec.hard.pods).toBe('9');
      expect(api.applied.find((a) => a.manifest.kind === 'NetworkPolicy')!.manifest.spec.egress).toContainEqual({
        to: [{ ipBlock: { cidr: '0.0.0.0/0', except: BLOCKED_EGRESS_CIDRS } }],
        ports: INTERNET_PORTS,
      });
    });

    it('keeps the current replica count, never going below minInstances', async () => {
      api.objects.set(deploymentPath, rolledOut(4));
      await orchestrator.update(fn, tenant());
      await orchestrator.update(workload({ minInstances: 6 }), tenant());

      const replicas = api.applied.filter((a) => a.manifest.kind === 'Deployment').map((a) => a.manifest.spec.replicas);
      expect(replicas).toEqual([4, 6]);
    });

    it('runs at least one replica for a function scaled to zero, so the wait checks a real pod', async () => {
      api.objects.set(deploymentPath, rolledOut(0));

      await orchestrator.update(fn, tenant());

      const deployment = api.applied.find((a) => a.manifest.kind === 'Deployment')!.manifest;
      expect(deployment.spec.replicas).toBe(1);
    });

    it('keeps the code ConfigMap the replaced version mounts, from before code came as an image, and deletes the others', async () => {
      const cm = (n: string) => ({ metadata: { name: n, creationTimestamp: '2026-10-21T09:00:00Z' } });
      api.lists.set(`/api/v1/namespaces/${ns}/configmaps`, [cm('fn-x-inline-now'), cm('fn-x-inline-before')]);
      api.objects.set(deploymentPath, {
        ...rolledOut(1),
        spec: { replicas: 1, template: { spec: { volumes: [{ name: 'code', configMap: { name: 'fn-x-inline-now' } }] } } },
      });

      await orchestrator.update(fn, tenant());

      expect(api.deleted).toEqual([`/api/v1/namespaces/${ns}/configmaps/fn-x-inline-before`]);
    });

    it('deletes the last code ConfigMap at the next rollout, once no pod mounts any', async () => {
      api.lists.set(`/api/v1/namespaces/${ns}/configmaps`, [{ metadata: { name: 'fn-x-inline-now' } }]);
      api.objects.set(deploymentPath, rolledOut(1));

      await orchestrator.update(fn, tenant());

      expect(api.deleted).toEqual([`/api/v1/namespaces/${ns}/configmaps/fn-x-inline-now`]);
    });
  });

  describe("the function's variables and secrets", () => {
    const secretPath = (slot: number) => `/api/v1/namespaces/${ns}/secrets/${name}-env-${slot}`;
    const withEnvironment = (revision: string, values: Record<string, string> = { DB_PASSWORD: 'hunter2' }) =>
      workload({ environment: { revision, values } });
    const applied = (kind: string) => api.applied.filter((a) => a.manifest.kind === kind);
    const lastDeployment = () => applied('Deployment').at(-1)!.manifest;
    /** The Deployment as the cluster now has it, rolled out. */
    const rollOut = () => api.objects.set(deploymentPath, { ...lastDeployment(), ...rolledOut(1), spec: { ...lastDeployment().spec, replicas: 1 } });

    it('writes them into the first Secret before the Deployment, which reads it through envFrom', async () => {
      await orchestrator.deploy(withEnvironment('r1'), tenant());

      expect(api.applied.map((a) => a.manifest.kind).slice(-2)).toEqual(['Secret', 'Deployment']);
      expect(applied('Secret')[0].path).toBe(secretPath(0));
      expect(lastDeployment().spec.template.spec.containers[0].envFrom).toEqual([{ secretRef: { name: `${name}-env-0` } }]);
    });

    it('keeps an unchanged environment where it is, written again', async () => {
      await orchestrator.deploy(withEnvironment('r1'), tenant());
      rollOut();

      await orchestrator.update({ ...withEnvironment('r1'), code: 'export const handler = async () => 2;' }, tenant());

      expect(applied('Secret').map((a) => a.path)).toEqual([secretPath(0), secretPath(0)]);
    });

    it("writes a new environment into the Secret the running version doesn't read, so its pods keep theirs", async () => {
      await orchestrator.deploy(withEnvironment('r1'), tenant());
      rollOut();
      await orchestrator.update(withEnvironment('r2', { DB_PASSWORD: 'new' }), tenant());
      rollOut();
      await orchestrator.update(withEnvironment('r3', { DB_PASSWORD: 'newer' }), tenant());

      expect(applied('Secret').map((a) => a.path)).toEqual([secretPath(0), secretPath(1), secretPath(0)]);
      expect(lastDeployment().spec.template.spec.containers[0].envFrom).toEqual([{ secretRef: { name: `${name}-env-0` } }]);
    });

    it('deletes the Secret no pod reads once the rollout is complete, and never the one in use', async () => {
      await orchestrator.deploy(withEnvironment('r1'), tenant());
      rollOut();
      await orchestrator.update(withEnvironment('r2', { DB_PASSWORD: 'new' }), tenant());
      rollOut();
      api.deleted = [];

      await orchestrator.waitUntilReady(withEnvironment('r2'), 100);

      expect(api.deleted).toEqual([secretPath(0)]);
    });

    it('deletes both once the function has none any more, and writes no Secret for it', async () => {
      await orchestrator.deploy(withEnvironment('r1'), tenant());
      rollOut();
      await orchestrator.update(fn, tenant());
      rollOut();
      api.deleted = [];

      await orchestrator.waitUntilReady(fn, 100);

      expect(applied('Secret')).toHaveLength(1);
      expect(lastDeployment().spec.template.spec.containers[0].envFrom).toBeUndefined();
      expect(api.deleted).toEqual([secretPath(0), secretPath(1)]);
    });

    it('keeps both while a rollout fails: a rollback needs the old values', async () => {
      await orchestrator.deploy(withEnvironment('r1'), tenant());
      api.objects.set(deploymentPath, { ...lastDeployment(), status: { observedGeneration: 1, replicas: 1, updatedReplicas: 1, availableReplicas: 0 } });
      api.deleted = [];

      await expect(orchestrator.waitUntilReady(withEnvironment('r1'), 30)).rejects.toThrow();

      expect(api.deleted).toEqual([]);
    });

    it('says only that a Secret could not be deleted, and the wait still succeeds', async () => {
      await orchestrator.deploy(withEnvironment('r1'), tenant());
      rollOut();
      api.delete = async () => {
        throw new Error('forbidden');
      };
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      await expect(orchestrator.waitUntilReady(withEnvironment('r1'), 100)).resolves.toBeUndefined();

      expect(warn).toHaveBeenCalledWith(`Could not delete the unused environment Secret ${ns}/${name}-env-1: forbidden`);
      warn.mockRestore();
    });
  });

  describe("renewEnvironment: a function's new key, rolled out in two writes (ADR 0014, 5)", () => {
    const secretPath = (slot: number) => `/api/v1/namespaces/${ns}/secrets/${name}-env-${slot}`;
    const withKey = (key: string, overrides = {}) => workload({ environment: { revision: `r1.${key}`, values: { AWS_ACCESS_KEY_ID: key } }, ...overrides });
    const versionPath = `/apis/apps/v1/namespaces/${ns}/deployments/${name}-v2`;
    /** The API server keeps what is applied, a Deployment as rolled out at once. */
    const keepApplied = () => {
      const apply = api.apply.bind(api);
      api.apply = async <T>(path: string, manifest: any): Promise<T> => {
        api.objects.set(path, manifest.kind === 'Deployment' ? { ...manifest, ...rolledOut(manifest.spec.replicas), spec: manifest.spec } : manifest);
        return apply<T>(path, manifest);
      };
    };

    it("writes $LATEST's new environment where its pods don't read it, then its template, its instances as they are, and nothing else", async () => {
      keepApplied();
      await orchestrator.deploy(withKey('AKFFOLD'), tenant());
      await orchestrator.scale(withKey('AKFFOLD'), 3);
      api.objects.set(deploymentPath, { ...api.applied.at(-1)!.manifest, ...rolledOut(3), spec: { ...api.applied.at(-1)!.manifest.spec, replicas: 3 } });
      api.applied = [];

      expect(await orchestrator.renewEnvironment(withKey('AKFFNEW'))).toBe(true);

      expect(api.applied.map((a) => a.path)).toEqual([secretPath(1), deploymentPath]);
      const deployment = api.applied[1].manifest;
      expect(deployment.spec.replicas).toBe(3);
      expect(deployment.spec.strategy).toEqual({ type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } });
      expect(deployment.spec.template.metadata.annotations[ANNOTATIONS.environmentRevision]).toBe('r1.AKFFNEW');
      expect(deployment.spec.template.spec.containers[0].envFrom).toEqual([{ secretRef: { name: `${name}-env-1` } }]);
      expect(Buffer.from(api.applied[0].manifest.data.AWS_ACCESS_KEY_ID, 'base64').toString()).toBe('AKFFNEW');
    });

    it("writes a version's own Secret again, which its pods read as they start, then its Deployment, its instances as they are", async () => {
      const version = withKey('AKFFNEW', { version: 2, lastVersion: 2 });
      api.objects.set(versionPath, { ...rolledOut(2), spec: { replicas: 2 } });

      expect(await orchestrator.renewEnvironment(version)).toBe(true);

      expect(api.applied.map((a) => a.path)).toEqual([`/api/v1/namespaces/${ns}/secrets/${name}-v2-env`, versionPath]);
      expect(api.applied[1].manifest.spec.replicas).toBe(2);
    });

    it('does nothing, and says so, for a workload with no Deployment', async () => {
      expect(await orchestrator.renewEnvironment(withKey('AKFFNEW', { version: 2 }))).toBe(false);
      expect(api.applied).toEqual([]);
    });

    describe('where pods start with more CPU than their size\'s', () => {
      const quotaPath = `/api/v1/namespaces/${ns}/resourcequotas/${TENANT_QUOTA_NAME}`;
      const quota = (hard: Record<string, string>) => ({ kind: 'ResourceQuota', spec: { hard: { pods: '20', 'requests.cpu': '8', 'requests.memory': '8Gi', ...hard } } });
      const starting = () => new KubernetesOrchestrator(settings({ startCpu: { millicores: 1000, seconds: 10 } }), api, { pollIntervalMs: 5 });
      beforeEach(() => api.objects.set(versionPath, { ...rolledOut(2), spec: { replicas: 2 } }));

      it("gives the account's quota, written before, room for them from the plan's values it holds, before the template", async () => {
        api.objects.set(quotaPath, quota({ 'limits.cpu': '8', 'limits.memory': '8Gi' }));

        expect(await starting().renewEnvironment(withKey('AKFFNEW', { version: 2, lastVersion: 2 }))).toBe(true);

        expect(api.applied.map((a) => a.path)).toEqual([quotaPath, `/api/v1/namespaces/${ns}/secrets/${name}-v2-env`, versionPath]);
        expect(api.applied[0].manifest.spec.hard).toMatchObject({ pods: '20', 'requests.cpu': '8', 'limits.cpu': '28000m', 'requests.memory': '8Gi', 'limits.memory': '8Gi' });
      });

      it('leaves a quota with the room, as the API server writes it back, alone', async () => {
        api.objects.set(quotaPath, quota({ 'limits.cpu': '28', 'limits.memory': '8Gi' }));

        await starting().renewEnvironment(withKey('AKFFNEW', { version: 2, lastVersion: 2 }));

        expect(api.applied.map((a) => a.path)).toEqual([`/api/v1/namespaces/${ns}/secrets/${name}-v2-env`, versionPath]);
      });

      it("doesn't read the quota where pods start with their size's CPU", async () => {
        api.objects.set(quotaPath, quota({ 'limits.cpu': '8' }));
        const read: string[] = [];
        const get = api.get.bind(api);
        api.get = async <T>(path: string): Promise<T | null> => (read.push(path), get<T>(path));

        await orchestrator.renewEnvironment(withKey('AKFFNEW', { version: 2, lastVersion: 2 }));

        expect(read).not.toContain(quotaPath);
        expect(api.applied.map((a) => a.path)).not.toContain(quotaPath);
      });
    });

    it("leaves $LATEST's two Secrets when a version's rollout is waited for: its Secret is its own", async () => {
      api.objects.set(versionPath, rolledOut(1));

      await orchestrator.waitUntilReady(withKey('AKFFNEW', { version: 2, lastVersion: 2 }), 100);

      expect(api.deleted).toEqual([]);
    });

    it('starts $LATEST from zero with the fresh key its call gives, its template written with one instance, where a scale would keep the old key', async () => {
      keepApplied();
      await orchestrator.deploy(withKey('AKFFOLD'), tenant());
      api.objects.set(deploymentPath, { ...api.applied.at(-1)!.manifest, spec: { ...api.applied.at(-1)!.manifest.spec, replicas: 0 }, status: { readyReplicas: 0 } });
      api.applied = [];

      await orchestrator.invoke(withKey('AKFFOLD'), {}, { start: async () => withKey('AKFFNEW') });

      expect(api.scaled).toEqual([]);
      expect(api.applied.map((a) => a.path)).toEqual([secretPath(1), deploymentPath]);
      expect(api.applied[1].manifest.spec.replicas).toBe(1);
      expect(api.requests).toHaveLength(1);
    });

    it("writes the fresh key's template on the version the count was read at, and leaves a count raised meanwhile as it is, the key then due still", async () => {
      keepApplied();
      await orchestrator.deploy(withKey('AKFFOLD'), tenant());
      const template = api.applied.at(-1)!.manifest;
      api.objects.set(deploymentPath, { ...template, ...atZero('41'), spec: { ...template.spec, replicas: 0 } });
      api.applied = [];
      api.appliedOn = [];
      // The burst scaler asked for two instances between the call's read and its write.
      api.refusals.push(() => {
        api.objects.set(deploymentPath, { ...template, ...readyAt(2, '42'), spec: { ...template.spec, replicas: 2 } });
        return conflict();
      });

      await orchestrator.invoke(withKey('AKFFOLD'), {}, { start: async () => withKey('AKFFNEW') });

      expect(api.appliedOn).toEqual(['41']);
      expect(api.applied.map((a) => a.path)).toEqual([secretPath(1)]);
      expect(api.scaled).toEqual([]);
      expect(api.objects.get(deploymentPath).spec.replicas).toBe(2);
      expect(api.requests).toHaveLength(1);
    });

    it('scales $LATEST from zero as it is when its call has no fresh key to give', async () => {
      api.objects.set(deploymentPath, { ...rolledOut(0), status: { readyReplicas: 0 } });

      await orchestrator.invoke(withKey('AKFFOLD'), {}, { start: async () => undefined });

      expect(api.scaled).toEqual([1]);
      expect(api.applied).toEqual([]);
    });
  });

  it('remove deletes the Deployment, the Service, every code ConfigMap, and both environment Secrets by name', async () => {
    await orchestrator.remove(fn);

    expect(api.deleted).toEqual([
      deploymentPath,
      `/api/v1/namespaces/${ns}/services/${name}`,
      `/api/v1/namespaces/${ns}/secrets/${name}-env-0`,
      `/api/v1/namespaces/${ns}/secrets/${name}-env-1`,
    ]);
    expect(api.deletedCollections).toEqual([
      { path: `/api/v1/namespaces/${ns}/configmaps`, selector: `ff.dev/function-id=${fn.id}` },
    ]);
  });

  describe("a version's objects, beside its function's $LATEST (ADR 0015)", () => {
    const servicePath = `/api/v1/namespaces/${ns}/services/${name}`;
    const versionName = `${name}-v2`;
    const versionDeploymentPath = `/apis/apps/v1/namespaces/${ns}/deployments/${versionName}`;
    const version = (overrides = {}) => workload({ version: 2, lastVersion: 2, ...overrides });
    /** $LATEST as it runs: its template's labels and its Service's selector, with or without the version label. */
    const latestRunning = (moved: boolean, deployment = rolledOut(1)) => {
      const label = moved ? { 'ff.dev/version': 'latest' } : {};
      api.objects.set(deploymentPath, { ...deployment, spec: { ...deployment.spec, template: { metadata: { labels: { 'ff.dev/function-id': fn.id, ...label } } } } });
      api.objects.set(servicePath, { metadata: { name }, spec: { selector: { 'ff.dev/function-id': fn.id, ...label } } });
    };
    /** The API server keeps what is applied, a Deployment as rolled out at once. */
    const keepApplied = () => {
      const apply = api.apply.bind(api);
      api.apply = async <T>(path: string, manifest: any): Promise<T> => {
        api.objects.set(path, manifest.kind === 'Deployment' ? { ...manifest, ...rolledOut(manifest.spec.replicas) } : manifest);
        return apply<T>(path, manifest);
      };
    };

    it("moves $LATEST onto its label first, its template then its Service, then makes the version's Secret, Service and Deployment", async () => {
      latestRunning(false);

      await orchestrator.deployVersion(version({ environment: { revision: 'r1', values: { STAGE: 'v2' } } }));

      expect(api.patched).toEqual([
        { path: deploymentPath, patch: { spec: { template: { metadata: { labels: { 'ff.dev/version': 'latest' } } } } } },
        { path: servicePath, patch: { spec: { selector: { 'ff.dev/version': 'latest' } } } },
      ]);
      expect(api.applied.map((a) => [a.manifest.kind, a.path])).toEqual([
        ['Secret', `/api/v1/namespaces/${ns}/secrets/${versionName}-env`],
        ['Service', `/api/v1/namespaces/${ns}/services/${versionName}`],
        ['Deployment', versionDeploymentPath],
      ]);
      const deployment = api.applied[2].manifest;
      expect(deployment.spec.replicas).toBe(1);
      expect(deployment.spec.template.spec.containers[0].envFrom).toEqual([{ secretRef: { name: `${versionName}-env` } }]);
      expect(api.applied[1].manifest.spec.selector).toEqual({ 'ff.dev/function-id': fn.id, 'ff.dev/version': '2' });
    });

    it("starts the move at a publish, in $LATEST's template alone, without waiting for its rollout; once done, it only reads", async () => {
      latestRunning(false, { ...rolledOut(1), metadata: { name, generation: 2 } }); // would never roll out

      await orchestrator.labelLatest(fn);

      expect(api.patched).toEqual([{ path: deploymentPath, patch: { spec: { template: { metadata: { labels: { 'ff.dev/version': 'latest' } } } } } }]);
      api.patched = [];
      await orchestrator.labelLatest(fn);
      expect(api.patched).toEqual([]);
      expect(api.applied).toEqual([]);
    });

    it('moves a function once: moved already, its $LATEST is only read; and a version without an environment has no Secret', async () => {
      latestRunning(true);

      await orchestrator.deployVersion(version());

      expect(api.patched).toEqual([]);
      expect(api.applied.map((a) => a.manifest.kind)).toEqual(['Service', 'Deployment']);
    });

    it("gives the account's quota room for pods that start with more CPU before a version's first Deployment", async () => {
      latestRunning(true);
      api.objects.set(`/api/v1/namespaces/${ns}/resourcequotas/${TENANT_QUOTA_NAME}`, {
        kind: 'ResourceQuota',
        spec: { hard: { pods: '5', 'requests.cpu': '2', 'limits.cpu': '2', 'requests.memory': '4Gi', 'limits.memory': '4Gi' } },
      });

      await new KubernetesOrchestrator(settings({ startCpu: { millicores: 1000, seconds: 10 } }), api, { pollIntervalMs: 5 }).deployVersion(version());

      expect(api.applied.map((a) => a.manifest.kind)).toEqual(['ResourceQuota', 'Service', 'Deployment']);
      expect(api.applied[0].manifest.spec.hard['limits.cpu']).toBe('7000m');
      expect(api.applied[2].manifest.spec.template.spec.containers[0].resources.limits.cpu).toBe('1000m');
    });

    it("does at once what waits on no other step: the reads, the move and the quota's room, then the Secret and the Service, then the Deployment", async () => {
      latestRunning(false);
      api.objects.set(`/api/v1/namespaces/${ns}/resourcequotas/${TENANT_QUOTA_NAME}`, {
        kind: 'ResourceQuota',
        spec: { hard: { pods: '5', 'requests.cpu': '2', 'limits.cpu': '2', 'requests.memory': '4Gi', 'limits.memory': '4Gi' } },
      });
      // Each request a round trip of 20 ms; what is in flight at each start, and each step's start and end.
      const steps: string[] = [];
      let inFlight = 0;
      let mostInFlight = 0;
      const timed = <A extends unknown[], R>(label: (...args: A) => string, send: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
        steps.push(`start ${label(...args)}`);
        mostInFlight = Math.max(mostInFlight, ++inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        try {
          return await send(...args);
        } finally {
          inFlight--;
          steps.push(`end ${label(...args)}`);
        }
      };
      api.get = timed((path: string) => `get ${path}`, api.get.bind(api)) as typeof api.get;
      api.apply = timed((_path: string, manifest: any) => `apply ${manifest.kind}`, api.apply.bind(api)) as typeof api.apply;
      api.mergePatch = timed((path: string, _patch: object) => `patch ${path}`, api.mergePatch.bind(api));

      await new KubernetesOrchestrator(settings({ startCpu: { millicores: 1000, seconds: 10 } }), api, { pollIntervalMs: 5 }).deployVersion(
        version({ environment: { revision: 'r1', values: { STAGE: 'v2' } } }),
      );

      // $LATEST's Deployment and Service, the version's Deployment and the quota read together.
      expect(mostInFlight).toBeGreaterThanOrEqual(4);
      const at = (step: string) => steps.indexOf(step);
      // The version's Secret and Service only once $LATEST's Service is on its label: a failed move leaves no version.
      expect(at('start apply Secret')).toBeGreaterThan(at(`end patch ${servicePath}`));
      expect(at('start apply Service')).toBeGreaterThan(at(`end patch ${servicePath}`));
      // The Deployment last, after its Secret, its Service and the quota's room.
      const deployment = at('start apply Deployment');
      for (const before of ['end apply Secret', 'end apply Service', 'end apply ResourceQuota']) expect(deployment).toBeGreaterThan(at(before));
      expect(api.applied.map((a) => a.manifest.kind).sort()).toEqual(['Deployment', 'ResourceQuota', 'Secret', 'Service']);
    });

    it("gives $LATEST's Service the label only once its rollout is done, so that it never has no pod", async () => {
      latestRunning(false, { ...rolledOut(1), metadata: { name, generation: 2 } }); // its controller hasn't seen the change yet
      let rolled = false;
      setTimeout(() => {
        rolled = true;
        latestRunning(true, { ...rolledOut(1), metadata: { name, generation: 2 }, status: { ...rolledOut(1).status, observedGeneration: 2 } });
      }, 30);
      const patch = api.mergePatch.bind(api);
      const rolledWhenPatched: boolean[] = [];
      api.mergePatch = async (path: string, body: object) => {
        if (path === servicePath) rolledWhenPatched.push(rolled);
        return patch(path, body);
      };

      await orchestrator.deployVersion(version());

      expect(rolledWhenPatched).toEqual([true]);
    });

    it("keeps $LATEST's Service on its label through an update, whose apply replaces a Service's selector whole", async () => {
      latestRunning(true);

      await orchestrator.update(workload({ lastVersion: 2 }), tenant());

      const service = api.applied.find((a) => a.manifest.kind === 'Service')?.manifest;
      expect(service.spec.selector).toEqual({ 'ff.dev/function-id': fn.id, 'ff.dev/version': 'latest' });
      // Not moved yet, as before a version's first call: the selector stays the function's alone, so that its pods stay in it.
      api.applied = [];
      latestRunning(false);
      await orchestrator.update(workload({ lastVersion: 2 }), tenant());
      expect(api.applied.find((a) => a.manifest.kind === 'Service')?.manifest.spec.selector).toEqual({ 'ff.dev/function-id': fn.id });
    });

    it("leaves $LATEST's Service as it was, and makes nothing of the version, when $LATEST can't roll out", async () => {
      orchestrator = new KubernetesOrchestrator(settings({ readyTimeoutSeconds: 0.05 }), api, { pollIntervalMs: 5 });
      latestRunning(false, { ...rolledOut(1), metadata: { name, generation: 2 } });

      await expect(orchestrator.deployVersion(version())).rejects.toThrow('did not become ready');

      expect(api.patched.map((p) => p.path)).toEqual([deploymentPath]);
      expect(api.applied).toEqual([]);
    });

    it("makes a version's objects at its first call, from the workload the call gives, and calls its own Service, the cold start counting it", async () => {
      latestRunning(true);
      keepApplied();
      const deploy = jest.fn(async () => version({ environment: { revision: 'r1', values: { STAGE: 'v2' } } }));

      const result = await orchestrator.invoke(version({ codeImage: undefined }), { a: 1 }, { requestId: 'req-1', start: deploy });

      expect(deploy).toHaveBeenCalledTimes(1);
      expect(api.requests[0].path).toBe(`/api/v1/namespaces/${ns}/services/${versionName}:http/proxy/invoke`);
      expect(result.initMs).toEqual(expect.any(Number));

      // Its next call finds them: nothing made again.
      await orchestrator.invoke(version({ codeImage: undefined }), { a: 2 }, { requestId: 'req-2', start: deploy });
      expect(deploy).toHaveBeenCalledTimes(1);
    });

    it('scales a version scaled to zero from zero, its own Deployment; and refuses a version with nothing to run on when the call gives no workload', async () => {
      api.objects.set(versionDeploymentPath, { ...rolledOut(0), status: { readyReplicas: 0 } });

      await orchestrator.invoke(version(), {});

      expect(api.scaled).toEqual([1]);
      expect(api.objects.get(versionDeploymentPath)).toEqual(rolledOut(1));
      api.objects.delete(versionDeploymentPath);
      await expect(orchestrator.invoke(version(), {})).rejects.toThrow(`Version 2 of function ${fn.id} has no Deployment, and the call gave no way to make one`);
    });

    it("reads a version's pods by its label, and $LATEST's without any version's, to say why one isn't ready", async () => {
      const pod = (labels: Record<string, string>, reason: string) => ({
        metadata: { name: `pod-${reason}`, labels: { 'ff.dev/function-id': fn.id, ...labels }, creationTimestamp: '2026-11-01T10:00:00Z' },
        status: { containerStatuses: [{ state: { waiting: { reason } } }] },
      });
      api.lists.set(`/api/v1/namespaces/${ns}/pods`, [pod({ 'ff.dev/version': '2' }, 'VersionsReason'), pod({ 'ff.dev/version': 'latest' }, 'LatestReason')]);
      api.objects.set(deploymentPath, { ...rolledOut(1), status: { readyReplicas: 0 } });
      api.storeRows = [];

      const failure = orchestrator.waitUntilReady(fn, 20);

      await expect(failure).rejects.toThrow('LatestReason');
      await expect(failure).rejects.not.toThrow('VersionsReason');
      api.objects.set(versionDeploymentPath, { ...rolledOut(1), status: { readyReplicas: 0 } });
      await expect(orchestrator.waitUntilReady(version(), 20)).rejects.toThrow();
      expect(api.listed.at(-1)).toEqual({ path: `/api/v1/namespaces/${ns}/pods`, selector: `ff.dev/function-id=${fn.id},ff.dev/version=2` });
    });

    it("removes a version's Deployment, Service and Secret by name; a function's removal takes the versions named", async () => {
      await orchestrator.removeVersion({ id: fn.id, accountId: fn.accountId, version: 2 });
      expect(api.deleted).toEqual([versionDeploymentPath, `/api/v1/namespaces/${ns}/services/${versionName}`, `/api/v1/namespaces/${ns}/secrets/${versionName}-env`]);

      api.deleted = [];
      await orchestrator.remove(fn, [1, 2]);
      expect(api.deleted.slice(0, 6)).toEqual([
        `/apis/apps/v1/namespaces/${ns}/deployments/${name}-v1`,
        `/api/v1/namespaces/${ns}/services/${name}-v1`,
        `/api/v1/namespaces/${ns}/secrets/${name}-v1-env`,
        versionDeploymentPath,
        `/api/v1/namespaces/${ns}/services/${versionName}`,
        `/api/v1/namespaces/${ns}/secrets/${versionName}-env`,
      ]);
      expect(api.deleted.slice(6, 8)).toEqual([deploymentPath, servicePath]);
    });
  });

  describe("waits that follow the view of the pods, the Deployment read again only when they change", () => {
    /** A poll so long that a wait still at it would fail the test. */
    const LONG_POLL_MS = 30_000;
    const pod = (over: Partial<FunctionPod> = {}): FunctionPod => ({
      namespace: ns,
      name: 'pod-1',
      workload: name,
      phase: 'Running',
      ready: true,
      stopping: false,
      seenAt: Date.now(),
      ...over,
    });
    let view: HandView;
    let watching: KubernetesOrchestrator;
    beforeEach(() => {
      view = new HandView();
      watching = new KubernetesOrchestrator(settings(), api, { pollIntervalMs: LONG_POLL_MS, view });
    });

    it("ends a cold start's wait as the view sees a pod ready, before the Deployment counts it, and not for a pod told to stop", async () => {
      view.change([pod({ name: 'old', stopping: true })]);
      api.objects.set(deploymentPath, { ...rolledOut(1), status: { readyReplicas: 0 } });
      setTimeout(() => view.change([pod({ name: 'old', stopping: true }), pod({ name: 'new', ready: false, phase: 'Pending' })]), 20);
      setTimeout(() => view.change([pod({ name: 'new' })]), 60);
      const started = Date.now();

      await watching.invoke(fn, {});

      expect(Date.now() - started).toBeGreaterThanOrEqual(50);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(api.requests).toHaveLength(1);
    });

    it('reads the Deployment again soon after its pods change, as its status follows them a moment later: a rollout ends then, not at the next poll', async () => {
      api.objects.set(deploymentPath, { ...rolledOut(1), status: { ...rolledOut(1).status, updatedReplicas: 0 } });
      setTimeout(() => view.change([pod()]), 20);
      // No change to the pods comes after this one.
      setTimeout(() => api.objects.set(deploymentPath, rolledOut(1)), 80);
      const started = Date.now();

      await watching.waitUntilReady(fn, 10_000);

      expect(Date.now() - started).toBeLessThan(1000);
    });

    it("doesn't miss a change that comes while it reads the Deployment", async () => {
      api.objects.set(deploymentPath, { ...rolledOut(1), status: { ...rolledOut(1).status, updatedReplicas: 0 } });
      const get = api.get.bind(api);
      let reads = 0;
      api.get = async <T>(path: string): Promise<T | null> => {
        const answer = await get<T>(path);
        // The first read answers with the Deployment as it was; the rollout and its pods' change land meanwhile.
        if (path === deploymentPath && ++reads === 1) {
          api.objects.set(deploymentPath, rolledOut(1));
          view.change([pod()]);
        }
        return answer;
      };
      const started = Date.now();

      await watching.waitUntilReady(fn, 10_000);

      expect(Date.now() - started).toBeLessThan(1000);
      expect(reads).toBe(2);
    });

    it("reads the Deployment at each poll while the view isn't current, as without one", async () => {
      view.current = false;
      const polling = new KubernetesOrchestrator(settings(), api, { pollIntervalMs: 5, view });
      api.objects.set(deploymentPath, { ...rolledOut(1), status: { readyReplicas: 0 } });
      setTimeout(() => api.objects.set(deploymentPath, rolledOut(1)), 20);

      await polling.invoke(fn, {});

      expect(view.waits).toBe(0);
      expect(api.requests).toHaveLength(1);
    });
  });

  describe("a cold start's stages, told once for the operator's metrics", () => {
    let told: ColdStartStages[];
    let view: HandView;
    const counting = (options: { view?: HandView } = {}, timeouts = {}) =>
      new KubernetesOrchestrator(settings(timeouts), api, { pollIntervalMs: 5, coldStartStages: (stages) => told.push(stages), ...options });
    /** A pod of the function's whose container the view saw start `ms` from now, in whole milliseconds here. */
    const startedIn = (ms: number, over: Partial<FunctionPod> = {}): FunctionPod => ({
      namespace: ns,
      name: 'pod-1',
      workload: name,
      phase: 'Running',
      ready: true,
      stopping: false,
      startedAt: Date.now() + ms,
      seenAt: Date.now(),
      ...over,
    });
    beforeEach(() => {
      told = [];
      view = new HandView();
    });

    it('gives the driver its part, asked, and the pod its placing, from the container start the view saw; the runtime\'s stages unknown until it says them', async () => {
      api.objects.set(deploymentPath, { ...rolledOut(0), status: { readyReplicas: 0 } });
      view.change([startedIn(40)]);

      await counting({ view }).invoke(fn, {});

      expect(told).toHaveLength(1);
      const [stages] = told;
      expect([stages.asked! >= 0, stages.placed! > 0, stages.total! >= 0]).toEqual([true, true, true]);
      expect([stages.booted, stages.loaded, stages.seen]).toEqual([undefined, undefined, undefined]);
    });

    it("takes the container's start, its boot and its load from the runtime's first answer, to the millisecond, before the view's whole second", async () => {
      api.objects.set(deploymentPath, { ...rolledOut(0), status: { readyReplicas: 0 } });
      // Its pod becomes ready a while after the scale, its runtime started between the two.
      api.scaleDeployment = async (_namespace: string, _name: string, replicas: number) => {
        api.scaled.push(replicas);
      };
      const startedAt = Date.now() + 60;
      api.responses.push({ status: 200, headers: { 'x-ff-started-at': String(startedAt), 'x-ff-boot-ms': '30.50', 'x-ff-load-ms': '50.25', 'x-ff-queued-ms': '0.00' }, body: 'null' });
      // The view saw its container start in a second of its own, well before the runtime's start.
      const seen = startedIn(0, { startedAt: startedAt - 900, ready: false });
      view.change([seen]);
      setTimeout(() => view.change([{ ...seen, ready: true }]), 250);

      await counting({ view }).invoke(fn, {});

      const [stages] = told;
      expect([stages.booted, stages.loaded]).toEqual([expect.closeTo(30.5, 2), expect.closeTo(50.25, 2)]);
      // The driver's part and the placing end at the runtime's start, 60 ms after the call came, and the call is given
      // once the pod is ready, after the load.
      expect(stages.asked! + stages.placed!).toBeGreaterThan(30);
      expect(stages.asked! + stages.placed!).toBeLessThanOrEqual(60);
      expect(stages.seen).toBeGreaterThan(0);
    });

    it("leaves the boot and the load unknown when the answer tells of a start before the call's, or garbled, the container's start then the view's", async () => {
      for (const headers of [
        { 'x-ff-started-at': String(Date.now() - 5_000), 'x-ff-boot-ms': '30.50', 'x-ff-load-ms': '50.25' },
        { 'x-ff-started-at': String(Date.now()), 'x-ff-boot-ms': 'soon', 'x-ff-load-ms': '50.25' },
      ]) {
        api.objects.set(deploymentPath, { ...rolledOut(0), status: { readyReplicas: 0 } });
        api.responses.push({ status: 200, headers, body: 'null' });
        view.change([startedIn(40)]);
        await counting({ view }).invoke(fn, {});
      }

      expect(told.map((stages) => [stages.placed !== undefined, stages.booted, stages.loaded])).toEqual([
        [true, undefined, undefined],
        [true, undefined, undefined],
      ]);
    });

    it("takes the container start of the pod started for the call, not of one started before it, as one told to stop; none without a view", async () => {
      api.objects.set(deploymentPath, { ...rolledOut(0), status: { readyReplicas: 0 } });
      // The stand-in's scale makes the Deployment ready at once.
      view.change([startedIn(-60_000, { name: 'old', stopping: true, ready: false }), startedIn(40, { name: 'new' })]);
      await counting({ view }).invoke(fn, {});
      api.objects.set(deploymentPath, { ...rolledOut(0), status: { readyReplicas: 0 } });
      await counting().invoke(fn, {});

      expect(told.map((stages) => [stages.asked !== undefined, stages.placed !== undefined])).toEqual([
        [true, true],
        [true, false],
      ]);
    });

    it('tells the stages a cold start reached when it fails, and nothing for a warm call', async () => {
      api.objects.set(deploymentPath, { ...rolledOut(0), status: { readyReplicas: 0 } });
      // Its pod starts and never becomes ready.
      api.scaleDeployment = async (_namespace: string, _name: string, replicas: number) => {
        api.scaled.push(replicas);
      };
      api.storeRows = [];
      view.change([startedIn(10, { ready: false })]);

      await expect(counting({ view }, { readyTimeoutSeconds: 0.05 }).invoke(fn, {})).rejects.toBeInstanceOf(OrchestratorError);
      api.objects.set(deploymentPath, rolledOut(1));
      await counting({ view }).invoke(fn, {});

      expect(told).toHaveLength(1);
      expect([told[0].asked !== undefined, told[0].placed !== undefined, told[0].total]).toEqual([true, true, undefined]);
    });
  });

  describe('waitUntilReady', () => {
    it('resolves once the rollout is complete', async () => {
      api.objects.set(deploymentPath, rolledOut(1));

      await expect(orchestrator.waitUntilReady(fn, 100)).resolves.toBeUndefined();
    });

    describe('the pods it replaced, which go on answering for a few seconds once told to stop', () => {
      const podsPath = `/api/v1/namespaces/${ns}/pods`;
      const pod = (name: string, phase: string, toldToStop: boolean) => ({
        metadata: { name, creationTimestamp: '2026-11-09T10:00:00Z', ...(toldToStop ? { deletionTimestamp: '2026-11-09T10:01:00Z' } : {}) },
        status: { phase },
      });
      /** An orchestrator that takes a pod told to stop as answering for `stopAnsweringMs` from when it sees it told. */
      const stoppingIn = (stopAnsweringMs: number) => new KubernetesOrchestrator(settings(), api, { pollIntervalMs: 5, stopAnsweringMs });

      it('waits until one told to stop no longer answers: a call after an update runs what it made', async () => {
        orchestrator = stoppingIn(200);
        api.objects.set(deploymentPath, rolledOut(1));
        api.lists.set(podsPath, [pod('fn-new', 'Running', false), pod('fn-old', 'Running', true)]);

        const started = Date.now();
        await orchestrator.waitUntilReady(fn, 100);

        expect(Date.now() - started).toBeGreaterThanOrEqual(190);
        expect(api.listed).toEqual([{ path: podsPath, selector: `ff.dev/function-id=${fn.id}` }]);
      });

      it("doesn't wait when a call can't tell them from the new ones, as at a key's renewal", async () => {
        orchestrator = stoppingIn(60_000);
        api.objects.set(deploymentPath, rolledOut(1));
        api.lists.set(podsPath, [pod('fn-new', 'Running', false), pod('fn-old', 'Running', true)]);

        const started = Date.now();
        await orchestrator.waitUntilReady(fn, 100, { replacedMayAnswer: true });

        expect(Date.now() - started).toBeLessThan(1_000);
        expect(api.listed).toEqual([]);
      });

      it("doesn't wait when none was told to stop, nor for one whose runtime ended or never started", async () => {
        orchestrator = stoppingIn(60_000);
        api.objects.set(deploymentPath, rolledOut(1));
        api.lists.set(podsPath, [pod('fn-new', 'Running', false), pod('fn-ended', 'Succeeded', true), pod('fn-unstarted', 'Pending', true)]);

        const started = Date.now();
        await orchestrator.waitUntilReady(fn, 100);

        expect(Date.now() - started).toBeLessThan(1_000);
      });
    });

    const crashLooping = () => {
      api.objects.set(deploymentPath, { ...rolledOut(1), status: { observedGeneration: 1, replicas: 1, updatedReplicas: 1, availableReplicas: 0 } });
      api.lists.set(`/api/v1/namespaces/${ns}/pods`, [
        {
          metadata: { name: 'fn-pod', creationTimestamp: '2026-10-16T10:00:00Z' },
          status: { containerStatuses: [{ state: { waiting: { reason: 'CrashLoopBackOff' } } }] },
        },
      ]);
    };

    it("fails with the function's own load error when its runtime logged one (P-10)", async () => {
      crashLooping();

      const error = await orchestrator.waitUntilReady(fn, 30).catch((err) => err);

      expect(error).toBeInstanceOf(FunctionLoadError);
      expect(error).toMatchObject({ errorType: 'Runtime.ImportModuleError', message: "Cannot find module 'lodash'" });
    });

    it("reads the newest pod's last lines from the log store, in its account's namespace (P-43)", async () => {
      crashLooping();

      await orchestrator.waitUntilReady(fn, 30).catch(() => undefined);

      expect(api.storeQueries).toEqual([
        `{namespace="${ns}", function_id="${fn.id}"} pod:="fn-pod" _time:1h | sort by (_time desc) limit 20 | fields _time, _msg`,
      ]);
    });

    it('fails with the platform diagnostics when the runtime logged no load error', async () => {
      crashLooping();
      api.storeRows = [LISTENING];

      const error = await orchestrator.waitUntilReady(fn, 30).catch((err) => err);

      expect(error).toBeInstanceOf(OrchestratorError);
      expect(error.message).toContain('did not become ready');
      expect(error.message).toContain('CrashLoopBackOff');
      expect(error.message).toContain('runtime listening');
    });

    it("still says why without the log store: the pods' state, and no load error", async () => {
      crashLooping();
      api.storeRows = new Error('connect ECONNREFUSED');

      const error = await orchestrator.waitUntilReady(fn, 30).catch((err) => err);

      expect(error).toBeInstanceOf(OrchestratorError);
      expect(error).not.toBeInstanceOf(FunctionLoadError);
      expect(error.message).toContain('CrashLoopBackOff');
      expect(error.message).not.toContain('last log lines');
    });

    it('reports why no pods could be created, e.g. an unknown RuntimeClass', async () => {
      const reason = 'pods "fn-x" is forbidden: pod rejected: RuntimeClass "gvisor" not found';
      api.objects.set(deploymentPath, {
        ...rolledOut(1),
        status: { observedGeneration: 1, conditions: [{ type: 'ReplicaFailure', status: 'True', reason: 'FailedCreate', message: reason }] },
      });

      const error = await orchestrator.waitUntilReady(fn, 30).catch((err) => err);

      expect(error.message).toContain(`no pods were created: ${reason}`);
    });

    it('fails immediately when the Deployment does not exist', async () => {
      await expect(orchestrator.waitUntilReady(fn, 1000)).rejects.toThrow('does not exist');
    });

    describe('code that fails to load, reported while waiting rather than at the deadline', () => {
      const podsPath = `/api/v1/namespaces/${ns}/pods`;
      const version = (code: string, runtime: string = fn.runtime) => ({
        labels: { [LABELS.runtime]: runtime },
        annotations: { [ANNOTATIONS.codeSha256]: code },
      });
      /** The Deployment rolling out `code`, its pods not ready yet. */
      const rollingOut = (code: string) => ({
        ...rolledOut(1),
        spec: { replicas: 1, template: { metadata: version(code) } },
        status: { observedGeneration: 1, replicas: 2, updatedReplicas: 1, availableReplicas: 0 },
      });
      const runningPod = (name: string, created: string, code: string, runtime?: string) => ({
        metadata: { name, creationTimestamp: created, ...version(code, runtime) },
        status: { phase: 'Running', containerStatuses: [{ ready: false, state: { running: {} } }] },
      });

      it('fails as soon as the log store has the load error, long before the timeout', async () => {
        orchestrator = new KubernetesOrchestrator(settings(), api, { pollIntervalMs: 5, loadCheckIntervalMs: 20 });
        api.objects.set(deploymentPath, rollingOut('v2'));
        api.lists.set(podsPath, [runningPod('fn-v2', '2026-10-21T00:00:01Z', 'v2')]);

        const started = Date.now();
        const error = await orchestrator.waitUntilReady(fn, 60_000).catch((err) => err);

        expect(error).toBeInstanceOf(FunctionLoadError);
        expect(error).toMatchObject({ errorType: 'Runtime.ImportModuleError' });
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(api.storeQueries[0]).toContain('pod:="fn-v2"');
      });

      it("keeps waiting when only pods of another version logged one, as a rollback's wait must", async () => {
        orchestrator = new KubernetesOrchestrator(settings(), api, { pollIntervalMs: 5, loadCheckIntervalMs: 5 });
        // Rolling back to v1: the failed v2 pod, and one with v1's code on another runtime, are newer than v1's.
        api.objects.set(deploymentPath, rollingOut('v1'));
        api.lists.set(podsPath, [
          runningPod('fn-v1', '2026-10-21T00:00:00Z', 'v1'),
          runningPod('fn-v2', '2026-10-21T00:00:05Z', 'v2'),
          runningPod('fn-v1-python', '2026-10-21T00:00:09Z', 'v1', 'python'),
        ]);
        api.storeRows = (query) => (query.includes('pod:="fn-v1"') ? [LISTENING] : LOAD_FAILED);
        setTimeout(() => api.objects.set(deploymentPath, rolledOut(1)), 150);

        await expect(orchestrator.waitUntilReady(fn, 5_000)).resolves.toBeUndefined();
        expect(api.storeQueries.length).toBeGreaterThan(0);
        expect(api.storeQueries.every((query) => query.includes('pod:="fn-v1"'))).toBe(true);
      });

      it("doesn't warn at every look while the log store can't answer: once, at the deadline", async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        try {
          orchestrator = new KubernetesOrchestrator(settings(), api, { pollIntervalMs: 5, loadCheckIntervalMs: 5 });
          api.objects.set(deploymentPath, rollingOut('v2'));
          api.lists.set(podsPath, [runningPod('fn-v2', '2026-10-21T00:00:01Z', 'v2')]);
          api.storeRows = new Error('connect ECONNREFUSED');

          const error = await orchestrator.waitUntilReady(fn, 200).catch((err) => err);

          expect(error).toBeInstanceOf(OrchestratorError);
          expect(error).not.toBeInstanceOf(FunctionLoadError);
          expect(api.storeQueries.length).toBeGreaterThan(2);
          expect(warn.mock.calls.filter(([message]) => String(message).startsWith('No log lines'))).toHaveLength(1);
        } finally {
          warn.mockRestore();
        }
      });
    });
  });

  describe('invoke', () => {
    /** A direct call's address: the function's Service. */
    const serviceUrl = `http://${name}.${ns}.svc:${RUNTIME_PORT}/invoke`;
    /**
     * An orchestrator that calls functions' Services directly, as production does, trying a refused call again for
     * `refusedRetryMs`, and waiting `connectTimeoutMs` for a connection.
     */
    const directly = (refusedRetryMs = 5000, connectTimeoutMs = 1000) =>
      new KubernetesOrchestrator(settings({ invokeMode: 'direct' }), api, { pollIntervalMs: 5, refusedRetryMs, connectTimeoutMs });

    /** A local server standing in for a function's pod: `answer` gets each request once its body is read. */
    const podAnswering = async (answer: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void) => {
      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk: Buffer) => (body += chunk.toString()));
        req.on('end', () => answer(req, res, body));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      return { port: (server.address() as AddressInfo).port, close: () => new Promise((resolve) => server.close(resolve)) };
    };

    /** A port nothing listens on, which refuses every connection. */
    const refusingPort = async () => {
      const closed = http.createServer();
      await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
      const { port } = closed.address() as AddressInfo;
      await new Promise((resolve) => closed.close(resolve));
      return port;
    };

    /**
     * A connection, in place of a pod's port, that is never made, as one whose first packet left before its node knew of
     * a Service just made, or that is out of reach, as Node says such a packet answered by a router.
     */
    type Unmade = 'never made' | 'out of reach';
    /** A lookup that never answers, so that its connection is never made; and one that answers as Node does a connection out of reach. */
    const unmade: Record<Unmade, http.RequestOptions['lookup']> = {
      'never made': () => undefined,
      'out of reach': (_host, _options, callback) =>
        callback(Object.assign(new Error('connect EHOSTUNREACH 10.43.55.91:8080'), { code: 'EHOSTUNREACH', syscall: 'connect' }), ''),
    };

    /**
     * Sends direct calls, which name the function's Service or pod, to a local port instead, or to a connection that is
     * never made, which `targetFor` picks for each attempt (1, 2…), by the address it was sent to.
     */
    const sendDirectCallsTo = (targetFor: (attempt: number, url: string) => number | Unmade) => {
      const send = http.request;
      const urls: string[] = [];
      const spy = jest.spyOn(http, 'request').mockImplementation((url: string, options: http.RequestOptions, callback: () => void) => {
        urls.push(url);
        const target = targetFor(urls.length, url);
        const { pathname } = new URL(url);
        return typeof target === 'number'
          ? send(`http://127.0.0.1:${target}${pathname}`, options, callback)
          : send(`http://unmade.test:${RUNTIME_PORT}${pathname}`, { ...options, lookup: unmade[target] }, callback);
      });
      return { urls, restore: () => spy.mockRestore() };
    };

    /** The runtimes' answer to a call that reaches them while they stop. */
    const refusedAsNotRun = (res: http.ServerResponse) => {
      res.writeHead(503, { 'content-type': 'application/json', 'x-ff-not-run': 'shutting-down', connection: 'close' });
      res.end('{"errorType":"ServiceUnavailableException","errorMessage":"Runtime is shutting down"}');
    };
    const answered = (res: http.ServerResponse) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('"answered"');
    };

    describe("a cold start's call sent to its pod as it starts, its runtime on protocol 4", () => {
      let view: HandView;
      let told: ColdStartStages[];
      const podPath = (pod: string) => `/api/v1/namespaces/${ns}/pods/${pod}:${RUNTIME_PORT}/proxy/invoke`;
      const servicePath = `/api/v1/namespaces/${ns}/services/${name}:http/proxy/invoke`;
      /** A pod of the function's that the view shows starting: its address, and its runtime's protocol from its label. */
      const starting = (over: Partial<FunctionPod> = {}): FunctionPod => ({
        namespace: ns,
        name: 'pod-1',
        workload: name,
        phase: 'Running',
        address: '10.42.0.9',
        protocol: 4,
        ready: false,
        stopping: false,
        seenAt: Date.now(),
        ...over,
      });
      /** A driver whose wait for an instance leaves room for the start-up limit, 10 s, which the runtime may hold the call for. */
      const early = (over: Partial<KubernetesSettings> = {}, options: DriverOptions = {}) =>
        new KubernetesOrchestrator(settings({ readyTimeoutSeconds: 30, ...over }), api, {
          pollIntervalMs: 5,
          view,
          coldStartStages: (stages) => told.push(stages),
          ...options,
        });
      /** The API server's answer, through a pod's proxy, while the pod's runtime doesn't listen yet. */
      const refusedByPod: KubeResponse = {
        status: 503,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'Status',
          apiVersion: 'v1',
          metadata: {},
          status: 'Failure',
          message: 'error trying to reach service: dial tcp 10.42.0.9:8080: connect: connection refused',
          reason: 'ServiceUnavailable',
          code: 503,
        }),
      };
      // At zero; the stand-in's scale makes its Deployment ready at once, which the wait for a ready instance would see.
      const fromZero = () => api.objects.set(deploymentPath, atZero('1'));
      const paths = () => api.requests.map((request) => request.path);
      beforeEach(() => {
        view = new HandView();
        told = [];
        fromZero();
      });

      it("sends it to the pod as soon as the view shows the pod's address, before the pod is ready, and takes the runtime's answer", async () => {
        view.change([starting()]);
        const startedAt = Date.now() + 100;
        api.responses.push({
          status: 200,
          headers: { 'x-ff-started-at': String(startedAt), 'x-ff-boot-ms': '20.00', 'x-ff-load-ms': '300.00', 'x-ff-queued-ms': '0.00', 'x-ff-duration-ms': '1.5' },
          body: '{"hello":"world"}',
        });

        const result = await early().invoke(fn, {});

        expect(paths()).toEqual([podPath('pod-1')]);
        expect([result.output, result.durationMs]).toEqual([{ hello: 'world' }, 1.5]);
        // It waited until the code had loaded, as the runtime says: 320 ms after its process started, itself 100 ms on.
        expect(result.initMs).toBeGreaterThanOrEqual(320);
        expect(result.initMs).toBeLessThan(1000);
        // The runtime held the call for the load: the function was given it as the code had loaded.
        const [stages] = told;
        expect([stages.booted, stages.loaded, stages.seen]).toEqual([20, 300, 0]);
      });

      it("counts no cold start for a call that reaches a pod already running its code, the kubelet not yet saying it is ready: its runtime tells no start, or a load that ended before the call came", async () => {
        view.change([starting()]);
        api.responses.push({ status: 200, headers: { 'x-ff-queued-ms': '0.00', 'x-ff-duration-ms': '1.0' }, body: '"warm"' });
        const toldNone = await early().invoke(fn, {});
        fromZero();
        view.change([starting({ name: 'pod-2' })]);
        // The pod's first answer, which tells its start: its code loaded 2 s before the call.
        api.responses.push({
          status: 200,
          headers: { 'x-ff-started-at': String(Date.now() - 2_320), 'x-ff-boot-ms': '20.00', 'x-ff-load-ms': '300.00', 'x-ff-queued-ms': '0.00', 'x-ff-duration-ms': '1.0' },
          body: '"warm"',
        });
        const loadedBefore = await early().invoke(fn, {});

        expect(paths()).toEqual([podPath('pod-1'), podPath('pod-2')]);
        expect([toldNone.output, loadedBefore.output]).toEqual(['warm', 'warm']);
        expect(toldNone).not.toHaveProperty('initMs');
        expect(loadedBefore).not.toHaveProperty('initMs');
        expect(told).toEqual([]);
      });

      it("counts no cold start for a call that comes once the view shows the pod ready, before the Deployment's status counts it: it goes to the Service", async () => {
        api.objects.set(deploymentPath, { ...rolledOut(1), status: { readyReplicas: 0 } });
        view.change([starting({ ready: true })]);
        api.responses.push({ status: 200, headers: { 'x-ff-queued-ms': '0.00', 'x-ff-duration-ms': '1.0' }, body: '"warm"' });

        const result = await early().invoke(fn, {});

        expect(result.output).toBe('warm');
        expect(paths()).toEqual([servicePath]);
        expect(result).not.toHaveProperty('initMs');
        expect(told).toEqual([]);
      });

      it("takes a call at zero for a cold start whatever the view shows: a pod it still shows ready is on its way out", async () => {
        view.change([starting({ ready: true })]);
        api.responses.push({
          status: 200,
          headers: { 'x-ff-started-at': String(Date.now() + 50), 'x-ff-boot-ms': '20.00', 'x-ff-load-ms': '100.00', 'x-ff-queued-ms': '0.00', 'x-ff-duration-ms': '1.0' },
          body: '"cold"',
        });

        const result = await early().invoke(fn, {});

        expect(result.output).toBe('cold');
        expect(result.initMs).toBeGreaterThanOrEqual(0);
        expect(told).toHaveLength(1);
      });

      it("tries a refused connection again every 50 ms until its runtime listens, refused as Kubernetes says it or as k3s's tunnel to the node does", async () => {
        view.change([starting()]);
        const refusedThroughTunnel: KubeResponse = {
          ...refusedByPod,
          body: refusedByPod.body.replace('dial tcp 10.42.0.9:8080: connect: connection refused', 'proxy error from 127.0.0.1:6443 while dialing 10.42.0.9:8080, code 502: 502 Bad Gateway'),
        };
        expect(refusedThroughTunnel.body).toContain('while dialing');
        api.responses.push(refusedByPod, refusedThroughTunnel, { status: 200, headers: {}, body: '"answered"' });

        const started = Date.now();
        const result = await early().invoke(fn, {});

        expect(result.output).toBe('answered');
        expect(paths()).toEqual([podPath('pod-1'), podPath('pod-1'), podPath('pod-1')]);
        expect(Date.now() - started).toBeGreaterThanOrEqual(100);
      });

      it("answers at once with the load's error when the code fails to load, as the wait for a ready pod reads it in the log; a function's own error is its own", async () => {
        view.change([starting()]);
        const failure = (headers: Record<string, string>): KubeResponse => ({
          status: 500,
          headers: { 'x-ff-function-error': 'Unhandled', 'x-ff-queued-ms': '0.00', ...headers },
          body: JSON.stringify({ errorType: 'Runtime.ImportModuleError', errorMessage: "Cannot find module 'missing'" }),
        });
        api.responses.push(failure({ 'x-ff-load-failed': 'true' }));

        const loadError = await early().invoke(fn, {}).catch((error) => error);
        fromZero();
        view.change([starting({ name: 'pod-2' })]);
        api.responses.push(failure({}));
        const ownError = await early().invoke(fn, {}).catch((error) => error);

        expect(loadError).toBeInstanceOf(FunctionLoadError);
        expect([loadError.errorType, loadError.message, initMsOf(loadError)! >= 0]).toEqual(['Runtime.ImportModuleError', "Cannot find module 'missing'", true]);
        expect(ownError).toBeInstanceOf(FunctionRuntimeError);
        expect(ownError).not.toBeInstanceOf(FunctionLoadError);
        // Neither waited for the log store to say it.
        expect(api.storeQueries).toEqual([]);
        expect(paths()).toEqual([podPath('pod-1'), podPath('pod-2')]);
      });

      it('leaves a call the pod never got to the wait for a ready instance, then sends it through the Service: the pod gone, its runtime refusing it as it stops, or the pod out of reach', async () => {
        const gone: KubeResponse = {
          status: 404,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind: 'Status', apiVersion: 'v1', metadata: {}, status: 'Failure', message: 'pods "pod-1" not found', reason: 'NotFound', code: 404 }),
        };
        const stopping: KubeResponse = { status: 503, headers: { 'x-ff-not-run': 'shutting-down' }, body: '{"errorType":"ServiceUnavailableException","errorMessage":"Runtime is shutting down"}' };
        const outOfReach: KubeResponse = {
          ...refusedByPod,
          body: refusedByPod.body.replace('connect: connection refused', 'connect: no route to host'),
        };
        for (const answer of [gone, stopping, outOfReach]) {
          fromZero();
          view.change([starting()]);
          api.requests = [];
          api.responses.push(answer, { status: 200, headers: {}, body: '"answered"' });

          const result = await early().invoke(fn, {});

          expect(result.output).toBe('answered');
          expect(paths()).toEqual([podPath('pod-1'), servicePath]);
        }
      });

      it('stops trying a pod that refuses once the view says it went, and waits for a ready instance', async () => {
        view.change([starting()]);
        api.responses.push(refusedByPod);
        setTimeout(() => view.change([]), 20);

        await early().invoke(fn, {});

        expect(paths()).toEqual([podPath('pod-1'), servicePath]);
      });

      it('waits for a ready pod as before when its runtime is on protocol 3 or says none, with the early call off, or with less than the start-up limit left of the wait', async () => {
        const cases: Array<[Partial<FunctionPod>, Partial<KubernetesSettings>]> = [
          [{ protocol: 3 }, {}],
          [{ protocol: undefined }, {}],
          [{}, { earlyCall: false }],
          [{}, { readyTimeoutSeconds: 5 }],
        ];
        for (const [pod, over] of cases) {
          fromZero();
          view.change([starting(pod)]);
          api.requests = [];

          await early(over).invoke(fn, {});

          expect(paths()).toEqual([servicePath]);
        }
      });

      /** Calls to the starting pods that wait for their answer, as a runtime holds them for its load, each answered when told. */
      const holding = () => {
        const held: Array<{ path: string; answer: () => void }> = [];
        jest.spyOn(api, 'request').mockImplementation(
          (_method: string, path: string) => new Promise<KubeResponse>((resolve) => held.push({ path, answer: () => resolve({ status: 200, headers: {}, body: '"answered"' }) })),
        );
        // Kept at zero, as Kubernetes leaves it until a pod is ready: each call of the burst finds no instance ready.
        jest.spyOn(api, 'scaleDeployment').mockResolvedValue(undefined);
        const sentToPods = async (count: number) => {
          for (let tries = 0; held.length < count && tries < 200; tries++) await new Promise((resolve) => setTimeout(resolve, 5));
          return held.map((call) => call.path);
        };
        return { held, sentToPods };
      };

      it('spreads the calls of a burst at zero over the pods it starts, each to the one that holds the fewest, and counts a call done once answered', async () => {
        view.change([starting({ name: 'pod-1' }), starting({ name: 'pod-2', address: '10.42.0.10' })]);
        const { held, sentToPods } = holding();
        const driver = early();

        const burst = [driver.invoke(fn, {}), driver.invoke(fn, {}), driver.invoke(fn, {})];

        expect(await sentToPods(3)).toEqual([podPath('pod-1'), podPath('pod-2'), podPath('pod-1')]);
        // pod-1's two calls answered: it holds none, pod-2 one, and the next call goes to pod-1.
        held[0].answer();
        held[2].answer();
        await Promise.all([burst[0], burst[2]]);
        const next = driver.invoke(fn, {});
        expect(await sentToPods(4)).toEqual([podPath('pod-1'), podPath('pod-2'), podPath('pod-1'), podPath('pod-1')]);
        for (const call of held) call.answer();
        expect((await Promise.all([...burst, next])).map((result) => result.output)).toEqual(['answered', 'answered', 'answered', 'answered']);
      });

      it('sends no more to a starting pod than its runtime takes at once, one held and 32 behind it: the next waits for a ready pod', async () => {
        view.change([starting()]);
        const { held, sentToPods } = holding();
        const driver = early();

        const taken = Array.from({ length: 33 }, () => driver.invoke(fn, {}));
        expect(new Set(await sentToPods(33))).toEqual(new Set([podPath('pod-1')]));
        const beyond = driver.invoke(fn, {});
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(held).toHaveLength(33);
        // Once the pod is ready, the call goes through the Service.
        api.objects.set(deploymentPath, rolledOut(1));
        view.change([starting({ ready: true })]);

        expect(await sentToPods(34)).toHaveLength(34);
        expect(held[33].path).toBe(servicePath);
        for (const call of held) call.answer();
        await Promise.all([...taken, beyond]);
      });

      it("calls the pod at its address in the cluster, production's way, a refused connection tried again", async () => {
        view.change([starting()]);
        const pod = await podAnswering((_req, res) => answered(res));
        const refusing = await refusingPort();
        const calls = sendDirectCallsTo((attempt) => (attempt === 1 ? refusing : pod.port));
        try {
          const result = await early({ invokeMode: 'direct' }).invoke(fn, {});

          expect(result.output).toBe('answered');
          expect(calls.urls).toEqual([`http://10.42.0.9:${RUNTIME_PORT}/invoke`, `http://10.42.0.9:${RUNTIME_PORT}/invoke`]);
        } finally {
          calls.restore();
          await pod.close();
        }
      });

      it("tries the starting pod again, on a new connection, when its connection isn't made in time or is out of reach, its network not up yet, as when refused", async () => {
        view.change([starting()]);
        const pod = await podAnswering((_req, res) => answered(res));
        const calls = sendDirectCallsTo((attempt) => (attempt === 1 ? 'never made' : attempt === 2 ? 'out of reach' : pod.port));
        try {
          const result = await early({ invokeMode: 'direct' }, { connectTimeoutMs: 100 }).invoke(fn, {});

          expect(result.output).toBe('answered');
          expect(calls.urls).toEqual(Array(3).fill(`http://10.42.0.9:${RUNTIME_PORT}/invoke`));
        } finally {
          calls.restore();
          await pod.close();
        }
      });

      it('leaves a call whose starting pod it never reached at the limit to the wait for a ready instance, then sends it through the Service, saying why', async () => {
        view.change([starting()]);
        const pod = await podAnswering((_req, res) => answered(res));
        const calls = sendDirectCallsTo((_attempt, url) => (url === serviceUrl ? pod.port : 'never made'));
        const logged = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
        try {
          // A wait of 10.3 s leaves the early call 0.3 s, the rest kept for the start-up limit the runtime may hold it for.
          const result = await early({ invokeMode: 'direct', readyTimeoutSeconds: 10.3 }, { connectTimeoutMs: 100 }).invoke(fn, {});

          expect(result.output).toBe('answered');
          expect(calls.urls.length).toBeGreaterThanOrEqual(3);
          expect(calls.urls.slice(0, -1)).toEqual(Array(calls.urls.length - 1).fill(`http://10.42.0.9:${RUNTIME_PORT}/invoke`));
          expect(calls.urls.at(-1)).toBe(serviceUrl);
          expect(logged).toHaveBeenCalledWith(expect.stringContaining("'s pod pod-1 not reached as it starts (ETIMEDOUT): its call waits for a ready instance"));
        } finally {
          logged.mockRestore();
          calls.restore();
          await pod.close();
        }
      });
    });

    it('posts the payload through the API server proxy and maps the runtime headers', async () => {
      api.objects.set(deploymentPath, rolledOut(1));
      api.responses.push({
        status: 200,
        headers: { 'x-ff-duration-ms': '12.5', 'x-ff-max-memory-used-mb': '61' },
        body: '{"message":"hi"}',
      });

      const result = await orchestrator.invoke(fn, { a: 1 });

      expect(result).toEqual({ output: { message: 'hi' }, outputJson: '{"message":"hi"}', durationMs: 12.5, memoryUsedMb: 61 });
      expect(api.requests[0]).toMatchObject({
        method: 'POST',
        path: `/api/v1/namespaces/${ns}/services/${name}:http/proxy/invoke`,
        // One timeout of waiting for a free instance, then the run, plus a margin.
        options: { body: '{"a":1}', timeoutMs: 22_000 },
      });
      expect(api.scaled).toEqual([]);
    });

    it('cold-starts a function scaled to zero before invoking it', async () => {
      api.objects.set(deploymentPath, { ...rolledOut(0), status: { readyReplicas: 0 } });

      await orchestrator.invoke(fn, {});

      expect(api.scaled).toEqual([1]);
      expect(api.requests).toHaveLength(1);
    });

    it('raises a function from zero by a write made on the version its count was read at', async () => {
      api.objects.set(deploymentPath, atZero('41'));

      await orchestrator.invoke(fn, {});

      expect(api.scaledOn).toEqual(['41']);
      expect(api.scaled).toEqual([1]);
      expect(api.requests).toHaveLength(1);
    });

    it('leaves instances asked for between its read and its write as they are, and waits for them: the refusal read again', async () => {
      api.objects.set(deploymentPath, atZero('41'));
      // The burst scaler, or another call's cold start, asked for three meanwhile.
      api.refusals.push(() => {
        api.objects.set(deploymentPath, readyAt(3, '42'));
        return conflict();
      });

      await orchestrator.invoke(fn, {});

      expect(api.scaledOn).toEqual(['41']);
      expect(api.scaled).toEqual([]);
      expect(api.objects.get(deploymentPath).spec.replicas).toBe(3);
      expect(api.requests).toHaveLength(1);
    });

    it("raises it from the new read when another of the Deployment's fields changed, its count still at zero", async () => {
      api.objects.set(deploymentPath, atZero('41'));
      api.refusals.push(() => {
        api.objects.set(deploymentPath, atZero('42'));
        return conflict();
      });

      await orchestrator.invoke(fn, {});

      expect(api.scaledOn).toEqual(['41', '42']);
      expect(api.scaled).toEqual([1]);
      expect(api.requests).toHaveLength(1);
    });

    it.each([
      ['a refusal for another reason, at once', [() => new KubeApiError(403, 'Forbidden', 'deployments.apps "d" is forbidden: the account is suspended')], ['41'], 'the account is suspended'],
      [
        'three refusals in a row, its count at zero after each',
        ['42', '43', '44'].map((version) => () => (api.objects.set(deploymentPath, atZero(version)), conflict())),
        ['41', '42', '43'],
        'the object has been modified',
      ],
    ])('fails the cold start with %s', async (_case, refusals, versions, message) => {
      api.objects.set(deploymentPath, atZero('41'));
      api.refusals.push(...refusals);

      await expect(orchestrator.invoke(fn, {})).rejects.toThrow(message);

      expect(api.scaledOn).toEqual(versions);
      expect(api.scaled).toEqual([]);
      expect(api.requests).toHaveLength(0);
    });

    it('waits for instances already starting, without scaling them back to one', async () => {
      // A burst asked for two instances; neither is ready yet.
      api.objects.set(deploymentPath, { ...rolledOut(2), status: { readyReplicas: 0 } });
      setTimeout(() => api.objects.set(deploymentPath, rolledOut(2)), 20);

      await orchestrator.invoke(fn, {});

      expect(api.scaled).toEqual([]);
      expect(api.requests).toHaveLength(1);
    });

    it('serves a cold start as soon as one instance is ready, not when all of them are', async () => {
      const starting = (ready: number) => ({
        metadata: { name: 'd', generation: 1 },
        spec: { replicas: 3 },
        status: { observedGeneration: 1, replicas: 3, updatedReplicas: 3, readyReplicas: ready, availableReplicas: ready },
      });
      api.objects.set(deploymentPath, starting(0));
      setTimeout(() => api.objects.set(deploymentPath, starting(1)), 20); // two of three still starting

      await orchestrator.invoke(fn, {});

      expect(api.requests).toHaveLength(1);
    });

    it.each([
      [504, { errorType: 'Sandbox.Timedout', errorMessage: 'Task timed out after 10.00 seconds' }, { 'x-ff-function-error': 'Unhandled' }, FunctionTimeoutError],
      [500, { errorType: 'TypeError', errorMessage: 'bad input' }, { 'x-ff-function-error': 'Unhandled' }, FunctionRuntimeError],
      // The API server's proxy lost the connection once the call was sent: the call may have run, so it isn't tried again.
      [503, { kind: 'Status', message: 'error trying to reach service: read tcp 10.42.0.9:8080: read: connection reset by peer' }, {}, OrchestratorError],
      // The runtime's 429: its queue is full, or no instance was free within one timeout.
      [429, { errorType: 'TooManyRequestsException', errorMessage: 'Rate exceeded: no instance was free within 10.00 seconds' }, {}, FunctionThrottledError],
    ])('maps HTTP %i to the right error type', async (status, body, headers, errorClass) => {
      api.objects.set(deploymentPath, rolledOut(1));
      api.responses.push({ status, headers, body: JSON.stringify(body) });

      await expect(orchestrator.invoke(fn, {})).rejects.toBeInstanceOf(errorClass);
    });

    it('records giving up on a proxied call as a function timeout, as a direct call does', async () => {
      api.objects.set(deploymentPath, rolledOut(1));
      api.responses.push(new KubeRequestTimeoutError(22_000, 'POST', `/api/v1/namespaces/${ns}/services/${name}:http/proxy/invoke`));

      const error = await orchestrator.invoke(fn, {}).catch((err) => err);

      // The message of the direct mode, which postJson raises when its socket times out.
      expect(error).toBeInstanceOf(FunctionTimeoutError);
      expect(error).toMatchObject({ errorType: 'Sandbox.Timedout', message: 'No response within 22000 ms' });
    });

    it('passes other proxy failures on unchanged: only a timeout is a function timeout', async () => {
      api.objects.set(deploymentPath, rolledOut(1));
      const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6550'), { code: 'ECONNREFUSED' });
      api.responses.push(refused);

      await expect(orchestrator.invoke(fn, {})).rejects.toBe(refused);
    });

    it('keeps the runtime error type on FunctionRuntimeError', async () => {
      api.objects.set(deploymentPath, rolledOut(1));
      api.responses.push({ status: 500, headers: { 'x-ff-function-error': 'Unhandled' }, body: '{"errorType":"Runtime.OutOfMemory","errorMessage":"heap"}' });

      await expect(orchestrator.invoke(fn, {})).rejects.toMatchObject({ errorType: 'Runtime.OutOfMemory', message: 'heap' });
    });

    describe("what a caller of Lambda's Invoke asks for", () => {
      it("asks the runtime for the call's log and passes the caller's client context and the call's trace on, and none when not asked", async () => {
        api.objects.set(deploymentPath, rolledOut(1));
        api.responses.push({ status: 200, headers: { 'x-ff-log-result': 'U1RBUlQK' }, body: '{ "spaced" : 1 }' }, { status: 200, headers: {}, body: '' });

        const traceId = '1-6730a1f2-0123456789abcdef01234567';
        const asked = await orchestrator.invoke(fn, {}, { requestId: 'inv-1', traceId, logTail: true, clientContext: 'e30=' });
        const plain = await orchestrator.invoke(fn, {}, { requestId: 'inv-2' });

        expect(api.requests.map((request) => request.options?.headers)).toEqual([
          { 'x-ff-request-id': 'inv-1', 'x-ff-trace-id': traceId, 'x-ff-log-type': 'Tail', 'x-ff-client-context': 'e30=' },
          { 'x-ff-request-id': 'inv-2' },
        ]);
        // The answer as the runtime sent it, its spacing kept; an empty one is null, as its output.
        expect(asked).toMatchObject({ output: { spaced: 1 }, outputJson: '{ "spaced" : 1 }', logResult: 'U1RBUlQK' });
        expect(plain).toMatchObject({ output: null, outputJson: 'null' });
        expect(plain).not.toHaveProperty('logResult');
      });

      it("keeps the log of a call that threw or timed out on its error, as Lambda gives it back with the error", async () => {
        api.objects.set(deploymentPath, rolledOut(1));
        const unhandled = { 'x-ff-function-error': 'Unhandled', 'x-ff-log-result': 'RU5ECg==' };
        api.responses.push(
          { status: 500, headers: unhandled, body: '{"errorType":"TypeError","errorMessage":"bad input"}' },
          { status: 504, headers: unhandled, body: '{"errorType":"Sandbox.Timedout","errorMessage":"Task timed out after 3.00 seconds"}' },
        );

        const threw = await orchestrator.invoke(fn, {}, { logTail: true }).catch((error: unknown) => error);
        const timedOut = await orchestrator.invoke(fn, {}, { logTail: true }).catch((error: unknown) => error);

        expect(threw).toBeInstanceOf(FunctionRuntimeError);
        expect(threw).toMatchObject({ errorType: 'TypeError', logResult: 'RU5ECg==' });
        expect(timedOut).toBeInstanceOf(FunctionTimeoutError);
        expect(timedOut).toMatchObject({ errorType: 'Sandbox.Timedout', logResult: 'RU5ECg==' });
      });
    });

    describe('what usage records need (P-20)', () => {
      /** Starting instances that become ready after `ms`: a cold start of about that long. */
      const readyAfter = (ms: number) => {
        api.objects.set(deploymentPath, { ...rolledOut(2), status: { readyReplicas: 0 } });
        setTimeout(() => api.objects.set(deploymentPath, rolledOut(2)), ms);
      };

      it("sends the invocation's ID to the runtime as X-FF-Request-Id, and nothing without one (D6)", async () => {
        api.objects.set(deploymentPath, rolledOut(1));

        await orchestrator.invoke(fn, {}, { requestId: 'inv-1' });
        await orchestrator.invoke(fn, {});

        expect(api.requests.map((request) => request.options?.headers)).toEqual([{ 'x-ff-request-id': 'inv-1' }, {}]);
      });

      it("sends it on a direct call to the function's Service too, and reads a measure of 0 ms as one", async () => {
        const seen: Array<{ url?: string; headers: http.IncomingHttpHeaders; body: string }> = [];
        const pod = await podAnswering((req, res, body) => {
          seen.push({ url: req.url, headers: req.headers, body });
          res.writeHead(200, { 'content-type': 'application/json', 'x-ff-duration-ms': '0.00', 'x-ff-max-memory-used-mb': '48' });
          res.end('"ok"');
        });
        const calls = sendDirectCallsTo(() => pod.port);
        try {
          api.objects.set(deploymentPath, rolledOut(1));

          const result = await directly().invoke(fn, { a: 1 }, { requestId: 'inv-2' });

          expect(calls.urls).toEqual([serviceUrl]);
          expect(seen).toEqual([
            { url: '/invoke', headers: expect.objectContaining({ 'x-ff-request-id': 'inv-2', 'content-type': 'application/json' }), body: '{"a":1}' },
          ]);
          // 0.00 ms is what the runtime measured: billed as such, not replaced by the backend's own, longer measure.
          expect(result).toEqual({ output: 'ok', outputJson: '"ok"', durationMs: 0, memoryUsedMb: 48 });
        } finally {
          calls.restore();
          await pod.close();
        }
      });

      it('keeps what the runtime measured of a call that failed: its duration and memory', async () => {
        api.objects.set(deploymentPath, rolledOut(1));
        const measured = { 'x-ff-function-error': 'Unhandled', 'x-ff-duration-ms': '41.25', 'x-ff-max-memory-used-mb': '77' };
        api.responses.push(
          { status: 500, headers: measured, body: '{"errorType":"TypeError","errorMessage":"bad input"}' },
          {
            status: 504,
            headers: { ...measured, 'x-ff-duration-ms': '5003.10' },
            body: '{"errorType":"Sandbox.Timedout","errorMessage":"Task timed out after 5.00 seconds"}',
          },
          { status: 500, headers: { 'x-ff-function-error': 'Unhandled', 'x-ff-duration-ms': 'soon' }, body: '{"errorType":"Error","errorMessage":"x"}' },
        );

        const failures: unknown[] = [];
        for (let i = 0; i < 3; i++) failures.push(await orchestrator.invoke(fn, {}).catch((error: unknown) => error));

        expect(failures[0]).toBeInstanceOf(FunctionRuntimeError);
        expect(failures[0]).toMatchObject({ errorType: 'TypeError', durationMs: 41.25, memoryUsedMb: 77 });
        expect(failures[1]).toBeInstanceOf(FunctionTimeoutError);
        expect(failures[1]).toMatchObject({ durationMs: 5003.1, memoryUsedMb: 77 });
        // A garbled or missing header is no measure: the backend then times the call itself.
        expect(failures[2]).toMatchObject({ durationMs: undefined, memoryUsedMb: undefined });
      });

      it('reports how long a cold start took, and no cold start for a warm call', async () => {
        readyAfter(40);

        const cold = await orchestrator.invoke(fn, {});
        const warm = await orchestrator.invoke(fn, {});

        expect(cold.initMs).toBeGreaterThanOrEqual(35);
        expect(cold.initMs).toBeLessThan(5_000);
        expect(warm).not.toHaveProperty('initMs');
      });

      it('marks a failure after a cold start with how long the cold start took, and one without a cold start with nothing', async () => {
        readyAfter(40);
        const boom = { status: 500, headers: { 'x-ff-function-error': 'Unhandled' }, body: '{"errorType":"Error","errorMessage":"boom"}' };
        api.responses.push(boom, boom);

        const afterColdStart = await orchestrator.invoke(fn, {}).catch((error: unknown) => error);
        const warm = await orchestrator.invoke(fn, {}).catch((error: unknown) => error);

        expect(afterColdStart).toBeInstanceOf(FunctionRuntimeError);
        expect(initMsOf(afterColdStart)).toBeGreaterThanOrEqual(35);
        expect(warm).toBeInstanceOf(FunctionRuntimeError);
        expect(initMsOf(warm)).toBeUndefined();
      });

      it('marks a cold start that never became ready with how long it waited, and never calls the function', async () => {
        const impatient = new KubernetesOrchestrator(settings({ readyTimeoutSeconds: 0.05 }), api, { pollIntervalMs: 5 });
        api.objects.set(deploymentPath, { ...rolledOut(2), status: { readyReplicas: 0 } }); // stays so

        const error = await impatient.invoke(fn, {}).catch((failure: unknown) => failure);

        expect(error).toBeInstanceOf(OrchestratorError);
        expect(initMsOf(error)).toBeGreaterThanOrEqual(50);
        expect(api.requests).toEqual([]);
      });
    });

    describe('a call the function never got, tried again for a few seconds from the first refusal', () => {
      it("tries a direct call again while the function's Service refuses it, as just after its pod became ready", async () => {
        const pod = await podAnswering((_req, res) => answered(res));
        const refusing = await refusingPort();
        // The first two attempts reach no endpoint yet; the third, the pod.
        const calls = sendDirectCallsTo((attempt) => (attempt <= 2 ? refusing : pod.port));
        try {
          api.objects.set(deploymentPath, rolledOut(1));

          const result = await directly().invoke(fn, {}, { requestId: 'inv-3' });

          expect(result.output).toBe('answered');
          expect(calls.urls).toEqual(Array(3).fill(serviceUrl));
        } finally {
          calls.restore();
          await pod.close();
        }
      });

      it('gives up on a Service that keeps refusing once its few seconds are up, with the error it gave', async () => {
        const refusing = await refusingPort();
        const calls = sendDirectCallsTo(() => refusing);
        try {
          api.objects.set(deploymentPath, rolledOut(1));
          const started = Date.now();

          await expect(directly(1000).invoke(fn, {}, { requestId: 'inv-4' })).rejects.toMatchObject({ code: 'ECONNREFUSED' });
          // At 0, 25, 75, 175, 375 and 775 ms, the next wait ending past the second given; five when the machine is slow.
          expect([calls.urls.length >= 5 && calls.urls.length <= 6, Date.now() - started < 1000]).toEqual([true, true]);
        } finally {
          calls.restore();
        }
      });

      it("tries again, on a connection of its own, a direct call whose connection was never made or was out of reach, as for a moment after the function's Service was made, until its node knows of it", async () => {
        const connections: Array<string | undefined> = [];
        const pod = await podAnswering((req, res) => {
          connections.push(req.headers.connection);
          answered(res);
        });
        const calls = sendDirectCallsTo((attempt) => (attempt === 1 ? 'never made' : attempt === 2 ? 'out of reach' : pod.port));
        try {
          api.objects.set(deploymentPath, rolledOut(1));
          const started = Date.now();

          const result = await directly(5000, 100).invoke(fn, {}, { requestId: 'inv-8' });

          expect(result.output).toBe('answered');
          expect(calls.urls).toEqual(Array(3).fill(serviceUrl));
          // The first waited the 100 ms given for its connection; the third came on a connection of its own.
          expect(Date.now() - started).toBeGreaterThanOrEqual(100);
          expect(connections).toEqual(['close']);
        } finally {
          calls.restore();
          await pod.close();
        }
      });

      it("sends once a call whose answer takes longer than its connection's limit: the limit ends as the connection is made", async () => {
        let attempts = 0;
        const pod = await podAnswering((_req, res) => {
          attempts += 1;
          setTimeout(() => answered(res), 200);
        });
        const calls = sendDirectCallsTo(() => pod.port);
        try {
          api.objects.set(deploymentPath, rolledOut(1));

          const result = await directly(5000, 50).invoke(fn, {}, { requestId: 'inv-9' });

          expect([result.output, attempts]).toEqual(['answered', 1]);
        } finally {
          calls.restore();
          await pod.close();
        }
      });

      it('tries again, on a connection of its own, a direct call that an instance stopping refused as never run', async () => {
        const connections: Array<string | undefined> = [];
        const pod = await podAnswering((req, res) => {
          connections.push(req.headers.connection);
          if (connections.length === 1) refusedAsNotRun(res);
          else answered(res);
        });
        const calls = sendDirectCallsTo(() => pod.port);
        try {
          api.objects.set(deploymentPath, rolledOut(1));

          const result = await directly().invoke(fn, {}, { requestId: 'inv-5' });

          expect(result.output).toBe('answered');
          // The first on a connection kept alive, as every call; the second on one of its own, closed after it: one kept
          // alive could lead back to the pod that refused.
          expect(connections).toEqual(['keep-alive', 'close']);
        } finally {
          calls.restore();
          await pod.close();
        }
      });

      it('counts its few seconds from the first refusal, so that a call refused after waiting its turn still has them', async () => {
        let attempts = 0;
        const pod = await podAnswering((_req, res) => {
          attempts += 1;
          // The first waited its turn behind a longer call, and was refused when the instance was told to stop.
          if (attempts === 1) setTimeout(() => refusedAsNotRun(res), 300);
          else answered(res);
        });
        const calls = sendDirectCallsTo(() => pod.port);
        try {
          api.objects.set(deploymentPath, rolledOut(1));

          // 200 ms to try again: over already at the refusal, were they counted from the start of the call.
          const result = await directly(200).invoke(fn, {}, { requestId: 'inv-6' });

          expect([result.output, attempts]).toEqual(['answered', 2]);
        } finally {
          calls.restore();
          await pod.close();
        }
      });

      it('gives up on instances that keep refusing it as never run once its few seconds are up, with the last refusal', async () => {
        let attempts = 0;
        const pod = await podAnswering((_req, res) => {
          attempts += 1;
          refusedAsNotRun(res);
        });
        const calls = sendDirectCallsTo(() => pod.port);
        try {
          api.objects.set(deploymentPath, rolledOut(1));

          const error = await directly(300).invoke(fn, {}, { requestId: 'inv-7' }).catch((failure: unknown) => failure);

          expect(error).toBeInstanceOf(OrchestratorError);
          expect((error as Error).message).toMatch(/^Invocation failed with HTTP 503: .*Runtime is shutting down/);
          expect(attempts).toBeGreaterThanOrEqual(2);
        } finally {
          calls.restore();
          await pod.close();
        }
      });

      /** The API server's own answers of 503, as its proxy gives them. */
      const proxyAnswer = (message: string): KubeResponse => ({
        status: 503,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'Status', apiVersion: 'v1', metadata: {}, status: 'Failure', message, reason: 'ServiceUnavailable', code: 503 }),
      });

      it('tries again a proxied call refused as never run, and no other answer of 503', async () => {
        api.objects.set(deploymentPath, rolledOut(1));
        const runtimeStopping = {
          status: 503,
          headers: { 'x-ff-not-run': 'shutting-down' },
          body: '{"errorType":"ServiceUnavailableException","errorMessage":"Runtime is shutting down"}',
        };
        const broken = proxyAnswer('error trying to reach service: read tcp 10.42.0.9:8080: read: connection reset by peer');
        api.responses.push(runtimeStopping, { status: 200, headers: {}, body: '"answered"' }, broken);

        const result = await orchestrator.invoke(fn, {});
        const failure = await orchestrator.invoke(fn, {}).catch((error: unknown) => error);

        expect(result.output).toBe('answered');
        expect(failure).toBeInstanceOf(OrchestratorError);
        expect(api.requests).toHaveLength(3);
      });

      it("tries again a proxied call that reached no pod: none behind the Service yet, as just after one became ready, or its connection refused, which k3s's tunnel to the node says as its own 502", async () => {
        api.objects.set(deploymentPath, rolledOut(1));
        api.responses.push(
          proxyAnswer('no endpoints available for service "fn-1"'),
          proxyAnswer('error trying to reach service: dial tcp 10.42.0.9:8080: connect: connection refused'),
          proxyAnswer('error trying to reach service: proxy error from 127.0.0.1:6443 while dialing 10.42.0.9:8080, code 502: 502 Bad Gateway'),
          { status: 200, headers: {}, body: '"answered"' },
        );

        const result = await orchestrator.invoke(fn, {});

        expect(result.output).toBe('answered');
        expect(api.requests).toHaveLength(4);
      });

      it('tries a call that reached no pod again soon, then later each time: 25 ms, then twice as long', async () => {
        api.objects.set(deploymentPath, rolledOut(1));
        const noEndpoints = proxyAnswer('no endpoints available for service "fn-1"');
        api.responses.push(noEndpoints, noEndpoints, { status: 200, headers: {}, body: '"answered"' });
        const at: number[] = [];
        const send = api.request.bind(api);
        jest.spyOn(api, 'request').mockImplementation((method: string, path: string, options?: RequestOptions) => {
          at.push(Date.now());
          return send(method, path, options);
        });

        await orchestrator.invoke(fn, {});

        const [first, second] = [at[1] - at[0], at[2] - at[1]];
        expect(first).toBeGreaterThanOrEqual(24);
        expect(first).toBeLessThan(90);
        expect(second).toBeGreaterThanOrEqual(49);
      });

      it("doesn't take a direct call's 503 without the runtime's mark for the proxy's: a direct call has no proxy", async () => {
        const pod = await podAnswering((_req, res) => {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ kind: 'Status', message: 'no endpoints available for service "fn-1"' }));
        });
        const calls = sendDirectCallsTo(() => pod.port);
        try {
          api.objects.set(deploymentPath, rolledOut(1));

          await expect(directly().invoke(fn, {})).rejects.toBeInstanceOf(OrchestratorError);
          expect(calls.urls).toHaveLength(1);
        } finally {
          calls.restore();
          await pod.close();
        }
      });
    });

    describe("a call the function's Service didn't take, sent at once to a ready pod the view shows", () => {
      let view: HandView;
      beforeEach(() => {
        view = new HandView();
        api.objects.set(deploymentPath, rolledOut(1));
      });
      const podUrl = `http://10.42.0.9:${RUNTIME_PORT}/invoke`;
      const podPath = `/api/v1/namespaces/${ns}/pods/pod-1:${RUNTIME_PORT}/proxy/invoke`;
      const servicePath = `/api/v1/namespaces/${ns}/services/${name}:http/proxy/invoke`;
      /** A pod of the function's that the view shows ready, at its address. */
      const readyPod = (over: Partial<FunctionPod> = {}): FunctionPod => ({
        namespace: ns,
        name: 'pod-1',
        workload: name,
        phase: 'Running',
        address: '10.42.0.9',
        protocol: 4,
        ready: true,
        stopping: false,
        seenAt: Date.now(),
        ...over,
      });
      const withView = (over: Partial<KubernetesSettings> = {}) =>
        new KubernetesOrchestrator(settings(over), api, { pollIntervalMs: 5, refusedRetryMs: 5000, connectTimeoutMs: 1000, view });

      it('sends a direct call that the Service refused to the ready pod, on a connection of its own, without the pause', async () => {
        view.change([readyPod()]);
        const connections: Array<string | undefined> = [];
        const pod = await podAnswering((req, res) => {
          connections.push(req.headers.connection);
          answered(res);
        });
        const refusing = await refusingPort();
        const calls = sendDirectCallsTo((_attempt, url) => (url === serviceUrl ? refusing : pod.port));
        const logged = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
        try {
          const result = await withView({ invokeMode: 'direct' }).invoke(fn, {});

          expect(result.output).toBe('answered');
          expect(calls.urls).toEqual([serviceUrl, podUrl]);
          expect(connections).toEqual(['close']);
          expect(logged).toHaveBeenCalledWith(`Calling ${fn.id} at its ready pod pod-1: its Service didn't take the call`);
        } finally {
          logged.mockRestore();
          calls.restore();
          await pod.close();
        }
      });

      it('sends it to the ready pod when its connection to the Service was never made, as for a moment after a Service is made', async () => {
        view.change([readyPod()]);
        const pod = await podAnswering((_req, res) => answered(res));
        const calls = sendDirectCallsTo((_attempt, url) => (url === serviceUrl ? 'never made' : pod.port));
        try {
          const result = await new KubernetesOrchestrator(settings({ invokeMode: 'direct' }), api, { pollIntervalMs: 5, connectTimeoutMs: 100, view }).invoke(fn, {});

          expect(result.output).toBe('answered');
          expect(calls.urls).toEqual([serviceUrl, podUrl]);
        } finally {
          calls.restore();
          await pod.close();
        }
      });

      it('goes back to the Service after the pause when the ready pod refuses it too', async () => {
        view.change([readyPod()]);
        const pod = await podAnswering((_req, res) => answered(res));
        const refusing = await refusingPort();
        // The Service, then the pod, refuse; the Service then reaches the pod.
        const calls = sendDirectCallsTo((attempt) => (attempt <= 2 ? refusing : pod.port));
        try {
          const result = await withView({ invokeMode: 'direct' }).invoke(fn, {});

          expect(result.output).toBe('answered');
          expect(calls.urls).toEqual([serviceUrl, podUrl, serviceUrl]);
        } finally {
          calls.restore();
          await pod.close();
        }
      });

      it('leaves the call to the Service when the view shows no ready pod, only one told to stop or none with an address', async () => {
        for (const shown of [[], [readyPod({ stopping: true })], [readyPod({ ready: false })], [readyPod({ address: undefined })]]) {
          view.change(shown);
          const pod = await podAnswering((_req, res) => answered(res));
          const refusing = await refusingPort();
          const calls = sendDirectCallsTo((attempt) => (attempt === 1 ? refusing : pod.port));
          try {
            const result = await withView({ invokeMode: 'direct' }).invoke(fn, {});

            expect([result.output, calls.urls]).toEqual(['answered', [serviceUrl, serviceUrl]]);
          } finally {
            calls.restore();
            await pod.close();
          }
        }
      });

      it('gives a call a runtime refused as never run, its pod stopping, back to the Service, not to a pod', async () => {
        view.change([readyPod()]);
        let attempts = 0;
        const pod = await podAnswering((_req, res) => {
          attempts += 1;
          if (attempts === 1) refusedAsNotRun(res);
          else answered(res);
        });
        const calls = sendDirectCallsTo(() => pod.port);
        try {
          const result = await withView({ invokeMode: 'direct' }).invoke(fn, {});

          expect(result.output).toBe('answered');
          expect(calls.urls).toEqual([serviceUrl, serviceUrl]);
        } finally {
          calls.restore();
          await pod.close();
        }
      });

      it("sends a proxied call that reached no pod through the ready pod's own proxy, development's path", async () => {
        view.change([readyPod()]);
        api.responses.push(
          {
            status: 503,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ kind: 'Status', apiVersion: 'v1', metadata: {}, status: 'Failure', message: 'no endpoints available for service "fn-1"', reason: 'ServiceUnavailable', code: 503 }),
          },
          { status: 200, headers: {}, body: '"answered"' },
        );

        const result = await withView().invoke(fn, {});

        expect(result.output).toBe('answered');
        expect(api.requests.map((request) => request.path)).toEqual([servicePath, podPath]);
      });
    });
  });

  describe("a cold start at its account's quota: room asked for before its pod, made from instances that run no call, else the call refused at once", () => {
    const MIB = 1024 ** 2;
    const GVISOR = { memory: '40Mi', cpu: '25m' };
    const quotaPath = `/api/v1/namespaces/${ns}/resourcequotas/${TENANT_QUOTA_NAME}`;
    /** The account's quota as Kubernetes keeps it: 2 GiB, `usedMi` of it counted. */
    const quota = (usedMi: number) => ({
      metadata: { name: TENANT_QUOTA_NAME },
      status: {
        hard: { pods: '20', 'requests.cpu': '8', 'limits.cpu': '8', 'requests.memory': '2Gi', 'limits.memory': '2Gi' },
        used: { pods: '3', 'requests.cpu': '942m', 'limits.cpu': '942m', 'requests.memory': `${usedMi}Mi`, 'limits.memory': `${usedMi}Mi` },
      },
    });
    /** A pod of another function of the account's, ready, in gVisor. */
    const other: FunctionPod = { namespace: ns, name: 'fn-other-1', workload: 'fn-other', phase: 'Running', ready: true, stopping: false, seenAt: 0, overhead: GVISOR };
    const refusedByQuota = {
      metadata: { name: 'd', generation: 2 },
      spec: { replicas: 1 },
      status: {
        observedGeneration: 2,
        replicas: 0,
        readyReplicas: 0,
        conditions: [{ type: 'ReplicaFailure', status: 'True', message: 'pods "fn-x" is forbidden: exceeded quota: ff-tenant-quota, requested: limits.memory=552Mi' }],
      },
    };
    let view: HandView;
    let driver: KubernetesOrchestrator;
    /** When each scale was written, from the test's start. */
    let scaledAt: number[];
    let began: number;
    let logged: jest.SpyInstance;
    let warned: jest.SpyInstance;
    beforeEach(() => {
      logged = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      view = new HandView();
      view.others = [other];
      driver = new KubernetesOrchestrator(settings(), api, { pollIntervalMs: 5, view });
      api.objects.set(deploymentPath, atZero('1'));
      scaledAt = [];
      began = Date.now();
      const scale = api.scaleDeployment.bind(api);
      api.scaleDeployment = async (...args: Parameters<FakeKubeApi['scaleDeployment']>) => {
        scaledAt.push(Date.now() - began);
        await scale(...args);
      };
    });
    afterEach(() => {
      logged.mockRestore();
      warned.mockRestore();
    });

    it('asks for the pod at once where the quota has room, its room held for it, and stops nothing', async () => {
      api.objects.set(quotaPath, quota(1024));
      const makeRoom = jest.fn(async () => true);

      await driver.invoke(fn, {}, { makeRoom });

      expect(makeRoom).not.toHaveBeenCalled();
      expect(api.scaled).toEqual([1]);
    });

    it("stops instances that run no call where the quota lacks room, and asks for the pod once their pods have gone, which the quota counts until then", async () => {
      api.objects.set(quotaPath, quota(1700));
      const makeRoom = jest.fn(async () => {
        // The stopped instances' pods go a moment later.
        setTimeout(() => api.objects.set(quotaPath, quota(1100)), 300);
        return true;
      });

      await driver.invoke(fn, {}, { makeRoom });

      // 348 MiB free, 552 MiB needed.
      expect(makeRoom).toHaveBeenCalledWith({ 'requests.memory': 204 * MIB, 'limits.memory': 204 * MIB });
      expect(api.scaled).toEqual([1]);
      expect(scaledAt[0]).toBeGreaterThanOrEqual(300);
      expect(logged).toHaveBeenCalledWith(
        `Cold start: ${fn.id} waits for room in its account's quota, requests.memory 204Mi, limits.memory 204Mi short, instances that ran no call stopped`,
      );
    });

    it("refuses the call at once as Lambda's account limit where no instance can give room, or where nothing is there to ask: no pod asked for", async () => {
      api.objects.set(quotaPath, quota(1700));
      const makeRoom = jest.fn(async () => false);

      const refusals = [await driver.invoke(fn, {}, { makeRoom }).catch((error: unknown) => error), await driver.invoke(fn, {}).catch((error: unknown) => error)];

      for (const refusal of refusals) {
        expect(refusal).toBeInstanceOf(FunctionThrottledError);
        expect(refusal).toMatchObject({ limit: 'account', message: ACCOUNT_AT_ITS_LIMIT });
      }
      expect(makeRoom).toHaveBeenCalledTimes(1);
      expect(api.scaled).toEqual([]);
      expect(Date.now() - began).toBeLessThan(500);
    });

    it("refuses it where the stopped instances' pods haven't gone by the cold start's deadline", async () => {
      const quick = new KubernetesOrchestrator(settings({ readyTimeoutSeconds: 1 }), api, { pollIntervalMs: 5, view });
      api.objects.set(quotaPath, quota(1700));

      await expect(quick.invoke(fn, {}, { makeRoom: async () => true })).rejects.toMatchObject({ limit: 'account' });

      expect(api.scaled).toEqual([]);
      expect(Date.now() - began).toBeGreaterThanOrEqual(700);
    });

    it("holds the room one cold start found until its pod shows, so that another at the same moment doesn't count it too", async () => {
      const second = workload({ id: '0e1d2c3b-4a59-4687-9a0b-1c2d3e4f5a6b', name: 'second' });
      const secondPath = `/apis/apps/v1/namespaces/${ns}/deployments/${functionResourceName(second.id)}`;
      api.objects.set(secondPath, atZero('1'));
      // Room for one 512 MB pod: 600 MiB free.
      api.objects.set(quotaPath, quota(1448));
      const makeRoom = jest.fn(async () => false);

      const [first, then] = await Promise.allSettled([driver.invoke(fn, {}, { makeRoom }), driver.invoke(second, {}, { makeRoom })]);

      expect(first.status).toBe('fulfilled');
      expect(then).toMatchObject({ status: 'rejected', reason: { limit: 'account' } });
      expect(makeRoom).toHaveBeenCalledWith({ 'requests.memory': 504 * MIB, 'limits.memory': 504 * MIB });
      expect(api.scaled).toEqual([1]);
    });

    it('lets the room go once the view shows the pod it was held for, which the quota then counts', async () => {
      api.objects.set(quotaPath, quota(1448));
      await driver.invoke(fn, {});
      // The function's pod shows, and the quota counts it; another function's cold start finds the room that is left.
      view.change([{ ...other, name: 'fn-new', workload: name }]);
      api.objects.set(quotaPath, quota(1448 + 552));
      api.objects.set(deploymentPath, atZero('2'));
      const makeRoom = jest.fn(async () => false);

      await expect(driver.invoke(workload({ memory: 128 }), {}, { makeRoom })).rejects.toMatchObject({ limit: 'account' });

      // 48 MiB left, 168 MiB needed: the room held for the first pod isn't counted again.
      expect(makeRoom).toHaveBeenCalledWith({ 'requests.memory': 120 * MIB, 'limits.memory': 120 * MIB });
    });

    it("reads nothing in an account with no pod, where nothing holds room, or without the view", async () => {
      view.others = [];
      api.objects.set(quotaPath, quota(2048));
      const get = jest.spyOn(api, 'get');

      await driver.invoke(fn, {});
      api.objects.set(deploymentPath, atZero('2'));
      view.others = [other];
      view.current = false;
      await driver.invoke(fn, {});

      expect(get.mock.calls.map(([path]) => path)).not.toContain(quotaPath);
      expect(api.scaled).toEqual([1, 1]);
    });

    it("refuses at once a call whose pod the quota refused though its check found room, rather than waiting for the ReplicaSet's next try", async () => {
      api.scaleDeployment = async () => {
        api.objects.set(deploymentPath, refusedByQuota);
      };
      // Its wait for a starting pod, for as long as its runtime may hold the call, reads the Deployment too.
      const holding = new KubernetesOrchestrator(settings({ readyTimeoutSeconds: 30 }), api, { pollIntervalMs: 5, view });

      for (const driving of [driver, holding]) {
        api.objects.set(deploymentPath, atZero('1'));
        await expect(driving.invoke(fn, {})).rejects.toMatchObject({ limit: 'account', message: ACCOUNT_AT_ITS_LIMIT });
      }
      expect(Date.now() - began).toBeLessThan(1000);
      expect(warned).toHaveBeenCalledWith(`Cold start: ${fn.id}'s pod was refused by its account's quota: ${refusedByQuota.status.conditions[0].message}`);
      expect(warned).toHaveBeenCalledTimes(2);
    });

    it("waits on where the Deployment's controller hasn't seen its last change, or a pod was made: a refusal reported before isn't this one", async () => {
      api.scaleDeployment = async () => {
        api.objects.set(deploymentPath, { ...refusedByQuota, status: { ...refusedByQuota.status, observedGeneration: 1 } });
        setTimeout(() => api.objects.set(deploymentPath, rolledOut(1)), 50);
      };

      await driver.invoke(fn, {});

      api.objects.set(deploymentPath, atZero('2'));
      api.scaleDeployment = async () => {
        api.objects.set(deploymentPath, { ...refusedByQuota, status: { ...refusedByQuota.status, replicas: 1 } });
        setTimeout(() => api.objects.set(deploymentPath, rolledOut(1)), 50);
      };
      await driver.invoke(fn, {});
    });

    describe('pods told to stop, counted as room on its way, and room kept for the next cold start', () => {
      /** What one 512 MB instance in gVisor counts against the quota. */
      const instance = { pods: 1, 'requests.memory': 552 * MIB, 'limits.memory': 552 * MIB };
      /** A pod of another function of the account's, told to stop: the quota counts it until it has gone. */
      const stopping: FunctionPod = { ...other, name: 'fn-other-2', stopping: true, charge: instance };
      const short = (mib: number) => ({ 'requests.memory': mib * MIB, 'limits.memory': mib * MIB });
      /** The plan's largest size. */
      const largest = async () => 512;

      it("stops for a cold start only what the pods told to stop won't give once gone", async () => {
        // 348 MiB free, 552 needed: a 100 MiB pod on its way.
        view.others = [other, { ...stopping, charge: { pods: 1, 'requests.memory': 100 * MIB, 'limits.memory': 100 * MIB } }];
        api.objects.set(quotaPath, quota(1700));
        const makeRoom = jest.fn(async () => {
          setTimeout(() => api.objects.set(quotaPath, quota(1100)), 100);
          return true;
        });

        await driver.invoke(fn, {}, { makeRoom });

        expect(makeRoom.mock.calls).toEqual([[short(104)]]);
        expect(api.scaled).toEqual([1]);
      });

      it("stops instances that run no call where the quota would then lack room for one more of the plan's largest size, while the call goes on", async () => {
        // 1,048 MiB free: this pod's 552, and 496 left, 56 short of another 512 MB one.
        api.objects.set(quotaPath, quota(1000));
        let stopped!: (done: boolean) => void;
        const makeRoom = jest.fn((_short: Record<string, number>, _ahead?: boolean) => new Promise<boolean>((resolve) => (stopped = resolve)));

        await driver.invoke(fn, {}, { makeRoom, roomAheadMb: largest });

        // Answered while the instances were being stopped.
        expect(api.scaled).toEqual([1]);
        expect(makeRoom.mock.calls).toEqual([[short(56), true]]);
        view.others = [other, stopping];
        stopped(true);
        await until(() => logged.mock.calls.some(([line]) => String(line).includes('short of room for another')), 'the log line');
        expect(logged).toHaveBeenCalledWith(
          `Cold start: ${fn.id} left its account's quota requests.memory 56Mi, limits.memory 56Mi short of room for another 512 MB instance: instances that ran no call stopped`,
        );
      });

      it('has the next cold start count the pods stopped for it as room on its way, and wait for them rather than stop more', async () => {
        api.objects.set(quotaPath, quota(1000));
        const makeRoom = jest.fn(async (_short: Record<string, number>, ahead?: boolean) => {
          if (!ahead || makeRoom.mock.calls.length > 1) return false;
          // The view shows the stopped instance's pod told to stop a moment later.
          setTimeout(() => (view.others = [other, stopping]), 100);
          return true;
        });
        await driver.invoke(fn, {}, { makeRoom, roomAheadMb: largest });
        // Its pod shows, and the quota counts it and the stopped one still: 496 MiB free. The stopped one goes later.
        view.change([{ ...other, name: 'fn-new', workload: name }]);
        api.objects.set(quotaPath, quota(1552));
        api.objects.set(deploymentPath, atZero('2'));
        setTimeout(() => {
          view.others = [other];
          api.objects.set(quotaPath, quota(1000));
        }, 300);

        await driver.invoke(fn, {}, { makeRoom, roomAheadMb: largest });

        expect(scaledAt[1]).toBeGreaterThanOrEqual(300);
        expect(makeRoom.mock.calls).toEqual([
          [short(56), true],
          [short(56), true],
        ]);
        expect(logged).toHaveBeenCalledWith(`Cold start: ${fn.id} waits for room in its account's quota, requests.memory 56Mi, limits.memory 56Mi short, pods told to stop on their way`);
      });

      it('counts no pod told to stop as room on its way once the quota counts it no more, its containers ended or its grace passed: its room is there already', async () => {
        const makeRoom = jest.fn(async () => false);
        for (const [index, gone] of [{ ...stopping, phase: 'Succeeded' }, { ...stopping, phase: 'Failed' }, { ...stopping, stopCountedUntil: Date.now() - 1 }].entries()) {
          const fresh = new KubernetesOrchestrator(settings(), api, { pollIntervalMs: 5, view });
          view.others = [other, gone];
          api.objects.set(quotaPath, quota(1000));
          api.objects.set(deploymentPath, atZero(String(index + 2)));
          await fresh.invoke(fn, {}, { makeRoom, roomAheadMb: largest });
        }

        expect(makeRoom.mock.calls).toEqual([
          [short(56), true],
          [short(56), true],
          [short(56), true],
        ]);
      });

      it("keeps none where the quota has room for one more of the largest size, a pod told to stop counted, or without the plan's size; the call goes on where none can be kept, or keeping it fails", async () => {
        const errored = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        const makeRoom = jest.fn(async () => false);
        const failing = async (): Promise<number> => {
          throw new Error('database down');
        };
        try {
          const cases: Array<[number, (() => Promise<number>) | undefined, FunctionPod[]]> = [
            [0, largest, [other]],
            [1000, largest, [other, stopping]],
            [1000, undefined, [other]],
            [1000, largest, [other]],
            [1000, failing, [other]],
          ];
          for (const [index, [usedMi, roomAheadMb, others]] of cases.entries()) {
            // A driver of its own each time: no room held for the one before, whose pod the view doesn't show.
            const fresh = new KubernetesOrchestrator(settings(), api, { pollIntervalMs: 5, view });
            view.others = others;
            api.objects.set(quotaPath, quota(usedMi));
            api.objects.set(deploymentPath, atZero(String(index + 2)));
            await fresh.invoke(fn, {}, { makeRoom, roomAheadMb });
          }
          await until(() => errored.mock.calls.length > 0, 'the failure logged');

          expect(api.scaled).toEqual([1, 1, 1, 1, 1]);
          expect(makeRoom.mock.calls).toEqual([[short(56), true]]);
          expect(logged.mock.calls.map(([line]) => String(line))).not.toContainEqual(expect.stringContaining('short of room for another'));
          expect(errored).toHaveBeenCalledWith(`Cold start: ${fn.id}'s room kept ahead in its account's quota failed: database down`);
        } finally {
          errored.mockRestore();
        }
      });
    });
  });

  describe('removeTenant: closing an account (P-45)', () => {
    const nsPath = `/api/v1/namespaces/${ns}`;
    /** The namespace answers GET `times` more times once deleted, then is gone. */
    const goneAfter = (times: number) => {
      const get = api.get.bind(api);
      let left = times;
      api.get = async <T>(path: string): Promise<T | null> => {
        if (path === nsPath && api.deleted.includes(nsPath) && left-- <= 0) api.objects.delete(nsPath);
        return get<T>(path);
      };
    };

    it("deletes the account's namespace, and returns once it is gone", async () => {
      api.objects.set(nsPath, { metadata: { name: ns }, status: { phase: 'Active' } });
      goneAfter(2);

      await orchestrator.removeTenant(fn.accountId);

      expect(api.deleted).toEqual([nsPath]);
      expect(api.objects.has(nsPath)).toBe(false);
    });

    it('asks nothing more of an account without a namespace', async () => {
      await orchestrator.removeTenant(fn.accountId);

      expect(api.deleted).toEqual([]);
    });

    it('only waits for a namespace being deleted already', async () => {
      api.objects.set(nsPath, { metadata: { name: ns }, status: { phase: 'Terminating' } });
      let gets = 0;
      const get = api.get.bind(api);
      api.get = async <T>(path: string): Promise<T | null> => {
        if (path === nsPath && ++gets === 3) api.objects.delete(nsPath);
        return get<T>(path);
      };

      await orchestrator.removeTenant(fn.accountId);

      expect(api.deleted).toEqual([]);
      expect(gets).toBe(3);
    });

    it('fails when the namespace is still there after the timeout: the next attempt waits again', async () => {
      api.objects.set(nsPath, { metadata: { name: ns }, status: { phase: 'Active' } });

      await expect(orchestrator.removeTenant(fn.accountId, 20)).rejects.toThrow(new OrchestratorError(`Namespace ${ns} is still being deleted after 0 s`));
    });
  });

  describe("deleteLogs: closing an account's log lines (P-45)", () => {
    const STORE = '/api/v1/namespaces/ff-system/services/victoria-logs:9428/proxy/delete/';
    const FILTER = `{namespace="${ns}"}`;
    const ok = (body: unknown): KubeResponse => ({ status: 200, headers: {}, body: JSON.stringify(body) });
    const keyFile = (key: string) => {
      const file = join(mkdtempSync(join(tmpdir(), 'ff-p45-')), 'key');
      writeFileSync(file, key);
      return file;
    };
    const asked = () => api.requests.map(({ method, path, options }) => [method, path.replace(STORE, ''), Object.fromEntries(new URLSearchParams(options?.body ?? ''))]);

    beforeEach(() => {
      orchestrator = new KubernetesOrchestrator(settings({ logStoreDeleteKeyFile: keyFile('the-key\n') }), api, { pollIntervalMs: 5 });
      api.storeRows = [];
    });

    it("deletes the namespace's lines with the key from its file, waits for the task, and checks that none is left", async () => {
      api.responses = [ok([]), ok({ task_id: 't-1' }), ok([{ task_id: 't-1', filter: FILTER }]), ok([{ task_id: 'other', filter: '{namespace="ff-t-x"}' }])];

      await orchestrator.deleteLogs(fn.accountId);

      expect(asked()).toEqual([
        ['POST', 'active_tasks', { authKey: 'the-key' }],
        ['POST', 'run_task', { filter: FILTER, authKey: 'the-key' }],
        ['POST', 'active_tasks', { authKey: 'the-key' }],
        ['POST', 'active_tasks', { authKey: 'the-key' }],
      ]);
      expect(api.storeQueries).toEqual([`${FILTER} | limit 1 | fields _time`]);
    });

    it('waits for a deletion of the same lines still running from an earlier attempt, rather than starting another', async () => {
      api.responses = [ok([{ task_id: 'earlier', filter: FILTER }]), ok([{ task_id: 'earlier', filter: FILTER }]), ok([])];

      await orchestrator.deleteLogs(fn.accountId);

      expect(asked().map(([, path]) => path)).toEqual(['active_tasks', 'active_tasks', 'active_tasks']);
    });

    it('reads the key again each time, so that a new one needs no restart', async () => {
      const file = keyFile('first');
      orchestrator = new KubernetesOrchestrator(settings({ logStoreDeleteKeyFile: file }), api, { pollIntervalMs: 5 });
      api.responses = [ok([]), ok({ task_id: 't-1' }), ok([])];
      await orchestrator.deleteLogs(fn.accountId);
      writeFileSync(file, 'second');
      api.responses = [ok([]), ok({ task_id: 't-2' }), ok([])];

      await orchestrator.deleteLogs(fn.accountId);

      expect(asked().map(([, , form]) => (form as Record<string, string>).authKey)).toEqual(['first', 'first', 'first', 'second', 'second', 'second']);
    });

    it('fails when lines are left after the task, or the task is still running after the timeout: the next attempt tries again', async () => {
      api.responses = [ok([]), ok({ task_id: 't-1' }), ok([])];
      api.storeRows = [{ _time: '2026-10-18T10:00:00Z' }];
      await expect(orchestrator.deleteLogs(fn.accountId)).rejects.toThrow(new OrchestratorError(`Log lines of ${ns} are still in the log store after their deletion (task t-1)`));

      api.responses = [ok([]), ok({ task_id: 't-2' }), ...Array.from({ length: 50 }, () => ok([{ task_id: 't-2', filter: FILTER }]))];
      await expect(orchestrator.deleteLogs(fn.accountId, 20)).rejects.toThrow(
        new OrchestratorError(`Deleting the log lines of ${ns} is still running after 0 s (task t-2)`),
      );
    });

    it("fails, naming the file, when the key can't be read or is empty, and then asks the store nothing", async () => {
      const missing = new KubernetesOrchestrator(settings({ logStoreDeleteKeyFile: '/nonexistent/key' }), api, { pollIntervalMs: 5 });
      const empty = new KubernetesOrchestrator(settings({ logStoreDeleteKeyFile: keyFile(' \n') }), api, { pollIntervalMs: 5 });

      await expect(missing.deleteLogs(fn.accountId)).rejects.toThrow(/^The log store's delete key can't be read from \/nonexistent\/key: .*ENOENT/);
      await expect(empty.deleteLogs(fn.accountId)).rejects.toThrow(/^The log store's delete key file .* is empty$/);
      expect(api.requests).toEqual([]);
    });

    it("passes on the store's refusal: a key it doesn't take", async () => {
      api.responses = [{ status: 401, headers: {}, body: "The provided authKey doesn't match -deleteAuthKey" }];

      await expect(orchestrator.deleteLogs(fn.accountId)).rejects.toThrow(new LogStoreUnavailableError("The log store answered 401: The provided authKey doesn't match -deleteAuthKey"));
    });
  });

  describe('logs (P-43)', () => {
    const window = { start: new Date('2026-10-17T10:00:00Z'), end: new Date('2026-10-17T11:00:00Z'), limit: 2 };

    it("asks the log store for a page of the function's lines in its account's namespace, through the API server's proxy", async () => {
      api.storeRows = [
        { _time: '2026-10-17T10:00:03Z', _msg: 'third', pod: 'fn-a', stream: 'stdout', request_id: 'req-1' },
        { _time: '2026-10-17T10:00:02Z', _msg: 'second', pod: 'fn-b', stream: 'stderr' },
        { _time: '2026-10-17T10:00:01Z', _msg: 'first', pod: 'fn-a', stream: 'stdout' },
      ];

      const page = await orchestrator.logs(fn, { ...window, q: 'time out', requestId: 'req-1' });

      expect(api.storeQueries).toEqual([pageQuery(ns, fn.id, { ...window, q: 'time out', requestId: 'req-1' })]);
      expect(api.storeQueries[0]).toContain(`{namespace="${ns}", function_id="${fn.id}"}`);
      expect(page.lines).toEqual([
        { time: '2026-10-17T10:00:02.000000000Z', instance: 'fn-b', requestId: null, stream: 'stderr', message: 'second' },
        { time: '2026-10-17T10:00:03.000000000Z', instance: 'fn-a', requestId: 'req-1', stream: 'stdout', message: 'third' },
      ]);
      expect(decodeCursor(page.next!)).toEqual({ before: '2026-10-17T10:00:02Z', skip: 1 });
    });

    it('gives no lines and no cursor for a function the store has nothing of', async () => {
      api.storeRows = [];

      expect(await orchestrator.logs(fn, window)).toEqual({ lines: [], next: null });
    });

    it("tails the function's lines in its account's namespace, as lines (P-43)", async () => {
      api.tailText = '{"_time":"2026-10-17T10:00:01Z","_msg":"live","pod":"fn-a","stream":"stderr","request_id":"req-1"}\n';

      const lines: unknown[] = [];
      for await (const line of orchestrator.tailLogs(fn, { requestId: 'req-1' }, new AbortController().signal)) lines.push(line);

      const [route, search] = api.streamed[0].split('?');
      expect(route).toBe('/api/v1/namespaces/ff-system/services/victoria-logs:9428/proxy/select/logsql/tail');
      expect(new URLSearchParams(search).get('query')).toBe(tailQuery(ns, fn.id, { requestId: 'req-1' }));
      expect(lines).toEqual([{ time: '2026-10-17T10:00:01.000000000Z', instance: 'fn-a', requestId: 'req-1', stream: 'stderr', message: 'live' }]);
    });

    it('rejects with the store unavailable when it fails, and with the cursor when no page gave it', async () => {
      api.storeRows = new Error('connect ECONNREFUSED');
      await expect(orchestrator.logs(fn, window)).rejects.toBeInstanceOf(LogStoreUnavailableError);

      await expect(orchestrator.logs(fn, { ...window, cursor: 'bm9wZQ' })).rejects.toBeInstanceOf(InvalidLogCursorError);
    });
  });

  describe("workloads: each of FF's Deployments with its instances, for the scaler and the capacity samples; and each pod's environment, for the renewal", () => {
    const deployment = (namespace: string, labels: Record<string, string>, readyReplicas?: number) => ({
      metadata: { name: 'fn-x', namespace, labels },
      status: readyReplicas === undefined ? {} : { readyReplicas },
    });
    const ff = (functionId: string) => ({ 'app.kubernetes.io/managed-by': 'ff-controller', 'ff.dev/function-id': functionId });

    it("lists FF's Deployments in every namespace in one call, with each one's ready instances", async () => {
      api.lists.set('/apis/apps/v1/deployments', [
        deployment('ff-t-aaaaaaaaaaaa', ff('f-two'), 2),
        deployment('ff-t-bbbbbbbbbbbb', ff('f-one'), 1),
        deployment('ff-t-aaaaaaaaaaaa', ff('f-starting'), 0), // its pod isn't ready yet
        deployment('ff-t-aaaaaaaaaaaa', ff('f-zero')), // scaled to zero: no ready count at all
      ]);

      expect((await orchestrator.workloads()).map(({ functionId, ready }) => [functionId, ready])).toEqual([
        ['f-two', 2],
        ['f-one', 1],
        ['f-starting', 0],
        ['f-zero', 0],
      ]);
      expect(api.listed).toEqual([{ path: '/apis/apps/v1/deployments', selector: 'app.kubernetes.io/managed-by=ff-controller' }]);
    });

    it("says what each one's template runs, for the renewal of keys: its environment's revision and its code image", async () => {
      api.lists.set('/apis/apps/v1/deployments', [
        {
          ...deployment('ff-t-aaaaaaaaaaaa', ff('f-env'), 1),
          spec: {
            replicas: 1,
            template: {
              metadata: { annotations: { [ANNOTATIONS.environmentRevision]: 'r1.AKFFKEY' } },
              spec: { volumes: [{ name: 'code', image: { reference: 'registry.local/code@sha256:abc' } }] },
            },
          },
        },
        deployment('ff-t-aaaaaaaaaaaa', ff('f-bare'), 1),
      ]);

      expect((await orchestrator.workloads()).map(({ functionId, revision, codeImage }) => [functionId, revision, codeImage])).toEqual([
        ['f-env', 'r1.AKFFKEY', 'registry.local/code@sha256:abc'],
        ['f-bare', undefined, undefined],
      ]);
    });

    it("leaves out a Deployment outside FF's tenant namespaces, or without a function ID, whatever its labels say", async () => {
      api.lists.set('/apis/apps/v1/deployments', [
        deployment('default', ff('f-copied'), 3),
        deployment('ff-t-aaaaaaaaaaaa', { 'app.kubernetes.io/managed-by': 'ff-controller' }, 1),
        deployment('ff-t-aaaaaaaaaaaa', ff('f-real'), 1),
      ]);

      expect((await orchestrator.workloads()).map((workload) => workload.functionId)).toEqual(['f-real']);
    });

    const replicas = (namespace: string, labels: Record<string, string>, desired: number, ready?: number) => ({
      ...deployment(namespace, labels, ready),
      spec: { replicas: desired },
    });

    it("lists a function's Deployments in its namespace by its label: each one's instances asked for and ready, and the version it runs, none for $LATEST", async () => {
      api.lists.set(`/apis/apps/v1/namespaces/${ns}/deployments`, [
        replicas(ns, { ...ff(fn.id), 'ff.dev/version': 'latest' }, 2, 1),
        replicas(ns, { ...ff(fn.id), 'ff.dev/version': '3' }, 1, 1),
        replicas(ns, { ...ff(fn.id), 'ff.dev/version': '4' }, 1), // starting
      ]);

      expect(await orchestrator.workloads(fn)).toEqual([
        { functionId: fn.id, version: undefined, desired: 2, ready: 1 },
        { functionId: fn.id, version: 3, desired: 1, ready: 1 },
        { functionId: fn.id, version: 4, desired: 1, ready: 0 },
      ]);
      expect(api.listed).toEqual([
        { path: `/apis/apps/v1/namespaces/${ns}/deployments`, selector: `app.kubernetes.io/managed-by=ff-controller,ff.dev/function-id=${fn.id}` },
      ]);
    });

    it("lists every function's without one, $LATEST's of a function never published unlabelled, and leaves out a version label FF never writes", async () => {
      api.lists.set('/apis/apps/v1/deployments', [
        replicas('ff-t-aaaaaaaaaaaa', ff('f-never-published'), 1, 1),
        replicas('ff-t-aaaaaaaaaaaa', { ...ff('f-odd'), 'ff.dev/version': 'v2' }, 1, 1),
        replicas('ff-t-aaaaaaaaaaaa', { ...ff('f-odd'), 'ff.dev/version': '0' }, 1, 1),
        replicas('default', { ...ff('f-copied'), 'ff.dev/version': '1' }, 1, 1),
        deployment('ff-t-bbbbbbbbbbbb', { ...ff('f-idle'), 'ff.dev/version': '2' }), // no replicas field: none asked for
      ]);

      expect(await orchestrator.workloads()).toEqual([
        { functionId: 'f-never-published', version: undefined, desired: 1, ready: 1 },
        { functionId: 'f-idle', version: 2, desired: 0, ready: 0 },
      ]);
      expect(api.listed).toEqual([{ path: '/apis/apps/v1/deployments', selector: 'app.kubernetes.io/managed-by=ff-controller' }]);
    });

    it("gives the environment each of the function's pods runs with, those told to stop among them, and none for a pod that has ended", async () => {
      const pod = (revision: string | undefined, phase: string, deleting = false) => ({
        metadata: { name: 'fn-x-pod', annotations: revision === undefined ? {} : { 'ff.dev/environment-revision': revision }, ...(deleting ? { deletionTimestamp: '2026-11-02T10:00:00Z' } : {}) },
        status: { phase },
      });
      api.lists.set(`/api/v1/namespaces/${ns}/pods`, [
        pod('0123456789abcdef.AKFFNEW', 'Running'),
        pod('0123456789abcdef.AKFFOLD', 'Running', true), // told to stop, answering its call
        pod('0123456789abcdef.AKFFOLDER', 'Failed'), // evicted
        pod('0123456789abcdef.AKFFDONE', 'Succeeded'),
        pod(undefined, 'Pending'), // from before environments
      ]);

      expect(await orchestrator.podRevisions(fn)).toEqual(['0123456789abcdef.AKFFNEW', '0123456789abcdef.AKFFOLD', '']);
      expect(api.listed).toEqual([{ path: `/api/v1/namespaces/${ns}/pods`, selector: `ff.dev/function-id=${fn.id}` }]);
    });
  });

  describe("accountWorkloads: an account's Deployments, each with what one of its instances counts against its quota, for the room a cold start needs", () => {
    const overhead = { memory: '40Mi', cpu: '25m' };
    const listed = (over: Partial<typeof fn>, settingsUsed = settings()) => ({
      ...deploymentManifest(workload(over), ns, 'h', settingsUsed, 2),
      status: { readyReplicas: 2 },
    });

    it("lists the account's Deployments in its namespace, each instance's charge its template's resources with the overhead its pods show", async () => {
      const view = new HandView();
      view.others = [{ namespace: ns, name: 'p', workload: 'w', phase: 'Running', ready: true, stopping: false, seenAt: 0, overhead }];
      const driver = new KubernetesOrchestrator(settings(), api, { view });
      api.lists.set(`/apis/apps/v1/namespaces/${ns}/deployments`, [listed({ memory: 1024 }), listed({ id: 'f-2', memory: 128, version: 3 })]);

      const workloads = await driver.accountWorkloads(fn.accountId);

      expect(workloads.map(({ functionId, version, desired, ready, charge }) => ({ functionId, version, desired, ready, charge }))).toEqual([
        { functionId: fn.id, version: undefined, desired: 2, ready: 2, charge: podCharge(functionResources(1024, 0), overhead) },
        { functionId: 'f-2', version: 3, desired: 2, ready: 2, charge: podCharge(functionResources(128, 0), overhead) },
      ]);
      expect(api.listed).toEqual([{ path: `/apis/apps/v1/namespaces/${ns}/deployments`, selector: 'app.kubernetes.io/managed-by=ff-controller' }]);
    });

    it("counts a pod that started with more CPU at its size's, as it runs once its code has loaded; and no overhead without a pod that shows one", async () => {
      const starting = settings({ startCpu: { millicores: 1000, seconds: 10 } });
      api.lists.set(`/apis/apps/v1/namespaces/${ns}/deployments`, [listed({ memory: 128 }, starting)]);

      const [only] = await new KubernetesOrchestrator(starting, api).accountWorkloads(fn.accountId);

      expect(only.charge).toEqual({ ...podCharge(functionResources(128, 1000)), 'limits.cpu': 100 });
    });
  });

  describe("codeImagesByFunction: the image each function's pods mount, for the restore of lost images", () => {
    const IMAGE = 'registry.ff.internal/ff-code/123456789012@sha256:' + 'a'.repeat(64);
    const deployment = (namespace: string, functionId: string | undefined, volumes: unknown[]) => ({
      metadata: { name: 'fn-x', namespace, labels: { 'app.kubernetes.io/managed-by': 'ff-controller', ...(functionId ? { 'ff.dev/function-id': functionId } : {}) } },
      spec: { template: { spec: { volumes } } },
    });

    it("lists FF's Deployments in one call, and gives each function's code image; none for code mounted another way, or outside FF's namespaces", async () => {
      api.lists.set('/apis/apps/v1/deployments', [
        deployment('ff-t-aaaaaaaaaaaa', 'f-image', [{ name: 'tmp', emptyDir: {} }, { name: 'code', image: { reference: IMAGE, pullPolicy: 'IfNotPresent' } }]),
        // A function deployed before its code came as an image: its code ConfigMap until its next rollout.
        deployment('ff-t-aaaaaaaaaaaa', 'f-configmap', [{ name: 'code', configMap: { name: 'fn-f-configmap-code-1' } }]),
        deployment('default', 'f-copied', [{ name: 'code', image: { reference: IMAGE } }]),
        deployment('ff-t-aaaaaaaaaaaa', undefined, [{ name: 'code', image: { reference: IMAGE } }]),
      ]);

      const images = await orchestrator.codeImagesByFunction();

      expect(api.listed).toEqual([{ path: '/apis/apps/v1/deployments', selector: 'app.kubernetes.io/managed-by=ff-controller' }]);
      expect(Object.fromEntries(images)).toEqual({ 'f-image': IMAGE });
    });

    it("gives $LATEST's image, never a version's, whose Deployment is made of the registry's image at each first call", async () => {
      const VERSION_IMAGE = 'registry.ff.internal/ff-code/123456789012@sha256:' + 'b'.repeat(64);
      const labelled = (version: string, reference: string) => {
        const d = deployment('ff-t-aaaaaaaaaaaa', 'f-versions', [{ name: 'code', image: { reference } }]);
        return { ...d, metadata: { ...d.metadata, labels: { ...d.metadata.labels, 'ff.dev/version': version } } };
      };
      api.lists.set('/apis/apps/v1/deployments', [labelled('latest', IMAGE), labelled('3', VERSION_IMAGE)]);

      expect(Object.fromEntries(await orchestrator.codeImagesByFunction())).toEqual({ 'f-versions': IMAGE });
    });
  });

  describe('ping: whether the cluster answers, for the readiness probe', () => {
    it('asks the API server its version, within the time given', async () => {
      api.responses.push({ status: 200, headers: {}, body: '{"major":"1","minor":"31"}' });

      await orchestrator.ping(2000);

      expect(api.requests).toEqual([{ method: 'GET', path: '/version', options: { timeoutMs: 2000 } }]);
    });

    it('rejects with why when the API server refuses or does not answer', async () => {
      api.responses.push({ status: 401, headers: {}, body: 'Unauthorized' }, new Error('Kubernetes API request timed out after 2000 ms: GET /version'));

      await expect(orchestrator.ping(2000)).rejects.toThrow('the API server answered 401');
      await expect(orchestrator.ping(2000)).rejects.toThrow('timed out after 2000 ms');
    });
  });

  it('scales through the scale subresource and reports ready replicas', async () => {
    await orchestrator.scale(fn, 3.7);
    api.objects.set(deploymentPath, rolledOut(2));

    expect(api.scaled).toEqual([3]);
    await expect(orchestrator.readyInstances(fn)).resolves.toBe(2);
  });

  it('refuses a replica count that is not a number, rather than sending null (which means zero)', async () => {
    await expect(orchestrator.scale(fn, Number.NaN)).rejects.toThrow('Invalid replica count NaN');
    await expect(orchestrator.update(workload({ minInstances: undefined as unknown as number }), tenant())).rejects.toThrow(
      'Invalid minInstances undefined',
    );
    expect(api.scaled).toEqual([]);
    expect(api.applied.filter((a) => a.manifest.kind === 'Deployment')).toEqual([]);
  });

  it('reports the desired replicas, ready or starting, and 0 without a Deployment', async () => {
    await expect(orchestrator.desiredInstances(fn)).resolves.toBe(0);
    api.objects.set(deploymentPath, { ...rolledOut(3), status: { readyReplicas: 1 } });

    await expect(orchestrator.desiredInstances(fn)).resolves.toBe(3);
    await expect(orchestrator.readyInstances(fn)).resolves.toBe(1);
  });

  describe('loadErrorIn', () => {
    it("finds the runtime's last load error among other log lines, Node.js or Python", () => {
      const log = [
        'not JSON',
        '{"level":"error","msg":"function initialization failed","errorType":"Old","errorMessage":"earlier attempt"}',
        '{"time": "2026-10-17T03:00:00Z", "level": "error", "msg": "function initialization failed", "errorType": "Runtime.UserCodeSyntaxError", "errorMessage": "invalid syntax (function.py, line 2)"}',
        '{"level":"info","msg":"shutting down"}',
      ].join('\n');

      expect(loadErrorIn(log)).toMatchObject({ errorType: 'Runtime.UserCodeSyntaxError', message: 'invalid syntax (function.py, line 2)' });
    });

    it('finds nothing in a log without one', () => {
      expect(loadErrorIn('')).toBeUndefined();
      expect(loadErrorIn('{"level":"error","msg":"function error","errorType":"TypeError"}')).toBeUndefined();
    });
  });

  describe('isRolledOut', () => {
    it.each([
      ['complete', rolledOut(2), true],
      ['controller has not observed the new generation', { ...rolledOut(1), metadata: { name: 'd', generation: 2 } }, false],
      ['old replicas still terminating', { ...rolledOut(1), status: { observedGeneration: 1, replicas: 2, updatedReplicas: 1, availableReplicas: 1 } }, false],
      ['new replica not available yet', { ...rolledOut(1), status: { observedGeneration: 1, replicas: 1, updatedReplicas: 1, availableReplicas: 0 } }, false],
      ['scaled to zero', rolledOut(0), true],
    ])('%s → %s', (_label, deployment, expected) => {
      expect(isRolledOut(deployment as any)).toBe(expected);
    });
  });
});
