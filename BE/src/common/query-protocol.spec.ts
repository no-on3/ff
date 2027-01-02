/**
 * L1: AWS's Query protocol, read and written once for every service that
 * speaks it: the requests AWS's own clients sent, recorded whole
 * (hack/spikes/sns/recordings); lists and maps in their numbers' order; what
 * can't be read refused; and the answers' XML.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_PARAMETERS, QueryInput, QueryInputError, queryAnswer, queryError } from './query-protocol';

const RECORDINGS = join(__dirname, '../../../hack/spikes/sns/recordings');

interface Recorded {
  tool: string;
  service: string;
  method: string;
  operation: string;
  body: string;
}

/** Every request to SNS that AWS's clients sent, by client. */
const recorded: Recorded[] = readdirSync(RECORDINGS).flatMap((file) =>
  readFileSync(join(RECORDINGS, file), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Recorded)
    .filter(({ service, method }) => service === 'sns' && method === 'POST'),
);

const model = JSON.parse(readFileSync(join(__dirname, '../topics/sns-api-model/operations.json'), 'utf8')) as {
  operations: Array<{ name: string; parameters: string[]; required: string[] }>;
};

const refusal = (read: () => unknown): { kind: string; message: string } => {
  try {
    read();
  } catch (error) {
    if (error instanceof QueryInputError) return { kind: error.kind, message: error.message };
    throw error;
  }
  throw new Error('not refused');
};

