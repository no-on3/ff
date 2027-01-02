import type {
  BucketMetricsView,
  BucketRequestMetric,
  CacheMetricsView,
  CallMetricsView,
  DatabaseMetricsView,
  EmailMetricsView,
  MetricsView,
  QueueMetricsView,
  SiteMetricsView,
  TopicMetricsView,
} from '../metrics/customer-metrics';
import { LATEST, callsKept } from '../functions/qualifier';
import { CACHE_PERIOD, DATABASE_PERIOD, EMAIL_PERIOD } from '../metrics/customer-metrics';

/**
 * An alarm's rules, as CloudWatch's: a metric and its statistic over a
 * period, compared with a threshold, "M out of N" periods breaching, and what
 * a period without a datapoint counts as. The metrics are those of the
 * metrics API, a database's, a bucket's, a queue's, a cache's, a topic's and
 * the account's mail's among them, and two of the account's money, read as they
 * are.
 */

/** The metrics an alarm watches, and the statistics each has. */
export const STATISTICS = {
  Invocations: ['Sum'],
  Errors: ['Sum'],
  Throttles: ['Sum'],
  ColdStarts: ['Sum'],
  Duration: ['Average', 'Maximum', 'p50', 'p95', 'p99'],
  Instances: ['Maximum', 'Average'],
  // A function's calls that don't wait, as Lambda names its metrics of them.
  AsyncEventsReceived: ['Sum'],
  AsyncEventAge: ['Average', 'Maximum'],
  AsyncEventsDropped: ['Sum'],
  DestinationDeliveryFailures: ['Sum'],
  // A customer's database's, a point an hour, as CloudWatch names RDS's and Aurora's.
  DatabaseConnections: ['Maximum', 'Average'],
  VolumeBytesUsed: ['Maximum', 'Average'],
  // A customer's bucket's, as CloudWatch names S3's: what it holds, its hour's measure in each period, and its requests.
  BucketSizeBytes: ['Average'],
  NumberOfObjects: ['Average'],
  AllRequests: ['Sum'],
  GetRequests: ['Sum'],
  PutRequests: ['Sum'],
  '4xxErrors': ['Sum'],
  '5xxErrors': ['Sum'],
  BytesDownloaded: ['Sum'],
  BytesUploaded: ['Sum'],
  // A bucket's site's, as CloudWatch names a CloudFront distribution's: its visits, and the share of them that failed, in percent.
  Requests: ['Sum'],
  '4xxErrorRate': ['Average'],
  '5xxErrorRate': ['Average'],
  TotalErrorRate: ['Average'],
  // A customer's queue's, as CloudWatch names SQS's: its messages, sampled each minute, and its requests.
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
  // A customer's cache's, a point an hour, as CloudWatch names ElastiCache's: what its keys use, its connections, and its hour's hits, misses and evictions.
  BytesUsedForCache: ['Maximum', 'Average'],
  CurrConnections: ['Maximum', 'Average'],
  CacheHits: ['Sum'],
  CacheMisses: ['Sum'],
  Evictions: ['Sum'],
  // A customer's topic's, as CloudWatch names SNS's: the messages published to it, what became of their copies, and their size.
  NumberOfMessagesPublished: ['Sum'],
  NumberOfNotificationsDelivered: ['Sum'],
  NumberOfNotificationsFailed: ['Sum'],
  NumberOfNotificationsFilteredOut: ['Sum'],
  NumberOfNotificationsRedrivenToDlq: ['Sum'],
  PublishSize: ['Average', 'Maximum'],
  // The account's mail's, a point an hour, as CloudWatch names SES's: its recipients sent, taken, bounced and complained of, and its reputation, a fraction.
  Send: ['Sum'],
  Delivery: ['Sum'],
  Bounce: ['Sum'],
  Complaint: ['Sum'],
  'Reputation.BounceRate': ['Average'],
  'Reputation.ComplaintRate': ['Average'],
  // The account's money, in the prices' currency, read as it is at each evaluation.
  Balance: ['Latest'],
  MonthToDateCharges: ['Latest'],
} as const;
export type Metric = keyof typeof STATISTICS;
export type Statistic = (typeof STATISTICS)[Metric][number];
export const METRICS = Object.keys(STATISTICS) as Metric[];
export const ALL_STATISTICS = [...new Set(Object.values(STATISTICS).flat())] as Statistic[];
/** The account's money: account-wide, one datapoint, read as it is. */
export const BILLING_METRICS: readonly Metric[] = ['Balance', 'MonthToDateCharges'];
/** A database's: the alarm names it, and judges hours. */
export const DATABASE_METRICS: readonly Metric[] = ['DatabaseConnections', 'VolumeBytesUsed'];
/** A bucket's site's: the alarm names the bucket. */
export const SITE_ALARM_METRICS: readonly Metric[] = ['Requests', '4xxErrorRate', '5xxErrorRate', 'TotalErrorRate'];
/** A bucket's, its site's among them: the alarm names it. */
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
/** A FIFO queue's alone, of a queue's: a standard queue has neither groups that wait nor repeats, and its alarm would never ring. */
export const FIFO_QUEUE_METRICS: readonly Metric[] = ['ApproximateNumberOfGroupsWithInflightMessages', 'NumberOfDeduplicatedSentMessages'];
/** A queue's: the alarm names it. */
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

