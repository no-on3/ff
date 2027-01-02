import { isDeepStrictEqual } from 'node:util';

/** The most an access policy of AWS's holds on FF, a function's, a bucket's, a queue's or a topic's: 20 KB, as on AWS for the first two. */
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

/** A policy's document, its statements one or a list, as AWS takes both. */
type PolicyDocument = Record<string, unknown> & { Statement: unknown };

/** A statement of a policy as AddPermission writes one, SQS's and SNS's: these accounts may call these operations on the resource. */
export interface Permission {
  Sid: string;
  Effect: 'Allow';
  Principal: { AWS: string | string[] };
  Action: string | string[];
  Resource: string;
}

const oneOrMany = (values: string[]): string | string[] => (values.length === 1 ? values[0] : values);

/** The statement of that label: the accounts' root users, and the operations as the service names them in a policy, such as SQS:SendMessage. */
export const permission = (label: string, accounts: string[], actions: string[], resource: string): Permission => ({
  Sid: label,
  Effect: 'Allow',
  Principal: { AWS: oneOrMany(accounts.map((account) => `arn:aws:iam::${account}:root`)) },
  Action: oneOrMany(actions),
  Resource: resource,
});

/** Whether two policies say the same, whatever their spaces and the order of their keys. */
export const samePolicy = (a: string | null, b: string | null): boolean => a === b || (a !== null && b !== null && isDeepStrictEqual(JSON.parse(a), JSON.parse(b)));

const statementsOf = (document: PolicyDocument): unknown[] => (Array.isArray(document.Statement) ? (document.Statement as unknown[]) : [document.Statement]);
const labelled = (label: string) => (statement: unknown) => (statement as { Sid?: unknown } | null)?.Sid === label;

/** The policy with this statement after the others; what is wrong with that when it can't be: its label there already, or too large. */
export function withPermission(policy: string, added: Permission): { policy: string } | { problem: 'label' | 'size' } {
  const document = JSON.parse(policy) as PolicyDocument;
  const statements = statementsOf(document);
  if (statements.some(labelled(added.Sid))) return { problem: 'label' };
  const text = JSON.stringify({ ...document, Statement: [...statements, added] });
  return policyProblem(text) === 'size' ? { problem: 'size' } : { policy: text };
}

/** The policy without the statement of that label; null once it held no other, and undefined when it has none of that label. */
export function withoutPermission(policy: string | null, label: string): string | null | undefined {
  if (policy === null) return undefined;
  const document = JSON.parse(policy) as PolicyDocument;
  const statements = statementsOf(document);
  const left = statements.filter((statement) => !labelled(label)(statement));
  if (left.length === statements.length) return undefined;
  return left.length === 0 ? null : JSON.stringify({ ...document, Statement: left });
}
