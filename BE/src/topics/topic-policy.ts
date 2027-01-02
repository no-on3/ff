import { MAX_POLICY_BYTES, Permission, permission, withPermission, withoutPermission } from '../common/access-policy';
import { QueryInput } from '../common/query-protocol';
import { defaultPolicy } from './sns-attributes';
import { invalidParameter } from './sns-error';

/** What SNS lets another account call on a topic, which AddPermission takes. */
const SHARED_ACTIONS = new Set(['AddPermission', 'DeleteTopic', 'GetTopicAttributes', 'ListSubscriptionsByTopic', 'Publish', 'RemovePermission', 'SetTopicAttributes', 'Subscribe']);

/** The most accounts, or operations, one statement names here: the policy's own size ends it sooner. */
const MAX_NAMED = 200;

/** AddPermission's and RemovePermission's Label: a statement's ID. */
export function labelOf(input: QueryInput): string {
  const label = input.required('Label');
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(label)) throw invalidParameter('Label Reason: it is 1 to 80 letters, digits, hyphens or underscores');
  return label;
}

/** The statement an AddPermission asks for, on the topic of that ARN: those accounts may call those operations. */
export function permissionOf(input: QueryInput, topicArn: string): Permission {
  const label = labelOf(input);
  const accounts = input.texts('AWSAccountId', MAX_NAMED);
  if (accounts.length === 0) throw invalidParameter('AWSAccountId Reason: no value for required parameter');
  const unknown = accounts.find((account) => !/^\d{12}$/.test(account));
  if (unknown !== undefined) throw invalidParameter(`AWSAccountId Reason: ${unknown.slice(0, 100)} is no account's ID`);
  const actions = input.texts('ActionName', MAX_NAMED);
  if (actions.length === 0) throw invalidParameter('ActionName Reason: no value for required parameter');
  if (!actions.every((action) => SHARED_ACTIONS.has(action))) throw invalidParameter('Policy statement action out of service scope!');
  return permission(
    label,
    accounts,
    actions.map((action) => `SNS:${action}`),
    topicArn,
  );
}

/** A topic's policy with this statement after the others, after the one SNS gives every topic when it has none of its own. */
export function policyWith(policy: string | null, added: Permission, accountId: string): string {
  const changed = withPermission(policy ?? defaultPolicy(added.Resource, accountId), added);
  if ('policy' in changed) return changed.policy;
  throw invalidParameter(changed.problem === 'label' ? 'Statement already exists' : `Policy Reason: it would hold more than ${MAX_POLICY_BYTES} bytes: remove a permission first`);
}

/** A topic's policy without the statement of that label, as it is when it has none; SNS's own again once it holds no other. */
export function policyWithout(policy: string | null, label: string): string | null {
  const left = withoutPermission(policy, label);
  return left === undefined ? policy : left;
}
