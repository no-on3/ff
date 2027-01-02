/**
 * L1: a price book that says it is AWS's US$ prices times a rate must be
 * exactly that (client-readiness plan, P-73, D8); the book's other problems
 * come first, named.
 */
import { FIRST_PRICE_BOOK } from '../migrations/1792235773406-PriceBooks';
import { withStoragePrices } from '../migrations/1792727200566-DatabaseBilling';
import { withQueuePrices } from '../migrations/1792816013937-QueueBilling';
import { withCachePrices } from '../migrations/1793333328301-CacheMeasures';
import { withEmailPrices } from '../migrations/1793345460517-EmailBilling';
import { withEstimatePrices } from '../migrations/1793486079752-AwsEstimatePrices';
import { withOwnPrices } from '../migrations/1793780000000-OwnPrices';
import { PriceDocument, keysLeftOut, priceDocumentProblems, priceDocumentSchema } from './price-book';
import { FIRST_OWN_BOOK, LAST_AWS_BOOK, OWN_BOOK, TOPIC_BOOK } from './test-fixtures';

const withPrices = (prices: Partial<PriceDocument['prices']>, source: Record<string, unknown> = FIRST_PRICE_BOOK.source) => ({
  ...FIRST_PRICE_BOOK,
  source,
  prices: { ...FIRST_PRICE_BOOK.prices, ...prices },
});

