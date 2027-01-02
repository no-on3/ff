import { describe, expect, it } from 'vitest';
import corsSource from '../../BE/src/config/configuration.ts?raw';
import backendEnvExample from '../../BE/.env.example?raw';
import scopesSource from '../../BE/src/api-keys/api-key-format.ts?raw';
import planLimitsSource from '../../BE/src/plans/plan-limits.ts?raw';
import invocationSource from '../../BE/src/functions/entities/function-invocation.entity.ts?raw';
import usageDtoSource from '../../BE/src/usage/usage.dto.ts?raw';
import billingDtoSource from '../../BE/src/billing/billing.dto.ts?raw';
import paymentsDtoSource from '../../BE/src/billing/payments/payments.dto.ts?raw';
import proFormaSource from '../../BE/src/billing/payments/pro-forma.ts?raw';
import invoicesDtoSource from '../../BE/src/billing/invoices/invoices.dto.ts?raw';
import logsDtoSource from '../../BE/src/functions/dto/function-logs.dto.ts?raw';
import invokeDtoSource from '../../BE/src/functions/dto/invoke-function.dto.ts?raw';
import traceDtoSource from '../../BE/src/functions/dto/trace.dto.ts?raw';
import eventInvokeConfigDtoSource from '../../BE/src/functions/dto/event-invoke-config.dto.ts?raw';
import functionsServiceSource from '../../BE/src/functions/functions.service.ts?raw';
import functionEntitySource from '../../BE/src/functions/entities/function.entity.ts?raw';
import createFunctionDtoSource from '../../BE/src/functions/dto/create-function.dto.ts?raw';
import secretsDtoSource from '../../BE/src/functions/dto/secrets.dto.ts?raw';
import environmentSource from '../../BE/src/functions/environment.ts?raw';
import accountDtoSource from '../../BE/src/accounts/dto/account.dto.ts?raw';
import awsEndpointsSource from '../../BE/src/common/aws-endpoints.ts?raw';
import metricsDtoSource from '../../BE/src/metrics/dto/metrics-query.dto.ts?raw';
import languageSource from '../../BE/src/mail/language.ts?raw';
import notificationsDtoSource from '../../BE/src/notifications/notifications.dto.ts?raw';
import deliveryEntitySource from '../../BE/src/notifications/entities/notification-delivery.entity.ts?raw';
import retrySource from '../../BE/src/notifications/retry.ts?raw';
import alarmRulesSource from '../../BE/src/alarms/alarm-rules.ts?raw';
import alarmsDtoSource from '../../BE/src/alarms/alarms.dto.ts?raw';
import realmSource from '../../deploy/keycloak/ff-realm.json?raw';
import functionUrlDtoSource from '../../BE/src/function-urls/dto/function-url.dto.ts?raw';
import urlResponseSource from '../../BE/src/function-urls/url-response.ts?raw';
import functionUrlEntitySource from '../../BE/src/functions/entities/function-url.entity.ts?raw';
import customDomainDtoSource from '../../BE/src/function-urls/dto/custom-domain.dto.ts?raw';
import customDomainEntitySource from '../../BE/src/function-urls/custom-domain.entity.ts?raw';
import scheduleDtoSource from '../../BE/src/schedules/dto/schedule.dto.ts?raw';
import versionsDtoSource from '../../BE/src/functions/dto/versions.dto.ts?raw';
import aliasesDtoSource from '../../BE/src/functions/dto/aliases.dto.ts?raw';
import cacheDtoSource from '../../BE/src/caches/dto/cache.dto.ts?raw';
import emailDtoSource from '../../BE/src/email/dto/email.dto.ts?raw';
import emailIdentityEntitySource from '../../BE/src/email/email-identity.entity.ts?raw';
import emailMessageEntitySource from '../../BE/src/email/email-message.entity.ts?raw';
import cacheEntitySource from '../../BE/src/caches/cache.entity.ts?raw';
import cacheNamesSource from '../../BE/src/caches/cache-names.ts?raw';
import databaseDtoSource from '../../BE/src/databases/dto/database.dto.ts?raw';
import databaseEntitySource from '../../BE/src/databases/database.entity.ts?raw';
import databaseNamesSource from '../../BE/src/databases/database-names.ts?raw';
import storageDtoSource from '../../BE/src/storage/dto/storage.dto.ts?raw';
import storageNamesSource from '../../BE/src/storage/storage-names.ts?raw';
import storageKeySource from '../../BE/src/storage/storage-key.entity.ts?raw';
import queueDtoSource from '../../BE/src/queues/dto/queue.dto.ts?raw';
import topicDtoSource from '../../BE/src/topics/dto/topic.dto.ts?raw';
import snsAttributesSource from '../../BE/src/topics/sns-attributes.ts?raw';
import queueAttributesSource from '../../BE/src/queues/sqs-attributes.ts?raw';
import eventSourceDtoSource from '../../BE/src/event-sources/dto/event-source.dto.ts?raw';
import filterCriteriaSource from '../../BE/src/event-sources/filter-criteria.ts?raw';
import bucketNotificationsDtoSource from '../../BE/src/storage/dto/notifications.dto.ts?raw';
import bucketNotificationsSource from '../../BE/src/storage/bucket-notifications.ts?raw';
import websiteDtoSource from '../../BE/src/storage/dto/website.dto.ts?raw';
import viteConfigSource from '../vite.config.ts?raw';
import { LOGGED_OUT_PATH, oidcSettings } from './auth/oidc';
import { CREDIT_LIMITS } from './lib/billing';
import { MAX_ATTEMPTS } from './lib/notifications';
import { CACHE_METRICS, CALL_METRICS, COMPARISONS, MAX_EVALUATION_PERIODS, MAX_WEBHOOKS, MISSING_DATA, PERIODS, STATISTICS, emptyForm, toBody } from './lib/alarms';
import { PLAN_LIMIT_KEYS } from './lib/plans';
import { AUTH_TYPES, CORS_LIMITS, CORS_METHODS, FUNCTION_URL_FIELDS, HEADER_NAME, ORIGIN } from './lib/function-url';
import { CUSTOM_DOMAIN_FIELDS, DOMAIN_STATUSES } from './lib/custom-domains';
import { SCHEDULE_FIELDS, SCHEDULE_NAME, emptyForm as emptyScheduleForm, scheduleOf } from './lib/schedules';
import { ALIAS_FIELDS, ALIAS_NAME, VERSION_FIELDS, aliasBody, rollbackBody } from './lib/versions';
import { CACHE_NAME } from './lib/caches';
import { EMAIL_ACCOUNT_FIELDS, IDENTITY_FIELDS, IDENTITY_STATUSES, MESSAGE_FIELDS, RECIPIENT_FIELDS, RECIPIENT_STATUSES, SEND_FIELDS, SUPPRESSION_FIELDS } from './lib/email';
import { DATABASE_NAME } from './lib/databases';
import { KEY_NAME } from './lib/access-keys';
import { BUCKET_NAME } from './lib/buckets';
import { QUEUE_ATTRIBUTES, QUEUE_NAME } from './lib/queues';
import { BATCHING_WINDOW, BATCH_SIZE, MAXIMUM_CONCURRENCY, MAX_FILTERS, REPORT_BATCH_ITEM_FAILURES, eventSourceBody, eventSourceForm } from './lib/event-sources';
import { EVENT_TYPES as NOTIFICATION_EVENTS } from './lib/bucket-notifications';
import { SITE_DOMAIN_FIELDS, SITE_METRICS, WEBSITE_FIELDS } from './lib/sites';
import { LARGEST_MESSAGE, NEW_SUBSCRIPTION, TOPIC_NAME, topicForm } from './lib/topics';
import { FUNCTION_NAME_PATTERN, MAX_FUNCTION_NAME_LENGTH, SAVED_FUNCTION_FIELD } from './lib/functions';
import { ENDPOINTS_RESERVED, FF_RESERVED, LAMBDA_RESERVED, MAX_ENVIRONMENT_BYTES, VARIABLE_NAME } from './lib/environment';
import { AWS_ENDPOINTS } from './test-fixtures';
import type { Topic } from './services/api';
import {
  ALARM_FIELDS,
  DEAD_LETTER_SOURCE_FIELDS,
  QUEUE_FIELDS,
  QUEUE_MOVE_FIELDS,
  EVENT_SOURCE_FIELDS,
  RECEIVED_MESSAGE_FIELDS,
  BUCKET_FIELDS,
  BUCKET_REQUEST_METRICS,
  BUCKET_USAGE_FIELDS,
  QUEUE_USAGE_FIELDS,
  TOPIC_USAGE_FIELDS,
  CACHE_USAGE_FIELDS,
  EMAIL_USAGE_FIELDS,
  STORAGE_KEY_FIELDS,
  FUNCTION_ACCESS,
  ALL_FUNCTIONS,
  CACHE_FIELDS,
  CACHE_STATUSES,
  DATABASE_FIELDS,
  DATABASE_STATUSES,
  DATABASE_USAGE_FIELDS,
  EVENT_FORMATS,
  PACKAGE_TYPES,
  SECRET_FIELDS,
  ALARM_STATES,
  BALANCE_FIELDS,
  CREDIT_STATE_FIELDS,
  DELIVERY_FIELDS,
  DELIVERY_STATUSES,
  EMAIL_LANGUAGES,
  WEBHOOK_SECRET_FIELDS,
  INVOCATION_FIELDS,
  INVOCATION_TRIGGER_FIELDS,
  ASYNC_INVOCATION_FIELDS,
  TRACE_CALL_FIELDS,
  TRACE_FIELDS,
  EVENT_INVOKE_CONFIG_FIELDS,
  INVOCATION_SOURCES,
  INVOCATION_STATUSES,
  ME_ACCOUNT_FIELDS,
  METRIC_NAMES,
  QUEUE_METRIC_NAMES,
  TOPIC_FIELDS,
  TOPIC_METRIC_NAMES,
  SUBSCRIPTION_FIELDS,
  INVOICE_FIELDS,
  LOGS_PAGE_FIELDS,
  LOGS_QUERY_PARAMS,
  LOG_LINE_FIELDS,
  PRO_FORMAS_PAGE_FIELDS,
  PRO_FORMA_FIELDS,
  PRO_FORMA_PARTY_FIELDS,
  SCOPES,
  TRANSFER_FIELDS,
  USAGE_AMOUNTS,
  USAGE_ESTIMATE_FIELDS,
} from './services/api';

