import { compileFunction } from 'node:vm';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { transpileAsRuntime, TypeScriptSyntaxError } from './runtime-transpile';

/**
 * The worker thread in which the backend transpiles a package's TypeScript when it makes the package's image
 * (code-javascript.ts), so that a large package never holds up the backend's own work. It is given the files to
 * transpile and answers each file's outcome as soon as it has it, in the order given: what the backend has when the
 * worker is stopped, at its time limit, is the first files done.
 */

/** The worker's data: the package's TypeScript files to transpile, by their names in it, and where the pod finds them. */
export interface TranspileRequest {
  sources: Array<{ name: string; source: string }>;
  taskRoot: string;
}

/** One file's outcome: its JavaScript, or why the file is left to the runtime's own transpile. */
export type TranspileResult = { name: string; javascript: string } | { name: string; left: string };

/** The parameters of the function Node.js wraps a CommonJS module in. */
const COMMONJS_PARAMETERS = ['exports', 'require', 'module', '__filename', '__dirname'];

/**
 * A file's JavaScript, transpiled as the runtime transpiles it, with its inline source map, under the name the pod
 * sees. A file that doesn't transpile is left to the runtime, which then reports its error as it always has. So is one
 * whose JavaScript Node.js would not compile as CommonJS, such as a top-level await, which the transpile keeps: the
 * runtime fails on that too, but as a .js file Node.js would load it another way and fail with other words.
 */
export async function transpileFile(name: string, source: string, taskRoot: string): Promise<TranspileResult> {
  const fileName = `${taskRoot}/${name}`;
  let javascript: string;
  try {
    javascript = await transpileAsRuntime(source, { fileName, sourceMap: true });
  } catch (error) {
    if (error instanceof TypeScriptSyntaxError) return { name, left: `it doesn't transpile: ${error.errors}` };
    throw error;
  }
  try {
    compileFunction(javascript, COMMONJS_PARAMETERS, { filename: fileName.replace(/\.ts$/, '.js') });
  } catch (error) {
    // By its name: an error of the vm module's context is no instance of this one's SyntaxError where this runs in a test's.
    if ((error as Error | undefined)?.name === 'SyntaxError') return { name, left: `its JavaScript doesn't compile: ${(error as Error).message}` };
    throw error;
  }
  return { name, javascript };
}

async function transpileAll({ sources, taskRoot }: TranspileRequest): Promise<void> {
  for (const { name, source } of sources) parentPort!.postMessage(await transpileFile(name, source, taskRoot));
}

if (!isMainThread && parentPort) void transpileAll(workerData as TranspileRequest);
