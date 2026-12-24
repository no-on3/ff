// Shared by the L3 suites that drive FunctionsService against the dev cluster
// (not part of the build: tsconfig.build.json excludes test-fixtures.ts).
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FindOperator } from 'typeorm';
import { awsEndpointsOf } from '../common/aws-endpoint';
import configuration from '../config/configuration';
import { EventFormat, Function, FunctionStatus, PackageType, Runtime } from './entities/function.entity';
import { EnvironmentDocument, FunctionEnvironmentValues, NO_ENVIRONMENT, isEmpty } from './environment';
import type { EnvironmentStore } from './environment.store';
import { InlinePackage, inlinePackage } from './inline-package';
import { codeRepository, pushCodeImage } from '../packages/code-images.service';
import type { CodeImagesService } from '../packages/code-images.service';
import { FunctionKeys } from '../storage/function-keys.service';
import type { FunctionRef, FunctionWorkload, Orchestrator, WorkloadInstances } from '../orchestrator/orchestrator.types';
import type { PackagesService } from '../packages/packages.service';
import { Registry } from '../packages/registry';

/** The column defaults of a new function, as the database sets them (see the migrations). */
export const FUNCTION_DEFAULTS: Partial<Function> = {
  status: FunctionStatus.CREATING,
  minInstances: 0,
  maxInstances: 3,
  scaleToZero: true,
  eventFormat: EventFormat.LAMBDA,
  packageType: PackageType.INLINE,
  handler: 'function.handler',
  awsEndpoints: awsEndpointsOf(),
};


/** Whether a row's value meets a condition of TypeORM's, as PostgreSQL decides it: a value, a time, or Not, IsNull or LessThan of one. */
export function meetsCondition(value: unknown, condition: unknown): boolean {
  if (condition instanceof FindOperator) {
    if (condition.type === 'not') return !meetsCondition(value, condition.value);
    if (condition.type === 'isNull') return value === null || value === undefined;
    if (condition.type === 'lessThan') return value instanceof Date && value.getTime() < (condition.value as Date).getTime();
    throw new Error(`no ${condition.type} here`);
  }
  if (condition instanceof Date) return value instanceof Date && value.getTime() === condition.getTime();
  return value === condition;
}

/** Whether a row meets each of a condition's values; an undefined one is no condition, as TypeORM leaves it out. */
export const meetsWhere = (row: object, where: object): boolean =>
  Object.entries(where).every(([field, wanted]) => wanted === undefined || meetsCondition((row as Record<string, unknown>)[field], wanted));

/**
 * A repository that keeps rows in memory and, like a database, hands out copies
 * and fills in column defaults (pass the entity's, e.g. FUNCTION_DEFAULTS).
 */
export class MemoryRepository<T extends { id?: string }> {
  readonly rows = new Map<string, T>();

  constructor(private readonly defaults: Partial<T> = {}) {}

  create(values: Partial<T>): T {
    return { ...this.defaults, ...values } as T;
  }

  async save(entity: T): Promise<T> {
    entity.id ??= randomUUID();
    Object.assign(entity, { updatedAt: new Date() });
    this.rows.set(entity.id, { ...entity });
    return entity;
  }

  /**
   * A new row, as Repository.insert writes it, without save()'s lookup first: the ID and the creation's time, which
   * the database makes, set on the entity as TypeORM sets them.
   */
  async insert(entity: T): Promise<void> {
    entity.id ??= randomUUID();
    const now = new Date();
    Object.assign(entity, { createdAt: (entity as { createdAt?: Date }).createdAt ?? now, updatedAt: now });
    this.rows.set(entity.id, { ...entity });
  }

  /** The first row that meets every value of `where`, as the account-scoped queries need. */
  async findOne(options: { where: object }): Promise<T | null> {
    const [row] = await this.find(options);
    return row ?? null;
  }

  /** Rows that meet every value of `where`, as PostgreSQL decides it: see meetsCondition. */
  async find(options: { where?: object } = {}): Promise<T[]> {
    return [...this.rows.values()].filter((row) => meetsWhere(row, options.where ?? {})).map((row) => ({ ...row }));
  }

  /**
   * A conditional UPDATE, as TypeORM runs it: the rows that meet `where`, an array of conditions an OR, changed, their
   * update time with them; how many.
   */
  async update(where: object | object[], changes: Partial<T>): Promise<{ affected: number }> {
    const conditions = Array.isArray(where) ? where : [where];
    let affected = 0;
    for (const [id, row] of this.rows) {
      if (!conditions.some((condition) => meetsWhere(row, condition))) continue;
      this.rows.set(id, { ...row, ...changes, updatedAt: new Date() });
      affected++;
    }
    return { affected };
  }

  /** Whether a row matches, as the name checks ask: EntityManager.existsBy. */
  async existsBy(_target: unknown, where: Partial<T>): Promise<boolean> {
    return (await this.find({ where })).length > 0;
  }

