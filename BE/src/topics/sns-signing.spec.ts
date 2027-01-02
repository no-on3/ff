/**
 * L1: how a topic's messages are signed (ADR 0021): the text AWS's guide
 * gives as its example of what is signed, and a signature of each version,
 * checked as a message's reader checks it.
 */
import { generateKeyPairSync, verify } from 'node:crypto';
import { certificateOf, certificatePath, signatureOf, stringToSign } from './sns-signing';

/** https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message-verify-message-signature.html */
const NOTIFICATION = {
  Type: 'Notification',
  MessageId: '4d4dc071-ddbf-465d-bba8-08f81c89da64',
  TopicArn: 'arn:aws:sns:us-east-2:123456789012:s4-MySNSTopic-1G1WEFCOXTC0P',
  Subject: 'My subject',
  Message: 'My Test Message',
  Timestamp: '2019-01-31T04:37:04.321Z',
};
const SIGNED = `Message
My Test Message
MessageId
4d4dc071-ddbf-465d-bba8-08f81c89da64
Subject
My subject
Timestamp
2019-01-31T04:37:04.321Z
TopicArn
arn:aws:sns:us-east-2:123456789012:s4-MySNSTopic-1G1WEFCOXTC0P
Type
Notification
`;
const CONFIRMATION = `Message
Please confirm your subscription
MessageId
3d891288-136d-417f-bc05-901c108273ee
SubscribeURL
https://sns.us-east-2.amazonaws.com/...
Timestamp
2024-01-01T00:00:00.000Z
Token
abc123...
TopicArn
arn:aws:sns:us-east-2:123456789012:MyTopic
Type
SubscriptionConfirmation
`;

describe("a message's signature (L1)", () => {
  it("covers AWS's example's text, a Subject where there is one, and a confirmation's fields", () => {
    expect(stringToSign(NOTIFICATION)).toBe(SIGNED);
    expect(stringToSign({ ...NOTIFICATION, Subject: undefined })).toBe(SIGNED.replace('Subject\nMy subject\n', ''));
    expect(
      stringToSign({
        Type: 'SubscriptionConfirmation',
        MessageId: '3d891288-136d-417f-bc05-901c108273ee',
        Token: 'abc123...',
        TopicArn: 'arn:aws:sns:us-east-2:123456789012:MyTopic',
        Message: 'Please confirm your subscription',
        SubscribeURL: 'https://sns.us-east-2.amazonaws.com/...',
        Timestamp: '2024-01-01T00:00:00.000Z',
      }),
    ).toBe(CONFIRMATION);
  });

  it('is by SHA1 for version 1 and by SHA256 for version 2, with the key whose certificate it names', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const key = { privateKey, certificateUrl: 'https://sns.example.com/SimpleNotificationService-0.pem' };
    for (const [version, hash, other] of [['1', 'sha1', 'sha256'], ['2', 'sha256', 'sha1']] as const) {
      const { Signature, ...said } = await signatureOf(NOTIFICATION, version, key);
      expect(said).toEqual({ SignatureVersion: version, SigningCertURL: key.certificateUrl });
      const good = (text: string, by: string) => verify(by, Buffer.from(text), publicKey, Buffer.from(Signature, 'base64'));
      expect([good(SIGNED, hash), good(SIGNED, other), good(SIGNED.replace('My subject', 'my subject'), hash)]).toEqual([true, false, false]);
    }
  });

  it("names a key by its certificate's address, and by no other", () => {
    const id = '0123456789abcdef'.repeat(2);
    expect(certificateOf(certificatePath(id))).toBe(id);
    for (const path of ['/', `${certificatePath(id)}/`, certificatePath(id.toUpperCase()), certificatePath(id.slice(1)), `/a${certificatePath(id)}`]) expect(certificateOf(path)).toBeUndefined();
  });
});
