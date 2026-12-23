import { KubeResponse } from './kube-client';
import { WatchOptions, watch } from './kube-watch';
import { LABELS } from './naming';
import { WatchingApi, listAnswer, until, watchLine as line } from './test-fixtures';

interface Pod {
  metadata: { name: string; namespace: string; resourceVersion: string };
}

const pod = (name: string, version: string): Pod => ({ metadata: { name, namespace: 'ff-t-abc', resourceVersion: version } });
const change = (type: string, name: string, version: string) => line(type, pod(name, version));
const bookmark = (version: string) => line('BOOKMARK', { metadata: { name: '', resourceVersion: version } });
const listed = (version: string, ...names: string[]) => listAnswer(version, names.map((name) => pod(name, version)));

function start(api: WatchingApi, options: Partial<WatchOptions> = {}) {
  const seen: string[] = [];
  const restarts: Array<{ relist: boolean; reason: string; failed: boolean }> = [];
  let heard = 0;
  const controller = new AbortController();
  const done = watch<Pod>(
    api.asApi,
    { path: '/api/v1/pods', labelSelector: LABELS.functionId, retryMs: { first: 1, max: 4 }, ...options },
    {
      listed: (items) => seen.push(`listed ${items.map((item) => item.metadata.name).join(',')}`),
      changed: (type, object) => seen.push(`${type} ${object.metadata.name}`),
      heard: () => heard++,
      restarted: (relist, reason, failed) => restarts.push({ relist, reason, failed }),
    },
    controller.signal,
  );
  return {
    seen,
    restarts,
    heard: () => heard,
    stop: async () => {
      controller.abort();
      await done;
    },
  };
}

