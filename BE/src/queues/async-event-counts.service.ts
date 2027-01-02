import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { MinuteCounts } from '../common/minute-counts';
import { AsyncEventCount } from './async-event-count.entity';

/** What happened to a function's asynchronous calls, as Lambda's metrics count it. */
export interface AsyncEventUse {
  functionId: string;
  accountId: string;
  /** Events kept for it. */
  received?: number;
  /** Events that ended without its success, past their retries or their age. */
  dropped?: number;
  /** Records its destination didn't take. */
  destinationFailures?: number;
  /** An attempt's age: from its event's keeping to the attempt. */
  ageMs?: number;
}

/** Functions' asynchronous calls, a row for each function and minute (MinuteCounts), each counted in the minute it happened. */
@Injectable()
export class AsyncEventCounts extends MinuteCounts<AsyncEventCount> {
  constructor(@InjectRepository(AsyncEventCount) counts: Repository<AsyncEventCount>) {
    super(counts, AsyncEventCount, { what: "functions' asynchronous calls", key: ['functionId'], largest: ['ageMsMax'] });
  }

  /** What happened to a function's call, counted in this minute. */
  count(use: AsyncEventUse): void {
    const age = Math.round(use.ageMs ?? 0);
    this.add({
      functionId: use.functionId,
      accountId: use.accountId,
      received: use.received ?? 0,
      dropped: use.dropped ?? 0,
      destinationFailures: use.destinationFailures ?? 0,
      attempts: use.ageMs === undefined ? 0 : 1,
      ageMsSum: BigInt(age),
      ageMsMax: age,
    });
  }
}
