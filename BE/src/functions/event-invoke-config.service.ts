import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service';
import { CustomerQueues } from '../queues/customer-queues';
import { Queue } from '../queues/queue.entity';
import { isFifoName, parseQueueArn, queueArn } from '../queues/sqs-attributes';
import { parseTopicArn, topicArn } from '../topics/sns-attributes';
import { TopicDestinations } from '../topics/topic-destinations';
import { Topic } from '../topics/topic.entity';
import { QUALIFIED_NAME, functionArn, parseFunctionArn, qualifiedFunctionArn } from './arns';
import { LAMBDA_RETRY_POLICY, RetryPolicy } from './async-invoke';
import { EventInvokeConfigView, PutEventInvokeConfigDto } from './dto/event-invoke-config.dto';
import { FunctionEventInvokeConfig } from './entities/function-event-invoke-config.entity';
import { Function } from './entities/function.entity';
import { FunctionsService } from './functions.service';
import { hasQualifier, qualifierText } from './qualifier';

/** What the worker follows for a function's asynchronous calls: its retries and maximum age, and its destinations' ARNs. */
export interface AsyncSettings {
  policy: RetryPolicy;
  onSuccess: string | null;
  onFailure: string | null;
}

/**
 * A function's settings for its asynchronous calls, as AWS Lambda's
 * EventInvokeConfig (ADR 0010): put whole, read, deleted, each change in the
 * audit log. A destination is another function of the account, in FF's
 * region, named by its ARN as on Lambda, a version or an alias of it by its
 * qualified ARN, or by its name, and kept as its ARN; or a queue or a topic
 * of the account, by its ARN, as SQS and SNS name it. It must exist when it is
 * set. One gone since is a record not delivered, as Lambda's
 * DestinationDeliveryFailures.
 */
@Injectable()
export class EventInvokeConfigService {
  private readonly region: string;

  constructor(
    @InjectRepository(FunctionEventInvokeConfig) private readonly configs: Repository<FunctionEventInvokeConfig>,
    private readonly functions: FunctionsService,
    private readonly queues: CustomerQueues,
    private readonly topics: TopicDestinations,
    private readonly audit: AuditService,
    config: ConfigService,
  ) {
    this.region = config.getOrThrow<string>('schedules.region');
  }

  /** The function's ARN, as Lambda's: in FF's region, under its account and name. */
  arnOf(fn: Pick<Function, 'accountId' | 'name'>): string {
    return functionArn(this.region, fn.accountId, fn.name);
  }

  async get(accountId: string, id: string): Promise<EventInvokeConfigView> {
    const fn = await this.functions.findOne(accountId, id);
    const config = await this.configs.findOneBy({ functionId: id });
    if (!config) throw this.none(fn);
    return this.view(fn, config);
  }

  /** As Lambda's PutFunctionEventInvokeConfig: the settings replaced whole, what is left out back to Lambda's default. */
  async put(accountId: string, id: string, dto: PutEventInvokeConfigDto): Promise<EventInvokeConfigView> {
    const fn = await this.functions.findOne(accountId, id);
    const onSuccess = await this.destination(fn, 'onSuccess', dto.destinationConfig?.onSuccess?.destination);
    const onFailure = await this.destination(fn, 'onFailure', dto.destinationConfig?.onFailure?.destination);
    const saved = await this.configs.save({
      functionId: id,
      maximumRetryAttempts: dto.maximumRetryAttempts ?? null,
      maximumEventAgeInSeconds: dto.maximumEventAgeInSeconds ?? null,
      onSuccess,
      onFailure,
    });
    await this.audit.record({
      accountId,
      action: 'event_invoke_config.put',
      resource: `function:${id}`,
      details: { maximumRetryAttempts: saved.maximumRetryAttempts, maximumEventAgeInSeconds: saved.maximumEventAgeInSeconds, onSuccess, onFailure },
    });
    return this.view(fn, saved);
  }

  async remove(accountId: string, id: string): Promise<void> {
    const fn = await this.functions.findOne(accountId, id);
    const { affected } = await this.configs.delete({ functionId: id });
    if (!affected) throw this.none(fn);
    await this.audit.record({ accountId, action: 'event_invoke_config.delete', resource: `function:${id}` });
  }

  /** What the worker follows for the function's calls: its settings, else Lambda's defaults and no destination. */
  async settingsFor(functionId: string): Promise<AsyncSettings> {
    const config = await this.configs.findOneBy({ functionId });
    return {
      policy: {
        maximumRetryAttempts: config?.maximumRetryAttempts ?? LAMBDA_RETRY_POLICY.maximumRetryAttempts,
        maximumEventAgeSeconds: config?.maximumEventAgeInSeconds ?? LAMBDA_RETRY_POLICY.maximumEventAgeSeconds,
      },
      onSuccess: config?.onSuccess ?? null,
      onFailure: config?.onFailure ?? null,
    };
  }

