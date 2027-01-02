import { BadRequestException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { AuditAction, AuditService } from '../audit/audit.service';
import { Actor } from '../common/request-context';
import { TRACE_ATTRIBUTE, traceRoot, traceSystemAttributes } from '../functions/trace';
import { PlanView } from '../plans/plan-limits';
import { KeyNames, reachesQueue } from '../storage/key-reach';
import { ChangedBy, ResourceTagsService, taggedQueue } from '../tags/resource-tags.service';
import { MessageMeta, Outgoing, Received, Sent, systemAttributesOf } from './customer-messages';
import { CustomerQueues, QueuePage } from './customer-queues';
import { QueueEvents } from './queue-events';
import { MAX_MOVES_PER_SECOND, QueueMoveTask } from './queue-move-task.entity';
import { QueueMoveTasks, parseTaskHandle, taskHandle } from './queue-move-tasks';
import { QueueRequestCounts } from './queue-request-counts.service';
import { QueueStore } from './queue-store';
import { billedRequests } from './queue-use';
import { labelOf, permissionOf, withPermission, withoutPermission } from './queue-policy';
import { Queue } from './queue.entity';
import { QueueSettings, attributesOf, checkQueueName, parseQueueArn, parseQueueUrl, queueArn, settingsOf } from './sqs-attributes';
import { SqsError, accessDenied, invalidParameter, invalidValue, missingParameter, notForQueueType, overLimit, queueDoesNotExist, receiptHandleIsInvalid, resourceNotFound, unsupportedOperation } from './sqs-error';
import {
  MessageAttribute,
  Receipt,
  attributesMd5,
  checkBody,
  checkMessageAttributes,
  checkSystemAttributes,
  checkToken,
  contentDeduplicationId,
  md5Hex,
  messageSize,
  parseReceiptHandle,
  receiptHandle,
} from './sqs-messages';

/** Who calls, as their key and their account's plan say, and when. */
export interface Caller {
  accountId: string;
  keyId: string;
  readOnly: boolean;
  plan: PlanView;
  /** Aborted when the client goes: a long poll ends. */
  signal?: AbortSignal;
  /** The endpoint the caller reached, which the queues' URLs answered to it begin with; FF_SQS_BASE when none is given. */
  endpoint?: string;
  /** What the caller's key names of the account's; none for a caller that reaches every queue, as FF's API does. */
  reach?: KeyNames;
  /** Who the audit log names for the caller's changes, and from where; by default, the request's caller, as FF's API's. */
  actor?: Actor;
  ip?: string;
  /** What the caller's key used, by SQS's name for the operation: a queue, or '' for the account's; noted at the SQS endpoint alone. */
  used?: (operation: string, queue: string) => void;
  /** The request's X-Amzn-Trace-Id, which each message it sends without an AWSTraceHeader of its own carries, as SQS keeps it. */
  traceHeader?: string;
}

type Input = Record<string, unknown>;
type Output = Record<string, unknown>;

/** What one request did to the queue it named, as SQS bills it and CloudWatch counts it. */
interface Usage {
  /** The queue it named, once found: a request that names none, or none there, isn't counted. */
  queue?: Queue;
  /** The bytes of the messages it carried, sent or received. */
  payloadBytes: number;
  /** The size of each message kept, and how many weren't, as they repeated one. */
  sentSizes: number[];
  repeated: number;
  received: number;
  deleted: number;
  emptyReceives: number;
}

/** What a send did to its queue: every message it carried is billed, and one that repeats another isn't kept, so not counted as sent. */
function countSent(usage: Usage, messages: Outgoing[], sent: Sent[]): void {
  usage.payloadBytes = messages.reduce((sum, { sizeBytes }) => sum + sizeBytes, 0);
  usage.sentSizes = messages.filter((_, place) => !sent[place].repeated).map(({ sizeBytes }) => sizeBytes);
  usage.repeated = messages.length - usage.sentSizes.length;
}

/** The operations a read-only key may call, as IAM's read access level has them. */
export const READ_OPERATIONS = new Set(['GetQueueUrl', 'GetQueueAttributes', 'ListQueues', 'ListQueueTags', 'ListDeadLetterSourceQueues', 'ListMessageMoveTasks', 'ReceiveMessage']);

/** The operations that send messages, or have FF send them: they need the account's credit, as an upload to a bucket does. */
export const SENDING_OPERATIONS = new Set(['SendMessage', 'SendMessageBatch', 'StartMessageMoveTask']);

/** SQS's most entries in a batch, and the most a batch's messages hold together. */
const MAX_BATCH = 10;
const MAX_BATCH_BYTES = 1_048_576;

/** The most moves of a dead-letter queue's messages one list gives, SQS's. */
const MAX_MOVES_LISTED = 10;

/** A megabyte, as the plans count what messages hold. */
const MB = 1024 * 1024;

/** How long a long poll waits for news before it asks the database again: delays end and visibility timeouts expire without news. */
const POLL_MS = 1000;

const text = (input: Input, name: string): string | undefined => {
  const value = input[name];
  return typeof value === 'string' ? value : undefined;
};

/** Who the audit log names for the caller's changes, when FF's API's request doesn't. */
const changedBy = (caller: Caller): ChangedBy => ({ ...(caller.actor ? { actor: caller.actor } : {}), ...(caller.ip ? { ip: caller.ip } : {}) });

/** The settings as the audit log keeps them: the policy's document rather than its text, as a bucket's. */
const auditedSettings = ({ policy, ...settings }: Partial<QueueSettings>): Record<string, unknown> => ({
  ...settings,
  ...(policy === undefined ? {} : { policy: policy === null ? null : (JSON.parse(policy) as unknown) }),
});

/** TagQueue's Tags, and CreateQueue's tags: an object of strings, each a tag's value by its key. */
function tagsOf(sent: unknown, name: string): Record<string, string> {
  if (!sent || typeof sent !== 'object' || Array.isArray(sent) || Object.values(sent).some((value) => typeof value !== 'string')) {
    throw invalidParameter(`Value for parameter ${name} is invalid. Reason: It must map each tag's key to its value, a string.`);
  }
  return sent as Record<string, string>;
}

/** The tags' refusal, a tag AWS wouldn't take or past 50, as SQS answers it. */
const asSqs = <T>(work: Promise<T>): Promise<T> =>
  work.catch((error: unknown) => {
    throw error instanceof BadRequestException ? invalidParameter(error.message) : error;
  });

/** A list parameter's items; none when it isn't a list. */
const list = (value: unknown): unknown[] => (Array.isArray(value) ? (value as unknown[]) : []);

/** A whole number parameter in its range, or the default when it isn't given. */
function integer(input: Input, name: string, min: number, max: number, otherwise: number): number {
  const value = input[name];
  if (value === undefined || value === null) return otherwise;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw invalidValue(value, name, `Must be between ${min} and ${max}.`);
  }
  return value;
}

