import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { EntityManager, Repository } from 'typeorm';
import { Account, AccountStatus } from '../accounts/entities/account.entity';
import { InsufficientCreditException } from '../billing/credit-policy';
import { CreditService } from '../billing/credit.service';
import { describeError } from '../common/describe-error';
import { afterCommit } from '../database/after-commit';
import { unlessGone } from '../common/unless-gone';
import { withRequestContext } from '../common/request-context';
import { FunctionRuntimeError, FunctionThrottledError } from '../orchestrator/orchestrator.errors';
import { PlansService } from '../plans/plans.service';
import { AsyncEventCounts } from '../queues/async-event-counts.service';
import { MessageMeta } from '../queues/customer-messages';
import { CustomerQueues } from '../queues/customer-queues';
import { QueueEvents } from '../queues/queue-events';
import { QueueRequestCounts } from '../queues/queue-request-counts.service';
import { ClaimedEvent, QueueStore } from '../queues/queue-store';
import { billedRequests } from '../queues/queue-use';
import { messageSize } from '../queues/sqs-messages';
import { SentToTopic, TopicDestinations } from '../topics/topic-destinations';
import {
  AttemptOutcome,
  AttemptResponse,
  EventEnd,
  MAX_ASYNC_INPUT_BYTES,
  Settlement,
  afterAttempt,
  attemptsOf,
  RecordedEnd,
  SCHEDULE_ORIGIN,
  deadLetterAttributes,
  eventExpiry,
  invocationRecord,
  isRecorded,
  keptResponse,
  lastResponseOf,
  onClaim,
  qualifierAttributes,
  qualifierOf,
  recordAttributes,
  triggerOf,
} from './async-invoke';
import { Schedule } from '../schedules/schedule.entity';
import { InvocationSource, InvocationStatus } from './entities/function-invocation.entity';
import { Function, FunctionStatus } from './entities/function.entity';
import { AsyncSettings, EventInvokeConfigService } from './event-invoke-config.service';
import { CallTarget, FunctionsService } from './functions.service';
import { LATEST } from './qualifier';
import { newTraceId, traceAttributes, traceOfAttributes, traceSystemAttributes } from './trace';

/** Why an event ended without succeeding, as the server log says it. */
const ENDS: Record<Exclude<EventEnd, EventEnd.SUCCEEDED>, string> = {
  [EventEnd.RETRIES_EXHAUSTED]: 'its retries are used up',
  [EventEnd.TOO_OLD]: 'it reached its maximum age',
  [EventEnd.FUNCTION_GONE]: 'its function is gone',
  [EventEnd.QUALIFIER_GONE]: 'the version or the alias it named is gone',
};

/** An attempt's outcome, how it answered, for the event's record, and in a word, for a schedule's last outcome. */
interface Attempted {
  outcome: AttemptOutcome;
  response: AttemptResponse;
  word: string;
}

/** What its queue keeps beside a schedule's run (SchedulerService): its schedule. */
const scheduleOf = (attributes: Record<string, unknown> | null): string | undefined =>
  attributes?.origin === SCHEDULE_ORIGIN && typeof attributes.scheduleId === 'string' ? attributes.scheduleId : undefined;

/** A claimed event with its trace, which its attempt, its record and its dead letter carry. */
type TracedEvent = ClaimedEvent & { traceId: string };

/**
 * The event with its trace: the one its call started; else, for an event kept before calls had traces, a new one,
 * kept beside it with its attempts, so that its retries keep it too.
 */
function traced(event: ClaimedEvent): TracedEvent {
  const kept = traceOfAttributes(event.attributes);
  if (kept) return { ...event, traceId: kept };
  const traceId = newTraceId();
  return { ...event, traceId, attributes: { ...event.attributes, ...traceAttributes(traceId) } };
}

/** A megabyte, as the plans count what messages hold. */
const MB = 1024 * 1024;

/** Why nothing goes to a queue or a topic of an account whose storage FF turned off. */
const STORAGE_OFF = "FF turned the account's databases, buckets, queues and topics off";

