import type { Queue, QueueAttributes, QueueMessages, QueueMetrics, QueueMove, RedriveAllowPolicy, RedrivePolicy } from '../services/api';
import { formatSize } from './databases';

/** A queue's name, as the API takes it: SQS's rule, a FIFO queue's ending with .fifo. contract.test.ts checks it against the API's. */
export const QUEUE_NAME = /^(?:[A-Za-z0-9_-]{1,80}|[A-Za-z0-9_-]{1,75}\.fifo)$/;

/** Why the API would refuse the name, said before sending it; null when it would take it. */
export function queueNameProblem(name: string): string | null {
  if (name === '') return 'Give the queue a name';
  if (!QUEUE_NAME.test(name)) return "1 to 80 letters, digits, hyphens or underscores, as SQS names queues, a FIFO queue's ending with .fifo";
  return null;
}

/** Whether a name is a FIFO queue's: its ending alone says so, as SQS's. */
export const isFifoName = (name: string): boolean => name.endsWith('.fifo');

/** The name a queue is made with: a FIFO queue's gets its ending, typed or not. */
export const nameToMake = (typed: string, fifo: boolean): string => (fifo && typed !== '' && !isFifoName(typed) ? `${typed}.fifo` : typed);

/** The queues of the same type as one: its dead-letter queue, and where its messages are moved, must be of its own. */
export const ofItsType = (queue: Pick<Queue, 'fifoQueue'>, others: Queue[]): Queue[] => others.filter((other) => other.fifoQueue === queue.fifoQueue);

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;

/** A number of seconds as people read it: days, hours or minutes when it is whole ones, else seconds. */
export function durationText(seconds: number): string {
  if (seconds !== 0 && seconds % 86_400 === 0) return plural(seconds / 86_400, 'day');
  if (seconds !== 0 && seconds % 3600 === 0) return plural(seconds / 3600, 'hour');
  if (seconds !== 0 && seconds % 60 === 0) return plural(seconds / 60, 'minute');
  return plural(seconds, 'second');
}

/** What messages hold, as people read it: bytes, KB under a megabyte, else MB and GB as databases and buckets say theirs. */
export function bytesText(bytes: number): string {
  if (bytes < 1024) return plural(bytes, 'byte');
  if (bytes < 1024 * 1024) return `${(Math.round((bytes / 1024) * 10) / 10).toLocaleString('en-US', { maximumFractionDigits: 1 })} KB`;
  return formatSize(bytes);
}

/** A queue's messages, in a few words. */
export function messagesText(messages: QueueMessages): string {
  const parts = [`${messages.available} waiting`];
  if (messages.inFlight) parts.push(`${messages.inFlight} in flight`);
  if (messages.delayed) parts.push(`${messages.delayed} delayed`);
  return parts.join(', ');
}

/** SQS's attributes a queue's form edits, with the API's bounds and what each means. */
export const QUEUE_ATTRIBUTES = [
  { field: 'visibilityTimeout', label: 'Visibility timeout', min: 0, max: 43_200, unit: 'seconds', help: 'How long a message received is hidden from other receives; 12 hours at most' },
  { field: 'messageRetentionPeriod', label: 'Retention', min: 60, max: 1_209_600, unit: 'seconds', help: 'How long a message is kept, received or not; a minute to 14 days' },
  { field: 'delaySeconds', label: 'Delivery delay', min: 0, max: 900, unit: 'seconds', help: 'How long a new message waits before it can be received; 15 minutes at most' },
  { field: 'receiveMessageWaitTimeSeconds', label: 'Receive wait', min: 0, max: 20, unit: 'seconds', help: 'How long a receive that names no wait waits for a message: a long poll' },
  { field: 'maximumMessageSize', label: 'Largest message', min: 1024, max: 1_048_576, unit: 'bytes', help: 'A message\'s body and attributes together; 1 KiB to 1 MiB' },
] as const;
type AttributeField = (typeof QUEUE_ATTRIBUTES)[number]['field'];

