/** L1: a topic's permissions, statements of its policy, as SNS's AddPermission and RemovePermission change it. */
import { MAX_POLICY_BYTES } from '../common/access-policy';
import { QueryInput } from '../common/query-protocol';
import { defaultPolicy } from './sns-attributes';
import { permissionOf, policyWith, policyWithout } from './topic-policy';

const ACCOUNT = '000000000001';
const ARN = `arn:aws:sns:tn-tunis-1:${ACCOUNT}:orders`;
const shop = permissionOf(QueryInput.of({ Label: 'shop', AWSAccountId: { member: ['210987654321', '210987654322'] }, ActionName: { member: ['Publish'] } }), ARN);

describe("a topic's permissions (L1)", () => {
  it("adds one after SNS's own statement when the topic has no policy, and after the policy's when it has one", () => {
    const own = JSON.parse(defaultPolicy(ARN, ACCOUNT)) as { Statement: unknown[] };
    const statement = { Sid: 'shop', Effect: 'Allow', Principal: { AWS: ['arn:aws:iam::210987654321:root', 'arn:aws:iam::210987654322:root'] }, Action: 'SNS:Publish', Resource: ARN };

    expect(JSON.parse(policyWith(null, shop, ACCOUNT))).toEqual({ ...own, Statement: [...own.Statement, statement] });
    expect(JSON.parse(policyWith('{"Version":"2012-10-17","Statement":{"Sid":"mine"}}', shop, ACCOUNT))).toEqual({ Version: '2012-10-17', Statement: [{ Sid: 'mine' }, statement] });
  });

  it("removes one by its label, SNS's own policy being back once no statement is left, and changes nothing for a label there is none of", () => {
    const mine = '{"Statement":[{"Sid":"mine"}]}';
    expect(JSON.parse(policyWithout(policyWith(mine, shop, ACCOUNT), 'shop') as string)).toEqual(JSON.parse(mine));
    expect([policyWithout(mine, 'mine'), policyWithout(mine, 'shop'), policyWithout(null, 'shop')]).toEqual([null, mine, null]);
  });

  it('refuses one that would take the policy past its size', () => {
    const large = JSON.stringify({ Statement: [{ Sid: 'large', Resource: 'a'.repeat(MAX_POLICY_BYTES - 100) }] });
    expect(() => policyWith(large, shop, ACCOUNT)).toThrow(`Invalid parameter: Policy Reason: it would hold more than ${MAX_POLICY_BYTES} bytes: remove a permission first`);
  });
});
