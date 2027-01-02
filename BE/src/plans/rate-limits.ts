import { ExecutionContext, HttpException, HttpStatus, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  ThrottlerGuard,
  ThrottlerLimitDetail,
  ThrottlerModuleOptions,
  ThrottlerStorage,
} from '@nestjs/throttler';
import { RequestWithPrincipal } from '../auth/principal';
import { RefusedInvocationsService } from '../metrics/refused-invocations.service';
import { DEFAULT_PLAN, PlanView } from './plan-limits';
import { PlansService } from './plans.service';
import { refusals } from '../monitoring/operator-metrics';

/** Marks the route that invokes functions: it counts against the plan's invokesPerSecond, not writesPerMinute. */
export const INVOCATION = 'ff:invocation';
export const Invocation = () => SetMetadata(INVOCATION, true);

/** D5's two rate limits, per account: control-plane changes, and invocations. */
export const RATE_LIMITS = {
  writes: { ttlMs: 60_000, limit: 'writesPerMinute', describe: (n: number) => `${n} changes per minute` },
  invokes: { ttlMs: 1_000, limit: 'invokesPerSecond', describe: (n: number) => `${n} invocations per second` },
} as const;
export type RateLimitName = keyof typeof RATE_LIMITS;

const CHANGES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Which limit a request counts against: invocations, other changes, or none: reads are not limited. */
export function rateLimitOf(method: string, invocation: boolean): RateLimitName | null {
  if (invocation) return 'invokes';
  return CHANGES.has(method.toUpperCase()) ? 'writes' : null;
}

type RateLimitedRequest = RequestWithPrincipal & { method: string; ip?: string; user?: { id: string }; operator?: { id: string } };

/**
 * Whose count a request adds to: its account's; before the user has one, the
 * user's; an operator's own on the admin routes (P-70); without a login, its
 * address's.
 */
export function rateLimitTracker(request: RateLimitedRequest): string {
  if (request.principal) return `account:${request.principal.accountId}`;
  if (request.operator) return `operator:${request.operator.id}`;
  if (request.user) return `user:${request.user.id}`;
  return `ip:${request.ip ?? 'unknown'}`;
}

/**
 * Counts a request that didn't come through the API against one of the API's
 * limits for the account, in the throttler's own storage and under the key the
 * API's requests count under: one count for the account, whichever way its
 * requests come. Answers the seconds to wait when the request is over the
 * limit, and undefined when it may go on.
 */
async function countAgainstApiLimit(storage: ThrottlerStorage, name: RateLimitName, accountId: string, limit: number): Promise<number | undefined> {
  const { ttlMs } = RATE_LIMITS[name];
  // The guard's key for the account (generateKey below, with rateLimitTracker's account), its window, and a block as long.
  const record = await storage.increment(`${name}:account:${accountId}`, ttlMs, limit, ttlMs, name);
  return record.isBlocked ? record.timeToBlockExpire : undefined;
}

/** Counts a call that didn't come through the API (a request to a function's URL, an Invoke at Lambda's endpoint) against the account's invocations per second. */
export const countInvocation = (storage: ThrottlerStorage, accountId: string, limit: number): Promise<number | undefined> =>
  countAgainstApiLimit(storage, 'invokes', accountId, limit);

/** Counts a change that didn't come through the API (one made at Lambda's endpoint) against the account's changes per minute. */
export const countWrite = (storage: ThrottlerStorage, accountId: string, limit: number): Promise<number | undefined> =>
  countAgainstApiLimit(storage, 'writes', accountId, limit);

/**
 * Counts an S3 request against the account's storageRequestsPerSecond, in the
 * throttler's own storage, its keys' requests together. Answers the seconds to
 * wait when it is over the limit, and undefined when it may go on.
 */
export async function countStorageRequest(storage: ThrottlerStorage, accountId: string, limit: number): Promise<number | undefined> {
  const record = await storage.increment(`storage:account:${accountId}`, 1_000, limit, 1_000, 'storage');
  return record.isBlocked ? record.timeToBlockExpire : undefined;
}