/**
 * A function's metrics that some of its calls have, as CloudWatch keeps
 * Lambda's by their Resource and ExecutedVersion dimensions: an alarm naming
 * an alias, a version or what ran the calls takes these; the instances by what
 * ran them alone, as a version's pods run the calls of every alias that names
 * it. The calls that don't wait are counted by function alone.
 */
export const CALL_METRICS: readonly Metric[] = ['Invocations', 'Errors', 'Throttles', 'ColdStarts', 'Duration', 'Instances'];

/** A cache's: the alarm names it, and judges hours. */
export const CACHE_METRICS: readonly Metric[] = ['BytesUsedForCache', 'CurrConnections', 'CacheHits', 'CacheMisses', 'Evictions'];

/** A topic's: the alarm names it. */
export const TOPIC_METRICS: readonly Metric[] = [
  'NumberOfMessagesPublished',
  'NumberOfNotificationsDelivered',
  'NumberOfNotificationsFailed',
  'NumberOfNotificationsFilteredOut',
  'NumberOfNotificationsRedrivenToDlq',
  'PublishSize',
];

/**
 * What an alarm may name besides a function: each kind's ID in the rule, its name in the API (a database goes by its
 * ID), its metrics, which no other kind has, and its one period when its metrics have a point an hour.
 */
export const WATCHED = [
  { kind: 'database', id: 'databaseId', named: 'databaseId', metrics: DATABASE_METRICS, period: DATABASE_PERIOD },
  { kind: 'bucket', id: 'bucketId', named: 'bucketName', metrics: BUCKET_METRICS, period: null },
  { kind: 'queue', id: 'queueId', named: 'queueName', metrics: QUEUE_METRICS, period: null },
  { kind: 'cache', id: 'cacheId', named: 'cacheName', metrics: CACHE_METRICS, period: CACHE_PERIOD },
  { kind: 'topic', id: 'topicId', named: 'topicName', metrics: TOPIC_METRICS, period: null },
] as const;
export type WatchedKind = (typeof WATCHED)[number]['kind'];

/** The account's mail's: account-wide, the alarm names nothing, and judges hours. */
export const EMAIL_METRICS: readonly Metric[] = ['Send', 'Delivery', 'Bounce', 'Complaint', 'Reputation.BounceRate', 'Reputation.ComplaintRate'];

export const COMPARISONS = ['GreaterThanThreshold', 'GreaterThanOrEqualToThreshold', 'LessThanThreshold', 'LessThanOrEqualToThreshold'] as const;
export type Comparison = (typeof COMPARISONS)[number];

