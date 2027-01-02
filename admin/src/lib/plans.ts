/**
 * Plans and their limits (D5), as the admin routes give them (P-71, P-73).
 * contract.test.ts checks the limits against the backend's planLimitsSchema.
 */
export interface PlanLimits {
  functions: number;
  memoryMb: number;
  timeoutSeconds: number;
  instancesPerFunction: number;
  codeStorageMb: number;
  quota: { pods: number; cpu: string; memory: string };
  writesPerMinute: number;
  invokesPerSecond: number;
  logRetentionDays: number;
  historyRetentionDays: number;
  idleSeconds: number;
  internetEgress: boolean;
  customDomains: number;
  schedules: number;
  databases: number;
  databaseStorageMb: number;
  databaseConnections: number;
  buckets: number;
  bucketStorageMb: number;
  storageRequestsPerSecond: number;
  maxObjectMb: number;
  siteTransferGbPerMonth: number;
  queues: number;
  fifoQueues: number;
  eventSourceMappingsPerFunction: number;
  queueRequestsPerSecond: number;
  queueStorageMb: number;
  topics: number;
  subscriptionsPerTopic: number;
  topicRequestsPerSecond: number;
  caches: number;
  cacheMb: number;
  emailIdentities: number;
  emailsPerDay: number;
  emailsPerSecond: number;
  accessKeys: number;
}

export interface Plan {
  id: string;
  name: string;
  limits: PlanLimits;
}

/** What a limit is: a whole number of 1 or more, or one the backend lets be 0, for none; a Kubernetes quantity; on or off. */
type Kind = 'whole' | 'none-or-more' | 'quantity' | 'boolean';

/** Each limit, in the order the page shows them; quota's three are one limit of D5. */
export const LIMIT_FIELDS: Array<{ path: [keyof PlanLimits] | ['quota', keyof PlanLimits['quota']]; label: string; unit?: string; kind: Kind }> = [
  { path: ['functions'], label: 'Functions per account', kind: 'whole' },
  { path: ['memoryMb'], label: 'Memory per function', unit: 'MB, 128 to 10,240', kind: 'whole' },
  { path: ['timeoutSeconds'], label: 'Timeout per function', unit: 's, 1 to 900', kind: 'whole' },
  { path: ['instancesPerFunction'], label: 'Instances per function', unit: '1 to 100', kind: 'whole' },
  { path: ['codeStorageMb'], label: 'Code of the functions', unit: "MB, all together, versions' included", kind: 'whole' },
  { path: ['quota', 'pods'], label: 'Quota: instances', unit: 'all functions together', kind: 'whole' },
  { path: ['quota', 'cpu'], label: 'Quota: CPU', unit: 'such as 8 or 500m', kind: 'quantity' },
  { path: ['quota', 'memory'], label: 'Quota: memory', unit: 'such as 8Gi', kind: 'quantity' },
  { path: ['writesPerMinute'], label: 'Changes per minute', kind: 'whole' },
  { path: ['invokesPerSecond'], label: 'Invocations per second', unit: 'all functions together', kind: 'whole' },
  { path: ['logRetentionDays'], label: 'Log retention', unit: 'days', kind: 'whole' },
  { path: ['historyRetentionDays'], label: 'History retention', unit: 'days', kind: 'whole' },
  { path: ['idleSeconds'], label: 'Idle time before scale to zero', unit: 's', kind: 'whole' },
  { path: ['internetEgress'], label: 'Internet egress, by default', kind: 'boolean' },
  { path: ['customDomains'], label: "Customers' own domains", unit: "for their functions' URLs, all together", kind: 'none-or-more' },
  { path: ['schedules'], label: 'Schedules', unit: 'all functions together', kind: 'none-or-more' },
  { path: ['databases'], label: 'Databases', unit: 'PostgreSQL, all together', kind: 'none-or-more' },
  { path: ['databaseStorageMb'], label: 'Storage per database', unit: 'MB: past it, new sessions read-only', kind: 'whole' },
  { path: ['databaseConnections'], label: 'Sessions per database', unit: 'at once', kind: 'whole' },
  { path: ['buckets'], label: 'Buckets', unit: 'all together', kind: 'none-or-more' },
  { path: ['bucketStorageMb'], label: 'Storage of the buckets', unit: 'MB, all together', kind: 'whole' },
  { path: ['storageRequestsPerSecond'], label: 'Requests to the buckets', unit: 'per second, all keys together', kind: 'whole' },
  { path: ['maxObjectMb'], label: 'Largest file in one upload', unit: 'MB, in one PutObject', kind: 'whole' },
  { path: ['siteTransferGbPerMonth'], label: 'What sites send out', unit: 'GB a month, all together', kind: 'whole' },
  { path: ['queues'], label: 'Queues', unit: 'all together', kind: 'none-or-more' },
  { path: ['fifoQueues'], label: 'FIFO queues', unit: 'among the queues; 0: none', kind: 'none-or-more' },
  { path: ['eventSourceMappingsPerFunction'], label: 'Queues one function reads', unit: 'per function', kind: 'none-or-more' },
  { path: ['queueRequestsPerSecond'], label: 'Requests to the queues', unit: 'per second, all keys together', kind: 'whole' },
  { path: ['queueStorageMb'], label: 'Messages waiting', unit: 'MB, all together, asynchronous calls included', kind: 'whole' },
  { path: ['topics'], label: 'Topics', unit: 'all together; 0: none', kind: 'none-or-more' },
  { path: ['subscriptionsPerTopic'], label: 'Subscriptions per topic', unit: '1 to 100', kind: 'whole' },
  { path: ['topicRequestsPerSecond'], label: 'Requests to the topics', unit: 'per second, all keys together', kind: 'whole' },
  { path: ['caches'], label: 'Caches', unit: 'all together', kind: 'none-or-more' },
  { path: ['cacheMb'], label: 'Memory of a cache', unit: 'MB, each', kind: 'whole' },
  { path: ['emailIdentities'], label: 'Domains to send mail from', unit: 'all together, proved addresses apart', kind: 'none-or-more' },
  { path: ['emailsPerDay'], label: 'E-mails a day', unit: 'each recipient one', kind: 'none-or-more' },
  { path: ['emailsPerSecond'], label: 'E-mails a second', unit: 'at most', kind: 'whole' },
  { path: ['accessKeys'], label: 'Access keys', unit: "the account's own, for AWS's SDKs and CLI", kind: 'whole' },
];

