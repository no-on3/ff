/**
 * Minimal Kubernetes API client: just what the FF driver needs. Authenticates
 * with a ServiceAccount bearer token (re-read periodically, because projected
 * tokens rotate) and verifies the API server with its CA. Zero dependencies.
 * Plain http:// servers are accepted for tests only.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import type { Readable } from 'node:stream';

export const FIELD_MANAGER = 'ff-controller';
/**
 * Who owns the fields mergePatch sets, a name of its own: they stay when FIELD_MANAGER's applies leave them out, as a
 * server-side apply removes only fields its own manager set.
 */
export const PATCH_MANAGER = 'ff-versions';

export interface KubeClientOptions {
  server: string;
  token?: string;
  tokenFile?: string;
  ca?: string;
  caFile?: string;
  /** How long a token read from tokenFile is reused. */
  tokenTtlMs?: number;
  requestTimeoutMs?: number;
}

export interface KubeResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface RequestOptions {
  body?: string;
  contentType?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/** A non-2xx answer from the API server, parsed from its Status object when possible. */
export class KubeApiError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = 'KubeApiError';
  }
}

/**
 * Kubernetes refused a write made on an object's version that is no longer its own: the object changed since it was read
 * (409 Conflict, "the object has been modified").
 */
export const isConflict = (error: unknown): boolean => error instanceof KubeApiError && error.status === 409;

/** No answer within the request's timeout: the request was abandoned. */
export class KubeRequestTimeoutError extends Error {
  constructor(
    readonly timeoutMs: number,
    method: string,
    path: string,
  ) {
    super(`Kubernetes API request timed out after ${timeoutMs} ms: ${method} ${path}`);
    this.name = 'KubeRequestTimeoutError';
  }
}

/** The surface the orchestrator depends on (lets tests substitute a fake). */
export interface KubeApi {
  request(method: string, path: string, options?: RequestOptions): Promise<KubeResponse>;
  apply<T>(path: string, manifest: object): Promise<T>;
  get<T>(path: string): Promise<T | null>;
  delete(path: string): Promise<boolean>;
  deleteCollection(path: string, labelSelector: string): Promise<void>;
  /**
   * The Deployment's count, through its scale subresource. Given the version of the Deployment it was read at, the write
   * is refused (`isConflict`) when the Deployment has changed since.
   */
  scaleDeployment(namespace: string, name: string, replicas: number, resourceVersion?: string): Promise<void>;
  /** A JSON merge patch of the fields given, under a field manager of its own, so that server-side applies keep them. */
  mergePatch(path: string, patch: object): Promise<void>;
  /** A pod's container's CPU limit set in place, through the pod's resize subresource, without a restart. */
  resizeCpu(namespace: string, pod: string, container: string, limit: string): Promise<void>;
  list<T>(path: string, labelSelector: string): Promise<T[]>;
  /** A GET whose answer is read as it comes, for as long as it lasts: no timeout, but `signal` ends it. */
  stream(path: string, signal: AbortSignal): Promise<{ status: number; body: Readable }>;
}

export const paths = {
  namespace: (name: string) => `/api/v1/namespaces/${name}`,
  core: (ns: string, plural: string, name?: string) => `/api/v1/namespaces/${ns}/${plural}${name ? `/${name}` : ''}`,
  apps: (ns: string, plural: string, name?: string) => `/apis/apps/v1/namespaces/${ns}/${plural}${name ? `/${name}` : ''}`,
  /** Every namespace's objects of one kind, for a single list call. */
  allApps: (plural: string) => `/apis/apps/v1/${plural}`,
  networking: (ns: string, plural: string, name?: string) =>
    `/apis/networking.k8s.io/v1/namespaces/${ns}/${plural}${name ? `/${name}` : ''}`,
  serviceProxy: (ns: string, service: string, port: string, path: string) =>
    `/api/v1/namespaces/${ns}/services/${service}:${port}/proxy${path}`,
  podProxy: (ns: string, pod: string, port: number, path: string) => `/api/v1/namespaces/${ns}/pods/${pod}:${port}/proxy${path}`,
};

function toApiError(res: KubeResponse): KubeApiError {
  try {
    const status = JSON.parse(res.body) as { kind?: unknown; reason?: unknown; message?: unknown } | null;
    if (status?.kind === 'Status') {
      const text = (value: unknown, fallback: string) => (typeof value === 'string' ? value : fallback);
      return new KubeApiError(res.status, text(status.reason, ''), text(status.message, res.body));
    }
  } catch {
    // not JSON
  }
  return new KubeApiError(res.status, '', res.body.slice(0, 500) || `HTTP ${res.status}`);
}

export class KubeClient implements KubeApi {
  private readonly url: URL;
  private readonly agent?: https.Agent;
  private cachedToken?: { value: string; readAt: number };

  constructor(private readonly options: KubeClientOptions) {
    this.url = new URL(options.server);
    if (this.url.protocol === 'https:') {
      const ca = options.ca ?? (options.caFile ? fs.readFileSync(options.caFile, 'utf8') : undefined);
      this.agent = new https.Agent({ ca, keepAlive: true, maxSockets: 16 });
    } else if (this.url.protocol !== 'http:') {
      throw new Error(`Unsupported Kubernetes API URL "${options.server}"`);
    }
  }