/** Whether a receive asked for an attribute: All, its name, or a prefix ending in .*. */
const asked = (names: unknown, name: string): boolean =>
  Array.isArray(names) &&
  names.some((wanted) => typeof wanted === 'string' && (wanted === 'All' || wanted === '.*' || wanted === name || (wanted.endsWith('.*') && name.startsWith(wanted.slice(0, -1)))));

/**
 * Amazon SQS's operations on an account's queues, standard and FIFO, as its JSON
 * protocol takes them: the caller's key reaches the account's queues, a
 * read-only one only reading them (ADR 0010). Queues' URLs are
 * <endpoint>/<account>/<name>, under the endpoint the caller reached; a URL
 * names its queue by its path, whatever its host; another account's queue is
 * one that doesn't exist. A long poll waits for its queue's news, from any
 * backend. Each request that names a queue of the account is counted, as SQS
 * bills it, each 64 KB of the messages it carries a request, with the
 * messages it sent, received and deleted, whether it came by the SQS endpoint
 * or by FF's API.
 */
export class SqsOperations {
  constructor(
    private readonly queues: CustomerQueues,
    private readonly store: QueueStore,
    private readonly events: QueueEvents,
    private readonly audit: AuditService,
    private readonly counts: QueueRequestCounts,
    private readonly tags: ResourceTagsService,
    private readonly moves: QueueMoveTasks,
    private readonly base: string,
    private readonly region: string,
  ) {}

  /** A change of a queue, in the audit log, whichever way it came. */
  private record(caller: Caller, action: AuditAction, queue: string, details?: Record<string, unknown>): Promise<void> {
    return this.audit.record({ accountId: caller.accountId, action, resource: `queue:${queue}`, ...(details ? { details } : {}), ...changedBy(caller) });
  }

