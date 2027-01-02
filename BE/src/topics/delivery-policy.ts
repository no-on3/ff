/**
 * How SNS delivers to an address (ADR 0021): a delivery policy, a topic's for
 * every address subscribed to it, or a subscription's own, says when a message
 * that failed is tried again, how many go in a second, and what type the
 * request says its body has. What is left unsaid is SNS's default. A policy is
 * kept and given back in SNS's form: what was sent, and SNS's own words for
 * what was not.
 */

/** How the delays grow over the backoff phase. */
const BACKOFF_FUNCTIONS = ['linear', 'arithmetic', 'geometric', 'exponential'] as const;
type BackoffFunction = (typeof BACKOFF_FUNCTIONS)[number];

/** A retry policy with all its numbers, in SNS's order: delays in seconds, and the retries of its phases. */
interface RetryPolicy {
  minDelayTarget: number;
  maxDelayTarget: number;
  numRetries: number;
  numMaxDelayRetries: number;
  numNoDelayRetries: number;
  numMinDelayRetries: number;
  backoffFunction: BackoffFunction;
}

interface ThrottlePolicy {
  maxReceivesPerSecond: number;
}

interface RequestPolicy {
  headerContentType: string;
}

/** A topic's delivery policy, as SNS gives one back. */
interface TopicPolicy {
  http: {
    defaultHealthyRetryPolicy?: Partial<RetryPolicy>;
    disableSubscriptionOverrides: boolean;
    defaultThrottlePolicy?: ThrottlePolicy;
    defaultRequestPolicy?: RequestPolicy;
  };
}

/** A subscription's, as SNS gives one back. */
interface SubscriptionPolicy<Retry = Partial<RetryPolicy> | null, Request = RequestPolicy | null> {
  healthyRetryPolicy: Retry;
  sicklyRetryPolicy: null;
  throttlePolicy: ThrottlePolicy | null;
  requestPolicy: Request;
  guaranteed: false;
}

/** How a subscription's messages go, its own policy and its topic's together. */
type EffectivePolicy = SubscriptionPolicy<RetryPolicy, RequestPolicy>;

/** SNS's defaults: three more tries, twenty seconds apart. */
const DEFAULT_RETRY: RetryPolicy = { minDelayTarget: 20, maxDelayTarget: 20, numRetries: 3, numMaxDelayRetries: 0, numNoDelayRetries: 0, numMinDelayRetries: 0, backoffFunction: 'linear' };
const DEFAULT_REQUEST: RequestPolicy = { headerContentType: 'text/plain; charset=UTF-8' };

/** The longest delay, and the longest all the retries together may go on for, in seconds. */
const LONGEST_S = 3600;
const MOST_RETRIES = 100;

/** The types SNS's JSON may be said to have, and those a message delivered alone may have too. */
const JSON_TYPES = ['text/plain', 'application/json'];
const RAW_TYPES = [
  ...JSON_TYPES,
  'text/css',
  'text/csv',
  'text/html',
  'text/xml',
  'application/atom+xml',
  'application/octet-stream',
  'application/soap+xml',
  'application/x-www-form-urlencoded',
  'application/xhtml+xml',
  'application/xml',
];

/** A delivery policy SNS would refuse: what is wrong with it. */
export class DeliveryPolicyError extends Error {
  constructor(problem: string) {
    super(`DeliveryPolicy: ${problem}`);
  }
}

