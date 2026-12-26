/**
 * L1: Lambda's endpoint, as AWS's tools call it: requests signed for lambda
 * by the account's keys, each checked as its operation needs (the signature,
 * the key, its level with the function, its account's state, the function's
 * account), changes counted with FF's API's, each answer with its request ID
 * and each refusal in Lambda's shape; then the requests the AWS CLI, AWS's SDK
 * for JavaScript, boto3, and Terraform's provider with OpenTofu and with
 * Terraform sent the spike's endpoint (hack/spikes/lambda/recordings),
 * replayed as they were signed.
 */
import { BadRequestException, ConflictException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ThrottlerStorage } from '@nestjs/throttler';
import { SignatureV4 } from '@smithy/signature-v4';
import { readFileSync, readdirSync } from 'node:fs';
import { IncomingHttpHeaders, OutgoingHttpHeaders, request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { AccountStatus } from '../accounts/entities/account.entity';
import { currentRequest } from '../common/request-context';
import { Sha256 } from '../common/test-fixtures';
import { EncryptionService } from '../encryption/encryption.service';
import { DEVELOPMENT_KEY } from '../encryption/key-ring';
import { Function } from '../functions/entities/function.entity';
import { FunctionsService } from '../functions/functions.service';
import { DEFAULT_PLAN_NAME, onePlan, plan } from '../plans/test-fixtures';
import { ActiveKey, EXPIRED, StorageDirectory } from '../storage/storage-directory.service';
import { CODE_LINK_MS, LambdaCodeLinks } from './lambda-code-links';
import { LambdaFrontDoor } from './lambda-front-door';
import { LambdaCall, LambdaCaller, LambdaHandler, LambdaOperations, operationOf } from './lambda-operations';
import { ACCOUNT, REGION, accessKey } from './test-fixtures';
import { DEFAULT_PLAN } from '../plans/plan-limits';

const ARN = `arn:aws:lambda:${REGION}:${ACCOUNT}:function`;

const WRITER = accessKey('AKFFWRITERAAAAAAAAAA', { name: 'deploy', functions: ['*'], functionAccess: 'write' });
const READER = accessKey('AKFFREADERAAAAAAAAAA', { name: 'reader', functions: ['orders'], functionAccess: 'read' });
const INVOKER = accessKey('AKFFINVOKERAAAAAAAAA', { functions: ['orders'], functionAccess: 'invoke' });
/** A key to the account's buckets, queues and mail, as every key made before keys reached functions. */
const STORAGE = accessKey('AKFFSTORAGEAAAAAAAAA');
const FUNCTION_KEY = accessKey('AKFFFUNCTIONAAAAAAAA', { functionId: 'f-billing' });
const OTHERS = accessKey('AKFFOTHERSAAAAAAAAAA', { accountId: '000000000002', name: 'deploy', functions: ['*'], functionAccess: 'write' });
/** A function's key past its end, which the directory says so of. */
const PAST = 'AKFFPASTAAAAAAAAAAAA';

/** The spike's own key, made up, which its recordings are signed with, in the account its ARNs name. */
const SPIKE = accessKey('AKFFSPIKELAMBDA23456', { accountId: '123456789012', functions: ['*'], functionAccess: 'write', secret: 'the-spike-s-own-secret-not-a-real-one' });

const fn = (accountId: string, name: string): Function => Object.assign(new Function(), { id: `f-${name}`, accountId, name });

type AccountRow = Awaited<ReturnType<StorageDirectory['account']>>;

/** Headers in their order and case, names and values in turn: Node sends such a list as it is, which its types don't say. */
const inOrder = (headers: Array<[string, string]>): OutgoingHttpHeaders => headers.flat() as unknown as OutgoingHttpHeaders;

interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

describe("Lambda's endpoint (L1)", () => {
  let frontDoor: LambdaFrontDoor;
  let port: number;
  let accounts: Map<string, AccountRow>;
  let throttled: boolean;
  /** The throttler's keys counted, in order. */
  let counted: string[];
  /** The operations built, and what each was given; none built answers that FF doesn't offer it yet. */
  let built: Map<string, LambdaHandler>;
  let calls: Array<{ call: LambdaCall; caller: LambdaCaller }>;
  const touched: string[] = [];

  const directory = {
    key: async (id: string) => (id === PAST ? EXPIRED : ([WRITER, READER, INVOKER, STORAGE, FUNCTION_KEY, OTHERS, SPIKE].find((candidate) => candidate.id === id) ?? null)),
    account: async (id: string) => accounts.get(id) ?? null,
    touch: (id: string) => void touched.push(id),
  } as unknown as StorageDirectory;
  const functions = {
    // The account's two functions, orders and billing; the spike's account has every function its tools named.
    findAll: jest.fn(async (accountId: string, name: string) =>
      (accountId === ACCOUNT && ['orders', 'billing'].includes(name)) || accountId === SPIKE.accountId ? [fn(accountId, name)] : [],
    ),
    // The code a link names: orders' and its version 3's; any other function is gone.
    code: jest.fn(async (accountId: string, id: string, { version }: { version?: number } = {}) => {
      if (accountId !== ACCOUNT || id !== 'f-orders' || (version !== undefined && version !== 3)) throw new NotFoundException('gone');
      return { name: 'orders', zip: Buffer.from(version === undefined ? 'PK latest' : 'PK version 3') };
    }),
  } as unknown as FunctionsService;
  const config = new ConfigService({ lambda: { region: REGION, base: 'http://lambda.ff.test' }, encryption: { keys: [DEVELOPMENT_KEY] } });
  const links = new LambdaCodeLinks(new EncryptionService(config), config);
  const operations = { handler: (name: string) => built.get(name) } as unknown as LambdaOperations;
  const throttler = {
    increment: async (counter: string) => {
      counted.push(counter);
      return { totalHits: 1, timeToExpire: 60, isBlocked: throttled, timeToBlockExpire: throttled ? 42 : 0 };
    },
  } as unknown as ThrottlerStorage;

  /** An operation built: it answers 200 with what it was given, the call and its caller kept for the test. */
  const recording: LambdaHandler = async (call, caller) => {
    calls.push({ call, caller });
    return { status: 200, document: { operation: call.operation.name, named: caller.named ?? null, functionId: caller.function_?.id ?? null } };
  };
  const build = (...names: string[]) => names.forEach((name) => built.set(name, recording));

  beforeAll(async () => {
    frontDoor = new LambdaFrontDoor(config, directory, functions, operations, links, onePlan(plan({ writesPerMinute: 3 })), throttler);
    port = (await frontDoor.listen(0, '127.0.0.1')).port;
  });

  beforeEach(() => {
    const active = (id: string): [string, AccountRow] => [id, { id, status: AccountStatus.ACTIVE, planId: DEFAULT_PLAN, storageDisabledAt: null, storageDisabledReason: null, bucketStorageNotice: null }];
    accounts = new Map([active(ACCOUNT), active('000000000002'), active(SPIKE.accountId)]);
    throttled = false;
    counted = [];
    built = new Map();
    calls = [];
  });

  afterAll(() => frontDoor.onModuleDestroy());

  /** Sends a request as it goes on the wire, its path escaped as sent, with these headers. */
  function raw(method: string, target: string, headers: Record<string, string> | Array<[string, string]>, body: Buffer = Buffer.alloc(0)): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port, method, path: target, headers: Array.isArray(headers) ? inOrder(headers) : headers }, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} });
        });
      });
      request.on('error', reject);
      request.end(body);
    });
  }

  /**
   * Sends a request signed as AWS's signers sign Lambda's: for lambda, with
   * the key's secret unless another is given, its path escaped once more.
   */
  async function send(
    method: string,
    target: string,
    { as = WRITER, body = '', secret = as.secret, sessionToken, escapePath = true }: { as?: ActiveKey; body?: string; secret?: string; sessionToken?: string; escapePath?: boolean } = {},
  ): Promise<Answer> {
    const [path, rawQuery = ''] = target.split('?');
    const signer = new SignatureV4({ service: 'lambda', region: REGION, credentials: { accessKeyId: as.id, secretAccessKey: secret, sessionToken }, sha256: Sha256, uriEscapePath: escapePath });
    const host = `127.0.0.1:${port}`;
    const headers: Record<string, string> = { host, ...(body ? { 'content-type': 'application/json' } : {}) };
    const signed = await signer.sign({ method, protocol: 'http:', hostname: '127.0.0.1', port, path, query: Object.fromEntries(new URLSearchParams(rawQuery)), headers, body });
    return raw(method, target, signed.headers, Buffer.from(body));
  }

  const refusal = (answer: Answer) => [answer.status, answer.headers['x-amzn-errortype'], answer.body.message];

  describe("a link to a function's code, as GetFunction gives it", () => {
    /** Asks for a link, unsigned, as anyone with it may: its status, its type, its body as text. */
    async function open(link: string): Promise<[number, string | null, string]> {
      const answer = await fetch(`http://127.0.0.1:${port}${new URL(link).pathname}`);
      return [answer.status, answer.headers.get('content-type'), await answer.text()];
    }
    const s3Error = (code: string, message: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code><Message>${message}</Message></Error>`;

    it("answers the zip, unsigned, at the endpoint's /code/{token}: $LATEST's, or a version's", async () => {
      const latest = links.linkFor({ accountId: ACCOUNT, functionId: 'f-orders' });

      expect(latest).toMatch(/^http:\/\/lambda\.ff\.test\/code\/[A-Za-z0-9_-]+$/);
      expect(await open(latest)).toEqual([200, 'application/zip', 'PK latest']);
      expect(await open(links.linkFor({ accountId: ACCOUNT, functionId: 'f-orders', version: 3 }))).toEqual([200, 'application/zip', 'PK version 3']);
    });

    it('refuses one past its 10 minutes, and one FF never made or that was changed, as S3 refuses a link', async () => {
      const old = links.linkFor({ accountId: ACCOUNT, functionId: 'f-orders' }, new Date(Date.now() - CODE_LINK_MS - 1000));
      const good = links.linkFor({ accountId: ACCOUNT, functionId: 'f-orders' });
      const token = new URL(good).pathname.slice('/code/'.length);
      const changed = `${good.slice(0, -token.length)}${token.slice(0, 40)}${token[40] === 'A' ? 'B' : 'A'}${token.slice(41)}`;

      expect(await open(old)).toEqual([403, 'application/xml', s3Error('AccessDenied', 'Request has expired')]);
      expect(await open(changed)).toEqual([403, 'application/xml', s3Error('AccessDenied', "The link isn't one that GetFunction gave.")]);
      expect(await open('http://lambda.ff.test/code/bm90LW9uZS1vZi1mZnM')).toEqual([403, 'application/xml', s3Error('AccessDenied', "The link isn't one that GetFunction gave.")]);
    });

    it("refuses one to an account no longer active, and answers 404 for a function or a version gone since", async () => {
      accounts.set(ACCOUNT, { ...(accounts.get(ACCOUNT) as NonNullable<AccountRow>), status: AccountStatus.SUSPENDED });
      expect(await open(links.linkFor({ accountId: ACCOUNT, functionId: 'f-orders' }))).toEqual([403, 'application/xml', s3Error('AccessDenied', 'The account is suspended: its code answers no link.')]);
      accounts.set(ACCOUNT, { ...(accounts.get(ACCOUNT) as NonNullable<AccountRow>), status: AccountStatus.ACTIVE });

      const gone = s3Error('NoSuchKey', 'The function, or its version, is gone since the link was given.');
      expect(await open(links.linkFor({ accountId: ACCOUNT, functionId: 'f-billing' }))).toEqual([404, 'application/xml', gone]);
      expect(await open(links.linkFor({ accountId: ACCOUNT, functionId: 'f-orders', version: 2 }))).toEqual([404, 'application/xml', gone]);
    });
  });

  describe('answers', () => {
    it("an operation it offers but hasn't built yet, in Lambda's shape: 400 UnknownOperationException, its request ID, its type in the header", async () => {
      const answer = await send('GET', '/2015-03-31/functions/orders/aliases');

      expect(refusal(answer)).toEqual([400, 'UnknownOperationException', "FF doesn't offer ListAliases of Lambda's API yet."]);
      expect(answer.body.Type).toBe('User');
      expect(answer.headers['x-amzn-requestid']).toMatch(/^[0-9a-f-]{36}$/);
      expect(answer.headers['content-type']).toBe('application/json');
    });

    it("one of Lambda's other operations, by its name, once the key is known to be good, and what FF offers instead where it does", async () => {
      expect(refusal(await send('GET', '/2018-10-31/layers'))).toEqual([
        400,
        'UnknownOperationException',
        "FF doesn't offer ListLayers of Lambda's API yet. A function's zip carries its libraries.",
      ]);
      expect(refusal(await send('PUT', '/2024-08-31/functions/orders/recursion-config', { body: '{"RecursiveLoop": "Allow"}' }))).toEqual([
        400,
        'UnknownOperationException',
        "FF doesn't offer PutFunctionRecursionConfig of Lambda's API yet.",
      ]);
      expect(refusal(await send('PUT', '/2019-09-30/functions/orders/provisioned-concurrency?Qualifier=live', { body: '{"ProvisionedConcurrentExecutions": 2}' }))[2]).toBe(
        "FF doesn't offer PutProvisionedConcurrencyConfig of Lambda's API yet. FF keeps a function's instances warm with its minInstances, in FF's API (PUT /functions/{id}/scaling-config).",
      );
      // Unsigned, it is a request without a signature first: an unsigned request learns nothing.
      expect(refusal(await raw('GET', '/2018-10-31/layers', {}))[1]).toBe('MissingAuthenticationTokenException');
    });

    it('one of two at a path, by its query, as Lambda tells them', async () => {
      const arn = encodeURIComponent(`arn:aws:lambda:${REGION}:${ACCOUNT}:layer:shared:1`);

      expect(refusal(await send('GET', `/2018-10-31/layers?find=LayerVersion&Arn=${arn}`))[2]).toMatch(/^FF doesn't offer GetLayerVersionByArn of Lambda's API yet\./);
      expect(refusal(await send('GET', '/2019-09-30/functions/orders/provisioned-concurrency?List=ALL'))[2]).toMatch(/^FF doesn't offer ListProvisionedConcurrencyConfigs /);
      expect(refusal(await send('GET', '/2019-09-30/functions/orders/provisioned-concurrency?Qualifier=live'))[2]).toMatch(/^FF doesn't offer GetProvisionedConcurrencyConfig /);
    });

    it("a request that is none of Lambda's operations, by its method and its path", async () => {
      expect(refusal(await send('GET', '/2018-10-31/layerz'))).toEqual([400, 'UnknownOperationException', "FF doesn't offer this operation of Lambda's API yet: GET /2018-10-31/layerz."]);
    });

    it('an operation it has, given the function as named: by its name, its ARN or its partial ARN, its qualifier from the name or the query', async () => {
      build('GetFunction');
      const named = async (target: string) => (await send('GET', target)).body;

      expect(await named('/2015-03-31/functions/orders')).toEqual({ operation: 'GetFunction', named: { name: 'orders' }, functionId: 'f-orders' });
      expect(await named(`/2015-03-31/functions/${encodeURIComponent(`${ARN}:orders:live`)}`)).toMatchObject({ named: { name: 'orders', qualifier: 'live' }, functionId: 'f-orders' });
      expect(await named(`/2015-03-31/functions/${encodeURIComponent(`${ACCOUNT}:function:orders`)}?Qualifier=3`)).toMatchObject({ named: { name: 'orders', qualifier: '3' } });
      expect(await named('/2015-03-31/functions/orders?Qualifier=%24LATEST')).toMatchObject({ named: { name: 'orders' } });
      // The SDKs' signers escape a name's colon; the path then holds %3A, which is signed as %253A.
      expect(await named('/2015-03-31/functions/orders%3Alive')).toMatchObject({ named: { name: 'orders', qualifier: 'live' } });
    });

    it("another account's function as one that doesn't exist, by its name or by its ARN, and another region's", async () => {
      build('GetFunction');

      expect(refusal(await send('GET', '/2015-03-31/functions/orders', { as: OTHERS }))).toEqual([
        404,
        'ResourceNotFoundException',
        'Function not found: arn:aws:lambda:tn-tunis-1:000000000002:function:orders',
      ]);
      expect(refusal(await send('GET', `/2015-03-31/functions/${encodeURIComponent('arn:aws:lambda:tn-tunis-1:000000000002:function:orders:live')}`))).toEqual([
        404,
        'ResourceNotFoundException',
        'Function not found: arn:aws:lambda:tn-tunis-1:000000000002:function:orders:live',
      ]);
      expect(refusal(await send('GET', `/2015-03-31/functions/${encodeURIComponent(`arn:aws:lambda:eu-west-3:${ACCOUNT}:function:orders`)}`))[2]).toBe(
        `Function not found: arn:aws:lambda:eu-west-3:${ACCOUNT}:function:orders`,
      );
      expect(refusal(await send('GET', '/2015-03-31/functions/nothing'))).toEqual([404, 'ResourceNotFoundException', `Function not found: ${ARN}:nothing`]);
      expect(calls).toEqual([]);
    });

    it('an unexpected failure as ServiceException, the service at fault, and logs it', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      built.set('GetFunction', async () => {
        throw new Error('the database went away');
      });

      const answer = await send('GET', '/2015-03-31/functions/orders');

      expect(refusal(answer)).toEqual([500, 'ServiceException', 'The AWS Lambda service encountered an internal error.']);
      expect(answer.body.Type).toBe('Service');
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('the database went away'), expect.any(String));
      logged.mockRestore();
    });

    it("a refusal of FF's services as FF's API answers it, under Lambda's name for its status, and logs none", async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const throwing = (error: Error) => built.set('GetFunction', async () => Promise.reject(error));

      throwing(new BadRequestException(['Send code or codeSha256, not both', 'memory must be a number']));
      expect(refusal(await send('GET', '/2015-03-31/functions/orders'))).toEqual([400, 'InvalidParameterValueException', 'Send code or codeSha256, not both; memory must be a number']);
      throwing(new ConflictException('A function named orders exists'));
      expect(refusal(await send('GET', '/2015-03-31/functions/orders'))).toEqual([409, 'ResourceConflictException', 'A function named orders exists']);
      throwing(new NotFoundException('Function f-orders not found'));
      expect(refusal(await send('GET', '/2015-03-31/functions/orders'))).toEqual([404, 'ResourceNotFoundException', 'Function f-orders not found']);
      // A refusal that names its error as Lambda's model does keeps that name.
      throwing(new BadRequestException({ statusCode: 400, error: 'CodeStorageExceededException', message: `The ${DEFAULT_PLAN_NAME} plan keeps 75 MB of code an account` }));
      expect(refusal(await send('GET', '/2015-03-31/functions/orders'))).toEqual([400, 'CodeStorageExceededException', `The ${DEFAULT_PLAN_NAME} plan keeps 75 MB of code an account`]);
      throwing(new ServiceUnavailableException("The code registry can't be reached: nothing changed, try again in a moment"));
      const answer = await send('GET', '/2015-03-31/functions/orders');
      expect(refusal(answer)).toEqual([503, 'ServiceException', "The code registry can't be reached: nothing changed, try again in a moment"]);
      expect(answer.body.Type).toBe('Service');
      expect(logged).not.toHaveBeenCalled();
      logged.mockRestore();
    });
  });

  describe("a key's level with the function", () => {
    beforeEach(() => build('GetFunction', 'Invoke', 'DeleteFunction', 'CreateFunction', 'ListFunctions', 'TagResource', 'ListEventSourceMappings', 'GetEventSourceMapping', 'CreateEventSourceMapping'));
    const status = async (method: string, target: string, as: ActiveKey, body = '') => {
      const answer = await send(method, target, { as, body });
      return answer.status === 200 ? 200 : `${answer.status} ${String(answer.body.message)}`;
    };

    it('reads at read, invokes too at invoke, changes too at write', async () => {
      const at = (as: ActiveKey) => Promise.all([status('GET', '/2015-03-31/functions/orders', as), status('POST', '/2015-03-31/functions/orders/invocations', as), status('DELETE', '/2015-03-31/functions/orders', as)]);

      expect(await at(READER)).toEqual([
        200,
        '403 The access key reader (AKFFREADERAAAAAAAAAA) may read the function orders, not invoke it.',
        '403 The access key reader (AKFFREADERAAAAAAAAAA) may read the function orders, not change it.',
      ]);
      expect(await at(INVOKER)).toEqual([200, 200, '403 The access key AKFFINVOKERAAAAAAAAA may invoke the function orders, not change it.']);
      expect(await at(WRITER)).toEqual([200, 200, 200]);
    });

    it("refuses a key that doesn't reach the function, one that reaches none, as AccessDeniedException, whether the function exists or not", async () => {
      const denied = await send('GET', '/2015-03-31/functions/billing', { as: READER });

      expect(refusal(denied)).toEqual([403, 'AccessDeniedException', "The access key reader (AKFFREADERAAAAAAAAAA) doesn't reach the function billing."]);
      expect(await status('GET', '/2015-03-31/functions/nothing', READER)).toBe("403 The access key reader (AKFFREADERAAAAAAAAAA) doesn't reach the function nothing.");
      expect(await status('GET', '/2015-03-31/functions/orders', STORAGE)).toBe("403 The access key AKFFSTORAGEAAAAAAAAA doesn't reach the function orders.");
      expect(await status('GET', '/2015-03-31/functions/', STORAGE)).toBe('403 The access key AKFFSTORAGEAAAAAAAAA reaches no function: ListFunctions needs a key that does.');
    });

    it("lets a function's own key invoke its account's functions, and nothing else", async () => {
      expect(await Promise.all(['orders', 'billing'].map((name) => status('POST', `/2015-03-31/functions/${name}/invocations`, FUNCTION_KEY)))).toEqual([200, 200]);
      expect(await status('GET', '/2015-03-31/functions/orders', FUNCTION_KEY)).toBe(
        "403 A function's own key invokes its account's functions and does nothing else with them: GetFunction needs an access key that may read them.",
      );
      expect(await status('GET', '/2015-03-31/functions/', FUNCTION_KEY)).toBe(
        "403 A function's own key invokes its account's functions and does nothing else with them: ListFunctions needs an access key that may read them.",
      );
    });

    it("reads the function from the body, a list's query, or a tag's resource, which must be an ARN; the account's operations ask a key that reaches functions", async () => {
      expect(await status('POST', '/2015-03-31/functions', WRITER, JSON.stringify({ FunctionName: 'thumbnails' }))).toBe(200);
      expect(await status('POST', '/2015-03-31/functions', READER, JSON.stringify({ FunctionName: 'thumbnails' }))).toBe(
        "403 The access key reader (AKFFREADERAAAAAAAAAA) doesn't reach the function thumbnails.",
      );
      expect(await status('POST', '/2015-03-31/functions', WRITER, '{}')).toBe('400 FunctionName is required.');
      expect(await status('GET', '/2015-03-31/event-source-mappings/?FunctionName=billing', READER)).toBe("403 The access key reader (AKFFREADERAAAAAAAAAA) doesn't reach the function billing.");
      expect(await status('GET', '/2015-03-31/event-source-mappings/', READER)).toBe(200);
      expect(await status('POST', '/2015-03-31/event-source-mappings/', WRITER, JSON.stringify({ FunctionName: 'orders:live' }))).toBe(200);
      expect(await status('POST', '/2015-03-31/event-source-mappings/', WRITER, JSON.stringify({ FunctionName: 'nothing' }))).toBe(`404 Function not found: ${ARN}:nothing`);
      expect(await status('POST', `/2017-03-31/tags/${encodeURIComponent(`${ARN}:orders`)}`, WRITER, '{"Tags":{}}')).toBe(200);
      expect(await status('POST', '/2017-03-31/tags/orders', WRITER, '{"Tags":{}}')).toBe("400 The resource must be a function's ARN, arn:aws:lambda:<region>:<account>:function:<name>, not orders.");
      // A function's creation names one that doesn't exist yet, and a list's query names one to filter by: the others find theirs.
      expect(calls.map(({ caller }) => caller.function_?.id ?? null)).toEqual([null, null, 'f-orders', 'f-orders']);
      expect(calls[2].caller.named).toEqual({ name: 'orders', qualifier: 'live' });
    });

    it('lets a mapping\'s operations ask what the key may do with the function its record names', async () => {
      expect(await status('GET', '/2015-03-31/event-source-mappings/14e0db71-5d35-4eb5-b481-8945cf9d10c2', READER)).toBe(200);
      const [{ call, caller }] = calls;

      expect(call.groups).toEqual(['14e0db71-5d35-4eb5-b481-8945cf9d10c2']);
      expect([caller.mayUse('orders', 'read'), caller.mayUse('orders', 'write'), caller.mayUse('billing', 'read')]).toEqual([true, false, false]);
      expect(await status('GET', '/2015-03-31/event-source-mappings/14e0db71-5d35-4eb5-b481-8945cf9d10c2', STORAGE)).toBe(
        '403 The access key AKFFSTORAGEAAAAAAAAA reaches no function: GetEventSourceMapping needs a key that does.',
      );
    });
  });

  describe('the request', () => {
    it("names its key as the audit log's actor, its account, FF's region and the plan; its key's use written down", async () => {
      build('DeleteFunction');
      touched.length = 0;

      await send('DELETE', '/2015-03-31/functions/orders');
      const [{ caller }] = calls;

      expect(caller.actor).toEqual({ id: 'access_key:AKFFWRITERAAAAAAAAAA', label: 'access key AKFFWRITERAAAAAAAAAA' });
      expect([caller.accountId, caller.region, caller.plan.id, caller.key.id]).toEqual([ACCOUNT, REGION, DEFAULT_PLAN, WRITER.id]);
      expect(touched).toEqual([WRITER.id]);
    });

    it("runs its operation as FF's API runs a request: what FF's services record of it names the key, its address and the request's ID", async () => {
      built.set('DeleteFunction', async () => ({ status: 200, document: currentRequest() }));

      const answer = await send('DELETE', '/2015-03-31/functions/orders');

      expect(answer.body).toEqual({ requestId: answer.headers['x-amzn-requestid'], actor: { id: `access_key:${WRITER.id}`, label: `access key ${WRITER.id}` }, ip: '127.0.0.1' });
    });

    it("is refused without a signature, with a key FF doesn't know, one past its end, another secret, a path escaped once, or a session token: in Lambda's words", async () => {
      const target = '/2015-03-31/functions/orders%3Alive';

      expect(refusal(await raw('GET', target, {}))).toEqual([403, 'MissingAuthenticationTokenException', 'Missing Authentication Token']);
      expect(refusal(await send('GET', target, { as: accessKey('AKFFUNKNOWNAAAAAAAAA') }))).toEqual([403, 'UnrecognizedClientException', 'The security token included in the request is invalid.']);
      expect(refusal(await send('GET', target, { as: accessKey(PAST) }))).toEqual([403, 'ExpiredTokenException', 'The security token included in the request is expired']);
      expect(refusal(await send('GET', target, { secret: 'another' }))[1]).toBe('InvalidSignatureException');
      expect(refusal(await send('GET', target, { escapePath: false }))[1]).toBe('InvalidSignatureException');
      expect(refusal(await send('GET', target, { sessionToken: 'a-token' }))).toEqual([403, 'UnrecognizedClientException', 'The security token included in the request is invalid.']);
    });

    it("is refused for a suspended account's key, as the other front doors refuse it", async () => {
      accounts.set(ACCOUNT, { ...(accounts.get(ACCOUNT) as NonNullable<AccountRow>), status: AccountStatus.SUSPENDED });

      expect(refusal(await send('GET', '/2015-03-31/functions/orders'))).toEqual([403, 'AccessDeniedException', 'The account is suspended: its functions answer no key.']);
    });

    it("counts a change against the plan's changes a minute, under FF's API's count, and is refused past it as Lambda throttles: 429, its reason, Retry-After", async () => {
      build('DeleteFunction', 'GetFunction');

      expect((await send('DELETE', '/2015-03-31/functions/orders')).status).toBe(200);
      expect((await send('GET', '/2015-03-31/functions/orders')).status).toBe(200);
      throttled = true;
      const answer = await send('DELETE', '/2015-03-31/functions/orders');

      expect(refusal(answer)).toEqual([429, 'TooManyRequestsException', `Rate exceeded: the ${DEFAULT_PLAN_NAME} plan allows 3 changes per minute.`]);
      expect([answer.body.Reason, answer.headers['retry-after']]).toEqual(['CallerRateLimitExceeded', '42']);
      // Reads aren't counted, as FF's API counts none.
      expect(counted).toEqual([`writes:account:${ACCOUNT}`, `writes:account:${ACCOUNT}`]);
    });

    it("is refused past its operation's limit before it is read, in Lambda's words: 50 MB of code in base64, 6 MB for any other, Invoke's payload too", async () => {
      expect(refusal(await raw('POST', '/2015-03-31/functions', { 'content-length': '69905068' }))).toEqual([
        413,
        'RequestEntityTooLargeException',
        'Request must be smaller than 69905067 bytes for the CreateFunction operation',
      ]);
      expect(refusal(await raw('PUT', '/2015-03-31/functions/orders/configuration', { 'content-length': String(6 * 1024 * 1024 + 1) }))[2]).toBe(
        'Request must be smaller than 6291456 bytes for the UpdateFunctionConfiguration operation',
      );
      // Invoke's refusal names the operation as Lambda's does, InvokeFunction.
      expect(refusal(await raw('POST', '/2015-03-31/functions/orders/invocations', { 'content-length': String(6 * 1024 * 1024 + 1) }))[2]).toBe(
        'Request must be smaller than 6291456 bytes for the InvokeFunction operation',
      );
      // One of Lambda's other operations, at Lambda's limit for it, so that a layer's zip is refused by its name.
      expect(refusal(await raw('POST', '/2018-10-31/layers/shared/versions', { 'content-length': '69905068' }))[2]).toBe(
        'Request must be smaller than 69905067 bytes for the PublishLayerVersion operation',
      );
      expect(refusal(await raw('POST', '/2018-10-31/layerz', { 'content-length': String(6 * 1024 * 1024 + 1) }))[2]).toBe(
        'Request must be smaller than 6291456 bytes for the requested operation',
      );
    });

    it("is refused when its body isn't a JSON object, but for an invocation's payload, which is the function's as sent", async () => {
      build('UpdateFunctionConfiguration', 'Invoke');

      expect(refusal(await send('PUT', '/2015-03-31/functions/orders/configuration', { body: '{"Timeout": 3' }))).toEqual([
        400,
        'InvalidRequestContentException',
        expect.stringMatching(/^Could not parse request body into json: /),
      ]);
      expect(refusal(await send('PUT', '/2015-03-31/functions/orders/configuration', { body: '[1]' }))[2]).toBe('The request body must be a JSON object.');
      expect((await send('POST', '/2015-03-31/functions/orders/invocations', { body: 'not json' })).status).toBe(200);
      expect([calls[0].call.input, calls[0].call.body.toString()]).toEqual([{}, 'not json']);
    });
  });
});

/** A request the spike's endpoint recorded, as its tool signed it. */
interface Recorded {
  at: string;
  tool: string;
  method: string;
  target: string;
  path: string;
  operation: string;
  headers: Array<[string, string]>;
  /** Its body in base64, up to 64 KB; a larger one (a function's code) by its SHA-256 alone. */
  body?: string;
  bodySha256?: string;
}

describe("the requests AWS's tools sent Lambda's API, replayed as they were signed (L1)", () => {
  const recordings = join(__dirname, '../../../hack/spikes/lambda/recordings');
  /** Each tool's requests, by its recording's name: OpenTofu's sign as Terraform/1.13.0, its version of Terraform's. */
  const byTool = new Map(
    readdirSync(recordings)
      .filter((file) => file.endsWith('.requests.jsonl'))
      .map((file) => [
        file.replace('.requests.jsonl', ''),
        readFileSync(join(recordings, file), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Recorded),
      ]),
  );
  const recorded = [...byTool.values()].flat();
  let frontDoor: LambdaFrontDoor;
  let port: number;
  const reached: string[] = [];

  beforeAll(async () => {
    const answered: LambdaHandler = async (call) => {
      reached.push(call.operation.name);
      return { status: 200, document: {} };
    };
    const directory = {
      key: async (id: string) => (id === SPIKE.id ? SPIKE : null),
      account: async (id: string) => ({ id, status: AccountStatus.ACTIVE, planId: DEFAULT_PLAN, storageDisabledAt: null, storageDisabledReason: null, bucketStorageNotice: null }),
      touch: () => undefined,
    } as unknown as StorageDirectory;
    const functions = { findAll: async (accountId: string, name: string) => [fn(accountId, name)] } as unknown as FunctionsService;
    const throttler = { increment: async () => ({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 }) } as unknown as ThrottlerStorage;
    frontDoor = new LambdaFrontDoor(
      new ConfigService({ lambda: { region: REGION } }),
      directory,
      functions,
      { handler: () => answered } as unknown as LambdaOperations,
      {} as LambdaCodeLinks,
      onePlan(),
      throttler,
    );
    port = (await frontDoor.listen(0, '127.0.0.1')).port;
    // The clock alone is the recording's, so that each signature's time is within its 15 minutes.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'queueMicrotask', 'hrtime', 'performance'] });
  });

  afterAll(async () => {
    jest.useRealTimers();
    await frontDoor.onModuleDestroy();
  });

  /** Sends a request as its tool sent it: its target, its headers in their order and case, its body. */
  function replay(request: Recorded): Promise<{ status: number; type?: string }> {
    return new Promise((resolve, reject) => {
      const sent = httpRequest({ host: '127.0.0.1', port, method: request.method, path: request.target, headers: inOrder(request.headers) }, (response) => {
        response.resume();
        response.on('end', () => resolve({ status: response.statusCode ?? 0, type: response.headers['x-amzn-errortype'] as string | undefined }));
      });
      sent.on('error', reject);
      sent.end(Buffer.from(request.body ?? '', 'base64'));
    });
  }

  it('holds the five tools\' requests, every one of the 41 operations among them', () => {
    expect(Object.fromEntries([...byTool].map(([tool, requests]) => [tool, requests.length]))).toEqual({ boto3: 58, cli: 53, sdk: 58, terraform: 49, tofu: 49 });
    expect(new Set(recorded.map((request) => request.operation).filter((name) => name !== 'later')).size).toBe(41);
  });

  it('passes each signature, and takes each request to the operation the spike took it to; an operation FF leaves for later is refused saying so', async () => {
    const whole = recorded.filter((request) => request.body !== undefined);
    const outcomes: string[] = [];
    for (const request of whole) {
      jest.setSystemTime(new Date(request.at));
      reached.length = 0;
      const answer = await replay(request);
      outcomes.push(answer.status === 200 ? reached.join() : `${answer.status} ${answer.type}`);
    }

    expect(whole.length).toBe(264);
    expect(outcomes).toEqual(whole.map((request) => (request.operation === 'later' ? '400 UnknownOperationException' : request.operation)));
  });

  it('routes the three whose 6 MB of code the recordings keep by its hash alone, which a signature is not checked without', () => {
    const byHash = recorded.filter((request) => request.body === undefined);

    expect(byHash.map((request) => request.bodySha256 !== undefined)).toEqual([true, true, true]);
    expect(byHash.map((request) => operationOf(request.method, request.path)?.operation.name)).toEqual(byHash.map((request) => request.operation));
  });
});
