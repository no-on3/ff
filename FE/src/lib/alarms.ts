import type { Alarm, AlarmBody, AlarmState } from '../services/api';
import { testUrlProblem } from './notifications';
import { isFifoName } from './queues';
import { CallsPick, EVERY_CALL, pickOf } from './versions';

/** The metrics an alarm watches and the statistics each has, as the API takes them; contract.test.ts checks them against its own. */
export const STATISTICS = {
  Invocations: ['Sum'],
  Errors: ['Sum'],
  Throttles: ['Sum'],
  ColdStarts: ['Sum'],
  Duration: ['Average', 'Maximum', 'p50', 'p95', 'p99'],
  Instances: ['Maximum', 'Average'],
  AsyncEventsReceived: ['Sum'],
  AsyncEventAge: ['Average', 'Maximum'],
  AsyncEventsDropped: ['Sum'],
  DestinationDeliveryFailures: ['Sum'],
  DatabaseConnections: ['Maximum', 'Average'],
  VolumeBytesUsed: ['Maximum', 'Average'],
  BucketSizeBytes: ['Average'],
  NumberOfObjects: ['Average'],
  AllRequests: ['Sum'],
  GetRequests: ['Sum'],
  PutRequests: ['Sum'],
  '4xxErrors': ['Sum'],
  '5xxErrors': ['Sum'],
  BytesDownloaded: ['Sum'],
  BytesUploaded: ['Sum'],
  Requests: ['Sum'],
  '4xxErrorRate': ['Average'],
  '5xxErrorRate': ['Average'],
  TotalErrorRate: ['Average'],
  ApproximateNumberOfMessagesVisible: ['Maximum', 'Average'],
  ApproximateNumberOfMessagesNotVisible: ['Maximum', 'Average'],
  ApproximateNumberOfMessagesDelayed: ['Maximum', 'Average'],
  ApproximateNumberOfGroupsWithInflightMessages: ['Maximum', 'Average'],
  ApproximateAgeOfOldestMessage: ['Maximum'],
  NumberOfMessagesSent: ['Sum'],
  NumberOfMessagesReceived: ['Sum'],
  NumberOfMessagesDeleted: ['Sum'],
  NumberOfEmptyReceives: ['Sum'],
  NumberOfDeduplicatedSentMessages: ['Sum'],
  SentMessageSize: ['Average', 'Maximum'],
  NumberOfMessagesPublished: ['Sum'],
  NumberOfNotificationsDelivered: ['Sum'],
  NumberOfNotificationsFailed: ['Sum'],
  NumberOfNotificationsFilteredOut: ['Sum'],
  NumberOfNotificationsRedrivenToDlq: ['Sum'],
  PublishSize: ['Average', 'Maximum'],
  BytesUsedForCache: ['Maximum', 'Average'],
  CurrConnections: ['Maximum', 'Average'],
  CacheHits: ['Sum'],
  CacheMisses: ['Sum'],
  Evictions: ['Sum'],
  Send: ['Sum'],
  Delivery: ['Sum'],
  Bounce: ['Sum'],
  Complaint: ['Sum'],
  'Reputation.BounceRate': ['Average'],
  'Reputation.ComplaintRate': ['Average'],
  Balance: ['Latest'],
  MonthToDateCharges: ['Latest'],
} as const;
export type Metric = keyof typeof STATISTICS;
export const METRICS = Object.keys(STATISTICS) as Metric[];
/** The account's money, read as it is: no function, one datapoint. */
export const BILLING_METRICS: readonly Metric[] = ['Balance', 'MonthToDateCharges'];
/** A customer's database's, an hour at a time: alarms on them are made on the database's page. */
export const DATABASE_METRICS: readonly Metric[] = ['DatabaseConnections', 'VolumeBytesUsed'];
/** A bucket's site's, as CloudWatch names a CloudFront distribution's: its visits, and the share of them that failed. */
export const SITE_ALARM_METRICS: readonly Metric[] = ['Requests', '4xxErrorRate', '5xxErrorRate', 'TotalErrorRate'];
/** A customer's bucket's, as CloudWatch names S3's: what it holds, and its requests; then its site's. */
export const BUCKET_METRICS: readonly Metric[] = [
  'BucketSizeBytes',
  'NumberOfObjects',
  'AllRequests',
  'GetRequests',
  'PutRequests',
  '4xxErrors',
  '5xxErrors',
  'BytesDownloaded',
  'BytesUploaded',
  ...SITE_ALARM_METRICS,
];
/** A FIFO queue's alone: its groups with a message in flight, and the messages sent that repeated one. */
export const FIFO_QUEUE_METRICS: readonly Metric[] = ['ApproximateNumberOfGroupsWithInflightMessages', 'NumberOfDeduplicatedSentMessages'];
/** A customer's queue's, as CloudWatch names SQS's: its messages, their age and size, and its requests. */
export const QUEUE_METRICS: readonly Metric[] = [
  'ApproximateNumberOfMessagesVisible',
  'ApproximateNumberOfMessagesNotVisible',
  'ApproximateNumberOfMessagesDelayed',
  'ApproximateAgeOfOldestMessage',
  'NumberOfMessagesSent',
  'NumberOfMessagesReceived',
  'NumberOfMessagesDeleted',
  'NumberOfEmptyReceives',
  'SentMessageSize',
  ...FIFO_QUEUE_METRICS,
];
/** A customer's topic's, as CloudWatch names SNS's: what was published to it, and what became of each message's copies. */
export const TOPIC_METRICS: readonly Metric[] = [
  'NumberOfMessagesPublished',
  'NumberOfNotificationsDelivered',
  'NumberOfNotificationsFailed',
  'NumberOfNotificationsFilteredOut',
  'NumberOfNotificationsRedrivenToDlq',
  'PublishSize',
];
/** A customer's cache's, an hour at a time, as CloudWatch names ElastiCache's: what its keys use, its connections, and its hits, misses and evictions. */
export const CACHE_METRICS: readonly Metric[] = ['BytesUsedForCache', 'CurrConnections', 'CacheHits', 'CacheMisses', 'Evictions'];
/**
 * A function's metrics that some of its calls have, as CloudWatch keeps
 * Lambda's by their Resource and ExecutedVersion dimensions: the instances by
 * what ran them alone, as a version's instances run every alias's calls.
 */
