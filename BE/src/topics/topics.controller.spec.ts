/**
 * L1: the routes of customers' topics in FF's API: who may call each, and
 * what the bodies may hold, through HTTP.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AccountStatus } from '../accounts/entities/account.entity';
import { Principal } from '../auth/principal';
import { ACTIVE_ACCOUNT, ROLES, SCOPE } from '../auth/route-rules';
import { DEFAULT_PLAN } from '../plans/plan-limits';
import { SubscriptionsController, TopicsController } from './topics.controller';
import { TopicsService } from './topics.service';

const ACCOUNT = '000000000001';
const ID = '10f57157-fc38-4da9-a113-4de7e12d05dd';
const QUEUE = 'arn:aws:sqs:tn-tunis-1:000000000001:mail';
const reflector = new Reflector();
const rules = (method: object) => ({
  roles: reflector.get<string[] | undefined>(ROLES, method as never) ?? 'anyone',
  activeAccount: reflector.get<boolean | undefined>(ACTIVE_ACCOUNT, method as never) ?? false,
  scope: reflector.get<string | undefined>(SCOPE, method as never) ?? 'no key',
});

describe('/topics and /subscriptions (L1)', () => {
  const topics = {
    list: jest.fn(async () => []),
    create: jest.fn(async () => ({})),
    get: jest.fn(async () => ({})),
    update: jest.fn(async () => ({})),
    remove: jest.fn(async () => undefined),
    publish: jest.fn(async () => ({ messageId: 'm' })),
    subscriptions: jest.fn(async () => []),
    subscribe: jest.fn(async () => ({})),
    subscription: jest.fn(async () => ({})),
    updateSubscription: jest.fn(async () => ({})),
    unsubscribe: jest.fn(async () => undefined),
  };
  const principal: Principal = { accountId: ACCOUNT, accountStatus: AccountStatus.ACTIVE, planId: DEFAULT_PLAN, role: 'developer' };
  let app: INestApplication;
  let baseUrl: string;
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${baseUrl}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, message: text ? (JSON.parse(text) as { message?: string | string[] }).message : undefined };
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [TopicsController, SubscriptionsController],
      providers: [{ provide: TopicsService, useValue: topics }],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.use((req: { principal?: Principal }, _res: unknown, next: () => void) => {
      req.principal = principal;
      next();
    });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true })); // as main.ts
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  afterAll(() => app.close());
  beforeEach(() => jest.clearAllMocks());

  it('lets every member read them, writers change them, make them, subscribe and publish in an active account, and delete in any', () => {
    const [topic, subscription] = [TopicsController.prototype, SubscriptionsController.prototype];
    for (const handler of [topic.list, topic.get, topic.subscriptions, subscription.get]) expect(rules(handler)).toEqual({ roles: 'anyone', activeAccount: false, scope: 'topics:read' });
    for (const handler of [topic.create, topic.publish, topic.subscribe]) expect(rules(handler)).toEqual({ roles: ['owner', 'developer'], activeAccount: true, scope: 'topics:write' });
    for (const handler of [topic.update, topic.remove, subscription.update, subscription.remove]) expect(rules(handler)).toEqual({ roles: ['owner', 'developer'], activeAccount: false, scope: 'topics:write' });
  });

  it("takes a topic's name and SNS's attributes, and passes them on", async () => {
    const body = { name: 'orders', displayName: 'Orders', signatureVersion: '2', maximumMessageSize: 1024, policy: { Statement: [] }, tags: { team: 'shop' } };
    expect((await call('POST', '/topics', body)).status).toBe(201);
    expect(topics.create).toHaveBeenCalledWith(principal, body);
    expect((await call('PATCH', '/topics/orders', { policy: null, displayName: '' })).status).toBe(200);
    expect(topics.update).toHaveBeenCalledWith(principal, 'orders', { policy: null, displayName: '' });
    expect((await call('DELETE', '/topics/orders')).status).toBe(204);
    expect(topics.remove).toHaveBeenCalledWith(principal, 'orders');
  });

  it('takes a message to publish, and a subscription by its ID', async () => {
    const message = { message: 'hello', subject: 'A subject', attributes: { item: { dataType: 'String', stringValue: 'harissa' } }, messageGroupId: 'customer-42' };
    expect((await call('POST', '/topics/orders/publish', message)).status).toBe(201);
    expect(topics.publish).toHaveBeenCalledWith(principal, 'orders', message);
    const subscription = { protocol: 'sqs', endpoint: QUEUE, rawMessageDelivery: true, filterPolicy: { store: ['tunis'], price: [{ numeric: ['>=', 100] }] }, filterPolicyScope: 'MessageBody' };
    expect((await call('POST', '/topics/orders/subscriptions', subscription)).status).toBe(201);
    expect(topics.subscribe).toHaveBeenCalledWith(principal, 'orders', subscription);
    expect((await call('PATCH', `/subscriptions/${ID}`, { rawMessageDelivery: false })).status).toBe(200);
    expect(topics.updateSubscription).toHaveBeenCalledWith(principal, ID, { rawMessageDelivery: false });
    expect((await call('PATCH', `/subscriptions/${ID}`, { filterPolicy: null })).status).toBe(200);
    expect(topics.updateSubscription).toHaveBeenLastCalledWith(principal, ID, { filterPolicy: null });
    expect((await call('DELETE', `/subscriptions/${ID}`)).status).toBe(204);
    expect((await call('GET', '/subscriptions/last')).status).toBe(400);
  });

  it.each([
    ['POST', '/topics', { name: 'my orders' }, "name must be 1 to 256 letters, digits, hyphens and underscores, a FIFO topic's ending with .fifo"],
    ['POST', '/topics', { name: 'orders', signatureVersion: '3' }, 'signatureVersion must be one of the following values: 1, 2'],
    ['POST', '/topics', { name: 'orders', maximumMessageSize: 1023 }, 'maximumMessageSize must not be less than 1024'],
    ['PATCH', '/topics/orders', { name: 'other' }, 'property name should not exist'],
    ['POST', '/topics/orders/publish', {}, 'message must be a string'],
    ['POST', '/topics/orders/publish', { message: 'hello', messageStructure: 'xml' }, 'messageStructure must be one of the following values: json'],
    ['POST', '/topics/orders/subscriptions', { protocol: 'sqs', endpoint: '' }, 'endpoint must be longer than or equal to 1 characters'],
    ['PATCH', `/subscriptions/${ID}`, { filterPolicy: ['tunis'] }, 'filterPolicy must be an object'],
    ['PATCH', `/subscriptions/${ID}`, { filterPolicyScope: 'Body' }, 'filterPolicyScope must be one of the following values: MessageAttributes, MessageBody'],
  ])('refuses %s %s with %j', async (method, path, body, reason) => {
    const { status, message } = await call(method, path, body);
    expect([status, [message].flat()]).toEqual([400, expect.arrayContaining([reason])]);
  });
});
