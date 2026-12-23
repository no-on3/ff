import * as path from 'node:path';
import * as posix from 'node:path/posix';
import { Worker } from 'node:worker_threads';
import { TASK_ROOT } from '../orchestrator/kubernetes/naming';
import { PackageFiles, readAll } from './code-layer';
import type { TranspileRequest, TranspileResult } from './transpile-worker';

/**
 * What FF makes of a package's TypeScript when it makes the package's image (ADR 0003): a .js file beside each .ts
 * file that FF's Node.js runtime would otherwise transpile as it starts, transpiled as the runtime transpiles it, so
 * that the runtime finds the .js first and never loads the compiler. The files go in a layer of FF's own, above the
 * package's, which stays the customer's files byte for byte: the zip, its SHA-256, its size and its export don't
 * change. What is left out, past a limit or because it doesn't transpile, the runtime transpiles as it starts, as
 * before.
 */

/** The limits on that work for one package, as the configuration gives them (FF_CODE_JAVASCRIPT_…). */
export interface JavaScriptLimits {
  /** The most .ts files transpiled: none with 0. */
  maxFiles: number;
  /** The most bytes of TypeScript transpiled. */
  maxBytes: number;
  /** The longest the transpile runs, from its worker's start, the compiler's load included. */
  timeoutSeconds: number;
}

/** What was made of a package's TypeScript: the .js files, by their names in the package, and the .ts files left to the runtime, with why. */
export interface PackageJavaScript {
  files: Map<string, Buffer>;
  left: Array<{ name: string; why: string }>;
}

/**
 * What Node.js would take before `<name>.ts`, which the runtime's hook alone loads: the runtime's own lookup of a
 * handler tries the bare name, then .js, .mjs and .cjs; require() tries .js, .json and .node.
 */
const TAKEN_BEFORE = ['', '.js', '.mjs', '.cjs', '.json', '.node'];

/**
 * Whether Node.js would load .js files of this folder of the package as CommonJS, as the transpile writes them: the
 * nearest package.json above them, if there is one, is a JSON object that doesn't say "type": "module". One that is no
 * such object makes Node.js refuse its .js files, so its folder is left to the runtime too.
 */
function commonJsFolder(folder: string, manifests: ReadonlyMap<string, string>): boolean {
  for (let dir = folder; ; dir = posix.dirname(dir)) {
    const manifest = manifests.get(dir === '.' ? 'package.json' : `${dir}/package.json`);
    if (manifest !== undefined) {
      try {
        const parsed: unknown = JSON.parse(manifest);
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && (parsed as { type?: unknown }).type !== 'module';
      } catch {
        return false;
      }
    }
    if (dir === '.') return true;
  }
}

const inNodeModules = (name: string): boolean => name.split('/').includes('node_modules');

/**
 * The package's .ts files that get a .js, in the order of their names: outside node_modules, no declarations
 * (.d.ts), with nothing Node.js would take before them, file or folder, and in a folder whose .js files are CommonJS.
 * `manifests` holds the package's package.json files outside node_modules, by their names.
 */
export function typeScriptToTranspile(files: Iterable<string>, folders: ReadonlySet<string>, manifests: ReadonlyMap<string, string>): string[] {
  const names = new Set(files);
  const taken = (name: string) => names.has(name) || folders.has(name);
  return [...names]
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts') && !inNodeModules(name))
    .filter((name) => !TAKEN_BEFORE.some((extension) => taken(`${name.slice(0, -'.ts'.length)}${extension}`)))
    .filter((name) => commonJsFolder(posix.dirname(name), manifests))
    .sort();
}

/**
 * The worker's file, beside this one: JavaScript in the backend's build; its TypeScript source when the backend runs
 * from its sources, under Jest, where ts-node, a development dependency, transpiles it in the worker, from the
 * backend's folder, as Jest does.
 */
const WORKER_FILE = path.join(__dirname, `transpile-worker${path.extname(__filename)}`);
const FROM_SOURCES = WORKER_FILE.endsWith('.ts')
  ? { execArgv: ['--require', 'ts-node/register/transpile-only'], env: { ...process.env, TS_NODE_COMPILER_OPTIONS: JSON.stringify({ rootDir: path.resolve(__dirname, '../..') }) } }
  : {};

