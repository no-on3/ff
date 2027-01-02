/**
 * Price books, as the admin routes give them: what a function costs, and customers' databases, buckets, queues, topics,
 * caches and mail in the books that have them, in the book's currency. contract.test.ts checks the SKUs against the backend's
 * priceDocumentSchema.
 */
export type BookStatus = 'past' | 'active' | 'scheduled';

export interface PriceTier {
  upToGbSeconds: number | null;
  price: string;
}

/** The buckets' storage tiers, by the account's GB-months in the month. */
export interface StorageTier {
  upToGbMonths: number | null;
  price: string;
}

/** The queues' request tiers, by the account's requests in the month: a price per million. */
export interface QueueTier {
  upToRequests: number | null;
  price: string;
}

/**
 * The SKUs of customers' databases, buckets, queues, topics, caches and mail: what a database and a bucket store, a
 * bucket's two classes of request, the queues' requests, the topics', a cache's memory by the GB-hour, and mail's
 * recipients and attachments.
 */
export interface StoragePrices {
  databaseStorageGbMonth?: string;
  bucketStorageGbMonth?: StorageTier[];
  requestsTier1PerThousand?: string;
  requestsTier2PerThousand?: string;
  queueRequestsPerMillion?: QueueTier[];
  topicRequestsPerMillion?: string;
  cacheGbHour?: string;
  emailRecipientsPerThousand?: string;
  emailAttachmentsGb?: string;
}

/** The functions' SKUs. */
export interface FunctionPrices {
  requestsPerMillion: string;
  gbSecond: PriceTier[];
  provisionedGbSecond: string;
  provisionedDurationGbSecond: string;
}

export interface PriceDocument {
  currency: string;
  /** Where the prices come from: "manual", as an operator set them, or, for the books of 2026, AWS's US$ prices times a rate. */
  source: { kind: string; usdRate?: string; usdRateDate?: string; [more: string]: unknown };
  freeTier: {
    requests: number;
    gbSeconds: number;
    databaseStorageGbMonths?: number;
    bucketStorageGbMonths?: number;
    requestsTier1?: number;
    requestsTier2?: number;
    queueRequests?: number;
  };
  prices: FunctionPrices & StoragePrices & { minimumBilledMs: number; idleInstanceGbSecond: string; monthlyPlanFee: string; databaseMonthlyFee?: string };
}

export interface PriceBook {
  id: string;
  currency: string;
  validFrom: string;
  status: BookStatus;
  createdBy: string;
  createdAt: string;
  document: PriceDocument;
}

/** Last month at a draft (P-73), next to the books valid then and what the hourly rating charged (P-32): null before it rated the month. */
export interface PriceBookPreview {
  month: string;
  currency: string;
  accounts: Array<{ accountId: string; name: string; current: string | null; charged: string | null; draft: string }>;
  totals: { current: string; charged: string | null; draft: string };
}