describe("the Query protocol's requests (L1)", () => {
  it("reads every request AWS's clients sent: its operation, and each parameter its model requires", () => {
    expect(recorded.length).toBeGreaterThan(100);
    for (const { body, operation } of recorded) {
      const input = QueryInput.read(Buffer.from(body, 'base64').toString('utf8'));
      const { required } = model.operations.find(({ name }) => name === operation)!;

      expect([input.text('Action'), input.text('Version')]).toEqual([operation, '2010-03-31']);
      // A list or a map has no text of its own: each is read as one below.
      for (const name of required.filter((one) => !['PublishBatchRequestEntries', 'AWSAccountId', 'ActionName', 'Tags', 'TagKeys'].includes(one))) expect(input.text(name)).toEqual(expect.any(String));
    }
  });

  it("reads a batch's entries, each with its attributes, as the SDKs flatten them", () => {
    const batch = QueryInput.read(
      'PublishBatchRequestEntries.member.2.Id=b&PublishBatchRequestEntries.member.2.Message=two+words' +
        '&PublishBatchRequestEntries.member.1.Id=a&PublishBatchRequestEntries.member.1.Message=%D9%85%D8%B1%D8%AD%D8%A8%D8%A7%2B' +
        '&PublishBatchRequestEntries.member.1.MessageAttributes.entry.1.Name=kind&PublishBatchRequestEntries.member.1.MessageAttributes.entry.1.Value.DataType=String' +
        '&PublishBatchRequestEntries.member.1.MessageAttributes.entry.1.Value.StringValue=order',
    ).list('PublishBatchRequestEntries', 10);

    expect(batch.map((entry) => [entry.required('Id'), entry.required('Message')])).toEqual([
      ['a', 'مرحبا+'],
      ['b', 'two words'],
    ]);
    const attributes = batch[0].map('MessageAttributes', 10, { key: 'Name', value: 'Value' });
    expect([...attributes].map(([name, value]) => [name, value.text('DataType'), value.text('StringValue')])).toEqual([['kind', 'String', 'order']]);
    expect(batch[1].map('MessageAttributes', 10).size).toBe(0);
  });

  it('reads maps and lists in the order of their numbers, whatever the numbers, one with no value as empty', () => {
    const input = QueryInput.read('Attributes.entry.10.key=b&Attributes.entry.10.value=2&Attributes.entry.9.key=a&Attributes.entry.9.value=1&Attributes.entry.999999999.key=c&TagKeys.member.2=y&TagKeys.member.1=x');

    expect([...input.textMap('Attributes', 5)]).toEqual([
      ['a', '1'],
      ['b', '2'],
      ['c', ''],
    ]);
    expect(input.texts('TagKeys', 5)).toEqual(['x', 'y']);
    expect([input.texts('ActionName', 5), input.text('TagKeys'), input.text('NextToken')]).toEqual([[], undefined, undefined]);
  });

  it('takes a name as data, whatever it is', () => {
    const input = QueryInput.read('__proto__=a&constructor.prototype=b&Attributes.entry.1.key=__proto__&Attributes.entry.1.value=c');

    expect([input.text('__proto__'), input.text('constructor'), input.text('toString')]).toEqual(['a', undefined, undefined]);
    expect([...input.textMap('Attributes', 5)]).toEqual([['__proto__', 'c']]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("refuses what can't be read: a broken escape, bytes that aren't UTF-8, a name given twice, one no operation has, too many", () => {
    expect(refusal(() => QueryInput.read('Message=100%'))).toMatchObject({ kind: 'malformed', message: expect.stringContaining('begins no escape') });
    expect(refusal(() => QueryInput.read('Message=%C3%28'))).toMatchObject({ kind: 'malformed' });
    expect(refusal(() => QueryInput.read('Name=a&Name=b'))).toEqual({ kind: 'malformed', message: 'The request gives "Name" twice.' });
    expect(refusal(() => QueryInput.read('Attributes..key=a'))).toMatchObject({ kind: 'malformed' });
    expect(refusal(() => QueryInput.read(`${'a.'.repeat(1000)}b=c`))).toMatchObject({ kind: 'malformed' });
    expect(refusal(() => QueryInput.read(Array.from({ length: MAX_PARAMETERS + 1 }, (_, n) => `p${n}=`).join('&')))).toEqual({ kind: 'malformed', message: `The request has more than ${MAX_PARAMETERS} parameters.` });
  });

  it("refuses an input that isn't the operation's: absent, too long a list, a number that is none, a key twice, neither true nor false", () => {
    const input = QueryInput.read('TagKeys.member.1=a&TagKeys.member.2=b&Tags.member.0.Key=a&Attributes.entry.1.key=a&Attributes.entry.2.key=a&ReturnSubscriptionArn=yes&Entries.member.1.Id=');

    expect(refusal(() => input.required('TopicArn'))).toEqual({ kind: 'missing', message: 'TopicArn' });
    expect(refusal(() => input.list('Entries', 1)[0].required('Message'))).toEqual({ kind: 'missing', message: 'Entries.member.1.Message' });
    expect(refusal(() => input.texts('TagKeys', 1))).toEqual({ kind: 'invalid', message: 'TagKeys has 2 entries, and may have 1.' });
    expect(refusal(() => input.list('Tags', 5))).toEqual({ kind: 'malformed', message: "Tags.member.0 isn't a numbered entry." });
    expect(refusal(() => input.textMap('Attributes', 5))).toEqual({ kind: 'invalid', message: 'Attributes names "a" twice.' });
    expect(refusal(() => input.flag('ReturnSubscriptionArn'))).toEqual({ kind: 'invalid', message: 'ReturnSubscriptionArn must be true or false, not "yes".' });
  });

  it('is made from values as well, for a caller without a form: the same input as the form of those values', () => {
    const input = QueryInput.of({ TopicArn: 'orders', Limit: 5, Raw: true, Absent: undefined, TagKeys: { member: ['a', 'b'] }, Attributes: { entry: [{ key: 'DisplayName', value: 'Orders' }] } });
    const form = QueryInput.read('TopicArn=orders&Limit=5&Raw=true&TagKeys.member.1=a&TagKeys.member.2=b&Attributes.entry.1.key=DisplayName&Attributes.entry.1.value=Orders');

    expect(input).toEqual(form);
    expect(refusal(() => input.list('TagKeys', 5)[1].required('Name'))).toEqual({ kind: 'missing', message: 'TagKeys.member.2.Name' });
  });
});

describe("the Query protocol's answers (L1)", () => {
  const NAMESPACE = 'http://sns.amazonaws.com/doc/2010-03-31/';

  it("holds the operation's result, lists and maps as AWS writes them, absent fields left out, then the request's ID", () => {
    const answer = queryAnswer(NAMESPACE, 'GetTopicAttributes', { Attributes: new Map([['Policy', '{"a": 1}\r\n']]), Topics: [{ TopicArn: 'arn:1' }, { TopicArn: 'a<b&c' }], NextToken: undefined, IsIt: false }, 'r-1');

    expect(answer).toBe(
      '<?xml version="1.0" encoding="UTF-8"?>\n<GetTopicAttributesResponse xmlns="http://sns.amazonaws.com/doc/2010-03-31/"><GetTopicAttributesResult>' +
        '<Attributes><entry><key>Policy</key><value>{&#34;a&#34;: 1}&#13;\n</value></entry></Attributes>' +
        '<Topics><member><TopicArn>arn:1</TopicArn></member><member><TopicArn>a&#60;b&#38;c</TopicArn></member></Topics><IsIt>false</IsIt>' +
        '</GetTopicAttributesResult><ResponseMetadata><RequestId>r-1</RequestId></ResponseMetadata></GetTopicAttributesResponse>',
    );
  });

  it('holds no result for an operation that answers nothing, and an empty one for an operation whose result is empty', () => {
    expect(queryAnswer(NAMESPACE, 'DeleteTopic', undefined, 'r-2')).toContain('"><ResponseMetadata><RequestId>r-2</RequestId></ResponseMetadata></DeleteTopicResponse>');
    expect(queryAnswer(NAMESPACE, 'TagResource', {}, 'r-3')).toContain('"><TagResourceResult></TagResourceResult><ResponseMetadata>');
  });

  it("says a refusal's fault, code and message, the client's text in it made safe", () => {
    expect(queryError(NAMESPACE, { fault: 'Sender', code: 'InvalidParameter', message: 'Invalid parameter: <x>' }, 'r-4')).toBe(
      '<?xml version="1.0" encoding="UTF-8"?>\n<ErrorResponse xmlns="http://sns.amazonaws.com/doc/2010-03-31/"><Error><Type>Sender</Type><Code>InvalidParameter</Code>' +
        '<Message>Invalid parameter: &#60;x&#62;</Message></Error><RequestId>r-4</RequestId></ErrorResponse>',
    );
  });
});