  /** The operation's answer, by SQS's name for it. */
  async run(operation: string, input: Input, caller: Caller): Promise<Output> {
    const handler = this.handlers[operation];
    if (!handler) throw unsupportedOperation(`The operation ${operation || '(none)'} is not one of SQS's that FF offers.`);
    if (caller.readOnly && !READ_OPERATIONS.has(operation)) throw accessDenied(`The access key is read-only: it can't call ${operation}.`);
    const usage: Usage = { payloadBytes: 0, sentSizes: [], repeated: 0, received: 0, deleted: 0, emptyReceives: 0 };
    try {
      return await handler(input, caller, usage);
    } finally {
      // Each request that named a queue there, answered or refused, whichever way it came; ListQueues names none.
      const { queue } = usage;
      if (queue || operation === 'ListQueues') caller.used?.(operation, queue?.name ?? '');
      if (queue) {
        this.counts.count({
          queueId: queue.id,
          accountId: queue.accountId,
          queueName: queue.name,
          requests: billedRequests(usage.payloadBytes),
          sentSizes: usage.sentSizes,
          repeated: usage.repeated,
          received: usage.received,
          deleted: usage.deleted,
          emptyReceives: usage.emptyReceives,
        });
      }
    }
  }

  private readonly handlers: Record<string, (input: Input, caller: Caller, usage: Usage) => Promise<Output>> = {
    CreateQueue: (input, caller, usage) => this.createQueue(input, caller, usage),
    GetQueueUrl: (input, caller, usage) => this.getQueueUrl(input, caller, usage),
    ListQueues: (input, caller) => this.listQueues(input, caller),
    ListDeadLetterSourceQueues: async (input, caller, usage) => {
      const queue = await this.queueOf(input, caller, usage);
      const page = await this.queues.sourcesOf(caller.accountId, this.arnOf(queue), integer(input, 'MaxResults', 1, 1000, 1000), text(input, 'NextToken'));
      // SQS spells this list in lower case, and gives it empty.
      return { queueUrls: this.reachedUrls(page, caller), ...(page.nextToken ? { NextToken: page.nextToken } : {}) };
    },
    StartMessageMoveTask: (input, caller, usage) => this.startMove(input, caller, usage),
    ListMessageMoveTasks: async (input, caller, usage) => {
      const queue = await this.queueByArn(text(input, 'SourceArn'), 'SourceArn', caller, usage);
      const tasks = await this.moves.latest(queue, integer(input, 'MaxResults', 1, MAX_MOVES_LISTED, 1));
      return { Results: tasks.map((task) => this.moveOf(task, this.arnOf(queue))) };
    },
    CancelMessageMoveTask: async (input, caller, usage) => {
      const handle = text(input, 'TaskHandle');
      if (!handle) throw missingParameter('TaskHandle');
      const { taskId, sourceArn } = parseTaskHandle(handle);
      const queue = await this.queueByArn(sourceArn, 'SourceArn', caller, usage);
      const { moved } = await this.moves.cancel(queue, taskId, new Date());
      await this.record(caller, 'queue.cancel_move_task', queue.name, { task: taskId, moved });
      return { ApproximateNumberOfMessagesMoved: moved };
    },
    GetQueueAttributes: async (input, caller, usage) => {
      const queue = await this.queueOf(input, caller, usage);
      return { Attributes: attributesOf(queue, await this.queues.counts(queue, new Date()), input.AttributeNames, this.region) };
    },
    SetQueueAttributes: async (input, caller, usage) => {
      const queue = await this.queueOf(input, caller, usage);
      if (input.Attributes === undefined) throw missingParameter('Attributes');
      const settings = settingsOf(input.Attributes, this.region, caller.accountId, queue);
      await this.queues.setAttributes(queue, settings, this.region);
      await this.record(caller, 'queue.update', queue.name, { attributes: auditedSettings(settings) });
      return {};
    },
    // Permissions are statements of the queue's policy, which FF keeps without effect.
    AddPermission: async (input, caller, usage) => {
      const queue = await this.queueOf(input, caller, usage);
      const permission = permissionOf(input, this.arnOf(queue));
      await this.queues.changePolicy(queue, (policy) => withPermission(policy, permission));
      await this.record(caller, 'queue.add_permission', queue.name, { ...permission });
      return {};
    },
    RemovePermission: async (input, caller, usage) => {
      const queue = await this.queueOf(input, caller, usage);
      const label = labelOf(input);
      await this.queues.changePolicy(queue, (policy) => withoutPermission(policy, label));
      await this.record(caller, 'queue.remove_permission', queue.name, { label });
      return {};
    },
    DeleteQueue: async (input, caller, usage) => {
      const queue = await this.queueOf(input, caller, usage);
      await this.queues.delete(queue);
      await this.record(caller, 'queue.delete', queue.name);
      return {};
    },
    PurgeQueue: async (input, caller, usage) => {
      const queue = await this.queueOf(input, caller, usage);
      await this.queues.purge(queue);
      await this.record(caller, 'queue.purge', queue.name);
      return {};
    },
    SendMessage: (input, caller, usage) => this.sendMessage(input, caller, usage),
    SendMessageBatch: (input, caller, usage) => this.sendMessageBatch(input, caller, usage),
    ReceiveMessage: (input, caller, usage) => this.receiveMessage(input, caller, usage),
    DeleteMessage: async (input, caller, usage) => {
      const queue = await this.queueOf(input, caller, usage);
      return (await this.deleteMessages(queue, [input], usage))(input);
    },
    DeleteMessageBatch: async (input, caller, usage) => {
      const queue = await this.queueOf(input, caller, usage);
      return this.batch(input, await this.deleteMessages(queue, this.entries(input), usage));
    },
    ChangeMessageVisibility: async (input, caller, usage) => {
      const queue = await this.queueOf(input, caller, usage);
      await this.changeVisibility(queue, input);
      return {};
    },
    ChangeMessageVisibilityBatch: async (input, caller, usage) => {
      const queue = await this.queueOf(input, caller, usage);
      return this.batch(input, async (entry) => {
        await this.changeVisibility(queue, entry);
        return {};
      });
    },
    TagQueue: async (input, caller, usage) => {
      const queue = await this.queueOf(input, caller, usage);
      if (input.Tags === undefined) throw missingParameter('Tags');
      await asSqs(this.tags.tag(caller.accountId, taggedQueue(queue), tagsOf(input.Tags, 'Tags'), changedBy(caller)));
      return {};
    },
    UntagQueue: async (input, caller, usage) => {
      const queue = await this.queueOf(input, caller, usage);
      const keys = list(input.TagKeys);
      if (keys.length === 0) throw missingParameter('TagKeys');
      if (keys.some((key) => typeof key !== 'string')) throw invalidParameter('Value for parameter TagKeys is invalid. Reason: Each tag key must be a string.');
      await this.tags.untag(caller.accountId, taggedQueue(queue), keys as string[], changedBy(caller));
      return {};
    },
    ListQueueTags: async (input, caller, usage) => {
      const tags = await this.tags.of(taggedQueue(await this.queueOf(input, caller, usage)));
      return Object.keys(tags).length > 0 ? { Tags: tags } : {};
    },
  };

