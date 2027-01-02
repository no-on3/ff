import type { NotificationConfiguration, NotificationConfigurationBody, NotificationFilter } from '../services/api';
import { nameOfArn } from './arns';

/** S3's event types a bucket of FF's sends, as the API takes them: contract.test.ts checks them against the API's. */
export const EVENT_TYPES = [
  's3:ObjectCreated:*',
  's3:ObjectCreated:Put',
  's3:ObjectCreated:Post',
  's3:ObjectCreated:Copy',
  's3:ObjectCreated:CompleteMultipartUpload',
  's3:ObjectRemoved:*',
  's3:ObjectRemoved:Delete',
  's3:ObjectRemoved:DeleteMarkerCreated',
] as const;

/** S3's events, in a few words each. */
export const EVENT_WORDS: Record<string, string> = {
  's3:ObjectCreated:*': 'every new object',
  's3:ObjectCreated:Put': 'uploads in one piece',
  's3:ObjectCreated:Post': 'uploads by a form',
  's3:ObjectCreated:Copy': 'copies',
  's3:ObjectCreated:CompleteMultipartUpload': 'uploads in parts',
  's3:ObjectRemoved:*': 'every deletion',
  's3:ObjectRemoved:Delete': 'deletions',
  's3:ObjectRemoved:DeleteMarkerCreated': 'delete markers',
};

/** The events the form offers: the two wildcards, and the kinds FF's buckets send. */
export const FORM_EVENTS = ['s3:ObjectCreated:*', 's3:ObjectCreated:Put', 's3:ObjectCreated:Copy', 's3:ObjectCreated:CompleteMultipartUpload', 's3:ObjectRemoved:*'] as const;

/** Where a bucket's events go: what the form's choice says before its name. */
const TARGETS = ['function', 'queue', 'topic'] as const;
type Target = (typeof TARGETS)[number];

/** One configuration, a function's, a queue's or a topic's, as the panel shows it. */
export interface NotificationEntry {
  id: string;
  target: Target;
  /** The destination's ARN, as the API keeps it. */
  arn: string;
  events: string[];
  prefix: string;
  suffix: string;
}

const filterValue = (filter: NotificationFilter | undefined, name: string): string =>
  filter?.key.filterRules.find((rule) => rule.name.toLowerCase() === name)?.value ?? '';

/** The configurations of the API's answer, the functions' first. */
export function entriesOf(configuration: NotificationConfiguration): NotificationEntry[] {
  const entry = (target: Target, arn: string, { id, events, filter }: { id: string; events: string[]; filter?: NotificationFilter }): NotificationEntry => ({
    id,
    target,
    arn,
    events,
    prefix: filterValue(filter, 'prefix'),
    suffix: filterValue(filter, 'suffix'),
  });
  return [
    ...configuration.lambdaFunctionConfigurations.map((item) => entry('function', item.lambdaFunctionArn, item)),
    ...configuration.queueConfigurations.map((item) => entry('queue', item.queueArn, item)),
    ...(configuration.topicConfigurations ?? []).map((item) => entry('topic', item.topicArn, item)),
  ];
}

/** Where a configuration's events go, in words. */
const TO: Record<Target, (name: string) => string> = {
  function: (name) => `run the function ${name}, without waiting`,
  queue: (name) => `go to the queue ${name}`,
  topic: (name) => `are published to the topic ${name}`,
};

/** A configuration in words: its events, the keys it names, and where they go. */
export function notificationText(entry: Pick<NotificationEntry, 'target' | 'arn' | 'events' | 'prefix' | 'suffix'>): string {
  const events = entry.events.map((event) => EVENT_WORDS[event] ?? event).join(', ');
  const keys = [entry.prefix && `beginning with ${entry.prefix}`, entry.suffix && `ending with ${entry.suffix}`].filter(Boolean).join(' and ');
  return `${events}${keys ? ` of keys ${keys}` : ''}: ${TO[entry.target](nameOfArn(entry.arn))}`;
}

/** The PUT that keeps these configurations: the API keeps the whole list it is given. */
export function configurationBody(entries: NotificationEntry[]): NotificationConfigurationBody {
  const filter = (entry: NotificationEntry): { filter?: NotificationFilter } => {
    const filterRules = [
      ...(entry.prefix ? [{ name: 'prefix', value: entry.prefix }] : []),
      ...(entry.suffix ? [{ name: 'suffix', value: entry.suffix }] : []),
    ];
    return filterRules.length ? { filter: { key: { filterRules } } } : {};
  };
  const id = (entry: NotificationEntry) => (entry.id ? { id: entry.id } : {});
  const of = (target: Target) => entries.filter((entry) => entry.target === target);
  return {
    lambdaFunctionConfigurations: of('function').map((entry) => ({ ...id(entry), lambdaFunctionArn: entry.arn, events: entry.events, ...filter(entry) })),
    queueConfigurations: of('queue').map((entry) => ({ ...id(entry), queueArn: entry.arn, events: entry.events, ...filter(entry) })),
    topicConfigurations: of('topic').map((entry) => ({ ...id(entry), topicArn: entry.arn, events: entry.events, ...filter(entry) })),
  };
}

/** The form for a new configuration: its destination as `function:<name>`, `queue:<name>` or `topic:<name>`, '' until chosen. */
export interface NotificationForm {
  destination: string;
  events: string[];
  prefix: string;
  suffix: string;
}

export const emptyNotificationForm = (): NotificationForm => ({ destination: '', events: ['s3:ObjectCreated:*'], prefix: '', suffix: '' });

/** The new configuration the form makes, its destination by name, which the API keeps as its ARN; or what is wrong in it. */
export function entryOf(form: NotificationForm): { entry: NotificationEntry } | { problem: string } {
  const [chosen, name] = form.destination.split(/:(.*)/s);
  const target = TARGETS.find((one) => one === chosen);
  if (!target || !name) return { problem: 'Choose where its events go' };
  if (form.events.length === 0) return { problem: 'Choose at least one event' };
  if (form.events.includes('s3:ObjectCreated:*') && form.events.some((event) => event.startsWith('s3:ObjectCreated:') && event !== 's3:ObjectCreated:*')) {
    return { problem: 'Every new object takes uploads, copies and uploads in parts already: choose it alone, or some of them' };
  }
  return { entry: { id: '', target, arn: name, events: form.events, prefix: form.prefix.trim(), suffix: form.suffix.trim() } };
}
