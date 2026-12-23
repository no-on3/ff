import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { buildFilesLayer, buildLayer } from './code-layer';
import { TestEntry, tarEntries, zipOf } from './test-fixtures';

describe("a package's code layer, as its image holds it", () => {
  let dir: string;
  let n = 0;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ff-layer-test-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const layerOf = async (zipEntries: TestEntry[]) => {
    const zip = join(dir, `${++n}.zip`);
    const layer = join(dir, `${n}.tar.gz`);
    writeFileSync(zip, zipOf(zipEntries));
    const built = await buildLayer(zip, layer);
    return { built, bytes: readFileSync(layer) };
  };

  const PACKAGE: TestEntry[] = [
    { name: 'src/app.js', data: 'exports.handler = async () => 1;\n' },
    { name: 'node_modules/.bin/tool', data: '#!/bin/sh\necho tool\n', mode: 0o100755 },
    { name: 'node_modules/left-pad/index.js', data: 'module.exports = (s) => s;\n', method: 0 },
    { name: 'package.json', data: '{}' },
  ];

  it("holds the package's files at its root, folders first, owned by root, read-only, at the epoch, executables kept so", async () => {
    const { bytes } = await layerOf(PACKAGE);

    expect(tarEntries(gunzipSync(bytes))).toEqual([
      { name: 'node_modules/', mode: 0o555, uid: 0, gid: 0, type: '5', mtime: 0, data: '' },
      { name: 'node_modules/.bin/', mode: 0o555, uid: 0, gid: 0, type: '5', mtime: 0, data: '' },
      { name: 'node_modules/.bin/tool', mode: 0o555, uid: 0, gid: 0, type: '0', mtime: 0, data: '#!/bin/sh\necho tool\n' },
      { name: 'node_modules/left-pad/', mode: 0o555, uid: 0, gid: 0, type: '5', mtime: 0, data: '' },
      { name: 'node_modules/left-pad/index.js', mode: 0o444, uid: 0, gid: 0, type: '0', mtime: 0, data: 'module.exports = (s) => s;\n' },
      { name: 'package.json', mode: 0o444, uid: 0, gid: 0, type: '0', mtime: 0, data: '{}' },
      { name: 'src/', mode: 0o555, uid: 0, gid: 0, type: '5', mtime: 0, data: '' },
      { name: 'src/app.js', mode: 0o444, uid: 0, gid: 0, type: '0', mtime: 0, data: 'exports.handler = async () => 1;\n' },
    ]);
  });

  it('is the same, byte for byte, from the same package however its zip is ordered, and says its digests', async () => {
    const first = await layerOf(PACKAGE);
    const again = await layerOf([...PACKAGE].reverse());

    expect(again.bytes.equals(first.bytes)).toBe(true);
    expect(first.built).toEqual({
      digest: `sha256:${createHash('sha256').update(first.bytes).digest('hex')}`,
      size: first.bytes.length,
      diffId: `sha256:${createHash('sha256').update(gunzipSync(first.bytes)).digest('hex')}`,
    });
  });

  it('keeps a name longer than ustar holds, or outside ASCII, whole, in a PAX header', async () => {
    const long = `node_modules/${'very-long-package-name/'.repeat(6)}index.js`;
    const { bytes } = await layerOf([
      { name: long, data: 'deep' },
      { name: 'é.js', data: 'accent' },
    ]);

    const files = tarEntries(gunzipSync(bytes)).filter((entry) => entry.type === '0');
    expect(long.length).toBeGreaterThan(100);
    expect(files.map((file) => [file.name, file.data])).toEqual([
      [long, 'deep'],
      ['é.js', 'accent'],
    ]);
  });

  it('holds files FF made the same way: read-only, in folders 0555 made before them, at the epoch, in the order of their names; the same files, the same layer', async () => {
    const made = new Map([
      ['lib/greet.js', Buffer.from('exports.greet = (name) => name;\n')],
      ['function.js', Buffer.from('exports.handler = async () => 1;\n')],
    ]);
    const [first, again] = [join(dir, `${++n}.tar.gz`), join(dir, `${++n}.tar.gz`)];
    const built = await buildFilesLayer(made, first);

    expect(tarEntries(gunzipSync(readFileSync(first)))).toEqual([
      { name: 'function.js', mode: 0o444, uid: 0, gid: 0, type: '0', mtime: 0, data: 'exports.handler = async () => 1;\n' },
      { name: 'lib/', mode: 0o555, uid: 0, gid: 0, type: '5', mtime: 0, data: '' },
      { name: 'lib/greet.js', mode: 0o444, uid: 0, gid: 0, type: '0', mtime: 0, data: 'exports.greet = (name) => name;\n' },
    ]);
    expect(await buildFilesLayer(new Map([...made].reverse()), again)).toEqual(built);
    expect(readFileSync(again).equals(readFileSync(first))).toBe(true);
  });

  it('ends on two empty blocks, every entry on a block', async () => {
    const tar = gunzipSync((await layerOf([{ name: 'a.js', data: 'x'.repeat(700) }])).bytes);

    expect(tar.length % 512).toBe(0);
    expect(tar.subarray(tar.length - 1024).every((byte) => byte === 0)).toBe(true);
  });
});
