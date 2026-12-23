import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import * as path from 'node:path/posix';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { Entry, ZipFile, openPromise } from 'yauzl';

/**
 * A package's code as a container image's layer (ADR 0003): its files at the
 * layer's root, which an image volume mounts at /var/task. Owned by root and
 * read-only: 0444, and 0555 for folders and for the files a Unix zip tool
 * marked executable. At the epoch, in the order of their names, compressed the
 * same way each time: the same package makes the same layer, byte for byte, so
 * that its image is pushed once.
 */
export interface CodeLayer {
  /** Its digest: the SHA-256 of the compressed bytes, which the manifest names. */
  digest: string;
  /** Its size, compressed. */
  size: number;
  /** The SHA-256 of the tar itself, uncompressed: the image configuration's diff_id. */
  diffId: string;
}

const BLOCK = 512;

/** A number in a tar header: octal, zero-padded, NUL-terminated, in a field of `width` bytes. */
const octal = (value: number, width: number): string => value.toString(8).padStart(width - 1, '0') + '\0';

/** One PAX record, "<length> <key>=<value>\n", its length counting its own digits. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (String(length).length + Buffer.byteLength(body) !== length) length++;
  return `${length}${body}`;
}

/** The padding that ends `size` bytes of data on a block. */
const padding = (size: number): Buffer => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

/** A ustar header: a name that fits, or a PAX header before it that holds the name. */
function header(name: string, mode: number, size: number, type: '0' | '5' | 'x'): Buffer {
  const block = Buffer.alloc(BLOCK);
  block.write(name, 0, 100, 'utf8');
  block.write(octal(mode, 8), 100, 'ascii');
  block.write(octal(0, 8), 108, 'ascii');
  block.write(octal(0, 8), 116, 'ascii');
  block.write(octal(size, 12), 124, 'ascii');
  block.write(octal(0, 12), 136, 'ascii');
  block.write(' '.repeat(8), 148, 'ascii');
  block.write(type, 156, 'ascii');
  block.write('ustar\0', 257, 'ascii');
  block.write('00', 263, 'ascii');
  let checksum = 0;
  for (const byte of block) checksum += byte;
  block.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return block;
}

/** The headers of an entry: its name in a PAX header first when ustar's 100 bytes of ASCII can't hold it. */
function headers(name: string, mode: number, size: number, type: '0' | '5'): Buffer[] {
  if (Buffer.byteLength(name) <= 100 && /^[\x20-\x7e]*$/.test(name)) return [header(name, mode, size, type)];
  const pax = Buffer.from(paxRecord('path', name), 'utf8');
  return [header('PaxHeader', 0o444, pax.length, 'x'), pax, padding(pax.length), header(name.slice(0, 100), mode, size, type)];
}

/** Whether a Unix zip tool marked the entry executable. */
const isExecutable = (entry: Entry): boolean => entry.versionMadeBy >> 8 === 3 && ((entry.externalFileAttributes >>> 16) & 0o111) !== 0;

/** A file of a layer: its mode, its size, and its bytes, read when they are asked for. */
export interface LayerFile {
  mode: number;
  size: number;
  bytes: () => Iterable<Buffer> | AsyncIterable<Buffer> | Promise<AsyncIterable<Buffer>>;
}

/** A package's files, by their names in it, and its folders, those its zip names and those that hold its files. */
export interface PackageFiles {
  files: Map<string, LayerFile>;
  folders: Set<string>;
}

/** A file's bytes, whole. */
export async function readAll(file: LayerFile): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of await file.bytes()) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** The folders that hold the names, each of their parents too. */
function foldersOf(names: Iterable<string>): Set<string> {
  const folders = new Set<string>();
  for (const name of names) for (let folder = path.dirname(name); folder !== '.'; folder = path.dirname(folder)) folders.add(folder);
  return folders;
}

