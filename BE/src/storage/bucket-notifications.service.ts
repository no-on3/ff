import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service';
import { functionArn, parseFunctionArn } from '../functions/arns';
import { Function } from '../functions/entities/function.entity';
import { hasQualifier } from '../functions/qualifier';
import { Queue, QueueKind } from '../queues/queue.entity';
import { isFifoName, parseQueueArn, queueArn } from '../queues/sqs-attributes';
import { parseTopicArn, topicArn } from '../topics/sns-attributes';
import { Topic } from '../topics/topic.entity';
import { BucketEvents } from './bucket-events';
import { ChangedBy, bucketChange } from './bucket-changes';
import { NotificationConfigurationJson, NotificationRule, NotificationTarget, checkRules, rulesFromJson, rulesJson, testEvent } from './bucket-notifications';
import { Bucket, BucketStatus } from './bucket.entity';
import { S3Error, invalidArgument } from './s3-error';
import { bucketNotFound } from './storage-names';

/** A destination's ARN, read and written, by what it is. */
const ARNS = {
  function: { parse: parseFunctionArn, of: functionArn },
  queue: { parse: parseQueueArn, of: queueArn },
  topic: { parse: parseTopicArn, of: topicArn },
};

/**
 * A bucket's notification configuration, as S3's (ADR 0010): the functions,
 * queues and topics of the account its objects' events go to, set whole
 * through the S3 front door or FF's API, checked as S3 checks it, each
 * destination the account's, in FF's region, and there unless the caller asks
 * S3 to skip that check; each change in the audit log; and S3's test event
 * sent to each queue and topic a configuration names, as S3 sends it.
 */
@Injectable()
export class BucketNotificationsService {
  private readonly region: string;

  constructor(
    @InjectRepository(Bucket) private readonly buckets: Repository<Bucket>,
    @InjectRepository(Function) private readonly functions: Repository<Function>,
    @InjectRepository(Queue) private readonly queues: Repository<Queue>,
    @InjectRepository(Topic) private readonly topics: Repository<Topic>,
    private readonly audit: AuditService,
    private readonly events: BucketEvents,
    config: ConfigService,
  ) {
    this.region = config.getOrThrow<string>('storage.region');
  }

  /** GET /buckets/:name/notifications: S3's configuration, in its JSON names. */
  async get(accountId: string, name: string): Promise<NotificationConfigurationJson> {
    return rulesJson((await this.bucketOf(accountId, name)).notifications ?? []);
  }

  /**
   * PUT /buckets/:name/notifications: as S3's PutBucketNotificationConfiguration,
   * the configuration replaced whole; S3's refusals as 400. A destination may be
   * named by its name too, a function's, a queue's or a topic's of the
   * account, and is kept as its ARN, as a function's destinations are.
   */
  async put(accountId: string, name: string, json: Partial<NotificationConfigurationJson>): Promise<NotificationConfigurationJson> {
    const bucket = await this.bucketOf(accountId, name);
    const rules = rulesFromJson(json).map((rule) => (rule.arn.startsWith('arn:') ? rule : { ...rule, arn: ARNS[rule.target].of(this.region, accountId, rule.arn) }));
    try {
      await this.keep(bucket, rules, {});
    } catch (error) {
      if (error instanceof S3Error) throw new BadRequestException(`${error.code}: ${error.message}`);
      throw error;
    }
    return this.get(accountId, name);
  }

  /**
   * Checks the rules and their destinations, keeps them, logs the change, and
   * sends S3's test event to each queue and topic they name. A destination must be the
   * account's, in FF's region, whatever the caller asks; whether it is there
   * is skipped when the caller says so, as S3's x-amz-skip-destination-validation.
   */
  async keep(bucket: Bucket, rules: NotificationRule[], options: { skipDestinationValidation?: boolean; changedBy?: ChangedBy }): Promise<void> {
    checkRules(rules);
    const unknown: string[] = [];
    for (const rule of rules) {
      const named: { accountId: string; region: string; name: string; qualifier?: string } | undefined = ARNS[rule.target].parse(rule.arn);
      if (!named) throw invalidArgument(`The ARN is not well formed: ${rule.arn}`);
      if (named.accountId !== bucket.accountId || named.region !== this.region) {
        throw invalidArgument(`A destination must be a ${rule.target} of the bucket's account, in ${this.region}: ${rule.arn}`);
      }
      if (isFifoName(named.name)) throw invalidArgument(`A bucket's events go to a standard ${rule.target}, as S3's: ${rule.arn} is a FIFO ${rule.target}.`);
      if (!options.skipDestinationValidation && !(await this.exists(bucket.accountId, rule.target, named))) unknown.push(rule.arn);
    }
    if (unknown.length) {
      throw invalidArgument(
        `Unable to validate the following destination configurations: ${unknown.join(', ')}: the account has no such function, version, alias, queue or topic`,
      );
    }
    await this.buckets.update({ id: bucket.id }, { notifications: rules.length ? rules : null });
    const changedBy = options.changedBy ?? {};
    const configurations = rules.map(({ id, target, arn, events, prefix, suffix }) => ({ id, target, arn, events, prefix, suffix }));
    await this.audit.record(bucketChange(bucket, 'bucket.notifications', { configurations }, changedBy));
    const requestId = changedBy.requestId ?? randomUUID();
    for (const rule of rules.filter((candidate) => candidate.target !== 'function')) {
      await this.events.publish({ accountId: bucket.accountId, bucket: bucket.name, destination: rule, event: testEvent(bucket.name, requestId, new Date()) });
    }
  }

  /** Whether the account has the queue, the topic, or the function with the version or the alias that qualifies its ARN. */
  private async exists(accountId: string, target: NotificationTarget, { name, qualifier }: { name: string; qualifier?: string }): Promise<boolean> {
    if (target === 'queue') return this.queues.existsBy({ accountId, name, kind: QueueKind.CUSTOMER });
    if (target === 'topic') return this.topics.existsBy({ accountId, name });
    const fn = await this.functions.findOne({ where: { accountId, name }, select: { id: true } });
    return fn !== null && hasQualifier(this.functions.manager, fn.id, qualifier);
  }

  private async bucketOf(accountId: string, name: string): Promise<Bucket> {
    const bucket = await this.buckets.findOneBy({ accountId, name, status: BucketStatus.ACTIVE });
    if (!bucket) throw bucketNotFound(name);
    return bucket;
  }
}
