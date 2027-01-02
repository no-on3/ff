import { allowance, nextInPace, pacedUntil, shareOut } from './delivery-shares';

const waiting = (id: string, due: number, host = id) => ({ id, host, due });
const anyHost = () => Infinity;

describe('how the requests to subscribed addresses are shared out', () => {
  it('gives one to each in turn, so that one with many waiting leaves room for the others', () => {
    expect([...shareOut([waiting('busy', 1000), waiting('calm', 1), waiting('other', 3)], 6, anyHost)]).toEqual([['busy', 3], ['calm', 1], ['other', 2]]);
  });

  it('gives the first ones alone when there is less room than addresses', () => {
    expect([...shareOut([waiting('a', 5), waiting('b', 5), waiting('c', 5)], 2, anyHost)]).toEqual([['a', 1], ['b', 1]]);
  });

  it('keeps within what each host has room for, whatever the number of addresses at it', () => {
    const at = (host: string) => ({ slow: 3, full: 0, free: 10 })[host] as number;

    expect([...shareOut([waiting('a', 9, 'slow'), waiting('b', 9, 'slow'), waiting('c', 9, 'full'), waiting('d', 4, 'free')], 50, at)]).toEqual([['a', 2], ['b', 1], ['d', 4]]);
  });

  it('gives nothing when nothing waits, or there is no room', () => {
    expect(shareOut([], 50, anyHost).size).toBe(0);
    expect(shareOut([waiting('a', 5)], 0, anyHost).size).toBe(0);
  });
});

describe("the rate an address's delivery policy gives", () => {
  const now = new Date('2027-01-02T04:00:00Z');
  const before = (ms: number) => new Date(now.getTime() - ms);

  it('is a second of messages at most, however long there were none', () => {
    expect([allowance(null, 10, now), allowance(before(3600_000), 10, now), allowance(before(500), 10, now), allowance(before(99), 10, now), allowance(now, 10, now)]).toEqual([10, 10, 5, 0, 0]);
  });

  it('is none for one that has used what is to come', () => {
    expect(allowance(new Date(now.getTime() + 5000), 10, now)).toBe(0);
  });

  it.each([1, 3, 7, 1000])('holds over ten seconds at %i a second, whenever it is asked', (perSecond) => {
    let until: Date | null = null;
    let sent = 0;
    for (let ms = 0; ms <= 10_000; ms += 7) {
      const at = new Date(now.getTime() + ms);
      const count = allowance(until, perSecond, at);
      if (count === 0) continue;
      until = pacedUntil(until, perSecond, count, at);
      sent += count;
    }

    // The first second's messages go at once, and those of the ten that follow.
    expect(sent).toBeLessThanOrEqual(perSecond * 11);
    expect(sent).toBeGreaterThanOrEqual(Math.floor(perSecond * 10.9));
  });

  it('says when the next message may go', () => {
    expect(nextInPace(now, 4)).toEqual(new Date(now.getTime() + 250));
    expect(allowance(now, 4, nextInPace(now, 4))).toBe(1);
  });
});