export const CALL_METRICS: readonly Metric[] = ['Invocations', 'Errors', 'Throttles', 'ColdStarts', 'Duration', 'Instances'];
/** The account's mail's, an hour at a time, as CloudWatch names SES's: its recipients sent, taken, bounced and complained of, and its reputation, a fraction. */
export const EMAIL_METRICS: readonly Metric[] = ['Send', 'Delivery', 'Bounce', 'Complaint', 'Reputation.BounceRate', 'Reputation.ComplaintRate'];

/**
 * What an alarm may watch besides a function and the account: each kind's field in the form, its metrics, which no
 * other kind has, and the alarm a new one starts as: a database's storage; a bucket's 5xx errors; a queue's messages
 * waiting, as a dead-letter queue's are watched; a cache's memory used; a topic's copies not delivered. `hourly`: its metrics have a point an hour.
 */
export const WATCHED = [
  { kind: 'database', field: 'databaseId', metrics: DATABASE_METRICS, hourly: true, starts: { metric: 'VolumeBytesUsed', statistic: 'Maximum', period: 3600 } },
  { kind: 'bucket', field: 'bucketName', metrics: BUCKET_METRICS, hourly: false, starts: { metric: '5xxErrors', statistic: 'Sum', period: 300 } },
  { kind: 'queue', field: 'queueName', metrics: QUEUE_METRICS, hourly: false, starts: { metric: 'ApproximateNumberOfMessagesVisible', statistic: 'Maximum', period: 60 } },
  { kind: 'cache', field: 'cacheName', metrics: CACHE_METRICS, hourly: true, starts: { metric: 'BytesUsedForCache', statistic: 'Maximum', period: 3600 } },
  { kind: 'topic', field: 'topicName', metrics: TOPIC_METRICS, hourly: false, starts: { metric: 'NumberOfNotificationsFailed', statistic: 'Sum', period: 60 } },
] as const satisfies ReadonlyArray<{ kind: string; field: keyof AlarmForm; metrics: readonly Metric[]; hourly: boolean; starts: Pick<AlarmForm, 'metric' | 'statistic' | 'period'> }>;
/** What a page shows that alarms watch: a function, or one of those kinds. */
export type AlarmKind = 'function' | (typeof WATCHED)[number]['kind'];
/** Those of the alarms that watch one function, database, bucket, queue, cache or topic, by what they name it by. */
export function alarmsOn(alarms: Alarm[], kind: AlarmKind, named: string): Alarm[] {
  const field = WATCHED.find((each) => each.kind === kind)?.field ?? 'functionId';
  return alarms.filter((alarm) => alarm[field] === named);
}
/** The kind whose metric it is; none for a function's, the account's money and its mail's. */
const kindOf = (metric: Metric) => WATCHED.find(({ metrics }) => metrics.includes(metric));
/** Whose metric has a point an hour, as a sentence starts with it, or null: "A database's", "Mail's". */
export function hourlyOwner(metric: Metric): string | null {
  const kind = kindOf(metric);
  if (kind?.hourly) return `A ${kind.kind}'s`;
  return EMAIL_METRICS.includes(metric) ? "Mail's" : null;
}

