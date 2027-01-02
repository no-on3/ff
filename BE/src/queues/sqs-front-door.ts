import { turnedOff } from '../accounts/storage-switch';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectThrottlerStorage, ThrottlerStorage } from '@nestjs/throttler';
import { IncomingMessage } from 'node:http';
import { InsufficientCreditException } from '../billing/credit-policy';
import { CreditService } from '../billing/credit.service';
import { AwsEndpoint } from '../common/aws-endpoint';
import { AwsFrontDoor, DoorAnswer, UnderWay } from '../common/aws-front-door';
import { BodyRefusals, readBody, single } from '../common/http-request';
import { TRACE_HEADER } from '../functions/trace';
import { PlansService } from '../plans/plans.service';
import { countQueueRequest } from '../plans/rate-limits';
import { namesOf } from '../storage/key-reach';
import { KeyUses } from '../storage/key-uses.service';
import { activeAccount, keyActor, signedKey } from '../storage/signed-key';
import { StorageDirectory } from '../storage/storage-directory.service';
import { SqsError, accessDenied, internalError, invalidParameter, requestThrottled } from './sqs-error';
import { Caller, SENDING_OPERATIONS, SqsOperations } from './sqs-operations';
import { SQS } from './sqs-signature';

/** The most a request's body holds: a batch of messages of 1 MiB together, in JSON, binary attributes in base64. */
const MAX_BODY_BYTES = 3 * 1024 * 1024;

const CONTENT_TYPE = 'application/x-amz-json-1.0';
const TARGET_PREFIX = 'AmazonSQS.';

const BODY_REFUSALS: BodyRefusals = {
  tooLarge: (limit) => new SqsError(413, 'RequestEntityTooLarge', `The request is over ${limit} bytes.`),
  // A client gone before its request ended: no one to answer.
  incomplete: () => new SqsError(400, 'IncompleteRequest', 'The client went before its request ended.'),
};

/** An answer in SQS's JSON protocol. */
const json = (status: number, document: unknown, headers: Record<string, string> = {}): DoorAnswer => ({ status, headers: { 'content-type': CONTENT_TYPE, ...headers }, body: JSON.stringify(document) });
const refused = (error: SqsError): DoorAnswer => json(error.status, error.document(), { 'x-amzn-query-error': error.queryError() });

/**
 * The SQS endpoint (ADR 0010): a server of its own, on FF_SQS_PORT, which
 * answers AWS's SDKs and CLI as Amazon SQS does, in its JSON protocol, with
 * only the endpoint changed: POST /, the operation in X-Amz-Target, signed
 * with Signature Version 4 for the service sqs by one of FF's access keys,
 * which reach the account's queues, or those they name, a read-only one only
 * reading them. Every key is checked the same way as at the S3 front door:
 * its account active, its databases, buckets, queues and topics on, the plan's queue
 * requests per second; sending, the account's credit too, while receiving
 * and deleting go on.
 * Each answer carries its request ID, x-amzn-RequestId; each error SQS's two
 * names for it, the body's __type and the x-amzn-query-error header.
 */
@Injectable()
export class SqsFrontDoor extends AwsFrontDoor {
  protected readonly requestName = 'An SQS request';
  /** The endpoint customers give AWS's SDKs and CLI, and the one functions reach inside the cluster ('' for none), with its host. */
  private readonly base: string;
  private readonly functionEndpoint: { url: string; host: string };

  constructor(
    config: ConfigService,
    private readonly directory: StorageDirectory,
    private readonly operations: SqsOperations,
    private readonly plans: PlansService,
    private readonly credit: CreditService,
    @InjectThrottlerStorage() private readonly throttler: ThrottlerStorage,
    private readonly keyUses: KeyUses,
  ) {
    super();
    const sqs = config.getOrThrow<{ base: string; functionEndpoint?: string }>('sqs');
    this.base = sqs.base;
    this.functionEndpoint = { url: sqs.functionEndpoint ?? '', host: sqs.functionEndpoint ? new URL(sqs.functionEndpoint).host : '' };
  }