/** The SKUs of a book's prices, in the order a page shows them. */
export const SKUS = [
  'requestsPerMillion',
  'gbSecond',
  'provisionedGbSecond',
  'provisionedDurationGbSecond',
  'minimumBilledMs',
  'idleInstanceGbSecond',
  'monthlyPlanFee',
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

export const STATUS_LABELS: Record<BookStatus, string> = { past: 'Past', active: 'Active', scheduled: 'Scheduled' };

const DECIMAL = /^\d+(\.\d+)?$/;
export const isDecimal = (text: string): boolean => DECIMAL.test(text);

/** The first whole hour, UTC, a new book may start at: the next one (P-73). */
export function earliestStart(now: Date): Date {
  const hour = 3_600_000;
  return new Date((Math.floor(now.getTime() / hour) + 1) * hour);
}

/** What the form for a new book holds, as text. */
export interface DraftForm {
  /** The start: a UTC day, and an hour of it. */
  day: string;
  hour: string;
  requestsPerMillion: string;
  tiers: string[];
  provisionedGbSecond: string;
  provisionedDurationGbSecond: string;
  freeRequests: string;
  freeGbSeconds: string;
  minimumBilledMs: string;
  idleInstanceGbSecond: string;
  monthlyPlanFee: string;
  /** Customers' databases', buckets', queues', topics', caches' and mail's prices and free tier, as text; only those the book drafted from has are used. */
  storage: StorageForm;
}

export interface StorageForm {
  databaseStorageGbMonth: string;
  bucketTiers: string[];
  requestsTier1PerThousand: string;
  requestsTier2PerThousand: string;
  queueTiers: string[];
  topicRequestsPerMillion: string;
  cacheGbHour: string;
  emailRecipientsPerThousand: string;
  emailAttachmentsGb: string;
  databaseMonthlyFee: string;
  freeDatabaseGbMonths: string;
  freeBucketGbMonths: string;
  freeRequestsTier1: string;
  freeRequestsTier2: string;
  freeQueueRequests: string;
}

/** Whether a book prices customers' databases and buckets: the page shows those SKUs, and a book drafted from it has them too. */
export const pricesStorage = (book: PriceDocument): boolean => book.prices.databaseStorageGbMonth !== undefined;

/** Whether a book prices customers' queues: the page shows the SKU, and a book drafted from it has it too. */
export const pricesQueues = (book: PriceDocument): boolean => book.prices.queueRequestsPerMillion !== undefined;

/** Whether a book prices customers' topics: the page shows the SKU, and a book drafted from it has it too. */
export const pricesTopics = (book: PriceDocument): boolean => book.prices.topicRequestsPerMillion !== undefined;

/** Whether a book prices customers' caches: the page shows the SKU, and a book drafted from it has it too. */
export const pricesCaches = (book: PriceDocument): boolean => book.prices.cacheGbHour !== undefined;

/** Whether a book prices customers' mail: the page shows its SKUs, and a book drafted from it has them too. */
export const pricesEmail = (book: PriceDocument): boolean => book.prices.emailRecipientsPerThousand !== undefined;

/** A form that starts from a book, the latest one: its prices, and the next hour. */
export function formFrom(book: PriceDocument, now: Date): DraftForm {
  const start = earliestStart(now).toISOString();
  const prices = book.prices;
  return {
    day: start.slice(0, 10),
    hour: String(Number(start.slice(11, 13))),
    requestsPerMillion: prices.requestsPerMillion,
    tiers: prices.gbSecond.map((tier) => tier.price),
    provisionedGbSecond: prices.provisionedGbSecond,
    provisionedDurationGbSecond: prices.provisionedDurationGbSecond,
    freeRequests: String(book.freeTier.requests),
    freeGbSeconds: String(book.freeTier.gbSeconds),
    minimumBilledMs: String(prices.minimumBilledMs),
    idleInstanceGbSecond: prices.idleInstanceGbSecond,
    monthlyPlanFee: prices.monthlyPlanFee,
    storage: {
      databaseStorageGbMonth: prices.databaseStorageGbMonth ?? '',
      bucketTiers: (prices.bucketStorageGbMonth ?? []).map((tier) => tier.price),
      requestsTier1PerThousand: prices.requestsTier1PerThousand ?? '',
      requestsTier2PerThousand: prices.requestsTier2PerThousand ?? '',
      queueTiers: (prices.queueRequestsPerMillion ?? []).map((tier) => tier.price),
      topicRequestsPerMillion: prices.topicRequestsPerMillion ?? '',
      cacheGbHour: prices.cacheGbHour ?? '',
      emailRecipientsPerThousand: prices.emailRecipientsPerThousand ?? '',
      emailAttachmentsGb: prices.emailAttachmentsGb ?? '',
      databaseMonthlyFee: prices.databaseMonthlyFee ?? '',
      freeDatabaseGbMonths: String(book.freeTier.databaseStorageGbMonths ?? ''),
      freeBucketGbMonths: String(book.freeTier.bucketStorageGbMonths ?? ''),
      freeRequestsTier1: String(book.freeTier.requestsTier1 ?? ''),
      freeRequestsTier2: String(book.freeTier.requestsTier2 ?? ''),
      freeQueueRequests: String(book.freeTier.queueRequests ?? ''),
    },
  };
}

/**
 * The book a form describes, on the base book's tiers and currency, or what
 * is wrong with it, each named. Customers' databases', buckets', queues',
 * topics', caches' and mail's SKUs and free tier are those the base book has, each as
 * the form sets it: a book without them would price them at nothing, which
 * the API refuses after a book that has them.
 */
export function draftDocument(form: DraftForm, base: PriceDocument): { document: PriceDocument; validFrom: string } | { problems: string[] } {
  const problems: string[] = [];
  const decimal = (name: string, text: string) => {
    if (!isDecimal(text.trim())) problems.push(`${name}: must be a decimal number, such as 0.00006`);
    return text.trim();
  };
  const whole = (name: string, text: string) => {
    if (!/^\d+$/.test(text.trim())) problems.push(`${name}: must be a whole number`);
    return Number(text.trim());
  };
  const hour = Number(form.hour);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.day) || !Number.isInteger(hour) || hour < 0 || hour > 23) problems.push('Start: choose a day and an hour');
  const validFrom = `${form.day}T${String(hour).padStart(2, '0')}:00:00Z`;

  const given = form.storage;
  const had = base.prices;
  const prices: FunctionPrices & StoragePrices = {
    requestsPerMillion: decimal('Requests', form.requestsPerMillion),
    gbSecond: had.gbSecond.map((tier, index) => ({ upToGbSeconds: tier.upToGbSeconds, price: decimal(label('Duration', tierLabel(had.gbSecond, index)), form.tiers[index] ?? '') })),
    provisionedGbSecond: decimal('Provisioned concurrency', form.provisionedGbSecond),
    provisionedDurationGbSecond: decimal('Duration on provisioned concurrency', form.provisionedDurationGbSecond),
    ...(had.databaseStorageGbMonth !== undefined && { databaseStorageGbMonth: decimal('Database storage, per GB-month', given.databaseStorageGbMonth) }),
    ...(had.bucketStorageGbMonth && {
      bucketStorageGbMonth: had.bucketStorageGbMonth.map((tier, index, all) => ({
        upToGbMonths: tier.upToGbMonths,
        price: decimal(label('Bucket storage', storageTierLabel(all, index)), given.bucketTiers[index] ?? ''),
      })),
    }),
    ...(had.requestsTier1PerThousand !== undefined && { requestsTier1PerThousand: decimal('PUT, COPY, POST and LIST requests, per 1,000', given.requestsTier1PerThousand) }),
    ...(had.requestsTier2PerThousand !== undefined && { requestsTier2PerThousand: decimal('GET and other requests, per 1,000', given.requestsTier2PerThousand) }),
    ...(had.queueRequestsPerMillion && {
      queueRequestsPerMillion: had.queueRequestsPerMillion.map((tier, index, all) => ({
        upToRequests: tier.upToRequests,
        price: decimal(label('Queue requests', queueTierLabel(all, index)), given.queueTiers[index] ?? ''),
      })),
    }),
    ...(had.topicRequestsPerMillion !== undefined && { topicRequestsPerMillion: decimal('Topic requests, per million', given.topicRequestsPerMillion) }),
    ...(had.cacheGbHour !== undefined && { cacheGbHour: decimal('Cache memory, per GB-hour', given.cacheGbHour) }),
    ...(had.emailRecipientsPerThousand !== undefined && {
      emailRecipientsPerThousand: decimal('E-mail, per 1,000 recipients', given.emailRecipientsPerThousand),
      emailAttachmentsGb: decimal('E-mail attachments, per GB', given.emailAttachmentsGb),
    }),
  };
  const baseFree = base.freeTier;
  const freeTier = {
    requests: whole('Free requests', form.freeRequests),
    gbSeconds: whole('Free GB-s', form.freeGbSeconds),
    ...(baseFree.databaseStorageGbMonths !== undefined && { databaseStorageGbMonths: whole('Free database GB-months', form.storage.freeDatabaseGbMonths) }),
    ...(baseFree.bucketStorageGbMonths !== undefined && { bucketStorageGbMonths: whole('Free bucket GB-months', form.storage.freeBucketGbMonths) }),
    ...(baseFree.requestsTier1 !== undefined && { requestsTier1: whole('Free PUT, COPY, POST and LIST requests', form.storage.freeRequestsTier1) }),
    ...(baseFree.requestsTier2 !== undefined && { requestsTier2: whole('Free GET and other requests', form.storage.freeRequestsTier2) }),
    ...(baseFree.queueRequests !== undefined && { queueRequests: whole('Free queue requests', form.storage.freeQueueRequests) }),
  };
  const knobs = {
    minimumBilledMs: whole('Minimum billed duration', form.minimumBilledMs),
    idleInstanceGbSecond: decimal('Idle instance time', form.idleInstanceGbSecond),
    monthlyPlanFee: decimal('Monthly fee', form.monthlyPlanFee),
    ...(base.prices.databaseMonthlyFee !== undefined && { databaseMonthlyFee: decimal('Monthly fee per database', form.storage.databaseMonthlyFee) }),
  };
  if (problems.length) return { problems };
  return { validFrom, document: { currency: base.currency, source: { kind: 'manual' }, freeTier, prices: { ...prices, ...knobs } } };
}

