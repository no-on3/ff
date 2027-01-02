import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { Sent, sequenceNumberText } from '../queues/customer-messages';
import { REMEMBERED_MS, firstKept, forgetEnded } from '../queues/deduplication';
import { Publication } from './sns-messages';
import { Topic } from './topic.entity';

/**
 * What a FIFO topic adds to a publish (ADR 0021), as Amazon SNS's: the
 * messages of a group are in one order, the same in every queue subscribed,
 * and one published again within five minutes goes to none.
 *
 * A publish holds its messages' groups until its transaction ends, before it
 * takes their numbers and before it writes to any queue, whose own groups it
 * holds after these. So of two publishes to one group the second writes once
 * the first has committed, in every queue. The groups are locks by name
 * alone, with no row: a topic keeps nothing of a group. Those of a batch are
 * taken in one order, so that two batches never wait for each other.
 */
@Injectable()
export class FifoTopics {
  constructor(private readonly dataSource: DataSource) {}

  /**
   * Takes the messages in, in the order given, in the publish's transaction:
   * answers, for each, its ID and its number, or those of the one it repeats,
   * of the last five minutes or given before it here.
   */
  async take(topic: Topic, publications: readonly Publication[], now: Date, manager: EntityManager): Promise<Required<Sent>[]> {
    await manager.query(
      `SELECT pg_advisory_xact_lock("key") FROM (SELECT DISTINCT hashtextextended("group", 0) AS "key" FROM unnest($1::text[]) AS g("group") ORDER BY 1) o`,
      [publications.map(({ messageGroupId }) => `${topic.id}:${messageGroupId}`)],
    );
    // A statement after the locks' own, which began before it waited for them.
    const rows = await manager.query<Array<{ message_id: string; sequence_number: string }>>(
      `WITH "numbered" AS MATERIALIZED (
         SELECT o.*, nextval('queue_message_numbers') AS "sequence_number"
           FROM (SELECT e.*, CASE WHEN $2 THEN e."group_id" ELSE '' END AS "scope"
                   FROM unnest($3::text[], $4::text[], $5::uuid[]) WITH ORDINALITY AS e("group_id", "deduplication_id", "message_id", "place")
                  ORDER BY e."place") o),
       "remembered" AS (
         INSERT INTO "topic_deduplications" AS d ("topic_id", "scope", "deduplication_id", "message_id", "sequence_number", "ends_at")
         SELECT DISTINCT ON ("scope", "deduplication_id") $1::uuid, "scope", "deduplication_id", "message_id", "sequence_number", $7::timestamptz
           FROM "numbered" ORDER BY "scope", "deduplication_id", "place"
         ON CONFLICT ("topic_id", "scope", "deduplication_id") ${firstKept('$6')}
         RETURNING "scope", "deduplication_id", "message_id", "sequence_number")
       SELECT r."message_id", r."sequence_number"
         FROM "numbered" n JOIN "remembered" r USING ("scope", "deduplication_id") ORDER BY n."place"`,
      [
        topic.id,
        topic.fifoThroughputScope === 'MessageGroup',
        publications.map(({ messageGroupId }) => messageGroupId),
        publications.map(({ deduplicationId }) => deduplicationId),
        publications.map(({ messageId }) => messageId),
        now,
        new Date(now.getTime() + REMEMBERED_MS),
      ],
    );
    return rows.map((row, place) => ({
      messageId: row.message_id,
      sequenceNumber: sequenceNumberText(row.sequence_number),
      repeated: row.message_id !== publications[place].messageId,
    }));
  }

  /** Deletes the deduplication IDs past their five minutes. */
  forget(now = new Date(), batch = 1000): Promise<void> {
    return forgetEnded(this.dataSource, 'topic_deduplications', now, batch);
  }
}
