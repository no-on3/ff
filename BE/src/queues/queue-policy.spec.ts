/** L1: a queue's policy, as SQS keeps one, and its permissions, as AWS answered them on 2024-04-30 (LocalStack's recordings). */
import { MAX_POLICY_BYTES } from '../common/access-policy';
import { labelOf, permissionOf, policyOf, samePolicy, withPermission, withoutPermission } from './queue-policy';
import { SqsError } from './sqs-error';

const ARN = 'arn:aws:sqs:tn-tunis-1:000000000001:orders';
const refusal = (work: () => unknown): string => {
  try {
    work();
  } catch (error) {
    if (error instanceof SqsError) return `${error.type}: ${error.message}`;
    throw error;
  }
  return 'accepted';
};
const asked = (extra: object = {}) => ({ Label: 'shop', AWSAccountIds: ['000000000002'], Actions: ['ReceiveMessage'], ...extra });
const read = (policy: string | null) => JSON.parse(policy ?? 'null') as unknown;

describe("a queue's Policy attribute", () => {
  it('is kept as sent, its spaces too; an empty one removes it', () => {
    const policy = '{ "Statement": [], "Version": "2012-10-17" }';
    expect(policyOf(policy)).toBe(policy);
    expect(policyOf('')).toBeNull();
  });

  it("is refused when it isn't a JSON map with a Statement, or holds over 20 KB", () => {
    const problem = (policy: string) => refusal(() => policyOf(policy));
    expect(problem('not json')).toBe('InvalidAttributeValue: Invalid value for the parameter Policy. Reason: It is not a valid JSON map.');
    expect(problem('[]')).toBe('InvalidAttributeValue: Invalid value for the parameter Policy. Reason: It is not a valid JSON map.');
    expect(problem('{}')).toBe('InvalidAttributeValue: Invalid value for the parameter Policy. Reason: It has no Statement.');
    expect(problem(`{"Statement": "${'x'.repeat(MAX_POLICY_BYTES)}"}`)).toBe('InvalidAttributeValue: Invalid value for the parameter Policy. Reason: It holds more than 20480 bytes.');
  });

  it('is the same as another that says the same, in another order or with other spaces', () => {
    expect(samePolicy('{"Version": "1", "Statement": []}', '{"Statement":[],"Version":"1"}')).toBe(true);
    expect(samePolicy('{"Statement":[1,2]}', '{"Statement":[2,1]}')).toBe(false);
    expect([samePolicy(null, null), samePolicy(null, '{"Statement":[]}')]).toEqual([true, false]);
  });
});

describe("AddPermission and RemovePermission, as AWS's", () => {
  it("makes the queue's policy with the first statement, one account and one action not lists, and adds the others after it", () => {
    const first = withPermission(null, permissionOf(asked(), ARN));
    const statement = { Sid: 'shop', Effect: 'Allow', Principal: { AWS: 'arn:aws:iam::000000000002:root' }, Action: 'SQS:ReceiveMessage', Resource: ARN };
    expect(read(first)).toEqual({ Version: '2008-10-17', Id: `${ARN}/SQSDefaultPolicy`, Statement: [statement] });

    const both = withPermission(first, permissionOf(asked({ Label: 'both', AWSAccountIds: ['000000000002', '000000000003'], Actions: ['SendMessage', '*'] }), ARN));
    const second = { Sid: 'both', Effect: 'Allow', Principal: { AWS: ['arn:aws:iam::000000000002:root', 'arn:aws:iam::000000000003:root'] }, Action: ['SQS:SendMessage', 'SQS:*'], Resource: ARN };
    expect(read(both)).toEqual({ Version: '2008-10-17', Id: `${ARN}/SQSDefaultPolicy`, Statement: [statement, second] });

    expect(read(withoutPermission(both, 'shop'))).toEqual({ Version: '2008-10-17', Id: `${ARN}/SQSDefaultPolicy`, Statement: [second] });
  });

  it('keeps what a policy set as an attribute says, one statement that is no list too', () => {
    const own = { Effect: 'Allow', Principal: { Service: 's3.amazonaws.com' }, Action: 'sqs:SendMessage', Resource: ARN };
    const policy = withPermission(JSON.stringify({ Version: '2012-10-17', Statement: own }), permissionOf(asked(), ARN));
    expect(read(policy)).toEqual({ Version: '2012-10-17', Statement: [own, expect.objectContaining({ Sid: 'shop' })] });
    expect(read(withoutPermission(policy, 'shop'))).toEqual({ Version: '2012-10-17', Statement: [own] });
  });

  it('leaves no policy once the last statement is removed', () => {
    expect(withoutPermission(withPermission(null, permissionOf(asked(), ARN)), 'shop')).toBeNull();
  });

  it("refuses a label the policy has, and one it hasn't, in AWS's words", () => {
    const policy = withPermission(null, permissionOf(asked(), ARN));
    expect(refusal(() => withPermission(policy, permissionOf(asked({ AWSAccountIds: ['000000000003'] }), ARN)))).toBe('InvalidParameterValue: Value shop for parameter Label is invalid. Reason: Already exists.');
    expect(refusal(() => withoutPermission(policy, 'other'))).toBe("InvalidParameterValue: Value other for parameter Label is invalid. Reason: can't find label.");
    expect(refusal(() => withoutPermission(null, 'shop'))).toBe("InvalidParameterValue: Value shop for parameter Label is invalid. Reason: can't find label.");
  });

  it("refuses a request without what it needs, an account that is none, an operation only the owner calls, a label that isn't a name", () => {
    const permission = (extra: object) => refusal(() => permissionOf(asked(extra), ARN));
    expect(refusal(() => labelOf({}))).toBe('MissingParameter: The request must contain the parameter Label.');
    expect(permission({ AWSAccountIds: [] })).toBe('MissingParameter: The request must contain the parameter AWSAccountIds.');
    expect(permission({ Actions: undefined })).toBe('MissingParameter: The request must contain the parameter Actions.');
    expect(permission({ AWSAccountIds: ['shop'] })).toBe('InvalidParameterValue: Value [shop] for parameter PrincipalId is invalid. Reason: Unable to verify.');
    expect(permission({ Actions: ['DeleteQueue'] })).toBe('InvalidParameterValue: Value SQS:DeleteQueue for parameter ActionName is invalid. Reason: Please refer to the appropriate WSDL for a list of valid actions.');
    expect(permission({ Label: 'a label' })).toContain('Value a label for parameter Label is invalid.');
  });

  it('refuses a statement that would take the policy past 20 KB', () => {
    const full = JSON.stringify({ Statement: [{ Sid: 'x'.repeat(MAX_POLICY_BYTES - 100) }] });
    expect(refusal(() => withPermission(full, permissionOf(asked(), ARN)))).toBe("OverLimit: The queue's policy would hold more than 20480 bytes: remove a permission first.");
  });
});
