import { z } from 'zod';
import { Decimal } from './decimal';

/** A price or an amount: a decimal number written as a string, never a float (§4). */
const decimal = z.string().regex(/^\d+(\.\d+)?$/, 'must be a decimal number written as a string, such as "0.0000166667"');
const count = z.number().int().min(0);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a day, such as 2026-10-14');
/**
 * A price in tiers by the account's use in the month, each tier to where it ends (`end`, in the SKU's unit): they go
 * up, and the last has no end. Functions' duration, buckets' storage and queues' requests are priced so, in one tier or
 * several.
 */
function tiers<End extends string>(end: End) {
  const tier = z.strictObject({ [end]: z.number().int().positive().nullable(), price: decimal } as Record<End, z.ZodNullable<z.ZodNumber>> & { price: typeof decimal });
  return z
    .array(tier)
    .min(1)
    .refine(
      (list) => {
        const ends = list.map((item) => (item as unknown as Record<End, number | null>)[end]);
        return ends.every((upTo, index) => {
          const before = index === 0 ? null : ends[index - 1];
          return index === ends.length - 1 ? upTo === null : upTo !== null && (before === null || upTo > before);
        });
      },
      { message: `must go up, tier by tier, and the last tier has no end (${end} null)` },
    );
}

/**
 * A price book's document: the functions' prices, in the book's currency,
 * required; the duration tiers go up, and the last has no end. A minimum
 * billed duration, idle instance time and a monthly fee are zero to bill for
 * none. Customers' databases' and buckets' SKUs (ADR 0008, ADR 0009), their
 * queues' (ADR 0010), their topics' (ADR 0021), their caches' (ADR 0013),
 * their mail's (ADR 0012), and their free tier, came later: optional, so that
 * every book from before still reads, pricing them at 0.
 */
export const priceDocumentSchema = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/, 'must be a currency code, such as TND'),
  /** Where the prices come from: "manual", FF's own; for the books of AWS's, the list read, its US$ prices, and the rate used. */
  source: z.looseObject({
    kind: z.string().min(1),
    readOn: day.optional(),
    usdRate: decimal.optional(),
    usdRateDate: day.optional(),
  }),
  /** Per account and month: functions without provisioned concurrency (D8); databases' and buckets' GB-months, S3's requests, SQS's. */
  freeTier: z.strictObject({
    requests: count,
    gbSeconds: count,
    databaseStorageGbMonths: count.optional(),
    bucketStorageGbMonths: count.optional(),
    requestsTier1: count.optional(),
    requestsTier2: count.optional(),
    queueRequests: count.optional(),
  }),
  prices: z.strictObject({
    requestsPerMillion: decimal,
    /** On-demand duration, by the account's GB-seconds so far in the month. */
    gbSecond: tiers('upToGbSeconds'),
    /** Per GB-s of minInstances held, from the minute samples (P-21). */
    provisionedGbSecond: decimal,
    /** Per GB-s of calls that ran with minInstances above zero. */
    provisionedDurationGbSecond: decimal,
    /** D8's knob: no call is billed less than this, in ms. */
    minimumBilledMs: count,
    /** D8's knob: per GB-s of ready instances, above minInstances, that no call used. */
    idleInstanceGbSecond: decimal,
    /** D8's knob: each account, each month. */
    monthlyPlanFee: decimal,
    /** A database's storage per GB-month, as RDS for PostgreSQL's gp3 storage, Single-AZ. */
    databaseStorageGbMonth: decimal.optional(),
    /** Each database, each month, prorated by the hours it existed: 0 while its storage pays for it. */
    databaseMonthlyFee: decimal.optional(),
    /** Buckets' storage per GB-month, as S3 Standard's, in tiers by the account's GB-months in the month. */
    bucketStorageGbMonth: tiers('upToGbMonths').optional(),
    /** S3's requests, per 1,000: its first class (PUT, COPY, POST, LIST) and its second (GET and the others). */
    requestsTier1PerThousand: decimal.optional(),
    requestsTier2PerThousand: decimal.optional(),
    /** SQS's standard queues' requests, per million, each 64 KB of a request's messages one, in tiers by the account's requests in the month. */
    queueRequestsPerMillion: tiers('upToRequests').optional(),
    /** Topics' requests, per million, each 64 KB of a request's messages one: one price, whatever the month's use. */
    topicRequestsPerMillion: decimal.optional(),
    /** A cache's memory, per GB-hour of it, as ElastiCache for Valkey's smallest node prices its memory by the hour. */
    cacheGbHour: decimal.optional(),
    /** SES's outbound mail, per 1,000 recipients of a message, and per GB of its attachments, each recipient's copy. */
    emailRecipientsPerThousand: decimal.optional(),
    emailAttachmentsGb: decimal.optional(),
  }),
});

