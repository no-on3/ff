import * as fs from 'node:fs';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { KubeApiError, KubeClient, KubeRequestTimeoutError, isConflict } from './kube-client';

interface Captured {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** A local fake API server: records requests, answers with the handler's reply. */
async function fakeApiServer(reply: (req: Captured) => { status: number; body?: unknown; delayMs?: number }) {
  const captured: Captured[] = [];
  const pendingReplies = new Set<NodeJS.Timeout>();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const request = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body };
      captured.push(request);
      const { status, body: out, delayMs } = reply(request);
      const timer = setTimeout(() => {
        pendingReplies.delete(timer);
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(out === undefined ? '' : JSON.stringify(out));
      }, delayMs ?? 0);
      pendingReplies.add(timer);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    captured,
    // Delayed replies the client gave up on must not outlive the test.
    close: () => {
      pendingReplies.forEach(clearTimeout);
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('KubeClient', () => {
  let tmp: string;
  let tokenFile: string;
  const servers: Array<{ close: () => Promise<void> }> = [];

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-kube-client-'));
    tokenFile = path.join(tmp, 'token');
    fs.writeFileSync(tokenFile, 'token-one\n');
  });

  afterEach(async () => {
    while (servers.length) await servers.pop()!.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function setup(reply: Parameters<typeof fakeApiServer>[0], options: Partial<ConstructorParameters<typeof KubeClient>[0]> = {}) {
    const server = await fakeApiServer(reply);
    servers.push(server);
    return { server, client: new KubeClient({ server: server.url, tokenFile, ...options }) };
  }

  it('applies objects with server-side apply as the ff-controller field manager', async () => {
    const { server, client } = await setup(() => ({ status: 200, body: { kind: 'ConfigMap' } }));

    await client.apply('/api/v1/namespaces/ff-t-a/configmaps/c', { kind: 'ConfigMap', data: { a: 'b' } });

    const [req] = server.captured;
    expect(req.method).toBe('PATCH');
    expect(req.url).toBe('/api/v1/namespaces/ff-t-a/configmaps/c?fieldManager=ff-controller&force=true');
    expect(req.headers['content-type']).toBe('application/apply-patch+yaml');
    expect(req.headers.authorization).toBe('Bearer token-one');
    expect(JSON.parse(req.body)).toEqual({ kind: 'ConfigMap', data: { a: 'b' } });
  });

  it('returns null for missing objects and the parsed object otherwise', async () => {
    const { client } = await setup((req) =>
      req.url.endsWith('/missing') ? { status: 404, body: { kind: 'Status', reason: 'NotFound' } } : { status: 200, body: { ok: 1 } },
    );

    await expect(client.get('/x/missing')).resolves.toBeNull();
    await expect(client.get('/x/present')).resolves.toEqual({ ok: 1 });
  });

  it('turns Status errors into KubeApiError with status, reason and message', async () => {
    const { client } = await setup(() => ({
      status: 403,
      body: { kind: 'Status', reason: 'Forbidden', message: 'ff-controller may only manage ff-t-* namespaces' },
    }));

    const error = await client.get('/x').catch((err) => err);

    expect(error).toBeInstanceOf(KubeApiError);
    expect(error).toMatchObject({ status: 403, reason: 'Forbidden', message: 'ff-controller may only manage ff-t-* namespaces' });
  });

  it('deletes with background propagation and reports whether the object existed', async () => {
    const { server, client } = await setup((req) => (req.url.includes('/gone') ? { status: 404 } : { status: 200, body: { kind: 'Status' } }));

    await expect(client.delete('/x/present')).resolves.toBe(true);
    await expect(client.delete('/x/gone')).resolves.toBe(false);
    expect(server.captured[0].url).toBe('/x/present?propagationPolicy=Background');
  });

  it('deletes collections and lists by label selector', async () => {
    const { server, client } = await setup((req) => (req.method === 'GET' ? { status: 200, body: { items: [{ a: 1 }] } } : { status: 200, body: {} }));

    await client.deleteCollection('/api/v1/namespaces/n/configmaps', 'ff.dev/function-id=abc');
    const items = await client.list('/api/v1/namespaces/n/pods', 'ff.dev/function-id=abc');

    expect(server.captured[0]).toMatchObject({ method: 'DELETE', url: '/api/v1/namespaces/n/configmaps?labelSelector=ff.dev%2Ffunction-id%3Dabc' });
    expect(items).toEqual([{ a: 1 }]);
  });

  it('scales through the deployment scale subresource with a merge patch', async () => {
    const { server, client } = await setup(() => ({ status: 200, body: {} }));

    await client.scaleDeployment('ff-t-a', 'fn-1', 3);

    expect(server.captured[0]).toMatchObject({
      method: 'PATCH',
      url: '/apis/apps/v1/namespaces/ff-t-a/deployments/fn-1/scale?fieldManager=ff-scaler',
      body: JSON.stringify({ spec: { replicas: 3 } }),
    });
    expect(server.captured[0].headers['content-type']).toBe('application/merge-patch+json');
  });

  it("resizes a pod's container's CPU limit through its resize subresource, with a strategic merge patch that merges containers by name", async () => {
    const { server, client } = await setup(() => ({ status: 200, body: {} }));

    await client.resizeCpu('ff-t-a', 'fn-1-abc', 'function', '100m');

    expect(server.captured[0]).toMatchObject({
      method: 'PATCH',
      url: '/api/v1/namespaces/ff-t-a/pods/fn-1-abc/resize?fieldManager=ff-start-cpu',
      body: JSON.stringify({ spec: { containers: [{ name: 'function', resources: { limits: { cpu: '100m' } } }] } }),
    });
    expect(server.captured[0].headers['content-type']).toBe('application/strategic-merge-patch+json');
  });

  it("scales on the Deployment's version when given one, a refusal of that version told as a conflict, other refusals not", async () => {
    const refusal = (code: number, reason: string, message: string) => ({ status: code, body: { kind: 'Status', status: 'Failure', reason, message, code } });
    const answers = [
      { status: 200, body: {} },
      refusal(409, 'Conflict', 'Operation cannot be fulfilled on deployments.apps "fn-1": the object has been modified; please apply your changes to the latest version and try again'),
      refusal(422, 'Invalid', 'the server rejected our request due to an error in our request'),
    ];
    const { server, client } = await setup(() => answers.shift()!);

    await client.scaleDeployment('ff-t-a', 'fn-1', 1, '41');
    const conflicted = await client.scaleDeployment('ff-t-a', 'fn-1', 1, '41').catch((error: unknown) => error);
    const invalid = await client.scaleDeployment('ff-t-a', 'fn-1', 1, '41').catch((error: unknown) => error);

    expect(server.captured[0].body).toBe(JSON.stringify({ metadata: { resourceVersion: '41' }, spec: { replicas: 1 } }));
    expect(conflicted).toBeInstanceOf(KubeApiError);
    expect(conflicted).toMatchObject({ status: 409, reason: 'Conflict' });
    expect(isConflict(conflicted)).toBe(true);
    expect(isConflict(invalid)).toBe(false);
    expect(isConflict(new Error('connection reset'))).toBe(false);
  });

  it('re-reads the token file after its TTL, so rotated ServiceAccount tokens are picked up', async () => {
    const { server, client } = await setup(() => ({ status: 200, body: {} }), { tokenTtlMs: 0 });

    await client.get('/a');
    fs.writeFileSync(tokenFile, 'token-two\n');
    await client.get('/b');

    expect(server.captured.map((r) => r.headers.authorization)).toEqual(['Bearer token-one', 'Bearer token-two']);
  });

  it('fails requests that exceed their timeout with KubeRequestTimeoutError, so callers can tell a timeout apart', async () => {
    const { client } = await setup(() => ({ status: 200, body: {}, delayMs: 2000 }));

    const error = await client.request('POST', '/slow', { timeoutMs: 100 }).catch((err) => err);

    expect(error).toBeInstanceOf(KubeRequestTimeoutError);
    expect(error).toMatchObject({ timeoutMs: 100, message: 'Kubernetes API request timed out after 100 ms: POST /slow' });
  });

  it('does not report other failures as timeouts', async () => {
    const { server } = await setup(() => ({ status: 200 }));
    const url = server.url;
    await server.close(); // nothing listens there any more

    const error = await new KubeClient({ server: url, token: 't' }).request('GET', '/x').catch((err) => err);

    expect(error).toMatchObject({ code: 'ECONNREFUSED' });
    expect(error).not.toBeInstanceOf(KubeRequestTimeoutError);
  });

  it('streams an answer as it comes, with its token and no timeout, until the signal aborts it (P-43)', async () => {
    let closed!: () => void;
    const requestClosed = new Promise<void>((resolve) => (closed = resolve));
    const seen: http.IncomingHttpHeaders[] = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write('a\n');
      setTimeout(() => res.write('b\n'), 50); // later, on the same answer, which stays open
      req.on('close', closed);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push({ close: () => (server.closeAllConnections(), new Promise<void>((resolve) => server.close(() => resolve()))) });
    const client = new KubeClient({ server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, tokenFile, requestTimeoutMs: 20 });
    const abort = new AbortController();

    const { status, body } = await client.stream('/api/v1/namespaces/n/services/s:1/proxy/tail', abort.signal);
    body.setEncoding('utf8');
    body.on('error', () => undefined); // the abort's
    // Both chunks, the second 50 ms in: past requestTimeoutMs, which a stream doesn't have.
    const text = await new Promise<string>((resolve) => {
      let got = '';
      body.on('data', (chunk: string) => (got += chunk) === 'a\nb\n' && resolve(got));
    });
    const bodyClosed = new Promise((resolve) => body.on('close', resolve));
    abort.abort();
    await Promise.all([requestClosed, bodyClosed]);

    expect([status, text]).toEqual([200, 'a\nb\n']);
    expect(seen[0].authorization).toBe('Bearer token-one');
  });

  it('rejects unsupported URL schemes', () => {
    expect(() => new KubeClient({ server: 'ftp://example' })).toThrow('Unsupported Kubernetes API URL');
  });
});
