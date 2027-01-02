import { Injectable } from '@nestjs/common';
import { InjectThrottlerStorage, ThrottlerStorage } from '@nestjs/throttler';
import { IncomingMessage } from 'node:http';
import { AwsFrontDoor, DoorAnswer, UnderWay } from '../common/aws-front-door';
import { BodyRefusals, readBody, requestTarget } from '../common/http-request';
import { QueryInput, QueryInputError, queryAnswer } from '../common/query-protocol';
import { withRequestContext } from '../common/request-context';
import { PlanView } from '../plans/plan-limits';
import { PlansService } from '../plans/plans.service';
import { countTopicRequest } from '../plans/rate-limits';
import { activeAccount, keyActor, signedKey } from '../storage/signed-key';
import { StorageDirectory } from '../storage/storage-directory.service';
import { REFUSED_OPERATIONS, isSnsOperation } from './sns-api';
import { SNS_NAMESPACE, SnsError, authorizationError, incompleteRequest, internalFailure, invalidAction, invalidParameter, malformedQuery, requestTooLarge, throttling } from './sns-error';
import { SnsOperations } from './sns-operations';
import { SNS } from './sns-signature';

/** The most a request's body holds: messages of 1 MiB together, each byte of theirs three in a form when it isn't a plain letter, and what is around them. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const BODY_REFUSALS: BodyRefusals = { tooLarge: requestTooLarge, incomplete: incompleteRequest };

/** The one version of SNS's API there is, which every request names. */
const API_VERSION = '2010-03-31';

const xml = (status: number, body: string): DoorAnswer => ({ status, headers: { 'content-type': 'text/xml' }, body });

/**
 * The SNS endpoint (ADR 0021): a server of its own, on FF_SNS_PORT, which
 * answers AWS's SDKs, CLI and Terraform's provider as Amazon SNS does, in the
 * Query protocol, with only the endpoint changed (AWS_ENDPOINT_URL_SNS):
 * POST /, the operation and its input in a form, signed with Signature
 * Version 4 for the service sns by one of FF's access keys. Its account must
 * be active, its plan have topics, and its requests keep within the plan's
 * rate. An operation FF doesn't offer is named in its refusal, once the key is
 * known to be good: an unsigned request learns nothing. Each answer carries
 * its request ID, in x-amzn-RequestId and in the XML.
 */
@Injectable()
export class SnsFrontDoor extends AwsFrontDoor {
  protected readonly requestName = 'An SNS request';

  constructor(
    private readonly directory: StorageDirectory,
    private readonly operations: SnsOperations,
    private readonly plans: PlansService,
    @InjectThrottlerStorage() private readonly throttler: ThrottlerStorage,
  ) {
    super();
  }

  protected async answer(request: IncomingMessage, { id }: UnderWay): Promise<DoorAnswer> {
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
    const ip = request.socket.remoteAddress;
    // What the services record of a change names the key, its address and the request, as FF's API's do.
    const result = await withRequestContext({ requestId: id, actor: keyActor(key), ...(ip ? { ip } : {}) }, () =>
      this.operations.run(action, input, { accountId: key.accountId, keyId: key.id, readOnly: key.readOnly, plan }),
    );
    return xml(200, queryAnswer(SNS_NAMESPACE, action, result, id));
  }

  protected refusal(error: unknown, id: string): DoorAnswer | null {
    const known = error instanceof QueryInputError ? inputRefusal(error) : error;
    return known instanceof SnsError ? xml(known.status, known.document(id)) : null;
  }

  protected failure(id: string): DoorAnswer {
    return xml(500, internalFailure().document(id));
  }

  /** The account's plan, its account active, the plan with topics, and the request within its rate. */
  private async admit(accountId: string): Promise<PlanView> {
    const account = await activeAccount(this.directory, accountId, (state) => authorizationError(`The account is ${state}: its topics answer no key.`));
    const plan = await this.plans.get(account.planId);
    const { topics, topicRequestsPerSecond } = plan.limits;
    if (topics === 0) throw authorizationError(`The ${plan.name} plan has no topics.`);
    if ((await countTopicRequest(this.throttler, accountId, topicRequestsPerSecond)) !== undefined) {
      throw throttling(`Rate exceeded: the ${plan.name} plan allows ${topicRequestsPerSecond} requests to the topics a second.`);
    }
    return plan;
  }
}

/** What is wrong with a request's form, in SNS's words. */
function inputRefusal({ kind, message }: QueryInputError): SnsError {
  if (kind === 'malformed') return malformedQuery(message);
  return invalidParameter(kind === 'missing' ? `${message} Reason: no value for required parameter` : message);
}
