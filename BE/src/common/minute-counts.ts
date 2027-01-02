import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { Repository } from 'typeorm';
import { describeError } from './describe-error';

const MINUTE_MS = 60_000;

/** The minute an instant is in, by its start. */
export const minuteOf = (at: Date): Date => new Date(Math.floor(at.getTime() / MINUTE_MS) * MINUTE_MS);

/** What every table of counts by the minute has: the minute's start, and the process that counted. */
export interface CountedMinute {
  minute: Date;
  writer: string;
}

/** What is counted, by the minute: how the log names it, and what its columns are. */
interface Counted<Row> {
  /** As in "buckets' requests". */
  what: string;
  /** The columns that name a row, beside its minute and its writer. */
  key: ReadonlyArray<keyof Row & string>;
  /** The columns that keep the largest of what is counted; every other number is added up. */
  largest?: ReadonlyArray<keyof Row & string>;
}

/**
 * Counts kept in memory and written once a minute, never a row for each thing
 * counted: a row for each key and minute, each minute once it is over, and
 * what is left when the backend stops. A minute is written once, as its key
 * refuses it a second time: what is counted late, in a minute written since,
 * goes in the first one not written. Rows that can't be written go back in
 * memory, added to those counted since, for the next turn.
 */
@Injectable()
export abstract class MinuteCounts<Row extends CountedMinute> implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(this.constructor.name);
  private readonly rows = new Map<string, Row>();
  /** This process, as the rows it writes name it. */
  readonly writer = randomUUID();
  private timer?: NodeJS.Timeout;
  /** The minutes before this one are written, or being written. */
  private writtenBefore?: Date;

  protected constructor(
    private readonly table: Repository<Row>,
    private readonly entity: new () => Row,
    private readonly counted: Counted<Row>,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.flush(minuteOf(new Date())), MINUTE_MS);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.flush();
  }

  /** Counted in the minute `at` is in, or the first one not written. */
  protected add(counts: Omit<Row, keyof CountedMinute>, at = new Date()): void {
    const late = this.writtenBefore !== undefined && at < this.writtenBefore;
    this.keep(Object.assign(new this.entity(), counts, { minute: minuteOf(late ? (this.writtenBefore as Date) : at), writer: this.writer }));
  }

  /** Writes the minutes that started before `before`, or all of them; answers how many rows went. */
  async flush(before?: Date): Promise<number> {
    if (before && !(this.writtenBefore && this.writtenBefore >= before)) this.writtenBefore = before;
    const rows = [...this.rows.values()].filter((row) => !before || row.minute < before);
    if (rows.length === 0) return 0;
    for (const row of rows) this.rows.delete(this.keyOf(row));
    try {
      await this.table.insert(rows as Array<QueryDeepPartialEntity<Row>>);
      return rows.length;
    } catch (error) {
      for (const row of rows) this.keep(row);
      this.logger.warn(`Could not write ${rows.length} minute(s) of ${this.counted.what}, kept for the next try: ${describeError(error)}`);
      return 0;
    }
  }

  private keyOf(row: Row): string {
    return [...this.counted.key.map((column) => String(row[column])), row.minute.toISOString()].join('|');
  }

  /** A row kept, its counts added to those of the same key and minute. */
  private keep(row: Row): void {
    const key = this.keyOf(row);
    const current = this.rows.get(key) as Record<string, unknown> | undefined;
    if (!current) {
      this.rows.set(key, row);
      return;
    }
    const largest: readonly string[] = this.counted.largest ?? [];
    for (const [column, more] of Object.entries(row)) {
      if (typeof more === 'bigint') current[column] = (current[column] as bigint) + more;
      else if (typeof more === 'number') current[column] = largest.includes(column) ? Math.max(current[column] as number, more) : (current[column] as number) + more;
    }
  }
}
