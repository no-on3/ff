import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { runtimeTypeScript, transpileAsRuntime, TypeScriptSyntaxError } from './runtime-transpile';

/** The backend's folder, and the Node.js runtime's, whose transpile this one must match. */
const BACKEND = path.resolve(__dirname, '../..');
const RUNTIME = path.resolve(BACKEND, '../runtimes/nodejs');

interface Case {
  name: string;
  file: string;
  source: string[];
  javascript?: string[];
  error?: string;
}

/** The table the runtime's suite reads too (runtimes/nodejs/test/transpile.test.mjs). */
const { cases } = JSON.parse(readFileSync(path.join(RUNTIME, 'test/fixtures/transpile/cases.json'), 'utf8')) as { cases: Case[] };
const SOURCE_MAP = /\n\/\/# sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)$/;
const javascriptCases = cases.filter((c) => c.javascript !== undefined);
const errorCases = cases.filter((c) => c.error !== undefined);

describe("TypeScript as FF's Node.js runtime transpiles it, by the table its suite reads too", () => {
  it('runs on the TypeScript the runtime runs on, to the version: pinned alike, locked alike, and loaded', async () => {
    const pinned = (folder: string) => (JSON.parse(readFileSync(path.join(folder, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }).dependencies.typescript;
    const locked = (folder: string, where: string) =>
      (JSON.parse(readFileSync(path.join(folder, 'package-lock.json'), 'utf8')) as { packages: Record<string, { version: string }> }).packages[where].version;
    const runtimes = pinned(RUNTIME);

    expect(runtimes).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pinned(path.join(BACKEND, 'runtime-typescript'))).toBe(runtimes);
    expect([locked(RUNTIME, 'node_modules/typescript'), locked(BACKEND, 'runtime-typescript/node_modules/typescript')]).toEqual([runtimes, runtimes]);
    expect((await runtimeTypeScript()).version).toBe(runtimes);
  });

  it('reads a table of sources, of JavaScript and of errors', () => {
    expect(javascriptCases.length).toBeGreaterThanOrEqual(5);
    expect(errorCases.length).toBeGreaterThanOrEqual(1);
  });

  describe.each(javascriptCases)('$name', ({ file, source, javascript }) => {
    const text = source.join('\n');
    const expected = javascript!.join('\n');

    it("gives the runtime's JavaScript and its inline source map, which names the file as the pod sees it and holds its source", async () => {
      const output = await transpileAsRuntime(text, { fileName: file, sourceMap: true });
      const map = SOURCE_MAP.exec(output);

      expect(map).not.toBeNull();
      expect(output.slice(0, map!.index)).toBe(expected);
      const { file: mapped, sources, sourcesContent } = JSON.parse(Buffer.from(map![1], 'base64').toString('utf8')) as Record<string, unknown>;
      const name = path.basename(file);
      expect({ mapped, sources, sourcesContent }).toEqual({ mapped: name.replace(/\.ts$/, '.js'), sources: [name], sourcesContent: [text] });
    });

    it('gives the same JavaScript without the map, as the export to Lambda asks: its last line ended where the map would begin', async () => {
      await expect(transpileAsRuntime(text, { fileName: file, sourceMap: false })).resolves.toBe(`${expected}\n`);
    });
  });

  it.each(errorCases)("refuses a syntax error as the runtime does, naming its first errors: $name", async ({ file, source, error }) => {
    const thrown = await transpileAsRuntime(source.join('\n'), { fileName: file, sourceMap: true }).catch((caught: unknown) => caught);

    expect(thrown).toBeInstanceOf(TypeScriptSyntaxError);
    expect((thrown as TypeScriptSyntaxError).errors).toBe(error);
  });
});
