import { DataSource } from 'typeorm';

/** How long a deduplication ID is remembered, and a receive's attempt, SQS's and SNS's: five minutes. */
export const REMEMBERED_MS = 5 * 60_000;

/**
 * What a statement that remembers deduplication IDs, in a table it calls `d`,
 * does with one that is there: the first message's ID and number stay until
 * their time, and are the new one's after it. `now` is the statement's
 * parameter for the time.
 */
export const firstKept = (now: string): string => `DO UPDATE
            SET "message_id" = CASE WHEN d."ends_at" > ${now} THEN d."message_id" ELSE EXCLUDED."message_id" END,
                "sequence_number" = CASE WHEN d."ends_at" > ${now} THEN d."sequence_number" ELSE EXCLUDED."sequence_number" END,
                "ends_at" = CASE WHEN d."ends_at" > ${now} THEN d."ends_at" ELSE EXCLUDED."ends_at" END`;

/** Deletes what one of these tables remembers past its time, a batch at a time, leaving what another is using. */
export async function forgetEnded(dataSource: DataSource, table: 'queue_deduplications' | 'queue_receive_attempts' | 'topic_deduplications', now: Date, batch: number): Promise<void> {
  let ended: number;
  do {
    [, ended] = await dataSource.query<[unknown[], number]>(
      `DELETE FROM "${table}" WHERE ctid = ANY(ARRAY(SELECT ctid FROM "${table}" WHERE "ends_at" <= $1 LIMIT $2 FOR UPDATE SKIP LOCKED))`,
      [now, batch],
    );
  } while (ended === batch);
}