  protected async answer(request: IncomingMessage, { signal }: UnderWay): Promise<DoorAnswer> {
    return json(200, await this.run(request, signal));
  }

  protected refusal(error: unknown): DoorAnswer | null {
    return error instanceof SqsError ? refused(error) : null;
  }

  protected failure(): DoorAnswer {
    return refused(internalError());
  }

  /** The operation's answer, once the request is signed by a key that reaches its account's queues. */
  private async run(request: IncomingMessage, signal: AbortSignal): Promise<unknown> {
    const target = single(request.headers['x-amz-target']) ?? '';
    const contentType = single(request.headers['content-type']) ?? '';
    if (request.method !== 'POST' || !target.startsWith(TARGET_PREFIX) || !contentType.startsWith(CONTENT_TYPE)) {
      throw new SqsError(400, 'UnsupportedOperation', "FF's SQS endpoint speaks SQS's JSON protocol: POST / with X-Amz-Target AmazonSQS.<operation>, as AWS's SDKs and CLI send it.", 'AWS.SimpleQueueService.UnsupportedOperation');
    }
    const body = await readBody(request, MAX_BODY_BYTES, BODY_REFUSALS);
    const key = await signedKey(this.directory, request, body, SQS);
    let input: Record<string, unknown>;
    try {
      input = body.length ? (JSON.parse(body.toString('utf8')) as Record<string, unknown>) : {};
    } catch {
      throw invalidParameter('The request body is not JSON.');
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalidParameter('The request body must be a JSON object.');
    const operation = target.slice(TARGET_PREFIX.length);
    const caller = await this.admit(key.accountId, key.id, key.readOnly, SENDING_OPERATIONS.has(operation), signal);
    return this.operations.run(operation, input, {
      ...caller,
      endpoint: this.endpointOf(request),
      reach: namesOf(key),
      // Changes are the key's in the audit log, which a request here doesn't name otherwise.
      actor: keyActor(key),
      ip: request.socket.remoteAddress,
      used: (sqsOperation, queue) => this.keyUses.note({ key, service: AwsEndpoint.SQS, resource: queue, operation: sqsOperation }),
      traceHeader: single(request.headers[TRACE_HEADER]),
    });
  }

  /**
   * The endpoint a request reached, which the queues' URLs answered to it
   * begin with: functions' own, inside the cluster, for a request to its host,
   * so that a URL a function is given keeps it there, as AWS's SDK for
   * JavaScript sends a queue's requests to its URL's host; FF_SQS_BASE for
   * any other.
   */
  private endpointOf(request: IncomingMessage): string {
    const host = single(request.headers.host)?.toLowerCase();
    return this.functionEndpoint.host && host === this.functionEndpoint.host ? this.functionEndpoint.url : this.base;
  }

  /**
   * The key's account, as every key is checked: active, its databases, buckets,
   * queues and topics on, within the plan's queue requests per second; for a
   * send, its credit too.
   */
  private async admit(accountId: string, keyId: string, readOnly: boolean, sends: boolean, signal: AbortSignal): Promise<Caller> {
    const account = await activeAccount(this.directory, accountId, (state) => accessDenied(`The account is ${state}: its queues answer no key.`));
    const off = turnedOff(account, "the account's");
    if (off) throw accessDenied(off);
    const plan = await this.plans.get(account.planId);
    if ((await countQueueRequest(this.throttler, account.id, plan.limits.queueRequestsPerSecond)) !== undefined) {
      throw requestThrottled(`Rate exceeded: the ${plan.name} plan allows ${plan.limits.queueRequestsPerSecond} requests to the queues a second.`);
    }
    if (sends) {
      try {
        await this.credit.admit(accountId);
      } catch (error) {
        if (error instanceof InsufficientCreditException) throw accessDenied("The account is out of credit: its messages are received and deleted, and sending waits for credit.");
        throw error;
      }
    }
    return { accountId, keyId, readOnly, plan, signal };
  }
}