/** Each metric's unit, as the threshold is written. */
export const UNITS: Record<Metric, string> = {
  Invocations: 'calls',
  Errors: 'calls',
  Throttles: 'calls',
  ColdStarts: 'calls',
  Duration: 'ms',
  Instances: 'instances',
  AsyncEventsReceived: 'events',
  AsyncEventAge: 'ms',
  AsyncEventsDropped: 'events',
  DestinationDeliveryFailures: 'records',
  DatabaseConnections: 'sessions',
  VolumeBytesUsed: 'bytes',
  BucketSizeBytes: 'bytes',
  NumberOfObjects: 'objects',
  AllRequests: 'requests',
  GetRequests: 'requests',
  PutRequests: 'requests',
  '4xxErrors': 'requests',
  '5xxErrors': 'requests',
  BytesDownloaded: 'bytes',
  BytesUploaded: 'bytes',
  Requests: 'visits',
  '4xxErrorRate': '%',
  '5xxErrorRate': '%',
  TotalErrorRate: '%',
  ApproximateNumberOfMessagesVisible: 'messages',
  ApproximateNumberOfMessagesNotVisible: 'messages',
  ApproximateNumberOfMessagesDelayed: 'messages',
  ApproximateNumberOfGroupsWithInflightMessages: 'groups',
  ApproximateAgeOfOldestMessage: 's',
  NumberOfMessagesSent: 'messages',
  NumberOfMessagesReceived: 'messages',
  NumberOfMessagesDeleted: 'messages',
  NumberOfEmptyReceives: 'receives',
  NumberOfDeduplicatedSentMessages: 'messages',
  SentMessageSize: 'bytes',
  NumberOfMessagesPublished: 'messages',
  NumberOfNotificationsDelivered: 'copies',
  NumberOfNotificationsFailed: 'copies',
  NumberOfNotificationsFilteredOut: 'copies',
  NumberOfNotificationsRedrivenToDlq: 'copies',
  PublishSize: 'bytes',
  BytesUsedForCache: 'bytes',
  CurrConnections: 'connections',
  CacheHits: 'reads',
  CacheMisses: 'reads',
  Evictions: 'keys',
  Send: 'recipients',
  Delivery: 'recipients',
  Bounce: 'recipients',
  Complaint: 'recipients',
  'Reputation.BounceRate': 'of the recipients reached (0.05 is 5%)',
  'Reputation.ComplaintRate': 'of the recipients reached (0.001 is 0.1%)',
  Balance: 'TND',
  MonthToDateCharges: 'TND',
};

export const COMPARISONS = [
  { value: 'GreaterThanThreshold', symbol: '>' },
  { value: 'GreaterThanOrEqualToThreshold', symbol: '>=' },
  { value: 'LessThanThreshold', symbol: '<' },
  { value: 'LessThanOrEqualToThreshold', symbol: '<=' },
] as const;
export type Comparison = (typeof COMPARISONS)[number]['value'];