/** What a period without a datapoint counts as, as CloudWatch's TreatMissingData. */
export const MISSING_DATA = ['missing', 'notBreaching', 'breaching', 'ignore'] as const;
export type MissingData = (typeof MISSING_DATA)[number];

export const STATES = ['OK', 'ALARM', 'INSUFFICIENT_DATA'] as const;
export type AlarmState = (typeof STATES)[number];

export const ALARM_PERIODS = [60, 300, 3600] as const;
export const MAX_EVALUATION_PERIODS = 60;
/** The longest an alarm looks back: N periods of at most a day. */
export const MAX_LOOKBACK_SECONDS = 86_400;
export const MAX_WEBHOOKS = 5;
export const MAX_ALARMS = 50;

export interface AlarmRule {
  functionId: string | null;
  databaseId: string | null;
  /** The bucket it names, if any. */
  bucketId: string | null;
  /** The queue it names, if any. */
  queueId: string | null;
  /** The cache it names, if any. */
  cacheId: string | null;
  /** The topic it names, if any. */
  topicId: string | null;
  /** The calls it watches by what they named, as CloudWatch's Resource dimension: an alias, a version, or $LATEST for those naming neither; null for all of them. */
  resource: string | null;
  /** The calls it watches by what ran them, as CloudWatch's ExecutedVersion dimension: a version, or $LATEST; null for all of them. */
  executedVersion: string | null;
  metric: Metric;
  statistic: Statistic;
  period: number;
  comparison: Comparison;
  threshold: number;
  evaluationPeriods: number;
  datapointsToAlarm: number;
  treatMissingData: MissingData;
}

/** "function", "function or database", "function, database or bucket". */
const anyOf = (words: readonly string[]): string => (words.length < 2 ? words.join() : `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`);

/** Why an alarm can't be, or null: a statistic its metric has, its periods, and a billing or database metric's own rules. */
export function alarmProblem(rule: AlarmRule): string | null {
  const statistics = STATISTICS[rule.metric] as readonly string[];
  if (!statistics.includes(rule.statistic)) return `${rule.metric} has the statistic${statistics.length > 1 ? 's' : ''} ${statistics.join(', ')}, not ${rule.statistic}`;
  if (rule.datapointsToAlarm > rule.evaluationPeriods) return `datapointsToAlarm (${rule.datapointsToAlarm}) can't be more than evaluationPeriods (${rule.evaluationPeriods})`;
  const calls = callsProblem(rule);
  if (calls) return calls;
  const watched = WATCHED.map(({ kind }) => kind);
  for (const [index, { kind, id, named, metrics, period }] of WATCHED.entries()) {
    const before = WATCHED.slice(0, index);
    if (metrics.includes(rule.metric)) {
      if (!rule[id] || rule.functionId || before.some((other) => rule[other.id])) {
        return `${rule.metric} is a ${kind}'s: the alarm names a ${named}, and no ${anyOf(['function', ...watched.slice(0, index)])}`;
      }
      if (period !== null && rule.period !== period) return `A ${kind}'s metrics have a point an hour: period must be ${period}`;
    } else if (rule[id]) {
      return `A ${named} goes with a ${kind}'s metrics only: ${metrics.join(', ')}`;
    }
  }
  if (EMAIL_METRICS.includes(rule.metric)) {
    if (rule.functionId || WATCHED.some(({ id }) => rule[id])) return `${rule.metric} is the account's mail's: the alarm names no ${anyOf(['function', ...watched])}`;
    if (rule.period !== EMAIL_PERIOD) return `Mail's metrics have a point an hour: period must be ${EMAIL_PERIOD}`;
  }
  if (BILLING_METRICS.includes(rule.metric)) {
    if (rule.functionId) return `${rule.metric} is the account's: a billing alarm names no function`;
    if (rule.evaluationPeriods !== 1 || rule.datapointsToAlarm !== 1) return `${rule.metric} is read as it is: evaluationPeriods and datapointsToAlarm must be 1`;
    return null;
  }
  if (rule.period * rule.evaluationPeriods > MAX_LOOKBACK_SECONDS) {
    return `${rule.evaluationPeriods} periods of ${rule.period} s look back more than a day: take fewer periods, or shorter ones`;
  }
  return null;
}

