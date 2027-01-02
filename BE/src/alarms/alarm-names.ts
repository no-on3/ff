import type { Alarm } from './alarm.entity';
import { WATCHED, WatchedKind } from './alarm-rules';

/** What an alarm is read with to say what it watches: each kind the API names by its name and not by its ID. */
export const NAMED = { bucket: true, queue: true, cache: true, topic: true } as const;

/** What an alarm watches besides a function, as the API and the webhooks name it: null for each kind it doesn't. */
export const namesOf = (alarm: Alarm) => ({
  databaseId: alarm.databaseId,
  bucketName: alarm.bucket?.name ?? null,
  queueName: alarm.queue?.name ?? null,
  cacheName: alarm.cache?.name ?? null,
  topicName: alarm.topic?.name ?? null,
});

/** The same as an e-mail says it: its kind and its name; null for an alarm that names none. */
export function watchedBy(alarm: Alarm): { kind: WatchedKind; name: string } | null {
  for (const { kind } of WATCHED) {
    const name = alarm[kind]?.name;
    if (name !== undefined) return { kind, name };
  }
  return null;
}