export const PERIODS = [
  { value: 60, label: '1 minute' },
  { value: 300, label: '5 minutes' },
  { value: 3600, label: '1 hour' },
] as const;

export const MISSING_DATA = [
  { value: 'missing', label: 'Missing', help: 'Left out; with none at all, Insufficient data' },
  { value: 'notBreaching', label: 'Not breaching', help: 'Counted as good' },
  { value: 'breaching', label: 'Breaching', help: 'Counted as bad' },
  { value: 'ignore', label: 'Ignore', help: 'With none at all, the state stays' },
] as const;
export type MissingData = (typeof MISSING_DATA)[number]['value'];

export const MAX_EVALUATION_PERIODS = 60;
export const MAX_WEBHOOKS = 5;

/** The form's fields, as typed. */
export interface AlarmForm {
  name: string;
  /** '': the account's, or a database's. */
  functionId: string;
  /** '': none; a database's for its own metrics. */
  databaseId: string;
  /** '': none; a bucket's name, for its own metrics. */
  bucketName: string;
  /** '': none; a queue's name, for its own metrics. */
  queueName: string;
  /** '': none; a cache's name, for its own metrics. */
  cacheName: string;
  /** '': none; a topic's name, for its own metrics. */
  topicName: string;
  /** The function's calls it watches, by what they named and what ran them: '' for each, all of them. */
  resource: string;
  executedVersion: string;
  metric: Metric;
  statistic: string;
  period: number;
  comparison: Comparison;
  threshold: string;
  evaluationPeriods: string;
  datapointsToAlarm: string;
  treatMissingData: MissingData;
  email: boolean;
  /** One URL per line. */
  webhookUrls: string;
}

/** What the form watches, as its fields hold it: all empty for the account. */
type Watches = Pick<AlarmForm, 'functionId' | (typeof WATCHED)[number]['field']>;
const THE_ACCOUNT: Watches = { functionId: '', databaseId: '', bucketName: '', queueName: '', cacheName: '', topicName: '' };

/**
 * A scope, as the scope select names it: '' for the account, a function's ID, or a kind and its ID or name
 * ("database:<id>", "bucket:photos", "queue:orders", "cache:sessions", "topic:news").
 */
function readScope(scope: string): { watches: Watches; kind: (typeof WATCHED)[number] | undefined } {
  const kind = WATCHED.find((each) => scope.startsWith(`${each.kind}:`));
  if (!kind) return { watches: { ...THE_ACCOUNT, functionId: scope }, kind };
  return { watches: { ...THE_ACCOUNT, [kind.field]: scope.slice(kind.kind.length + 1) }, kind };
}

/** A new alarm on a scope: a function's errors, as soon as there is one, or what its kind starts with; told to the owners. */
export function emptyForm(scope = ''): AlarmForm {
  const { watches, kind } = readScope(scope);
  return {
    name: '',
    ...watches,
    ...EVERY_CALL,
    ...(kind?.starts ?? { metric: scope ? 'Errors' : 'Invocations', statistic: 'Sum', period: 60 }),
    comparison: 'GreaterThanThreshold',
    threshold: '0',
    evaluationPeriods: '1',
    datapointsToAlarm: '1',
    treatMissingData: 'missing',
    email: true,
    webhookUrls: '',
  };
}

export const formFromAlarm = (alarm: Alarm): AlarmForm => ({
  name: alarm.name,
  functionId: alarm.functionId ?? '',
  databaseId: alarm.databaseId ?? '',
  bucketName: alarm.bucketName ?? '',
  queueName: alarm.queueName ?? '',
  cacheName: alarm.cacheName ?? '',
  topicName: alarm.topicName ?? '',
  resource: alarm.resource ?? '',
  executedVersion: alarm.executedVersion ?? '',
  metric: alarm.metric as Metric,
  statistic: alarm.statistic,
  period: alarm.period,
  comparison: alarm.comparison as Comparison,
  threshold: String(alarm.threshold),
  evaluationPeriods: String(alarm.evaluationPeriods),
  datapointsToAlarm: String(alarm.datapointsToAlarm),
  treatMissingData: alarm.treatMissingData as MissingData,
  email: alarm.actions.email,
  webhookUrls: alarm.actions.webhookUrls.join('\n'),
});

