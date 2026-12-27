import { QuotaAmounts } from '../orchestrator.types';
import { quantityValue } from './manifests';

/**
 * What a pod counts against its account's quota, and what the quota has room for: the check a cold start makes
 * before it asks for its pod, and what the instances it may stop would give back. Kubernetes counts a pod's
 * containers' requests and limits, and its RuntimeClass's overhead (gVisor's sandbox) on each of them.
 */


/** An amount of the resource, from its quantity: CPU in millicores, memory in bytes, a count as it is; none for a quantity Kubernetes wouldn't write. */
export function amountOf(resource: string, quantity: string | undefined): number | undefined {
  const value = quantity === undefined ? undefined : quantityValue(quantity);
  if (value === undefined) return undefined;
  return Math.round(resource.endsWith('cpu') ? value * 1000 : value);
}

/** A container's requests and limits, as its template or its pod writes them. */
export interface Resources {
  requests?: { cpu?: string; memory?: string };
  limits?: { cpu?: string; memory?: string };
}

/** What a pod of one container counts against its namespace's quota: one pod, and each of its requests and limits with the overhead its RuntimeClass adds. */
export function podCharge(resources: Resources, overhead: { cpu?: string; memory?: string } = {}): QuotaAmounts {
  const charge: QuotaAmounts = { pods: 1 };
  for (const kind of ['requests', 'limits'] as const) {
    for (const resource of ['cpu', 'memory'] as const) {
      const own = amountOf(resource, resources[kind]?.[resource]);
      if (own !== undefined) charge[`${kind}.${resource}`] = own + (amountOf(resource, overhead[resource]) ?? 0);
    }
  }
  return charge;
}

/** A quota's status, as Kubernetes keeps it: its hard limits, and what it counts. */
export interface QuotaStatus {
  hard?: Record<string, string>;
  used?: Record<string, string>;
}

/**
 * What the quota lacks for `need` beside what is `reserved` already, by resource; none when it has room. Its status's
 * hard limits and use are what Kubernetes compares a new pod with: a resource it doesn't limit, or whose amounts it
 * doesn't say yet, lacks nothing. `coming` is room on its way, counted as there: pods told to stop, which the quota
 * counts until they have gone.
 */
export function shortOf(status: QuotaStatus | undefined, need: QuotaAmounts, reserved: QuotaAmounts = {}, coming: QuotaAmounts = {}): QuotaAmounts | undefined {
  const short: QuotaAmounts = {};
  for (const [resource, wanted] of Object.entries(need)) {
    const hard = amountOf(resource, status?.hard?.[resource]);
    const used = amountOf(resource, status?.used?.[resource] ?? '0');
    if (hard === undefined || used === undefined) continue;
    const lack = wanted - (hard - used - (reserved[resource] ?? 0) + (coming[resource] ?? 0));
    if (lack > 0) short[resource] = lack;
  }
  return Object.keys(short).length > 0 ? short : undefined;
}
