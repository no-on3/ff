import { KubeApi } from './kube-client';

/** What a watch says of an object: made, changed, gone. */
export type WatchEventType = 'ADDED' | 'MODIFIED' | 'DELETED';

export interface Watched {
  metadata: { name: string; namespace?: string; resourceVersion?: string };
}

export interface WatchHandlers<T extends Watched> {
  /** Every object there is, at the watch's start and each time it lists again: what was known before is replaced. */
  listed(items: T[]): void;
  changed(type: WatchEventType, object: T): void;
  /**
   * Kubernetes was heard: a list, a watch it accepted, a change or a bookmark, each of which says the objects are as
   * current as Kubernetes.
   */
  heard?(): void;
  /**
   * The watch stopped and starts again: listing anew when `relist`, else resuming from the last version it read. A
   * watch that reached its time resumes too, and is not counted as a failure.
   */
  restarted?(relist: boolean, reason: string, failed: boolean): void;
}

export interface WatchOptions {
  /** A collection's path, as /api/v1/pods for every namespace's pods. */
  path: string;
  labelSelector: string;
  /** How long Kubernetes keeps one watch open before it ends it, and the watch resumes: 300 s by default. */
  timeoutSeconds?: number;
  /**
   * How long a watch may say nothing, bookmarks included, before its connection is taken for dead and dropped: by
   * default a minute more than its time, since Kubernetes ends a watch at its time.
   */
  silenceMs?: number;
  /** The pause before a failed watch is tried again: the first, doubling up to the last. */
  retryMs?: { first: number; max: number };
}

/** Kubernetes says the version a watch resumed from is gone (410): the objects are listed again. */
class Expired extends Error {}

/** Kubernetes answered, and said no: as it said it, not as a broken connection. */
class Refused extends Error {}

interface ListAnswer<T> {
  metadata?: { resourceVersion?: string };
  items?: T[];
}

interface WatchLine<T> {
  type: WatchEventType | 'BOOKMARK' | 'ERROR';
  object: T & { code?: number; reason?: string; message?: string };
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const duration = (ms: number) => (ms < 1_000 ? `${ms} ms` : `${Math.round(ms / 1_000)} s`);

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });

const query = (parameters: Record<string, string | undefined>) =>
  Object.entries(parameters)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join('&');

/**
 * Follows a collection for as long as `signal` lasts: a list, then its changes as Kubernetes sends them. Each watch
 * resumes from the last version read when Kubernetes ends it or its connection breaks, and lists again when
 * Kubernetes says that version is gone. A failure pauses before the next try, a little longer each time it fails
 * again, and never ends the watch: only `signal` does, and the promise then resolves.
 */
export async function watch<T extends Watched>(api: KubeApi, options: WatchOptions, handlers: WatchHandlers<T>, signal: AbortSignal): Promise<void> {
  const retry = options.retryMs ?? { first: 200, max: 5_000 };
  const timeoutSeconds = options.timeoutSeconds ?? 300;
  let pause = retry.first;
  const state: Follow<T> = {
    api,
    path: options.path,
    labelSelector: options.labelSelector,
    timeoutSeconds,
    silenceMs: options.silenceMs ?? (timeoutSeconds + 60) * 1000,
    handlers,
    heard: () => {
      pause = retry.first;
      handlers.heard?.();
    },
  };
  while (!signal.aborted) {
    try {
      if (state.version === undefined) state.version = await list(state);
      await follow(state, signal);
      if (!signal.aborted) handlers.restarted?.(false, 'the watch reached its time', false);
    } catch (error) {
      if (signal.aborted) break;
      const relist = error instanceof Expired;
      if (relist) state.version = undefined;
      handlers.restarted?.(relist, message(error), !relist);
      if (!relist) {
        await sleep(pause, signal);
        pause = Math.min(2 * pause, retry.max);
      }
    }
  }
}

interface Follow<T extends Watched> {
  api: KubeApi;
  path: string;
  labelSelector: string;
  timeoutSeconds: number;
  silenceMs: number;
  handlers: WatchHandlers<T>;
  heard(): void;
  /** The last version read, which the next watch resumes from; none before the first list, or after a 410. */
  version?: string;
}

async function list<T extends Watched>(state: Follow<T>): Promise<string> {
  const res = await state.api.request('GET', `${state.path}?${query({ labelSelector: state.labelSelector })}`);
  if (res.status !== 200) throw new Error(`listing ${state.path} answered ${res.status}`);
  const answer = JSON.parse(res.body) as ListAnswer<T>;
  const version = answer.metadata?.resourceVersion;
  if (!version) throw new Error(`listing ${state.path} gave no resourceVersion`);
  state.handlers.listed(answer.items ?? []);
  state.heard();
  return version;
}

/** One watch, until Kubernetes ends it, its connection breaks or it says nothing for too long. */
async function follow<T extends Watched>(state: Follow<T>, signal: AbortSignal): Promise<void> {
  const path = `${state.path}?${query({
    watch: '1',
    allowWatchBookmarks: 'true',
    resourceVersion: state.version,
    labelSelector: state.labelSelector,
    timeoutSeconds: String(state.timeoutSeconds),
  })}`;
  // The connection's own end: when the caller stops, or when Kubernetes has been silent too long.
  const connection = new AbortController();
  const stop = () => connection.abort();
  signal.addEventListener('abort', stop, { once: true });
  let silent = false;
  let timer: NodeJS.Timeout | undefined;
  const listen = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      silent = true;
      connection.abort();
    }, state.silenceMs);
  };
  listen();
  try {
    const { status, body } = await state.api.stream(path, connection.signal);
    try {
      if (status === 410) throw new Expired(`version ${state.version} is gone`);
      if (status !== 200) throw new Refused(`watching ${state.path} answered ${status}`);
      // A watch resumed from a version sends every change after it: from its answer on, the objects are current.
      state.heard();
      let rest = '';
      body.setEncoding('utf8');
      for await (const chunk of body as AsyncIterable<string>) {
        const lines = (rest + chunk).split('\n');
        rest = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim() === '') continue;
          listen();
          read(state, JSON.parse(line) as WatchLine<T>);
        }
      }
      if (silent) throw new Error('silent');
    } finally {
      body.destroy();
    }
  } catch (error) {
    if (silent) throw new Error(`the watch of ${state.path} said nothing for ${duration(state.silenceMs)}`, { cause: error });
    if (error instanceof Expired || error instanceof Refused || signal.aborted) throw error;
    throw new Error(`the watch of ${state.path} broke: ${message(error)}`, { cause: error });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

function read<T extends Watched>(state: Follow<T>, event: WatchLine<T>): void {
  if (event.type === 'ERROR') {
    if (event.object.code === 410) throw new Expired(event.object.message ?? `version ${state.version} is gone`);
    throw new Refused(`the watch of ${state.path} failed: ${event.object.message ?? event.object.reason ?? 'no reason given'}`);
  }
  state.version = event.object.metadata.resourceVersion ?? state.version;
  if (event.type !== 'BOOKMARK') state.handlers.changed(event.type, event.object);
  state.heard();
}
