import { turnedOff } from '../accounts/storage-switch';
import { Injectable } from '@nestjs/common';
import { InjectThrottlerStorage, ThrottlerStorage } from '@nestjs/throttler';
import { IncomingMessage } from 'node:http';
import { InsufficientCreditException } from '../billing/credit-policy';
import { CreditService } from '../billing/credit.service';
import { AwsEndpoint } from '../common/aws-endpoint';
import { AwsFrontDoor, DoorAnswer, UnderWay } from '../common/aws-front-door';
import { BodyRefusals, readBody, requestTarget, single } from '../common/http-request';
import { QueryInput, queryAnswer } from '../common/query-protocol';
import { Actor, RequestContext, withRequestContext } from '../common/request-context';
import { TRACE_HEADER, traceRoot } from '../functions/trace';
import { PlanView } from '../plans/plan-limits';
import { PlansService } from '../plans/plans.service';
import { countTopicRequest } from '../plans/rate-limits';
import { reachOf } from '../storage/key-reach';
import { KeyUses } from '../storage/key-uses.service';
import { activeAccount, keyActor, signedKey } from '../storage/signed-key';
import { StorageDirectory } from '../storage/storage-directory.service';
import { REFUSED_OPERATIONS, isSnsOperation } from './sns-api';
import { SNS_NAMESPACE, authorizationError, incompleteRequest, internalFailure, invalidAction, notFound, refusalOf, requestTooLarge, throttling } from './sns-error';
import { LINK_OPERATIONS, LinkOperation, PUBLISHING_OPERATIONS, SnsCaller, SnsOperations } from './sns-operations';
import { SNS } from './sns-signature';
import { certificateOf } from './sns-signing';
import { TopicSigningKeys } from './topic-signing-keys.service';

/** The most a request's body holds: messages of 1 MiB together, each byte of theirs three in a form when it isn't a plain letter, and what is around them. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const BODY_REFUSALS: BodyRefusals = { tooLarge: requestTooLarge, incomplete: incompleteRequest };

/** The one version of SNS's API there is, which every request names. */
const API_VERSION = '2010-03-31';

/** Who follows each link that a topic's message holds, as the audit log names them: nobody FF knows. */
const LINKS: Record<LinkOperation, Actor> = {
  ConfirmSubscription: { id: 'confirmation_link', label: "the link to confirm a subscription in a topic's message" },
  Unsubscribe: { id: 'unsubscribe_link', label: "the link to unsubscribe in a topic's message" },
};

/** A request's caller and address, for what the services record of it. */
function contextOf(request: IncomingMessage, requestId: string, actor: Actor): RequestContext {
  const ip = request.socket.remoteAddress;
  return { requestId, actor, ...(ip ? { ip } : {}) };
}

const xml = (status: number, body: string): DoorAnswer => ({ status, headers: { 'content-type': 'text/xml' }, body });

/**
 * The SNS endpoint (ADR 0021): a server of its own, on FF_SNS_PORT, which
 * answers AWS's SDKs, CLI and Terraform's provider as Amazon SNS does, in the
 * Query protocol, with only the endpoint changed (AWS_ENDPOINT_URL_SNS):
 * POST /, the operation and its input in a form, signed with Signature
 * Version 4 for the service sns by one of FF's access keys. Its account must
 * be active, its databases, buckets, queues and topics on, its plan have topics, and
 * its requests keep within the plan's rate; publishing, it must have credit
 * too, as for a message sent to a queue. An operation FF doesn't offer is
 * named in its refusal, once the key is known to be good: an unsigned request
 * learns nothing. What a message names, anyone may GET, as on SNS: the
 * certificate of the key that signed it, and its links to unsubscribe and to
 * confirm a subscription. Each answer carries its request ID, in x-amzn-RequestId and in the XML.
 */
@Injectable()
export class SnsFrontDoor extends AwsFrontDoor {
  protected readonly requestName = 'An SNS request';

  constructor(
    private readonly directory: StorageDirectory,
    private readonly operations: SnsOperations,
    private readonly plans: PlansService,
    private readonly credit: CreditService,
    private readonly keyUses: KeyUses,
    private readonly signingKeys: TopicSigningKeys,
    @InjectThrottlerStorage() private readonly throttler: ThrottlerStorage,
  ) {
    super();
  }

