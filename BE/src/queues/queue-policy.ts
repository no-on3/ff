import { isDeepStrictEqual } from 'node:util';
import { MAX_POLICY_BYTES, PolicyProblem, policyProblem } from '../common/access-policy';
import { invalidAttributeValue, invalidValue, missingParameter, overLimit } from './sqs-error';

/** A statement of a queue's policy, as AddPermission writes one. */
interface Permission {
  Sid: string;
  Effect: 'Allow';
  Principal: { AWS: string | string[] };
  Action: string | string[];
  Resource: string;
}

/** A policy's document, its statements one or a list, as AWS takes both. */
type PolicyDocument = Record<string, unknown> & { Statement: unknown };

/** What SQS lets another account call, which AddPermission takes: its other operations are the owner's alone. */
const SHARED_ACTIONS = new Set([
  '*',
  'ChangeMessageVisibility',
  'DeleteMessage',
  'GetQueueAttributes',
  'GetQueueUrl',
  'ListDeadLetterSourceQueues',
  'PurgeQueue',
  'ReceiveMessage',
  'SendMessage',
]);

const PROBLEMS: Record<PolicyProblem, string> = {
  size: `It holds more than ${MAX_POLICY_BYTES} bytes.`,
  json: 'It is not a valid JSON map.',
  statement: 'It has no Statement.',
};

/** The Policy attribute as a queue keeps it: as sent, its form checked; '' removes it. */
export function policyOf(value: string): string | null {
  if (value === '') return null;
  const problem = policyProblem(value);
  if (problem) throw invalidAttributeValue(`Invalid value for the parameter Policy. Reason: ${PROBLEMS[problem]}`);
  return value;
}

/** Whether two policies say the same, whatever their spaces and the order of their keys. */
export const samePolicy = (a: string | null, b: string | null): boolean => a === b || (a !== null && b !== null && isDeepStrictEqual(JSON.parse(a), JSON.parse(b)));

const oneOrMany = (values: string[]): string | string[] => (values.length === 1 ? values[0] : values);

/** A list parameter of AddPermission's: one string at least. */
function strings(input: Record<string, unknown>, name: string): string[] {
  const value = input[name];
  if (!Array.isArray(value) || value.length === 0) throw missingParameter(name);
  return (value as unknown[]).map(String);
}

/** AddPermission's and RemovePermission's Label: a statement's ID, by SQS's rule for names. */
export function labelOf(input: Record<string, unknown>): string {
  const label = input.Label;
  if (label === undefined || label === null || label === '') throw missingParameter('Label');
  if (typeof label !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(label)) {
    throw invalidValue(label, 'Label', 'Can only include alphanumeric characters, hyphens, or underscores. 1 to 80 in length.');
  }
  return label;
}

/** The statement an AddPermission asks for, on the queue of that ARN: those accounts may call those operations. */
export function permissionOf(input: Record<string, unknown>, queueArn: string): Permission {
  const label = labelOf(input);
  const accounts = strings(input, 'AWSAccountIds');
  const unknown = accounts.find((account) => !/^\d{12}$/.test(account));
  if (unknown !== undefined) throw invalidValue(`[${unknown}]`, 'PrincipalId', 'Unable to verify.');
  const actions = strings(input, 'Actions');
  const refused = actions.find((action) => !SHARED_ACTIONS.has(action));
  if (refused !== undefined) throw invalidValue(`SQS:${refused}`, 'ActionName', 'Please refer to the appropriate WSDL for a list of valid actions.');
  return {
    Sid: label,
    Effect: 'Allow',
    Principal: { AWS: oneOrMany(accounts.map((account) => `arn:aws:iam::${account}:root`)) },
    Action: oneOrMany(actions.map((action) => `SQS:${action}`)),
    Resource: queueArn,
  };
}

const statementsOf = (document: PolicyDocument): unknown[] => (Array.isArray(document.Statement) ? (document.Statement as unknown[]) : [document.Statement]);
const labelled = (label: string) => (statement: unknown) => (statement as { Sid?: unknown } | null)?.Sid === label;

/** The policy with this statement after the others, or a policy of its own, as SQS makes one; a label it has already is refused. */
export function withPermission(policy: string | null, permission: Permission): string {
  const document: PolicyDocument =
    policy === null ? { Version: '2008-10-17', Id: `${permission.Resource}/SQSDefaultPolicy`, Statement: [] } : (JSON.parse(policy) as PolicyDocument);
  const statements = statementsOf(document);
  if (statements.some(labelled(permission.Sid))) throw invalidValue(permission.Sid, 'Label', 'Already exists.');
  const text = JSON.stringify({ ...document, Statement: [...statements, permission] });
  if (policyProblem(text) === 'size') throw overLimit(`The queue's policy would hold more than ${MAX_POLICY_BYTES} bytes: remove a permission first.`);
  return text;
}

/** The policy without the statement of that label; none once it held no other, as SQS's. */
export function withoutPermission(policy: string | null, label: string): string | null {
  const document = policy === null ? undefined : (JSON.parse(policy) as PolicyDocument);
  const statements = document ? statementsOf(document) : [];
  const left = statements.filter((statement) => !labelled(label)(statement));
  if (left.length === statements.length) throw invalidValue(label, 'Label', "can't find label.");
  return left.length === 0 ? null : JSON.stringify({ ...document, Statement: left });
}