/** The worker's heap: room for the compiler and one large file at a time, well inside the backend's container. */
const WORKER_HEAP_MB = 256;

/** The worker's results, in the order of the sources, and why it stopped before the last one, if it did. */
function runWorker(request: TranspileRequest, timeoutSeconds: number): Promise<{ results: TranspileResult[]; stopped?: string }> {
  return new Promise((resolve) => {
    const results: TranspileResult[] = [];
    let stopped: string | undefined;
    const worker = new Worker(WORKER_FILE, {
      workerData: request,
      ...FROM_SOURCES,
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
    });
    const timer = setTimeout(() => {
      stopped ??= `past the time limit of ${timeoutSeconds} s`;
      void worker.terminate();
    }, timeoutSeconds * 1000);
    worker.on('message', (result: TranspileResult) => results.push(result));
    worker.on('error', (error) => (stopped ??= `the transpile stopped: ${error.message}`));
    worker.on('exit', () => {
      clearTimeout(timer);
      resolve({ results, stopped });
    });
  });
}

/** One transpile at a time in a backend, since each worker loads a compiler of its own. */
let queue: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const done = queue.then(work, work);
  queue = done.catch(() => undefined);
  return done;
}

/**
 * The JavaScript of the package's TypeScript, as typeScriptToTranspile chooses the files, within the limits: in the
 * order of their names, the files that fit the limits on files and bytes, then those the worker finished within its
 * time. The same package gets the same files unless it reaches the time limit.
 */
export async function javascriptOf(pkg: PackageFiles, limits: JavaScriptLimits): Promise<PackageJavaScript> {
  const files = new Map<string, Buffer>();
  if (limits.maxFiles === 0) return { files, left: [] };
  const manifests = new Map<string, string>();
  for (const [name, file] of pkg.files) {
    if (posix.basename(name) === 'package.json' && !inNodeModules(name)) manifests.set(name, (await readAll(file)).toString('utf8'));
  }
  const names = typeScriptToTranspile(pkg.files.keys(), pkg.folders, manifests);
  const left: PackageJavaScript['left'] = [];
  const sources: TranspileRequest['sources'] = [];
  let bytes = 0;
  for (const [index, name] of names.entries()) {
    bytes += pkg.files.get(name)!.size;
    if (index >= limits.maxFiles || bytes > limits.maxBytes) {
      const why = `past the limits of ${limits.maxFiles} files and ${limits.maxBytes} bytes`;
      left.push(...names.slice(index).map((rest) => ({ name: rest, why })));
      break;
    }
    sources.push({ name, source: (await readAll(pkg.files.get(name)!)).toString('utf8') });
  }
  if (sources.length === 0) return { files, left };

  const { results, stopped } = await oneAtATime(() => runWorker({ sources, taskRoot: TASK_ROOT }, limits.timeoutSeconds));
  for (const result of results) {
    if ('javascript' in result) files.set(`${result.name.slice(0, -'.ts'.length)}.js`, Buffer.from(result.javascript, 'utf8'));
    else left.push({ name: result.name, why: result.left });
  }
  const unfinished = sources.slice(results.length).map(({ name }) => ({ name, why: stopped ?? 'the transpile stopped' }));
  return { files, left: [...unfinished, ...left].sort((a, b) => (a.name < b.name ? -1 : 1)) };
}

/** "3 .js files made, 1 .ts left to the runtime: lib/x.ts, it doesn't transpile: …", the first 3 named, for the log. */
export function describeJavaScript({ files, left }: PackageJavaScript): string {
  const made = `${files.size} .js ${files.size === 1 ? 'file' : 'files'} made`;
  if (left.length === 0) return made;
  const named = left.slice(0, 3).map(({ name, why }) => `${name}, ${why}`);
  return `${made}, ${left.length} .ts left to the runtime: ${named.join('; ')}${left.length > 3 ? '; …' : ''}`;
}
