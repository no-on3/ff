/**
 * L1: a message published to a topic (ADR 0021): how it is sized, what each
 * protocol gets of it, and the JSON its subscribers get. The refusals, in
 * SNS's words, are in the table that the database's tests play
 * (sns-examples.json).
 */
import { QueryInput, QueryValue } from '../common/query-protocol';
import { SnsError } from './sns-error';
import { Notification, NotificationEvent, checkBatchSize, publicationOf } from './sns-messages';

const TOPIC = { maximumMessageSize: null, fifo: false, contentBasedDeduplication: false };
const AT = new Date('2027-01-02T10:00:00.000Z');
const ARN = 'arn:aws:sns:tn-tunis-1:000000000001:orders';
const publication = (input: { [name: string]: QueryValue }, topic: Parameters<typeof publicationOf>[1] = TOPIC) => publicationOf(QueryInput.of(input), topic);
const attributes = (...entries: Array<[string, string, string]>) => ({ entry: entries.map(([Name, DataType, value]) => ({ Name, Value: { DataType, [DataType.startsWith('Binary') ? 'BinaryValue' : 'StringValue']: value } })) });
const SIGNATURE = { SignatureVersion: '1' as const, Signature: 'c2lnbmVk', SigningCertURL: 'https://sns.example.com/SimpleNotificationService-0.pem' };
const signed = () => jest.fn(async (_fields: object) => SIGNATURE);
const context = (sign = signed()) => ({ topicArn: ARN, at: AT, unsubscribeUrl: (subscription: string) => `https://sns.example.com/?SubscriptionArn=${subscription}`, sign });
const notification = (input: { Message: string; [name: string]: QueryValue }, sign = signed()) => Notification.of(publication(input), input.Message, context(sign));
const messageOf = (work: () => unknown): string => {
  try {
    work();
  } catch (error) {
    if (error instanceof SnsError) return error.message;
    throw error;
  }
  return 'accepted';
};

describe('a message published to a topic (L1)', () => {
  it("is sized in bytes, its attributes' names, types and values with it, within its topic's largest", () => {
    expect(publication({ Message: 'café' }).sizeBytes).toBe(5);
    // Each attribute's name, type and value; a binary one's bytes, not its base64.
    expect(publication({ Message: 'a', MessageAttributes: attributes(['colour', 'String', 'blue'], ['picture', 'Binary', 'AAEC']) }).sizeBytes).toBe(1 + (6 + 6 + 4) + (7 + 6 + 3));

    const sizes = [262_144, 262_145].map((length) => messageOf(() => publication({ Message: 'a'.repeat(length) })));
    expect(sizes).toEqual(['accepted', 'Invalid parameter: Message too long']);
    const smaller = { ...TOPIC, maximumMessageSize: 1024 };
    expect(messageOf(() => publication({ Message: 'a'.repeat(1024) }, smaller))).toBe('accepted');
    expect(messageOf(() => publication({ Message: 'a'.repeat(1020), MessageAttributes: attributes(['a', 'String', 'b']) }, smaller))).toBe('Invalid parameter: Message too long');
    const half = publication({ Message: 'a'.repeat(512) });
    expect([messageOf(() => checkBatchSize([half, half], smaller)), messageOf(() => checkBatchSize([half, half, publication({ Message: 'a' })], smaller))]).toEqual([
      'accepted',
      'The length of all the batch messages put together is more than the limit.',
    ]);
  });

  it('has a message for each protocol its JSON names with a text, and its default for the others', () => {
    const structured = (message: object) => publication({ Message: JSON.stringify(message), MessageStructure: 'json' });
    expect(structured({ default: 'all', sqs: 'queues', lambda: 5, https: '' })).toMatchObject({ message: 'all', perProtocol: { sqs: 'queues' } });
    expect(Object.keys(structured({ default: 'all', lambda: null, https: '' }).perProtocol)).toEqual([]);
    for (const nothing of [{ default: '' }, { default: 5 }, {}]) {
      expect(messageOf(() => structured(nothing))).toBe('Invalid parameter: Message Structure - No default entry in JSON message body');
    }
    for (const Message of ['[]', 'null', '"text"', '{']) {
      expect(messageOf(() => publication({ Message, MessageStructure: 'json' }))).toBe('Invalid parameter: Message Structure - JSON message body failed to parse');
    }
  });
});

