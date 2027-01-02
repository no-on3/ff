import {
  Column,
  CreateDateColumn,
  Entity,
  Generated,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Account } from '../../accounts/entities/account.entity';
import { AwsEndpoint, awsEndpointsOf } from '../../common/aws-endpoint';
import { FunctionInvocation } from './function-invocation.entity';

export enum FunctionStatus {
  CREATING = 'CREATING',
  ACTIVE = 'ACTIVE',
  ERROR = 'ERROR',
  DELETED = 'DELETED',
}

/**
 * How the function's last change went, as Lambda's LastUpdateStatus says it, in
 * its words: a create's or an update's rollout under way, then live, or failed.
 */
export enum UpdateStatus {
  IN_PROGRESS = 'InProgress',
  SUCCESSFUL = 'Successful',
  FAILED = 'Failed',
}

export enum Runtime {
  NODEJS = 'nodejs',
  PYTHON = 'python',
}

/**
 * What the function's handler gets as its event: the payload itself, as on AWS
 * Lambda, the default; or FF's original wrapper around it, { body, headers,
 * method, query, path }, which every function made before has.
 */
export enum EventFormat {
  LAMBDA = 'lambda',
  WRAPPED = 'wrapped',
}

/**
 * How the function's code comes, as AWS Lambda's PackageType says it: inline,
 * the one file of `code`, which FF writes as function.ts or function.py; or
 * zip, a package uploaded, its libraries inside.
 */
export enum PackageType {
  INLINE = 'inline',
  ZIP = 'zip',
}

/**
 * The most instances a function runs until it is told otherwise. Lambda's
 * endpoint reads it as no reserved concurrency, so that a tool's default sees
 * nothing to change, as `ff export` does with its copy of the number
 * (cli/src/commands/export/template.rs).
 */
export const DEFAULT_MAX_INSTANCES = 3;

/**
 * A name belongs to one function of its account, as on AWS Lambda, compared
 * exactly: "Hello" and "hello" are two names. The index also serves every
 * query by account, which all start with its column.
 */
@Entity('functions')
@Index(['accountId', 'name'], { unique: true })
export class Function {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  name: string;

  /** The account that owns the function (D1). Every query includes it (D4). */
  @Column({ type: 'char', length: 12 })
  accountId: string;

  @ManyToOne(() => Account)
  @JoinColumn({ name: 'account_id' })
  account?: Account;

  @Column({
    type: 'enum',
    enum: Runtime,
    default: Runtime.NODEJS,
  })
  runtime: Runtime;

  @Column('text')
  code: string;

  @Column({ type: 'enum', enum: PackageType, default: PackageType.INLINE })
  packageType: PackageType;

  /** What its runtime calls, as AWS Lambda's Handler: `<file>.<export>` or `<module>.<function>` (code-package.ts). Its pods are told with FF_HANDLER. */
  @Column({ type: 'varchar', length: 128, default: 'function.handler' })
  handler: string;

  /** The SHA-256 of its code, in base64, as AWS Lambda's CodeSha256: of the package, or of inline code's UTF-8. */
  @Column({ type: 'varchar', length: 44 })
  codeSha256: string;

  /** Its code's size in bytes, as AWS Lambda's CodeSize: the package's, or inline code's UTF-8. */
  @Column({ type: 'integer' })
  codeSize: number;

  /**
   * The package its pods run (ADR 0003): its own for a package function; for
   * inline code, the one-file package the backend makes of it, which the purge
   * of unused packages must keep, and the restore of lost code images reads.
   * The backend's to know: no answer gives it. None for inline code not rolled
   * out since packages came.
   */
  @Column({ type: 'varchar', length: 44, nullable: true, select: false })
  packageSha256?: string | null;

  @Column()
  memory: number;

  @Column()
  timeout: number;

  @Column({
    type: 'enum',
    enum: FunctionStatus,
    default: FunctionStatus.CREATING,
  })
  status: FunctionStatus;

  /** What its handler gets: AWS Lambda's event, or FF's original wrapper (EventFormat). Its pods are told with FF_EVENT_FORMAT. */
  @Column({ type: 'enum', enum: EventFormat, default: EventFormat.LAMBDA })
  eventFormat: EventFormat;