  /** A queue's URL, as SQS's: <endpoint>/<account>/<name>, under the endpoint given, else FF_SQS_BASE. */
  urlOf(queue: Pick<Queue, 'accountId' | 'name'>, endpoint = this.base): string {
    return `${endpoint}/${queue.accountId}/${queue.name}`;
  }

  /** The caller's account's queue a URL names, whatever its host: by its path, /<account>/<name>; another account's doesn't exist for it. */
  private async queueOf(input: Input, caller: Caller, usage: Usage): Promise<Queue> {
    const url = text(input, 'QueueUrl');
    if (url === undefined) throw missingParameter('QueueUrl');
    const named = parseQueueUrl(url);
    if (!named || named.accountId !== caller.accountId) throw queueDoesNotExist();
    this.reach(caller, named.name, url);
    const queue = await this.queues.find(caller.accountId, named.name);
    if (!queue) throw queueDoesNotExist();
    usage.queue = queue;
    return queue;
  }

  /** A queue the caller's key doesn't name, as IAM refuses one: before it is looked for, whether it is there or not. */
  private reach(caller: Caller, name: string, resource: string): void {
    if (caller.reach && !reachesQueue(caller.reach, name)) {
      throw accessDenied(`Access to the resource ${resource} is denied: the access key names the queues it reaches, and not this one.`);
    }
  }

  /** The account's queue an ARN names, as the operations that take one find it; counted, when it is the one the request is about. */
  private async queueByArn(arn: string | undefined, parameter: string, caller: Caller, usage?: Usage): Promise<Queue> {
    if (!arn) throw missingParameter(parameter);
    const named = parseQueueArn(arn);
    if (named && named.accountId === caller.accountId && named.region === this.region) {
      this.reach(caller, named.name, arn);
      const queue = await this.queues.find(caller.accountId, named.name);
      if (queue && usage) usage.queue = queue;
      if (queue) return queue;
    }
    throw resourceNotFound(`The resource that you specified for the ${parameter} parameter doesn't exist.`);
  }