// What the console shares with the API and the development realm, read from
// their files: a console on another port than the realm and the API allow
// can't log in, and the browser blocks its calls.

const port = /const CONSOLE_PORT = (\d+)/.exec(viteConfigSource)?.[1];
const origin = `http://localhost:${port}`;

interface RealmClient {
  clientId: string;
  publicClient: boolean;
  standardFlowEnabled: boolean;
  redirectUris: string[];
  webOrigins: string[];
  attributes: Record<string, string>;
  protocolMappers: { protocolMapper: string; config: Record<string, string> }[];
}
const consoleClient = (JSON.parse(realmSource) as { clients: RealmClient[] }).clients.find((c) => c.clientId === 'ff-console')!;

/** Keycloak's rule: a registered URI ending in * allows every URI it starts. */
const allows = (registered: string[], uri: string) =>
  registered.some((pattern) => (pattern.endsWith('*') ? uri.startsWith(pattern.slice(0, -1)) : uri === pattern));

describe("the console's address", () => {
  it('is fixed in the Vite config', () => {
    expect(port).toBe('5199');
    expect(viteConfigSource).toContain('strictPort: true');
  });

  it('is where the development realm lets ff-console come back after login and logout', () => {
    const settings = oidcSettings({ authority: 'http://localhost:8180/realms/ff', clientId: 'ff-console' }, origin);

    expect(allows(consoleClient.redirectUris, settings.redirect_uri)).toBe(true);
    expect(allows(consoleClient.attributes['post.logout.redirect.uris'].split('##'), settings.post_logout_redirect_uri!)).toBe(true);
    expect(settings.post_logout_redirect_uri).toBe(`${origin}${LOGGED_OUT_PATH}`);
    expect(consoleClient.webOrigins).toContain(origin); // the token request is a cross-origin call
  });

  it("is one of the backend's CORS origins in development, by default and in BE/.env.example", () => {
    expect(corsSource).toContain(`const DEV_CORS_ORIGIN = '${origin}';`);
    // Next to the admin dashboard's.
    expect(backendEnvExample).toMatch(new RegExp(`^CORS_ORIGIN=(.*,)?${origin}(,.*)?$`, 'm'));
  });
});

describe("the development realm's ff-console client", () => {
  it('is a public client with the code flow and PKCE, as a browser app must be', () => {
    expect(consoleClient).toMatchObject({ publicClient: true, standardFlowEnabled: true });
    expect(consoleClient.attributes['pkce.code.challenge.method']).toBe('S256');
  });

  it('puts the API in its tokens\' audience, which the API checks', () => {
    expect(consoleClient.protocolMappers).toContainEqual(
      expect.objectContaining({ protocolMapper: 'oidc-audience-mapper', config: expect.objectContaining({ 'included.custom.audience': 'ff-api' }) }),
    );
  });
});

