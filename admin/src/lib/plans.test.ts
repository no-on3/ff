import { describe, expect, it } from 'vitest';
import { PlanLimits, formOfLimits, limitChanges, limitsOfForm, quotaLabel } from './plans';

const DEFAULT_LIMITS: PlanLimits = {
  functions: 25,
  memoryMb: 1024,
  timeoutSeconds: 300,
  instancesPerFunction: 10,
  codeStorageMb: 5120,
  quota: { pods: 20, cpu: '8', memory: '8Gi' },
  writesPerMinute: 60,
  invokesPerSecond: 100,
  logRetentionDays: 14,
  historyRetentionDays: 30,
  idleSeconds: 900,
  internetEgress: false,
  customDomains: 5,
  schedules: 20,
  databases: 1,
  databaseStorageMb: 1024,
  databaseConnections: 10,
  buckets: 5,
  bucketStorageMb: 5120,
  storageRequestsPerSecond: 100,
  maxObjectMb: 5120,
  siteTransferGbPerMonth: 10,
  queues: 10,
  fifoQueues: 0,
  eventSourceMappingsPerFunction: 5,
  queueRequestsPerSecond: 100,
  queueStorageMb: 100,
  topics: 0,
  subscriptionsPerTopic: 20,
  topicRequestsPerSecond: 100,
  caches: 1,
  cacheMb: 64,
  emailIdentities: 2,
  emailsPerDay: 200,
  emailsPerSecond: 1,
  accessKeys: 10,
};

describe("a plan's limits, in a form (P-73)", () => {
  it('give the same limits back, the quota included', () => {
    expect(limitsOfForm(formOfLimits(DEFAULT_LIMITS))).toEqual({ limits: DEFAULT_LIMITS });
  });

  it('take 0 for what a plan may have none of', () => {
    const none = { customDomains: 0, schedules: 0, databases: 0, buckets: 0, queues: 0, fifoQueues: 0, eventSourceMappingsPerFunction: 0, caches: 0, emailIdentities: 0, emailsPerDay: 0 };

    expect(limitsOfForm(formOfLimits({ ...DEFAULT_LIMITS, ...none }))).toEqual({ limits: { ...DEFAULT_LIMITS, ...none } });
  });

  it('read each field as its kind: whole numbers, Kubernetes quantities, on or off', () => {
    const form = { ...formOfLimits(DEFAULT_LIMITS), functions: ' 50 ', 'quota.cpu': '500m', internetEgress: 'true' };

    expect(limitsOfForm(form)).toEqual({ limits: { ...DEFAULT_LIMITS, functions: 50, quota: { ...DEFAULT_LIMITS.quota, cpu: '500m' }, internetEgress: true } });
  });

  it('name each field that is not one', () => {
    const form = { ...formOfLimits(DEFAULT_LIMITS), memoryMb: '1.5', 'quota.memory': '8 GB', idleSeconds: '0', fifoQueues: '-1' };

    expect(limitsOfForm(form)).toEqual({
      problems: [
        'Memory per function: must be a whole number, 1 or more',
        'Quota: memory: must be a Kubernetes quantity, such as 8, 500m or 8Gi',
        'Idle time before scale to zero: must be a whole number, 1 or more',
        'FIFO queues: must be a whole number, 0 or more',
      ],
    });
  });

  it('list what changes, from → to, and nothing for the rest', () => {
    const after = { ...DEFAULT_LIMITS, functions: 50, quota: { ...DEFAULT_LIMITS.quota, pods: 40 }, internetEgress: true };

    expect(limitChanges(DEFAULT_LIMITS, after)).toEqual(['Functions per account: 25 → 50', 'Quota: instances: 20 → 40', 'Internet egress, by default: off → on']);
    expect(limitChanges(DEFAULT_LIMITS, DEFAULT_LIMITS)).toEqual([]);
  });

  it('read a quota in one line', () => {
    expect(quotaLabel(DEFAULT_LIMITS.quota)).toBe('20 instances, 8 CPU, 8Gi');
  });
});