  /** A move of a dead-letter queue's messages started: to the queue named, which the caller's key reaches, else each to the one it came from, when the key reaches that. */
  private async startMove(input: Input, caller: Caller, usage: Usage): Promise<Output> {
    const queue = await this.queueByArn(text(input, 'SourceArn'), 'SourceArn', caller, usage);
    const sourceArn = this.arnOf(queue);
    const destinationArn = text(input, 'DestinationArn') ?? null;
    const destination = destinationArn === null ? null : await this.queueByArn(destinationArn, 'DestinationArn', caller);
    if (destination?.id === queue.id) throw invalidParameter("The destination must be another queue than the one its messages leave.");
    if (destination && destination.fifo !== queue.fifo) throw invalidParameter(`The destination must be a ${queue.fifo ? 'FIFO' : 'standard'} queue, as the one its messages leave.`);
    const perSecond = input.MaxNumberOfMessagesPerSecond;
    const maxPerSecond = perSecond === undefined || perSecond === null ? null : integer(input, 'MaxNumberOfMessagesPerSecond', 1, MAX_MOVES_PER_SECOND, 1);
    if ((await this.queues.sourcesOf(caller.accountId, sourceArn, 1)).queues.length === 0) throw invalidParameter('Source queue must be configured as a Dead Letter Queue.');
    const task = await this.moves.start(queue, { destinationArn, reach: caller.reach?.queues ?? null, maxPerSecond }, new Date());
    await this.record(caller, 'queue.start_move_task', queue.name, { task: task.id, toMove: task.toMove, destinationArn, maxPerSecond });
    return { TaskHandle: taskHandle(task.id, sourceArn) };
  }

  /** A move as SQS lists it: its handle while it runs alone, and what it was given or came to, when it was. */
  private moveOf(task: QueueMoveTask, sourceArn: string): Output {
    return {
      ...(task.status === 'RUNNING' ? { TaskHandle: taskHandle(task.id, sourceArn) } : {}),
      Status: task.status,
      SourceArn: sourceArn,
      ...(task.destinationArn === null ? {} : { DestinationArn: task.destinationArn }),
      ...(task.maxPerSecond === null ? {} : { MaxNumberOfMessagesPerSecond: task.maxPerSecond }),
      ApproximateNumberOfMessagesMoved: task.moved,
      ApproximateNumberOfMessagesToMove: task.toMove,
      ...(task.failureReason === null ? {} : { FailureReason: task.failureReason }),
      StartedTimestamp: task.startedAt.getTime(),
    };
  }

  private async createQueue(input: Input, caller: Caller, usage: Usage): Promise<Output> {
    const name = checkQueueName(input.QueueName, input.Attributes);
    this.reach(caller, name, this.urlOf({ accountId: caller.accountId, name }, caller.endpoint));
    const settings = settingsOf(input.Attributes, this.region, caller.accountId);
    // A new queue's tags, checked and kept in the transaction that makes it; a queue there already keeps its own, as SQS's.
    const tags = input.tags === undefined ? {} : tagsOf(input.tags, 'tags');
    const tagged = Object.keys(tags).length > 0;
    const { queues: limit, fifoQueues: fifoLimit } = caller.plan.limits;
    const plan = { name: caller.plan.name, limit, fifoLimit };
    const { queue, created } = await asSqs(
      this.queues.create(caller.accountId, name, settings, plan, this.region, tagged ? (manager, made) => this.tags.putNew(manager, caller.accountId, taggedQueue(made), tags) : undefined),
    );
    usage.queue = queue;
    if (created) await this.record(caller, 'queue.create', queue.name, { attributes: auditedSettings(settings), ...(tagged ? { tags } : {}) });
    return { QueueUrl: this.urlOf(queue, caller.endpoint) };
  }

  private async getQueueUrl(input: Input, caller: Caller, usage: Usage): Promise<Output> {
    const name = text(input, 'QueueName');
    if (!name) throw missingParameter('QueueName');
    const owner = text(input, 'QueueOwnerAWSAccountId');
    if (owner !== undefined && owner !== caller.accountId) throw queueDoesNotExist();
    this.reach(caller, name, this.urlOf({ accountId: caller.accountId, name }, caller.endpoint));
    const queue = await this.queues.find(caller.accountId, name);
    if (!queue) throw queueDoesNotExist();
    usage.queue = queue;
    return { QueueUrl: this.urlOf(queue, caller.endpoint) };
  }