/** Why an alarm can't watch the calls it names, or null: a function's, a metric they have, and calls that can be. */
function callsProblem(rule: AlarmRule): string | null {
  const { resource, executedVersion } = rule;
  if (resource === null && executedVersion === null) return null;
  const named = resource !== null ? 'A resource' : 'An executedVersion';
  if (!rule.functionId) return `${named} picks some of a function's calls: the alarm names its functionId`;
  if (!CALL_METRICS.includes(rule.metric)) return `${named} goes with a function's ${CALL_METRICS.join(', ')}: ${rule.metric} is counted by function alone`;
  if (rule.metric === 'Instances' && resource !== null) return "Instances goes with an executedVersion alone: a version's instances run the calls of every alias that names it";
  if (!callsKept({ resource: resource ?? undefined, executedVersion: executedVersion ?? undefined })) {
    const runs = resource === LATEST ? 'a call naming no alias or version runs $LATEST' : `a call naming version ${resource} runs it`;
    return `No call names ${resource} and is run by ${executedVersion}: ${runs}`;
  }
  return null;
}

/** The periods an alarm judges: the last N whole ones that have been over at least `settleSeconds`, so that calls ending late still count. */
export function evaluationWindow(rule: Pick<AlarmRule, 'period' | 'evaluationPeriods'>, now: Date, settleSeconds: number): { start: Date; end: Date } {
  const ms = rule.period * 1000;
  const end = Math.floor((now.getTime() - settleSeconds * 1000) / ms) * ms;
  return { start: new Date(end - rule.evaluationPeriods * ms), end: new Date(end) };
}

const COMPARE: Record<Comparison, (value: number, threshold: number) => boolean> = {
  GreaterThanThreshold: (v, t) => v > t,
  GreaterThanOrEqualToThreshold: (v, t) => v >= t,
  LessThanThreshold: (v, t) => v < t,
  LessThanOrEqualToThreshold: (v, t) => v <= t,
};
export const SYMBOL: Record<Comparison, string> = {
  GreaterThanThreshold: '>',
  GreaterThanOrEqualToThreshold: '>=',
  LessThanThreshold: '<',
  LessThanOrEqualToThreshold: '<=',
};

/** How an evaluation went: its parts, which the reason and each language's e-mail are written from. */
export interface Evaluation {
  state: AlarmState;
  /** The datapoints judged, oldest first; null for a period without one. */
  datapoints: Array<number | null>;
  breaching: number;
  missing: number;
  /** The newest datapoint there is. */
  latest: number | null;
}

/**
 * The state the datapoints give: ALARM when M or more of the N breach, OK
 * when fewer do. A missing datapoint counts as the rule says: as missing, it
 * is left out, and all N missing is INSUFFICIENT_DATA; as breaching or not;
 * or ignored, all N missing then keeping the current state.
 */
export function evaluate(rule: Pick<AlarmRule, 'comparison' | 'threshold' | 'datapointsToAlarm' | 'treatMissingData'>, datapoints: Array<number | null>, current: AlarmState): Evaluation {
  const missing = datapoints.filter((value) => value === null).length;
  const present = datapoints.filter((value): value is number => value !== null);
  const latest = present.length ? present[present.length - 1] : null;
  let breaching = present.filter((value) => COMPARE[rule.comparison](value, rule.threshold)).length;
  if (rule.treatMissingData === 'breaching') breaching += missing;
  let state: AlarmState;
  if (missing === datapoints.length && (rule.treatMissingData === 'missing' || rule.treatMissingData === 'ignore')) {
    state = rule.treatMissingData === 'ignore' ? current : 'INSUFFICIENT_DATA';
  } else {
    state = breaching >= rule.datapointsToAlarm ? 'ALARM' : 'OK';
  }
  return { state, datapoints, breaching, missing, latest };
}