describe("a price book's problems (L1, P-73)", () => {
  it("has none for the first book: AWS's prices times the BCT's rate, exactly", () => {
    expect(priceDocumentProblems(FIRST_PRICE_BOOK)).toEqual([]);
  });

  it('names an AWS price that is not the US$ price times the rate, and what it must be', () => {
    expect(priceDocumentProblems(withPrices({ requestsPerMillion: '0.60', provisionedGbSecond: '0.0000125' }))).toEqual([
      'prices.requestsPerMillion: must be 0.20 × 3.0080 = 0.6016',
      'prices.provisionedGbSecond: must be 0.0000041667 × 3.0080 = 0.0000125334336',
    ]);
  });

  it("follows a new rate: AWS's prices times it, and nothing else", () => {
    const rate = { ...FIRST_PRICE_BOOK.source, usdRate: '3.1' };

    expect(priceDocumentProblems(withPrices({}, rate))[0]).toBe('prices.requestsPerMillion: must be 0.20 × 3.1 = 0.62');
  });

  it("needs the US$ prices and the rate of a book from AWS's, and the same tiers", () => {
    const noUsd: Record<string, unknown> = { ...FIRST_PRICE_BOOK.source };
    delete noUsd.usdPrices;
    const oneTier = withPrices({ gbSecond: [{ upToGbSeconds: null, price: '0.0000501334336' }] });

    expect(priceDocumentProblems(withPrices({}, noUsd))).toEqual(['source: an aws-lambda book records usdPrices and usdRate']);
    expect(priceDocumentProblems(oneTier)).toEqual(['prices.gbSecond: must have the tiers of source.usdPrices.gbSecond']);
  });

  it('leaves the prices of a book of another kind to the operator, and D8\'s knobs to FF in any book', () => {
    expect(priceDocumentProblems(withPrices({ requestsPerMillion: '0.5' }, { kind: 'manual' }))).toEqual([]);
    expect(priceDocumentProblems(withPrices({ minimumBilledMs: 100, monthlyPlanFee: '5.000' }))).toEqual([]);
  });

  it("has none for the book of databases' and buckets' SKUs, and names bucket tiers that don't go up or whose last has an end", () => {
    const priced = withStoragePrices(FIRST_PRICE_BOOK);
    const tiers = (bucketStorageGbMonth: unknown) => priceDocumentProblems({ ...priced, prices: { ...priced.prices, bucketStorageGbMonth } });
    const problem = 'prices.bucketStorageGbMonth: must go up, tier by tier, and the last tier has no end (upToGbMonths null)';

    expect(priceDocumentProblems(priced)).toEqual([]);
    expect(tiers([{ upToGbMonths: 10, price: '1' }])).toEqual([problem]);
    expect(tiers([{ upToGbMonths: 10, price: '1' }, { upToGbMonths: 5, price: '1' }, { upToGbMonths: null, price: '1' }])).toEqual([problem]);
  });

  it("names the storage prices and free tier a book lacks that the book before it has, and nothing between books without them", () => {
    const priced = priceDocumentSchema.parse(withStoragePrices(FIRST_PRICE_BOOK));
    const first = priceDocumentSchema.parse(FIRST_PRICE_BOOK);
    const noFee = { ...priced, prices: { ...priced.prices, databaseMonthlyFee: undefined }, freeTier: { ...priced.freeTier, requestsTier2: undefined } };

    expect([keysLeftOut(priced, priced), keysLeftOut(first, first), keysLeftOut(first, priced)]).toEqual([[], [], []]);
    expect(keysLeftOut(priced, noFee)).toEqual(['prices.databaseMonthlyFee', 'freeTier.requestsTier2']);
    expect(keysLeftOut(priced, first)).toHaveLength(9);
  });

  it("names SQS's price and its free million when a book lacks them that the book before it has", () => {
    const queued = priceDocumentSchema.parse(withQueuePrices(withStoragePrices(FIRST_PRICE_BOOK)));
    const priced = priceDocumentSchema.parse(withStoragePrices(FIRST_PRICE_BOOK));

    expect([keysLeftOut(priced, queued), keysLeftOut(queued, queued)]).toEqual([[], []]);
    expect(keysLeftOut(queued, priced)).toEqual(['prices.queueRequestsPerMillion', 'freeTier.queueRequests']);
    expect(priceDocumentProblems(queued)).toEqual([]);
  });

  it("names ElastiCache's price when a book lacks it that the book before it has", () => {
    const queued = priceDocumentSchema.parse(withQueuePrices(withStoragePrices(FIRST_PRICE_BOOK)));
    const cached = priceDocumentSchema.parse(withCachePrices(queued));

    expect([keysLeftOut(queued, cached), keysLeftOut(cached, cached)]).toEqual([[], []]);
    expect(keysLeftOut(cached, queued)).toEqual(['prices.cacheGbHour']);
    expect(priceDocumentProblems(cached)).toEqual([]);
  });

  it("takes a book of AWS's prices that records what AWS bills that FF doesn't, as the books of 2026 do, and one without it after it", () => {
    const emailed = withEmailPrices(withCachePrices(withQueuePrices(withStoragePrices(FIRST_PRICE_BOOK))));
    const recorded = withEstimatePrices(emailed);

    expect(priceDocumentProblems(recorded)).toEqual([]);
    expect(keysLeftOut(priceDocumentSchema.parse(recorded), priceDocumentSchema.parse(emailed))).toEqual([]);
  });

  it("FF's own prices: a book that fits, leaves out nothing the one before has, and keeps nothing of AWS's", () => {
    const before = LAST_AWS_BOOK;
    const own = withOwnPrices(before);

    expect([priceDocumentProblems(own), keysLeftOut(priceDocumentSchema.parse(before), priceDocumentSchema.parse(own))]).toEqual([[], []]);
    expect([own.source, own.freeTier]).toEqual([{ kind: 'manual' }, before.freeTier]);
    expect(own.prices).toMatchObject({
      requestsPerMillion: '0.6016',
      gbSecond: [{ upToGbSeconds: null, price: '0.00006' }],
      provisionedGbSecond: '0.000015',
      provisionedDurationGbSecond: '0.000035',
      bucketStorageGbMonth: [{ upToGbMonths: null, price: '0.4' }],
      databaseStorageGbMonth: '0.4',
      cacheGbHour: '0.0770048',
    });
  });

  it("every price FF's own: a book that fits and leaves out nothing, with one price where the queues had tiers, and running time alone with a free size, the others 0 and not left out", () => {
    const before = FIRST_OWN_BOOK;
    const own = OWN_BOOK;

    expect([priceDocumentProblems(own), keysLeftOut(priceDocumentSchema.parse(before), priceDocumentSchema.parse(own))]).toEqual([[], []]);
    // The whole book, as it is in force where FF has accounts: a figure that slips shows here.
    expect(own).toEqual({
      currency: 'TND',
      source: { kind: 'manual' },
      freeTier: { requests: 0, gbSeconds: 10_000, databaseStorageGbMonths: 0, bucketStorageGbMonths: 0, requestsTier1: 0, requestsTier2: 0, queueRequests: 0 },
      prices: {
        requestsPerMillion: '1',
        gbSecond: [{ upToGbSeconds: null, price: '0.00006' }],
        provisionedGbSecond: '0.000015',
        provisionedDurationGbSecond: '0.000035',
        minimumBilledMs: 0,
        idleInstanceGbSecond: '0',
        monthlyPlanFee: '0',
        databaseStorageGbMonth: '0.4',
        databaseMonthlyFee: '0',
        bucketStorageGbMonth: [{ upToGbMonths: null, price: '0.4' }],
        requestsTier1PerThousand: '0.01',
        requestsTier2PerThousand: '0.001',
        queueRequestsPerMillion: [{ upToRequests: null, price: '2' }],
        cacheGbHour: '0.07',
        emailRecipientsPerThousand: '1',
        emailAttachmentsGb: '0.4',
      },
    });
  });

  it("topics' price: one field more in the same book, which a book after it can't leave out, and no free size", () => {
    expect(TOPIC_BOOK).toEqual({ ...OWN_BOOK, prices: { ...OWN_BOOK.prices, topicRequestsPerMillion: '2' } });
    expect(priceDocumentProblems(TOPIC_BOOK)).toEqual([]);
    const [own, topics] = [OWN_BOOK, TOPIC_BOOK].map((book) => priceDocumentSchema.parse(book));
    expect([keysLeftOut(own, topics), keysLeftOut(topics, own)]).toEqual([[], ['prices.topicRequestsPerMillion']]);
  });

  it("names the schema's problems before any of AWS's", () => {
    expect(priceDocumentProblems(withPrices({ requestsPerMillion: 0.6016 as unknown as string }))).toEqual([
      'prices.requestsPerMillion: Invalid input: expected string, received number',
    ]);
    expect(priceDocumentProblems('cheap')).toEqual(['document: Invalid input: expected object, received string']);
  });
});