describe("SNS's JSON of a message (L1)", () => {
  it("is each subscriber's own by its link alone, signed once without it, and its bytes are those counted", async () => {
    const sign = signed();
    const made = await notification({ Message: 'été "2027"\n', Subject: 'Ventes été', MessageAttributes: attributes(['ville', 'String', 'Béja'], ['picture', 'Binary', 'AAEC']) }, sign);
    const [one, two] = [made.for(`${ARN}:1`), made.for(`${ARN}:22`)];

    expect(JSON.parse(one.body)).toEqual({
      Type: 'Notification',
      MessageId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      TopicArn: ARN,
      Subject: 'Ventes été',
      Message: 'été "2027"\n',
      Timestamp: '2027-01-02T10:00:00.000Z',
      ...SIGNATURE,
      UnsubscribeURL: `https://sns.example.com/?SubscriptionArn=${ARN}:1`,
      MessageAttributes: { ville: { Type: 'String', Value: 'Béja' }, picture: { Type: 'Binary', Value: 'AAEC' } },
    });
    expect([one.sizeBytes, two.sizeBytes]).toEqual([one, two].map(({ body }) => Buffer.byteLength(body)));
    expect(JSON.parse(two.body)).toEqual({ ...(JSON.parse(one.body) as object), UnsubscribeURL: `https://sns.example.com/?SubscriptionArn=${ARN}:22` });
    expect(sign).toHaveBeenCalledTimes(1);
    const [parts] = sign.mock.calls[0] as [Record<string, string | undefined>];
    expect(Object.keys(parts).filter((name) => parts[name] !== undefined)).toEqual(['Type', 'MessageId', 'TopicArn', 'Subject', 'Message', 'Timestamp']);
  });

  it('can be sent to a queue whatever control characters the message has, which JSON escapes, but for the two no XML holds', async () => {
    const sendable = await Promise.all(['a\u0000b\u001f', '\ud800', '\ufffe'].map(async (Message) => (await notification({ Message })).isSendable));
    expect(sendable).toEqual([true, true, false]);
  });
});

describe("SNS's event, which a function gets of a message (L1)", () => {
  it("holds the message as Lambda's event names it, no subject as null, signed without it, and each subscriber's own ARN and link", async () => {
    const sign = signed();
    const made = await NotificationEvent.of(publication({ Message: 'été "2027"\n' }), 'été "2027"\n', context(sign));
    const [one, two] = [made.for(`${ARN}:1`), made.for(`${ARN}:22`)];

    const event = (subscription: string) => ({
      Records: [
        {
          EventSource: 'aws:sns',
          EventVersion: '1.0',
          EventSubscriptionArn: subscription,
          Sns: {
            Type: 'Notification',
            MessageId: expect.stringMatching(/^[0-9a-f-]{36}$/),
            TopicArn: ARN,
            Subject: null,
            Message: 'été "2027"\n',
            Timestamp: '2027-01-02T10:00:00.000Z',
            SignatureVersion: '1',
            Signature: SIGNATURE.Signature,
            SigningCertUrl: SIGNATURE.SigningCertURL,
            UnsubscribeUrl: `https://sns.example.com/?SubscriptionArn=${subscription}`,
            MessageAttributes: {},
          },
        },
      ],
    });
    expect([JSON.parse(one.body), JSON.parse(two.body)]).toEqual([event(`${ARN}:1`), event(`${ARN}:22`)]);
    expect([one.sizeBytes, two.sizeBytes]).toEqual([one, two].map(({ body }) => Buffer.byteLength(body)));
    expect(sign).toHaveBeenCalledTimes(1);
    expect(sign.mock.calls[0][0]).toMatchObject({ Subject: undefined, Message: 'été "2027"\n' });
  });
});
