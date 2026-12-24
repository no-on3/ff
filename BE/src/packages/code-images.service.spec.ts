import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { copyFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { JavaScriptLimits } from './code-javascript';
import { CODE_IMAGE_FORMAT, CodeImagesService, CodeImagesSettings, codeRepository } from './code-images.service';
import { packageKey } from './package.entity';
import { MEDIA_TYPES } from './registry';
import { FakeRegistry, SOURCE_MAP, tarEntries, zipOf } from './test-fixtures';

const ACCOUNT = '123456789012';
const ZIP = zipOf([
  { name: 'src/orders.js', data: 'exports.create = async (event) => ({ created: event.id });\n' },
  { name: 'node_modules/left-pad/index.js', data: 'module.exports = (s) => s;\n' },
]);
const SHA = createHash('sha256').update(ZIP).digest('base64');
/** The backend's limits on the JavaScript an image holds beside its package, by default. */
const JAVASCRIPT_LIMITS: JavaScriptLimits = { maxFiles: 1000, maxBytes: 16 * 1024 * 1024, timeoutSeconds: 30 };
/** A package of TypeScript, as inline code is stored, whose image holds its JavaScript too. */
const TYPESCRIPT_SOURCE = 'export const handler = async (event: { id: string }) => ({ created: event.id });\n';
const TYPESCRIPT = zipOf([{ name: 'function.ts', data: TYPESCRIPT_SOURCE }]);
const TYPESCRIPT_SHA = createHash('sha256').update(TYPESCRIPT).digest('base64');

describe('CodeImagesService: a package as the image its pods mount', () => {
  const fake = new FakeRegistry();
  /** The package's row: its image's digest and format, as the service keeps them. */
  let row: { id: string; imageDigest: string | null; imageFormat: number | null };
  const packages = {
    findOne: jest.fn(async () => row),
    update: jest.fn(async (_where: unknown, changes: { imageDigest: string; imageFormat: number }) => void Object.assign(row, changes)),
  };
  /** Object storage, which holds the package's zip: the package of JavaScript, or of TypeScript by its key. */
  const storage = { getFile: jest.fn(async (key: string, file: string) => writeFileSync(file, key === packageKey(ACCOUNT, TYPESCRIPT_SHA) ? TYPESCRIPT : ZIP)) };
  const service = (settings: Partial<CodeImagesSettings> = {}, javascript: Partial<JavaScriptLimits> = {}) =>
    new CodeImagesService(packages as never, storage as never, {
      getOrThrow: (key: string) =>
        key === 'codeJavaScript' ? { ...JAVASCRIPT_LIMITS, ...javascript } : { registry: fake.url, pullHost: 'ff-dev-registry:5000', username: '', password: '', ...settings },
    } as unknown as ConfigService);
  /** The image's manifest, by its digest, and its configuration. */
  const imageOf = (digest: string) => {
    const manifest = JSON.parse(fake.manifests.get(`${codeRepository(ACCOUNT)}@${digest}`)!.toString()) as { config: { digest: string }; layers: Array<{ digest: string }> };
    const config = JSON.parse(fake.blobs.get(manifest.config.digest)!.toString()) as { rootfs: { diff_ids: string[] } };
    return { manifest, config, layers: manifest.layers.map((layer) => tarEntries(gunzipSync(fake.blobs.get(layer.digest)!))) };
  };

  beforeAll(() => fake.start());
  afterAll(() => fake.stop());
  beforeEach(() => {
    jest.clearAllMocks();
    row = { id: 'p-1', imageDigest: null, imageFormat: null };
    fake.requests.length = 0;
  });

  it('makes the image the first time: its layer, its configuration and its manifest, pushed; its digest kept; its reference as the nodes pull it', async () => {
    const image = await service().imageFor(ACCOUNT, SHA);

    const repository = codeRepository(ACCOUNT);
    const tag = Buffer.from(SHA, 'base64').toString('hex');
    const manifest = JSON.parse(fake.manifests.get(`${repository}:${tag}`)!.toString());
    expect(storage.getFile).toHaveBeenCalledWith(packageKey(ACCOUNT, SHA), expect.any(String));
    expect(manifest).toEqual({
      schemaVersion: 2,
      mediaType: MEDIA_TYPES.manifest,
      config: { mediaType: MEDIA_TYPES.config, digest: expect.stringMatching(/^sha256:/), size: expect.any(Number) },
      layers: [{ mediaType: MEDIA_TYPES.layer, digest: expect.stringMatching(/^sha256:/), size: expect.any(Number) }],
    });
    const config = JSON.parse(fake.blobs.get(manifest.config.digest)!.toString());
    expect(config).toEqual({
      architecture: 'amd64',
      os: 'linux',
      config: { Labels: { 'ff.dev/account': ACCOUNT, 'ff.dev/code-sha256': SHA } },
      rootfs: { type: 'layers', diff_ids: [expect.stringMatching(/^sha256:[0-9a-f]{64}$/)] },
    });
    expect(fake.blobs.has(manifest.layers[0].digest)).toBe(true);
    expect(image).toBe(`ff-dev-registry:5000/${repository}@${row.imageDigest}`);
    expect(row.imageDigest).toBe(`sha256:${createHash('sha256').update(fake.manifests.get(`${repository}:${tag}`)!).digest('hex')}`);
    expect(row.imageFormat).toBe(CODE_IMAGE_FORMAT);
  });

  it('asks the registry for it after, its manifest and each blob, and makes nothing again while the registry has it whole', async () => {
    const first = await service().imageFor(ACCOUNT, SHA);
    fake.requests.length = 0;

    expect(await service().ensureImage(ACCOUNT, SHA)).toEqual({ reference: first, made: false, older: false });
    expect(fake.requests.map((request) => request.method)).toEqual(['GET', 'HEAD', 'HEAD']);
    expect(storage.getFile).toHaveBeenCalledTimes(1);
  });

  it('makes it again, the same, when the registry lost it, or kept its manifest and lost its layer', async () => {
    const first = await service().imageFor(ACCOUNT, SHA);
    for (const key of [...fake.manifests.keys()]) fake.manifests.delete(key);

    expect(await service().ensureImage(ACCOUNT, SHA)).toEqual({ reference: first, made: true, older: false });
    expect(storage.getFile).toHaveBeenCalledTimes(2);

    const manifest = JSON.parse(fake.manifests.get(`${codeRepository(ACCOUNT)}@${row.imageDigest}`)!.toString());
    fake.blobs.delete(manifest.layers[0].digest);
    expect(await service().ensureImage(ACCOUNT, SHA)).toEqual({ reference: first, made: true, older: false });
    expect(fake.blobs.has(manifest.layers[0].digest)).toBe(true);
  });

  it("gives a package of TypeScript a second layer, of the JavaScript the runtime would make of it, above the package's own, as it was; and says so", async () => {
    const logged = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    await service().imageFor(ACCOUNT, TYPESCRIPT_SHA);

    const { manifest, config, layers } = imageOf(row.imageDigest!);
    expect(manifest.layers).toHaveLength(2);
    expect(config.rootfs.diff_ids).toHaveLength(2);
    expect(layers[0].map(({ name, data }) => [name, data])).toEqual([['function.ts', TYPESCRIPT_SOURCE]]);
    expect(layers[1].map(({ name, mode, mtime }) => [name, mode, mtime])).toEqual([['function.js', 0o444, 0]]);
    expect(layers[1][0].data).toMatch(/^"use strict";\nObject\.defineProperty\(exports, "__esModule", \{ value: true \}\);\n/);
    expect(layers[1][0].data).toMatch(SOURCE_MAP);
    const bytes = fake.blobs.get(manifest.layers[1].digest)!.length;
    expect(logged).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`its layer \\d+ bytes, its JavaScript's ${bytes} bytes; its TypeScript: 1 \\.js file made$`)));
    logged.mockRestore();
  });

  it('keeps an image made with one layer while the registry has it, and makes it again with both when the registry lost it, the same each time', async () => {
    const before = await service({}, { maxFiles: 0 }).imageFor(ACCOUNT, TYPESCRIPT_SHA);
    expect(imageOf(row.imageDigest!).manifest.layers).toHaveLength(1);

    expect(await service().ensureImage(ACCOUNT, TYPESCRIPT_SHA)).toEqual({ reference: before, made: false, older: false });
    for (const key of [...fake.manifests.keys()]) fake.manifests.delete(key);
    const after = await service().ensureImage(ACCOUNT, TYPESCRIPT_SHA);
    expect(after.made).toBe(true);
    expect(after.reference).not.toBe(before);
    expect(imageOf(row.imageDigest!).manifest.layers).toHaveLength(2);

    for (const key of [...fake.manifests.keys()]) fake.manifests.delete(key);
    expect(await service().ensureImage(ACCOUNT, TYPESCRIPT_SHA)).toEqual({ reference: after.reference, made: true, older: false });
  });

  it('makes an image again, as this backend makes it, when its record says it holds less: made before records kept it, or of an older format; one of a later backend stays', async () => {
    // An image of the package's files alone, as images were before the JavaScript's layer, its record saying no format.
    const before = await service({}, { maxFiles: 0 }).imageFor(ACCOUNT, TYPESCRIPT_SHA);
    row.imageFormat = null;
    fake.requests.length = 0;

    const after = await service().ensureImage(ACCOUNT, TYPESCRIPT_SHA);

    expect(after).toEqual({ reference: expect.any(String), made: true, older: true });
    expect(after.reference).not.toBe(before);
    expect(imageOf(row.imageDigest!).manifest.layers).toHaveLength(2);
    expect(row.imageFormat).toBe(CODE_IMAGE_FORMAT);
    // Its record says what it holds: nothing asked of the registry about the old one.
    expect(fake.requests.filter((request) => request.method === 'GET' && request.path.includes('/manifests/'))).toEqual([]);
    expect(await service().ensureImage(ACCOUNT, TYPESCRIPT_SHA)).toEqual({ reference: after.reference, made: false, older: false });

    row.imageFormat = CODE_IMAGE_FORMAT - 1;
    expect(await service().ensureImage(ACCOUNT, TYPESCRIPT_SHA)).toEqual({ reference: after.reference, made: true, older: true });
    row.imageFormat = CODE_IMAGE_FORMAT + 1;
    expect(await service().ensureImage(ACCOUNT, TYPESCRIPT_SHA)).toEqual({ reference: after.reference, made: false, older: false });
    expect(row.imageFormat).toBe(CODE_IMAGE_FORMAT + 1);
  });

  it("names the package whose image a function's pods mount, by the reference its nodes pull, as the image's labels say: none for one the registry lost, nor another registry's", async () => {
    const image = await service().imageFor(ACCOUNT, SHA);
    // The other package's row.
    row = { id: 'p-2', imageDigest: null, imageFormat: null };
    const typescript = await service().imageFor(ACCOUNT, TYPESCRIPT_SHA);

    expect(await service().mountedPackage(image)).toBe(SHA);
    expect(await service().mountedPackage(typescript)).toBe(TYPESCRIPT_SHA);
    expect(await service().mountedPackage(image.replace('ff-dev-registry:5000/', 'registry.example:5000/'))).toBeUndefined();
    expect(await service().mountedPackage('ff-dev-registry:5000/library/busybox@sha256:' + 'b'.repeat(64))).toBeUndefined();
    for (const key of [...fake.manifests.keys()]) fake.manifests.delete(key);
    expect(await service().mountedPackage(image)).toBeUndefined();
  });

  it('deletes an image by its digest, which the registry collects after', async () => {
    await service().imageFor(ACCOUNT, SHA);

    await service().deleteImage(ACCOUNT, row.imageDigest!);

    expect(fake.manifests.has(`${codeRepository(ACCOUNT)}@${row.imageDigest}`)).toBe(false);
  });

  it("says, with 503, that a package can't run where FF has no registry; and deletes nothing there", async () => {
    const without = service({ registry: '', pullHost: '' });

    expect([without.available, service().available]).toEqual([false, true]);
    expect(() => without.assertAvailable()).toThrow(ServiceUnavailableException);
    await expect(without.imageFor(ACCOUNT, SHA)).rejects.toThrow("This FF has no code registry, so it can't deploy a function: its operator sets FF_CODE_REGISTRY (ADR 0003)");
    await expect(without.deleteImage(ACCOUNT, `sha256:${'0'.repeat(64)}`)).resolves.toBeUndefined();
  });

  it('leaves no working file behind, made or failed', async () => {
    const working = () => readdirSync(tmpdir()).filter((name) => name.startsWith('ff-image-'));
    const before = working();
    storage.getFile.mockImplementationOnce(async (_key: string, file: string) => copyFileSync('/nonexistent', file));

    await expect(service().imageFor(ACCOUNT, SHA)).rejects.toThrow();
    await service().imageFor(ACCOUNT, SHA);

    expect(working().filter((name) => !before.includes(name))).toEqual([]);
  });
});