/** What an event that ended hands on: a write of the transaction that deletes it. */
type HandOver = (manager: EntityManager) => Promise<void>;

/**
 * Runs functions' asynchronous calls (ADR 0010). As each call is kept,
 * PostgreSQL tells it (ff_async), whichever backend kept it, and it claims
 * the events due, as many as it has room for (FF_ASYNC_CONCURRENCY at once),
 * claiming again as attempts end while there were more than room; every
 * FF_ASYNC_INTERVAL_SECONDS too, for retries come due and a backend's lost
 * claims. Each event is hidden from other backends for its lease, and each
 * attempt made as the API's invoke makes a call: of what the call named, an
 * alias's share drawn at each attempt; the function ACTIVE unless that is a
 * version; the account active with credit; the record and the bill, the
 * history's source `async` and its attempt, under the event's request ID.
 * The plan's rate was counted when the call came. Then the event is deleted,
 * or put back for its next attempt as Lambda retries, by the function's own
 * settings, else Lambda's defaults (async-invoke.ts, EventInvokeConfigService).
 * An event that ends hands its record, Lambda's, to the destination its
 * function names for how it ended, a function, a queue or a topic, and one
 * that failed goes to the function's dead-letter queue or topic too, in the
 * transaction that deletes it. An event whose version or alias was deleted since is
 * dropped, as one whose function was, without a record. A schedule's run is
 * the schedule's call, its source `schedule`, and each attempt's outcome
 * goes on the schedule, unless a later run has replaced it.
 * A backend that stops during an attempt leaves its event to come back when
 * its lease ends, the attempt counted as failed. Each call's age, each event
 * dropped and each record a destination didn't take are counted for Lambda's
 * metrics of them.
 */