const QUANTITY = /^\d+(\.\d+)?(m|k|M|G|T|Ki|Mi|Gi|Ti)?$/;
const fieldName = (path: string[]) => path.join('.');

/** The limits as the form's text, one entry per field. */
export function formOfLimits(limits: PlanLimits): Record<string, string> {
  return Object.fromEntries(
    LIMIT_FIELDS.map(({ path }) => [fieldName(path), String(path.length === 2 ? limits.quota[path[1]] : limits[path[0]])]),
  );
}

/** The limits a form gives, or each field that isn't one, named. The API checks the bounds again. */
export function limitsOfForm(form: Record<string, string>): { limits: PlanLimits } | { problems: string[] } {
  const problems: string[] = [];
  const values: Record<string, unknown> = {};
  for (const { path, label, kind } of LIMIT_FIELDS) {
    const text = (form[fieldName(path)] ?? '').trim();
    let value: unknown;
    if (kind === 'boolean') value = text === 'true';
    else if (kind === 'quantity') {
      if (!QUANTITY.test(text)) problems.push(`${label}: must be a Kubernetes quantity, such as 8, 500m or 8Gi`);
      value = text;
    } else {
      const least = kind === 'none-or-more' ? 0 : 1;
      if (!/^\d+$/.test(text) || Number(text) < least) problems.push(`${label}: must be a whole number, ${least} or more`);
      value = Number(text);
    }
    values[fieldName(path)] = value;
  }
  if (problems.length) return { problems };
  const limits = Object.fromEntries(LIMIT_FIELDS.filter(({ path }) => path.length === 1).map(({ path }) => [path[0], values[path[0]]])) as unknown as PlanLimits;
  limits.quota = { pods: values['quota.pods'] as number, cpu: values['quota.cpu'] as string, memory: values['quota.memory'] as string };
  return { limits };
}

const shown = (value: unknown) => (typeof value === 'boolean' ? (value ? 'on' : 'off') : String(value));

/** What changes, limit by limit, from → to, as the reason dialog lists them. */
export function limitChanges(before: PlanLimits, after: PlanLimits): string[] {
  return LIMIT_FIELDS.flatMap(({ path, label }) => {
    const from = path.length === 2 ? before.quota[path[1]] : before[path[0]];
    const to = path.length === 2 ? after.quota[path[1]] : after[path[0]];
    return from === to ? [] : [`${label}: ${shown(from)} → ${shown(to)}`];
  });
}

/** A limit to read, as the plan's table shows it. */
export function limitLabel(path: string): string {
  return LIMIT_FIELDS.find((field) => fieldName(field.path) === path)?.label ?? path;
}

/** A plan's quota to read: "20 instances, 8 CPU, 8Gi". */
export const quotaLabel = (quota: PlanLimits['quota']): string => `${quota.pods} instances, ${quota.cpu} CPU, ${quota.memory}`;
