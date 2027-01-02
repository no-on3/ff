import { Decimal } from '../billing/decimal';
import { AccountEstimate } from '../billing/pricing.service';
import { MonthlyUsageView, ResourceMonths, UsageEstimateView, UsageMonth } from './usage.dto';

const NO_CALLS = { requests: 0, billedMs: 0, gbSeconds: '0', throttled: 0, platformErrors: 0, lost: 0 };

/** The functions that cost something in the month without a call, such as minInstances held: they need a line, with a name. */
export function unlisted(month: UsageMonth, estimate: AccountEstimate | null): string[] {
  if (!estimate) return [];
  const listed = new Set(month.functions.map((fn) => fn.functionId));
  return [...estimate.functions].filter(([id, cost]) => !listed.has(id) && !cost.total.isZero()).map(([id]) => id);
}

/**
 * The month's usage with its estimated cost (P-30): each function's and each
 * resource's, before the free tier, and the account's estimate, each amount
 * rounded once to the currency's minor unit; null for each without a price
 * book. `names` names the unlisted functions that still exist; the others
 * were deleted.
 */
export function withEstimate(month: UsageMonth, estimate: AccountEstimate | null, names: Map<string, string>, resources: ResourceMonths): MonthlyUsageView {
  const amount = (total: Decimal | undefined) => (estimate ? (total?.toFixed(estimate.exponent) ?? (0).toFixed(estimate.exponent)) : null);
  const costOf = (functionId: string) => amount(estimate?.functions.get(functionId)?.total);
  const priced = <Usage>(list: Usage[], idOf: (usage: Usage) => string) => list.map((usage) => ({ ...usage, cost: amount(estimate?.resources.get(idOf(usage))?.total) }));
  return {
    ...month,
    functions: [
      ...month.functions.map((fn) => ({ ...fn, cost: costOf(fn.functionId) })),
      ...unlisted(month, estimate).map((functionId) => ({
        functionId,
        functionName: names.get(functionId) ?? '',
        deleted: !names.has(functionId),
        ...NO_CALLS,
        cost: costOf(functionId),
      })),
    ],
    databases: priced(resources.databases, (database) => database.databaseId),
    buckets: priced(resources.buckets, (bucket) => bucket.bucketId),
    queues: priced(resources.queues, (queue) => queue.queueId),
    topics: priced(resources.topics, (topic) => topic.topicId),
    caches: priced(resources.caches, (cache) => cache.cacheId),
    email: priced(resources.email, (identity) => identity.resourceId),
    estimate: estimate && estimateView(estimate),
  };
}

function estimateView(estimate: AccountEstimate): UsageEstimateView {
  const places = estimate.exponent;
  return {
    currency: estimate.currency,
    usage: estimate.usage.toFixed(places),
    freeTier: estimate.freeTier.toFixed(places),
    volumeTiers: estimate.volumeTiers.toFixed(places),
    monthlyFee: estimate.monthlyFee.toFixed(places),
    total: estimate.total.toFixed(places),
    pricedFrom: estimate.pricedFrom,
    priceBooks: estimate.books.map((book) => book.id),
  };
}