/** Where a queue's dead letters go, in a few words: a dead-letter queue deleted since takes none, and its messages keep coming back. */
export function deadLetterText(arn: string, queues: Array<Pick<Queue, 'arn'>>): string {
  const name = nameOfQueueArn(arn);
  return queues.some((queue) => queue.arn === arn) ? `dead letters to ${name}` : `dead letters to ${name}, which is gone: none moves`;
}

/** The most queues a dead-letter queue may name as those that may use it, SQS's. */
const MAX_USED_BY = 10;

/** The queue's form: its attributes as typed, and its dead-letter queue by name, '' for none. */
export interface QueueForm {
  values: Record<AttributeField, string>;
  deadLetterQueue: string;
  maxReceiveCount: string;
  /** Which queues may use it as their dead-letter queue, and their names when only some may. */
  usedBy: RedriveAllowPolicy['redrivePermission'];
  usedByQueues: string[];
  /** Its policy's JSON, '' for none. */
  policy: string;
  /** A FIFO queue's three, which a standard queue's form neither shows nor sends. */
  contentBasedDeduplication: boolean;
  deduplicationScope: NonNullable<Queue['deduplicationScope']>;
  fifoThroughputLimit: NonNullable<Queue['fifoThroughputLimit']>;
}

/** The name a queue's ARN ends with: arn:aws:sqs:<region>:<account>:<name>. */
export const nameOfQueueArn = (arn: string): string => arn.slice(arn.lastIndexOf(':') + 1);

/** The ARN of the queue of that name in the same account. */
const arnBeside = (queue: Pick<Queue, 'arn'>, name: string): string => `${queue.arn.slice(0, queue.arn.lastIndexOf(':') + 1)}${name}`;

/** The queues that may use it as their dead-letter queue, by name. */
const usedByQueues = (queue: Pick<Queue, 'redriveAllowPolicy'>): string[] => (queue.redriveAllowPolicy?.sourceQueueArns ?? []).map(nameOfQueueArn);

/** Which queues may use it as their dead-letter queue, in a few words. */
export function usedByText(queue: Pick<Queue, 'redriveAllowPolicy'>): string {
  const permission = queue.redriveAllowPolicy?.redrivePermission ?? 'allowAll';
  if (permission === 'byQueue') return `Only ${usedByQueues(queue).join(', ')}`;
  return permission === 'denyAll' ? 'No queue' : 'Any queue of the account';
}

/** A queue's policy as its form shows it, '' for none. */
export const policyText = (queue: Pick<Queue, 'policy'>): string => (queue.policy ? JSON.stringify(queue.policy, null, 2) : '');