/** A price's name: what it is for, its tier where it has more than one, and per what. */
export const label = (...parts: string[]): string => parts.filter(Boolean).join(', ');

/** A tier's name, from where it ends, in its unit: "first 6,000,000,000 GB-s", "up to 15,000,000,000 GB-s", "past 15,000,000,000 GB-s"; none for the only one. */
function tierName(ends: Array<number | null>, index: number, unit: string): string {
  if (ends.length === 1) return '';
  const end = ends[index];
  if (end !== null) return index === 0 ? `first ${end.toLocaleString('en-US')} ${unit}` : `up to ${end.toLocaleString('en-US')} ${unit}`;
  return `past ${(ends[index - 1] ?? 0).toLocaleString('en-US')} ${unit}`;
}

/** A duration tier's name: "first 6,000,000,000 GB-s", "past 15,000,000,000 GB-s". */
export const tierLabel = (tiers: PriceTier[], index: number): string => tierName(tiers.map((tier) => tier.upToGbSeconds), index, 'GB-s');

/** A bucket storage tier's name: "first 51,200 GB-months", "past 512,000 GB-months". */
export const storageTierLabel = (tiers: StorageTier[], index: number): string => tierName(tiers.map((tier) => tier.upToGbMonths), index, 'GB-months');

/** A queue request tier's name: "first 100,000,000,000 requests", "past 200,000,000,000 requests". */
export const queueTierLabel = (tiers: QueueTier[], index: number): string => tierName(tiers.map((tier) => tier.upToRequests), index, 'requests');

