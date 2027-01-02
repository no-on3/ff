import { MAX_POLICY_BYTES, Permission, PolicyProblem, permission, policyProblem, withPermission as withStatement, withoutPermission as withoutStatement } from '../common/access-policy';
import { invalidAttributeValue, invalidValue, missingParameter, overLimit } from './sqs-error';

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
  return permission(
    label,
    accounts,
    actions.map((action) => `SQS:${action}`),
    queueArn,
  );
}

/** The policy with this statement after the others, or a policy of its own, as SQS makes one; a label it has already is refused. */
export function withPermission(policy: string | null, added: Permission): string {
  const changed = withStatement(policy ?? JSON.stringify({ Version: '2008-10-17', Id: `${added.Resource}/SQSDefaultPolicy`, Statement: [] }), added);
  if ('policy' in changed) return changed.policy;
  if (changed.problem === 'label') throw invalidValue(added.Sid, 'Label', 'Already exists.');
  throw overLimit(`The queue's policy would hold more than ${MAX_POLICY_BYTES} bytes: remove a permission first.`);
}

/** The policy without the statement of that label; none once it held no other, as SQS's. */
export function withoutPermission(policy: string | null, label: string): string | null {
  const left = withoutStatement(policy, label);
  if (left === undefined) throw invalidValue(label, 'Label', "can't find label.");
  return left;
}
