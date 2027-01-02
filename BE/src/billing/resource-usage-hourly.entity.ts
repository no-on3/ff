import { Check, Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { bigintColumn } from '../database/bigint-column';
import { PriceBook } from './price-book.entity';
import { RESOURCE_KINDS, ResourceKind } from './rating';

/**
 * An hour of one customer's database, bucket, queue, topic or cache, as the
 * rater takes it (ADR 0008, ADR 0009, ADR 0010, ADR 0021, ADR 0013), beside
 * usage_hourly's functions: its size sampled in the hour, in byte-hours, a
 * cache's its memory; a bucket's requests by S3's two classes, a queue's as
 * SQS bills them, a topic's the same way; with its name then, which the statement shows. Or the mail one of
 * the account's domains or addresses sent in the hour (ADR 0012): its
 * messages' recipients and their attachments, as SES bills them. Written
 * once, never changed; it outlives its database, bucket, queue, topic, cache
 * or identity.
 */
@Entity('resource_usage_hourly')
@Index(['hour'])
@Check(`"kind" IN (${RESOURCE_KINDS.map((kind) => `'${kind}'`).join(', ')})`)
export class ResourceUsageHourly {
  @PrimaryColumn({ type: 'char', length: 12 })
  accountId: string;

  /** The hour's start, UTC. */
  @PrimaryColumn({ type: 'timestamptz' })
  hour: Date;

  @PrimaryColumn({ type: 'uuid' })
  resourceId: string;

  @Column({ type: 'text' })
  kind: ResourceKind;

  /** Its name in the account when it was sampled. */
  @Column({ type: 'text' })
  name: string;

  /** The book valid during the hour, which prices it. */
  @Column({ type: 'uuid' })
  priceBookId: string;

  @ManyToOne(() => PriceBook)
  @JoinColumn({ name: 'price_book_id' })
  priceBook?: PriceBook;

  /** Its size sampled in the hour, times one hour; 0 when it wasn't sampled. */
  @Column({ type: 'bigint', transformer: bigintColumn })
  byteHours: bigint;

  /** 1 when it was sampled in the hour, else 0: a database's monthly fee counts these. */
  @Column({ type: 'smallint' })
  hours: number;

  /** S3's first class of request (PUT, COPY, POST, LIST) and its second (GET and the others); 0 for a database or a queue. */
  @Column({ type: 'bigint', transformer: bigintColumn })
  tier1Requests: bigint;

  @Column({ type: 'bigint', transformer: bigintColumn })
  tier2Requests: bigint;

  /** A queue's or a topic's requests, each 64 KB of a request's messages one; mail's recipients, each message's; 0 for the others. */
  @Column({ type: 'bigint', transformer: bigintColumn, default: 0 })
  requests: bigint;

  /** Mail's attachments sent in the hour, each recipient's copy; 0 for the others. */
  @Column({ type: 'bigint', transformer: bigintColumn, default: 0 })
  bytes: bigint;
}
