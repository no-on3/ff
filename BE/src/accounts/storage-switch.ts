import { ForbiddenException } from '@nestjs/common';
import { Account } from './entities/account.entity';

/** What FF's operator turns off together for an account, with a reason, and on again: whatever refuses one while they are off names them all. */
export const STORED = 'databases, buckets, queues and topics';

type Switched = Pick<Account, 'storageDisabledAt' | 'storageDisabledReason'>;

/** That the account's are off, and why, to tell its caller; undefined while they are on. */
export function turnedOff(account: Switched | null | undefined, whose = "this account's"): string | undefined {
  return account?.storageDisabledAt ? `FF turned ${whose} ${STORED} off: ${account.storageDisabledReason}` : undefined;
}

/** Refuses what FF's API is asked while the account's are off. */
export function refuseWhileOff(account: Switched | null | undefined): void {
  const why = turnedOff(account);
  if (why) throw new ForbiddenException(why);
}