export type PriceDocument = z.infer<typeof priceDocumentSchema>;

/** A tier of a price, to where it ends in the SKU's unit (null: no end), at a price per unit. */
export interface PriceTier {
  upTo: Decimal | null;
  price: Decimal;
}

/** A book's prices, read once into exact decimals for rating. */
export interface BookPrices {
  id: string;
  validFrom: Date;
  freeRequests: Decimal;
  freeGbSeconds: Decimal;
  perRequest: Decimal;
  gbSecondTiers: PriceTier[];
  provisionedGbSecond: Decimal;
  provisionedDurationGbSecond: Decimal;
  minimumBilledMs: number;
  idleInstanceGbSecond: Decimal;
  monthlyPlanFee: Decimal;
  /** Customers' databases, buckets and queues (ADR 0008, ADR 0009, ADR 0010): 0, and no free tier, in a book without them. */
  databaseStorageGbMonth: Decimal;
  databaseMonthlyFee: Decimal;
  bucketStorageTiers: PriceTier[];
  perTier1Request: Decimal;
  perTier2Request: Decimal;
  freeDatabaseGbMonths: Decimal;
  freeBucketGbMonths: Decimal;
  freeTier1Requests: Decimal;
  freeTier2Requests: Decimal;
  /** SQS's requests, each tier's price per request. */
  queueRequestTiers: PriceTier[];
  freeQueueRequests: Decimal;
  /** A topic's request (ADR 0021): 0 in a book without it. */
  perTopicRequest: Decimal;
  /** A cache's memory, per GB-hour (ADR 0013): 0 in a book without it. */
  cacheGbHour: Decimal;
  /** Mail (ADR 0012), each recipient of a message, and each GB of its attachments sent: 0 in a book without them. */
  perEmailRecipient: Decimal;
  emailAttachmentsGb: Decimal;
}

/** A book as the rater uses it. A document that doesn't fit stops the rating, naming the book and the problems. */
export function bookPrices(book: { id: string; validFrom: Date; prices: unknown }): BookPrices {
  const parsed = priceDocumentSchema.safeParse(book.prices);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new Error(`The price book ${book.id} is invalid: ${problems}`);
  }
  const { prices, freeTier } = parsed.data;
  return {
    id: book.id,
    validFrom: book.validFrom,
    freeRequests: Decimal.of(freeTier.requests),
    freeGbSeconds: Decimal.of(freeTier.gbSeconds),
    perRequest: Decimal.parse(prices.requestsPerMillion).times(PER_MILLION),
    gbSecondTiers: readTiers(prices.gbSecond.map((tier) => ({ upTo: tier.upToGbSeconds, price: tier.price }))),
    provisionedGbSecond: Decimal.parse(prices.provisionedGbSecond),
    provisionedDurationGbSecond: Decimal.parse(prices.provisionedDurationGbSecond),
    minimumBilledMs: prices.minimumBilledMs,
    idleInstanceGbSecond: Decimal.parse(prices.idleInstanceGbSecond),
    monthlyPlanFee: Decimal.parse(prices.monthlyPlanFee),
    databaseStorageGbMonth: Decimal.parse(prices.databaseStorageGbMonth ?? '0'),
    databaseMonthlyFee: Decimal.parse(prices.databaseMonthlyFee ?? '0'),
    bucketStorageTiers: readTiers((prices.bucketStorageGbMonth ?? [{ upToGbMonths: null, price: '0' }]).map((tier) => ({ upTo: tier.upToGbMonths, price: tier.price }))),
    perTier1Request: Decimal.parse(prices.requestsTier1PerThousand ?? '0').times(PER_THOUSAND),
    perTier2Request: Decimal.parse(prices.requestsTier2PerThousand ?? '0').times(PER_THOUSAND),
    freeDatabaseGbMonths: Decimal.of(freeTier.databaseStorageGbMonths ?? 0),
    freeBucketGbMonths: Decimal.of(freeTier.bucketStorageGbMonths ?? 0),
    freeTier1Requests: Decimal.of(freeTier.requestsTier1 ?? 0),
    freeTier2Requests: Decimal.of(freeTier.requestsTier2 ?? 0),
    queueRequestTiers: readTiers((prices.queueRequestsPerMillion ?? [{ upToRequests: null, price: '0' }]).map((tier) => ({ upTo: tier.upToRequests, price: tier.price })), PER_MILLION),
    freeQueueRequests: Decimal.of(freeTier.queueRequests ?? 0),
    perTopicRequest: Decimal.parse(prices.topicRequestsPerMillion ?? '0').times(PER_MILLION),
    cacheGbHour: Decimal.parse(prices.cacheGbHour ?? '0'),
    perEmailRecipient: Decimal.parse(prices.emailRecipientsPerThousand ?? '0').times(PER_THOUSAND),
    emailAttachmentsGb: Decimal.parse(prices.emailAttachmentsGb ?? '0'),
  };
}

