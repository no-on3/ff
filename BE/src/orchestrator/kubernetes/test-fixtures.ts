// Shared fixtures for the Kubernetes driver specs (not part of the build output's runtime paths).
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { EventFormat, Runtime } from '../../functions/entities/function.entity';
import { FunctionWorkload, TenantLimits } from '../orchestrator.types';
import { KubeApi, KubeClient, KubeResponse } from './kube-client';
import { KubernetesSettings } from './kubernetes.settings';

export const settings = (overrides: Partial<KubernetesSettings> = {}): KubernetesSettings => ({
  apiUrl: 'http://127.0.0.1:1',
  tokenFile: '',
  caFile: '',
  invokeMode: 'proxy',
  namespacePrefix: 'ff-t-',
  runtimeImages: { nodejs: 'ff-runtime-nodejs:24-v4', python: 'ff-runtime-python:3.13-v4' },
  imagePullPolicy: 'IfNotPresent',
  runtimeClass: '',
  readyTimeoutSeconds: 5,
  earlyCall: true,
  startCpu: { millicores: 0, seconds: 10 },
  egressInternet: true,
  ingressAllowCidrs: [],
  logStoreDeleteKeyFile: '/nonexistent/victoria-logs-delete-key',
  platformEgress: [],
  dataDbCa: '',
  ...overrides,
});

/** The development cluster's files: its API server's CA and the backend's token, which hack/k8s/env.sh writes. */
export const DEV_KUBE_DIR = path.resolve(__dirname, '../../../../hack/.kube');

/**
 * The L3 suites' driver settings against the development cluster (hack/k8s/test-it.sh): its API server, the backend's
 * least-privilege token, calls through the API server's proxy; and a client of the same.
 */
export function devCluster(overrides: Partial<KubernetesSettings> = {}): { settings: KubernetesSettings; client: KubeClient } {
  const s = settings({
    apiUrl: process.env.K8S_API_URL ?? 'https://127.0.0.1:6550',
    tokenFile: process.env.K8S_TOKEN_FILE ?? path.join(DEV_KUBE_DIR, 'ff-controller.token'),
    caFile: process.env.K8S_CA_FILE ?? path.join(DEV_KUBE_DIR, 'ca.crt'),
    invokeMode: 'proxy',
    readyTimeoutSeconds: 90,
    ingressAllowCidrs: (process.env.K8S_INGRESS_ALLOW_CIDRS ?? '').split(',').filter(Boolean),
    ...overrides,
  });
  return { settings: s, client: new KubeClient({ server: s.apiUrl, tokenFile: s.tokenFile, caFile: s.caFile }) };
}

/** An account's limits as the default plan sets them, internet egress off unless given. */
export const tenant = (quota: Partial<TenantLimits['quota']> = {}, internetEgress = false): TenantLimits => ({
  quota: { pods: 20, cpu: '8', memory: '8Gi', ...quota },
  internetEgress,
});

/** The image a workload's code comes as, inline code's too (ADR 0003). */
export const CODE_IMAGE = 'ff-dev-registry:5000/ff-code/123456789012@sha256:' + 'c'.repeat(64);

export const workload = (overrides: Partial<FunctionWorkload> = {}): FunctionWorkload => ({
  id: '3f9c2a1e-8b7d-4c6a-9e5f-1a2b3c4d5e6f',
  name: 'hello',
  accountId: '123456789012',
  runtime: Runtime.NODEJS,
  code: 'export const handler = async () => 1;',
  handler: 'function.handler',
  memory: 512,
  timeout: 10,
  minInstances: 0,
  maxInstances: 3,
  eventFormat: EventFormat.LAMBDA,
  codeImage: CODE_IMAGE,
  ...overrides,
});

/** One line of a watch, as Kubernetes sends it. */
export const watchLine = (type: string, object: object) => `${JSON.stringify({ type, object })}\n`;

/** A list's answer: its objects, and the version a watch resumes from. */
export const listAnswer = (version: string, items: object[]): KubeResponse => ({
  status: 200,
  headers: {},
  body: JSON.stringify({ metadata: { resourceVersion: version }, items }),
});

/** A connection the stand-in gives a watch: its status, and what Kubernetes sends on it; one that sends nothing stays open. */
export interface WatchConnection {
  status?: number;
  play?(body: Readable): void;
}

/**
 * The API server, as far as a watch goes: each list answered from `lists`, the last one again once they run out, and
 * each watch from `connections`, then by a connection that stays open and silent until it is closed. `send` writes
 * to the watch open last, for a test that plays its lines as it goes.
 */
export class WatchingApi implements Pick<KubeApi, 'request' | 'stream'> {
  requests: Array<{ path: string; at: number }> = [];
  bodies: Readable[] = [];
  constructor(
    private readonly lists: KubeResponse[],
    private readonly connections: WatchConnection[] = [],
  ) {}

  request(method: string, path: string): Promise<KubeResponse> {
    this.requests.push({ path: `${method} ${path}`, at: Date.now() });
    return Promise.resolve(this.lists.length > 1 ? this.lists.shift()! : this.lists[0]);
  }

  stream(path: string, signal: AbortSignal): Promise<{ status: number; body: Readable }> {
    this.requests.push({ path: `WATCH ${path}`, at: Date.now() });
    const connection = this.connections.shift() ?? {};
    const body = new Readable({ read() {} });
    this.bodies.push(body);
    // As node's own request does when its signal ends it.
    signal.addEventListener('abort', () => body.destroy(new Error('The operation was aborted')), { once: true });
    setImmediate(() => connection.play?.(body));
    return Promise.resolve({ status: connection.status ?? 200, body });
  }

  send(...lines: string[]): void {
    this.bodies[this.bodies.length - 1].push(lines.join(''));
  }

  /** The watches' queries, each as a map of its parameters. */
  get watches(): Array<Record<string, string>> {
    return this.requests
      .filter((request) => request.path.startsWith('WATCH '))
      .map((request) => Object.fromEntries(new URLSearchParams(request.path.split('?')[1])));
  }

  get listings(): number {
    return this.requests.filter((request) => request.path.startsWith('GET ')).length;
  }

  get asApi(): KubeApi {
    return this as unknown as KubeApi;
  }
}

/** Waits for `check` to hold, a few milliseconds at a time, for two seconds at most. */
export async function until(check: () => boolean, what: string, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`still waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}