  /**
   * Enough of TypeORM's EntityManager for FunctionsService: its lookups, its conditional updates, which take a function
   * for a change and end it, and its transactions, the create and the end of an invocation, which get the same
   * manager: one process, so locks are ignored. Another table's
   * rows, such as a function's versions, are none: this repository holds the functions alone.
   */
  get manager() {
    const manager = {
      query: async () => [],
      find: async () => [],
      countBy: async (_target: unknown, where: Partial<T>) => (await this.find({ where })).length,
      existsBy: (target: unknown, where: Partial<T>) => this.existsBy(target, where),
      findOne: async (_target: unknown, options: { where: object }) => this.findOne(options),
      findOneByOrFail: async (_target: unknown, where: object) => {
        const row = await this.findOne({ where });
        if (!row) throw new Error(`no row meets ${JSON.stringify(where)}`);
        return row;
      },
      save: async (_target: unknown, entity: T) => this.save(entity),
      update: async (_target: unknown, where: object | object[], changes: Partial<T>) => this.update(where, changes),
      transaction: async <R>(work: (manager: unknown) => Promise<R>): Promise<R> => work(manager),
    };
    return manager;
  }

  async remove(entity: T): Promise<T> {
    this.rows.delete(entity.id as string);
    return entity;
  }

  byName(name: string): T {
    const row = [...this.rows.values()].find((r) => (r as { name?: string }).name === name);
    if (!row) throw new Error(`no record named ${name}`);
    return { ...row };
  }
}

/** Waits for a check to pass, trying it each `everyMs`, until `timeoutMs`. */
export async function eventually(check: () => Promise<boolean>, timeoutMs: number, everyMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
}

/**
 * Functions' environments kept in memory, unsealed, for the suites that don't
 * test how they are stored: what each function was saved with, by its ID.
 */
export function memoryEnvironments(): EnvironmentStore & { saved: Map<string, FunctionEnvironmentValues> } {
  const saved = new Map<string, FunctionEnvironmentValues>();
  const store = {
    saved,
    load: async (functionId: string) => saved.get(functionId) ?? NO_ENVIRONMENT,
    save: async (fn: { id: string }, environment: FunctionEnvironmentValues) => {
      if (isEmpty(environment)) saved.delete(fn.id);
      else saved.set(fn.id, environment);
    },
    // A version's environment, which a test keeps as the document itself, unsealed.
    openVersion: (_functionId: string, version: number, sealed: EnvironmentDocument | null | undefined): FunctionEnvironmentValues =>
      sealed ? { revision: `v${version}`, variables: sealed.variables ?? {}, secrets: sealed.secrets ?? {} } : NO_ENVIRONMENT,
  };
  return store as unknown as EnvironmentStore & { saved: Map<string, FunctionEnvironmentValues> };
}

const noUpload = () => {
  throw new Error('this test uploads no package');
};
/** What a test's packages service has of uploads: none to name, and none of the account's code counted against its plan. */
const NO_UPLOADS = { name: noUpload, namedBytes: async () => 0 };

/** FF without functions' keys to buckets, as where the front door has no address for functions: none made, none to revoke nor renew. */
export function noFunctionKeys(): FunctionKeys {
  return { credentialsFor: async () => undefined, revoke: async () => undefined, isDue: async () => false } as unknown as FunctionKeys;
}

/**
 * The packages and code images of a FunctionsService whose orchestrator is a
 * fake, which never pulls an image: inline code's image is a name, made up of
 * its package's SHA-256, and no function names an uploaded package.
 */
export function noPackages(): [PackagesService, CodeImagesService] {
  const images = {
    assertAvailable: () => undefined,
    imageFor: async (accountId: string, codeSha256: string) =>
      `registry.test/${codeRepository(accountId)}@sha256:${Buffer.from(codeSha256, 'base64').toString('hex')}`,
  };
  return [{ ...NO_UPLOADS, storeInline: async () => undefined } as unknown as PackagesService, images as unknown as CodeImagesService];
}

/** The development registry, which hack/k8s/registry-up.sh runs, as the backend pushes to it and the cluster's node pulls from it. */
const DEV_REGISTRY = process.env.FF_CODE_REGISTRY ?? 'http://127.0.0.1:5056';
const DEV_REGISTRY_PULL = process.env.FF_CODE_REGISTRY_PULL ?? 'ff-dev-registry:5000';
/** The limits on the JavaScript an image holds beside its package, as the backend has them by default. */
const JAVASCRIPT_LIMITS = configuration({ FF_AUTH_MODE: 'dev', FF_DEV_ACCOUNT_ID: '000000000001' }).codeJavaScript;

/**
 * Pushes a package's image to the development registry: its reference, by digest, as the node pulls it. The cold start
 * benchmark pushes its zips' images with it too.
 */
