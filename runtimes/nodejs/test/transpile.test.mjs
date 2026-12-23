// L1 tests for the runtime's transpile of TypeScript (src/ts-hook.ts) against the table of sources and their
// JavaScript (fixtures/transpile/cases.json), which the backend's suite reads too, against the transpile it does for
// the image's layer of JavaScript and for the export to Lambda: the two give the same JavaScript, or the same error.
// Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const { transpile } = require(path.resolve(import.meta.dirname, '../dist/ts-hook.js'));
const { cases } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures/transpile/cases.json'), 'utf8'));
/** The inline source map, the transpile's last line. */
const SOURCE_MAP = /\n\/\/# sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)$/;

describe("the runtime's transpile of TypeScript, as the table gives it", () => {
  it('reads a table of sources, of JavaScript and of errors', () => {
    assert.ok(cases.filter((c) => c.javascript).length >= 5);
    assert.ok(cases.some((c) => c.error));
  });

  for (const c of cases) {
    it(c.name, () => {
      const source = c.source.join('\n');
      if (c.error !== undefined) {
        assert.throws(() => transpile(ts, source, c.file), { name: 'SyntaxError', message: c.error });
        return;
      }
      const output = transpile(ts, source, c.file);
      const map = SOURCE_MAP.exec(output);
      assert.ok(map, 'an inline source map, its last line');
      assert.equal(output.slice(0, map.index), c.javascript.join('\n'));
      // The map names the file as the pod sees it and holds its source, so that an error's trace names the .ts line.
      const { file, sources, sourcesContent } = JSON.parse(Buffer.from(map[1], 'base64').toString('utf8'));
      const name = path.basename(c.file);
      assert.deepEqual({ file, sources, sourcesContent }, { file: name.replace(/\.ts$/, '.js'), sources: [name], sourcesContent: [source] });
    });
  }
});
