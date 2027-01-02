/**
 * How the requests one backend makes to subscribed addresses are shared out
 * (ADR 0021): one each in turn, so that an address that answers slowly, or
 * has thousands of messages waiting, holds up no other; within what one host
 * is sent at once, and within the rate an address's delivery policy gives.
 */

/** An address with messages due: which one, its host, and how many of them there are, as far as they were counted. */
export interface Waiting {
  id: string;
  host: string;
  due: number;
}

/** How many messages each address is sent now, of `room` in all and of what each host has room for: one each in turn, in the order given, until nothing is left to give. */
export function shareOut(waiting: readonly Waiting[], room: number, roomAt: (host: string) => number): Map<string, number> {
  const shares = new Map<string, number>();
  const given = new Map<string, number>();
  let left = room;
  for (let gave = true; gave && left > 0; ) {
    gave = false;
    for (const { id, host, due } of waiting) {
      const share = shares.get(id) ?? 0;
      const atHost = given.get(host) ?? 0;
      if (left === 0 || share >= due || atHost >= roomAt(host)) continue;
      shares.set(id, share + 1);
      given.set(host, atHost + 1);
      left -= 1;
      gave = true;
    }
  }
  return shares;
}

const SECOND = 1000;

/** How many messages an address may be sent now at this rate, having been sent those up to `pacedUntil`: a second's at most, however long it had none. */
export function allowance(pacedUntil: Date | null, perSecond: number, now: Date): number {
  return Math.max(0, Math.floor(((now.getTime() - startOf(pacedUntil, now)) * perSecond) / SECOND));
}

/** Up to when an address has used its rate once it is sent `count` more. */
export function pacedUntil(before: Date | null, perSecond: number, count: number, now: Date): Date {
  return new Date(startOf(before, now) + Math.ceil((count * SECOND) / perSecond));
}

/** When an address that has used its rate up to then may be sent its next message. */
export const nextInPace = (until: Date, perSecond: number): Date => pacedUntil(until, perSecond, 1, until);

const startOf = (until: Date | null, now: Date): number => Math.max(until?.getTime() ?? 0, now.getTime() - SECOND);