/** Why an alarm is in its state, in English, as the API and the webhook give it. */
export function stateReason(rule: Pick<AlarmRule, 'metric' | 'statistic' | 'period' | 'comparison' | 'threshold' | 'datapointsToAlarm'>, evaluation: Evaluation): string {
  const what = BILLING_METRICS.includes(rule.metric) ? rule.metric : `${rule.metric} ${rule.statistic}`;
  if (evaluation.missing === evaluation.datapoints.length) return `No datapoint for ${what} in the last ${evaluation.datapoints.length} period(s) of ${rule.period} s`;
  const breach = `${what} ${SYMBOL[rule.comparison]} ${rule.threshold}`;
  if (BILLING_METRICS.includes(rule.metric)) return `${rule.metric} is ${evaluation.latest}: ${evaluation.breaching ? 'breaching' : 'not breaching'} ${breach}`;
  const missing = evaluation.missing ? `, ${evaluation.missing} missing` : '';
  return `${evaluation.breaching} of the last ${evaluation.datapoints.length} period(s) of ${rule.period} s breaching ${breach} (${rule.datapointsToAlarm} needed${missing}); latest ${evaluation.latest}`;
}

/** Whether a change of state is told: into ALARM, and out of it. */
export const notifies = (from: AlarmState, to: AlarmState): boolean => from !== to && (to === 'ALARM' || from === 'ALARM');

/** A bucket's metric's datapoints, oldest first: its storage null in an hour it wasn't measured in, its requests every period. */
export function bucketDatapointsOf(view: BucketMetricsView, metric: Metric, statistic: Statistic): Array<number | null> {
  if (metric === 'BucketSizeBytes' || metric === 'NumberOfObjects') return view.metrics[metric].Average;
  const requests = BUCKET_METRICS.includes(metric) ? view.metrics[metric as BucketRequestMetric] : undefined;
  if (!requests || statistic !== 'Sum') throw new Error(`${metric} ${statistic} isn't a bucket's metric`);
  return requests.Sum;
}

/** A site's metric's datapoints, oldest first: its visits every period, a quiet one's 0; a share null where there was no visit. */
export function siteDatapointsOf(view: SiteMetricsView, metric: Metric, statistic: Statistic): Array<number | null> {
  if (metric === 'Requests' && statistic === 'Sum') return view.metrics.Requests.Sum;
  if ((metric === '4xxErrorRate' || metric === '5xxErrorRate' || metric === 'TotalErrorRate') && statistic === 'Average') return view.metrics[metric].Average;
  throw new Error(`${metric} ${statistic} isn't a site's metric`);
}

/** A queue's metric's datapoints, oldest first: its messages and their age every period, an empty queue's 0; the size of messages sent null where none was. */
export function queueDatapointsOf(view: QueueMetricsView, metric: Metric, statistic: Statistic): Array<number | null> {
  const m = view.metrics;
  switch (metric) {
    case 'ApproximateNumberOfMessagesVisible':
    case 'ApproximateNumberOfMessagesNotVisible':
    case 'ApproximateNumberOfMessagesDelayed':
    case 'ApproximateNumberOfGroupsWithInflightMessages':
      return m[metric][statistic as 'Maximum' | 'Average'];
    case 'ApproximateAgeOfOldestMessage':
      return m.ApproximateAgeOfOldestMessage.Maximum;
    case 'NumberOfMessagesSent':
    case 'NumberOfMessagesReceived':
    case 'NumberOfMessagesDeleted':
    case 'NumberOfEmptyReceives':
    case 'NumberOfDeduplicatedSentMessages':
      return m[metric].Sum;
    case 'SentMessageSize':
      return m.SentMessageSize[statistic as 'Average' | 'Maximum'];
    default:
      throw new Error(`${metric} isn't a queue's metric`);
  }
}