@Injectable()
export class AsyncInvokeWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AsyncInvokeWorker.name);
  private readonly intervalSeconds: number;
  private readonly concurrency: number;
  private readonly coldStartSeconds: number;
  private timer?: NodeJS.Timeout;
  private ticking = false;
  /** A call came during a claim: claim again once it is done. */
  private again = false;
  /** The last claim took all the room there was: more calls may be due, claimed as attempts end. */
  private more = false;
  private stopped = false;
  private stopListening?: () => void;
  /** The attempts under way, which a test may wait for. */
  private readonly running = new Set<Promise<void>>();

  constructor(
    config: ConfigService,
    private readonly queues: QueueStore,
    private readonly functions: FunctionsService,
    private readonly credit: CreditService,
    @InjectRepository(Account) private readonly accounts: Repository<Account>,
    private readonly configs: EventInvokeConfigService,
    @InjectRepository(Schedule) private readonly schedules: Repository<Schedule>,
    private readonly events: QueueEvents,
    private readonly customerQueues: CustomerQueues,
    private readonly topics: TopicDestinations,
    private readonly plans: PlansService,
    private readonly counts: QueueRequestCounts,
    private readonly asyncCounts: AsyncEventCounts,
  ) {
    const settings = config.getOrThrow<{ intervalSeconds: number; concurrency: number }>('asyncInvoke');
    this.intervalSeconds = settings.intervalSeconds;
    this.concurrency = settings.concurrency;
    this.coldStartSeconds = config.get<number>('kubernetes.readyTimeoutSeconds', 90);
  }

  onModuleInit(): void {
    if (this.intervalSeconds <= 0) return;
    this.timer = setInterval(() => void this.tick(), this.intervalSeconds * 1000);
    this.timer.unref();
    this.stopListening = this.events.onAsyncCall(() => this.wake());
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.stopListening?.();
  }

  /** A call was kept, or room was made while more were due: a claim now, or once the one under way is done. */
  wake(): void {
    if (this.stopped) return;
    if (this.ticking) this.again = true;
    else void this.tick();
  }

  /** One tick: the events due claimed and their attempts started, within the room left. A tick still claiming makes the next one wait its turn. */
  async tick(now = new Date()): Promise<number> {
    const room = this.concurrency - this.running.size;
    if (this.ticking || room <= 0) return 0;
    this.ticking = true;
    try {
      const events = await this.queues.claimEvents(room, now, this.coldStartSeconds);
      this.more = events.length === room;
      for (const event of events) {
        const started = this.attempt(traced(event), now).finally(() => {
          this.running.delete(started);
          if (this.more) this.wake();
        });
        this.running.add(started);
      }
      return events.length;
    } catch (error) {
      this.logger.error(`Could not claim the asynchronous calls due: ${describeError(error)}`);
      return 0;
    } finally {
      this.ticking = false;
      if (this.again) {
        this.again = false;
        setImmediate(() => this.wake());
      }
    }
  }

  /** Waits for the attempts under way. */
  async settled(): Promise<void> {
    while (this.running.size > 0) await Promise.all([...this.running]);
  }

  /** One claim of an event: its attempt, unless it has none left, then what comes after. A failure here leaves the event to its lease. */
  private async attempt(event: TracedEvent, claimedAt: Date): Promise<void> {
    // The claim's clock, which a test may set, as the attempt goes on.
    const offset = claimedAt.getTime() - Date.now();
    const now = () => new Date(Date.now() + offset);
    try {
      await withRequestContext({ requestId: event.requestId }, async () => {
        const fn = await unlessGone(this.functions.findOne(event.accountId, event.functionId));
        if (!fn) return this.settle(event, { end: EventEnd.FUNCTION_GONE, attempts: attemptsOf(event.attributes) });
        const settings = await this.configs.settingsFor(fn.id);
        const claim = onClaim(attemptsOf(event.attributes), event.receiveCount, event.sentAt, claimedAt, settings.policy);
        if (!('run' in claim)) return this.settle(event, claim, { fn, settings, response: lastResponseOf(event.attributes), at: now() });
        const target = await unlessGone(this.functions.callTarget(fn, qualifierOf(event.attributes)));
        if (!target) return this.settle(event, { end: EventEnd.QUALIFIER_GONE, attempts: claim.run });
        const attempted = await this.run(fn, target, event, now);
        await this.tellSchedule(event, attempted.word);
        const settlement = afterAttempt(claim.run, attempted.outcome, event.sentAt, now(), settings.policy);
        await this.settle(event, settlement, { fn, settings, response: attempted.response, at: now() });
      });
    } catch (error) {
      this.logger.error(
        `The attempt of asynchronous call ${event.requestId} of function ${event.functionId} failed; it comes back when its lease ends: ${describeError(error)}`,
      );
    }
  }

  /**
   * The call of `target`, as the API's invoke makes one, its event's age then counted as Lambda's AsyncEventAge; FF's
   * own failure when the function or the account can't take one now, which calls nothing and counts no age. Each
   * answer names the version it was for.
   */
  private async run(fn: Function, target: CallTarget, event: TracedEvent, now: () => Date): Promise<Attempted> {
    const executedVersion = target.version ? String(target.version.version) : LATEST;
    const answer = (outcome: AttemptOutcome, response: Omit<AttemptResponse, 'executedVersion'>, word: string): Attempted => ({
      outcome,
      response: { ...response, executedVersion },
      word,
    });
    const waits = (why: string): Attempted => {
      this.logger.log(`Asynchronous call ${event.requestId} of function ${event.functionId} waits: ${why}`);
      return answer(
        AttemptOutcome.SYSTEM_ERROR,
        { statusCode: 500, payload: { errorType: 'ServiceException', errorMessage: `FF couldn't make the call: ${why}` } },
        `waiting: ${why}`,
      );
    };
    // A version runs whatever $LATEST's state, as a call that waits does.
    if (!target.version && fn.status !== FunctionStatus.ACTIVE) return waits('the function is not ACTIVE');
    const account = await this.accounts.findOne({ where: { id: event.accountId }, select: { id: true, status: true } });
    if (!account || account.status !== AccountStatus.ACTIVE) return waits('the account is not active');
    try {
      await this.credit.admit(event.accountId);
    } catch (error) {
      if (error instanceof InsufficientCreditException) return waits("the account's credit has run out");
      throw error;
    }
    this.asyncCounts.count({ functionId: fn.id, accountId: event.accountId, ageMs: Math.max(0, now().getTime() - event.sentAt.getTime()) });
    const outcome = await this.functions.call(fn, JSON.parse(event.body) as unknown, {
      source: scheduleOf(event.attributes) ? InvocationSource.SCHEDULE : InvocationSource.ASYNC,
      requestId: event.requestId,
      attempt: event.receiveCount,
      target,
      traceId: event.traceId,
      trigger: triggerOf(event.attributes),
    });
    if (outcome.ok) return answer(AttemptOutcome.SUCCESS, { statusCode: 200, payload: outcome.output }, 'success');
    if (outcome.error instanceof FunctionThrottledError) {
      return answer(AttemptOutcome.THROTTLED, { statusCode: 429, payload: { errorType: 'TooManyRequestsException', errorMessage: outcome.visible } }, 'throttled');
    }
    if (outcome.error instanceof FunctionRuntimeError) {
      const failed = outcome.error;
      return answer(
        AttemptOutcome.FUNCTION_ERROR,
        { statusCode: 200, functionError: 'Unhandled', payload: { errorType: failed.errorType, errorMessage: failed.message } },
        outcome.invocation.status === InvocationStatus.TIMEOUT ? 'timeout' : 'error',
      );
    }
    return answer(AttemptOutcome.SYSTEM_ERROR, { statusCode: 500, payload: { errorType: 'ServiceException', errorMessage: outcome.visible } }, 'error');
  }

  /** A schedule's run: its attempt's outcome on the schedule, unless a later run has replaced it there. */
  private async tellSchedule(event: TracedEvent, word: string): Promise<void> {
    const scheduleId = scheduleOf(event.attributes);
    if (!scheduleId) return;
    await this.schedules
      .update({ id: scheduleId, lastRequestId: event.requestId }, { lastOutcome: word })
      .catch((error: unknown) => this.logger.warn(`Could not record the outcome of schedule ${scheduleId}'s run: ${describeError(error)}`));
  }

  /**
   * The event deleted, its record handed to its destination, or put back for
   * its next attempt with its last failure kept for that record; unless its
   * lease ended and another claim has it.
   */
  private async settle(
    event: TracedEvent,
    settlement: Settlement,
    context?: { fn: Function; settings: AsyncSettings; response?: AttemptResponse; at: Date },
  ): Promise<void> {
    let kept: boolean;
    if (!('end' in settlement)) {
      // Only a failure is retried: its answer is kept for the record, should the event end at a later claim.
      const lastResponse = context?.response ? keptResponse(context.response) : undefined;
      kept = await this.queues.retryEvent(event, settlement.retryAt, { ...event.attributes, ...settlement.attempts, ...(lastResponse ? { lastResponse } : {}) });
    } else if (context && isRecorded(settlement.end)) {
      kept = await this.handOver(event, settlement.end, context);
    } else {
      kept = await this.queues.deleteEvent(event);
    }
    if (!kept) {
      this.logger.warn(`The attempt of asynchronous call ${event.requestId} ended after its lease: another claim has the event, which stands`);
      return;
    }
    if ('end' in settlement && settlement.end !== EventEnd.SUCCEEDED) {
      this.logger.warn(`Asynchronous call ${event.requestId} of function ${event.functionId} was dropped: ${ENDS[settlement.end]}`);
      // As Lambda's AsyncEventsDropped: whether its record went to a destination or not.
      this.asyncCounts.count({ functionId: event.functionId, accountId: event.accountId, dropped: 1 });
    }
  }

  /**
   * The event deleted, and what it hands on written in the same transaction,
   * so that all stand or none does: its record, to the destination its
   * function names for how it ended, and, when it failed, the event itself to
   * the function's dead-letter queue or topic, as Lambda sends both. One that can't be
   * handed on is said, and the event deleted all the same.
   */
  private async handOver(event: TracedEvent, end: RecordedEnd, context: { fn: Function; settings: AsyncSettings; response?: AttemptResponse; at: Date }): Promise<boolean> {
    const destination = end === EventEnd.SUCCEEDED ? context.settings.onSuccess : context.settings.onFailure;
    const deadLetterTarget = end === EventEnd.SUCCEEDED ? null : context.fn.deadLetterTargetArn;
    const handOvers = [
      destination ? await this.recordFor(event, end, destination, context) : undefined,
      deadLetterTarget ? await this.deadLetterFor(event, deadLetterTarget, context) : undefined,
    ].filter((handOver) => handOver !== undefined);
    if (handOvers.length === 0) return this.queues.deleteEvent(event);
    return this.queues.deleteEventAnd(event, async (manager) => {
      for (const handOver of handOvers) await handOver(manager);
    });
  }

  /**
   * The event's record for its destination: as an asynchronous call of a
   * function's, or as a message of a queue's or a topic's, its body, as Lambda
   * sends one to SQS and SNS. A record that can't be delivered (its destination
   * gone, over what the destination takes, the account's messages at the plan's
   * limit, or a queue or a topic while FF has the account's off) is said and
   * counted; none then.
   */
  private async recordFor(
    event: TracedEvent,
    end: RecordedEnd,
    destination: string,
    context: { fn: Function; response?: AttemptResponse; at: Date },
  ): Promise<HandOver | undefined> {
    const functionArn = this.configs.arnOf(context.fn);
    const record = invocationRecord({
      requestId: event.requestId,
      functionArn,
      qualifier: qualifierOf(event.attributes),
      end,
      approximateInvokeCount: event.receiveCount,
      requestPayload: JSON.parse(event.body) as unknown,
      response: context.response,
      timestamp: context.at,
    });
    const body = JSON.stringify(record);
    const size = Buffer.byteLength(body);
    const undelivered = (reason: string): undefined => {
      this.logger.warn(`The record of asynchronous call ${event.requestId} of function ${event.functionId} was not delivered: ${reason}`);
      this.asyncCounts.count({ functionId: event.functionId, accountId: event.accountId, destinationFailures: 1 });
    };
    if (destination.startsWith('arn:aws:sqs:')) {
      const meta: MessageMeta = { senderId: functionArn, systemAttributes: traceSystemAttributes(event.traceId) };
      return this.toQueue(event.accountId, { arn: destination, said: `its destination ${destination}` }, { body, meta, what: 'record' }, context.at, undelivered);
    }
    if (destination.startsWith('arn:aws:sns:')) {
      return this.toTopic(event.accountId, { arn: destination, said: `its destination ${destination}` }, { message: body, trace: event.traceId }, undelivered);
    }
    const room = await this.roomFor(event.accountId, size);
    if (room) return undelivered(room);
    const target = await this.configs.destinationFunction(event.accountId, destination);
    if (!target) return undelivered(`its destination ${destination} is no function of the account, or no version or alias of it, any more`);
    if (size > MAX_ASYNC_INPUT_BYTES) return undelivered(`its record is ${size} bytes, over an asynchronous call's ${MAX_ASYNC_INPUT_BYTES}`);
    // The record is a call that doesn't wait of what the destination names, as Lambda's: its version or alias; in the
    // call's trace.
    const attributes = { ...qualifierAttributes(target.qualifier), ...recordAttributes(event.requestId), ...traceAttributes(event.traceId) };
    return (manager) => this.queues.sendEvent(target.function_, randomUUID(), body, eventExpiry(context.at), { manager, attributes });
  }

  /**
   * The event for the function's dead-letter queue or topic, as Lambda sends one to SQS
   * and SNS: its body as it was sent, with its request ID beside it, and the last
   * attempt's status and error when one ran. One that can't be sent is said,
   * and counted nowhere: FF has no DeadLetterErrors metric.
   */
  private deadLetterFor(event: TracedEvent, arn: string, context: { fn: Function; response?: AttemptResponse; at: Date }): Promise<HandOver | undefined> {
    const isTopic = arn.startsWith('arn:aws:sns:');
    const messageAttributes = deadLetterAttributes(event.requestId, context.response);
    const undelivered = (reason: string): undefined => {
      this.logger.warn(`Asynchronous call ${event.requestId} of function ${event.functionId} was not sent to its dead-letter ${isTopic ? 'topic' : 'queue'}: ${reason}`);
    };
    if (isTopic) return this.toTopic(event.accountId, { arn, said: arn }, { message: event.body, attributes: messageAttributes, trace: event.traceId }, undelivered);
    const meta: MessageMeta = { messageAttributes, systemAttributes: traceSystemAttributes(event.traceId), senderId: this.configs.arnOf(context.fn) };
    return this.toQueue(event.accountId, { arn, said: arn }, { body: event.body, meta, what: 'event' }, context.at, undelivered);
  }

  /**
   * A message for a queue of the account, sent in the transaction that deletes
   * the event and counted as the request Lambda makes to SQS once that
   * committed; `refused` says why it can't be: the account's messages at the
   * plan's limit, FF having the account's queues off, the queue gone, or the
   * message over what it takes.
   */
  private async toQueue(
    accountId: string,
    queueNamed: { arn: string; said: string },
    message: { body: string; meta: MessageMeta; what: string },
    at: Date,
    refused: (reason: string) => undefined,
  ): Promise<HandOver | undefined> {
    const size = messageSize(message.body, message.meta.messageAttributes ?? {});
    const room = await this.roomFor(accountId, size);
    if (room) return refused(room);
    if (await this.isStorageOff(accountId)) return refused(STORAGE_OFF);
    const queue = await this.configs.destinationQueue(accountId, queueNamed.arn);
    if (!queue) return refused(`${queueNamed.said} is no queue of the account any more`);
    if (size > queue.maximumMessageSize) return refused(`its ${message.what} is ${size} bytes, over the queue's maximum message size of ${queue.maximumMessageSize}`);
    const outgoing = { messageId: randomUUID(), body: message.body, meta: message.meta, sizeBytes: size, delaySeconds: queue.delaySeconds };
    return async (manager) => {
      await this.customerQueues.send(queue, [outgoing], at, manager);
      afterCommit(manager, () => this.counts.count({ queueId: queue.id, accountId: queue.accountId, queueName: queue.name, requests: billedRequests(size), sentSizes: [size] }));
    };
  }

  /**
   * A message for a topic of the account, published in the transaction that
   * deletes the event, as Lambda publishes it to SNS; `refused` says why it
   * can't be, as for a queue.
   */
  private async toTopic(accountId: string, topicNamed: { arn: string; said: string }, message: SentToTopic, refused: (reason: string) => undefined): Promise<HandOver | undefined> {
    if (await this.isStorageOff(accountId)) return refused(STORAGE_OFF);
    const topic = await this.configs.destinationTopic(accountId, topicNamed.arn);
    if (!topic) return refused(`${topicNamed.said} is no topic of the account any more`);
    return this.topics.writer(topic, message, refused);
  }

  private async isStorageOff(accountId: string): Promise<boolean> {
    const account = await this.accounts.findOne({ where: { id: accountId }, select: { id: true, storageDisabledAt: true } });
    return Boolean(account?.storageDisabledAt);
  }

  /** Why the account's messages have no room for one more of this size, as the plan limits what they hold together; undefined when they have. */
  private async roomFor(accountId: string, size: number): Promise<string | undefined> {
    const plan = await this.plans.forAccount(accountId);
    if ((await this.queues.accountBytes(accountId)) + size <= plan.limits.queueStorageMb * MB) return undefined;
    return `the account's messages hold ${plan.limits.queueStorageMb} MB together, the ${plan.name} plan's limit`;
  }
}