/** The metrics a scope offers: a function's calls, durations and instances; the account's too, its money and its mail; any other kind's its own, a FIFO queue's two more than a standard one's. */
export function metricsFor(scope = ''): Metric[] {
  const { watches, kind } = readScope(scope);
  if (kind) return kind.metrics.filter((metric) => !FIFO_QUEUE_METRICS.includes(metric) || isFifoName(watches.queueName));
  return METRICS.filter((metric) => !kindOf(metric) && !(scope && (BILLING_METRICS.includes(metric) || EMAIL_METRICS.includes(metric))));
}

/** The metrics the form's scope offers, and of a function's, those the calls it picks have. */
export function metricsOf(form: AlarmForm): Metric[] {
  const offered = metricsFor(scopeOf(form));
  if (!form.functionId || (!form.resource && !form.executedVersion)) return offered;
  return offered.filter((metric) => CALL_METRICS.includes(metric) && !(metric === 'Instances' && form.resource));
}

/** The form once it picks some of its function's calls, with a metric they have. */
export function withCalls(form: AlarmForm, value: string): AlarmForm {
  const next = { ...form, ...pickOf(value) };
  return metricsOf(next).includes(next.metric) ? next : withMetric(next, 'Errors');
}

/** The form once the metric changes: a statistic it has; for the money the account's, one datapoint; for a database's, a cache's or the mail's, an hour a period; for a bucket's, a queue's, a cache's or a topic's, it alone. */
export function withMetric(form: AlarmForm, metric: Metric): AlarmForm {
  const statistics = STATISTICS[metric] as readonly string[];
  const next = { ...form, metric, statistic: statistics.includes(form.statistic) ? form.statistic : statistics[0] };
  if (BILLING_METRICS.includes(metric)) return { ...next, ...THE_ACCOUNT, evaluationPeriods: '1', datapointsToAlarm: '1' };
  const kind = kindOf(metric);
  // Of what the form watches, what has this metric stays.
  const field = kind?.field ?? 'functionId';
  const watches = EMAIL_METRICS.includes(metric) ? THE_ACCOUNT : { ...THE_ACCOUNT, [field]: form[field] };
  return { ...next, ...watches, ...(hourlyOwner(metric) && { period: 3600 }) };
}

/** The form once its scope changes (readScope), with a metric the scope has. */
export function withScope(form: AlarmForm, scope: string): AlarmForm {
  const { watches, kind } = readScope(scope);
  // Another function's calls are its own: the pick starts again from every call.
  const pick: CallsPick = watches.functionId === form.functionId ? { resource: form.resource, executedVersion: form.executedVersion } : EVERY_CALL;
  return withMetric({ ...form, ...watches, ...pick }, metricsFor(scope).includes(form.metric) ? form.metric : (kind?.starts.metric ?? 'Errors'));
}

/** The form's scope, as the scope select names it. */
export function scopeOf(form: Watches): string {
  const kind = WATCHED.find(({ field }) => form[field]);
  return kind ? `${kind.kind}:${form[kind.field]}` : form.functionId;
}

const webhookList = (text: string) => text.split('\n').map((url) => url.trim()).filter(Boolean);
const wholeNumber = (text: string) => (/^\d+$/.test(text.trim()) ? Number(text) : NaN);

