// Price books and usage for tests (not part of the build: tsconfig.build.json excludes test-fixtures.ts).
import { FIRST_PRICE_BOOK } from '../migrations/1792235773406-PriceBooks';
import { withStoragePrices } from '../migrations/1792727200566-DatabaseBilling';
import { withQueuePrices } from '../migrations/1792816013937-QueueBilling';
import { withCachePrices } from '../migrations/1793333328301-CacheMeasures';
import { withEmailPrices } from '../migrations/1793345460517-EmailBilling';
import { withEstimatePrices } from '../migrations/1793486079752-AwsEstimatePrices';
import { withOwnPrices } from '../migrations/1793780000000-OwnPrices';
import { withServerPrices } from '../migrations/1793800000000-ServerPrices';
import { withTopicPrice } from '../migrations/1793940000000-TopicPrice';
import { FunctionUsage, ResourceUsage } from './rating';

/** The last book of AWS's prices in dinars, with every service's SKUs, as the migrations of 2026 made it from the first. */
export const LAST_AWS_BOOK = withEstimatePrices(withEmailPrices(withCachePrices(withQueuePrices(withStoragePrices(FIRST_PRICE_BOOK)))));
/** The book of FF's first own prices, as their migration makes it from that one. */
export const FIRST_OWN_BOOK = withOwnPrices(LAST_AWS_BOOK);
/** The book in which every price is FF's own, as its migration makes it from that one. */
export const OWN_BOOK = withServerPrices(FIRST_OWN_BOOK);
/** The same with topics' price, as its migration adds it. */
export const TOPIC_BOOK = withTopicPrice(OWN_BOOK);

export const GIB = 1_073_741_824n;
/** n calls of `ms` each, at `mb`: their MB-ms. */
export const mbMs = (n: number, ms: number, mb: number) => BigInt(n) * BigInt(ms) * BigInt(mb);
/** A function's usage in a book's part of a month: nothing but the parts given. */
export const usage = (functionId: string, parts: Partial<Omit<FunctionUsage, 'functionId'>>): FunctionUsage => ({
  functionId,
  onDemand: { requests: 0n, mbMs: 0n },
  provisioned: { requests: 0n, mbMs: 0n },
  provisionedMbMs: 0n,
  reservedMbMs: 0n,
  ...parts,
});
/** A database or bucket of `gb` GB through `hours` hours, sampled each hour. */
export const stored = (resourceId: string, gb: number, hours: number, kind: ResourceUsage['kind'] = 'database', requests: { tier1?: bigint; tier2?: bigint } = {}): ResourceUsage => ({
  resourceId,
  kind,
  byteHours: BigInt(gb) * GIB * BigInt(hours),
  hours: BigInt(hours),
  tier1Requests: requests.tier1 ?? 0n,
  tier2Requests: requests.tier2 ?? 0n,
  requests: 0n,
  bytes: 0n,
});
/** A topic asked `requests` requests, counted as a queue's are. */
export const told = (resourceId: string, requests: bigint): ResourceUsage => ({ ...queued(resourceId, requests), kind: 'topic' });
/** A queue asked `requests` requests, as SQS bills them. */
export const queued = (resourceId: string, requests: bigint): ResourceUsage => ({ resourceId, kind: 'queue', byteHours: 0n, hours: 0n, tier1Requests: 0n, tier2Requests: 0n, requests, bytes: 0n });
/** A cache of `mb` MB through `hours` hours, sampled each hour: its memory, the plan's, whatever its keys use. */
export const cached = (resourceId: string, mb: number, hours: number): ResourceUsage => ({
  resourceId,
  kind: 'cache',
  byteHours: BigInt(mb) * 1_048_576n * BigInt(hours),
  hours: BigInt(hours),
  tier1Requests: 0n,
  tier2Requests: 0n,
  requests: 0n,
  bytes: 0n,
});
/** A domain's mail: its recipients, and its attachments' bytes, each recipient's copy. */
export const mailed = (resourceId: string, recipients: bigint, bytes = 0n): ResourceUsage => ({
  resourceId,
  kind: 'email',
  byteHours: 0n,
  hours: 0n,
  tier1Requests: 0n,
  tier2Requests: 0n,
  requests: recipients,
  bytes,
});