  private async listQueues(input: Input, caller: Caller): Promise<Output> {
    const max = integer(input, 'MaxResults', 1, 1000, 1000);
    const page = await this.queues.list(caller.accountId, text(input, 'QueueNamePrefix') ?? '', max, text(input, 'NextToken'));
    const urls = this.reachedUrls(page, caller);
    return { ...(urls.length ? { QueueUrls: urls } : {}), ...(page.nextToken ? { NextToken: page.nextToken } : {}) };
  }

  /** The URLs of a page's queues: a key that names its queues lists those alone. */
  private reachedUrls(page: QueuePage, caller: Caller): string[] {
    return page.queues.filter((queue) => !caller.reach || reachesQueue(caller.reach, queue.name)).map((queue) => this.urlOf(queue, caller.endpoint));
  }

  /** A message to keep, alone or a batch's entry, checked as SQS checks one, its size the queue's maximum at most. */
  private outgoing(queue: Queue, entry: Input, caller: Caller, batched: boolean): Outgoing {
    const body = checkBody(entry.MessageBody);
    const messageAttributes = checkMessageAttributes(entry.MessageAttributes);
    const systemAttributes = checkSystemAttributes(entry.MessageSystemAttributes);
    // SQS keeps the request's trace header for each of its messages that names no trace of its own: AWS's SDKs send
    // the header inside a function, as Lambda's recursion detection has them do.
    const trace = systemAttributes[TRACE_ATTRIBUTE] ? undefined : traceRoot(caller.traceHeader);
    if (trace) Object.assign(systemAttributes, traceSystemAttributes(trace));
    const sizeBytes = messageSize(body, messageAttributes);
    if (sizeBytes > queue.maximumMessageSize) {
      throw invalidParameter(`One or more parameters are invalid. Reason: Message must be shorter than ${queue.maximumMessageSize} bytes.`);
    }
    const meta: MessageMeta = {
      senderId: caller.keyId,
      ...(Object.keys(messageAttributes).length ? { messageAttributes } : {}),
      ...(Object.keys(systemAttributes).length ? { systemAttributes } : {}),
    };
    return { messageId: randomUUID(), body, ...this.placeOf(queue, entry, body, batched), meta, sizeBytes };
  }

  /**
   * A message's group, what a repeat of it is known by, and its delay. On a
   * FIFO queue the group is required, the deduplication ID is the sender's or,
   * where the queue has content-based deduplication, the body's, and the delay
   * is the queue's: a message's own is refused, but for 0, which SQS takes and
   * which changes nothing. On a standard queue, a deduplication ID is refused.
   */
  private placeOf(queue: Queue, entry: Input, body: string, batched: boolean): Pick<Outgoing, 'messageGroupId' | 'deduplicationId' | 'delaySeconds'> {
    const messageGroupId = checkToken(entry.MessageGroupId, 'MessageGroupId');
    const sent = checkToken(entry.MessageDeduplicationId, 'MessageDeduplicationId');
    const delaySeconds = integer(entry, 'DelaySeconds', 0, 900, queue.delaySeconds);
    if (!queue.fifo) {
      if (sent !== undefined) throw notForQueueType(sent, 'MessageDeduplicationId');
      return { ...(messageGroupId === undefined ? {} : { messageGroupId }), delaySeconds };
    }
    if (messageGroupId === undefined) {
      const missing = missingParameter('MessageGroupId');
      throw batched ? invalidParameter(missing.message) : missing;
    }
    const deduplicationId = sent ?? (queue.contentBasedDeduplication ? contentDeduplicationId(body) : undefined);
    if (deduplicationId === undefined) {
      throw invalidParameter('The queue should either have ContentBasedDeduplication enabled or MessageDeduplicationId provided explicitly');
    }
    if (entry.DelaySeconds) throw notForQueueType(entry.DelaySeconds, 'DelaySeconds');
    return { messageGroupId, deduplicationId, delaySeconds: queue.delaySeconds };
  }

  /** What the account's messages may hold together, the plan's; past it, sending is refused until some go. */
  private async checkRoom(caller: Caller, bytes: number): Promise<void> {
    const room = caller.plan.limits.queueStorageMb * MB;
    if ((await this.store.accountBytes(caller.accountId)) + bytes > room) {
      throw overLimit(
        `The account's messages hold ${caller.plan.limits.queueStorageMb} MB together, the ${caller.plan.name} plan's limit, its functions' asynchronous calls among them: try again once some are deleted.`,
      );
    }
  }

