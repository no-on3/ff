// Plans for tests (not part of the build: tsconfig.build.json excludes test-fixtures.ts).
import { DEFAULT_PLAN, PlanLimits, PlanView } from './plan-limits';
import { PlansService, tenantLimits } from './plans.service';
import { TenantLimits } from '../orchestrator/orchestrator.types';

/** The default plan's name, as the migrations write it: what the API's refusals say. */
export const DEFAULT_PLAN_NAME = 'Starter';

/** The default plan's limits, as the migrations write them. */
export const DEFAULT_LIMITS: PlanLimits = {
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

/** A plan: the default plan, with the given limits changed. */
export const plan = (limits: Partial<PlanLimits> = {}, id = DEFAULT_PLAN, name = DEFAULT_PLAN_NAME): PlanView => ({
  id,
  name,
  limits: { ...DEFAULT_LIMITS, ...limits },
});

/**
 * A PlansService that puts every account on one plan, internet egress off, for services that only read plans and
 * deploy with them.
 */
export const onePlan = (view: PlanView = plan()): PlansService =>
  ({
    get: async () => view,
    forAccount: async () => view,
    forAccounts: async (ids: string[]) => new Map(ids.map((id) => [id, view])),
    withTenant: async <T>(_accountId: string, write: (tenant: TenantLimits) => Promise<T>) => write(tenantLimits(view.limits, false)),
  }) as unknown as PlansService;