  /**
   * The services whose endpoint its pods get from FF (AwsEndpoint): every one,
   * unless its owner sends one to AWS's own, as a move to AWS goes, a service
   * at a time; the code then gives that service's client an AWS key of its own,
   * kept as a secret, and AWS's region. FF's key and region are still given,
   * for the services FF serves.
   */
  @Column({ type: 'enum', enum: AwsEndpoint, array: true, default: awsEndpointsOf() })
  awsEndpoints: AwsEndpoint[];

  @Column({ type: 'jsonb', nullable: true })
  metadata: Record<string, unknown>;

  /** What it is for, as Lambda's Description: up to 256 characters, empty for none. */
  @Column({ type: 'varchar', length: 256, default: '' })
  description: string;

  /**
   * The IAM role's ARN that Lambda's CreateFunction was given, kept and shown
   * back as Lambda shows it, with no effect: FF has no IAM, and the function's
   * own key to its account's services stands for its role. None for a
   * function made through FF's API.
   */
  @Column({ type: 'varchar', length: 2048, nullable: true })
  role: string | null;

  /**
   * Where an asynchronous call that failed for good goes, as Lambda's
   * DeadLetterConfig: a queue or a topic of the account, by its ARN, which gets the call's
   * event as a message's body. Its versions and aliases follow it too, as they
   * follow its EventInvokeConfig. Set through Lambda's endpoint, or FF's API
   * for a SAM template's DeadLetterQueue; its destinations do as much.
   */
  @Column({ type: 'varchar', length: 256, nullable: true })
  deadLetterTargetArn: string | null;

  /** Why the function is in ERROR: the last failed deploy or update. Cleared once a rollout succeeds. */
  @Column({ type: 'varchar', nullable: true })
  error?: string | null;

  /**
   * How its last change went: InProgress while a create, an update or a delete
   * runs, which holds every other change off; then Successful, or Failed with
   * its reason, the previous version still live unless the function is in ERROR.
   */
  @Column({ type: 'enum', enum: UpdateStatus, default: UpdateStatus.SUCCESSFUL })
  updateStatus: UpdateStatus;

  /** Why its last change failed, as Lambda's LastUpdateStatusReason; none otherwise. */
  @Column({ type: 'varchar', nullable: true })
  updateReason: string | null;

  /**
   * When the change under way started: it holds the function until then and
   * for its bound, past which it was stopped, by a restart of the backend, and
   * another change may take over; it alone saves its outcome while it holds the
   * function. None while no change runs.
   */
  @Column({ type: 'timestamptz', nullable: true })
  updateStartedAt: Date | null;

  /** Instances kept even when idle (provisioned concurrency on Lambda, billed as such: D8). */
  @Column({ default: 0 })
  minInstances: number;

  /** The most instances autoscaling may run: each serves one call at a time (D14). */
  @Column({ default: DEFAULT_MAX_INSTANCES })
  maxInstances: number;

  /** Not settable: a function scales to zero exactly when its minInstances is 0. */
  @Column({ default: true })
  scaleToZero: boolean;

  /**
   * Every call refused as throttled, none run, as Lambda's reserved
   * concurrency of 0: its versions and aliases too, its queues read no more,
   * its calls that don't wait retried as Lambda retries a throttle. Set
   * through Lambda's endpoint; PutFunctionConcurrency with more, or
   * DeleteFunctionConcurrency, takes calls again.
   */
  @Column({ default: false })
  callsStopped: boolean;

  /**
   * Lambda's RevisionId: new with each change of its code, its settings or its
   * environment, so that a publish given the one its caller read is refused
   * once another change came between.
   */
  @Column({ type: 'uuid' })
  @Generated('uuid')
  revisionId: string;

  /**
   * The number of its last version, deleted or not: the next is one more, as
   * Lambda never gives a number twice. Written by the publish alone, under the
   * function's lock, so never read with the record, which a save writes back.
   */
  @Column({ type: 'integer', default: 0, select: false })
  lastVersion?: number;

  @OneToMany(() => FunctionInvocation, invocation => invocation.function)
  invocations: FunctionInvocation[];

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