  /** What SendMessage answers of a message: its ID, and its number on a FIFO queue, the first one's for a repeat; and the MD5 sums of what was sent, which the SDKs check. */
  private sent(message: Outgoing, { messageId, sequenceNumber }: Sent): Output {
    const attributes = attributesMd5(message.meta.messageAttributes ?? {});
    const system = attributesMd5(message.meta.systemAttributes ?? {});
    return {
      MessageId: messageId,
      MD5OfMessageBody: md5Hex(message.body),
      ...(attributes ? { MD5OfMessageAttributes: attributes } : {}),
      ...(system ? { MD5OfMessageSystemAttributes: system } : {}),
      ...(sequenceNumber ? { SequenceNumber: sequenceNumber } : {}),
    };
  }

  private async sendMessage(input: Input, caller: Caller, usage: Usage): Promise<Output> {
    const queue = await this.queueOf(input, caller, usage);
    const message = this.outgoing(queue, input, caller, false);
    await this.checkRoom(caller, message.sizeBytes);
    const [sent] = await this.queues.send(queue, [message], new Date());
    countSent(usage, [message], [sent]);
    return this.sent(message, sent);
  }

  private async sendMessageBatch(input: Input, caller: Caller, usage: Usage): Promise<Output> {
    const queue = await this.queueOf(input, caller, usage);
    const entries = this.entries(input);
    const kept: Array<{ id: string; message: Outgoing }> = [];
    const failed: Output[] = [];
    for (const entry of entries) {
      try {
        kept.push({ id: entry.Id as string, message: this.outgoing(queue, entry, caller, true) });
      } catch (error) {
        if (!(error instanceof SqsError)) throw error;
        failed.push({ Id: entry.Id, Code: error.type, SenderFault: true, Message: error.message });
      }
    }
    const bytes = kept.reduce((sum, { message }) => sum + message.sizeBytes, 0);
    if (bytes > MAX_BATCH_BYTES) {
      throw new SqsError(400, 'BatchRequestTooLong', `Batch requests cannot be longer than ${MAX_BATCH_BYTES} bytes. You have sent ${bytes} bytes.`);
    }
    await this.checkRoom(caller, bytes);
    const sent = await this.queues.send(queue, kept.map(({ message }) => message), new Date());
    countSent(usage, kept.map(({ message }) => message), sent);
    return { Successful: kept.map(({ id, message }, place) => ({ Id: id, ...this.sent(message, sent[place]) })), Failed: failed };
  }