export async function pushToDevRegistry(accountId: string, built: Pick<InlinePackage, 'zip' | 'codeSha256'>): Promise<string> {
  const work = mkdtempSync(join(tmpdir(), 'ff-test-image-'));
  try {
    const zip = join(work, 'package.zip');
    writeFileSync(zip, built.zip);
    const { digest } = await pushCodeImage(new Registry(DEV_REGISTRY), accountId, built.codeSha256, zip, work, JAVASCRIPT_LIMITS);
    return `${DEV_REGISTRY_PULL}/${codeRepository(accountId)}@${digest}`;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Inline code's image, real, in the development registry: for the cluster's tests of the orchestrator. */
export function inlineCodeImage(code: string, runtime: Runtime, accountId: string): Promise<string> {
  return pushToDevRegistry(accountId, inlinePackage(code, runtime));
}

/**
 * The packages and code images of a FunctionsService that drives the dev
 * cluster: inline code's images made and pushed to the development registry,
 * as the backend makes them, its packages kept in memory; no uploaded package.
 */
export function clusterImages(): [PackagesService, CodeImagesService] {
  const zips = new Map<string, Buffer>();
  const packages = {
    ...NO_UPLOADS,
    storeInline: async (_accountId: string, built: InlinePackage) => void zips.set(built.codeSha256, built.zip),
  };
  const images = {
    assertAvailable: () => undefined,
    imageFor: async (accountId: string, codeSha256: string) => {
      const zip = zips.get(codeSha256);
      if (!zip) throw new Error(`no package ${codeSha256} was stored`);
      return pushToDevRegistry(accountId, { zip, codeSha256 });
    },
  };
  return [packages as unknown as PackagesService, images as unknown as CodeImagesService];
}

/**
 * The cluster as L2's specs read and write it, in place of Kubernetes: each
 * Deployment's instances, what its template holds, and its pods'; and what was
 * asked of it.
 */
export class StandInCluster {
  readonly deployments = new Map<string, WorkloadInstances>();
  /** Pods told to stop, by function: the revision each still runs with. */
  readonly stopping = new Map<string, string[]>();
  /** What was asked, in order: `renew <name>`, `wait <name>`, `scale <name> <instances>`. */
  readonly asked: string[] = [];
  /** A function whose rollouts the cluster refuses. */
  refusing?: string;

  static nameOf(fn: Pick<FunctionWorkload, 'id' | 'version'>): string {
    return fn.version === undefined ? fn.id : `${fn.id}-v${fn.version}`;
  }

  /** The Deployment of the workload, as the workload's template makes it. */
  hold(fn: FunctionWorkload, desired = 1): void {
    this.deployments.set(StandInCluster.nameOf(fn), {
      functionId: fn.id,
      version: fn.version,
      desired,
      ready: desired,
      revision: fn.environment?.revision,
      codeImage: fn.codeImage,
    });
  }

  of(fn: Pick<FunctionWorkload, 'id' | 'version'>): WorkloadInstances | undefined {
    return this.deployments.get(StandInCluster.nameOf(fn));
  }

  orchestrator(): Orchestrator {
    const refuse = (fn: FunctionRef) => {
      if (fn.id === this.refusing) throw new Error('the API server is down');
    };
    return {
      deploy: async (fn: FunctionWorkload) => {
        refuse(fn);
        this.hold(fn);
      },
      update: async (fn: FunctionWorkload) => {
        refuse(fn);
        this.hold(fn, this.of(fn)?.desired ?? 1);
      },
      deployVersion: async (fn: FunctionWorkload) => this.hold(fn),
      labelLatest: async () => undefined,
      waitUntilReady: async (fn: FunctionWorkload, _timeoutMs: number, options?: { replacedMayAnswer?: boolean }) =>
        void this.asked.push(`wait ${StandInCluster.nameOf(fn)}${options?.replacedMayAnswer ? ', the pods replaced answering on' : ''}`),
      workloads: async (fn?: FunctionRef) => [...this.deployments.values()].filter((held) => !fn || held.functionId === fn.id),
      scale: async (fn: FunctionWorkload, instances: number) => {
        const held = this.of(fn);
        if (!held) throw new Error(`deployments.apps "${StandInCluster.nameOf(fn)}" not found`);
        Object.assign(held, { desired: instances, ready: instances });
        this.asked.push(`scale ${StandInCluster.nameOf(fn)} ${instances}`);
      },
      // Each Deployment's pods run what its template holds; those told to stop, what they had.
      podRevisions: async (fn: FunctionRef) => [
        ...[...this.deployments.values()].filter((held) => held.functionId === fn.id).flatMap((held) => Array<string>(held.desired).fill(held.revision ?? '')),
        ...(this.stopping.get(fn.id) ?? []),
      ],
      renewEnvironment: async (fn: FunctionWorkload) => {
        refuse(fn);
        const held = this.of(fn);
        if (!held) return false;
        this.asked.push(`renew ${StandInCluster.nameOf(fn)}`);
        this.hold(fn, held.desired);
        return true;
      },
    } as unknown as Orchestrator;
  }
}
