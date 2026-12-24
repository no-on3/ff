import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Repository } from 'typeorm';
import { ObjectStoreService } from '../object-store/object-store.service';
import { JavaScriptLimits, PackageJavaScript, describeJavaScript, javascriptOf } from './code-javascript';
import { CodeLayer, buildFilesLayer, packageLayer, readPackage } from './code-layer';
import { Package, packageKey } from './package.entity';
import { MEDIA_TYPES, Registry, bytesBlob, fileBlob } from './registry';

/** Where code images go, as the configuration gives it (FF_CODE_REGISTRY…): none without a registry. */
export interface CodeImagesSettings {
  /** The registry's URL, which the backend pushes to; empty: no function can be deployed. */
  registry: string;
  /** The registry's host, as the cluster's nodes pull from it. */
  pullHost: string;
  username: string;
  password: string;
}

/**
 * What this backend puts in a code image, as a number that grows each time it puts more: 1, the package's files; 2,
 * the JavaScript of its TypeScript too, in a layer of its own. A package's record keeps the number its image was made
 * with, and an image made with a smaller one is made again, at the function's next deploy or start, and by the hourly
 * restore, so that an update reaches every function, not only the code deployed after it.
 */
export const CODE_IMAGE_FORMAT = 2;

/** The format of an image whose record says none: made before the records kept one, of the package's files alone. */
const FORMAT_BEFORE_RECORDS = 1;

/** An account's code images: one repository each, a tag per package, its SHA-256 in hex. */
export const codeRepository = (accountId: string): string => `ff-code/${accountId}`;
const tagOf = (codeSha256: string): string => Buffer.from(codeSha256, 'base64').toString('hex');
/** The label of a code image's configuration that names its package, by its SHA-256 in base64. */
const CODE_SHA256_LABEL = 'ff.dev/code-sha256';

/** A pushed image: its digest, the size of the package's own layer, and what was made of its TypeScript, in a layer of its own of `javascriptSize` bytes. */
export interface PushedImage {
  digest: string;
  layerSize: number;
  javascript: PackageJavaScript;
  javascriptSize?: number;
}

/**
 * Makes a package's image from its zip, `zip` a file of `work`, and pushes it:
 * its layers, its configuration, then the manifest. Its first layer is the
 * package's files; a second one, when the package has TypeScript that the
 * runtime would transpile as it starts, holds the JavaScript of it
 * (code-javascript.ts). No time and no history in it: the same package makes
 * the same image.
 */
export async function pushCodeImage(registry: Registry, accountId: string, codeSha256: string, zip: string, work: string, limits: JavaScriptLimits): Promise<PushedImage> {
  const made: Array<{ file: string; layer: CodeLayer }> = [];
  const javascript = await readPackage(zip, async (files) => {
    made.push({ file: join(work, 'layer.tar.gz'), layer: await packageLayer(files, join(work, 'layer.tar.gz')) });
    return javascriptOf(files, limits);
  });
  if (javascript.files.size > 0) made.push({ file: join(work, 'javascript.tar.gz'), layer: await buildFilesLayer(javascript.files, join(work, 'javascript.tar.gz')) });
  const layers = made.map(({ layer }) => layer);
  const repository = codeRepository(accountId);
  for (const { file, layer } of made) await registry.pushBlob(repository, fileBlob(file, layer.digest, layer.size));
  const config = bytesBlob(
    Buffer.from(
      JSON.stringify({
        architecture: 'amd64',
        os: 'linux',
        config: { Labels: { 'ff.dev/account': accountId, [CODE_SHA256_LABEL]: codeSha256 } },
        rootfs: { type: 'layers', diff_ids: layers.map((layer) => layer.diffId) },
      }),
    ),
  );
  await registry.pushBlob(repository, config);
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: MEDIA_TYPES.manifest,
      config: { mediaType: MEDIA_TYPES.config, digest: config.digest, size: config.size },
      layers: layers.map((layer) => ({ mediaType: MEDIA_TYPES.layer, digest: layer.digest, size: layer.size })),
    }),
  );
  const digest = await registry.pushManifest(repository, tagOf(codeSha256), manifest);
  return { digest, layerSize: layers[0].size, javascript, javascriptSize: layers[1]?.size };
}

/**
 * Functions' code images (ADR 0003): a package's files as an image of one
 * layer, which the function's pods mount at /var/task on their runtime's image.
 * Made the first time a function names the package, from its zip in object
 * storage, pushed to the registry, and its digest kept with the package, with
 * what it holds (CODE_IMAGE_FORMAT); made again when the registry has lost it,
 * or part of it, or when it holds less than this backend puts in one: at a
 * deploy, and by the hourly restore (FunctionsService.restoreCodeImages). The
 * same backend makes the same image of a package.
 */
@Injectable()
export class CodeImagesService {
  private readonly logger = new Logger(CodeImagesService.name);
  private readonly settings: CodeImagesSettings;
  private readonly javascriptLimits: JavaScriptLimits;
  private readonly registry?: Registry;