  protected async answer(request: IncomingMessage, { id }: UnderWay): Promise<DoorAnswer> {
    const open = request.method === 'GET' ? await this.answerToAnyone(request, id) : null;
    if (open) return open;
    const body = await readBody(request, MAX_BODY_BYTES, BODY_REFUSALS);
    const key = await signedKey(this.directory, request, body, SNS);
    // SNS takes an operation in a GET's query string too, as in the links its messages hold.
    const input = QueryInput.read(request.method === 'GET' ? requestTarget(request.url).rawQuery : body.toString('utf8'));
    const action = input.text('Action') ?? '';
    const plan = await this.admit(key.accountId);
    const refused = REFUSED_OPERATIONS.get(action);
    if (refused) throw invalidAction(`FF's topics don't offer ${action}: ${refused}.`);
    const version = input.text('Version') ?? API_VERSION;
    if (!isSnsOperation(action) || version !== API_VERSION) throw invalidAction(`Could not find operation ${action.slice(0, 100)} for version ${version.slice(0, 20)}`);
    if (PUBLISHING_OPERATIONS.has(action)) await this.checkCredit(key.accountId);
    const caller: SnsCaller = {
      accountId: key.accountId,
      readOnly: key.readOnly,
      plan,
      reach: reachOf(key),
      used: (operation, resource) => this.keyUses.note({ key, service: AwsEndpoint.SNS, resource, operation }),
      trace: traceRoot(single(request.headers[TRACE_HEADER])),
    };
    // What the services record of a change names the key, its address and the request, as FF's API's do.
    const result = await withRequestContext(contextOf(request, id, keyActor(key)), () => this.operations.run(action, input, caller));
    return xml(200, queryAnswer(SNS_NAMESPACE, action, result, id));
  }

  /** The answer to what a message names, which no key signs: a signing key's certificate, or one of its links; null for anything else. */
  private async answerToAnyone(request: IncomingMessage, id: string): Promise<DoorAnswer | null> {
    const { rawPath, rawQuery } = requestTarget(request.url);
    const signingKey = certificateOf(rawPath);
    if (signingKey) {
      const certificate = await this.signingKeys.certificate(signingKey);
      if (!certificate) throw notFound('Certificate does not exist');
      return { status: 200, headers: { 'content-type': 'application/x-pem-file', 'cache-control': 'public, max-age=86400' }, body: certificate };
    }
    const asked = new URLSearchParams(rawQuery);
    const operation = LINK_OPERATIONS.find((one) => one === asked.get('Action'));
    if (request.headers.authorization !== undefined || asked.has('X-Amz-Algorithm') || !operation) return null;
    const result = await withRequestContext(contextOf(request, id, LINKS[operation]), () => this.operations.byLink(operation, QueryInput.read(rawQuery)));
    return xml(200, queryAnswer(SNS_NAMESPACE, operation, result, id));
  }

  protected refusal(error: unknown, id: string): DoorAnswer | null {
    const refusal = refusalOf(error);
    return refusal ? xml(refusal.status, refusal.document(id)) : null;
  }

  protected failure(id: string): DoorAnswer {
    return xml(500, internalFailure().document(id));
  }

  /** The account's plan, its account active and its databases, buckets, queues and topics on, the plan with topics, and the request within its rate. */
  private async admit(accountId: string): Promise<PlanView> {
    const account = await activeAccount(this.directory, accountId, (state) => authorizationError(`The account is ${state}: its topics answer no key.`));
    const off = turnedOff(account, "the account's");
    if (off) throw authorizationError(off);
    const plan = await this.plans.get(account.planId);
    const { topics, topicRequestsPerSecond } = plan.limits;
    if (topics === 0) throw authorizationError(`The ${plan.name} plan has no topics.`);
    if ((await countTopicRequest(this.throttler, accountId, topicRequestsPerSecond)) !== undefined) {
      throw throttling(`Rate exceeded: the ${plan.name} plan allows ${topicRequestsPerSecond} requests to the topics a second.`);
    }
    return plan;
  }

  private async checkCredit(accountId: string): Promise<void> {
    try {
      await this.credit.admit(accountId);
    } catch (error) {
      if (error instanceof InsufficientCreditException) throw authorizationError('The account is out of credit: its topics are read and changed, and publishing waits for credit.');
      throw error;
    }
  }
}