/** The policy a form holds: none when empty, undefined when it isn't a JSON object with a Statement. */
function policyFrom(text: string): Record<string, unknown> | null | undefined {
  if (text.trim() === '') return null;
  try {
    const policy: unknown = JSON.parse(text);
    return typeof policy === 'object' && policy !== null && 'Statement' in policy ? (policy as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The form for a queue, as it is. */
export function queueForm(queue: Queue): QueueForm {
  return {
    values: Object.fromEntries(QUEUE_ATTRIBUTES.map(({ field }) => [field, String(queue[field])])) as Record<AttributeField, string>,
    deadLetterQueue: queue.redrivePolicy ? nameOfQueueArn(queue.redrivePolicy.deadLetterTargetArn) : '',
    maxReceiveCount: String(queue.redrivePolicy?.maxReceiveCount ?? 5),
    usedBy: queue.redriveAllowPolicy?.redrivePermission ?? 'allowAll',
    usedByQueues: usedByQueues(queue),
    policy: policyText(queue),
    contentBasedDeduplication: queue.contentBasedDeduplication ?? false,
    deduplicationScope: queue.deduplicationScope ?? 'queue',
    fifoThroughputLimit: queue.fifoThroughputLimit ?? 'perQueue',
  };
}

/**
 * The body of PATCH /queues/:name: the attributes that changed, the redrive
 * policy, its dead-letter queue by its ARN, under the queue's own account and
 * region, which queues may use it as theirs, and the policy; or what is wrong
 * in the form.
 */
export function queueAttributesBody(form: QueueForm, queue: Queue): { body: QueueAttributes } | { problem: string } {
  const body: QueueAttributes = {};
  for (const { field, label, min, max, unit } of QUEUE_ATTRIBUTES) {
    const value = Number(form.values[field]);
    if (form.values[field].trim() === '' || !Number.isInteger(value) || value < min || value > max) {
      return { problem: `${label}: a whole number of ${unit}, from ${min} to ${max}` };
    }
    if (value !== queue[field]) body[field] = value;
  }
  if (form.deadLetterQueue === queue.name) return { problem: "A queue can't be its own dead-letter queue" };
  const count = Number(form.maxReceiveCount);
  if (form.deadLetterQueue && (!Number.isInteger(count) || count < 1 || count > 1000)) {
    return { problem: 'Received before it goes to the dead-letter queue: from 1 to 1,000 times' };
  }
  const redrive: RedrivePolicy | null = form.deadLetterQueue
    ? { deadLetterTargetArn: arnBeside(queue, form.deadLetterQueue), maxReceiveCount: count }
    : null;
  const before = queue.redrivePolicy;
  if (redrive?.deadLetterTargetArn !== before?.deadLetterTargetArn || redrive?.maxReceiveCount !== before?.maxReceiveCount) body.redrivePolicy = redrive;
  const named = form.usedBy === 'byQueue' ? [...form.usedByQueues].sort() : [];
  if (form.usedBy === 'byQueue' && (named.length === 0 || named.length > MAX_USED_BY)) {
    return { problem: `The queues that may use it as their dead-letter queue: choose 1 to ${MAX_USED_BY}` };
  }
  const allowed = queue.redriveAllowPolicy?.redrivePermission ?? 'allowAll';
  if (form.usedBy !== allowed || named.join() !== usedByQueues(queue).sort().join()) {
    // Every queue may, as with a queue that says nothing of it.
    if (form.usedBy === 'allowAll') body.redriveAllowPolicy = null;
    else body.redriveAllowPolicy = { redrivePermission: form.usedBy, ...(named.length > 0 ? { sourceQueueArns: named.map((name) => arnBeside(queue, name)) } : {}) };
  }
  if (form.policy !== policyText(queue)) {
    const policy = policyFrom(form.policy);
    if (policy === undefined) return { problem: "Policy: a JSON object with a Statement, as SQS's; empty for none" };
    body.policy = policy;
  }
  if (queue.fifoQueue) {
    if (form.fifoThroughputLimit === 'perMessageGroupId' && form.deduplicationScope !== 'messageGroup') {
      return { problem: "A throughput limit for each group needs a message known by its deduplication ID in its group, as on SQS" };
    }
    if (form.contentBasedDeduplication !== queue.contentBasedDeduplication) body.contentBasedDeduplication = form.contentBasedDeduplication;
    if (form.deduplicationScope !== queue.deduplicationScope) body.deduplicationScope = form.deduplicationScope;
    if (form.fifoThroughputLimit !== queue.fifoThroughputLimit) body.fifoThroughputLimit = form.fifoThroughputLimit;
  }
  return { body };
}

/** The most messages a move may be told to send back in a second, SQS's. */
const MAX_MOVES_PER_SECOND = 500;

/** The body of POST /queues/:name/redrive: the queue they go to, '' for where each came from, and the rate, '' for as fast as they go; or what is wrong. */
export function moveBody(queue: Pick<Queue, 'arn'>, to: string, rate: string): { body: { destinationArn?: string; maxNumberOfMessagesPerSecond?: number } } | { problem: string } {
  const perSecond = Number(rate);
  if (rate !== '' && (!Number.isInteger(perSecond) || perSecond < 1 || perSecond > MAX_MOVES_PER_SECOND)) {
    return { problem: `Messages a second: a whole number, from 1 to ${MAX_MOVES_PER_SECOND}, or empty for as fast as they go` };
  }
  return { body: { ...(to ? { destinationArn: arnBeside(queue, to) } : {}), ...(rate ? { maxNumberOfMessagesPerSecond: perSecond } : {}) } };
}

/** Why a move failed, by the API's name for the reason. */
const MOVE_FAILURES: Record<string, string> = {
  CouldNotDetermineMessageSource: 'the next message came from no queue, as it was sent here directly: choose the queue they go to',
  'AWS.SimpleQueueService.NonExistentQueue': 'the queue the next message goes to is gone: choose another',
  AccessDenied: "the access key that started it doesn't name the queue the next message goes to",
  TaskTimedOut: 'it ran for 36 hours, the longest a move may',
};

/** How a move of a dead-letter queue's messages stands, in a few words. */
export function moveText(move: Pick<QueueMove, 'status' | 'destinationArn' | 'moved' | 'toMove' | 'failureReason'>): string {
  const moved = `${move.moved.toLocaleString('en-US')} of ${move.toMove.toLocaleString('en-US')} sent ${move.destinationArn ? `to ${nameOfQueueArn(move.destinationArn)}` : 'back'}`;
  if (move.status === 'CANCELLED') return `Stopped: ${moved}`;
  if (move.status === 'FAILED') return `Failed: ${moved}; ${MOVE_FAILURES[move.failureReason ?? ''] ?? move.failureReason}`;
  return move.status === 'RUNNING' ? `Running: ${moved}` : `Done: ${moved}`;
}

/** The AWS CLI's commands for the queue, with an access key in the environment and AWS_ENDPOINT_URL_SQS the endpoint. */
export function cliCommands(queue: Pick<Queue, 'url' | 'fifoQueue'>): string {
  const place = queue.fifoQueue ? ' --message-group-id customer-42 --message-deduplication-id order-1' : '';
  return [
    `aws sqs send-message --queue-url ${queue.url} --message-body '{"hello": "world"}'${place}`,
    `aws sqs receive-message --queue-url ${queue.url} --wait-time-seconds 10`,
  ].join('\n');
}

/** The SQS endpoint a queue's URL is under: AWS_ENDPOINT_URL_SQS. */
export const endpointOf = (queue: Pick<Queue, 'url'>): string => new URL(queue.url).origin;

/** One hour of a queue, as its page lists it: the most messages waiting and in flight, its oldest message's age, and its messages sent, received and deleted; a FIFO queue's groups in flight at most, and its messages sent that repeated one. */
export interface QueueHour {
  at: string;
  waiting: number;
  inFlight: number;
  oldestSeconds: number;
  sent: number;
  received: number;
  deleted: number;
  groupsInFlight: number;
  repeated: number;
}

/** The hours of a queue's metrics, a point an hour, newest first: those it held a message in, or was asked something; quiet ones left out. */
export function queueHours(metrics: QueueMetrics, count = 12): QueueHour[] {
  const m = metrics.metrics;
  const hours: QueueHour[] = [];
  for (let index = metrics.timestamps.length - 1; index >= 0 && hours.length < count; index--) {
    const hour: QueueHour = {
      at: metrics.timestamps[index],
      waiting: m.ApproximateNumberOfMessagesVisible.Maximum[index],
      inFlight: m.ApproximateNumberOfMessagesNotVisible.Maximum[index],
      oldestSeconds: m.ApproximateAgeOfOldestMessage.Maximum[index],
      sent: m.NumberOfMessagesSent.Sum[index],
      received: m.NumberOfMessagesReceived.Sum[index],
      deleted: m.NumberOfMessagesDeleted.Sum[index],
      groupsInFlight: m.ApproximateNumberOfGroupsWithInflightMessages.Maximum[index],
      repeated: m.NumberOfDeduplicatedSentMessages.Sum[index],
    };
    const delayed = m.ApproximateNumberOfMessagesDelayed.Maximum[index];
    if (hour.waiting || hour.inFlight || delayed || hour.sent || hour.received || hour.deleted || hour.repeated || m.NumberOfEmptyReceives.Sum[index]) hours.push(hour);
  }
  return hours;
}

/** An age in seconds, in a few words: seconds under two minutes, then minutes, then hours, then days. */
export function ageText(seconds: number): string {
  if (seconds < 120) return plural(seconds, 'second');
  if (seconds < 7200) return plural(Math.floor(seconds / 60), 'minute');
  if (seconds < 172_800) return plural(Math.floor(seconds / 3600), 'hour');
  return plural(Math.floor(seconds / 86_400), 'day');
}
