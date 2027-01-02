/**
 * L1: the customers' price page says what FF bills. Each price in its tables is the book's in which every price is
 * FF's own, what it gives free is what the book gives free, and each of its examples is what the rating makes of
 * that month: a figure changed in the book and not on the page, or on the page and not in the book, fails here.
 * The website and the two pages that repeat a figure are held to the same book.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Decimal } from './decimal';
import { bookPrices, priceDocumentSchema } from './price-book';
import { MonthEstimate, hoursIn, rateMonth } from './rating';
import { TOPIC_BOOK, cached, mailed, mbMs, queued, stored, told, usage } from './test-fixtures';

/** A file of the repository, by its path from the root. */
const read = (path: string) => readFileSync(join(__dirname, '../../..', path), 'utf8');
const page = read('www/docs/src/billing.md');
/** The page's sections, by their titles. */
const sections = new Map(
  page
    .split(/^## /m)
    .slice(1)
    .map((text) => [text.slice(0, text.indexOf('\n')), text]),
);
const section = (title: string): string => {
  const text = sections.get(title);
  if (text === undefined) throw new Error(`The price page has no section "${title}"`);
  return text;
};
/** A section's lines: a table's row is found whole, so a row with one cell more or less isn't it. */
const lines = (title: string): string[] => section(title).split('\n');

const { prices, freeTier } = priceDocumentSchema.parse(TOPIC_BOOK);
const BOOK = bookPrices({ id: 'own', validFrom: new Date('2027-01-01T00:00:00Z'), prices: TOPIC_BOOK });
/** A month of 30 days, as the page's examples count one. */
const HOURS = hoursIn('2027-04');

/** A count as the page writes it: 1,000,000. */
const count = (value: number | bigint) => value.toLocaleString('en-US');
/** A price by the thousand, as the page gives it: by the million. */
const perMillion = (perThousand: string) => Decimal.parse(perThousand).times(Decimal.of(1000)).toString();
/** A price by the GB, as the page writes it: 0.40. */
const perGb = (price: string) => Decimal.parse(price).toFixed(2);
/** An amount as the page writes it, to the millime. */
const amount = (value: Decimal) => `${value.toFixed(3)} TND`;
/** What a table says is free of a thing each month: the book's size, or "None" where it gives none. */
const freeEachMonth = (size: number, unit = '') => (size === 0 ? 'None' : `${count(size)}${unit}`);
/** A month of this usage alone, rated with the book. */
const month = (parts: Parameters<typeof rateMonth>[0][number]['functions'], resources: Parameters<typeof rateMonth>[0][number]['resources'] = []): MonthEstimate =>
  rateMonth([{ book: BOOK, functions: parts, resources }], BOOK, HOURS);

describe("the customers' price page (L1)", () => {
  it('has one price for each thing, as the book has: a tier by volume would need its own row', () => {
    expect([prices.gbSecond.length, prices.bucketStorageGbMonth?.length, prices.queueRequestsPerMillion?.length]).toEqual([1, 1, 1]);
    expect([prices.monthlyPlanFee, prices.databaseMonthlyFee, prices.idleInstanceGbSecond, prices.minimumBilledMs]).toEqual(['0', '0', '0', 0]);
    expect(section('The price list')).toContain('FF adds no monthly fee and no minimum.');
  });

  it("gives each service's prices as the book has them, and what the functions' table says is free", () => {
    const rows: Array<[string, string]> = [
      ['Functions', `| Requests | ${prices.requestsPerMillion} TND per million | ${freeEachMonth(freeTier.requests)} |`],
      ['Functions', `| Running time | ${prices.gbSecond[0].price} TND per GB-second | ${freeEachMonth(freeTier.gbSeconds, ' GB-seconds')} |`],
      ['Functions', `| Instances kept warm, each second they are held | ${prices.provisionedGbSecond} TND per GB-second | None |`],
      ['Functions', `| Running time of the calls they answer | ${prices.provisionedDurationGbSecond} TND per GB-second | None |`],
      ['Buckets and sites', `| Storage | ${perGb(prices.bucketStorageGbMonth![0].price)} TND per GB-month |`],
      ['Buckets and sites', `| Uploads, copies and lists (PUT, COPY, POST, LIST) | ${perMillion(prices.requestsTier1PerThousand!)} TND per million |`],
      ['Buckets and sites', `| Reads (GET, HEAD and the others), and each request to a site | ${perMillion(prices.requestsTier2PerThousand!)} TND per million |`],
      ['Queues', `| Requests | ${prices.queueRequestsPerMillion![0].price} TND per million |`],
      ['Topics', `| Requests | ${prices.topicRequestsPerMillion} TND per million |`],
      ['Databases', `| Storage | ${perGb(prices.databaseStorageGbMonth!)} TND per GB-month |`],
      ['Caches', `| Memory | ${prices.cacheGbHour} TND per GB-hour |`],
      ['E-mail', `| Recipients | ${prices.emailRecipientsPerThousand} TND per 1,000 |`],
      ['E-mail', `| Attachments | ${perGb(prices.emailAttachmentsGb!)} TND per GB |`],
    ];

    for (const [title, row] of rows) expect(lines(title)).toContain(row);
  });

  it('says that running time alone is free, as the book has it: no other section gives anything free', () => {
    const free = section('What is free each month');

    expect(free).toContain(`Each account's first ${count(freeTier.gbSeconds)} GB-seconds of running time each month are free.`);
    expect(free).toContain('Nothing else has a free amount: calls, buckets, sites, queues, topics, databases, caches and e-mail are billed from the first unit.');
    // The book's free sizes above zero: one more would need its row, and would make that sentence wrong.
    expect(
      Object.entries(freeTier)
        .filter(([, size]) => size !== 0)
        .map(([name]) => name),
    ).toEqual(['gbSeconds']);
    for (const title of ['Buckets and sites', 'Queues', 'Topics', 'Databases', 'Caches', 'E-mail']) expect(section(title)).not.toMatch(/\bfree\b/i);
  });

  it("works the functions' example out as the rating does", () => {
    const calls = 2_000_000;
    const gbSeconds = (calls * 256 * 120) / 1_024_000;
    const requests = month([usage('api', { onDemand: { requests: BigInt(calls), mbMs: 0n } })]);
    const time = month([usage('api', { onDemand: { requests: 0n, mbMs: mbMs(calls, 120, 256) } })]);
    const both = month([usage('api', { onDemand: { requests: BigInt(calls), mbMs: mbMs(calls, 120, 256) } })]);
    const functions = section('Functions');

    expect(functions).toContain(`answers ${count(calls)} calls of 120 ms in a month. Its running time is ${count(calls)} × 0.25 GB × 0.12 s = ${count(gbSeconds)} GB-seconds.`);
    expect(lines('Functions')).toEqual(
      expect.arrayContaining([
        `| Requests | ${count(calls)} | ${count(freeTier.requests)} | ${count(calls - freeTier.requests)} | ${prices.requestsPerMillion} TND per million | ${amount(requests.total)} |`,
        `| Running time | ${count(gbSeconds)} GB-seconds | ${count(freeTier.gbSeconds)} | ${count(gbSeconds - freeTier.gbSeconds)} | ${prices.gbSecond[0].price} TND per GB-second | ${amount(time.total)} |`,
        `| **The month** | | | | | **${amount(both.total)}** |`,
      ]),
    );
    expect(functions).toContain(
      `usage before the free tier, ${amount(both.usage)}, the free tier, −${amount(both.freeTier.negated())}, and the total, ${amount(both.total)}.`,
    );
    expect(both.total.toString()).toBe(requests.total.plus(time.total).toString());
  });

  it('counts the free running time in calls as it says', () => {
    expect([mbMs(800_000, 100, 128) / 1_024_000n, mbMs(160_000, 250, 256) / 1_024_000n]).toEqual([BigInt(freeTier.gbSeconds), BigInt(freeTier.gbSeconds)]);
    expect(section('Functions')).toContain(`${count(freeTier.gbSeconds)} GB-seconds are 800,000 calls of 100 ms at 128 MB, or 160,000 calls of 250 ms at 256 MB.`);
  });

  it("works the buckets' example out as the rating does", () => {
    const visits = 200_000;
    const reads = visits * 8;
    const uploads = 120_000;
    const site = (gb: number, tier1: number, tier2: number) => month([], [stored('site', gb, HOURS, 'bucket', { tier1: BigInt(tier1), tier2: BigInt(tier2) })]);
    const buckets = section('Buckets and sites');

    expect(buckets).toContain(`A site of 2 GB, kept all month, is 2 GB-months. It is visited ${count(visits)} times in the month, 8 reads a visit, and its files are uploaded or listed ${count(uploads)} times.`);
    expect(lines('Buckets and sites')).toEqual(
      expect.arrayContaining([
        `| Storage | 2 GB-months | ${perGb(prices.bucketStorageGbMonth![0].price)} TND per GB-month | ${amount(site(2, 0, 0).total)} |`,
        `| Uploads and lists | ${count(uploads)} | ${perMillion(prices.requestsTier1PerThousand!)} TND per million | ${amount(site(0, uploads, 0).total)} |`,
        `| Reads | ${count(reads)} | ${perMillion(prices.requestsTier2PerThousand!)} TND per million | ${amount(site(0, 0, reads).total)} |`,
        `| **The month** | | | **${amount(site(2, uploads, reads).total)}** |`,
      ]),
    );
    // A million reads in visits of 8, and the most the 5 GB of the Starter plan's buckets cost.
    expect(buckets).toContain(`${count(1_000_000 / 8)} such visits are 1,000,000 reads: ${amount(site(0, 0, 1_000_000).total)}.`);
    expect(buckets).toContain(`buckets hold 5 GB together, so their storage costs ${amount(site(5, 0, 0).total)} a month at most.`);
  });

  it("works the queues', the databases', the caches' and the mail's examples out as the rating does", () => {
    const queue = month([], [queued('orders', 3_000_000n)]);
    const database = (gb: number) => month([], [stored('shop', gb, HOURS)]);
    const cache = month([], [cached('sessions', 64, HOURS)]);
    const mail = month([], [mailed('example.tn', 5_000n)]);

    expect(section('Queues')).toContain(`3,000,000 requests in a month: 3 × ${prices.queueRequestsPerMillion![0].price} TND = ${amount(queue.total)}.`);
    expect(section('Databases')).toContain(`a full one, all month, is 1 GB-month, ${amount(database(1).total)}.`);
    expect(section('Databases')).toContain(`a database of 2 GB all month is 2 GB-months, and 2 × ${perGb(prices.databaseStorageGbMonth!)} TND = ${amount(database(2).total)}.`);
    expect(section('Caches')).toContain(`0.0625 GB × ${HOURS} hours = 45 GB-hours, and 45 × ${prices.cacheGbHour} TND = ${amount(cache.total)}.`);
    expect(section('E-mail')).toContain(`5,000 messages to one person each, without attachments: 5 × ${prices.emailRecipientsPerThousand} TND = ${amount(mail.total)}.`);
  });

  it("works the topics' example out as the rating does: what a topic gives its queues is the queues' to pay", () => {
    const published = 1_000_000;
    // Each message in two queues: a send in each, and a receive for each batch.
    const inQueues = (batch: number) => 2 * published * (1 + 1 / batch);
    const total = (batch: number) => month([], [told('orders', BigInt(published)), queued('mail', BigInt(inQueues(batch)))]).total;
    const millions = (published + inQueues(1)) / 1_000_000;
    const topics = section('Topics');

    expect(topics).toContain(`${count(published)} messages published, each to two queues that functions read one message at a time: ${count(published)} requests to the topic, and ${count(inQueues(1))} to the queues`);
    expect(topics).toContain(`${millions} × ${prices.topicRequestsPerMillion} TND = ${amount(total(1))}, and the functions' calls.`);
    expect(topics).toContain(`Read ten at a time, the receives are ${count(inQueues(10) - 2 * published)}, and the month ${amount(total(10))}.`);
    // One sum for both: a topic's price is a queue's.
    expect(prices.topicRequestsPerMillion).toBe(prices.queueRequestsPerMillion![0].price);
  });
});

describe("the website and the documentation's pages that repeat a figure (L1)", () => {
  const free = count(freeTier.gbSeconds);

  it("gives the book's three prices and its free running time on the website: the card under the headline, the pricing section and the two headings", () => {
    const site = read('www/site/index.html');
    const [calls, gbSecond, gbMonth] = [prices.requestsPerMillion, prices.gbSecond[0].price, perGb(prices.bucketStorageGbMonth![0].price)];

    for (const figure of [
      `<dd>${calls} <small>per million</small></dd>`,
      `<dd>${gbSecond} <small>per GB-s</small></dd>`,
      `<dd>${gbMonth} <small>per GB a month</small></dd>`,
      `<dd>${free} <small>GB-s</small></dd>`,
      `<dd>${calls}<small>TND</small></dd>`,
      `<dd>${gbSecond}<small>TND</small></dd>`,
      `<dd>${gbMonth}<small>TND</small></dd>`,
      `<dd>${free}</dd>`,
      `With ${free} GB-seconds free, every month.`,
      `Your first ${free} GB-seconds each month are free`,
    ]) {
      expect(site).toContain(figure);
    }
    // "Per GB kept for a month" is one figure there: a bucket's and a database's price are the same.
    expect(perGb(prices.databaseStorageGbMonth!)).toBe(gbMonth);
    // Nothing else is free in the book: the page's words, its tags left out, say "free" of the running time alone, in
    // the card, the strip and the two headings.
    expect(site.replace(/<[^>]*>/g, ' ').match(/\bfree\b/gi)).toHaveLength(4);
  });

  it('gives the same free running time, and the price of a call, where the documentation repeats them', () => {
    expect(read('www/docs/src/functions.md')).toContain(`the first ${free} GB-seconds free each month`);
    expect(read('www/docs/src/quickstart.md')).toContain(`a call is a millionth of a dinar, each month's first ${free} GB-seconds of running time are free`);
    expect(prices.requestsPerMillion).toBe('1');
  });
});