  constructor(
    @InjectRepository(Package) private readonly packages: Repository<Package>,
    private readonly storage: ObjectStoreService,
    config: ConfigService,
  ) {
    this.settings = config.getOrThrow<CodeImagesSettings>('codeImages');
    this.javascriptLimits = config.getOrThrow<JavaScriptLimits>('codeJavaScript');
    if (this.settings.registry) {
      this.registry = new Registry(this.settings.registry, this.settings.username ? { username: this.settings.username, password: this.settings.password } : undefined);
    }
  }

  /** Whether this FF has a registry, which every function's code reaches its pods through. */
  get available(): boolean {
    return this.registry !== undefined;
  }

  /** 503 when this FF has no registry: no function's code can reach its pods, and its operator says where images go. */
  assertAvailable(): void {
    if (!this.registry) {
      throw new ServiceUnavailableException(
        "This FF has no code registry, so it can't deploy a function: its operator sets FF_CODE_REGISTRY (ADR 0003); in development, BE/.env.example names the one hack/k8s/registry-up.sh runs",
      );
    }
  }

  /**
   * The image that runs the account's package, by digest, as the cluster's
   * nodes pull it: made and pushed the first time, and again when the registry
   * doesn't have it whole.
   */
  async imageFor(accountId: string, codeSha256: string): Promise<string> {
    return (await this.ensureImage(accountId, codeSha256)).reference;
  }

  /**
   * The package's image, as imageFor gives it, and whether it was made now: the first time, because the registry had
   * lost it, or, `older`, because it held less than this backend puts in one. An image a later backend made, of a
   * larger format, is kept: two backends of an update, side by side, don't make it in turn.
   */
  async ensureImage(accountId: string, codeSha256: string): Promise<{ reference: string; made: boolean; older: boolean }> {
    this.assertAvailable();
    const registry = this.registry as Registry;
    const repository = codeRepository(accountId);
    const record = await this.packages.findOne({ where: { accountId, codeSha256 }, select: { id: true, imageDigest: true, imageFormat: true } });
    if (!record) throw new Error(`Account ${accountId} has no package ${codeSha256}`);
    const older = record.imageDigest !== null && (record.imageFormat ?? FORMAT_BEFORE_RECORDS) < CODE_IMAGE_FORMAT;
    if (record.imageDigest && !older && (await registry.hasImage(repository, record.imageDigest))) {
      return { reference: `${this.settings.pullHost}/${repository}@${record.imageDigest}`, made: false, older: false };
    }
    const digest = await this.make(registry, accountId, codeSha256);
    await this.packages.update({ id: record.id }, { imageDigest: digest, imageFormat: CODE_IMAGE_FORMAT });
    return { reference: `${this.settings.pullHost}/${repository}@${digest}`, made: true, older };
  }

  /**
   * The package whose image a function's pods mount, by the reference its nodes pull it with, as the image's own
   * labels name it, when the registry has the image whole. None for one it lost, and for one it can't have: another
   * registry's, or not a code image at all.
   */
  async mountedPackage(reference: string): Promise<string | undefined> {
    this.assertAvailable();
    const prefix = `${this.settings.pullHost}/`;
    if (!reference.startsWith(prefix)) return undefined;
    const [repository, digest] = reference.slice(prefix.length).split('@');
    if (!repository.startsWith('ff-code/') || !/^sha256:[0-9a-f]{64}$/.test(digest ?? '')) return undefined;
    const labels = await (this.registry as Registry).imageLabels(repository, digest);
    return labels?.[CODE_SHA256_LABEL];
  }

  /** Makes the package's image from its zip in object storage, and pushes it (pushCodeImage). Answers its digest. */
  private async make(registry: Registry, accountId: string, codeSha256: string): Promise<string> {
    const work = await mkdtemp(join(tmpdir(), 'ff-image-'));
    try {
      const zip = join(work, 'package.zip');
      await this.storage.getFile(packageKey(accountId, codeSha256), zip);
      const { digest, layerSize, javascript, javascriptSize } = await pushCodeImage(registry, accountId, codeSha256, zip, work, this.javascriptLimits);
      const javascriptLayer = javascriptSize === undefined ? '' : `, its JavaScript's ${javascriptSize} bytes`;
      const ofTypeScript = javascript.files.size + javascript.left.length > 0 ? `; its TypeScript: ${describeJavaScript(javascript)}` : '';
      this.logger.log(`Pushed the code image of package ${codeSha256} of account ${accountId}: ${codeRepository(accountId)}@${digest}, its layer ${layerSize} bytes${javascriptLayer}${ofTypeScript}`);
      return digest;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /** Deletes a package's image, its manifest, which the registry's garbage collection follows. Nothing without a registry. */
  async deleteImage(accountId: string, imageDigest: string): Promise<void> {
    await this.registry?.deleteManifest(codeRepository(accountId), imageDigest);
  }
}
