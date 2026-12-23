import * as path from 'node:path';
import type * as TypeScript from 'runtime-typescript';

/**
 * TypeScript as FF's Node.js runtime transpiles it before running it (runtimes/nodejs/src/ts-hook.ts): to CommonJS,
 * enums and namespaces included, with no type checking, on the runtime's own version of the compiler. The backend
 * installs it apart from the TypeScript it is built with, under a package of its own (BE/runtime-typescript), so that
 * npm never links its tsc in place of the backend's. The two transpiles never meet in a source file: a table of
 * sources and their JavaScript (runtimes/nodejs/test/fixtures/transpile/cases.json) holds both to the same output,
 * and a test fails when the versions differ.
 */

/** A source that doesn't transpile: its first few syntax errors, named as the runtime names them. */
export class TypeScriptSyntaxError extends Error {
  constructor(readonly errors: string) {
    super(errors);
    this.name = 'TypeScriptSyntaxError';
  }
}

export interface TranspileOptions {
  /** The file's name, as the runtime would see it: the source map's and the errors' names come from it. */
  fileName: string;
  /** The runtime's inline source map, its sources in it, so that an error's trace names the TypeScript line. */
  sourceMap: boolean;
}

let compiler: Promise<typeof TypeScript> | undefined;

/** The runtime's TypeScript, loaded the first time it is asked for: most of the backend never needs it. */
export function runtimeTypeScript(): Promise<typeof TypeScript> {
  return (compiler ??= import('runtime-typescript'));
}

/** The source as the runtime's JavaScript. */
export async function transpileAsRuntime(source: string, options: TranspileOptions): Promise<string> {
  return transpileWith(await runtimeTypeScript(), source, options);
}

/**
 * The source as the runtime's JavaScript, with a compiler already loaded. Only syntax errors are reported, as the
 * runtime reports them: without the check the transpiler "recovers" and gives different code than was written, such
 * as `return {{{` as `return {}`.
 */
export function transpileWith(ts: typeof TypeScript, source: string, { fileName, sourceMap }: TranspileOptions): string {
  const { outputText, diagnostics } = ts.transpileModule(source, {
    fileName,
    reportDiagnostics: true,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      ...(sourceMap ? { inlineSourceMap: true, inlineSources: true } : {}),
    },
  });
  const errors = (diagnostics ?? []).filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
  if (errors.length > 0) throw new TypeScriptSyntaxError(describe(ts, errors));
  return outputText;
}

/** "function.ts:3:11 Property assignment expected." for the first three errors, as the runtime says them. */
function describe(ts: typeof TypeScript, errors: readonly TypeScript.Diagnostic[]): string {
  return errors
    .slice(0, 3)
    .map((diagnostic) => {
      const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ');
      if (!diagnostic.file || diagnostic.start === undefined) return message;
      const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
      return `${path.basename(diagnostic.file.fileName)}:${line + 1}:${character + 1} ${message}`;
    })
    .join('; ');
}
