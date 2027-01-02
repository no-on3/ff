/**
 * L1: the OpenAPI document says what the API answers. Generated clients and
 * the L5 suite read it, so a route that answers another status than its
 * document says breaks them (client-readiness plan, P-08).
 */
import { INestApplication } from '@nestjs/common';
import { OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { AccountStatus } from './accounts/entities/account.entity';
import { AccountsController } from './accounts/accounts.controller';
import { AccountsService } from './accounts/accounts.service';
import { ApiKeysController } from './api-keys/api-keys.controller';
import { ApiKeysService } from './api-keys/api-keys.service';
import { API_DESCRIPTION, apiDocument } from './api-document';
import { Principal } from './auth/principal';
import { FunctionsController } from './functions/functions.controller';
import { AsyncInvocationsService } from './functions/async-invocations.service';
import { EventInvokeConfigController } from './functions/event-invoke-config.controller';
import { EventInvokeConfigService } from './functions/event-invoke-config.service';
import { FunctionsService } from './functions/functions.service';
import { KeyUses } from './storage/key-uses.service';
import { FunctionUrlsController } from './function-urls/function-urls.controller';
import { FunctionUrlsService } from './function-urls/function-urls.service';
import { CustomDomainsController } from './function-urls/custom-domains.controller';
import { CustomDomainsService } from './function-urls/custom-domains.service';
import { ScheduleRunsController, SchedulesController } from './schedules/schedules.controller';
import { SchedulesService } from './schedules/schedules.service';
import { HealthController } from './health/health.controller';
import { LoginController } from './auth/login.controller';
import { MetricsController } from './metrics/metrics.controller';
import { CustomerMetricsService } from './metrics/customer-metrics.service';
import { MetricsService } from './metrics/metrics.service';
import { AdminAccountsController } from './admin/admin-accounts.controller';
import { AdminSupportController } from './admin/admin-support.controller';
import { AdminSupportService } from './admin/admin-support.service';
import { AdminPlansController } from './admin/admin-plans.controller';
import { AdminPricesController } from './admin/admin-prices.controller';
import { AdminPricesService } from './admin/admin-prices.service';
import { AdminAccountsService } from './admin/admin-accounts.service';
import { AdminCreditsService } from './admin/admin-credits.service';
import { AdminAuditController } from './admin/admin-audit.controller';
import { AdminSettingsController } from './admin/admin-settings.controller';
import { AuditService } from './audit/audit.service';
import { PlatformSettingsService } from './admin/platform-settings.service';
import { UsageController } from './usage/usage.controller';
import { PlansService } from './plans/plans.service';
import { PricingService } from './billing/pricing.service';
import { BillingController } from './billing/billing.controller';
import { BillingService } from './billing/billing.service';
import { ProFormasController } from './billing/payments/pro-formas.controller';
import { PaymentsService } from './billing/payments/payments.service';
import { InvoicesController } from './billing/invoices/invoices.controller';
import { InvoicesService } from './billing/invoices/invoices.service';
import { AdminInvoicesController } from './admin/admin-invoices.controller';
import { AdminPaymentsController } from './admin/admin-payments.controller';
import { UsageService } from './usage/usage.service';
import { NotificationsController } from './notifications/notifications.controller';
import { NotificationsService } from './notifications/notifications.service';
import { AlarmsController } from './alarms/alarms.controller';
import { AlarmsService } from './alarms/alarms.service';
import { ReadinessController } from './monitoring/readiness.controller';
import { AdminStatsController } from './admin/admin-stats.controller';
import { AdminStatsService } from './admin/admin-stats.service';
import { QueuesController } from './queues/queues.controller';
import { EventSourcesController } from './event-sources/event-sources.controller';
import { EventSourcesService } from './event-sources/event-sources.service';
import { QueuesService } from './queues/queues.service';
import { SubscriptionsController, TopicsController } from './topics/topics.controller';
import { TopicsService } from './topics/topics.service';
import { DEFAULT_PLAN } from './plans/plan-limits';
import { StacksController } from './stacks/stacks.controller';
import { StacksService } from './stacks/stacks.service';
import { ResourceTagsService } from './tags/resource-tags.service';
import { ORCHESTRATOR } from './orchestrator/orchestrator.types';
import { DataSource } from 'typeorm';
import { of } from 'rxjs';

const ACCOUNT = '000000000001';
const ID = '3f9c2a1e-8b7d-4c6a-9e5f-1a2b3c4d5e6f';
const METHODS = ['get', 'put', 'post', 'delete', 'patch'] as const;

/** Every method of the service succeeds, with an empty answer unless given one. */
function succeeding(service: { prototype: object }, methods: Record<string, unknown> = {}) {
  const names = Object.getOwnPropertyNames(service.prototype).filter((name) => name !== 'constructor');
  return Object.fromEntries(names.map((name) => [name, methods[name] ?? (async () => ({}))]));
}

describe('the OpenAPI document (L1, P-08)', () => {
  let app: INestApplication;
  let document: OpenAPIObject;
  let baseUrl: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [
        FunctionsController,
        EventInvokeConfigController,
        FunctionUrlsController,
        CustomDomainsController,
        SchedulesController,
        ScheduleRunsController,
        MetricsController,
        HealthController,
        LoginController,
        AccountsController,
        ApiKeysController,
        UsageController,
        AdminSettingsController,
        AdminAuditController,
        AdminAccountsController,
        AdminPlansController,
        AdminPricesController,
        BillingController,
        ProFormasController,
        AdminPaymentsController,
        InvoicesController,
        AdminInvoicesController,
        AdminSupportController,
        NotificationsController,
        AlarmsController,
        ReadinessController,
        AdminStatsController,
        QueuesController,
        TopicsController,
        SubscriptionsController,
        EventSourcesController,
        StacksController,
      ],
      providers: [
        // The caller owns the function, so the ownership checks pass.
        {
          provide: FunctionsService,
          // The live tail answers with an event stream, which ends here at once (P-43); the code, with a zip: an empty one.
          useValue: succeeding(FunctionsService, {
            findOne: async () => ({ id: ID, accountId: ACCOUNT }),
            findAll: async () => [],
            startCreate: async () => ({ rollOut: async () => ({ id: ID, accountId: ACCOUNT }) }),
            startUpdate: async () => ({ rollOut: async () => ({ id: ID, accountId: ACCOUNT }) }),
            liveLogs: async () => of({ data: {} }),
            code: async () => ({ name: 'hello', zip: Buffer.from([0x50, 0x4b, 0x05, 0x06, ...new Array<number>(18).fill(0)]) }),
          }),
        },
        { provide: AsyncInvocationsService, useValue: succeeding(AsyncInvocationsService, { queue: async () => ({ requestId: ID }), dryRun: async () => undefined }) },
        { provide: KeyUses, useValue: succeeding(KeyUses, { of: async () => [] }) },
        { provide: StacksService, useValue: succeeding(StacksService, { list: async () => [], remove: async () => undefined, ofFunctions: async () => new Map() }) },
        { provide: ResourceTagsService, useValue: succeeding(ResourceTagsService) },
        { provide: TopicsService, useValue: succeeding(TopicsService, { list: async () => [], subscriptions: async () => [], remove: async () => undefined, unsubscribe: async () => undefined }) },
        { provide: QueuesService, useValue: succeeding(QueuesService, { list: async () => [], receive: async () => [], remove: async () => undefined, purge: async () => undefined, deleteMessage: async () => undefined }) },
        { provide: EventInvokeConfigService, useValue: succeeding(EventInvokeConfigService, { remove: async () => undefined }) },
        { provide: EventSourcesService, useValue: succeeding(EventSourcesService, { list: async () => [], listForFunction: async () => [], remove: async () => undefined }) },
        { provide: FunctionUrlsService, useValue: succeeding(FunctionUrlsService) },
        { provide: CustomDomainsService, useValue: succeeding(CustomDomainsService, { list: async () => [] }) },
        { provide: SchedulesService, useValue: succeeding(SchedulesService, { list: async () => [], previewRuns: () => [] }) },
        { provide: MetricsService, useValue: succeeding(MetricsService) },
        { provide: CustomerMetricsService, useValue: succeeding(CustomerMetricsService) },
        { provide: AccountsService, useValue: succeeding(AccountsService) },
        { provide: ApiKeysService, useValue: succeeding(ApiKeysService) },
        {
          provide: UsageService,
          useValue: succeeding(UsageService, {
            monthly: async () => ({ month: '2026-10', functions: [], totals: { requests: 0, billedMs: 0, gbSeconds: '0', throttled: 0, platformErrors: 0, lost: 0 } }),
            monthlyResources: async () => ({ databases: [], buckets: [], queues: [], topics: [], caches: [], email: [] }),
          }),
        },
        { provide: PricingService, useValue: succeeding(PricingService, { estimate: async () => null }) },
        { provide: PlatformSettingsService, useValue: succeeding(PlatformSettingsService) },
        { provide: AuditService, useValue: succeeding(AuditService, { operatorActions: async () => ({ entries: [], next: null }) }) },
        { provide: AdminAccountsService, useValue: succeeding(AdminAccountsService) },
        { provide: AdminCreditsService, useValue: succeeding(AdminCreditsService) },
        { provide: AdminSupportService, useValue: succeeding(AdminSupportService) },
        { provide: NotificationsService, useValue: succeeding(NotificationsService, { deliveries: async () => [] }) },
        { provide: AlarmsService, useValue: succeeding(AlarmsService, { list: async () => [] }) },
        // The database and the cluster answer, so the readiness check passes.
        { provide: DataSource, useValue: { query: async () => [] } },
        { provide: ORCHESTRATOR, useValue: { ping: async () => undefined } },
        { provide: AdminStatsService, useValue: succeeding(AdminStatsService) },
        // Where to log in: the realm's issuer.
        { provide: ConfigService, useValue: new ConfigService({ auth: { mode: 'oidc', oidc: { issuer: 'https://login.ff.example/realms/ff', audience: 'ff-api' } } }) },
        { provide: PlansService, useValue: succeeding(PlansService, { list: async () => [] }) },
        { provide: AdminPricesService, useValue: succeeding(AdminPricesService, { list: async () => [] }) },
        { provide: BillingService, useValue: succeeding(BillingService) },
        {
          provide: PaymentsService,
          useValue: succeeding(PaymentsService, { certificate: async () => ({ body: Buffer.from('%PDF-1.4'), contentType: 'application/pdf', reference: 'FF-ABCD-EFGH' }) }),
        },
        {
          provide: InvoicesService,
          useValue: succeeding(InvoicesService, {
            pdf: async () => ({ body: Buffer.from('%PDF-1.4'), number: 'FAC-2026-000001' }),
            statementPdf: async () => Buffer.from('%PDF-1.4'),
          }),
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    // The caller, where the authentication guard (P-11) will put it.
    app.use((req: { principal?: Principal; user?: object; operator?: object }, _res: unknown, next: () => void) => {
      req.principal = { accountId: ACCOUNT, accountStatus: AccountStatus.ACTIVE, planId: DEFAULT_PLAN, role: 'owner' };
      req.user = { id: 'u-1', email: 'amira@example.tn' };
      req.operator = { id: 'kc-op-1', email: 'operator@ff.test' }; // for the admin routes (P-70)
      next();
    });
    document = apiDocument(app);
    SwaggerModule.setup('api', app, document); // as main.ts serves it
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  afterAll(() => app.close());

  it("says what FF keeps of Lambda's without effect: its permissions, as a function's role", () => {
    expect(document.info.description).toBe(API_DESCRIPTION);
    expect(API_DESCRIPTION).toContain("Lambda's permissions (AddPermission, RemovePermission, GetPolicy) are kept as sent and given back, without effect");
  });

  it('documents, for every route, the success status the route answers', async () => {
    const routes = Object.entries(document.paths).flatMap(([path, item]) =>
      METHODS.filter((method) => item[method]).map((method) => ({ method, path, operation: item[method]! })),
    );

    const checked: Array<{ route: string; documented: string[]; answered: number }> = [];
    for (const { method, path, operation } of routes) {
      // Account routes take an account ID, key routes a key ID, and the others a function ID.
      const param = /^\/(admin\/)?accounts\//.test(path) ? ACCOUNT : path.startsWith('/api-keys/') ? '0123456789ab' : path.startsWith('/admin/plans/') ? DEFAULT_PLAN : ID;
      const res = await fetch(baseUrl + path.replace(/\{\w+\}/g, param), {
        method: method.toUpperCase(),
        headers: { 'content-type': 'application/json' },
        body: method === 'get' ? undefined : '{}', // an admin DELETE carries its reason in a body (P-73)
      });
      const documented = Object.keys(operation.responses).filter((status) => status.startsWith('2'));
      checked.push({ route: `${method.toUpperCase()} ${path}`, documented, answered: res.status });
    }

    expect(checked.map((r) => r.route)).toEqual(expect.arrayContaining(['POST /functions', 'POST /functions/{id}/invoke', 'GET /functions/{id}/event-invoke-config', 'PUT /functions/{id}/event-invoke-config', 'DELETE /functions/{id}/event-invoke-config', 'POST /functions/{id}/url', 'GET /functions/{id}/url', 'PUT /functions/{id}/url', 'DELETE /functions/{id}/url', 'GET /functions/{id}/url/domains', 'POST /functions/{id}/url/domains', 'POST /functions/{id}/url/domains/{domain}/verify', 'DELETE /functions/{id}/url/domains/{domain}', 'GET /functions/{id}/schedules', 'POST /functions/{id}/schedules', 'GET /functions/{id}/schedules/{scheduleId}', 'PUT /functions/{id}/schedules/{scheduleId}', 'DELETE /functions/{id}/schedules/{scheduleId}', 'GET /schedules/next-runs', 'GET /functions/{id}/logs', 'GET /healthz', 'GET /login', 'GET /usage', 'PUT /admin/settings', 'GET /admin/audit-log', 'POST /admin/accounts/{id}/approve', 'POST /admin/accounts/{id}/credits', 'PUT /admin/accounts/{id}/plan', 'GET /admin/plans', 'PUT /admin/plans/{id}', 'POST /admin/price-books', 'POST /admin/price-books/preview', 'DELETE /admin/price-books/{id}', 'GET /billing/balance', 'GET /billing/transactions', 'POST /billing/pro-formas', 'GET /billing/pro-formas/{id}', 'POST /billing/pro-formas/{id}/cancel', 'POST /admin/bank-transfers', 'POST /admin/payments/{id}/cancel', 'PUT /admin/payments/{id}/withholding-certificate', 'GET /billing/invoices', 'GET /billing/invoices/{id}/pdf', 'GET /billing/statements/{month}/pdf', 'GET /admin/invoices/drafts', 'POST /admin/invoices/issue', 'GET /admin/invoices', 'GET /admin/invoices/{id}/pdf', 'POST /admin/invoices/{id}/credit-notes', 'GET /admin/search', 'GET /admin/functions/{id}', 'POST /admin/functions/{id}/code', 'POST /admin/functions/{id}/invocations/{invocationId}', 'POST /admin/functions/{id}/logs', 'GET /functions/{id}/metrics', 'GET /metrics', 'GET /notifications/webhook-secret', 'POST /notifications/webhook-secret/rotate', 'POST /notifications/test', 'GET /notifications/deliveries', 'GET /alarms', 'POST /alarms', 'GET /alarms/{id}', 'PUT /alarms/{id}', 'DELETE /alarms/{id}', 'GET /readyz', 'GET /admin/stats/overview', 'GET /queues', 'POST /queues', 'GET /queues/{name}', 'PATCH /queues/{name}', 'DELETE /queues/{name}', 'POST /queues/{name}/purge', 'POST /queues/{name}/messages', 'POST /queues/{name}/receive', 'DELETE /queues/{name}/messages/{receiptHandle}', 'GET /topics', 'POST /topics', 'GET /topics/{name}', 'PATCH /topics/{name}', 'DELETE /topics/{name}', 'POST /topics/{name}/publish', 'GET /topics/{name}/subscriptions', 'POST /topics/{name}/subscriptions', 'GET /subscriptions/{id}', 'PATCH /subscriptions/{id}', 'DELETE /subscriptions/{id}', 'GET /functions/{id}/event-sources', 'POST /functions/{id}/event-sources', 'GET /event-sources', 'GET /event-sources/{uuid}', 'PATCH /event-sources/{uuid}', 'DELETE /event-sources/{uuid}', 'GET /stacks', 'GET /stacks/{name}', 'PUT /stacks/{name}', 'DELETE /stacks/{name}']));
    // The scaler's per-minute table answered GET /metrics/:functionId; the metrics now come from the usage records.
    expect(checked.map((r) => r.route)).not.toContain('GET /metrics/{functionId}');
    // Invoke answers each of its invocation types with its own status, which the next test checks.
    expect(checked.filter((r) => r.route !== 'POST /functions/{id}/invoke' && r.documented.join() !== String(r.answered))).toEqual([]);
  });

  it('serves the document at /api-json, and its viewer at /api', async () => {
    const json = await fetch(`${baseUrl}/api-json`);
    const viewer = await fetch(`${baseUrl}/api`);

    expect(json.status).toBe(200);
    expect(Object.keys((await json.json()).paths)).toEqual(Object.keys(document.paths));
    expect(viewer.status).toBe(200);
    expect(await viewer.text()).toContain('swagger-ui');
  });

  it("documents invoke as 201 Created, which hack/e2e.sh checks too, 202 for an Event and 204 for a DryRun, as each answers, and 413 and 429", async () => {
    const answered = async (type?: string) =>
      (
        await fetch(`${baseUrl}/functions/${ID}/invoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(type ? { 'x-amz-invocation-type': type } : {}) },
          body: '{}',
        })
      ).status;

    expect(Object.keys(document.paths['/functions/{id}/invoke'].post!.responses)).toEqual(['201', '202', '204', '413', '429']);
    expect([await answered(), await answered('RequestResponse'), await answered('Event'), await answered('DryRun')]).toEqual([201, 201, 202, 204]);
  });
});