describe('API key scopes', () => {
  it("are the API's, so the form offers each one it accepts", () => {
    const backendScopes = /export const SCOPES = \[([^\]]*)\] as const/.exec(scopesSource)?.[1].match(/'[^']+'/g)?.map((s) => s.slice(1, -1));

    expect(backendScopes).toEqual([...SCOPES]);
  });
});

describe("an invocation's status", () => {
  it("is one of the API's, so the history has a style for each one it may show, LOST among them", () => {
    const enumBody = invocationSource.slice(invocationSource.indexOf('export enum InvocationStatus'));
    const backendStatuses = [...enumBody.slice(0, enumBody.indexOf('\n}')).matchAll(/^ {2}\w+ = '(\w+)',$/gm)].map((match) => match[1]);

    expect(backendStatuses).toContain('LOST');
    expect(backendStatuses).toEqual([...INVOCATION_STATUSES]);
  });
});

describe("what brought an invocation", () => {
  it("is one of the API's, so the history names each one it may show", () => {
    const enumBody = invocationSource.slice(invocationSource.indexOf('export enum InvocationSource'));
    const backendSources = [...enumBody.slice(0, enumBody.indexOf('\n}')).matchAll(/^ {2}\w+ = '(\w+)',$/gm)].map((match) => match[1]);

    expect(backendSources).toEqual([...INVOCATION_SOURCES]);
  });
});

describe('the metrics', () => {
  it("are the API's series, named as CloudWatch names Lambda's", () => {
    expect(dtoFields(metricsDtoSource, 'class MetricSeries {')).toEqual([...METRIC_NAMES]);
    expect(dtoFields(metricsDtoSource, 'class QueueMetricSeries {')).toEqual([...QUEUE_METRIC_NAMES]);
    expect(dtoFields(metricsDtoSource, 'class TopicMetricSeries {')).toEqual([...TOPIC_METRIC_NAMES]);
  });
});

describe('an account in GET /me', () => {
  it("has the API's fields, the dates a closed account's data is deleted among them, so the console reads each one there is", () => {
    expect(dtoFields(accountDtoSource, 'class MeAccount {')).toEqual([...ME_ACCOUNT_FIELDS]);
  });

  it("gives FF's region and endpoints under the API's names, so the account page and a function's AWS CLI commands read each one", () => {
    expect(dtoFields(awsEndpointsSource, 'export class AwsEndpoints {')).toEqual(Object.keys(AWS_ENDPOINTS));
  });
});

describe('an invocation', () => {
  it("has the API's fields, so the history reads each one there is, the truncation flags among them", () => {
    const body = invocationSource.slice(invocationSource.indexOf('export class FunctionInvocation {'));
    const fields = [...body.slice(0, body.indexOf('\n}')).matchAll(/^ {2}(\w+)\??: /gm)].map((match) => match[1]);

    // `function` is the relation, which the API never loads into an invocation it returns.
    expect(fields.filter((field) => field !== 'function')).toEqual([...INVOCATION_FIELDS]);
    expect(INVOCATION_FIELDS).toEqual(expect.arrayContaining(['inputTruncated', 'outputTruncated', 'errorTruncated']));
  });
});

describe('a trace', () => {
  it("has the API's fields, its calls' and what brought each, which the trace's page reads", () => {
    expect(dtoFields(traceDtoSource, 'export class TraceView {')).toEqual([...TRACE_FIELDS]);
    expect(dtoFields(traceDtoSource, 'export class TraceCallView {')).toEqual([...TRACE_CALL_FIELDS]);
    expect(dtoFields(traceDtoSource, 'export class InvocationTriggerView {')).toEqual([...INVOCATION_TRIGGER_FIELDS]);
    const trigger = invocationSource.slice(invocationSource.indexOf('export interface InvocationTrigger {'));
    const kept = [...trigger.slice(0, trigger.indexOf('\n}')).matchAll(/^ {2}(\w+)\??: /gm)].map((match) => match[1]);
    expect(kept).toEqual([...INVOCATION_TRIGGER_FIELDS]);
  });
});

describe('an asynchronous call', () => {
  it("is answered with the API's fields, its request ID, which the console shows; and the console names its type as the API does", () => {
    expect(dtoFields(invokeDtoSource, 'export class AsyncInvocationView {')).toEqual([...ASYNC_INVOCATION_FIELDS]);
    expect(invokeDtoSource).toContain("EVENT = 'Event',");
  });
});

describe("a function's settings for its asynchronous calls", () => {
  it("are the API's fields, which the console reads", () => {
    expect(dtoFields(eventInvokeConfigDtoSource, 'export class EventInvokeConfigView {')).toEqual([...EVENT_INVOKE_CONFIG_FIELDS]);
  });
});

describe('the usage of a month', () => {
  it("has the API's amounts, so the page shows each one and reads none that isn't there", () => {
    expect(dtoFields(usageDtoSource, 'export class UsageAmountsView {')).toEqual([...USAGE_AMOUNTS]);
  });
});

describe("the usage of a month's estimated cost", () => {
  it("has the API's fields, and each function its cost", () => {
    const functionView = usageDtoSource.slice(usageDtoSource.indexOf('export class FunctionUsageView'));

    expect(dtoFields(usageDtoSource, 'export class UsageEstimateView {')).toEqual([...USAGE_ESTIMATE_FIELDS]);
    expect(functionView.slice(0, functionView.indexOf('\n}'))).toMatch(/^ {2}cost: string \| null;$/m);
  });
});

describe("the account's balance", () => {
  it("has the API's fields, so the header reads each one that is there", () => {
    const body = billingDtoSource.slice(billingDtoSource.indexOf('export class BalanceView {'));
    const backendFields = [...body.slice(0, body.indexOf('\n}')).matchAll(/^ {2}@ApiProperty\(.*\) (\w+): |^ {2}(\w+): /gm)].map((match) => match[1] ?? match[2]);

    expect(backendFields).toEqual([...BALANCE_FIELDS]);
  });

  it("has the API's credit state, so the banner and the Billing page read each field there is", () => {
    const body = billingDtoSource.slice(billingDtoSource.indexOf('export class CreditStateView {'));
    const backendFields = [...body.slice(0, body.indexOf('\n}')).matchAll(/^ {2}@ApiProperty\(.*\) (\w+): |^ {2}(\w+): /gm)].map((match) => match[1] ?? match[2]);

    expect(backendFields).toEqual([...CREDIT_STATE_FIELDS]);
  });
});