/** A book's SKUs as its page lists them: each one's label, and its price in the book's currency. */
export function bookRows(document: PriceDocument): Array<[string, string]> {
  const { prices, freeTier } = document;
  const rows: Array<[string, string]> = [
    ['Requests, per million', prices.requestsPerMillion],
    ...prices.gbSecond.map((tier, index): [string, string] => [label('Duration', tierLabel(prices.gbSecond, index), 'per GB-s'), tier.price]),
    ['Provisioned concurrency (minInstances), per GB-s', prices.provisionedGbSecond],
    ['Duration on provisioned concurrency, per GB-s', prices.provisionedDurationGbSecond],
    ['Free tier, a month', `${freeTier.requests.toLocaleString('en-US')} requests, ${freeTier.gbSeconds.toLocaleString('en-US')} GB-s`],
    ['Minimum billed duration', `${prices.minimumBilledMs} ms`],
    ['Idle instance time, per GB-s', prices.idleInstanceGbSecond],
    ['Monthly fee', prices.monthlyPlanFee],
  ];
  // Customers' databases and buckets, in a book that has them.
  if (prices.databaseStorageGbMonth !== undefined) rows.push(['Database storage, per GB-month', prices.databaseStorageGbMonth]);
  if (prices.databaseMonthlyFee !== undefined) rows.push(['Monthly fee per database', prices.databaseMonthlyFee]);
  const bucketTiers = prices.bucketStorageGbMonth ?? [];
  rows.push(...bucketTiers.map((tier, index): [string, string] => [label('Bucket storage', storageTierLabel(bucketTiers, index), 'per GB-month'), tier.price]));
  if (prices.requestsTier1PerThousand !== undefined) rows.push(['PUT, COPY, POST and LIST requests, per 1,000', prices.requestsTier1PerThousand]);
  if (prices.requestsTier2PerThousand !== undefined) rows.push(['GET and other requests, per 1,000', prices.requestsTier2PerThousand]);
  if (freeTier.databaseStorageGbMonths !== undefined) {
    rows.push([
      'Free tier of databases and buckets, a month',
      `${freeTier.databaseStorageGbMonths} GB-month of databases, ${freeTier.bucketStorageGbMonths ?? 0} of buckets, ${(freeTier.requestsTier1 ?? 0).toLocaleString('en-US')} PUT and ${(freeTier.requestsTier2 ?? 0).toLocaleString('en-US')} GET requests`,
    ]);
  }
  // Their queues, topics, caches and mail, in a book that has them.
  const queueTiers = prices.queueRequestsPerMillion ?? [];
  rows.push(...queueTiers.map((tier, index): [string, string] => [label('Queue requests', queueTierLabel(queueTiers, index), 'per million'), tier.price]));
  if (freeTier.queueRequests !== undefined) rows.push(['Free tier of queues, a month', `${freeTier.queueRequests.toLocaleString('en-US')} requests`]);
  if (prices.topicRequestsPerMillion !== undefined) rows.push(['Topic requests, per million', prices.topicRequestsPerMillion]);
  if (prices.cacheGbHour !== undefined) rows.push(['Cache memory, per GB-hour', prices.cacheGbHour]);
  if (prices.emailRecipientsPerThousand !== undefined) rows.push(['E-mail, per 1,000 recipients', prices.emailRecipientsPerThousand]);
  if (prices.emailAttachmentsGb !== undefined) rows.push(['E-mail attachments, per GB', prices.emailAttachmentsGb]);
  return rows;
}

/** Where a book's prices come from, to read. */
export function sourceLabel(document: PriceDocument): string {
  const { source } = document;
  if (source.kind === 'aws-lambda' && source.usdRate) {
    return `AWS Lambda's US$ prices × ${source.usdRate} ${document.currency} per US$${source.usdRateDate ? ` (rate of ${source.usdRateDate})` : ''}`;
  }
  return source.kind === 'manual' ? "FF's own prices" : source.kind;
}
