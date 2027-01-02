/** L1: Lambda's FilterCriteria for a queue (ADR 0010): which messages the function gets, as the table says (filter-criteria-examples.json). */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Received } from '../queues/customer-messages';
import { MessageAttribute } from '../queues/sqs-messages';
import { messageFilter, patternsProblem } from './filter-criteria';
import { SqsRecord, sqsRecord } from './sqs-event';

interface Sent {
  body: string;
  messageAttributes?: Record<string, MessageAttribute>;
}

const table = JSON.parse(readFileSync(join(__dirname, 'filter-criteria-examples.json'), 'utf8')) as {
  cases: Array<{ title: string; patterns: unknown[]; taken: Sent[]; left: Sent[] }>;
  refused: Array<{ pattern: string; reason: string }>;
};

const QUEUE = 'arn:aws:sqs:tn-tunis-1:000000000001:orders';
const recordOf = ({ body, messageAttributes }: Sent): SqsRecord => {
  const received: Received = {
    id: '1',
    messageId: '2f9c2a4e-0000-4000-8000-000000000001',
    body,
    meta: { senderId: 'AKFF7Q2MLKX4RTZB3W5N', messageAttributes },
    sentAt: new Date('2027-01-02T08:00:00Z'),
    receiveCount: 1,
    firstReceivedAt: new Date('2027-01-02T08:00:01Z'),
    sizeBytes: Buffer.byteLength(body),
  };
  return sqsRecord(received, QUEUE, 'tn-tunis-1');
};

describe("the messages a mapping's filters take (L1)", () => {
  it.each(table.cases.map((entry) => [entry.title, entry] as const))('%s', (_title, { patterns, taken, left }) => {
    const takes = messageFilter(patterns.map((pattern) => JSON.stringify(pattern)));
    const said = (messages: Sent[]) => messages.map((message) => [message, takes(recordOf(message))]);
    expect(said(taken)).toEqual(taken.map((message) => [message, true]));
    expect(said(left)).toEqual(left.map((message) => [message, false]));
  });

  it('takes every message with no filter', () => {
    expect(messageFilter([])(recordOf({ body: 'hello' }))).toBe(true);
  });

  it("is refused in Lambda's words, and says what is wrong", () => {
    expect(table.refused.map(({ pattern }) => [pattern, patternsProblem(['{}', pattern])])).toEqual(table.refused.map(({ pattern, reason }) => [pattern, `Invalid filter pattern definition. ${reason}`]));
    expect(patternsProblem(table.cases.flatMap(({ patterns }) => patterns.map((pattern) => JSON.stringify(pattern))))).toBeUndefined();
  });

  it('takes one too long to go through, which no filter can tell of', () => {
    const takes = messageFilter(['{"body": {"key": ["never"]}}']);
    expect(takes(recordOf({ body: JSON.stringify({ key: Array.from({ length: 1000 }, () => 1) }) }))).toBe(false);
    expect(takes(recordOf({ body: JSON.stringify({ key: Array.from({ length: 500_000 }, () => 1) }) }))).toBe(true);
  });
});
