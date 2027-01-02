/**
 * L1: topics' SNS endpoint (ADR 0021), as AWS's clients call it: the requests
 * the AWS CLI, the SDK for JavaScript, boto3, kombu and Terraform's provider
 * signed and sent, recorded whole (hack/spikes/sns/recordings) and sent again
 * as they were, at their own time; then what the endpoint refuses, each in
 * SNS's words and under its name for it.
 */
import { ThrottlerStorage } from '@nestjs/throttler';
import { SignatureV4 } from '@smithy/signature-v4';
import { readFileSync, readdirSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { AccountStatus } from '../accounts/entities/account.entity';
import { InsufficientCreditException } from '../billing/credit-policy';
import { CreditService } from '../billing/credit.service';
import { MAX_PARAMETERS, QueryInput, QueryStructure } from '../common/query-protocol';
import { currentRequest } from '../common/request-context';
import { Sha256 } from '../common/test-fixtures';
import { onePlan, plan } from '../plans/test-fixtures';
import { KeyUses } from '../storage/key-uses.service';
import { ActiveKey, EXPIRED, StorageDirectory } from '../storage/storage-directory.service';
import { isSnsOperation } from './sns-api';
import { SnsFrontDoor } from './sns-front-door';
import { SnsCaller, SnsOperations } from './sns-operations';
import { TopicSigningKeys } from './topic-signing-keys.service';

interface Recorded {
  at: string;
  tool: string;
  service: string;
  method: string;
  target: string;
  operation: string;
  headers: Array<[string, string]>;
  body: string;
}

const RECORDINGS = join(__dirname, '../../../hack/spikes/sns/recordings');
const recorded: Recorded[] = readdirSync(RECORDINGS).flatMap((file) =>
  readFileSync(join(RECORDINGS, file), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Recorded)
    .filter(({ service, method }) => service === 'sns' && method === 'POST'),
);
const LIST = recorded.find(({ operation }) => operation === 'GetTopicAttributes')!;

/** The key the recordings are signed with, made up for them. */
const KEY: ActiveKey = {
  id: 'AKFFSPIKETOPICS23456',
  accountId: '000000000001',
  name: 'topics',
  functionId: null,
  buckets: null,
  queues: null,
  topics: null,
  functions: null,
  functionAccess: null,
  readOnly: false,
  secret: 'the-spike-s-own-secret-not-a-real-one',
};

/** The timers a server needs real: the clock alone is the recordings'. */
const REAL = ['nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'hrtime', 'performance', 'queueMicrotask'] as const;

describe("topics' SNS endpoint, as AWS's clients call it (L1)", () => {
  let frontDoor: SnsFrontDoor;
  let port: number;
  let key: ActiveKey | typeof EXPIRED | null;
  let status: AccountStatus;
  let view: ReturnType<typeof plan>;
  let throttled: boolean;
  let off: { storageDisabledAt?: Date; storageDisabledReason?: string };
  const touched: string[] = [];
  const admit = jest.fn<Promise<void>, [string]>();
  const note = jest.fn();
  const run = jest.fn<Promise<QueryStructure | undefined>, [string, QueryInput, SnsCaller]>();
  const byLink = jest.fn<Promise<QueryStructure | undefined>, [string, QueryInput]>();
  const certificate = jest.fn<Promise<string | null>, [string]>();
  const callers: Array<string | undefined> = [];

  beforeAll(async () => {
    const directory = { key: async () => key, account: async () => ({ id: KEY.accountId, status, planId: 'starter', ...off }), touch: (id: string) => void touched.push(id) } as unknown as StorageDirectory;
    const throttler = { increment: async () => ({ isBlocked: throttled, timeToBlockExpire: throttled ? 1 : 0 }) } as unknown as ThrottlerStorage;
    frontDoor = new SnsFrontDoor(directory, { run, byLink } as unknown as SnsOperations, { ...onePlan(), get: async () => view } as never, { admit } as unknown as CreditService, { note } as unknown as KeyUses, { certificate } as unknown as TopicSigningKeys, throttler);
    port = (await frontDoor.listen(0, '127.0.0.1')).port;
  });

  beforeEach(() => {
    [key, status, view, throttled] = [KEY, AccountStatus.ACTIVE, plan({ topics: 5 }), false];
    touched.length = 0;
    off = {};
    admit.mockReset().mockResolvedValue(undefined);
    note.mockReset();
    run.mockReset().mockResolvedValue({});
    byLink.mockReset().mockResolvedValue(undefined);
    certificate.mockReset().mockResolvedValue(null);
    callers.length = 0;
    jest.useFakeTimers({ doNotFake: [...REAL], now: new Date(LIST.at) });
  });

  afterEach(() => void jest.useRealTimers());
  afterAll(() => frontDoor.onModuleDestroy());

  /** A request sent as given: its answer's status, request ID and XML. */
  const send = ({ method, target, headers, body }: Pick<Recorded, 'method' | 'target' | 'headers' | 'body'>) =>
    new Promise<{ status: number; id: string; type: string; text: string }>((resolve, reject) => {
      const outgoing = httpRequest({ host: '127.0.0.1', port, method, path: target, headers: headers.flat() as never, setHost: false }, (response) => {
        let text = '';
        response.setEncoding('utf8').on('data', (chunk: string) => (text += chunk)).on('end', () => resolve({ status: response.statusCode ?? 0, id: String(response.headers['x-amzn-requestid']), type: String(response.headers['content-type']), text }));
      });
      outgoing.on('error', reject).end(Buffer.from(body, 'base64'));
    });
  const HOST: [string, string] = ['host', 'sns.example.com'];
  const get = (target: string, headers: Array<[string, string]> = []) => send({ method: 'GET', target, headers: [HOST, ...headers], body: '' });
  const errorOf = (text: string) => [/<Code>(.*)<\/Code>/.exec(text)?.[1], /<Message>(.*)<\/Message>/.exec(text)?.[1]];

  it('takes every request they signed, each in its own way, and runs its operation as the key', async () => {
    const taken: string[] = [];
    for (const sent of recorded) {
      jest.setSystemTime(new Date(sent.at));
      const answer = await send(sent);
      taken.push(`${sent.tool} ${sent.operation} ${answer.status}`);
    }

    // One of them asks for the push applications, which FF refuses by name.
    expect(taken).toEqual(recorded.map(({ tool, operation }) => `${tool} ${operation} ${isSnsOperation(operation) ? 200 : 400}`));
    expect(new Set(recorded.map(({ tool }) => tool.split('/')[0])).size).toBeGreaterThanOrEqual(4);
    expect(run.mock.calls.map(([operation]) => operation)).toEqual(recorded.map(({ operation }) => operation).filter(isSnsOperation));
    const nothingNamed = { buckets: null, queues: null, topics: null, functions: null, functionId: null, functionAccess: null };
    expect(run.mock.calls[0][2]).toEqual({ accountId: KEY.accountId, readOnly: false, plan: view, reach: nothingNamed, used: expect.any(Function), trace: undefined });
    run.mock.calls[0][2].used?.('GetTopicAttributes', 'orders');
    expect(note).toHaveBeenCalledWith({ key: KEY, service: 'sns', resource: 'orders', operation: 'GetTopicAttributes' });
    expect(new Set(touched)).toEqual(new Set([KEY.id]));
  });

  it("answers in SNS's XML, with the request's ID in it and in its header", async () => {
    run.mockResolvedValue({ Attributes: new Map([['DisplayName', 'Shop & co']]) });
    const { status: code, id, type, text } = await send(LIST);

    expect([code, type]).toEqual([200, 'text/xml']);
    expect(text).toContain('<GetTopicAttributesResult><Attributes><entry><key>DisplayName</key><value>Shop &#38; co</value></entry></Attributes></GetTopicAttributesResult>');
    expect(text).toContain(`<ResponseMetadata><RequestId>${id}</RequestId></ResponseMetadata>`);
  });

  it("gives anyone what a message names: the certificate of the key that signed it, and its links to unsubscribe and to confirm", async () => {
    certificate.mockResolvedValueOnce('-----BEGIN CERTIFICATE-----\n');
    const id = '0123456789abcdef'.repeat(2);
    expect(await get(`/SimpleNotificationService-${id}.pem`)).toMatchObject({ status: 200, type: 'application/x-pem-file', text: '-----BEGIN CERTIFICATE-----\n' });
    expect(certificate).toHaveBeenCalledWith(id);
    certificate.mockResolvedValueOnce(null);
    expect(errorOf((await get(`/SimpleNotificationService-${id}.pem`)).text)).toEqual(['NotFound', 'Certificate does not exist']);

    const arn = 'arn:aws:sns:tn-tunis-1:000000000001:orders:b6f5e924-dbb3-41c9-aa3b-589dbae0cfff';
    byLink.mockImplementation(async (operation) => {
      callers.push(currentRequest()?.actor?.id);
      return operation === 'ConfirmSubscription' ? { SubscriptionArn: arn } : undefined;
    });
    const { status: code, id: requestId, text } = await get(`/?Action=Unsubscribe&SubscriptionArn=${arn}`);
    expect([code, text.includes('<UnsubscribeResponse'), text.includes(`<RequestId>${requestId}</RequestId>`)]).toEqual([200, true, true]);
    expect((await get('/?Action=ConfirmSubscription&TopicArn=topic&Token=abc')).text).toContain(`<ConfirmSubscriptionResult><SubscriptionArn>${arn}</SubscriptionArn></ConfirmSubscriptionResult>`);
    expect(byLink.mock.calls.map(([operation, input]) => [operation, input.text('SubscriptionArn') ?? input.text('Token')])).toEqual([['Unsubscribe', arn], ['ConfirmSubscription', 'abc']]);
    expect(callers).toEqual(['unsubscribe_link', 'confirmation_link']);
    expect(run).not.toHaveBeenCalled();
  });

  it('asks a key for everything else: another operation in a link, another path, an unsigned POST, and a link that is signed', async () => {
    const link = '/?Action=Unsubscribe&SubscriptionArn=arn';
    const asked = [await get('/?Action=ListTopics'), await get('/'), await get('/SimpleNotificationService-1.pem'), await send({ method: 'POST', target: link, headers: [HOST], body: '' })];
    expect(asked.map(({ status: code, text }) => [code, errorOf(text)[0]])).toEqual(Array(4).fill([403, 'MissingAuthenticationToken']));
    const signed = [await get(link, [['authorization', 'AWS4-HMAC-SHA256 Credential=']]), await get(`${link}&X-Amz-Algorithm=AWS4-HMAC-SHA256`)];
    expect(signed.every(({ status: code }) => code === 403 || code === 400)).toBe(true);
    expect(byLink).not.toHaveBeenCalled();
  });

  it('refuses a request it cannot trust: unsigned, changed on its way, too old, or signed with a key that is unknown, past its end or of another service', async () => {
    const refused = async (sent: Parameters<typeof send>[0]) => {
      const { status: code, text } = await send(sent);
      return [code, errorOf(text)[0]];
    };
    const resigned = (from: RegExp, to: string) => ({ ...LIST, headers: LIST.headers.map(([name, value]): [string, string] => [name, name === 'Authorization' || name === 'authorization' ? value.replace(from, to) : value]) });

    expect(await refused({ ...LIST, headers: LIST.headers.filter(([name]) => name.toLowerCase() !== 'authorization') })).toEqual([403, 'MissingAuthenticationToken']);
    const changed = Buffer.from(LIST.body, 'base64').toString('utf8').replace('GetTopicAttributes', 'GetTopicAttributeS');
    expect(await refused({ ...LIST, body: Buffer.from(changed).toString('base64') })).toEqual([403, 'SignatureDoesNotMatch']);
    expect(await refused(resigned(/\/sns\/aws4_request/, '/sqs/aws4_request'))).toEqual([403, 'SignatureDoesNotMatch']);
    jest.setSystemTime(new Date(Date.parse(LIST.at) + 20 * 60_000));
    expect(await refused(LIST)).toEqual([403, 'SignatureDoesNotMatch']);
    jest.setSystemTime(new Date(LIST.at));
    key = null;
    expect(await refused(LIST)).toEqual([403, 'InvalidClientTokenId']);
    key = EXPIRED;
    expect(await refused(LIST)).toEqual([403, 'ExpiredToken']);
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses an account that isn't active, a plan without topics, and a request over its rate, saying which", async () => {
    status = AccountStatus.SUSPENDED;
    expect(errorOf((await send(LIST)).text)).toEqual(['AuthorizationError', 'The account is suspended: its topics answer no key.']);
    status = AccountStatus.ACTIVE;
    off = { storageDisabledAt: new Date(LIST.at), storageDisabledReason: 'a test' };
    expect(errorOf((await send(LIST)).text)).toEqual(['AuthorizationError', 'FF turned the account&#39;s databases, buckets, queues and topics off: a test']);
    off = {};
    view = plan({ topics: 0 });
    expect(errorOf((await send(LIST)).text)).toEqual(['AuthorizationError', `The ${view.name} plan has no topics.`]);
    view = plan({ topics: 1 });
    throttled = true;
    expect(errorOf((await send(LIST)).text)).toEqual(['Throttling', `Rate exceeded: the ${view.name} plan allows 100 requests to the topics a second.`]);
    expect(run).not.toHaveBeenCalled();
  });

  describe('once the key is known to be good', () => {
    /** Signatures are the recordings' alone: here the directory's key checks one over whatever form is given. */
    const answer = async (form: string) => {
      const signer = new SignatureV4({ service: 'sns', region: 'tn-tunis-1', credentials: { accessKeyId: KEY.id, secretAccessKey: KEY.secret }, sha256: Sha256 });
      const signed = await signer.sign(
        { method: 'POST', protocol: 'http:', hostname: '127.0.0.1', port, path: '/', query: {}, headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/x-www-form-urlencoded' }, body: form },
        { signingDate: new Date(LIST.at) },
      );
      const { status: code, text } = await send({ method: 'POST', target: '/', headers: [...Object.entries(signed.headers), ['content-length', String(Buffer.byteLength(form))]], body: Buffer.from(form).toString('base64') });
      return [code, ...errorOf(text)];
    };

    it("names an operation FF doesn't have, and says why; one SNS doesn't have, in SNS's words", async () => {
      expect(await answer('Action=SetSMSAttributes&Version=2010-03-31')).toEqual([400, 'InvalidAction', 'FF&#39;s topics don&#39;t offer SetSMSAttributes: FF sends no text messages.']);
      expect(await answer('Action=MakeTopic&Version=2010-03-31')).toEqual([400, 'InvalidAction', 'Could not find operation MakeTopic for version 2010-03-31']);
      expect(await answer('Action=Publish&Version=2009-01-01')).toEqual([400, 'InvalidAction', 'Could not find operation Publish for version 2009-01-01']);
      expect(await answer('')).toEqual([400, 'InvalidAction', 'Could not find operation  for version 2010-03-31']);
    });

    it('asks for credit to publish, and for that alone', async () => {
      admit.mockRejectedValue(
        new InsufficientCreditException(
          { currency: 'TND', exponent: 3, balanceMinor: -40_000n, belowBufferSince: new Date('2026-10-17T10:33:00Z') },
          { bufferMinor: 1000n, graceMs: 24 * 3_600_000, shadow: false },
          { state: 'stopped', invokesStopAt: new Date('2026-10-18T10:33:00Z') },
        ),
      );

      for (const action of ['Publish', 'PublishBatch']) {
        expect(await answer(`Action=${action}`)).toEqual([403, 'AuthorizationError', 'The account is out of credit: its topics are read and changed, and publishing waits for credit.']);
      }
      expect(run).not.toHaveBeenCalled();
      expect((await answer('Action=Subscribe'))[0]).toBe(200);
      expect(admit).toHaveBeenCalledTimes(2);
    });

    it("refuses a form it can't read, and an input without what the operation requires", async () => {
      expect(await answer('Action=Publish&Message=100%')).toEqual([400, 'MalformedQueryString', expect.stringContaining('begins no escape')]);
      expect(await answer(`Action=Publish&${'a=&'.repeat(MAX_PARAMETERS)}`)).toEqual([400, 'MalformedQueryString', `The request has more than ${MAX_PARAMETERS} parameters.`]);
      run.mockImplementation(async (_operation, input) => ({ MessageId: input.required('TopicArn') }));
      expect(await answer('Action=Publish&Message=a')).toEqual([400, 'InvalidParameter', 'Invalid parameter: TopicArn Reason: no value for required parameter']);
    });

    it("answers a failure of FF's as SNS's own, without what failed, which the log has", async () => {
      const logged = jest.spyOn((frontDoor as unknown as { logger: { error: () => void } }).logger, 'error').mockReturnValue(undefined);
      run.mockRejectedValue(new Error('the database went away'));

      expect(await answer('Action=ListTopics')).toEqual([500, 'InternalError', 'We encountered an internal error. Please try again.']);
      expect(logged).toHaveBeenCalledWith(expect.stringMatching(/^An SNS request failed \(request [0-9a-f-]{36}\): the database went away$/), expect.any(String));
      logged.mockRestore();
    });
  });
});
