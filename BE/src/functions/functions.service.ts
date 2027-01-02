import {
  BadRequestException,
  ConflictException,
  HttpStatus,
  Inject,
  Injectable,
  HttpException,
  InternalServerErrorException,
  Logger,
  MessageEvent,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { Observable } from 'rxjs';
import { EntityManager, FindOptionsWhere, In, IsNull, Not, QueryDeepPartialEntity, Repository } from 'typeorm';
import { MetricsService } from '../metrics/metrics.service';
import { ObjectStoreService, StoredObjectMissingError } from '../object-store/object-store.service';
import { jsonBytes } from '../common/byte-limits';
import { describeError } from '../common/describe-error';
import { withJobLock } from '../database/job-lock';
import { readyTimeoutMs } from '../orchestrator/ready-timeout';
import {
  FunctionRuntimeError,
  FunctionThrottledError,
  FunctionTimeoutError,
  InvalidLogCursorError,
  LogStoreUnavailableError,
  initMsOf,
} from '../orchestrator/orchestrator.errors';
import { FunctionWorkload, InvokeOptions, ORCHESTRATOR, Orchestrator, QuotaAmounts, WorkloadInstances } from '../orchestrator/orchestrator.types';
import { PlanView } from '../plans/plan-limits';
import { PlansService } from '../plans/plans.service';
import { AuditService } from '../audit/audit.service';
import { UsageStatus } from '../usage/usage-record.entity';
import { failureStatus, usageRecord } from '../usage/usage';
import { UsageService } from '../usage/usage.service';
import { CreditService } from '../billing/credit.service';
import { FunctionCredentials, FunctionKeys } from '../storage/function-keys.service';
import { CreateFunctionDto } from './dto/create-function.dto';
import { FunctionLogsQuery, FunctionLogsStreamQuery, FunctionLogsView } from './dto/function-logs.dto';
import { ListInvocationsQuery } from './dto/list-invocations.dto';
import { UpdateFunctionDto } from './dto/update-function.dto';
import { ScalingConfig, UpdateScalingConfigDto } from './dto/update-scaling-config.dto';
import { SecretsView } from './dto/secrets.dto';
import { FunctionInvocation, InvocationSource, InvocationStatus, InvocationTrigger } from './entities/function-invocation.entity';
import { awsEndpointsOf } from '../common/aws-endpoint';
import { EventFormat, Function, FunctionStatus, PackageType, Runtime, UpdateStatus } from './entities/function.entity';
import {
  ChangeOutcome,
  ChangeUnderWay,
  ChangeUnderWayException,
  SUCCEEDED,
  changeBoundMs,
  endChange,
  endedAs,
  failedFor,
  isUnderWay,
  revisionMoved,
  takeFunction,
} from './change-under-way';
import { FunctionUrl } from './entities/function-url.entity';
import { FunctionAlias } from './entities/function-alias.entity';
import { FunctionVersion } from './entities/function-version.entity';
import { Schedule } from '../schedules/schedule.entity';
import {
  FunctionEnvironmentValues,
  NO_ENVIRONMENT,
  StoredSecret,
  changedSecrets,
  combinedProblems,
  isEmpty,
  newRevision,
  processEnvironment,
  sameVariables,
  secretsView,
  storedSecrets,
  variableChanges,
  withSecrets,
} from './environment';
import { EnvironmentStore } from './environment.store';
import { DEFAULT_HANDLER, handlerProblem, inlineCodeFacts, packageHandlerProblem } from './code-package';
import { inlinePackage, oneFileZip } from './inline-package';
import { lambdaJavaScript } from './lambda-javascript';
import { CodeImagesService } from '../packages/code-images.service';
import { RegistryError } from '../packages/registry';
import { packageKey } from '../packages/package.entity';
import { PackagesService } from '../packages/packages.service';
import { callersFailure, failureResponse, platformFailure } from './failures';
import { keptJson, keptText } from './history';
import { liveTail } from './live-tail';
import { logsQuery } from './logs-window';
import { MAX_INPUT_BYTES } from './limits';
import { functionNotFound, noSuchAlias, noSuchVersion } from './function-not-found';
import { callsKept, drawVersion, parseQualifier } from './qualifier';
import { newTraceId } from './trace';

/** Fields whose change requires rolling out a new version of the function; so does a change of its environment. */
const ROLLOUT_FIELDS = ['code', 'codeSha256', 'runtime', 'handler', 'memory', 'timeout', 'eventFormat', 'awsEndpoints'] as const;

/** Whether a change sends a field another value than the function's: a list, such as its endpoints, by what it holds. */
const sendsOther = (value: unknown, current: unknown): boolean =>
  value !== undefined && (Array.isArray(value) && Array.isArray(current) ? value.join() !== current.join() : value !== current);

/** The advisory lock the restore of lost code images holds: one backend runs it at a time. */
const RESTORE_LOCK = 'ff_code_images_restore';

/** A package, by its account and SHA-256, as a key. */
const packageRef = (accountId: string, codeSha256: string): string => `${accountId}/${codeSha256}`;

/** What one restore of code images did (FunctionsService.restoreCodeImages). */
export interface CodeImagesRestore {
  /** The packages that functions name, each checked in the registry. */
  packages: number;
  /** Their images made again: the registry hadn't them whole. */
  imagesMade: number;
  /** Their images made again as this backend makes them: they held less, made before an update that puts more in one. */
  imagesUpdated: number;
  /** One-file packages' zips made again of their function's code: object storage had lost them. */
  zipsMade: number;
  /** Working functions rolled out with their package's image: their pods mounted one the registry had lost, or an older one. */
  rolledOut: number;
  /** Packages and functions that couldn't be restored, each logged: the next run tries again. */
  failures: number;
}

/** A function as the API answers it: its record and its variables. Its secrets' values are never part of it. */
export type FunctionView = Function & { environment: Record<string, string> };

/**
 * What Lambda's operations give a function beside FF's fields: its description, the role it names, kept with no
 * effect, and its dead-letter queue's or topic's ARN, null for none.
 */
export interface LambdaFields {
  description?: string;
  role?: string;
  deadLetterTargetArn?: string | null;
}

/**
 * The fields of a create or an update that the API's controller handles
 * itself: Lambda's, checked and sent as LambdaFields, and the tags, put once
 * the change is live.
 */
type HandledByTheController = 'description' | 'deadLetterTargetArn' | 'tags';
export type NewFunction = Omit<CreateFunctionDto, HandledByTheController>;
export type FunctionChange = Omit<UpdateFunctionDto, HandledByTheController>;

/** An update's Lambda fields, and the RevisionId its caller read: refused once another change came since, as Lambda's. */
export interface LambdaUpdateFields extends LambdaFields {
  revisionId?: string;
}

/** What is done with a function once its change is live, in the transaction that says so: Lambda's Publish makes a version. */
export type WhenLive = (manager: EntityManager, function_: Function) => Promise<unknown>;

/**
 * A change started, its function held, its rollout still to run: Lambda's
 * operations answer then, and FF's API once it ends.
 */
export interface StartedChange {
  /** The function as the change makes it, under way: its record says so once the change is live. */
  function_: Function;
  /** Its environment after the change. */
  environment: FunctionEnvironmentValues;
  /** Whether a new version rolls out: a change of the record alone is saved at once. */
  rollsOut: boolean;
  /**
   * Rolls the change out and waits for an instance, then saves it, with what
   * `whenLive` does; its failure thrown as FF's API answers it, the change
   * rolled back, or its function in ERROR.
   */
  rollOut(whenLive?: WhenLive): Promise<FunctionView>;
}

/** A change taken in hand, whose run ends it: with the record and the environment it saved. */
interface HeldChange {
  function_: Function;
  environment: FunctionEnvironmentValues;
  rollsOut: boolean;
  run(whenLive?: WhenLive): Promise<{ saved: Function; environment: FunctionEnvironmentValues }>;
}

/** A change's function deleted, or taken over by another change past its bound: what came since stands. */
const changedMeanwhile = (name: string): ConflictException =>
  new ConflictException(`The function ${name} was deleted or changed while this change ran: read it again`);

/** The answer for a function: a copy of its record, with its variables. */
function viewOf(function_: Function, environment: FunctionEnvironmentValues): FunctionView {
  return { ...function_, environment: { ...environment.variables } };
}

/**
 * The function as the orchestrator runs it: its record, its code's image, and
 * what its process gets: its variables and secrets, and its key to its
 * account's buckets with the region and the endpoints, under names FF
 * reserves. A new key, or an endpoint more or less, is a new version, as a new
 * environment is: the credentials' revision joins the environment's, so that
 * the pods roll out with it.
 */
export function workloadOf(function_: Function, environment: FunctionEnvironmentValues, codeImage: string, credentials?: FunctionCredentials): FunctionWorkload {
  const values = { ...processEnvironment(environment), ...credentials?.variables };
  const revision = [environment.revision, credentials?.revision].filter(Boolean).join('.');
  return { ...function_, environment: Object.keys(values).length > 0 ? { revision, values } : undefined, codeImage };
}

/**
 * What of a workload's revision is its environment's, without its key's: workloadOf joins the two with a dot, an
 * environment's being hexadecimal and a key's starting with its ID, AKFF.
 */
function environmentPart(revision: string | undefined): string {
  const [first = ''] = (revision ?? '').split('.');
  return first.startsWith('AKFF') ? '' : first;
}

/**
 * Whether a Deployment's template runs the workload but for its key: the same code image and the same environment,
 * which a renewal may roll onto the new key. Another is an update's under way, or one that failed, whose own rollout
 * gives the pods the current key.
 */
export function differsByKeyAlone(template: Pick<WorkloadInstances, 'revision' | 'codeImage'>, workload: FunctionWorkload): boolean {
  return template.codeImage === workload.codeImage && environmentPart(template.revision) === environmentPart(workload.environment?.revision);
}

/** A function's code, as its record keeps it. */
type CodeFields = Pick<Function, 'packageType' | 'code' | 'codeSha256' | 'codeSize'>;

/** What a call runs, as the qualifier it named chose it: a version as published, or $LATEST without one; and the alias it named. */
export interface CallTarget {
  version?: FunctionVersion;
  alias?: string;
}

/** What runs a call: its function as it is, or as a version froze it. */
type Running = Function & { version?: number };

/**
 * A version as its calls run it: its function, with the code and settings the
 * version froze, and no warm instance, which stay $LATEST's.
 */
export function versionRun(function_: Function, version: FunctionVersion): Running {
  return {
    ...function_,
    runtime: version.runtime,
    handler: version.handler,
    packageType: version.packageType,
    code: version.code,
    codeSha256: version.codeSha256,
    codeSize: version.codeSize,
    packageSha256: version.packageSha256,
    memory: version.memory,
    timeout: version.timeout,
    eventFormat: version.eventFormat,
    awsEndpoints: version.awsEndpoints,
    minInstances: 0,
    version: version.version,
  };
}

/** An environment with these variables, and a new revision when there is anything: a change rolls out. */
function withVariables(environment: FunctionEnvironmentValues, variables: Record<string, string>): FunctionEnvironmentValues {
  const next = { ...environment, variables: { ...variables } };
  return { ...next, revision: isEmpty(next) ? '' : newRevision() };
}

/** A name that is a variable and a secret, or more than 4 KB between them: 400, before anything changes. */
function refuseCombined(environment: FunctionEnvironmentValues): void {
  const problems = combinedProblems(environment);
  if (problems.length) throw new BadRequestException(problems);
}

/** A handler its function can't have, for its runtime and package: 400, before anything changes. */
function refuseHandler(handler: string, runtime: Runtime, packageType: PackageType): void {
  const problem = handlerProblem(handler, runtime, packageType);
  if (problem) throw new BadRequestException([problem]);
}

/** A function's environment before a change, and after it: the same object when the change leaves it alone. */
interface EnvironmentChange {
  before: FunctionEnvironmentValues;
  after: FunctionEnvironmentValues;
}

/** The fields of a function a change asks for, without its environment; with new code, how it comes, its hash and size. */
type FieldChanges = Omit<FunctionChange, 'environment'> &
  Partial<CodeFields> &
  LambdaFields & { packageSha256?: string; revisionId?: string };

/** Each secret's value, by name: to tell which changed, for the audit log, which keeps only the names. */
const valuesOf = (secrets: Record<string, StoredSecret>): Record<string, string> =>
  Object.fromEntries(Object.entries(secrets).map(([name, secret]) => [name, secret.value]));

/**
 * A call's outcome: the invocation as kept, and the function's output, as a
 * value and as its runtime sent it, or why the call failed: the error, and what
 * its caller may see of it. The call's last 4 KB of log, when it asked for them
 * and its runtime gave them.
 */
export type CallOutcome = { invocation: FunctionInvocation; logResult?: string } & (
  | { ok: true; output: unknown; outputJson?: string }
  | { ok: false; error: unknown; visible: string }
);

/** What a call asks of the runtime, as Lambda's Invoke asks it: the call's log back, and the caller's ClientContext for the handler. */
export type CallAsks = Pick<InvokeOptions, 'logTail' | 'clientContext'>;

/** A message without its final period, to continue it with another sentence. */
const clause = (message: string): string => message.replace(/\.\s*$/, '');

/** Why a function whose calls are stopped refuses each, as Lambda throttles a reserved concurrency of 0. */
export const CALLS_STOPPED =
  "The function's reserved concurrency is 0: it takes no call until PutFunctionConcurrency reserves more, or DeleteFunctionConcurrency none.";

/** The values a request sets that the account's plan limits (D5). */
type Sized = Partial<Pick<Function, 'memory' | 'timeout' | 'minInstances' | 'maxInstances'>>;

/**
 * What the account's plan refuses in these values, each naming the plan's limit.
 * Only values that change are checked: a function keeps what an older, larger
 * plan gave it until it is changed.
 */
export function planProblems(plan: PlanView, change: Sized, current: Sized = {}): string[] {
  const { limits, name } = plan;
  const changes = (field: keyof Sized) => change[field] !== undefined && change[field] !== current[field];
  const problems: string[] = [];
  if (changes('memory') && (change.memory as number) > limits.memoryMb) {
    problems.push(`memory must be at most ${limits.memoryMb} MB on the ${name} plan`);
  }
  if (changes('timeout') && (change.timeout as number) > limits.timeoutSeconds) {
    problems.push(`timeout must be at most ${limits.timeoutSeconds} s on the ${name} plan`);
  }
  for (const field of ['minInstances', 'maxInstances'] as const) {
    if (changes(field) && (change[field] as number) > limits.instancesPerFunction) {
      problems.push(`${field} must be at most ${limits.instancesPerFunction} on the ${name} plan`);
    }
  }
  return problems;
}

function refuseOverPlan(plan: PlanView, change: Sized, current?: Sized): void {
  const problems = planProblems(plan, change, current);
  if (problems.length) throw new BadRequestException(problems);
}

const MB = 1_048_576;

/**
 * As Lambda's CodeStorageExceededException: the packages the account's
 * functions and versions would name, each once, hold more than its plan keeps.
 * Undefined while they fit.
 */
export function codeStorageRefusal(plan: PlanView, bytes: number): BadRequestException | undefined {
  const allowed = plan.limits.codeStorageMb;
  if (bytes <= allowed * MB) return undefined;
  return new BadRequestException({
    statusCode: HttpStatus.BAD_REQUEST,
    error: 'CodeStorageExceededException',
    message:
      `The ${plan.name} plan keeps ${allowed} MB of code an account, the packages its functions and versions name, each once: ` +
      `this would make ${Math.ceil(bytes / MB)} MB. Delete the versions and functions you no longer need, then try again`,
  });
}

/**
 * Locks the account's row until the transaction ends. Every create and rename
 * takes it, so they run one at a time per account: the plan's count and the
 * name each one checks stay true until it saves.
 */
function lockAccount(manager: EntityManager, accountId: string): Promise<unknown> {
  return manager.query('SELECT 1 FROM "accounts" WHERE "id" = $1 FOR NO KEY UPDATE', [accountId]);
}

/** Whether another of the account's functions has this name. */
function nameInUse(manager: EntityManager, accountId: string, name: string, otherThan?: string): Promise<boolean> {
  return manager.existsBy(Function, { accountId, name, ...(otherThan ? { id: Not(otherThan) } : {}) });
}

/** The answer when another of the account's functions has the name. */
function nameTaken(name: string): ConflictException {
  return new ConflictException(`A function named "${name}" already exists in this account: choose another name, or change that function`);
}

/** How a save goes on when the new name was taken since the update checked it. */
type WhenNameTaken = 'refuse' | 'keepOldName';

/** What the end of a change saves beside the record: the name it had, and what to do if another took the new one; its new environment; what `whenLive` does. */
interface EndSaving {
  previousName: string;
  whenTaken: WhenNameTaken;
  environment?: FunctionEnvironmentValues;
  whenLive?: WhenLive;
}

/** Lambda's fields an update sends, as the record's changes. */
const lambdaChanges = ({ description, role, deadLetterTargetArn }: LambdaFields): LambdaFields => ({
  ...(description !== undefined ? { description } : {}),
  ...(role !== undefined ? { role } : {}),
  ...(deadLetterTargetArn !== undefined ? { deadLetterTargetArn } : {}),
});

/**
 * The function lifecycle (client-readiness plan, P-03). A function's record and
 * its Deployment always describe the same version:
 * - create: ACTIVE once an instance is ready; otherwise ERROR with the diagnosis,
 *   and scaled to zero so a pod that can't start doesn't hold the quota;
 * - update: rolled out and checked on a real instance, even at zero. A failure
 *   rolls back to the working version; a function that had none (not ACTIVE)
 *   keeps the attempt and its diagnosis instead. A success makes it ACTIVE.
 *
 * Every method acts for one account (P-10, D4): it takes the account ID, every
 * query includes it, and another account's function is not found. The account's
 * plan limits what it may create and change (P-15, D5), and the audit log
 * records each change (P-17). Failures
 * show the function's own errors as they are, and platform failures as a
 * generic message with the request ID (failures.ts).
 */
@Injectable()
export class FunctionsService {
  private readonly logger = new Logger(FunctionsService.name);

  constructor(
    @InjectRepository(Function)
    private functionsRepository: Repository<Function>,
    @InjectRepository(FunctionInvocation)
    private invocationsRepository: Repository<FunctionInvocation>,
    private objectStore: ObjectStoreService,
    @Inject(ORCHESTRATOR) private orchestrator: Orchestrator,
    private configService: ConfigService,
    private metricsService: MetricsService,
    private plans: PlansService,
    private audit: AuditService,
    private usage: UsageService,
    private credit: CreditService,
    private environments: EnvironmentStore,
    private packages: PackagesService,
    private codeImages: CodeImagesService,
    private functionKeys: FunctionKeys,
  ) {}

  /**
   * The function as its pods run it, with its key to its account's buckets, made at its first deploy, and its last
   * version's number, which its record isn't read with: once it has one, $LATEST's pods and Service keep a label of
   * their own, which a rollout without it would take off, its Service then sending calls to a version's pods too.
   */
  private async workload(function_: Function, environment: FunctionEnvironmentValues, codeImage: string): Promise<FunctionWorkload> {
    const lastVersion = function_.lastVersion ?? (await this.lastVersionOf(function_.id));
    return workloadOf({ ...function_, lastVersion }, environment, codeImage, await this.functionKeys.credentialsFor(function_));
  }

  /** The number of the function's last version published; 0 for none, or for a function not saved yet. */
  private async lastVersionOf(id: string): Promise<number> {
    const row = await this.functionsRepository.manager.findOne(Function, { where: { id }, select: { id: true, lastVersion: true } });
    return row?.lastVersion ?? 0;
  }

  private readyTimeoutMs(): number {
    return readyTimeoutMs(this.configService);
  }

  /** How long a change holds its function at most: past that, it was stopped, and another may take the function. */
  private changeBound(): number {
    return changeBoundMs(this.readyTimeoutMs());
  }

  /** Creates a function and rolls it out, answering once it is ACTIVE; ERROR answers its diagnosis, the function kept. */
  async create(accountId: string, createFunctionDto: NewFunction): Promise<FunctionView> {
    return (await this.startCreate(accountId, createFunctionDto)).rollOut();
  }

  /**
   * A create's first half: the function checked against the plan and the
   * account's other functions, its code's image made, its record saved
   * CREATING, with Lambda's fields when Lambda's CreateFunction made it, held
   * by its create until it ends. Its rollout is the second half, which that
   * operation doesn't wait for.
   */
  async startCreate(accountId: string, createFunctionDto: NewFunction, lambda: LambdaFields = {}): Promise<StartedChange> {
    const plan = await this.plans.forAccount(accountId);
    refuseOverPlan(plan, createFunctionDto);
    const { environment: variables, secrets, ...fields } = createFunctionDto;
    const handler = fields.handler ?? DEFAULT_HANDLER;
    const code = await this.codeOf(accountId, fields, handler, fields.runtime);
    await this.refuseOverCodeStorage(plan, accountId, fields.runtime, code);
    const environment = withSecrets(withVariables(NO_ENVIRONMENT, variables ?? {}), storedSecrets(secrets ?? {}, new Date()));
    refuseCombined(environment);
    // The code's image before anything is saved: without it, there is no function to keep.
    const { codeImage, packageSha256 } = await this.codeImageOf({ accountId, runtime: fields.runtime, ...code });
    const function_ = this.functionsRepository.create({
      ...fields,
      handler,
      awsEndpoints: awsEndpointsOf(fields.awsEndpoints),
      ...code,
      packageSha256,
      accountId,
      description: lambda.description ?? '',
      role: lambda.role ?? null,
      deadLetterTargetArn: lambda.deadLetterTargetArn ?? null,
      status: FunctionStatus.CREATING,
      updateStatus: UpdateStatus.IN_PROGRESS,
      updateStartedAt: new Date(),
    });
    const saved = await this.insertWithinPlan(plan, function_, environment);
    const change = { functionId: saved.id, startedAt: saved.updateStartedAt as Date };
    return { function_: saved, environment, rollsOut: true, rollOut: (whenLive) => this.rollOutCreated(saved, environment, codeImage, change, whenLive) };
  }

  /**
   * A create's second half: the function deployed, then ACTIVE once an
   * instance is ready; otherwise ERROR with the diagnosis, scaled to zero so a
   * pod that can't start doesn't hold the quota, and the failure thrown, the
   * function's ID in it, so the caller fixes it rather than create it again.
   */
  private async rollOutCreated(
    function_: Function,
    environment: FunctionEnvironmentValues,
    codeImage: string,
    change: ChangeUnderWay,
    whenLive?: WhenLive,
  ): Promise<FunctionView> {
    try {
      // A copy of inline code's text in object storage, beside the package its pods run; a package is there already.
      if (function_.packageType === PackageType.INLINE) await this.objectStore.uploadCode(this.codePath(function_), function_.code);

      const workload = await this.workload(function_, environment, codeImage);
      await this.plans.withTenant(function_.accountId, (tenant) => this.orchestrator.deploy(workload, tenant));
      // ACTIVE only once an instance can actually serve; otherwise ERROR with the diagnostics.
      await this.orchestrator.waitUntilReady(function_, this.readyTimeoutMs());

      const active = await this.endCreate(change, { status: FunctionStatus.ACTIVE, error: null }, SUCCEEDED, whenLive);
      if (active) return viewOf(active, environment);
    } catch (error) {
      const failure = callersFailure(error) ?? platformFailure(this.logger, 'Deploying the function', error);
      // Its objects and the diagnosis stay, so an update can repair it, and a delete removes everything.
      const failed = await this.endCreate(change, { status: FunctionStatus.ERROR, error: failure }, failedFor(failure));
      if (failed) await this.releaseInstances(function_);
      throw failureResponse(error, failure, { functionId: function_.id });
    }
    throw changedMeanwhile(function_.name);
  }

  /**
   * Saves a create's outcome, and does what `whenLive` does in the same
   * transaction, unless the create no longer holds its function: deleted, or
   * taken over past its bound, which a save of the record would undo, or bring
   * back. Null then, nothing done.
   */
  private endCreate(change: ChangeUnderWay, fields: Pick<Function, 'status' | 'error'>, outcome: ChangeOutcome, whenLive?: WhenLive): Promise<Function | null> {
    return this.functionsRepository.manager.transaction(async (manager) => {
      if (!(await endChange(manager, change, outcome, fields))) return null;
      const ended = await manager.findOneByOrFail(Function, { id: change.functionId });
      if (whenLive) await whenLive(manager, ended);
      return ended;
    });
  }

  /**
   * Refuses to change or delete a function that another change holds: its
   * create, an update or a delete, as Lambda refuses a Pending function's and
   * one whose update is in progress. Their rollouts would race on the cluster.
   */
  private refuseWhileChanging(function_: Function): void {
    if (this.isChanging(function_)) throw new ChangeUnderWayException(function_);
  }

  /** Whether a change holds the function now, which a publish waits for too, as Lambda's PublishVersion does. */
  isChanging(function_: Pick<Function, 'updateStatus' | 'updateStartedAt'>): boolean {
    return isUnderWay(function_, new Date(), this.changeBound());
  }

  /**
   * Takes the function for a change, as it was read: refused while another
   * change holds it, 409; or once a change came since it was read, 409 again,
   * or 412 when the caller named the revision it read, as Lambda's RevisionId.
   * The record read says so from now on.
   */
  private async take(function_: Function, revisionSent?: string): Promise<ChangeUnderWay> {
    const now = new Date();
    const change = await takeFunction(this.functionsRepository.manager, function_, now, this.changeBound());
    if (change) {
      Object.assign(function_, { updateStatus: UpdateStatus.IN_PROGRESS, updateReason: null, updateStartedAt: now });
      return change;
    }
    const current = await this.functionsRepository.findOne({ where: { id: function_.id } });
    if (current && isUnderWay(current, now, this.changeBound())) throw new ChangeUnderWayException(current);
    if (current && revisionSent !== undefined) throw revisionMoved(revisionSent, current);
    throw changedMeanwhile(function_.name);
  }

  /** Ends a change with nothing else saved: a delete that failed, or an update rolled back. */
  private endAlone(change: ChangeUnderWay, outcome: ChangeOutcome): Promise<boolean> {
    return endChange(this.functionsRepository.manager, change, outcome);
  }

  /**
   * The code a create or an update sends, as the function keeps it: inline, its
   * text, hash and size; or a package of the account, named by its SHA-256, its
   * handler looked for in its files. 400 for both, a package the account
   * hasn't, or a handler it can't run; 503 where no registry runs packages.
   */
  private async codeOf(accountId: string, sent: { code?: string; codeSha256?: string }, handler: string, runtime: Runtime): Promise<CodeFields> {
    if (sent.code !== undefined && sent.codeSha256 !== undefined) {
      throw new BadRequestException(['Send code or codeSha256, not both: inline code, or a package uploaded with POST /packages']);
    }
    if (sent.codeSha256 === undefined) {
      refuseHandler(handler, runtime, PackageType.INLINE);
      const code = sent.code as string;
      return { packageType: PackageType.INLINE, code, ...inlineCodeFacts(code) };
    }
    refuseHandler(handler, runtime, PackageType.ZIP);
    this.codeImages.assertAvailable();
    const named = await this.packages.name(accountId, sent.codeSha256);
    if (!named) {
      throw new BadRequestException([`The account has no package ${sent.codeSha256}: upload it with POST /packages, which answers its SHA-256`]);
    }
    const problem = packageHandlerProblem(named.files, handler, runtime);
    if (problem) throw new BadRequestException([problem]);
    return { packageType: PackageType.ZIP, code: '', codeSha256: sent.codeSha256, codeSize: named.codeSize };
  }

  /**
   * Refuses code whose package would take the account past its plan's code
   * storage: the packages its functions and versions name, each once, and this
   * one; the record of the function that `changing` names left out, as the
   * change replaces its package. Its versions keep theirs.
   */
  private async refuseOverCodeStorage(plan: PlanView, accountId: string, runtime: Runtime, code: CodeFields, changing?: string): Promise<void> {
    const built = code.packageType === PackageType.INLINE ? inlinePackage(code.code, runtime) : undefined;
    const added = built ? { codeSha256: built.codeSha256, codeSize: built.zip.length } : code;
    const refusal = codeStorageRefusal(plan, (await this.packages.namedBytes(accountId, added.codeSha256, changing)) + added.codeSize);
    if (refusal) throw refusal;
  }

  /**
   * The code image a function's pods mount (ADR 0003), and the package it is
   * made of: a package function's own; for inline code, the one-file package
   * the backend makes of it, kept as an uploaded one is, so that the purge of
   * unused packages keeps it while the function's record names it. 503 when
   * this FF has no registry, or the registry can't be reached: the caller tries
   * again, nothing having changed.
   */
  private async codeImageOf(
    function_: Pick<Function, 'accountId' | 'runtime' | 'packageType' | 'code' | 'codeSha256'>,
  ): Promise<{ codeImage: string; packageSha256: string }> {
    this.codeImages.assertAvailable();
    let packageSha256 = function_.codeSha256;
    if (function_.packageType === PackageType.INLINE) {
      const built = inlinePackage(function_.code, function_.runtime);
      await this.packages.storeInline(function_.accountId, built);
      packageSha256 = built.codeSha256;
    }
    try {
      return { codeImage: await this.codeImages.imageFor(function_.accountId, packageSha256), packageSha256 };
    } catch (error) {
      if (!(error instanceof RegistryError)) throw error;
      this.logger.error(`The code registry failed for package ${packageSha256} of account ${function_.accountId}: ${error.message}`);
      throw new ServiceUnavailableException("The code registry can't be reached: nothing changed, try again in a moment");
    }
  }

  /**
   * Saves a new function and its environment, unless another of its account's
   * has the name, or the account has as many as its plan allows. The account's
   * row stays locked meanwhile, so that two creates at once can't both take the
   * name or the last place.
   */
  private insertWithinPlan(plan: PlanView, function_: Function, environment: FunctionEnvironmentValues): Promise<Function> {
    return this.functionsRepository.manager.transaction(async (manager) => {
      await lockAccount(manager, function_.accountId);
      if (await nameInUse(manager, function_.accountId, function_.name)) throw nameTaken(function_.name);
      const count = await manager.countBy(Function, { accountId: function_.accountId });
      if (count >= plan.limits.functions) {
        const allowed = plan.limits.functions === 1 ? '1 function' : `${plan.limits.functions} functions`;
        throw new BadRequestException(`The ${plan.name} plan allows ${allowed} per account: delete one first`);
      }
      const saved = await manager.save(Function, function_);
      if (!isEmpty(environment)) await this.environments.save(saved, environment, manager);
      // Recorded with the row: a function whose deploy fails later still says who created it. Variables and secrets by name only.
      const variables = Object.keys(environment.variables).sort();
      const secrets = Object.keys(environment.secrets).sort();
      await this.audit.record(
        {
          accountId: saved.accountId,
          action: 'function.create',
          resource: `function:${saved.id}`,
          details: {
            name: saved.name,
            runtime: saved.runtime,
            handler: saved.handler,
            codeSha256: saved.codeSha256,
            memory: saved.memory,
            timeout: saved.timeout,
            ...(variables.length ? { environment: variables } : {}),
            ...(secrets.length ? { secrets } : {}),
          },
        },
        manager,
      );
      return saved;
    });
  }

  /**
   * The fields an update changes, for the audit log: their names, and their
   * new values, the code's hash rather than the code; the variables and the
   * secrets by name only, never their values.
   */
  private recordUpdate(function_: Function, changed: string[], outcome: string, environment?: EnvironmentChange): Promise<void> {
    const values = Object.fromEntries(
      changed
        .filter((field) => !['code', 'environment', 'secrets'].includes(field))
        .map((field) => [field, function_[field as keyof Function]]),
    );
    const names = {
      ...(environment && changed.includes('environment') ? { environment: variableChanges(environment.before.variables, environment.after.variables) } : {}),
      ...(environment && changed.includes('secrets') ? { secrets: variableChanges(valuesOf(environment.before.secrets), valuesOf(environment.after.secrets)) } : {}),
    };
    return this.audit.record({
      accountId: function_.accountId,
      action: 'function.update',
      resource: `function:${function_.id}`,
      details: { changed, ...values, ...(changed.includes('code') ? { codeSha256: function_.codeSha256 } : {}), ...names, outcome },
    });
  }

  /** The account's functions, newest first; with a name, the one of that name, if any. */
  async findAll(accountId: string, name?: string): Promise<Function[]> {
    return this.functionsRepository.find({
      where: name === undefined ? { accountId } : { accountId, name },
      order: { createdAt: 'DESC' },
    });
  }

  /** The account's function as GET /functions/:id answers it: with its variables, never its secrets' values. */
  async describe(accountId: string, id: string): Promise<FunctionView> {
    const function_ = await this.findOne(accountId, id);
    return viewOf(function_, await this.environments.load(id));
  }

  /**
   * The function's code as a zip, as AWS Lambda takes one (GET /functions/:id/code): a package as it was uploaded,
   * from object storage; inline code as the one-file package its pods run, or, with javascript, Node.js code as the
   * JavaScript Lambda's runtime loads, in `function.js`, which `function.handler` names as it named `function.ts`.
   */
  async code(accountId: string, id: string, { javascript = false, version }: { javascript?: boolean; version?: number } = {}): Promise<{ name: string; zip: Buffer }> {
    const function_ = await this.findOne(accountId, id);
    if (version === undefined) return { name: function_.name, zip: await this.zipOf(accountId, function_, javascript) };
    const published = await this.publishedVersion(id, version);
    if (!published) throw noSuchVersion(function_, version);
    return { name: function_.name, zip: await this.zipOf(accountId, published, javascript) };
  }

  /** The zip of code as $LATEST or a version holds it: its package from object storage, or inline code's one-file package. */
  private async zipOf(accountId: string, code: Pick<Function, 'packageType' | 'codeSha256' | 'code' | 'runtime'>, javascript: boolean): Promise<Buffer> {
    if (code.packageType === PackageType.ZIP) return (await this.objectStore.getDocument(packageKey(accountId, code.codeSha256))).body;
    if (javascript && code.runtime === Runtime.NODEJS) return oneFileZip('function.js', Buffer.from(await lambdaJavaScript(code.code), 'utf8'));
    return inlinePackage(code.code, code.runtime).zip;
  }

  /** The account's function; another account's is not found, exactly like one that doesn't exist (D4). */
  async findOne(accountId: string, id: string): Promise<Function> {
    const function_ = await this.functionsRepository.findOne({ where: { id, accountId } });
    if (!function_) {
      throw functionNotFound(id);
    }
    return function_;
  }

  /** Changes a function, answering once the change is live; a failure answers its diagnosis, the change rolled back. */
  async update(accountId: string, id: string, updateFunctionDto: FunctionChange): Promise<FunctionView> {
    return (await this.startUpdate(accountId, id, updateFunctionDto)).rollOut();
  }

  /**
   * An update's first half: the change checked against the plan, the code and
   * the account's other functions, its code's image made, its function taken,
   * with Lambda's fields when Lambda's operations change it. Its rollout is the
   * second half, which they don't wait for.
   */
  async startUpdate(accountId: string, id: string, updateFunctionDto: FunctionChange, lambda: LambdaUpdateFields = {}): Promise<StartedChange> {
    const function_ = await this.findOne(accountId, id);
    this.refuseWhileChanging(function_);
    if (lambda.revisionId !== undefined && lambda.revisionId !== function_.revisionId) throw revisionMoved(lambda.revisionId, function_);
    const plan = await this.plans.forAccount(accountId);
    refuseOverPlan(plan, updateFunctionDto, function_);
    const { environment: variables, ...sent } = updateFunctionDto;
    const changes = { ...sent, ...lambdaChanges(lambda) };
    if (changes.awsEndpoints) changes.awsEndpoints = awsEndpointsOf(changes.awsEndpoints);
    const handler = changes.handler ?? function_.handler;
    const runtime = changes.runtime ?? function_.runtime;
    // New code, inline or a package, with its handler; or the handler and runtime checked against the code there.
    let code: CodeFields | undefined;
    if (changes.code !== undefined || changes.codeSha256 !== undefined) {
      code = await this.codeOf(accountId, changes, handler, runtime);
      await this.refuseOverCodeStorage(plan, accountId, runtime, code, id);
    } else if (changes.handler !== undefined || changes.runtime !== undefined) {
      if (function_.packageType === PackageType.ZIP) await this.codeOf(accountId, { codeSha256: function_.codeSha256 }, handler, runtime);
      else refuseHandler(handler, runtime, PackageType.INLINE);
    }
    if (changes.eventFormat === EventFormat.WRAPPED && function_.eventFormat !== EventFormat.WRAPPED) await this.refuseWrappedWhileSent(id);
    const newName = changes.name !== undefined && changes.name !== function_.name ? changes.name : undefined;
    // Refused before anything changes. The save claims the name again, under the account's lock:
    // another request may take it during a rollout.
    if (newName !== undefined && (await nameInUse(this.functionsRepository.manager, accountId, newName, id))) throw nameTaken(newName);
    // The variables sent replace them all, as on AWS Lambda; a change is a new version, as the code's is.
    const before = await this.environments.load(id);
    const environmentChanges = variables !== undefined && !sameVariables(variables, before.variables);
    const after = environmentChanges ? withVariables(before, variables) : before;
    if (environmentChanges) refuseCombined(after);
    const changed: string[] = (Object.keys(changes) as Array<keyof typeof changes>).filter(
      (field) => sendsOther(changes[field], function_[field]),
    );
    if (environmentChanges) changed.push('environment');
    const fieldChanges: FieldChanges = code ? { ...changes, ...code } : changes;
    const held = await this.startChange(function_, fieldChanges, { before, after }, changed, lambda.revisionId);
    return {
      function_: held.function_,
      environment: held.environment,
      rollsOut: held.rollsOut,
      rollOut: async (whenLive) => {
        const { saved, environment } = await held.run(whenLive);
        return viewOf(saved, environment);
      },
    };
  }

  /** The names of the function's variables and secrets, never a value: what the platform's support may see. */
  async environmentNames(functionId: string): Promise<{ variables: string[]; secrets: string[] }> {
    const { variables, secrets } = await this.environments.load(functionId);
    return { variables: Object.keys(variables).sort(), secrets: Object.keys(secrets).sort() };
  }

  /**
   * A function URL and a schedule send AWS's events: their function can't go
   * back to FF's original wrapped one while either calls it, through an alias
   * naming $LATEST included; one that runs a version doesn't call it.
   */
  private async refuseWrappedWhileSent(id: string): Promise<void> {
    const manager = this.functionsRepository.manager;
    if (await manager.existsBy(FunctionUrl, { functionId: id, alias: IsNull() })) {
      throw new BadRequestException(
        `The function has a URL, which sends AWS Lambda's events, and the wrapped format can't take them: delete its URL (DELETE /functions/${id}/url) first, or keep eventFormat lambda`,
      );
    }
    const aliased = await manager.findOne(FunctionUrl, { where: { functionId: id, alias: Not(IsNull()), aliasOf: { version: IsNull() } } });
    if (aliased) {
      throw new BadRequestException(
        `The alias ${aliased.alias} names $LATEST and has a URL, which sends AWS Lambda's events, and the wrapped format can't take them: ` +
          `point the alias at a version, or delete its URL (DELETE /functions/${id}/url?qualifier=${aliased.alias}), first, or keep eventFormat lambda`,
      );
    }
    if (await manager.existsBy(Schedule, { functionId: id, qualifier: IsNull() })) {
      throw new BadRequestException(
        `The function has schedules, which send EventBridge's Scheduled Event, and the wrapped format can't take it: delete them (DELETE /functions/${id}/schedules/{scheduleId}) first, or keep eventFormat lambda`,
      );
    }
    const onLatest = (await manager.find(FunctionAlias, { where: { functionId: id, version: IsNull() }, select: { name: true } })).map((alias) => alias.name);
    const scheduled = onLatest.length ? await manager.findOne(Schedule, { where: { functionId: id, qualifier: In(onLatest) } }) : null;
    if (scheduled) {
      throw new BadRequestException(
        `The alias ${scheduled.qualifier} names $LATEST and the schedule ${scheduled.name} runs it, which sends EventBridge's Scheduled Event, and the wrapped format can't take it: ` +
          'point the alias at a version, or delete the schedule, first, or keep eventFormat lambda',
      );
    }
  }

  /** The function's secrets: each one's name and when it was set, never a value. */
  async listSecrets(accountId: string, id: string): Promise<SecretsView> {
    await this.findOne(accountId, id);
    return secretsView(await this.environments.load(id));
  }

  /**
   * Sets and removes secrets (null removes one), rolled out as a new version
   * like a change of variables; the answer comes once it is live. Values
   * already there, and names already gone, change nothing, and roll nothing out.
   */
  async updateSecrets(accountId: string, id: string, changes: Record<string, string | null>): Promise<SecretsView> {
    const function_ = await this.findOne(accountId, id);
    this.refuseWhileChanging(function_);
    const before = await this.environments.load(id);
    const { secrets, changed } = changedSecrets(before.secrets, changes, new Date());
    if (!changed) return secretsView(before);
    const after = withSecrets(before, secrets);
    refuseCombined(after);
    const { environment } = await (await this.startChange(function_, {}, { before, after }, ['secrets'])).run();
    return secretsView(environment);
  }

  /**
   * A change's first half: its new revision, and the code image a new version
   * mounts, made before anything changes; then its function taken, so that no
   * other change runs until it ends. Its run is the second half: saved at once
   * when it needs no new version (a new name), else rolled out and waited for,
   * then saved, with the environment that went live.
   */
  private async startChange(function_: Function, sent: FieldChanges, environment: EnvironmentChange, changed: string[], revisionSent?: string): Promise<HeldChange> {
    // Any change is a new revision, as Lambda's RevisionId: a publish given the one read before it is refused.
    const changes: FieldChanges = changed.length ? { ...sent, revisionId: randomUUID() } : sent;
    const environmentChanges = environment.after !== environment.before;
    const changesVersion = environmentChanges || ROLLOUT_FIELDS.some((field) => sendsOther(changes[field], function_[field]));
    // A function that isn't ACTIVE always rolls out, even unchanged, so the same code
    // can be retried after a passing failure (a full quota, a missing image).
    const rollsOut = changesVersion || function_.status !== FunctionStatus.ACTIVE;
    // The code image first: without it, nothing has changed, and nothing needs rolling back.
    const image = rollsOut ? await this.codeImageOf({ ...function_, ...changes }) : undefined;
    const change = await this.take(function_, revisionSent);
    return {
      function_: { ...function_, ...changes },
      environment: environment.after,
      rollsOut,
      run: (whenLive) =>
        image ? this.rollOutChange(function_, changes, environment, changed, change, image, whenLive) : this.saveChange(function_, changes, environment, changed, change, whenLive),
    };
  }

  /**
   * A change of the record alone, saved at once, a new name claimed again:
   * refused when another function took it meanwhile, the change then Failed,
   * nothing of it saved.
   */
  private async saveChange(
    function_: Function,
    changes: FieldChanges,
    environment: EnvironmentChange,
    changed: string[],
    change: ChangeUnderWay,
    whenLive?: WhenLive,
  ): Promise<{ saved: Function; environment: FunctionEnvironmentValues }> {
    const previousName = function_.name;
    let saved: Function | null;
    try {
      saved = await this.endSaving(change, this.functionsRepository.create({ ...function_, ...changes }), SUCCEEDED, { previousName, whenTaken: 'refuse', whenLive });
    } catch (error) {
      const reason = error instanceof HttpException ? error.message : platformFailure(this.logger, 'Saving the change', error);
      await this.endAlone(change, failedFor(reason));
      throw error instanceof HttpException ? error : new InternalServerErrorException(reason);
    }
    if (!saved) throw changedMeanwhile(previousName);
    if (changed.length) await this.recordUpdate(saved, changed, 'saved');
    return { saved, environment: environment.before };
  }

  /**
   * A change that rolls a new version out, then saves it once it is live,
   * with the environment that went live. A failure rolls back to the working
   * version, or keeps the attempt of a function that had none, as the
   * lifecycle above describes; so does a save that fails, what `whenLive` does
   * included, so that the record and the Deployment still agree.
   */
  private async rollOutChange(
    function_: Function,
    changes: FieldChanges,
    environment: EnvironmentChange,
    changed: string[],
    change: ChangeUnderWay,
    image: { codeImage: string; packageSha256: string },
    whenLive?: WhenLive,
  ): Promise<{ saved: Function; environment: FunctionEnvironmentValues }> {
    const previousName = function_.name;
    const newName = changes.name !== undefined && changes.name !== previousName ? changes.name : undefined;
    const environmentChanges = environment.after !== environment.before;
    const updated = { ...function_, ...changes };
    const previousCodePath = this.codePath(function_);
    let saved: Function | null;
    try {
      const workload = await this.workload(updated, environment.after, image.codeImage);
      await this.plans.withTenant(function_.accountId, (tenant) => this.orchestrator.update(workload, tenant));
      // The old version keeps serving during the rollout; record the change only once it's live.
      await this.orchestrator.waitUntilReady(updated, this.readyTimeoutMs());
      // The new version is live, and the record says so even when the new name went to another function meanwhile.
      const live = this.functionsRepository.create({ ...updated, packageSha256: image.packageSha256, status: FunctionStatus.ACTIVE, error: null });
      saved = await this.endSaving(change, live, SUCCEEDED, {
        previousName,
        whenTaken: 'keepOldName',
        environment: environmentChanges ? environment.after : undefined,
        whenLive,
      });
    } catch (error) {
      if (function_.status !== FunctionStatus.ACTIVE) {
        return this.keepFailedAttempt(function_, { ...changes, packageSha256: image.packageSha256 }, changed, error, change, environmentChanges ? environment : undefined);
      }
      return this.rollBack(function_, environment.before, error, changed, change);
    }
    if (!saved) throw changedMeanwhile(previousName);
    const nameLost = newName !== undefined && saved.name !== newName;
    await this.recordUpdate(saved, nameLost ? changed.filter((field) => field !== 'name') : changed, 'live', environment);
    await this.archiveCode(saved, previousCodePath);
    if (nameLost) {
      throw new ConflictException(
        `The new version is live, but the function keeps its name "${previousName}": another function was given the name "${newName}" meanwhile`,
      );
    }
    return { saved, environment: environment.after };
  }

  /**
   * Ends a change saving its record, the record's new environment when it has
   * one, and what `whenLive` does, in one transaction, unless the change no
   * longer holds its function: null then, nothing saved. A new name is claimed
   * with the account's row locked, as creates do, so that two of its functions
   * never share one. When another has it by now, `refuse` saves nothing and
   * answers 409, and `keepOldName` saves the rest under the old name: a version
   * already rolled out, which the record must describe.
   */
  private endSaving(change: ChangeUnderWay, record: Function, outcome: ChangeOutcome, saving: EndSaving): Promise<Function | null> {
    const { previousName, whenTaken, environment, whenLive } = saving;
    return this.functionsRepository.manager.transaction(async (manager) => {
      if (!(await endChange(manager, change, outcome))) return null;
      // As the row says now: the record as read still holds the change, which its save would write back; and the
      // scaling limits, whose change takes no function and may have come during this one.
      const { minInstances, maxInstances } = await manager.findOneByOrFail(Function, { id: change.functionId });
      Object.assign(record, endedAs(outcome), { minInstances, maxInstances });
      if (record.name !== previousName) {
        await lockAccount(manager, record.accountId);
        if (await nameInUse(manager, record.accountId, record.name, record.id)) {
          if (whenTaken === 'refuse') throw nameTaken(record.name);
          record.name = previousName;
        }
      }
      const saved = await manager.save(Function, record);
      if (environment) await this.environments.save(saved, environment, manager);
      if (whenLive) await whenLive(manager, saved);
      return saved;
    });
  }

  /**
   * A failed update of a working function: apply the previous version again,
   * with its environment, so the Deployment matches the record, and answer with
   * the diagnosis, the change Failed for it. If that fails too, the function is
   * ERROR, with both messages.
   */
  private async rollBack(previous: Function, previousEnvironment: FunctionEnvironmentValues, error: unknown, changed: string[], change: ChangeUnderWay): Promise<never> {
    const failure = callersFailure(error) ?? platformFailure(this.logger, 'Updating the function', error);
    this.logger.warn(`Update of function ${previous.id} failed, rolling back: ${describeError(error)}`);
    try {
      const workload = await this.workload(previous, previousEnvironment, (await this.codeImageOf(previous)).codeImage);
      await this.plans.withTenant(previous.accountId, (tenant) => this.orchestrator.update(workload, tenant));
      await this.orchestrator.waitUntilReady(previous, this.readyTimeoutMs());
    } catch (rollbackError) {
      const reason = `The update failed: ${clause(failure)}. ${platformFailure(this.logger, 'Rolling back to the previous version', rollbackError)}`;
      const failed = this.functionsRepository.create({ ...previous, status: FunctionStatus.ERROR, error: reason });
      await this.endSaving(change, failed, failedFor(reason), { previousName: previous.name, whenTaken: 'refuse' });
      await this.recordUpdate(failed, changed, 'failed, and so did the rollback: ERROR');
      await this.releaseInstances(previous);
      throw new InternalServerErrorException({ statusCode: 500, error: 'Internal Server Error', message: reason, functionId: previous.id });
    }
    // The function the new version never served is named, as a failed create names the one it saved.
    const reason = `${clause(failure)}. The update was rolled back: the previous version is still live.`;
    await this.endAlone(change, failedFor(reason));
    throw failureResponse(error, reason, { functionId: previous.id });
  }

  /**
   * A failed update of a function that wasn't ACTIVE: there is no working version
   * to go back to. Keep the attempt and its diagnosis, so the record shows the
   * code that failed and why, and release its instance, as a failed create does.
   * A new environment is kept with it: the Deployment holds that too.
   */
  private async keepFailedAttempt(
    function_: Function,
    changes: FieldChanges,
    changed: string[],
    error: unknown,
    change: ChangeUnderWay,
    environment?: EnvironmentChange,
  ): Promise<never> {
    const previousCodePath = this.codePath(function_);
    const previousName = function_.name;
    const failure = callersFailure(error) ?? platformFailure(this.logger, 'Updating the function', error);
    const attempt = this.functionsRepository.create({ ...function_, ...changes, status: FunctionStatus.ERROR, error: failure });
    // The attempt is what the Deployment holds: kept, under the old name if the new one went to another function meanwhile.
    const saved = await this.endSaving(change, attempt, failedFor(failure), { previousName, whenTaken: 'keepOldName', environment: environment?.after });
    if (!saved) throw failureResponse(error, failure, { functionId: function_.id });
    const nameLost = changes.name !== undefined && changes.name !== previousName && saved.name === previousName;
    await this.recordUpdate(saved, nameLost ? changed.filter((field) => field !== 'name') : changed, 'failed, kept: ERROR', environment);
    await this.releaseInstances(saved);
    await this.archiveCode(saved, previousCodePath);
    const keptName = ` The function keeps its name "${previousName}": another function was given the name "${changes.name}" meanwhile.`;
    throw failureResponse(error, nameLost ? `${clause(failure)}.${keptName}` : failure, { functionId: saved.id });
  }

  /**
   * Scales a function that can't serve to zero: the idle sweep only scales ACTIVE
   * functions, so a pod that never becomes ready would hold the quota for good.
   * A failure is only logged.
   */
  async releaseInstances(function_: Function): Promise<void> {
    try {
      await this.orchestrator.scale(function_, 0);
    } catch (error) {
      this.logger.warn(`Could not scale failed function ${function_.id} to zero: ${describeError(error)}`);
    }
  }

  /**
   * Object storage keeps a copy of the record's inline code; a package's zip is
   * there already, and an inline copy from before goes. It is written after the
   * record, and a failure is only logged: nothing reads the copy yet, and the
   * record and the Deployment already agree.
   */
  private async archiveCode(function_: Function, previousCodePath: string): Promise<void> {
    const codePath = this.codePath(function_);
    try {
      if (function_.packageType === PackageType.ZIP) {
        await this.objectStore.deleteCode(previousCodePath);
        return;
      }
      await this.objectStore.uploadCode(codePath, function_.code);
      // A runtime change moves the copy (code.ts ↔ code.py).
      if (previousCodePath !== codePath) await this.objectStore.deleteCode(previousCodePath);
    } catch (error) {
      this.logger.error(`Could not archive the code of function ${function_.id}: ${describeError(error)}`);
    }
  }

  /**
   * Makes again what the registry has lost of functions' code images (ADR
   * 0003), so that a function's new pods can start on any node, and what an
   * update of the backend puts in them, so that it reaches every function and
   * not only the code deployed after it. The retention job runs it hourly and
   * at the backend's start, one backend at a time (PostgreSQL's advisory
   * lock); nothing where this FF has no registry.
   * - Each package a function names gets its image made again from its zip,
   *   as a deploy makes it, when the registry hasn't it whole, or when it holds
   *   less than this backend puts in one. A one-file package whose zip object
   *   storage has lost too is made again first, of its function's code: the
   *   same code makes the same zip.
   * - Then each working function whose pods mount another image than its
   *   package's is rolled out with its package's, its record unchanged: when
   *   the registry hasn't the image they mount, and when that image is an
   *   older one of the same package, made before an update or by another
   *   backend. Pods mounting another package's image, as an update under way
   *   does, are left.
   * A failure is logged, and the next package or function tried; the next run
   * tries again.
   */
  async restoreCodeImages(): Promise<CodeImagesRestore> {
    const report: CodeImagesRestore = { packages: 0, imagesMade: 0, imagesUpdated: 0, zipsMade: 0, rolledOut: 0, failures: 0 };
    if (!this.codeImages.available) return report;
    // Another backend's turn leaves the report as it is: nothing done, nothing to log.
    await withJobLock(this.functionsRepository.manager.connection, RESTORE_LOCK, async () =>
      this.rollOutOtherImages(await this.restorePackageImages(report), report),
    );
    if (report.imagesMade || report.imagesUpdated || report.zipsMade || report.rolledOut || report.failures) {
      this.logger.log(
        `Code images restored: of ${report.packages} package(s) in use, ${report.imagesMade} image(s) made again, ${report.imagesUpdated} made again of an older format, ` +
          `${report.zipsMade} zip(s) made again of inline code; ${report.rolledOut} function(s) rolled out with their image; ${report.failures} failure(s)`,
      );
    }
    return report;
  }

  /** Each package a function names, its image made again where the registry lost it, or where it is older: their references, by package. */
  private async restorePackageImages(report: CodeImagesRestore): Promise<Map<string, string>> {
    const references = new Map<string, string>();
    for (const { accountId, codeSha256, inline } of await this.packages.named()) {
      report.packages++;
      try {
        let image: { reference: string; made: boolean; older: boolean };
        try {
          image = await this.codeImages.ensureImage(accountId, codeSha256);
        } catch (error) {
          if (!(error instanceof StoredObjectMissingError) || !inline || !(await this.restoreInlineZip(accountId, codeSha256))) throw error;
          report.zipsMade++;
          image = await this.codeImages.ensureImage(accountId, codeSha256);
        }
        if (image.older) {
          report.imagesUpdated++;
          this.logger.log(`The code image of package ${codeSha256} of account ${accountId} held less than this backend puts in one: made again, ${image.reference}`);
        } else if (image.made) {
          report.imagesMade++;
          this.logger.warn(`The registry hadn't the code image of package ${codeSha256} of account ${accountId} whole: made again, ${image.reference}`);
        }
        references.set(packageRef(accountId, codeSha256), image.reference);
      } catch (error) {
        report.failures++;
        const lostZip = error instanceof StoredObjectMissingError ? ': its zip is lost too; restore the packages from the second site (deploy/backup/README.md)' : '';
        this.logger.error(`Could not make the code image of package ${codeSha256} of account ${accountId} again${lostZip}: ${describeError(error)}`);
      }
    }
    return references;
  }

  /** Makes again, of a function's or a version's code, a one-file package whose zip object storage lost: false when no code makes it. */
  private async restoreInlineZip(accountId: string, codeSha256: string): Promise<boolean> {
    const where = { accountId, packageType: PackageType.INLINE, packageSha256: codeSha256 };
    const functions = await this.functionsRepository.find({ where });
    const versions = await this.functionsRepository.manager.find(FunctionVersion, { where });
    const sources = [
      ...functions.map((function_) => ({ ...function_, of: `function ${function_.id}` })),
      ...versions.map((version) => ({ ...version, of: `version ${version.version} of function ${version.functionId}` })),
    ];
    for (const source of sources) {
      const built = inlinePackage(source.code, source.runtime);
      if (built.codeSha256 !== codeSha256) continue;
      await this.packages.restoreInlineZip(accountId, built);
      this.logger.warn(`Object storage had lost the one-file package ${codeSha256} of account ${accountId}: made again of ${source.of}'s code`);
      return true;
    }
    return false;
  }

  /** Rolls each working function whose pods mount a lost image, or an older one of its package, out with its package's image. */
  private async rollOutOtherImages(references: Map<string, string>, report: CodeImagesRestore): Promise<void> {
    const mounted = await this.orchestrator.codeImagesByFunction();
    if (mounted.size === 0) return;
    const working = await this.functionsRepository.find({
      where: { status: FunctionStatus.ACTIVE, packageSha256: Not(IsNull()) },
      select: { id: true, accountId: true, packageSha256: true },
    });
    for (const { id, accountId, packageSha256 } of working) {
      const current = mounted.get(id);
      const image = references.get(packageRef(accountId, packageSha256 as string));
      if (!current || !image || current === image) continue;
      try {
        // Another package's image, whole: an update under way, which rolls out its own.
        const mountedPackage = await this.codeImages.mountedPackage(current);
        if (mountedPackage !== undefined && mountedPackage !== packageSha256) continue;
        // As its record is now, if it still runs that package and no change is under way: a change rolls out its own image.
        const function_ = await this.functionsRepository.findOne({
          where: { id, accountId, status: FunctionStatus.ACTIVE, packageSha256: packageSha256 as string, updateStatus: Not(UpdateStatus.IN_PROGRESS) },
        });
        if (!function_) continue;
        const workload = await this.workload(function_, await this.environments.load(id), image);
        await this.plans.withTenant(accountId, (tenant) => this.orchestrator.update(workload, tenant));
        await this.orchestrator.waitUntilReady(function_, this.readyTimeoutMs());
        report.rolledOut++;
        if (mountedPackage === undefined) this.logger.warn(`Function ${id}'s pods mounted ${current}, which the registry has lost: rolled out with ${image}`);
        else this.logger.log(`Function ${id}'s pods mounted ${current}, an older image of its package: rolled out with ${image}`);
      } catch (error) {
        report.failures++;
        this.logger.error(`Could not roll function ${id} out with its code image ${image}: ${describeError(error)}`);
      }
    }
  }

  /**
   * Deletes the function, its versions, its pods and its key, holding it
   * meanwhile, as a change does: no rollout runs while what runs goes. A
   * failure ends the delete Failed, saying why.
   */
  async remove(accountId: string, id: string): Promise<void> {
    const function_ = await this.findOne(accountId, id);
    const change = await this.take(function_);

    try {
      // Its versions' pods go with its own; their records go with its record.
      const versions = await this.functionsRepository.manager.find(FunctionVersion, { where: { functionId: id }, select: { version: true } });
      await this.orchestrator.remove(function_, versions.map((v) => v.version));
      // Remove the code's copy from object storage
      await this.objectStore.deleteCode(this.codePath(function_));
      // Its key to its account's buckets stops working, then its record goes
      await this.functionKeys.revoke(function_.id);
      await this.functionsRepository.remove(function_);
    } catch (error) {
      const reason = platformFailure(this.logger, 'Deleting the function', error);
      await this.endAlone(change, failedFor(reason));
      throw new InternalServerErrorException(reason);
    }
    await this.audit.record({ accountId, action: 'function.delete', resource: `function:${id}`, details: { name: function_.name } });
  }

  /** Calls the function with `input` as its event, any JSON value, as AWS Lambda's Invoke does; {} when there is none. */
  /**
   * Calls the function, or what `qualifier` names, as Lambda's Invoke with its Qualifier: a version, or an alias, whose
   * share is drawn for the call. A version runs whatever $LATEST's state, as a rollback needs. `traceId` is the
   * caller's trace, else the call starts one.
   */
  async invoke(accountId: string, id: string, input?: unknown, qualifier?: string, traceId?: string): Promise<FunctionInvocation> {
    const payload = input === undefined ? {} : input;
    // As AWS Lambda refuses a synchronous call's payload over 6 MB, with its words and its exception's name.
    const size = jsonBytes(payload);
    if (size > MAX_INPUT_BYTES) {
      throw new PayloadTooLargeException({
        statusCode: HttpStatus.PAYLOAD_TOO_LARGE,
        error: 'RequestEntityTooLargeException',
        message: `Request must be smaller than ${MAX_INPUT_BYTES} bytes for the InvokeFunction operation: the input is ${size} bytes as JSON`,
      });
    }
    const function_ = await this.findOne(accountId, id);
    const target = await this.callTarget(function_, qualifier);
    if (!target.version && function_.status !== FunctionStatus.ACTIVE) {
      throw new BadRequestException('Function is not active');
    }
    // 402 once the balance has been below the buffer for the grace period. A refused call leaves no record.
    await this.credit.admit(accountId);

    const outcome = await this.call(function_, payload, { source: InvocationSource.API, target, traceId });
    // A call that failed is named, as the history keeps it: its ID finds its logs, its status says how it ended.
    if (!outcome.ok) {
      const { id: invocationId, status, duration, memoryUsed } = outcome.invocation;
      throw failureResponse(outcome.error, outcome.visible, { invocation: { id: invocationId, status, duration, memoryUsed: memoryUsed ?? null } });
    }
    // The answer: the invocation as kept, with the input and output whole.
    return Object.assign(outcome.invocation, { input: payload, output: outcome.output });
  }

  /**
   * Runs one call of an ACTIVE function, whatever brought it (the API, its URL,
   * a schedule, an asynchronous call's attempt), and records it as every call
   * is: the invocation and its history, the metrics and the concurrency, the
   * usage record. The caller has checked the function, the account's credit
   * and its rate. The call's own failure is an outcome, not an exception, as
   * each way in answers it its own way; only a failure to record it throws.
   * `history` is what the history keeps of the event, when not the event
   * itself: a URL's, without its callers' credentials. `requestId` is the
   * request's ID when the caller chose it first: a URL's event names it, and
   * an asynchronous call's attempts keep it, each with its `attempt`. `asks`
   * is what Lambda's Invoke asks of the runtime. `traceId` is the trace the
   * call is part of, which its way in found or started; a new one when none
   * did. `trigger` is what brought it, beyond its source.
   */
  async call(
    function_: Function,
    payload: unknown,
    options: {
      source: InvocationSource;
      history?: unknown;
      requestId?: string;
      attempt?: number;
      target?: CallTarget;
      asks?: CallAsks;
      traceId?: string;
      trigger?: InvocationTrigger;
    },
  ): Promise<CallOutcome> {
    const { version, alias } = options.target ?? {};
    const running: Running = version ? versionRun(function_, version) : function_;
    // The history keeps a capped copy of the input, output and error (P-45); the caller gets them whole.
    const keptInput = keptJson(options.history === undefined ? payload : options.history);
    const requestId = options.requestId ?? randomUUID();
    const traceId = options.traceId ?? newTraceId();
    const attempt = options.attempt ?? 1;
    const invocation = this.invocationsRepository.create({
      // A request's first attempt is the invocation of its ID, as every call before retries was; a retry is an invocation of its own.
      id: attempt === 1 ? requestId : randomUUID(),
      requestId,
      attempt,
      functionId: function_.id,
      source: options.source,
      version: running.version ?? null,
      alias: alias ?? null,
      traceId,
      trigger: options.trigger ?? null,
      input: keptInput.value,
      inputTruncated: keptInput.truncated,
      status: InvocationStatus.RUNNING,
    });

    // A new row: inserted, without the lookup by ID that save() makes first.
    await this.invocationsRepository.insert(invocation as QueryDeepPartialEntity<FunctionInvocation>);

    const startTime = Date.now();
    let counted = false;
    try {
      // A reservation of 0, as Lambda's: throttled before anything runs, or scales up for it.
      if (function_.callsStopped) throw new FunctionThrottledError(CALLS_STOPPED);
      // Counted while it runs: concurrency is the scaling signal, and a burst scales up at once.
      this.metricsService.invocationStarted(running);
      counted = true;
      // The runtime logs the request's ID, and the usage record is keyed by it and the attempt's start (D6).
      // A version's first call, or its first since it went idle, makes its pods of its workload whole; $LATEST at
      // zero starts with a fresh key when its key is due a renewal.
      const start = version ? () => this.versionWorkload(running, version.version) : () => this.withFreshKey(function_.id);
      // A cold start its account's plan has no room for stops the account's instances that run no call, if it can; one
      // that leaves no room for another of the plan's largest size stops them then, for the next.
      const makeRoom = (short: QuotaAmounts, ahead?: boolean) => this.metricsService.makeRoom(function_.accountId, short, running, ahead);
      const roomAheadMb = async () => (await this.plans.forAccount(function_.accountId)).limits.memoryMb;
      const result = await this.orchestrator.invoke(running, payload, { requestId: invocation.requestId, traceId, start, makeRoom, roomAheadMb, ...options.asks });
      const duration = Date.now() - startTime;

      // Record metrics (end-to-end latency, as seen by callers)
      this.metricsService.recordMetric(function_.id, duration, result.memoryUsedMb || 0, false);

      // Update invocation with results and metrics. Duration is the execution
      // time reported by the runtime (the basis for metering), else end-to-end
      // without the cold start, which isn't billed (D7).
      const keptOutput = keptJson(result.output);
      invocation.output = keptOutput.value;
      invocation.outputTruncated = keptOutput.truncated;
      invocation.duration = result.durationMs ?? Math.max(0, duration - (result.initMs ?? 0));
      invocation.memoryUsed = result.memoryUsedMb;
      invocation.status = InvocationStatus.COMPLETED;
      // Should this fail, the catch below ends the call as a platform failure, unbilled: its outcome couldn't be kept.
      await this.finish(running, invocation, UsageStatus.SUCCESS, result.initMs);
      return { invocation, ok: true, output: result.output, outputJson: result.outputJson, logResult: result.logResult };
    } catch (error) {
      const duration = Date.now() - startTime;
      this.metricsService.recordMetric(function_.id, duration, 0, true);

      // The runtime measures a call that failed too; without its measure, end-to-end without the cold start.
      const measured = error instanceof FunctionRuntimeError ? error : undefined;
      invocation.duration = measured?.durationMs ?? Math.max(0, duration - (initMsOf(error) ?? 0));
      invocation.memoryUsed = measured?.memoryUsedMb;
      invocation.status =
        error instanceof FunctionTimeoutError
          ? InvocationStatus.TIMEOUT
          : error instanceof FunctionThrottledError
            ? InvocationStatus.THROTTLED // no instance could take it: not billed (D7)
            : InvocationStatus.ERROR;
      // The history is the account's to read: a platform failure is generic there too (D4).
      const visible = callersFailure(error) ?? platformFailure(this.logger, 'The invocation', error);
      const keptError = keptText(visible);
      invocation.error = keptError.value;
      invocation.errorTruncated = keptError.truncated;
      await this.finish(running, invocation, failureStatus(error), initMsOf(error));
      return { invocation, ok: false, error, visible, logResult: measured?.logResult };
    } finally {
      if (counted) this.metricsService.invocationFinished(running);
    }
  }

  /**
   * The invocation's final state and its usage record, in one transaction:
   * neither is written without the other (D6). The row is locked first, as
   * the reaper locks it: a call it already marked LOST (the backend was
   * stopped past the call's deadline) stays LOST, with the record it got.
   */
  private finish(running: Running, invocation: FunctionInvocation, status: UsageStatus, initMs: number | undefined): Promise<void> {
    return this.invocationsRepository.manager.transaction(async (manager) => {
      const current = await manager.findOne(FunctionInvocation, { where: { id: invocation.id }, lock: { mode: 'pessimistic_write' } });
      if (current && current.status !== InvocationStatus.RUNNING) {
        this.logger.warn(`Invocation ${invocation.id} ended after it was marked ${current.status}, which stands`);
        return;
      }
      // Deleting the function during the call took its history along; the call ran all the same, and is billed.
      const endedAt = current ? (await manager.save(FunctionInvocation, invocation)).updatedAt : new Date();
      await this.usage.record(
        usageRecord(running, {
          requestId: invocation.requestId,
          startedAt: invocation.createdAt,
          endedAt,
          status,
          durationMs: invocation.duration ?? 0,
          initMs,
          alias: invocation.alias,
        }),
        manager,
      );
    });
  }

  /**
   * What a call naming `qualifier` runs: $LATEST for none; a version; or an alias's version, its share drawn, at each
   * call, an asynchronous call's attempts included. 404 for a version or an alias the function hasn't.
   */
  async callTarget(function_: Function, qualifier: string | undefined): Promise<CallTarget> {
    const named = parseQualifier(qualifier);
    if (!named) return {};
    const manager = this.functionsRepository.manager;
    let alias: string | undefined;
    let number: number | undefined;
    if ('alias' in named) {
      const found = await manager.findOne(FunctionAlias, { where: { functionId: function_.id, name: named.alias } });
      if (!found) throw noSuchAlias(function_, named.alias);
      alias = found.name;
      number = drawVersion(found);
    } else {
      number = named.version;
    }
    if (number === undefined) return { alias };
    const version = await this.publishedVersion(function_.id, number);
    // An alias's versions are there: none is deleted while an alias names it.
    if (!version) throw noSuchVersion(function_, number);
    return { version, alias };
  }

  /** The function's version of that number, with its package; null for one it hasn't. */
  private publishedVersion(functionId: string, number: number): Promise<FunctionVersion | null> {
    return this.functionsRepository.manager
      .createQueryBuilder(FunctionVersion, 'v')
      .addSelect('v.packageSha256')
      .where('v.functionId = :id AND v.version = :number', { id: functionId, number })
      .getOne();
  }

  /**
   * What a renewal of the function's key rolls out to its Deployment, $LATEST's or the version `version` names: the
   * code image and the environment its record has, as its pods run them, with its current key, renewed if due (ADR
   * 0014, 5). Null for a function that isn't ACTIVE, whose change under way, or failed, holds its pods; one that has
   * no package, deployed before code came as images; and a version deleted.
   */
  async runningWorkload(functionId: string, version?: number): Promise<FunctionWorkload | null> {
    const function_ = await this.functionsRepository
      .createQueryBuilder('f')
      .addSelect(['f.packageSha256', 'f.lastVersion'])
      .where('f.id = :functionId AND f.status = :status', { functionId, status: FunctionStatus.ACTIVE })
      .getOne();
    if (!function_?.packageSha256) return null;
    if (version === undefined) {
      const image = await this.codeImages.imageFor(function_.accountId, function_.packageSha256);
      return this.workload(function_, await this.environments.load(function_.id), image);
    }
    const published = await this.publishedVersion(function_.id, version);
    return published && this.versionWorkload(versionRun(function_, published), version);
  }

  /** $LATEST's workload with a fresh key, when its key is due a renewal as it starts from zero; nothing otherwise. */
  private async withFreshKey(functionId: string): Promise<FunctionWorkload | undefined> {
    if (!(await this.functionKeys.isDue(functionId))) return undefined;
    return (await this.runningWorkload(functionId)) ?? undefined;
  }

  /** A version's workload whole, as its first call makes its pods: its environment as published, its package's image, its function's key. */
  private async versionWorkload(running: Running, number: number): Promise<FunctionWorkload> {
    // The version's record and its code's image at once: neither waits on the other, and a cold start waits on both.
    const [sealed, image] = await Promise.all([
      this.functionsRepository.manager
        .createQueryBuilder(FunctionVersion, 'v')
        .addSelect('v.environment')
        .where('v.functionId = :id AND v.version = :number', { id: running.id, number })
        .getOne(),
      this.codeImages.imageFor(running.accountId, running.packageSha256 as string),
    ]);
    if (!sealed) throw new Error(`Version ${number} of function ${running.id} was deleted during its call`);
    const environment = this.environments.openVersion(running.id, number, sealed.environment);
    return this.workload(running, environment, image);
  }

  /** What GET /functions/:id/scaling-config answers. */
  scalingConfig(function_: Function): ScalingConfig {
    return {
      minInstances: function_.minInstances,
      maxInstances: function_.maxInstances,
      scaleToZero: function_.scaleToZero !== false && function_.minInstances === 0,
    };
  }

  /**
   * Changes a function's instance limits (D14), and brings its running instances
   * within them at once: more for a higher minInstances, fewer for a lower
   * maxInstances. Nothing is rolled out: the code doesn't change.
   */
  async updateScalingConfig(accountId: string, id: string, changes: UpdateScalingConfigDto): Promise<ScalingConfig> {
    const function_ = await this.findOne(accountId, id);
    refuseOverPlan(await this.plans.forAccount(accountId), changes, function_);
    const minInstances = changes.minInstances ?? function_.minInstances;
    const maxInstances = changes.maxInstances ?? function_.maxInstances;
    if (minInstances > maxInstances) {
      throw new BadRequestException(`minInstances (${minInstances}) can't be more than maxInstances (${maxInstances})`);
    }
    return this.scalingConfig(await this.saveScaling(function_, { minInstances, maxInstances }));
  }

  /**
   * Lambda's reserved concurrency, onto the function's instances: their most,
   * or every call stopped, as a reservation of 0 stops them. Its caller checks
   * them against the plan and the instances the function keeps running.
   */
  async reserveConcurrency(accountId: string, id: string, reserved: Pick<Function, 'maxInstances' | 'callsStopped'>): Promise<Function> {
    return this.saveScaling(await this.findOne(accountId, id), reserved);
  }

  /** The scaling fields alone, said in the audit log, the running instances brought within them at once. */
  private async saveScaling(function_: Function, changes: Partial<Pick<Function, 'minInstances' | 'maxInstances' | 'callsStopped'>>): Promise<Function> {
    const { id, accountId } = function_;
    // These fields alone: the record as read, saved whole, would write back what a change under way holds.
    await this.functionsRepository.update({ id, accountId }, changes);
    const saved = Object.assign(function_, changes);
    await this.audit.record({ accountId, action: 'function.scaling', resource: `function:${id}`, details: changes });
    if (saved.status === FunctionStatus.ACTIVE) await this.applyInstanceLimits(saved);
    return saved;
  }

  private async applyInstanceLimits(function_: Function): Promise<void> {
    try {
      const desired = await this.orchestrator.desiredInstances(function_);
      const target = Math.min(function_.maxInstances, Math.max(function_.minInstances, desired));
      if (target !== desired) await this.orchestrator.scale(function_, target);
    } catch (error) {
      // The limits are saved: the next rollout applies them, and so does the scaler's next tick with traffic.
      this.logger.warn(`Could not apply the instance limits of function ${function_.id}: ${(error as Error).message}`);
    }
  }

  /** One page of a function's history, newest first: every call, or those that named a version or an alias, or that a version ran. */
  async getInvocations(
    accountId: string,
    id: string,
    page: Pick<ListInvocationsQuery, 'limit' | 'offset' | 'resource' | 'executedVersion'>,
  ): Promise<{ invocations: FunctionInvocation[]; total: number }> {
    await this.findOne(accountId, id); // another account's function is not found
    const kept = callsKept(page);
    if (!kept) return { invocations: [], total: 0 };
    // The account here too, so that this query alone never reads another account's history.
    const where: FindOptionsWhere<FunctionInvocation> = { functionId: id, function: { accountId } };
    if (kept.version !== undefined) where.version = kept.version ?? IsNull();
    if (kept.alias !== undefined) where.alias = kept.alias ?? IsNull();
    const [invocations, total] = await this.invocationsRepository.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      take: page.limit,
      skip: page.offset,
    });
    return { invocations, total };
  }

  /** A page of the function's log lines, from the log store, within its account's plan's retention. Another account's function is not found. */
  async logs(accountId: string, id: string, request: FunctionLogsQuery): Promise<FunctionLogsView> {
    const function_ = await this.findOne(accountId, id);
    const plan = await this.plans.forAccount(accountId);
    const query = logsQuery(request, plan.limits.logRetentionDays, new Date());
    if (!query) return { lines: [], next: null };
    try {
      return await this.orchestrator.logs(function_, query);
    } catch (error) {
      if (error instanceof InvalidLogCursorError) throw new BadRequestException(error.message);
      if (error instanceof LogStoreUnavailableError) {
        // A platform failure: its details are for the server log only (D4).
        this.logger.error(`The logs of function ${id} could not be read: ${error.message}`);
        throw new ServiceUnavailableException('Logs are unavailable right now. Try again in a minute.');
      }
      throw error;
    }
  }

  /**
   * The function's live tail, as Server-Sent Events (P-43), until the client
   * goes, which aborts `signal`, or 30 minutes pass. Another account's function
   * answers 404, before any event. The stream starts at once: a store that can't
   * start the tail, or fails later, ends it with an `unavailable` event.
   */
  async liveLogs(accountId: string, id: string, request: FunctionLogsStreamQuery, signal: AbortSignal): Promise<Observable<MessageEvent>> {
    const function_ = await this.findOne(accountId, id);
    const lines = this.orchestrator.tailLogs(function_, { q: request.q, requestId: request.requestId }, signal);
    return liveTail(lines, (error) => this.logger.error(`The live tail of function ${id} stopped: ${describeError(error)}`));
  }

  /** Where object storage keeps the copy of a function's code. */
  private codePath(function_: Pick<Function, 'id' | 'runtime'>): string {
    return `${function_.id}/code.${this.getFileExtension(function_.runtime)}`;
  }

  private getFileExtension(runtime: string): string {
    switch (runtime) {
      case 'nodejs':
        return 'ts';
      case 'python':
        return 'py';
      default:
        return 'txt';
    }
  }
}