/** The fields of a class in a DTO file, its own only: `  @ApiProperty(...) name:` or `  name:` lines, a name quoted when it starts with a digit. */
function dtoFields(source: string, start: string): string[] {
  const body = source.slice(source.indexOf(start));
  // A field may be optional: a function's metrics by version have only the series each call's record measures.
  return [...body.slice(0, body.indexOf('\n}')).matchAll(/^ {2}@ApiProperty\(.*\) '?(\w+)'?\??: |^ {2}'?(\w+)'?\??: /gm)].map((match) => match[1] ?? match[2]);
}

describe('a pro-forma', () => {
  it("has the API's fields, and its transfer too, so the Billing page and the printed pro-forma read each one there is", () => {
    expect(dtoFields(paymentsDtoSource, 'export class ProFormaView {')).toEqual([...PRO_FORMA_FIELDS]);
    expect(dtoFields(paymentsDtoSource, 'export class TransferView {')).toEqual([...TRANSFER_FIELDS]);
  });

  it("names the buyer, the seller and FF's bank as the API does", () => {
    const party = dtoFields(paymentsDtoSource, 'export class PartyView {');

    expect(party).toEqual([...PRO_FORMA_PARTY_FIELDS.buyer]);
    expect(paymentsDtoSource).toContain('export class SellerView extends PartyView {');
    expect([...party, ...dtoFields(paymentsDtoSource, 'export class SellerView extends PartyView {')]).toEqual([...PRO_FORMA_PARTY_FIELDS.seller]);
    expect(dtoFields(paymentsDtoSource, 'export class BankView {')).toEqual([...PRO_FORMA_PARTY_FIELDS.bank]);
  });

  it("quotes at the VAT rate the API gives with the list, and takes the API's credit limits, so the quote is the pro-forma's", () => {
    expect(dtoFields(paymentsDtoSource, 'export class ProFormasPage {')).toEqual([...PRO_FORMAS_PAGE_FIELDS]);
    const limits = /export const CREDIT_LIMITS = \{ min: ([\d_]+)n, max: ([\d_]+)n \};/.exec(proFormaSource);
    expect(limits?.slice(1).map((limit) => Number(limit.replace(/_/g, '')))).toEqual([CREDIT_LIMITS.min, CREDIT_LIMITS.max]);
  });
});

describe("a function's logs", () => {
  it("have the API's fields, so the logs tab shows each one there is", () => {
    expect(dtoFields(logsDtoSource, 'export class FunctionLogLineView {')).toEqual([...LOG_LINE_FIELDS]);
    expect(dtoFields(logsDtoSource, 'export class FunctionLogsView {')).toEqual([...LOGS_PAGE_FIELDS]);
  });

  it('are asked for with parameters the API takes', () => {
    const query = logsDtoSource.slice(logsDtoSource.indexOf('export class FunctionLogsQuery {'));
    const params = [...query.slice(0, query.indexOf('\n}')).matchAll(/^ {2}(\w+)\?: /gm)].map((match) => match[1]);

    expect(params).toEqual(expect.arrayContaining([...LOGS_QUERY_PARAMS]));
  });
});

describe('an invoice', () => {
  it("has the API's fields, so the Billing page lists each one there is", () => {
    expect(dtoFields(invoicesDtoSource, 'export class InvoiceView {')).toEqual([...INVOICE_FIELDS]);
  });
});

describe("a plan's limits", () => {
  it("have the API's names, so the console shows each one and reads none that isn't there", () => {
    const schema = planLimitsSource.slice(planLimitsSource.indexOf('export const planLimitsSchema'));
    const body = schema.slice(schema.indexOf('{') + 1, schema.indexOf('\n});'));
    const backendKeys = [...body.matchAll(/^ {2}(\w+):/gm)].map((match) => match[1]);

    expect(backendKeys).toEqual([...PLAN_LIMIT_KEYS]);
  });
});

