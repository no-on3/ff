import { describe, expect, it } from 'vitest';
import {
  PriceDocument,
  bookRows,
  draftDocument,
  earliestStart,
  formFrom,
  label,
  pricesCaches,
  pricesEmail,
  pricesQueues,
  pricesTopics,
  pricesStorage,
  queueTierLabel,
  sourceLabel,
  storageTierLabel,
  tierLabel,
} from './prices';

/** The first price book, as the backend's migration loads it: functions alone, at AWS's US$ prices times a rate. */
const FIRST: PriceDocument = {
  currency: 'TND',
  source: { kind: 'aws-lambda', usdRate: '3.0080', usdRateDate: '2026-10-14' },
  freeTier: { requests: 1_000_000, gbSeconds: 400_000 },
  prices: {
    requestsPerMillion: '0.6016',
    gbSecond: [
      { upToGbSeconds: 6_000_000_000, price: '0.0000501334336' },
      { upToGbSeconds: 15_000_000_000, price: '0.00004512' },
      { upToGbSeconds: null, price: '0.0000401068672' },
    ],
    provisionedGbSecond: '0.0000125334336',
    provisionedDurationGbSecond: '0.0000292443776',
    minimumBilledMs: 0,
    idleInstanceGbSecond: '0',
    monthlyPlanFee: '0',
  },
};
const QUEUE_TIERS = [
  { upToRequests: 100_000_000_000, price: '1.2032' },
  { upToRequests: 200_000_000_000, price: '0.9024' },
  { upToRequests: null, price: '0.72192' },
];
/** FF's own prices, as the backend's migration makes them: one price for each thing stored, and for a function's time. */
const OWN: PriceDocument = {
  currency: 'TND',
  source: { kind: 'manual' },
  freeTier: { ...FIRST.freeTier, databaseStorageGbMonths: 1, bucketStorageGbMonths: 5, requestsTier1: 2_000, requestsTier2: 20_000, queueRequests: 1_000_000 },
  prices: {
    ...FIRST.prices,
    gbSecond: [{ upToGbSeconds: null, price: '0.00006' }],
    provisionedGbSecond: '0.000015',
    provisionedDurationGbSecond: '0.000035',
    databaseStorageGbMonth: '0.4',
    databaseMonthlyFee: '0',
    bucketStorageGbMonth: [{ upToGbMonths: null, price: '0.4' }],
    requestsTier1PerThousand: '0.01504',
    requestsTier2PerThousand: '0.0012032',
    queueRequestsPerMillion: QUEUE_TIERS,
    topicRequestsPerMillion: '2',
    cacheGbHour: '0.0770048',
    emailRecipientsPerThousand: '0.3008',
    emailAttachmentsGb: '0.36096',
  },
};
const NOW = new Date('2026-10-17T10:15:00Z');

describe('a new price book, from the latest one', () => {
  it('starts on the next whole hour, UTC, at the earliest', () => {
    expect([earliestStart(NOW), earliestStart(new Date('2026-10-17T10:00:00Z'))].map((date) => date.toISOString())).toEqual([
      '2026-10-17T11:00:00.000Z',
      '2026-10-17T11:00:00.000Z',
    ]);
    expect(formFrom(OWN, NOW)).toMatchObject({ day: '2026-10-17', hour: '11' });
  });

  it('gives every price and the free tier back unchanged, the fee per database with them', () => {
    expect(draftDocument(formFrom(OWN, NOW), OWN)).toEqual({ validFrom: '2026-10-17T11:00:00Z', document: OWN });
  });

  it("takes each price, fee and free tier as set, and keeps the tiers' ends", () => {
    const form = formFrom(OWN, NOW);
    const changed = {
      ...form,
      requestsPerMillion: '0.5',
      tiers: ['0.00007'],
      provisionedGbSecond: '0.00002',
      provisionedDurationGbSecond: '0.00004',
      freeRequests: '2000000',
      minimumBilledMs: '100',
      monthlyPlanFee: '5.000',
      storage: {
        ...form.storage,
        databaseStorageGbMonth: '0.5',
        bucketTiers: ['0.45'],
        queueTiers: ['1.5', '1', '0.5'],
        topicRequestsPerMillion: '2.5',
        cacheGbHour: '0.08',
        emailRecipientsPerThousand: '0.3',
        emailAttachmentsGb: '0.4',
        databaseMonthlyFee: '1.500',
        freeDatabaseGbMonths: '2',
        freeQueueRequests: '3000000',
      },
    };

    expect(draftDocument(changed, OWN)).toEqual({
      validFrom: '2026-10-17T11:00:00Z',
      document: {
        currency: 'TND',
        source: { kind: 'manual' },
        freeTier: { ...OWN.freeTier, requests: 2_000_000, databaseStorageGbMonths: 2, queueRequests: 3_000_000 },
        prices: {
          ...OWN.prices,
          requestsPerMillion: '0.5',
          gbSecond: [{ upToGbSeconds: null, price: '0.00007' }],
          provisionedGbSecond: '0.00002',
          provisionedDurationGbSecond: '0.00004',
          minimumBilledMs: 100,
          monthlyPlanFee: '5.000',
          databaseStorageGbMonth: '0.5',
          databaseMonthlyFee: '1.500',
          bucketStorageGbMonth: [{ upToGbMonths: null, price: '0.45' }],
          queueRequestsPerMillion: [
            { upToRequests: 100_000_000_000, price: '1.5' },
            { upToRequests: 200_000_000_000, price: '1' },
            { upToRequests: null, price: '0.5' },
          ],
          topicRequestsPerMillion: '2.5',
          cacheGbHour: '0.08',
          emailRecipientsPerThousand: '0.3',
          emailAttachmentsGb: '0.4',
        },
      },
    });
  });

  it("is of FF's own prices, from one of AWS's too, and adds no price the one before lacks", () => {
    const draft = draftDocument(formFrom(FIRST, NOW), FIRST);

    expect(draft).toEqual({ validFrom: '2026-10-17T11:00:00Z', document: { ...FIRST, source: { kind: 'manual' } } });
    expect([FIRST, OWN].map((book) => [pricesStorage(book), pricesQueues(book), pricesTopics(book), pricesCaches(book), pricesEmail(book)])).toEqual([
      [false, false, false, false, false],
      [true, true, true, true, true],
    ]);
  });

  it('names what is wrong, a tier by where it ends, and builds nothing', () => {
    const form = formFrom(OWN, NOW);

    expect(draftDocument({ ...form, hour: '24', tiers: ['cheap'], freeRequests: '1e6' }, OWN)).toEqual({
      problems: ['Start: choose a day and an hour', 'Duration: must be a decimal number, such as 0.00006', 'Free requests: must be a whole number'],
    });
    const empty = { ...form.storage, bucketTiers: [''], requestsTier2PerThousand: '', queueTiers: ['1.2', '', '0.7'], topicRequestsPerMillion: 'two', cacheGbHour: '', emailAttachmentsGb: '' };
    expect(draftDocument({ ...form, storage: empty }, OWN)).toEqual({
      problems: [
        'Bucket storage: must be a decimal number, such as 0.00006',
        'GET and other requests, per 1,000: must be a decimal number, such as 0.00006',
        'Queue requests, up to 200,000,000,000 requests: must be a decimal number, such as 0.00006',
        'Topic requests, per million: must be a decimal number, such as 0.00006',
        'Cache memory, per GB-hour: must be a decimal number, such as 0.00006',
        'E-mail attachments, per GB: must be a decimal number, such as 0.00006',
      ],
    });
  });
});

