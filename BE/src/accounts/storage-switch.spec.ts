import { ForbiddenException } from '@nestjs/common';
import { refuseWhileOff, turnedOff } from './storage-switch';

/** The switch of an account's databases, buckets, queues and topics, as what it refuses says it. */
describe("what an account is told while FF has its databases, buckets, queues and topics off", () => {
  const off = { storageDisabledAt: new Date('2027-01-02T10:00:00Z'), storageDisabledReason: 'Files shared against our terms' };
  const on = { storageDisabledAt: null, storageDisabledReason: null };

  it('names all four, whose they are, and why', () => {
    expect(turnedOff(off)).toBe("FF turned this account's databases, buckets, queues and topics off: Files shared against our terms");
    expect(turnedOff(off, 'its')).toBe('FF turned its databases, buckets, queues and topics off: Files shared against our terms');
    expect(() => refuseWhileOff(off)).toThrow(new ForbiddenException("FF turned this account's databases, buckets, queues and topics off: Files shared against our terms"));
  });

  it('says nothing while they are on, or of an account there is not', () => {
    expect([turnedOff(on), turnedOff(null), turnedOff(undefined)]).toEqual([undefined, undefined, undefined]);
    expect(() => refuseWhileOff(on)).not.toThrow();
  });
});
