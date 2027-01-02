/**
 * L1: SQS's older protocol, Query, read into the JSON protocol's input and written from its output, by
 * sqs-query-examples.json, which ff local's SQS reads too: the forms boto3 sent when it spoke it, answers its own
 * parser reads back. The door that takes either is sqs-front-door.spec.ts's.
 */
import { readFileSync } from 'node:fs';
import { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { READ_OPERATIONS, SENDING_OPERATIONS } from './sqs-operations';
import { QUERY_PROTOCOL } from './sqs-protocols';
import { SqsError } from './sqs-error';

interface Refused {
  status: number;
  code: string;
  message: string;
}

const table = JSON.parse(readFileSync(join(__dirname, 'sqs-query-examples.json'), 'utf8')) as {
  requests: Array<{ title: string; path?: string; form: string; operation: string; input: Record<string, unknown> }>;
  unreadable: Array<{ title: string; path?: string; form: string; refused: Refused }>;
  answers: Array<{ title: string; operation: string; output: Record<string, unknown>; result: string }>;
  errors: Array<{ title: string; type: string; status: number; message: string; refused: Refused }>;
};

const posted = ({ path = '/', form }: { path?: string; form: string }) => QUERY_PROTOCOL.read({ method: 'POST', url: path } as IncomingMessage, Buffer.from(form));
const asked = ({ path = '/', form }: { path?: string; form: string }) => QUERY_PROTOCOL.read({ method: 'GET', url: `${path}?${form}` } as IncomingMessage, Buffer.alloc(0));

const refusal = (read: () => unknown): SqsError => {
  try {
    read();
  } catch (error) {
    if (error instanceof SqsError) return error;
    throw error;
  }
  throw new Error('not refused');
};

const NAMESPACE = 'http://queue.amazonaws.com/doc/2012-11-05/';
const DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>\n';
const escaped = (text: string): string => text.replace(/[<>&"']/g, (char) => `&#${char.charCodeAt(0)};`);

describe("SQS's older protocol, Query (L1)", () => {
  it.each(table.requests)('reads $title, in a body or after the "?"', (example) => {
    // As JSON writes them: a member that holds nothing isn't there.
    for (const read of [posted, asked]) expect(JSON.parse(JSON.stringify(read(example)))).toEqual({ operation: example.operation, input: example.input });
  });

  it.each(table.unreadable)('refuses $title', (example) => {
    const error = refusal(() => posted(example));
    expect({ status: error.status, code: error.queryCode, message: error.message }).toEqual(example.refused);
  });

  it.each(table.answers)('answers $title', ({ operation, output, result }) => {
    expect(QUERY_PROTOCOL.answer(operation, output, 'r-1')).toEqual({
      status: 200,
      headers: { 'content-type': 'text/xml' },
      body: `${DECLARATION}<${operation}Response xmlns="${NAMESPACE}">${result}<ResponseMetadata><RequestId>r-1</RequestId></ResponseMetadata></${operation}Response>`,
    });
  });

  it.each(table.errors)('answers $title', ({ type, status, message, refused }) => {
    expect(QUERY_PROTOCOL.refusal(new SqsError(status, type, message), 'r-2')).toEqual({
      status: refused.status,
      headers: { 'content-type': 'text/xml' },
      body: `${DECLARATION}<ErrorResponse xmlns="${NAMESPACE}"><Error><Type>Sender</Type><Code>${refused.code}</Code><Message>${escaped(refused.message)}</Message></Error><RequestId>r-2</RequestId></ErrorResponse>`,
    });
  });

  it("has every operation of SQS's, each read and answered", () => {
    const names = (rows: Array<{ operation: string }>) => [...new Set(rows.map(({ operation }) => operation))].sort();
    expect(names(table.requests)).toHaveLength(23);
    expect(names(table.answers)).toEqual(names(table.requests));
    expect(names(table.requests)).toEqual(expect.arrayContaining([...READ_OPERATIONS, ...SENDING_OPERATIONS]));
  });
});