  /** A batch's entries, as SQS checks them: 1 to 10, each with an ID of its own. */
  private entries(input: Input): Input[] {
    const entries = input.Entries;
    if (!Array.isArray(entries) || entries.length === 0) throw new SqsError(400, 'EmptyBatchRequest', 'The batch request doesn\'t contain any entries.');
    if (entries.length > MAX_BATCH) throw new SqsError(400, 'TooManyEntriesInBatchRequest', `Maximum number of entries per request are ${MAX_BATCH}. You have sent ${entries.length}.`);
    const ids = new Set<string>();
    for (const entry of entries as Input[]) {
      const id = entry?.Id;
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) {
        throw new SqsError(400, 'InvalidBatchEntryId', 'A batch entry id can only contain alphanumeric characters, hyphens and underscores. It can be at most 80 letters long.');
      }
      if (ids.has(id)) throw new SqsError(400, 'BatchEntryIdsNotDistinct', `Id ${id} repeated.`);
      ids.add(id);
    }
    return entries as Input[];
  }

  /** Each entry of a batch, its failure SQS's failed entry rather than the batch's. */
  private async batch(input: Input, each: (entry: Input) => Output | Promise<Output>): Promise<Output> {
    const successful: Output[] = [];
    const failed: Output[] = [];
    for (const entry of this.entries(input)) {
      try {
        successful.push({ Id: entry.Id, ...(await each(entry)) });
      } catch (error) {
        if (!(error instanceof SqsError)) throw error;
        failed.push({ Id: entry.Id, Code: error.type, SenderFault: error.fault === 'Sender', Message: error.message });
      }
    }
    return { Successful: successful, Failed: failed };
  }

  private receipt(handle: unknown): Receipt {
    if (handle === undefined) throw missingParameter('ReceiptHandle');
    const receipt = parseReceiptHandle(handle);
    if (!receipt) throw receiptHandleIsInvalid(handle);
    return receipt;
  }

  /**
   * Deletes the messages these receipt handles name, together: one by one, a
   * batch of ten would hold its groups, and commit, ten times. What it gives
   * answers each entry, or refuses it. A valid handle counts as a message
   * deleted, as CloudWatch counts one, an older one too, which deletes
   * nothing; on a FIFO queue, one whose time has passed is refused.
   */
  private async deleteMessages(queue: Queue, entries: Input[], usage: Usage): Promise<(entry: Input) => Output> {
    const receipts = new Map<Input, Receipt>();
    for (const entry of entries) {
      const receipt = parseReceiptHandle(entry.ReceiptHandle);
      if (receipt) receipts.set(entry, receipt);
    }
    const expired = new Set(await this.queues.deleteMessages(queue, [...receipts.values()], new Date()));
    return (entry) => {
      const receipt = receipts.get(entry) ?? this.receipt(entry.ReceiptHandle);
      if (expired.has(receipt)) throw invalidValue(entry.ReceiptHandle, 'ReceiptHandle', 'The receipt handle has expired.');
      usage.deleted += 1;
      return {};
    };
  }

  private async changeVisibility(queue: Queue, input: Input): Promise<void> {
    const receipt = this.receipt(input.ReceiptHandle);
    if (input.VisibilityTimeout === undefined) throw missingParameter('VisibilityTimeout');
    const timeout = integer(input, 'VisibilityTimeout', 0, 43_200, 0);
    if (!(await this.queues.changeVisibility(queue, receipt, timeout, new Date()))) {
      throw new SqsError(400, 'MessageNotInflight', 'The message referred to is not in flight.');
    }
  }

  /**
   * Up to MaxNumberOfMessages messages, each hidden for the visibility timeout;
   * with a wait, a long poll: none now, it waits for its queue's news, up to
   * the wait, answering as soon as there are messages. On a FIFO queue, one
   * that names its attempt is answered as that attempt was.
   */
  private async receiveMessage(input: Input, caller: Caller, usage: Usage): Promise<Output> {
    const queue = await this.queueOf(input, caller, usage);
    const max = integer(input, 'MaxNumberOfMessages', 1, 10, 1);
    const visibility = integer(input, 'VisibilityTimeout', 0, 43_200, queue.visibilityTimeout);
    const wait = integer(input, 'WaitTimeSeconds', 0, 20, queue.receiveWaitSeconds);
    const attempt = checkToken(input.ReceiveRequestAttemptId, 'ReceiveRequestAttemptId');
    if (attempt !== undefined && !queue.fifo) throw notForQueueType(attempt, 'ReceiveRequestAttemptId');
    const deadline = Date.now() + wait * 1000;
    let received = await this.queues.receive(queue, max, visibility, new Date(), attempt);
    while (received.length === 0 && Date.now() < deadline && !caller.signal?.aborted) {
      await this.events.wait(queue.id, Math.min(POLL_MS, deadline - Date.now()), caller.signal);
      received = await this.queues.receive(queue, max, visibility, new Date(), attempt);
    }
    usage.received = received.length;
    usage.payloadBytes = received.reduce((sum, message) => sum + message.sizeBytes, 0);
    usage.emptyReceives = received.length === 0 ? 1 : 0;
    const systemNames = [...list(input.AttributeNames), ...list(input.MessageSystemAttributeNames)];
    return received.length ? { Messages: received.map((message) => this.message(message, systemNames, input.MessageAttributeNames)) } : {};
  }

  /** A message as ReceiveMessage answers it: the attributes asked for, and the MD5 sums of what is answered. */
  private message(message: Received, systemNames: unknown[], attributeNames: unknown): Output {
    const attributes = Object.fromEntries(Object.entries(systemAttributesOf(message)).filter(([name]) => asked(systemNames, name)));
    const messageAttributes: Record<string, MessageAttribute> = Object.fromEntries(
      Object.entries(message.meta.messageAttributes ?? {}).filter(([name]) => asked(attributeNames, name)),
    );
    const md5 = attributesMd5(messageAttributes);
    return {
      MessageId: message.messageId,
      ReceiptHandle: receiptHandle({ id: message.id, receiveCount: message.receiveCount, messageId: message.messageId }),
      MD5OfBody: md5Hex(message.body),
      Body: message.body,
      ...(Object.keys(attributes).length ? { Attributes: attributes } : {}),
      ...(md5 ? { MD5OfMessageAttributes: md5, MessageAttributes: messageAttributes } : {}),
    };
  }

  /** A queue's ARN, for those who name it as a destination or a dead-letter queue. */
  arnOf(queue: Pick<Queue, 'accountId' | 'name'>): string {
    return queueArn(this.region, queue.accountId, queue.name);
  }
}