describe('watch', () => {
  it("lists the objects, then watches from the list's version, bookmarks asked for, and reads each change whole, one split across chunks too", async () => {
    const api = new WatchingApi(
      [listed('10', 'a')],
      [
        {
          play: (body) => {
            const added = change('ADDED', 'b', '11');
            body.push(added.slice(0, 20));
            body.push(added.slice(20) + change('MODIFIED', 'a', '12'));
          },
        },
      ],
    );
    const watching = start(api);

    await until(() => watching.seen.length === 3, 'three events');
    await watching.stop();

    expect(watching.seen).toEqual(['listed a', 'ADDED b', 'MODIFIED a']);
    expect(api.requests[0].path).toBe(`GET /api/v1/pods?labelSelector=${encodeURIComponent(LABELS.functionId)}`);
    expect(api.watches).toEqual([
      { watch: '1', allowWatchBookmarks: 'true', resourceVersion: '10', labelSelector: LABELS.functionId, timeoutSeconds: '300' },
    ]);
    // The list, the watch's answer, and its two changes.
    expect(watching.heard()).toBe(4);
    expect(watching.restarts).toEqual([]);
  });

  it("resumes from the last version read when Kubernetes ends the watch at its time, a bookmark's, without listing again or counting a failure", async () => {
    const api = new WatchingApi(
      [listed('10', 'a')],
      [
        {
          play: (body) => {
            body.push(change('ADDED', 'b', '11') + bookmark('15'));
            body.push(null);
          },
        },
      ],
    );
    const watching = start(api);

    await until(() => api.watches.length === 2, 'the second watch');
    await watching.stop();

    expect(api.watches.map((query) => query.resourceVersion)).toEqual(['10', '15']);
    expect(api.listings).toBe(1);
    expect(watching.seen).toEqual(['listed a', 'ADDED b']);
    expect(watching.restarts).toEqual([{ relist: false, reason: 'the watch reached its time', failed: false }]);
  });

  it('resumes from the last version read when the connection breaks, after a pause, a failure', async () => {
    const api = new WatchingApi(
      [listed('10')],
      [
        {
          play: (body) => {
            body.push(change('ADDED', 'b', '11'));
            setImmediate(() => body.destroy(new Error('socket hang up')));
          },
        },
      ],
    );
    const watching = start(api);

    await until(() => api.watches.length === 2, 'the second watch');
    await watching.stop();

    expect(api.watches.map((query) => query.resourceVersion)).toEqual(['10', '11']);
    expect(api.listings).toBe(1);
    expect(watching.restarts).toEqual([{ relist: false, reason: 'the watch of /api/v1/pods broke: socket hang up', failed: true }]);
  });

  it("lists again when Kubernetes says the version is gone, in a line or in the watch's status, what was known replaced", async () => {
    const gone = line('ERROR', { kind: 'Status', code: 410, reason: 'Expired', message: 'too old resource version: 10 (20)' });
    const api = new WatchingApi(
      [listed('10', 'a'), listed('30', 'c'), listed('40', 'c', 'd')],
      [{ play: (body) => body.push(gone) }, { status: 410 }],
    );
    const watching = start(api);

    await until(() => api.watches.length === 3, 'the third watch');
    await watching.stop();

    expect(watching.seen).toEqual(['listed a', 'listed c', 'listed c,d']);
    expect(api.watches.map((query) => query.resourceVersion)).toEqual(['10', '30', '40']);
    expect(watching.restarts).toEqual([
      { relist: true, reason: 'too old resource version: 10 (20)', failed: false },
      { relist: true, reason: 'version 30 is gone', failed: false },
    ]);
  });

  it('tries a failed list again after a pause that doubles at each failure in a row, up to its most', async () => {
    const failed: KubeResponse = { status: 500, headers: {}, body: '' };
    const api = new WatchingApi([failed, failed, failed, failed, listed('10')]);
    const watching = start(api, { retryMs: { first: 10, max: 20 } });

    await until(() => api.watches.length === 1, 'the watch');
    await watching.stop();

    const lists = api.requests.filter((request) => request.path.startsWith('GET '));
    const pauses = lists.slice(1).map((request, i) => request.at - lists[i].at);
    // A timer fires its time or later; a millisecond's leeway for the clock's own rounding.
    expect(pauses).toHaveLength(4);
    expect(pauses[0]).toBeGreaterThanOrEqual(9);
    expect(pauses[1]).toBeGreaterThanOrEqual(19);
    expect(pauses[2]).toBeGreaterThanOrEqual(19);
    expect(pauses[3]).toBeGreaterThanOrEqual(19);
    expect(watching.restarts.map((restart) => [restart.reason, restart.failed])).toEqual(Array(4).fill(['listing /api/v1/pods answered 500', true]));
  });

  it('takes an error line other than a 410 for a failure, and resumes from the version it had', async () => {
    const api = new WatchingApi([listed('10')], [{ play: (body) => body.push(line('ERROR', { code: 500, message: 'etcd is unhappy' })) }]);
    const watching = start(api);

    await until(() => api.watches.length === 2, 'the second watch');
    await watching.stop();

    expect(api.watches.map((query) => query.resourceVersion)).toEqual(['10', '10']);
    expect(watching.restarts).toEqual([{ relist: false, reason: 'the watch of /api/v1/pods failed: etcd is unhappy', failed: true }]);
  });

  it('takes a watch Kubernetes refuses for a failure, said as Kubernetes said it, and tries it again from the same version', async () => {
    const api = new WatchingApi([listAnswer('10', [])], [{ status: 403 }]);
    const watching = start(api);

    await until(() => api.watches.length === 2, 'the second watch');
    await watching.stop();

    expect(api.bodies[0].destroyed).toBe(true);
    expect(api.watches.map((query) => query.resourceVersion)).toEqual(['10', '10']);
    expect(watching.restarts).toEqual([{ relist: false, reason: 'watching /api/v1/pods answered 403', failed: true }]);
  });

  it('drops a connection that says nothing past its limit, and resumes where it was', async () => {
    const api = new WatchingApi([listed('10')]);
    const watching = start(api, { silenceMs: 30 });

    await until(() => api.watches.length === 2, 'the second watch');
    await watching.stop();

    expect(api.bodies[0].destroyed).toBe(true);
    expect(api.watches.map((query) => query.resourceVersion)).toEqual(['10', '10']);
    expect(watching.restarts[0]).toEqual({ relist: false, reason: 'the watch of /api/v1/pods said nothing for 30 ms', failed: true });
  });

  it('ends when told to, its connection closed, with no restart', async () => {
    const api = new WatchingApi([listed('10')]);
    const watching = start(api);

    await until(() => api.watches.length === 1, 'the watch');
    await watching.stop();

    expect(api.bodies[0].destroyed).toBe(true);
    expect(api.watches).toHaveLength(1);
    expect(watching.restarts).toEqual([]);
  });
});
