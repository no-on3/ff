import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JavaScriptLimits, describeJavaScript, javascriptOf, typeScriptToTranspile } from './code-javascript';
import { readPackage } from './code-layer';
import { SOURCE_MAP, TRANSPILE_CASES, TestEntry, zipOf } from './test-fixtures';
import { transpileFile } from './transpile-worker';

const LIMITS: JavaScriptLimits = { maxFiles: 1000, maxBytes: 16 * 1024 * 1024, timeoutSeconds: 30 };

/** A source of the runtime's table, by the start of its name, with its JavaScript. */
const tableCase = (start: string) => {
  const found = TRANSPILE_CASES.find((c) => c.name.startsWith(start))!;
  return { ...found, text: found.source.join('\n') };
};
const HANDLER = tableCase("the console's inline function");
const SUBFOLDER = tableCase('a module in a subfolder');
const SYNTAX_ERROR = tableCase('a syntax error');
/** Its errors, as the runtime names them in lib/broken.ts. */
const BROKEN = `it doesn't transpile: ${SYNTAX_ERROR.error!.replaceAll('function.ts', 'broken.ts')}`;

describe("the JavaScript of a package's TypeScript, which its image holds beside it", () => {
  describe('the files that get a .js: those the runtime would transpile as it starts, and only those', () => {
    const choose = (files: Record<string, string>, folders: string[] = []) =>
      typeScriptToTranspile(
        Object.keys(files),
        new Set(folders),
        new Map(Object.entries(files).filter(([name]) => name === 'package.json' || name.endsWith('/package.json'))),
      );

    it("takes each .ts outside node_modules, no declaration, in the order of their names; a package's package.json without a type is CommonJS", () => {
      expect(
        choose({
          'src/orders.ts': '',
          'function.ts': '',
          'types.d.ts': '',
          'node_modules/left-pad/index.ts': '',
          'src/node_modules/local/index.ts': '',
          'app.mts': '',
          'app.cts': '',
          'view.tsx': '',
          'package.json': '{ "name": "orders" }',
        }),
      ).toEqual(['function.ts', 'src/orders.ts']);
    });

    it('leaves a .ts that Node.js would not reach: a file or folder of its bare name, or its name with .js, .mjs, .cjs, .json or .node', () => {
      const files: Record<string, string> = { 'alone.ts': '' };
      for (const extension of ['', '.js', '.mjs', '.cjs', '.json', '.node']) {
        files[`with${extension || '-bare'}.ts`] = '';
        files[`with${extension || '-bare'}`] = '';
      }
      expect(choose(files)).toEqual(['alone.ts']);
      expect(choose({ 'lib.ts': '', 'lib/index.js': '' }, ['lib'])).toEqual([]);
    });

    it('leaves a .ts under a package.json whose .js files would be ES modules, or that Node.js would refuse; the nearest package.json decides', () => {
      expect(
        choose({
          'package.json': '{ "type": "module" }',
          'esm.ts': '',
          'cjs/package.json': '{ "type": "commonjs" }',
          'cjs/handler.ts': '',
          'cjs/deeper/handler.ts': '',
          'cjs/esm/package.json': '{ "type": "module" }',
          'cjs/esm/handler.ts': '',
          'cjs/broken/package.json': '{ "type": ',
          'cjs/broken/handler.ts': '',
          'cjs/array/package.json': '[]',
          'cjs/array/handler.ts': '',
        }),
      ).toEqual(['cjs/deeper/handler.ts', 'cjs/handler.ts']);
    });
  });

  describe("a file's JavaScript, in the worker's own code", () => {
    it("is the runtime's, its inline map naming the .ts as the pod sees it", async () => {
      const result = await transpileFile('lib/greet.ts', SUBFOLDER.text, '/var/task');

      expect(SUBFOLDER.file).toBe('/var/task/lib/greet.ts');
      expect('javascript' in result && result.javascript.replace(SOURCE_MAP, '')).toBe(SUBFOLDER.javascript!.join('\n'));
    });

    it("is none for a file that doesn't transpile, with the runtime's words; or whose JavaScript Node.js wouldn't compile as CommonJS", async () => {
      await expect(transpileFile('function.ts', SYNTAX_ERROR.text, '/var/task')).resolves.toEqual({
        name: 'function.ts',
        left: `it doesn't transpile: ${SYNTAX_ERROR.error}`,
      });
      await expect(transpileFile('function.ts', 'const config = await Promise.resolve(1);\nexport const handler = async () => config;\n', '/var/task')).resolves.toEqual({
        name: 'function.ts',
        left: expect.stringMatching(/^its JavaScript doesn't compile: await is only valid in async functions/),
      });
    });
  });

  describe('the whole package, in a worker thread', () => {
    let dir: string;
    let n = 0;
    beforeAll(() => (dir = mkdtempSync(join(tmpdir(), 'ff-javascript-test-'))));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    const javascriptOfZip = (entries: TestEntry[], limits: JavaScriptLimits = LIMITS) => {
      const zip = join(dir, `${++n}.zip`);
      writeFileSync(zip, zipOf(entries));
      return readPackage(zip, (files) => javascriptOf(files, limits));
    };
    const PACKAGE: TestEntry[] = [
      { name: 'function.ts', data: HANDLER.text },
      { name: 'lib/greet.ts', data: SUBFOLDER.text },
      { name: 'lib/broken.ts', data: SYNTAX_ERROR.text },
      { name: 'lib/types.d.ts', data: 'export interface Event { name?: string }\n' },
      { name: 'node_modules/dep/index.js', data: 'module.exports = 1;\n' },
    ];

    it("makes the runtime's JavaScript of each, named .js beside it, and says what it left and why", async () => {
      const made = await javascriptOfZip(PACKAGE);

      expect([...made.files.keys()]).toEqual(['function.js', 'lib/greet.js']);
      for (const [name, source] of [
        ['function.js', HANDLER],
        ['lib/greet.js', SUBFOLDER],
      ] as const) {
        const javascript = made.files.get(name)!.toString('utf8');
        expect(javascript.replace(SOURCE_MAP, '')).toBe(source.javascript!.join('\n'));
        const map = JSON.parse(Buffer.from(SOURCE_MAP.exec(javascript)![1], 'base64').toString('utf8')) as { sources: string[] };
        expect(map.sources).toEqual([source.file.split('/').pop()]);
      }
      expect(made.left).toEqual([{ name: 'lib/broken.ts', why: BROKEN }]);
      expect(describeJavaScript(made)).toBe(`2 .js files made, 1 .ts left to the runtime: lib/broken.ts, ${BROKEN}`);
    });

    it('makes the same files from the same package', async () => {
      const [first, second] = [await javascriptOfZip(PACKAGE), await javascriptOfZip([...PACKAGE].reverse())];

      expect([[...second.files], second.left]).toEqual([[...first.files], first.left]);
    });

    it('makes nothing, and starts no worker, for a package without TypeScript to transpile, or with 0 files allowed', async () => {
      const plain = await javascriptOfZip([{ name: 'index.js', data: 'exports.handler = async () => 1;\n' }]);
      const off = await javascriptOfZip(PACKAGE, { ...LIMITS, maxFiles: 0 });

      expect([plain, off]).toEqual([
        { files: new Map(), left: [] },
        { files: new Map(), left: [] },
      ]);
      expect(describeJavaScript(plain)).toBe('0 .js files made');
    });

    it('takes, in the order of their names, the files that fit the limits on files and on bytes, and leaves the rest to the runtime', async () => {
      const byFiles = await javascriptOfZip(PACKAGE, { ...LIMITS, maxFiles: 1 });
      const bytes = Buffer.byteLength(HANDLER.text) + Buffer.byteLength(SYNTAX_ERROR.text);
      const byBytes = await javascriptOfZip(PACKAGE, { ...LIMITS, maxBytes: bytes });

      const limits = (files: number, most: number) => `past the limits of ${files} files and ${most} bytes`;
      expect([...byFiles.files.keys()]).toEqual(['function.js']);
      expect(byFiles.left).toEqual([
        { name: 'lib/broken.ts', why: limits(1, LIMITS.maxBytes) },
        { name: 'lib/greet.ts', why: limits(1, LIMITS.maxBytes) },
      ]);
      expect([...byBytes.files.keys()]).toEqual(['function.js']);
      expect(byBytes.left).toEqual([
        { name: 'lib/broken.ts', why: BROKEN },
        { name: 'lib/greet.ts', why: limits(LIMITS.maxFiles, bytes) },
      ]);
    });

    it('stops the worker at its time limit, and leaves what it had not done to the runtime', async () => {
      const made = await javascriptOfZip(PACKAGE, { ...LIMITS, timeoutSeconds: 0.001 });

      expect(made.files.size).toBe(0);
      expect(made.left.map(({ name }) => name)).toEqual(['function.ts', 'lib/broken.ts', 'lib/greet.ts']);
      expect(new Set(made.left.map(({ why }) => why))).toEqual(new Set(['past the time limit of 0.001 s']));
    });

    it('makes two packages\' files at once, each its own', async () => {
      const [one, other] = await Promise.all([
        javascriptOfZip([{ name: 'one.ts', data: HANDLER.text }]),
        javascriptOfZip([{ name: 'other.ts', data: HANDLER.text }]),
      ]);

      expect([[...one.files.keys()], [...other.files.keys()]]).toEqual([['one.js'], ['other.js']]);
    });
  });
});