/** A document's tiers in exact decimals, each price times `per` where the SKU is priced per thousand or per million of its unit. */
export function readTiers(tiers: Array<{ upTo: number | null; price: string }>, per?: Decimal): PriceTier[] {
  return tiers.map((tier) => ({ upTo: tier.upTo === null ? null : Decimal.of(tier.upTo), price: per ? Decimal.parse(tier.price).times(per) : Decimal.parse(tier.price) }));
}

const PER_THOUSAND = Decimal.ratio(1n, 1000n);
const PER_MILLION = Decimal.ratio(1n, 1_000_000n);

/** What a book without databases', buckets', queues', topics', caches' and mail's SKUs prices them at: nothing, and no free tier. */
export const NO_RESOURCE_PRICES: Pick<
  BookPrices,
  | 'databaseStorageGbMonth'
  | 'databaseMonthlyFee'
  | 'bucketStorageTiers'
  | 'perTier1Request'
  | 'perTier2Request'
  | 'freeDatabaseGbMonths'
  | 'freeBucketGbMonths'
  | 'freeTier1Requests'
  | 'freeTier2Requests'
  | 'queueRequestTiers'
  | 'freeQueueRequests'
  | 'perTopicRequest'
  | 'cacheGbHour'
  | 'perEmailRecipient'
  | 'emailAttachmentsGb'
> = {
  databaseStorageGbMonth: Decimal.ZERO,
  databaseMonthlyFee: Decimal.ZERO,
  bucketStorageTiers: [{ upTo: null, price: Decimal.ZERO }],
  perTier1Request: Decimal.ZERO,
  perTier2Request: Decimal.ZERO,
  freeDatabaseGbMonths: Decimal.ZERO,
  freeBucketGbMonths: Decimal.ZERO,
  freeTier1Requests: Decimal.ZERO,
  freeTier2Requests: Decimal.ZERO,
  queueRequestTiers: [{ upTo: null, price: Decimal.ZERO }],
  freeQueueRequests: Decimal.ZERO,
  perTopicRequest: Decimal.ZERO,
  cacheGbHour: Decimal.ZERO,
  perEmailRecipient: Decimal.ZERO,
  emailAttachmentsGb: Decimal.ZERO,
};

/**
 * AWS's US$ prices, as a book that says it comes from them records them: RDS's, S3's, SQS's, ElastiCache's and SES's
 * too, in a book that prices databases, buckets, queues, caches and mail. The books of 2026 also record what AWS bills
 * that FF doesn't, which nothing reads any more: let through, so that such a book still fits.
 */
const usdPricesSchema = z.looseObject({
  requestsPerMillion: decimal,
  gbSecond: tiers('upToGbSeconds'),
  provisionedGbSecond: decimal,
  provisionedDurationGbSecond: decimal,
  databaseStorageGbMonth: decimal.optional(),
  bucketStorageGbMonth: tiers('upToGbMonths').optional(),
  requestsTier1PerThousand: decimal.optional(),
  requestsTier2PerThousand: decimal.optional(),
  queueRequestsPerMillion: tiers('upToRequests').optional(),
  cacheGbHour: decimal.optional(),
  emailRecipientsPerThousand: decimal.optional(),
  emailAttachmentsGb: decimal.optional(),
});

/** The source of a book of AWS's prices: its US$ prices and the rate used. */
const awsSourceSchema = z.looseObject({ usdPrices: usdPricesSchema, usdRate: decimal });

/**
 * Why a book that says its prices are AWS's US$ prices times a rate
 * (source.kind "aws-lambda") isn't exactly that, SKU by SKU; none for a book
 * that says nothing of the kind. The knobs and the free tier are FF's own.
 */