describe('a price book, to read', () => {
  it('names each tier by where it ends, and the only one by nothing', () => {
    expect(FIRST.prices.gbSecond.map((_tier, index) => tierLabel(FIRST.prices.gbSecond, index))).toEqual([
      'first 6,000,000,000 GB-s',
      'up to 15,000,000,000 GB-s',
      'past 15,000,000,000 GB-s',
    ]);
    const storage = [
      { upToGbMonths: 51_200, price: '1' },
      { upToGbMonths: null, price: '1' },
    ];
    expect(storage.map((_tier, index) => storageTierLabel(storage, index))).toEqual(['first 51,200 GB-months', 'past 51,200 GB-months']);
    expect(queueTierLabel(QUEUE_TIERS, 2)).toBe('past 200,000,000,000 requests');
    expect(label('Duration', tierLabel(OWN.prices.gbSecond, 0), 'per GB-s')).toBe('Duration, per GB-s');
  });

  it('lists every price it has, in its currency, and none it lacks', () => {
    expect(bookRows(OWN)).toEqual([
      ['Requests, per million', '0.6016'],
      ['Duration, per GB-s', '0.00006'],
      ['Provisioned concurrency (minInstances), per GB-s', '0.000015'],
      ['Duration on provisioned concurrency, per GB-s', '0.000035'],
      ['Free tier, a month', '1,000,000 requests, 400,000 GB-s'],
      ['Minimum billed duration', '0 ms'],
      ['Idle instance time, per GB-s', '0'],
      ['Monthly fee', '0'],
      ['Database storage, per GB-month', '0.4'],
      ['Monthly fee per database', '0'],
      ['Bucket storage, per GB-month', '0.4'],
      ['PUT, COPY, POST and LIST requests, per 1,000', '0.01504'],
      ['GET and other requests, per 1,000', '0.0012032'],
      ['Free tier of databases and buckets, a month', '1 GB-month of databases, 5 of buckets, 2,000 PUT and 20,000 GET requests'],
      ['Queue requests, first 100,000,000,000 requests, per million', '1.2032'],
      ['Queue requests, up to 200,000,000,000 requests, per million', '0.9024'],
      ['Queue requests, past 200,000,000,000 requests, per million', '0.72192'],
      ['Free tier of queues, a month', '1,000,000 requests'],
      ['Topic requests, per million', '2'],
      ['Cache memory, per GB-hour', '0.0770048'],
      ['E-mail, per 1,000 recipients', '0.3008'],
      ['E-mail attachments, per GB', '0.36096'],
    ]);
    expect(bookRows(FIRST)).toHaveLength(10);
  });

  it('says where its prices come from', () => {
    expect([sourceLabel(FIRST), sourceLabel(OWN)]).toEqual(["AWS Lambda's US$ prices × 3.0080 TND per US$ (rate of 2026-10-14)", "FF's own prices"]);
  });
});