const inWords = (names: readonly string[]): string => `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/** Checks one value of a policy, named as its place in it. */
type Check<T> = (value: unknown, place: string) => T;

/** An object of these members alone, each checked; one that is null is as one left out. */
function members(value: unknown, place: string, checks: Readonly<Record<string, Check<unknown>>>): Record<string, unknown> {
  const at = place === '' ? '' : `${place}: `;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new DeliveryPolicyError(`${at}it is not a JSON object`);
  const unknown = Object.keys(value).find((name) => !Object.hasOwn(checks, name));
  if (unknown !== undefined) throw new DeliveryPolicyError(`${at}Unexpected JSON member: ${unknown.slice(0, 100)}`);
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, member]) => member !== null)
      .map(([name, member]) => [name, checks[name](member, place === '' ? name : `${place}.${name}`)]),
  );
}

const wholeNumber =
  (least: number, most = Number.MAX_SAFE_INTEGER): Check<number> =>
  (value, place) => {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= least && value <= most) return value;
    throw new DeliveryPolicyError(`${place} must be a whole number ${most === Number.MAX_SAFE_INTEGER ? `of ${least} or more` : `from ${least} to ${most}`}`);
  };

const exactly =
  <T>(wanted: T): Check<T> =>
  (value, place) => {
    if (value !== wanted) throw new DeliveryPolicyError(`${place} must be ${String(wanted)}`);
    return wanted;
  };

const RETRY_CHECKS: Record<keyof RetryPolicy, Check<unknown>> = {
  minDelayTarget: wholeNumber(1, LONGEST_S),
  maxDelayTarget: wholeNumber(1, LONGEST_S),
  numRetries: wholeNumber(0, MOST_RETRIES),
  numMaxDelayRetries: wholeNumber(0),
  numNoDelayRetries: wholeNumber(0),
  numMinDelayRetries: wholeNumber(0),
  backoffFunction: (value, place) => {
    if (!BACKOFF_FUNCTIONS.some((name) => name === value)) throw new DeliveryPolicyError(`${place} must be one of ${inWords(BACKOFF_FUNCTIONS)}`);
    return value;
  },
};

/** What was said of the retries, once the whole policy, SNS's defaults with it, stands. */
const retryPolicy: Check<Partial<RetryPolicy>> = (value, place) => {
  const said = members(value, place, RETRY_CHECKS) as Partial<RetryPolicy>;
  const policy = { ...DEFAULT_RETRY, ...said };
  if (policy.minDelayTarget > policy.maxDelayTarget) throw new DeliveryPolicyError(`${place}.minDelayTarget must be at most maxDelayTarget, ${policy.maxDelayTarget}`);
  const phases = policy.numNoDelayRetries + policy.numMinDelayRetries + policy.numMaxDelayRetries;
  if (phases > policy.numRetries) throw new DeliveryPolicyError(`${place}.numRetries must be at least the retries of its phases, ${phases}`);
  const seconds = Math.round(retryDelays(policy).reduce((sum, delay) => sum + delay, 0));
  if (seconds > LONGEST_S) throw new DeliveryPolicyError(`${place}: its retries must end within ${LONGEST_S} seconds, and not ${seconds}`);
  return said;
};

const throttlePolicy: Check<ThrottlePolicy | undefined> = (value, place) => {
  const said = members(value, place, { maxReceivesPerSecond: wholeNumber(1) }) as Partial<ThrottlePolicy>;
  return said.maxReceivesPerSecond === undefined ? undefined : { maxReceivesPerSecond: said.maxReceivesPerSecond };
};

/** A content type among these, with its character set when it says one. */
const requestPolicy =
  (types: readonly string[], unless = ''): Check<RequestPolicy | undefined> =>
  (value, place) => {
    const contentType: Check<string> = (type, at) => {
      if (typeof type === 'string' && types.includes(type.replace(/; ?charset=[A-Za-z0-9-]{1,40}$/i, '').toLowerCase())) return type;
      throw new DeliveryPolicyError(`${at} must be one of ${inWords(types)}${unless}`);
    };
    const said = members(value, place, { headerContentType: contentType }) as Partial<RequestPolicy>;
    return said.headerContentType === undefined ? undefined : { headerContentType: said.headerContentType };
  };

const disablesOverrides: Check<boolean> = (value, place) => {
  if (typeof value !== 'boolean') throw new DeliveryPolicyError(`${place} must be true or false`);
  return value;
};

/** The policy as JSON; null for an empty text, which takes it off. */
function parsed(text: string): unknown {
  if (text === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new DeliveryPolicyError('failed to parse JSON');
  }
}

/** A topic's delivery policy as it is kept and given back; null for an empty text, or one that says nothing. */
export function topicDeliveryPolicy(text: string): string | null {
  const sent = parsed(text);
  if (sent === null) return null;
  const { http } = members(sent, '', {
    http: (value, place) =>
      members(value, place, {
        defaultHealthyRetryPolicy: retryPolicy,
        disableSubscriptionOverrides: disablesOverrides,
        defaultThrottlePolicy: throttlePolicy,
        defaultRequestPolicy: requestPolicy(JSON_TYPES),
      }),
  }) as { http?: Partial<TopicPolicy['http']> };
  if (!http) return null;
  const { defaultHealthyRetryPolicy, disableSubscriptionOverrides = false, defaultThrottlePolicy, defaultRequestPolicy } = http;
  // What is undefined, JSON leaves out.
  return JSON.stringify({ http: { defaultHealthyRetryPolicy, disableSubscriptionOverrides, defaultThrottlePolicy, defaultRequestPolicy } } satisfies TopicPolicy);
}

/** A subscription's, as a topic's; `raw` is whether its messages are delivered alone, with more types to say of them. */
export function subscriptionDeliveryPolicy(text: string, raw: boolean): string | null {
  const sent = parsed(text);
  if (sent === null) return null;
  const said = members(sent, '', {
    healthyRetryPolicy: retryPolicy,
    sicklyRetryPolicy: exactly(null),
    throttlePolicy,
    requestPolicy: raw ? requestPolicy(RAW_TYPES) : requestPolicy(JSON_TYPES, ', unless the message is delivered raw'),
    guaranteed: exactly(false),
  }) as Partial<SubscriptionPolicy>;
  if (Object.keys(said).length === 0) return null;
  return JSON.stringify({
    healthyRetryPolicy: said.healthyRetryPolicy ?? null,
    sicklyRetryPolicy: null,
    throttlePolicy: said.throttlePolicy ?? null,
    requestPolicy: said.requestPolicy ?? null,
    guaranteed: false,
  } satisfies SubscriptionPolicy);
}

/** A topic's policy as its addresses have it when they have none of their own. */
export function effectiveTopicPolicy(kept: string | null): TopicPolicy {
  const { http } = kept === null ? { http: { disableSubscriptionOverrides: false } as TopicPolicy['http'] } : (JSON.parse(kept) as TopicPolicy);
  return {
    http: {
      defaultHealthyRetryPolicy: { ...DEFAULT_RETRY, ...http.defaultHealthyRetryPolicy },
      disableSubscriptionOverrides: http.disableSubscriptionOverrides,
      ...(http.defaultThrottlePolicy ? { defaultThrottlePolicy: http.defaultThrottlePolicy } : {}),
      defaultRequestPolicy: http.defaultRequestPolicy ?? DEFAULT_REQUEST,
    },
  };
}

/** How a subscription's messages go: as its own policy says, when its topic lets it have one, else as the topic's, else as SNS's defaults. */
export function effectivePolicy(kept: string | null, topicKept: string | null): EffectivePolicy {
  const { http } = effectiveTopicPolicy(topicKept);
  const own = kept === null || http.disableSubscriptionOverrides ? null : (JSON.parse(kept) as SubscriptionPolicy);
  return {
    healthyRetryPolicy: { ...DEFAULT_RETRY, ...(own?.healthyRetryPolicy ?? http.defaultHealthyRetryPolicy) },
    sicklyRetryPolicy: null,
    throttlePolicy: own?.throttlePolicy ?? http.defaultThrottlePolicy ?? null,
    requestPolicy: own?.requestPolicy ?? http.defaultRequestPolicy ?? DEFAULT_REQUEST,
    guaranteed: false,
  };
}

/**
 * How far from the shortest delay to the longest each function is at a retry
 * of the backoff phase, from 0 at the first to 1 at the last. AWS says it in
 * a drawing alone: these go through its points.
 */
const RISES: Record<BackoffFunction, (retry: number, last: number) => number> = {
  linear: (retry, last) => retry / last,
  arithmetic: (retry, last) => (retry * (retry + 1)) / (last * (last + 1)),
  geometric: (retry, last) => (retry / last) ** 2.5,
  exponential: (retry, last) => (2 ** retry - 1) / (2 ** last - 1),
};

/** The seconds before each retry, its four phases one after the other: at once, the shortest delay, the delays that grow, the longest. */
export function retryDelays({ minDelayTarget, maxDelayTarget, numRetries, numMaxDelayRetries, numNoDelayRetries, numMinDelayRetries, backoffFunction }: RetryPolicy): number[] {
  const phase = (retries: number, delay: (retry: number) => number) => Array.from({ length: retries }, (_, retry) => delay(retry));
  const growing = numRetries - numNoDelayRetries - numMinDelayRetries - numMaxDelayRetries;
  const rise = (retry: number) => (retry === 0 ? 0 : RISES[backoffFunction](retry, growing - 1));
  return [
    ...phase(numNoDelayRetries, () => 0),
    ...phase(numMinDelayRetries, () => minDelayTarget),
    ...phase(growing, (retry) => minDelayTarget + (maxDelayTarget - minDelayTarget) * rise(retry)),
    ...phase(numMaxDelayRetries, () => maxDelayTarget),
  ];
}

/**
 * When a message whose tries so far all failed is tried again; null when it
 * has had them all. A delay is the shortest there may be: up to a tenth more,
 * at random, keeps the messages that failed together from coming back
 * together.
 */
export function nextTry({ healthyRetryPolicy }: Pick<EffectivePolicy, 'healthyRetryPolicy'>, tries: number, now: Date, random = Math.random): Date | null {
  const delay = retryDelays(healthyRetryPolicy)[tries - 1];
  return delay === undefined ? null : new Date(now.getTime() + delay * 1000 * (1 + random() / 10));
}