/**
 * Counts a request to the account's queues against its queueRequestsPerSecond,
 * in the throttler's own storage, its keys' requests together. Answers the
 * seconds to wait when it is over the limit, and undefined when it may go on.
 */
export async function countQueueRequest(storage: ThrottlerStorage, accountId: string, limit: number): Promise<number | undefined> {
  const record = await storage.increment(`queues:account:${accountId}`, 1_000, limit, 1_000, 'queues');
  return record.isBlocked ? record.timeToBlockExpire : undefined;
}

/** The same of a request to the account's topics, against its topicRequestsPerSecond. */
export async function countTopicRequest(storage: ThrottlerStorage, accountId: string, limit: number): Promise<number | undefined> {
  const record = await storage.increment(`topics:account:${accountId}`, 1_000, limit, 1_000, 'topics');
  return record.isBlocked ? record.timeToBlockExpire : undefined;
}

/** The plan whose limits apply: the account's, else the plan a new account gets. */
const planOf = (plans: PlansService, request: RateLimitedRequest): Promise<PlanView> =>
  plans.get(request.principal?.planId ?? DEFAULT_PLAN);

/**
 * The throttler's settings: one window per limit, sized by the plan, and one
 * count per account across all routes, not one per route (the throttler's default).
 * Counts are kept in memory while there is one backend replica (D5).
 */
export function rateLimitOptions(plans: PlansService, reflector: Reflector): ThrottlerModuleOptions {
  const kindOf = (context: ExecutionContext) =>
    rateLimitOf(
      context.switchToHttp().getRequest<RateLimitedRequest>().method,
      Boolean(reflector.getAllAndOverride<boolean>(INVOCATION, [context.getHandler(), context.getClass()])),
    );
  return {
    setHeaders: false, // Retry-After only, on a refusal
    getTracker: (request) => rateLimitTracker(request as RateLimitedRequest),
    generateKey: (_context, tracker, name) => `${name}:${tracker}`,
    throttlers: (Object.keys(RATE_LIMITS) as RateLimitName[]).map((name) => ({
      name,
      ttl: RATE_LIMITS[name].ttlMs,
      limit: async (context: ExecutionContext) =>
        (await planOf(plans, context.switchToHttp().getRequest<RateLimitedRequest>())).limits[RATE_LIMITS[name].limit],
      skipIf: (context: ExecutionContext) => kindOf(context) !== name,
    })),
  };
}

/**
 * The global throttler (D5). It runs after the AuthGuard, which finds the
 * account a request counts against, and refuses as Lambda does: 429
 * TooManyRequestsException, with Retry-After in seconds.
 */
@Injectable()
export class RateLimitGuard extends ThrottlerGuard {
  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storage: ThrottlerStorage,
    reflector: Reflector,
    private readonly plans: PlansService,
    private readonly refused: RefusedInvocationsService,
  ) {
    super(options, storage, reflector);
  }

  protected override async throwThrottlingException(context: ExecutionContext, detail: ThrottlerLimitDetail): Promise<void> {
    const { req, res } = this.getRequestResponse(context);
    const name = detail.key.slice(0, detail.key.indexOf(':')) as RateLimitName;
    const plan = await planOf(this.plans, req as RateLimitedRequest);
    // A refused invocation reached no function and has no usage record: the Throttles metric counts it here.
    const principal = (req as RateLimitedRequest).principal;
    if (name === 'invokes' && principal) {
      this.refused.count(principal.accountId, (req as { params?: { id?: string } }).params?.id);
      refusals.inc({ reason: 'rate_limit' });
    }
    this.setResponseHeader(res, 'Retry-After', detail.timeToBlockExpire);
    throw new HttpException(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        error: 'Too Many Requests',
        message: `TooManyRequestsException: Rate exceeded: the ${plan.name} plan allows ${RATE_LIMITS[name].describe(detail.limit)}. Retry after ${detail.timeToBlockExpire} s.`,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