/** A cache's metric's datapoints, oldest first: null for an hour it wasn't sampled in. */
export function cacheDatapointsOf(view: CacheMetricsView, metric: Metric, statistic: Statistic): Array<number | null> {
  const m = view.metrics;
  switch (metric) {
    case 'BytesUsedForCache':
    case 'CurrConnections':
      return m[metric][statistic as 'Maximum' | 'Average'];
    case 'CacheHits':
    case 'CacheMisses':
    case 'Evictions':
      return m[metric].Sum;
    default:
      throw new Error(`${metric} isn't a cache's metric`);
  }
}

/** A topic's metric's datapoints, oldest first: its messages and their copies every period, a quiet one's 0; the size of messages published null where none was. */
export function topicDatapointsOf(view: TopicMetricsView, metric: Metric, statistic: Statistic): Array<number | null> {
  switch (metric) {
    case 'NumberOfMessagesPublished':
    case 'NumberOfNotificationsDelivered':
    case 'NumberOfNotificationsFailed':
    case 'NumberOfNotificationsFilteredOut':
    case 'NumberOfNotificationsRedrivenToDlq':
      return view.metrics[metric].Sum;
    case 'PublishSize':
      return view.metrics.PublishSize[statistic as 'Average' | 'Maximum'];
    default:
      throw new Error(`${metric} isn't a topic's metric`);
  }
}

/** The account's mail's metric's datapoints, oldest first: an hour's count, 0 without a message; a rate, null without a recipient reached in its 14 days. */
export function emailDatapointsOf(view: EmailMetricsView, metric: Metric): Array<number | null> {
  const m = view.metrics;
  switch (metric) {
    case 'Send':
    case 'Delivery':
    case 'Bounce':
    case 'Complaint':
      return m[metric].Sum;
    case 'Reputation.BounceRate':
    case 'Reputation.ComplaintRate':
      return m[metric].Average;
    default:
      throw new Error(`${metric} isn't mail's metric`);
  }
}

/** A database's metric's datapoints, oldest first: null for an hour it wasn't sampled in. */
export function databaseDatapointsOf(view: DatabaseMetricsView, metric: Metric, statistic: Statistic): Array<number | null> {
  if (metric !== 'DatabaseConnections' && metric !== 'VolumeBytesUsed') throw new Error(`${metric} isn't a database's metric`);
  return view.metrics[metric][statistic as 'Maximum' | 'Average'];
}

/** A metric's datapoints in a metrics answer, oldest first: a count's every period, a duration's and an event's age null where nothing was measured. */
export function datapointsOf(view: MetricsView | CallMetricsView, metric: Metric, statistic: Statistic): Array<number | null> {
  const m: Partial<MetricsView['metrics']> = view.metrics;
  // A view of some calls lacks what they don't have (CALL_METRICS), which the alarm's rule keeps it from asking for.
  const series = <T>(found: T | undefined): T => {
    if (found === undefined) throw new Error(`${metric} isn't in a view of some calls`);
    return found;
  };
  switch (metric) {
    case 'Invocations':
    case 'Errors':
    case 'Throttles':
    case 'ColdStarts':
    case 'AsyncEventsReceived':
    case 'AsyncEventsDropped':
    case 'DestinationDeliveryFailures':
      return series(m[metric]);
    case 'AsyncEventAge':
      return series(m.AsyncEventAge)[statistic as 'Average' | 'Maximum'];
    case 'Duration':
      return series(m.Duration)[statistic as keyof MetricsView['metrics']['Duration']];
    case 'Instances':
      return series(m.Instances)[statistic as keyof MetricsView['metrics']['Instances']];
    default:
      throw new Error(`${metric} isn't in the metrics API`);
  }
}