/** Why the API would refuse the form, said before sending it; null when it would take it. */
export function formProblem(form: AlarmForm): string | null {
  if (!form.name.trim()) return 'Give the alarm a name';
  if (form.threshold.trim() === '' || !Number.isFinite(Number(form.threshold))) return 'The threshold must be a number';
  const n = wholeNumber(form.evaluationPeriods);
  const m = wholeNumber(form.datapointsToAlarm);
  if (!(n >= 1 && n <= MAX_EVALUATION_PERIODS)) return `The periods judged must be a whole number from 1 to ${MAX_EVALUATION_PERIODS}`;
  if (!(m >= 1 && m <= n)) return `The periods breaching must be a whole number from 1 to the ${n} judged`;
  if (BILLING_METRICS.includes(form.metric)) {
    if (form.functionId) return `${form.metric} is the account's: it watches no function`;
    if (n !== 1) return `${form.metric} is read as it is: one period`;
  } else {
    const kind = kindOf(form.metric);
    if (kind && !form[kind.field]) return `${form.metric} is a ${kind.kind}'s: choose the ${kind.kind} it watches`;
    if (FIFO_QUEUE_METRICS.includes(form.metric) && !isFifoName(form.queueName)) return `${form.metric} is a FIFO queue's: ${form.queueName} is a standard one`;
    if (EMAIL_METRICS.includes(form.metric) && scopeOf(form)) return `${form.metric} is the account's mail's: it watches the account`;
    const owner = hourlyOwner(form.metric);
    if (owner && form.period !== 3600) return `${owner} metrics have a point an hour: the period is an hour`;
    if (form.period * n > 86_400) return `The periods judged look back more than a day: take fewer${owner ? '' : ', or shorter ones'}`;
  }
  if (form.functionId && !metricsOf(form).includes(form.metric)) return `${form.metric} isn't kept for some of a function's calls: watch every call`;
  const urls = webhookList(form.webhookUrls);
  if (urls.length > MAX_WEBHOOKS) return `An alarm tells at most ${MAX_WEBHOOKS} webhooks`;
  for (const url of urls) {
    const problem = testUrlProblem(url);
    if (problem) return `${url}: ${problem}`;
  }
  return null;
}

/** The form as the API takes it. */
export const toBody = (form: AlarmForm): AlarmBody => ({
  name: form.name.trim(),
  functionId: form.functionId || null,
  databaseId: form.databaseId || null,
  bucketName: form.bucketName || null,
  queueName: form.queueName || null,
  cacheName: form.cacheName || null,
  topicName: form.topicName || null,
  // Some of a function's calls: the form's other scopes keep none.
  resource: (form.functionId && form.resource) || null,
  executedVersion: (form.functionId && form.executedVersion) || null,
  metric: form.metric,
  statistic: form.statistic,
  period: form.period,
  comparison: form.comparison,
  threshold: Number(form.threshold),
  evaluationPeriods: wholeNumber(form.evaluationPeriods),
  datapointsToAlarm: wholeNumber(form.datapointsToAlarm),
  treatMissingData: form.treatMissingData,
  actions: { email: form.email, webhookUrls: webhookList(form.webhookUrls) },
});

const periodLabel = (seconds: number) => PERIODS.find((p) => p.value === seconds)?.label ?? `${seconds} s`;

/** An alarm's condition, as a person reads it: "Errors Sum > 0 calls, in 1 of the last 1 periods of 1 minute". */
export function conditionText(alarm: Pick<AlarmBody, 'metric' | 'statistic' | 'comparison' | 'threshold' | 'period' | 'evaluationPeriods' | 'datapointsToAlarm'>): string {
  const metric = alarm.metric as Metric;
  const symbol = COMPARISONS.find((c) => c.value === alarm.comparison)?.symbol ?? alarm.comparison;
  const threshold = `${alarm.threshold} ${UNITS[metric] ?? ''}`.trim();
  if (BILLING_METRICS.includes(metric)) return `${metric} ${symbol} ${threshold}, as it is`;
  const periods = alarm.evaluationPeriods === 1 ? `the last period of ${periodLabel(alarm.period)}` : `${alarm.datapointsToAlarm} of the last ${alarm.evaluationPeriods} periods of ${periodLabel(alarm.period)}`;
  return `${metric} ${alarm.statistic} ${symbol} ${threshold}, in ${periods}`;
}

/** A state as the page shows it: a word, beside its badge's tone. */
export const STATE_INFO: Record<AlarmState, { label: string; tone: 'ok' | 'alarm' | 'unknown' }> = {
  OK: { label: 'OK', tone: 'ok' },
  ALARM: { label: 'In alarm', tone: 'alarm' },
  INSUFFICIENT_DATA: { label: 'Insufficient data', tone: 'unknown' },
};

/** How many alarms are in alarm: the sidebar's count beside Alarms, the one thing it shows in orange. */
export const firingCount = (alarms: ReadonlyArray<Pick<Alarm, 'state'>>): number => alarms.filter((alarm) => alarm.state === 'ALARM').length;