describe("the e-mails' languages", () => {
  it("are the ones PATCH /me takes, French first, as every user's is at first", () => {
    const backend = /export const LOCALES = \[([^\]]*)\] as const;/.exec(languageSource)?.[1];
    expect(backend?.split(',').map((locale) => locale.trim().replace(/'/g, ''))).toEqual(EMAIL_LANGUAGES.map((language) => language.locale));
    expect(accountDtoSource).toContain('@IsIn([...LOCALES]');
  });
});

describe('the notifications', () => {
  it("are read with the API's fields: a delivery's, and the signing secret's", () => {
    expect(dtoFields(notificationsDtoSource, 'export class DeliveryViewDto {')).toEqual([...DELIVERY_FIELDS]);
    expect(dtoFields(notificationsDtoSource, 'export class WebhookSecretView {')).toEqual([...WEBHOOK_SECRET_FIELDS]);
  });

  it("know each status a delivery has, and as many tries as the backend makes", () => {
    const statuses = deliveryEntitySource.slice(deliveryEntitySource.indexOf('export enum DeliveryStatus {'));
    expect([...statuses.slice(0, statuses.indexOf('}')).matchAll(/= '(\w+)'/g)].map((match) => match[1])).toEqual([...DELIVERY_STATUSES]);
    const minutes = /export const RETRY_MINUTES = \[([^\]]*)\]/.exec(retrySource)?.[1].split(',').length;
    expect(retrySource).toContain('export const MAX_ATTEMPTS = RETRY_MINUTES.length + 1;');
    expect(MAX_ATTEMPTS).toBe((minutes ?? 0) + 1);
  });
});

describe('the alarms', () => {
  /** A literal list in the backend's source: \`export const NAME = [...]\`, its type written or not. */
  const listIn = (source: string, name: string) =>
    new RegExp(`export const ${name}(?::[^=]+)? = \\[([^\\]]*)\\]`).exec(source)?.[1].split(',').map((item) => item.trim().replace(/'/g, '')).filter(Boolean);

  it("offer the API's metrics, each with its statistics", () => {
    const block = alarmRulesSource.slice(alarmRulesSource.indexOf('export const STATISTICS = {'), alarmRulesSource.indexOf('} as const;'));
    // A key may be quoted, as one starting with a digit is, '4xxErrors', or one with a dot, 'Reputation.BounceRate'.
    const backend = Object.fromEntries([...block.matchAll(/^\s+'?([\w.]+)'?: \[([^\]]*)\]/gm)].map(([, metric, list]) => [metric, list.split(',').map((s) => s.trim().replace(/'/g, ''))]));
    expect(backend).toEqual(Object.fromEntries(Object.entries(STATISTICS).map(([metric, list]) => [metric, [...list]])));
  });

  it("offer its comparisons, missing data treatments, periods and limits, and read an alarm's fields and states", () => {
    expect(listIn(alarmRulesSource, 'COMPARISONS')).toEqual(COMPARISONS.map((c) => c.value));
    expect(listIn(alarmRulesSource, 'MISSING_DATA')).toEqual(MISSING_DATA.map((m) => m.value));
    expect(listIn(alarmRulesSource, 'ALARM_PERIODS')?.map(Number)).toEqual(PERIODS.map((p) => p.value));
    expect(listIn(alarmRulesSource, 'STATES')).toEqual([...ALARM_STATES]);
    expect(alarmRulesSource).toContain(`export const MAX_EVALUATION_PERIODS = ${MAX_EVALUATION_PERIODS};`);
    expect(alarmRulesSource).toContain(`export const MAX_WEBHOOKS = ${MAX_WEBHOOKS};`);
    expect(dtoFields(alarmsDtoSource, 'export class AlarmView {')).toEqual([...ALARM_FIELDS]);
  });

  it("send what the API takes, some of a function's calls with the metrics they have", () => {
    expect(dtoFields(alarmsDtoSource, 'export class AlarmDto {')).toEqual(Object.keys(toBody(emptyForm())));
    expect(listIn(alarmRulesSource, 'CALL_METRICS')).toEqual([...CALL_METRICS]);
  });
});

describe('a failed create', () => {
  it("names the function the API saved anyway in the field the console reads, so the console opens it rather than create it twice", () => {
    // The field is the contract, whatever the service calls the function it saved.
    expect(functionsServiceSource).toMatch(new RegExp(`failureResponse\\(error, failure, \\{ ${SAVED_FUNCTION_FIELD}: \\w+\\.id \\}\\)`));
  });
});

describe("a function's name", () => {
  it("is held in the forms to the rule the API applies, AWS Lambda's", () => {
    const api = new RegExp(/export const FUNCTION_NAME = \/(.+)\/;/.exec(createFunctionDtoSource)![1]);
    // As a browser compiles an input's pattern: anchored, with the v flag.
    const form = new RegExp(`^(?:${FUNCTION_NAME_PATTERN})$`, 'v');
    const names = ['hello', 'Hello_World-2', 'a', 'x'.repeat(MAX_FUNCTION_NAME_LENGTH), 'x'.repeat(MAX_FUNCTION_NAME_LENGTH + 1), '', 'my function', ' hello', 'a.b', 'a/b', 'é', 'a\nb'];
    expect(names.map((name) => form.test(name))).toEqual(names.map((name) => api.test(name)));
    expect(names.filter((name) => api.test(name))).toEqual(['hello', 'Hello_World-2', 'a', 'x'.repeat(64)]);
  });
});

describe("a function's environment variables", () => {
  /** The names of one of the API's lists, as written in its source. */
  const listed = (name: string) => [...new RegExp(`const ${name} = \\[([^\\]]*)\\]`).exec(environmentSource)![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);

  it('are held in the editor to the rules the API applies: the names, the reserved ones, the 4 KB', () => {
    expect(new RegExp(/export const VARIABLE_NAME = \/(.+)\/;/.exec(environmentSource)![1]).source).toBe(VARIABLE_NAME.source);
    expect(Number(/export const MAX_ENVIRONMENT_BYTES = (\d+);/.exec(environmentSource)![1])).toBe(MAX_ENVIRONMENT_BYTES);
    expect(LAMBDA_RESERVED).toEqual(listed('LAMBDA_RESERVED'));
    expect(FF_RESERVED).toEqual(listed('FF_RESERVED'));
    // The endpoints FF sets, a map of each name to why, ['NAME', "why"] pairs in the API's source.
    const endpoints = /const ENDPOINTS_RESERVED = new Map\(\[([\s\S]*?)\]\);/.exec(environmentSource)![1];
    expect([...ENDPOINTS_RESERVED]).toEqual([...endpoints.matchAll(/\['([^']+)', "([^"]+)"\]/g)].map((m) => [m[1], m[2]]));
    expect(environmentSource).toContain("name.startsWith('FF_')");
  });
});

describe("a function's secrets", () => {
  it('are read as the API says them: a name and when it was set, nothing else', () => {
    const view = /export class SecretView \{([\s\S]*?)\n\}/.exec(secretsDtoSource)![1];
    expect([...view.matchAll(/^ {2}(\w+): /gm)].map((m) => m[1])).toEqual([...SECRET_FIELDS]);
  });
});

describe('the event a function receives', () => {
  it("is one of the API's formats", () => {
    const body = /export enum EventFormat \{([\s\S]*?)\n\}/.exec(functionEntitySource)![1];
    expect([...body.matchAll(/= '(\w+)'/g)].map((m) => m[1])).toEqual([...EVENT_FORMATS]);
  });
});

describe("a function's code", () => {
  it("comes as one of the API's package types, with the handler, hash and size the page shows", () => {
    const types = /export enum PackageType \{([\s\S]*?)\n\}/.exec(functionEntitySource)![1];
    expect([...types.matchAll(/= '(\w+)'/g)].map((m) => m[1])).toEqual([...PACKAGE_TYPES]);
    for (const field of ['packageType', 'handler', 'codeSha256', 'codeSize']) expect(functionEntitySource).toMatch(new RegExp(`^  ${field}: `, 'm'));
  });
});

describe("a function's URL", () => {
  it("has the API's fields and auth types, so the tab reads each one there is", () => {
    const authTypes = functionUrlEntitySource.slice(functionUrlEntitySource.indexOf('export enum UrlAuthType'));

    expect(dtoFields(functionUrlDtoSource, 'export class FunctionUrlView {')).toEqual([...FUNCTION_URL_FIELDS]);
    expect([...authTypes.slice(0, authTypes.indexOf('\n}')).matchAll(/^ {2}\w+ = '(\w+)',$/gm)].map((match) => match[1])).toEqual([...AUTH_TYPES]);
  });

  it("checks CORS by the API's rules and limits, so the form refuses what the API would", () => {
    const methods = /export const CORS_METHODS = \[([^\]]*)\] as const/.exec(functionUrlDtoSource)?.[1].match(/'[^']+'/g)?.map((s) => s.slice(1, -1));

    expect(methods).toEqual([...CORS_METHODS]);
    expect(functionUrlDtoSource).toContain(`const ORIGIN = ${ORIGIN.toString()};`);
    expect(urlResponseSource).toContain(`export const TOKEN = ${HEADER_NAME.toString()};`);
    for (const rule of [
      `@ArrayMaxSize(${CORS_LIMITS.origins})`,
      `@MaxLength(${CORS_LIMITS.originLength}, { each: true })`,
      `@ArrayMaxSize(${CORS_LIMITS.headers})`,
      `@MaxLength(${CORS_LIMITS.headerLength}, { each: true })`,
      `@ArrayMaxSize(${CORS_LIMITS.methods})`,
      `@Max(${CORS_LIMITS.maxAge})`,
    ]) {
      expect(functionUrlDtoSource).toContain(rule);
    }
  });
});

describe("a function URL's own domain", () => {
  it("has the API's fields and statuses, so the card shows each one there is", () => {
    const statuses = customDomainEntitySource.slice(customDomainEntitySource.indexOf('export enum DomainStatus'));

    expect(dtoFields(customDomainDtoSource, 'export class CustomDomainView {')).toEqual([...CUSTOM_DOMAIN_FIELDS]);
    expect([...statuses.slice(0, statuses.indexOf('\n}')).matchAll(/^ {2}\w+ = '(\w+)',$/gm)].map((match) => match[1])).toEqual([...DOMAIN_STATUSES]);
    expect(dtoFields(customDomainDtoSource, 'export class DomainRecordsView {')).toEqual(['cname', 'txt']);
  });
});

describe("a bucket's site (ADR 0011)", () => {
  it("has the API's fields, its website configuration's and its own domains', so the panel reads each one there is", () => {
    const view = websiteDtoSource.slice(websiteDtoSource.indexOf('export class WebsiteView {'));

    expect([...view.slice(0, view.indexOf('\n}')).matchAll(/^ {2}(\w+)\??: /gm)].map((match) => match[1])).toEqual([...WEBSITE_FIELDS]);
    expect(dtoFields(customDomainDtoSource, 'export class SiteDomainView {')).toEqual([...SITE_DOMAIN_FIELDS]);
  });
});

describe("customers' mail (ADR 0012)", () => {
  it("has the API's fields, so the E-mail page reads each one there is, and sends what SendEmail takes", () => {
    expect(dtoFields(emailDtoSource, 'export class EmailIdentityView {')).toEqual([...IDENTITY_FIELDS]);
    expect(dtoFields(emailDtoSource, 'export class EmailAccountView {')).toEqual([...EMAIL_ACCOUNT_FIELDS]);
    expect(dtoFields(emailDtoSource, 'export class SuppressionView {')).toEqual([...SUPPRESSION_FIELDS]);
    expect(dtoFields(emailDtoSource, 'export class EmailMessageView {')).toEqual([...MESSAGE_FIELDS]);
    expect(dtoFields(emailDtoSource, 'export class MessageRecipientView {')).toEqual([...RECIPIENT_FIELDS]);
    // A request's fields, its optional ones too.
    const body = emailDtoSource.slice(emailDtoSource.indexOf('export class SendEmailDto {'));
    expect([...body.slice(0, body.indexOf('\n}')).matchAll(/^ {2}(\w+)\??: /gm)].map((match) => match[1])).toEqual([...SEND_FIELDS]);
  });

  it("has the API's statuses, an identity's and a recipient's", () => {
    const statuses = emailIdentityEntitySource.slice(emailIdentityEntitySource.indexOf('export enum EmailIdentityStatus'));
    const recipient = /export type RecipientStatus = ([^;]+);/.exec(emailMessageEntitySource)?.[1] ?? '';

    expect([...statuses.slice(0, statuses.indexOf('\n}')).matchAll(/^ {2}\w+ = '(\w+)',$/gm)].map((match) => match[1])).toEqual([...IDENTITY_STATUSES]);
    expect([...recipient.matchAll(/'(\w+)'/g)].map((match) => match[1])).toEqual([...RECIPIENT_STATUSES]);
  });
});

describe("a customer's cache (ADR 0013)", () => {
  it("has the API's fields, statuses and name rule, so its page reads each one there is and the form refuses what the API would", () => {
    const statuses = cacheEntitySource.slice(cacheEntitySource.indexOf('export enum CacheStatus'));

    expect(dtoFields(cacheDtoSource, 'export class CacheView {')).toEqual([...CACHE_FIELDS]);
    expect(dtoFields(cacheDtoSource, 'export class CacheWithPassword extends CacheView {')).toEqual(['password', 'url']);
    expect([...statuses.slice(0, statuses.indexOf('\n}')).matchAll(/^ {2}\w+ = '(\w+)',$/gm)].map((match) => match[1])).toEqual([...CACHE_STATUSES]);
    expect(/export const CACHE_NAME = \/(.+)\/;/.exec(cacheNamesSource)?.[1]).toBe(CACHE_NAME.source);
  });

  it("has the API's metrics, as CloudWatch names ElastiCache's, which its alarms watch", () => {
    expect(dtoFields(metricsDtoSource, 'class CacheMetricSeries {')).toEqual([...CACHE_METRICS]);
    expect(dtoFields(metricsDtoSource, 'class CacheStatisticSeries {')).toEqual(['Maximum', 'Average']);
    expect(dtoFields(metricsDtoSource, 'class CacheCountSeries {')).toEqual(['Sum']);
  });
});

describe("a customer's database (ADR 0008)", () => {
  it("has the API's fields, statuses and name rule, so its pages read each one there is and the form refuses what the API would", () => {
    const statuses = databaseEntitySource.slice(databaseEntitySource.indexOf('export enum DatabaseStatus'));

    expect(dtoFields(databaseDtoSource, 'export class DatabaseView {')).toEqual([...DATABASE_FIELDS]);
    expect(dtoFields(databaseDtoSource, 'export class DatabaseWithPassword extends DatabaseView {')).toEqual(['password', 'connectionString']);
    expect([...statuses.slice(0, statuses.indexOf('\n}')).matchAll(/^ {2}\w+ = '(\w+)',$/gm)].map((match) => match[1])).toEqual([...DATABASE_STATUSES]);
    expect(/export const DATABASE_NAME = \/(.+)\/;/.exec(databaseNamesSource)?.[1]).toBe(DATABASE_NAME.source);
  });

  it("has its month's fields in GET /usage, and its metrics' names", () => {
    expect(dtoFields(usageDtoSource, 'export class DatabaseUsageView {')).toEqual([...DATABASE_USAGE_FIELDS]);
    expect(dtoFields(metricsDtoSource, 'class DatabaseMetricSeries {')).toEqual(['DatabaseConnections', 'VolumeBytesUsed']);
    expect(dtoFields(metricsDtoSource, 'class DatabaseStatisticSeries {')).toEqual(['Maximum', 'Average']);
  });
});

describe("a customer's queue (ADR 0010)", () => {
  it("has the API's fields and name rule, so its pages read each one there is and the form refuses what the API would", () => {
    expect(dtoFields(queueDtoSource, 'export class QueueView {')).toEqual([...QUEUE_FIELDS]);
    expect(dtoFields(queueDtoSource, 'export class ReceivedMessageView {')).toEqual([...RECEIVED_MESSAGE_FIELDS]);
    expect(dtoFields(queueDtoSource, 'export class DeadLetterSourceView {')).toEqual([...DEAD_LETTER_SOURCE_FIELDS]);
    expect(dtoFields(queueDtoSource, 'export class MoveTaskView {')).toEqual([...QUEUE_MOVE_FIELDS]);
    expect(dtoFields(queueDtoSource, 'export class QueueMessagesView {')).toEqual(['available', 'inFlight', 'delayed']);
    expect(dtoFields(queueDtoSource, 'export class QueueGroupsView {')).toEqual(['total', 'inFlight']);
    const name = /^const NAME = '(.+)';$/m.exec(queueAttributesSource)?.[1].replace(/\\\\/g, '\\');
    expect(QUEUE_NAME.source).toBe(`^${name}$`);
  });

  it("edits the attributes the API takes, within its bounds", () => {
    // Its fields are all optional, name?: type, which dtoFields doesn't read.
    const body = queueDtoSource.slice(queueDtoSource.indexOf('export class QueueAttributesDto {'));
    const attributes = [...body.slice(0, body.indexOf('\n}')).matchAll(/^ {2}(\w+)\?: /gm)].map((match) => match[1]);
    const fifo = ['contentBasedDeduplication', 'deduplicationScope', 'fifoThroughputLimit'];
    expect([...QUEUE_ATTRIBUTES.map(({ field }) => field), 'redrivePolicy', 'redriveAllowPolicy', 'policy', ...fifo].sort()).toEqual([...attributes].sort());
    for (const { field, min, max } of QUEUE_ATTRIBUTES) {
      const declared = new RegExp(`@Min\\((\\d[\\d_]*)\\)\\s*@Max\\((\\d[\\d_]*)\\)\\s*${field}\\?:`).exec(queueDtoSource);
      expect([field, Number(declared?.[1].replace(/_/g, '')), Number(declared?.[2].replace(/_/g, ''))]).toEqual([field, min, max]);
    }
  });
});

describe("a customer's topic (ADR 0021)", () => {
  // A DTO's optional fields, name?: type, which dtoFields doesn't read.
  const optional = (name: string) => {
    const body = topicDtoSource.slice(topicDtoSource.indexOf(`export class ${name} {`));
    return [...body.slice(0, body.indexOf('\n}')).matchAll(/^ {2}(\w+)\?: /gm)].map((match) => match[1]);
  };

  it("has the API's fields and name rule, so its pages read each one there is and the form refuses what the API would", () => {
    // Its tags are in one topic's answer, not in the list's: the pages show none.
    expect(dtoFields(topicDtoSource, 'export class TopicView {')).toEqual([...TOPIC_FIELDS]);
    expect(dtoFields(topicDtoSource, 'export class SubscriptionCountsView {')).toEqual(['confirmed', 'pending', 'deleted']);
    expect(dtoFields(topicDtoSource, 'export class SubscriptionView {')).toEqual([...SUBSCRIPTION_FIELDS]);
    const name = /^const NAME = '(.+)';$/m.exec(snsAttributesSource)?.[1].replace(/\\\\/g, '\\');
    expect(TOPIC_NAME.source).toBe(`^${name}$`);
  });

  it("edits the attributes the API takes, a topic's and a subscription's, within its bounds", () => {
    expect(optional('UpdateTopicDto').filter((field) => field !== 'tags').sort()).toEqual(Object.keys(topicForm({} as Topic)).sort());
    expect(optional('UpdateSubscriptionDto').sort()).toEqual(Object.keys(NEW_SUBSCRIPTION).filter((field) => !['protocol', 'endpoint'].includes(field)).sort());
    const bytes = (constant: string) => Number(new RegExp(`export const ${constant} = ([\\d_]+);`).exec(snsAttributesSource)?.[1].replace(/_/g, ''));
    expect({ min: bytes('MIN_MESSAGE_BYTES'), max: bytes('MAX_MESSAGE_BYTES') }).toEqual(LARGEST_MESSAGE);
  });
});

describe('a function reading a queue (ADR 0010)', () => {
  it("has the API's fields, Lambda's names, so the panels read each one there is", () => {
    expect(dtoFields(eventSourceDtoSource, 'export class EventSourceView {')).toEqual([...EVENT_SOURCE_FIELDS]);
    expect(eventSourceDtoSource).toContain(`export const REPORT_BATCH_ITEM_FAILURES = '${REPORT_BATCH_ITEM_FAILURES}';`);
  });

  it("refuses what the API would: a batch's size, its window and the batches at once within its bounds", () => {
    const bounds = (field: string) => {
      const declared = new RegExp(`@Min\\((\\d[\\d_]*)\\)\\s*@Max\\((\\d[\\d_]*)\\)\\s*${field}\\?:`).exec(eventSourceDtoSource);
      return [Number(declared?.[1].replace(/_/g, '')), Number(declared?.[2].replace(/_/g, ''))];
    };
    expect([bounds('batchSize'), bounds('maximumBatchingWindowInSeconds'), bounds('maximumConcurrency')]).toEqual([
      [BATCH_SIZE.min, BATCH_SIZE.max],
      [BATCHING_WINDOW.min, BATCHING_WINDOW.max],
      [MAXIMUM_CONCURRENCY.min, MAXIMUM_CONCURRENCY.max],
    ]);
    expect(filterCriteriaSource).toContain(`export const MAX_FILTERS = ${MAX_FILTERS};`);
  });
});

describe("a bucket's notifications (ADR 0010)", () => {
  it("has the API's names, S3's in JSON, and the events the API takes", () => {
    expect(dtoFields(bucketNotificationsDtoSource, 'export class NotificationConfigurationView {')).toEqual(['lambdaFunctionConfigurations', 'queueConfigurations', 'topicConfigurations']);
    expect(dtoFields(bucketNotificationsDtoSource, 'export class LambdaFunctionConfigurationDto extends ConfigurationDto {')).toEqual(['lambdaFunctionArn']);
    expect(dtoFields(bucketNotificationsDtoSource, 'export class QueueConfigurationDto extends ConfigurationDto {')).toEqual(['queueArn']);
    expect(dtoFields(bucketNotificationsDtoSource, 'export class TopicConfigurationDto extends ConfigurationDto {')).toEqual(['topicArn']);
    // Its other fields are optional, name?: type, which dtoFields doesn't read.
    const shared = bucketNotificationsDtoSource.slice(bucketNotificationsDtoSource.indexOf('class ConfigurationDto {'));
    expect([...shared.slice(0, shared.indexOf('\n}')).matchAll(/^ {2}(\w+)\??: /gm)].map((match) => match[1])).toEqual(['id', 'events', 'filter']);
    const events = /export const EVENT_TYPES = \[([\s\S]*?)\] as const;/.exec(bucketNotificationsSource)?.[1].match(/'[^']+'/g)?.map((quoted) => quoted.slice(1, -1));
    expect(events).toEqual([...NOTIFICATION_EVENTS]);
  });
});

describe("a customer's bucket and its access keys (ADR 0009)", () => {
  it("have the API's fields and name rule, so the page reads each one there is and the form refuses what the API would", () => {
    expect(dtoFields(storageDtoSource, 'export class BucketView {')).toEqual([...BUCKET_FIELDS]);
    expect(dtoFields(storageDtoSource, 'export class StorageKeyView {')).toEqual([...STORAGE_KEY_FIELDS]);
    expect(dtoFields(storageDtoSource, 'export class CreatedStorageKey extends StorageKeyView {')).toEqual(['secretAccessKey', 'endpoint', 'sqsEndpoint', 'sesEndpoint', 'lambdaEndpoint', 'snsEndpoint', 'region']);
    expect(/export const BUCKET_NAME = \/(.+)\/;/.exec(storageNamesSource)?.[1]).toBe(BUCKET_NAME.source);
    expect(/export const KEY_NAME = \/(.+)\/;/.exec(storageDtoSource)?.[1]).toBe(KEY_NAME.source);
    expect(/export const FUNCTION_ACCESS = \[(.+)\] as const;/.exec(storageKeySource)?.[1].match(/'[^']+'/g)?.map((quoted) => quoted.slice(1, -1))).toEqual([...FUNCTION_ACCESS]);
    expect(/export const ALL_FUNCTIONS = '(.+)';/.exec(storageKeySource)?.[1]).toBe(ALL_FUNCTIONS);
  });

  it("have the API's metrics, as CloudWatch names S3's, and their month on the Usage page", () => {
    expect(dtoFields(metricsDtoSource, 'class BucketMetricSeries {')).toEqual(['BucketSizeBytes', 'NumberOfObjects', ...BUCKET_REQUEST_METRICS]);
    expect(dtoFields(metricsDtoSource, 'class BucketStorageSeries {')).toEqual(['Average']);
    expect(dtoFields(metricsDtoSource, 'class BucketRequestSeries {')).toEqual(['Sum']);
    // A site's, as CloudWatch names a CloudFront distribution's.
    expect(dtoFields(metricsDtoSource, 'class SiteMetricSeries {')).toEqual([...SITE_METRICS]);
    expect(dtoFields(metricsDtoSource, 'class SiteShareSeries {')).toEqual(['Average']);
    expect(dtoFields(usageDtoSource, 'export class BucketUsageView {')).toEqual([...BUCKET_USAGE_FIELDS]);
    expect(dtoFields(usageDtoSource, 'export class MonthlyUsageView {')).toContain('buckets');
  });

  it("have the API's fields of a queue's month on the Usage page", () => {
    expect(dtoFields(usageDtoSource, 'export class QueueUsageView {')).toEqual([...QUEUE_USAGE_FIELDS]);
    expect(dtoFields(usageDtoSource, 'export class MonthlyUsageView {')).toContain('queues');
  });

  it("have the API's fields of a topic's month on the Usage page", () => {
    expect(dtoFields(usageDtoSource, 'export class TopicUsageView {')).toEqual([...TOPIC_USAGE_FIELDS]);
    expect(dtoFields(usageDtoSource, 'export class MonthlyUsageView {')).toContain('topics');
  });

  it("have the API's fields of a cache's month on the Usage page", () => {
    expect(dtoFields(usageDtoSource, 'export class CacheUsageView {')).toEqual([...CACHE_USAGE_FIELDS]);
    expect(dtoFields(usageDtoSource, 'export class MonthlyUsageView {')).toContain('caches');
  });

  it("have the API's fields of a domain's or an address's mail's month on the Usage page", () => {
    expect(dtoFields(usageDtoSource, 'export class EmailUsageView {')).toEqual([...EMAIL_USAGE_FIELDS]);
    expect(dtoFields(usageDtoSource, 'export class MonthlyUsageView {')).toContain('email');
  });
});

describe("a function's schedule", () => {
  it("has the API's fields and name rule, so the tab reads each one there is and the form refuses what the API would", () => {
    expect(dtoFields(scheduleDtoSource, 'export class ScheduleView {')).toEqual([...SCHEDULE_FIELDS]);
    expect(scheduleDtoSource).toContain(`export const SCHEDULE_NAME = ${SCHEDULE_NAME.toString()};`);
  });
});

/** The fields a form's body sends; none when the form is refused. */
const sentFields = (built: { body: object } | { problem: string }) => ('body' in built ? Object.keys(built.body) : ['refused: ' + built.problem]);

describe("a function's versions and aliases", () => {
  it("have the API's fields and an alias's name rule, so the Versions tab reads each one there is and the form refuses what the API would", () => {
    expect(dtoFields(versionsDtoSource, 'export class FunctionVersionView {')).toEqual([...VERSION_FIELDS]);
    expect(dtoFields(aliasesDtoSource, 'export class FunctionAliasView {')).toEqual([...ALIAS_FIELDS]);
    expect(aliasesDtoSource).toContain(`export const ALIAS_NAME = ${ALIAS_NAME.toString()};`);
  });

  it('are published, made, changed and rolled back with fields the API takes', () => {
    const form = { name: 'live', version: '3', shareVersion: '2', sharePercent: '10', description: 'The shop' };
    expect(dtoFields(versionsDtoSource, 'export class PublishVersionDto {')).toContain('description');
    expect(dtoFields(aliasesDtoSource, 'export class CreateAliasDto {')).toEqual(expect.arrayContaining(sentFields(aliasBody(form, true))));
    expect(dtoFields(aliasesDtoSource, 'export class UpdateAliasDto {')).toEqual(
      expect.arrayContaining([...sentFields(aliasBody(form, false)), ...Object.keys(rollbackBody({ revisionId: 'r-1' }, '2'))]),
    );
  });

  it('are named by a schedule and a queue reader with the field the API takes', () => {
    expect(dtoFields(scheduleDtoSource, 'export class CreateScheduleDto {')).toEqual(expect.arrayContaining(sentFields(scheduleOf({ ...emptyScheduleForm(), name: 'nightly', qualifier: 'live' }))));
    expect(dtoFields(eventSourceDtoSource, 'export class EventSourceSettingsDto {')).toEqual(expect.arrayContaining(sentFields(eventSourceBody({ ...eventSourceForm(), qualifier: '3' }))));
  });
});
