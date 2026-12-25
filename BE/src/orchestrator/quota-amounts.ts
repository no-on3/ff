import { QuotaAmounts } from './orchestrator.types';

/** Amounts of an account's quota, as the room a cold start lacks and the instances that may give it back count them. */

const MIB = 1024 ** 2;

/** The amounts added up, by resource. */
export function sumOf(amounts: QuotaAmounts[]): QuotaAmounts {
  const sum: QuotaAmounts = {};
  for (const one of amounts) for (const [resource, amount] of Object.entries(one)) sum[resource] = (sum[resource] ?? 0) + amount;
  return sum;
}

/** Whether `given` is at least `short` in each resource it lacks. */
export function covers(given: QuotaAmounts, short: QuotaAmounts): boolean {
  return Object.entries(short).every(([resource, amount]) => (given[resource] ?? 0) >= amount);
}

/** The amounts in words, for a log line: `requests.memory 1064Mi, pods 1`. */
export function describeAmounts(amounts: QuotaAmounts): string {
  return Object.entries(amounts)
    .map(([resource, amount]) => {
      if (resource.endsWith('cpu')) return `${resource} ${amount}m`;
      if (resource.endsWith('memory')) return `${resource} ${Math.ceil(amount / MIB)}Mi`;
      return `${resource} ${amount}`;
    })
    .join(', ');
}