/** The tar of a layer's files, a block at a time, in the order of their names: folders 0555 before what they hold. */
async function* tar({ files, folders }: PackageFiles): AsyncGenerator<Buffer> {
  for (const name of [...folders, ...files.keys()].sort()) {
    const file = files.get(name);
    if (!file) {
      yield* headers(`${name}/`, 0o555, 0, '5');
      continue;
    }
    yield* headers(name, file.mode, file.size, '0');
    for await (const chunk of await file.bytes()) yield chunk;
    yield padding(file.size);
  }
  yield Buffer.alloc(2 * BLOCK);
}

/** The package's files, as its zip holds them: 0444, or 0555 for those a Unix zip tool marked executable; its empty folders kept. */
async function zipFiles(zip: ZipFile): Promise<PackageFiles> {
  const files = new Map<string, LayerFile>();
  const folders = new Set<string>();
  for await (const entry of zip.eachEntry()) {
    const name = path.normalize(entry.fileName).replace(/\/$/, '');
    if (name === '.') continue;
    if (entry.fileName.endsWith('/')) folders.add(name);
    else {
      const read = async () => (await zip.openReadStreamPromise(entry)) as AsyncIterable<Buffer>;
      files.set(name, { mode: isExecutable(entry) ? 0o555 : 0o444, size: entry.uncompressedSize, bytes: read });
    }
  }
  for (const folder of foldersOf([...files.keys(), ...folders])) folders.add(folder);
  return { files, folders };
}

/** A stream that passes bytes through, hashing and counting them. */
function measured(): { stream: Transform; digest: () => string; size: () => number } {
  const hash = createHash('sha256');
  let size = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      size += chunk.length;
      done(null, chunk);
    },
  });
  return { stream, digest: () => `sha256:${hash.digest('hex')}`, size: () => size };
}

/** Writes the tar's blocks to `layerFile`, compressed, and says the layer's digest, its size and its diff_id. */
async function writeLayer(blocks: AsyncGenerator<Buffer>, layerFile: string): Promise<CodeLayer> {
  const uncompressed = measured();
  const compressed = measured();
  await pipeline(Readable.from(blocks), uncompressed.stream, createGzip({ level: 6 }), compressed.stream, createWriteStream(layerFile, { mode: 0o600 }));
  return { digest: compressed.digest(), size: compressed.size(), diffId: uncompressed.digest() };
}

/**
 * Opens the package in `zipFile` for `use`, which reads its files while it runs. The package was checked when it was
 * uploaded (package-archive.ts); yauzl still checks each file's size here.
 */
export async function readPackage<T>(zipFile: string, use: (files: PackageFiles) => Promise<T>): Promise<T> {
  const zip = await openPromise(zipFile, { strictFileNames: true, validateEntrySizes: true, autoClose: false });
  try {
    return await use(await zipFiles(zip));
  } finally {
    zip.close();
  }
}

/** Writes the package's own layer, its files as its zip holds them, to `layerFile`, and says its digest, its size and its diff_id. */
export const packageLayer = (files: PackageFiles, layerFile: string): Promise<CodeLayer> => writeLayer(tar(files), layerFile);

/** The layer of the package in `zipFile`, as packageLayer writes it. */
export const buildLayer = (zipFile: string, layerFile: string): Promise<CodeLayer> => readPackage(zipFile, (files) => packageLayer(files, layerFile));

/**
 * Writes a layer of files FF made, by their names in the package, to `layerFile`: read-only (0444), in folders 0555,
 * at the epoch, in the order of their names, as the package's own layer is, so that the same files make the same
 * layer. Above the package's layer, its folders are the same: the same names, modes and times.
 */
export async function buildFilesLayer(made: Map<string, Buffer>, layerFile: string): Promise<CodeLayer> {
  const files = new Map<string, LayerFile>();
  for (const [name, bytes] of made) {
    files.set(name, { mode: 0o444, size: bytes.length, bytes: () => [bytes] });
  }
  return writeLayer(tar({ files, folders: foldersOf(files.keys()) }), layerFile);
}