  /** The account's function a destination's ARN names, with the version or the alias that qualifies it, if both are there still. */
  async destinationFunction(accountId: string, arn: string): Promise<{ function_: Function; qualifier?: string } | undefined> {
    const named = parseFunctionArn(arn);
    if (!named || named.accountId !== accountId) return undefined;
    const [function_] = await this.functions.findAll(accountId, named.name);
    if (!function_ || !(await hasQualifier(this.configs.manager, function_.id, named.qualifier))) return undefined;
    return { function_, ...(named.qualifier === undefined ? {} : { qualifier: named.qualifier }) };
  }

  /** The account's queue a destination's ARN names, if it is there still. */
  async destinationQueue(accountId: string, arn: string): Promise<Queue | undefined> {
    const named = parseQueueArn(arn);
    if (!named || named.accountId !== accountId || named.region !== this.region) return undefined;
    return (await this.queues.find(accountId, named.name)) ?? undefined;
  }

  /** The account's topic a destination's ARN names, if it is there still. */
  destinationTopic(accountId: string, arn: string): Promise<Topic | undefined> {
    return this.topics.find(accountId, arn);
  }

  /** A destination's ARN, as kept: another function of the account, or a queue or a topic of it, in FF's region, there now; null for none. */
  private async destination(fn: Function, which: 'onSuccess' | 'onFailure', given: string | undefined): Promise<string | null> {
    if (given === undefined) return null;
    const field = `destinationConfig.${which}.destination`;
    if (/^arn:aws:(sqs|sns):/.test(given)) return this.checkedTarget(fn.accountId, field, given);
    // By its name, a version or an alias of it after a colon: the account's function of that name.
    const arn = QUALIFIED_NAME.test(given) ? this.arnOf({ accountId: fn.accountId, name: given }) : given;
    const named = parseFunctionArn(arn);
    if (!named) {
      throw new BadRequestException(
        `${field} must be another function of the account, by its name or its ARN, as Lambda's (${this.arnOf({ accountId: fn.accountId, name: '<name>' })}), ` +
          `or a queue or a topic of the account, by its ARN (${queueArn(this.region, fn.accountId, '<name>')}, ${topicArn(this.region, fn.accountId, '<name>')})`,
      );
    }
    if (named.region !== this.region || named.accountId !== fn.accountId) {
      throw new BadRequestException(`${field} must be a function of this account, in ${this.region}: ${qualifiedFunctionArn(this.region, fn.accountId, named.name, named.qualifier)}`);
    }
    if (named.name === fn.name) {
      throw new BadRequestException(`${field}: a function can't be its own destination, as each record would call it again`);
    }
    if (!(await this.destinationFunction(fn.accountId, arn))) {
      const [other] = await this.functions.findAll(fn.accountId, named.name);
      throw new BadRequestException(
        other ? `${field}: the function "${named.name}" has no ${qualifierText(named.qualifier)}` : `${field}: the account has no function named "${named.name}"`,
      );
    }
    return qualifiedFunctionArn(this.region, fn.accountId, named.name, named.qualifier);
  }

  /** A queue's or a topic's ARN as a destination, or where a function's failed calls go: the account's, in FF's region, there now. */
  async checkedTarget(accountId: string, field: string, arn: string): Promise<string> {
    const isTopic = arn.startsWith('arn:aws:sns:');
    const kind = isTopic ? 'topic' : 'queue';
    const arnOf = (name: string) => (isTopic ? topicArn : queueArn)(this.region, accountId, name);
    const named = (isTopic ? parseTopicArn : parseQueueArn)(arn);
    if (!named) throw new BadRequestException(isTopic ? `${field} is no topic's ARN, which SNS writes ${arnOf('<name>')}` : `${field} is no queue's ARN, which SQS writes ${arnOf('<name>')}`);
    if (named.region !== this.region || named.accountId !== accountId) throw new BadRequestException(`${field} must be a ${kind} of this account, in ${this.region}: ${arnOf(named.name)}`);
    if (isFifoName(named.name)) throw new BadRequestException(`${field} must be a standard ${kind}, as Lambda's: "${named.name}" is a FIFO ${kind}`);
    if (!(await (isTopic ? this.destinationTopic(accountId, arn) : this.destinationQueue(accountId, arn)))) throw new BadRequestException(`${field}: the account has no ${kind} named "${named.name}"`);
    return arn;
  }

  private none(fn: Function): NotFoundException {
    return new NotFoundException(
      `The function ${this.arnOf(fn)} has no event invoke configuration: its asynchronous calls are retried twice and kept 6 hours, AWS Lambda's defaults`,
    );
  }

  private view(fn: Function, config: FunctionEventInvokeConfig): EventInvokeConfigView {
    return {
      functionArn: `${this.arnOf(fn)}:$LATEST`,
      maximumRetryAttempts: config.maximumRetryAttempts,
      maximumEventAgeInSeconds: config.maximumEventAgeInSeconds,
      destinationConfig: {
        onSuccess: config.onSuccess ? { destination: config.onSuccess } : {},
        onFailure: config.onFailure ? { destination: config.onFailure } : {},
      },
      lastModified: config.updatedAt,
    };
  }
}