export function awsPriceProblems(document: PriceDocument): string[] {
  if (document.source.kind !== 'aws-lambda') return [];
  if (document.source.usdPrices === undefined || document.source.usdRate === undefined) return ['source: an aws-lambda book records usdPrices and usdRate'];
  const parsed = awsSourceSchema.safeParse(document.source);
  if (!parsed.success) return parsed.error.issues.map((issue) => `source.${issue.path.join('.')}: ${issue.message}`);
  const { usdPrices: usd } = parsed.data;
  const rate = Decimal.parse(parsed.data.usdRate);
  const problems: string[] = [];
  const expect = (sku: string, price: string, usdPrice: string) => {
    const expected = Decimal.parse(usdPrice).times(rate);
    if (Decimal.parse(price).compare(expected) !== 0) problems.push(`prices.${sku}: must be ${usdPrice} × ${parsed.data.usdRate} = ${expected.toString()}`);
  };
  /** Tiers priced at AWS's: the same tiers, each at its US$ price times the rate; or neither, for an optional SKU. */
  const expectTiers = <T extends { price: string }>(sku: string, given: T[] | undefined, usdTiers: T[] | undefined, end: (tier: T) => number | null) => {
    if (given && usdTiers) {
      if (usdTiers.length !== given.length || usdTiers.some((tier, index) => end(tier) !== end(given[index]))) problems.push(`prices.${sku}: must have the tiers of source.usdPrices.${sku}`);
      else usdTiers.forEach((tier, index) => expect(`${sku}.${index}.price`, given[index].price, tier.price));
    } else if (given || usdTiers) {
      problems.push(`prices.${sku}: must be in both prices and source.usdPrices, or in neither`);
    }
  };
  const { prices } = document;
  expect('requestsPerMillion', prices.requestsPerMillion, usd.requestsPerMillion);
  expectTiers('gbSecond', prices.gbSecond, usd.gbSecond, (tier) => tier.upToGbSeconds);
  expect('provisionedGbSecond', prices.provisionedGbSecond, usd.provisionedGbSecond);
  expect('provisionedDurationGbSecond', prices.provisionedDurationGbSecond, usd.provisionedDurationGbSecond);
  // RDS's, S3's, SQS's, ElastiCache's and SES's, when the book records AWS's: each its US$ price times the rate, and none without the other.
  for (const sku of ['databaseStorageGbMonth', 'requestsTier1PerThousand', 'requestsTier2PerThousand', 'cacheGbHour', 'emailRecipientsPerThousand', 'emailAttachmentsGb'] as const) {
    const price = prices[sku];
    const usdPrice = usd[sku];
    if (price !== undefined && usdPrice !== undefined) expect(sku, price, usdPrice);
    else if (price !== undefined || usdPrice !== undefined) problems.push(`prices.${sku}: must be in both prices and source.usdPrices, or in neither`);
  }
  expectTiers('bucketStorageGbMonth', prices.bucketStorageGbMonth, usd.bucketStorageGbMonth, (tier) => tier.upToGbMonths);
  expectTiers('queueRequestsPerMillion', prices.queueRequestsPerMillion, usd.queueRequestsPerMillion, (tier) => tier.upToRequests);
  return problems;
}

/** A book's problems, each "path: why": the schema's, then AWS's prices. Empty when it fits. */
export function priceDocumentProblems(value: unknown): string[] {
  const parsed = priceDocumentSchema.safeParse(value);
  if (!parsed.success) return parsed.error.issues.map((issue) => `${issue.path.join('.') || 'document'}: ${issue.message}`);
  return awsPriceProblems(parsed.data);
}

/** Customers' databases', buckets', queues', topics', caches' and mail's SKUs and free tiers, which a book may lack, pricing them at nothing. */
const STORAGE_PRICES = [
  'databaseStorageGbMonth',
  'databaseMonthlyFee',
  'bucketStorageGbMonth',
  'requestsTier1PerThousand',
  'requestsTier2PerThousand',
  'queueRequestsPerMillion',
  'topicRequestsPerMillion',
  'cacheGbHour',
  'emailRecipientsPerThousand',
  'emailAttachmentsGb',
] as const;
const STORAGE_FREE_TIER = ['databaseStorageGbMonths', 'bucketStorageGbMonths', 'requestsTier1', 'requestsTier2', 'queueRequests'] as const;

/**
 * Those of the book before that a new one leaves out, by their paths: a book
 * that follows one with them must have them too, its free tier included, or
 * customers' databases, buckets, queues, topics, caches and mail would be priced at
 * nothing from it on, which no operator means by leaving a field out.
 */
export function keysLeftOut(before: PriceDocument, after: PriceDocument): string[] {
  return [
    ...STORAGE_PRICES.filter((key) => before.prices[key] !== undefined && after.prices[key] === undefined).map((key) => `prices.${key}`),
    ...STORAGE_FREE_TIER.filter((key) => before.freeTier[key] !== undefined && after.freeTier[key] === undefined).map((key) => `freeTier.${key}`),
  ];
}