  private token(): string | undefined {
    if (this.options.token) return this.options.token;
    if (!this.options.tokenFile) return undefined;
    const now = Date.now();
    const ttl = this.options.tokenTtlMs ?? 60_000;
    if (!this.cachedToken || now - this.cachedToken.readAt >= ttl) {
      this.cachedToken = { value: fs.readFileSync(this.options.tokenFile, 'utf8').trim(), readAt: now };
    }
    return this.cachedToken.value;
  }

  request(method: string, path: string, options: RequestOptions = {}): Promise<KubeResponse> {
    const transport = this.url.protocol === 'https:' ? https : http;
    const headers: Record<string, string | number> = { accept: 'application/json', ...options.headers };
    const token = this.token();
    if (token) headers.authorization = `Bearer ${token}`;
    if (options.body !== undefined) {
      headers['content-type'] = options.contentType ?? 'application/json';
      headers['content-length'] = Buffer.byteLength(options.body);
    }
    const timeoutMs = options.timeoutMs ?? this.options.requestTimeoutMs ?? 15_000;
    return new Promise((resolve, reject) => {
      const req = transport.request(
        {
          protocol: this.url.protocol,
          hostname: this.url.hostname,
          port: this.url.port,
          method,
          path: this.url.pathname.replace(/\/$/, '') + path,
          headers,
          agent: this.agent,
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
      req.setTimeout(timeoutMs, () => req.destroy(new KubeRequestTimeoutError(timeoutMs, method, path)));
      req.on('error', reject);
      if (options.body !== undefined) req.write(options.body);
      req.end();
    });
  }

  stream(path: string, signal: AbortSignal): Promise<{ status: number; body: Readable }> {
    const transport = this.url.protocol === 'https:' ? https : http;
    const headers: Record<string, string> = {};
    const token = this.token();
    if (token) headers.authorization = `Bearer ${token}`;
    return new Promise((resolve, reject) => {
      const req = transport.request(
        {
          protocol: this.url.protocol,
          hostname: this.url.hostname,
          port: this.url.port,
          method: 'GET',
          path: this.url.pathname.replace(/\/$/, '') + path,
          headers,
          agent: this.agent,
          signal,
        },
        (res) => resolve({ status: res.statusCode ?? 0, body: res }),
      );
      req.on('error', reject);
      req.end();
    });
  }

  private async json<T>(method: string, path: string, options?: RequestOptions, notFoundIsNull = false): Promise<T | null> {
    const res = await this.request(method, path, options);
    if (res.status === 404 && notFoundIsNull) return null;
    if (res.status < 200 || res.status >= 300) throw toApiError(res);
    return res.body ? (JSON.parse(res.body) as T) : null;
  }

  /** Server-side apply: create or update, idempotent, FF owns the fields it sets. */
  async apply<T>(path: string, manifest: object): Promise<T> {
    const result = await this.json<T>('PATCH', `${path}?fieldManager=${FIELD_MANAGER}&force=true`, {
      body: JSON.stringify(manifest),
      contentType: 'application/apply-patch+yaml',
    });
    return result as T;
  }

  get<T>(path: string): Promise<T | null> {
    return this.json<T>('GET', path, undefined, true);
  }

  /** Returns false if the object did not exist. */
  async delete(path: string): Promise<boolean> {
    return (await this.json('DELETE', `${path}?propagationPolicy=Background`, undefined, true)) !== null;
  }

  async deleteCollection(path: string, labelSelector: string): Promise<void> {
    await this.json('DELETE', `${path}?labelSelector=${encodeURIComponent(labelSelector)}`);
  }

  async scaleDeployment(namespace: string, name: string, replicas: number, resourceVersion?: string): Promise<void> {
    // The scale subresource carries its Deployment's version, which Kubernetes checks when the write names it.
    const metadata = resourceVersion === undefined ? {} : { metadata: { resourceVersion } };
    await this.json('PATCH', `${paths.apps(namespace, 'deployments', name)}/scale?fieldManager=ff-scaler`, {
      body: JSON.stringify({ ...metadata, spec: { replicas } }),
      contentType: 'application/merge-patch+json',
    });
  }

  async mergePatch(path: string, patch: object): Promise<void> {
    await this.json('PATCH', `${path}?fieldManager=${PATCH_MANAGER}`, { body: JSON.stringify(patch), contentType: 'application/merge-patch+json' });
  }

  async resizeCpu(namespace: string, pod: string, container: string, limit: string): Promise<void> {
    // A strategic merge patch merges containers by name, where a JSON merge patch would replace the list.
    await this.json('PATCH', `${paths.core(namespace, 'pods', pod)}/resize?fieldManager=ff-start-cpu`, {
      body: JSON.stringify({ spec: { containers: [{ name: container, resources: { limits: { cpu: limit } } }] } }),
      contentType: 'application/strategic-merge-patch+json',
    });
  }

  async list<T>(path: string, labelSelector: string): Promise<T[]> {
    const list = await this.json<{ items?: T[] }>('GET', `${path}?labelSelector=${encodeURIComponent(labelSelector)}`);
    return list?.items ?? [];
  }
}
