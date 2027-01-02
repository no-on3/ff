import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { Repository } from 'typeorm';
import { parseFunctionArn } from '../functions/arns';
import { MAX_ASYNC_INPUT_BYTES, eventExpiry, notificationAttributes, qualifierAttributes } from '../functions/async-invoke';
import { Function } from '../functions/entities/function.entity';
import { hasQualifier, qualifierText } from '../functions/qualifier';
import { newTraceId, traceAttributes } from '../functions/trace';
import { PlansService } from '../plans/plans.service';
import { BucketEvent, BucketEvents } from '../storage/bucket-events';
import { TopicDestinations } from '../topics/topic-destinations';
import { CustomerQueues } from '../queues/customer-queues';
import { QueueRequestCounts } from '../queues/queue-request-counts.service';
import { QueueStore } from '../queues/queue-store';
import { billedRequests } from '../queues/queue-use';
import { parseQueueArn } from '../queues/sqs-attributes';

/** A megabyte, as the plans count what messages hold. */
const MB = 1024 * 1024;

/** The subject of what S3 publishes to a topic. */
const TOPIC_SUBJECT = 'Amazon S3 Notification';

/** An event on its way to a destination. */
interface SentEvent {
  accountId: string;
  bucket: string;
  arn: string;
  body: string;
  sizeBytes: number;
}

/** Says that an event isn't delivered, and why. */
type Dropped = (why: string) => void;

/**
 * Delivers buckets' events (ADR 0010), as S3 does: to a function, S3's event
 * as an asynchronous call, which its worker runs with the function's own
 * retries and destinations, as S3 calls Lambda; to a queue, a message, S3's
 * event its body, from the bucket, counted as the request S3 makes to SQS; to
 * a topic, S3's event published there, which its subscribers get. An
 * event that can't go (its destination gone, past the plan's room for
 * messages, past what the destination takes) is said in the log and dropped,
 * as S3 drops what it can't deliver.
 */
@Injectable()
export class BucketEventDelivery implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BucketEventDelivery.name);
  private stopListening?: () => void;

  constructor(
    private readonly events: BucketEvents,
    private readonly queues: CustomerQueues,
    private readonly store: QueueStore,
    private readonly topics: TopicDestinations,
    private readonly plans: PlansService,
    @InjectRepository(Function) private readonly functions: Repository<Function>,
    private readonly counts: QueueRequestCounts,
  ) {}

  onModuleInit(): void {
    this.stopListening = this.events.listen((event) => this.deliver(event));
  }

  onModuleDestroy(): void {
    this.stopListening?.();
  }

  async deliver({ accountId, bucket, destination: { target, arn }, event }: BucketEvent): Promise<void> {
    const body = JSON.stringify(event);
    const sent = { accountId, bucket, arn, body, sizeBytes: Buffer.byteLength(body) };
    const dropped: Dropped = (why) => this.logger.warn(`An event of bucket ${bucket} was not delivered to ${arn}: ${why}`);
    if (target === 'topic') return this.toTopic(sent, dropped);
    const plan = await this.plans.forAccount(accountId);
    if ((await this.store.accountBytes(accountId)) + sent.sizeBytes > plan.limits.queueStorageMb * MB) {
      return dropped(`the account's messages hold ${plan.limits.queueStorageMb} MB together, the ${plan.name} plan's limit`);
    }
    return target === 'queue' ? this.toQueue(sent, dropped) : this.toFunction(sent, dropped);
  }

  /** Published there, which checks the room its subscribers' messages need. */
  private async toTopic({ accountId, arn, body }: SentEvent, dropped: Dropped): Promise<void> {
    const topic = await this.topics.find(accountId, arn);
    if (!topic) return dropped('it is no topic of the account any more');
    await this.topics.publish(topic, { message: body, subject: TOPIC_SUBJECT }, dropped);
  }

  private async toQueue({ accountId, bucket, arn, body, sizeBytes }: SentEvent, dropped: Dropped): Promise<void> {
    const named = parseQueueArn(arn);
    const queue = named && named.accountId === accountId ? await this.queues.find(accountId, named.name) : null;
    if (!queue) return dropped('it is no queue of the account any more');
    if (sizeBytes > queue.maximumMessageSize) return dropped(`the event is ${sizeBytes} bytes, over the queue's maximum message size of ${queue.maximumMessageSize}`);
    const message = { messageId: randomUUID(), body, meta: { senderId: `arn:aws:s3:::${bucket}` }, sizeBytes, delaySeconds: queue.delaySeconds };
    await this.queues.send(queue, [message], new Date());
    this.counts.count({ queueId: queue.id, accountId: queue.accountId, queueName: queue.name, requests: billedRequests(sizeBytes), sentSizes: [sizeBytes] });
  }

  private async toFunction({ accountId, bucket, arn, body, sizeBytes }: SentEvent, dropped: Dropped): Promise<void> {
    const named = parseFunctionArn(arn);
    const fn = named && named.accountId === accountId ? await this.functions.findOne({ where: { accountId, name: named.name }, select: { id: true, accountId: true } }) : null;
    if (!fn) return dropped('it is no function of the account any more');
    if (!(await hasQualifier(this.functions.manager, fn.id, named?.qualifier))) return dropped(`the function has no ${qualifierText(named?.qualifier)} any more`);
    if (sizeBytes > MAX_ASYNC_INPUT_BYTES) return dropped(`the event is ${sizeBytes} bytes, over an asynchronous call's ${MAX_ASYNC_INPUT_BYTES}`);
    // A call that doesn't wait of what the rule's ARN names, as S3 calls Lambda: a version or an alias, else $LATEST; a
    // trace of its own, as S3's notifications start one, which its attempts keep.
    await this.store.sendEvent(fn, randomUUID(), body, eventExpiry(new Date()), {
      attributes: { ...qualifierAttributes(named?.qualifier), ...notificationAttributes(bucket), ...traceAttributes(newTraceId()) },
    });
  }
}
