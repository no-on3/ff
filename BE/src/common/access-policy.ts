/** The most an access policy of AWS's holds on FF, a function's, a bucket's or a queue's: 20 KB, as on AWS for the first two. */
export const MAX_POLICY_BYTES = 20 * 1024;

/** What an access policy is refused for, before its service's own words: too large, no JSON object, or no Statement. */
export type PolicyProblem = 'size' | 'json' | 'statement';

/**
 * What is wrong with the form of an access policy sent as text: nothing for a
 * JSON object with a Statement within the size. What it says isn't read, as FF
 * keeps a policy for the move to AWS, without effect: an access key of the
 * account says what it reaches.
 */
export function policyProblem(text: string): PolicyProblem | undefined {
  if (Buffer.byteLength(text) > MAX_POLICY_BYTES) return 'size';
  let policy: unknown;
  try {
    policy = JSON.parse(text);
  } catch {
    return 'json';
  }
  if (typeof policy !== 'object' || policy === null || Array.isArray(policy)) return 'json';
  return 'Statement' in policy ? undefined : 'statement';
}
