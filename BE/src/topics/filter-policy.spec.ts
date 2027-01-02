/**
 * L1: SNS's filter policies (ADR 0021): which messages each wants, and which
 * policies are refused, as the table says (filter-policy-examples.json); and
 * that no policy nor message takes the backend more than its share of work.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Filter, FilterPolicyError, FilterScope, FilterWork, Verdict, attributesAsRead, bodyAsRead, filterOf, verdictOf } from './filter-policy';

interface Entry {
  source?: string;
  scope: FilterScope;
  policy: unknown;
}

const table = JSON.parse(readFileSync(join(__dirname, 'filter-policy-examples.json'), 'utf8')) as {
  cases: Array<Entry & { title: string; wanted: unknown[]; unwanted: unknown[] }>;
  refused: Array<Entry & { message: string }>;
  taken: Entry[];
};

/** A policy's JSON, the numbers of values it says in braces made. */
const jsonOf = (policy: unknown): string => JSON.stringify(policy).replace(/"\{(\d+) values\}"/g, (_, count: string) => JSON.stringify(Array.from({ length: Number(count) }, (__, n) => `value${n}`)));
const read = (policy: unknown, scope: FilterScope): Filter => filterOf(jsonOf(policy), scope) as Filter;
const says = (filter: Filter, scope: FilterScope, message: unknown, work = new FilterWork()): Verdict =>
  verdictOf(filter, scope === 'MessageAttributes' ? attributesAsRead(message as Parameters<typeof attributesAsRead>[0]) : bodyAsRead(JSON.stringify(message)), work);
const refusalOf = (work: () => unknown): string => {
  try {
    work();
  } catch (error) {
    if (error instanceof FilterPolicyError) return error.message;
    throw error;
  }
  return 'taken';
};

describe("a subscription's filter policy (L1)", () => {
  it.each(table.cases.map((entry) => [entry.title, entry] as const))('%s', (_title, { scope, policy, wanted, unwanted }) => {
    const filter = read(policy, scope);
    const said = (messages: unknown[]) => messages.map((message) => [message, says(filter, scope, message)]);
    expect(said(wanted)).toEqual(wanted.map((message) => [message, 'wanted']));
    expect(said(unwanted)).toEqual(unwanted.map((message) => [message, 'unwanted']));
  });

  it('is refused as SNS refuses it, saying what is wrong', () => {
    expect(table.refused.map(({ policy, scope }) => [policy, refusalOf(() => read(policy, scope))])).toEqual(table.refused.map(({ policy, message }) => [policy, message]));
    expect([refusalOf(() => filterOf('{key', 'MessageBody')), refusalOf(() => filterOf('null', 'MessageBody'))]).toEqual(['FilterPolicy: failed to parse JSON.', 'FilterPolicy: Filter is not an object']);
    expect(refusalOf(() => read({ key: ['é'.repeat(131_072)] }, 'MessageBody'))).toBe('FilterPolicy: Filter policy can not hold more than 262144 bytes');
  });

  it('is taken as large as SNS takes it, and the empty one is none', () => {
    expect(table.taken.map(({ policy, scope }) => [policy, refusalOf(() => read(policy, scope))])).toEqual(table.taken.map(({ policy }) => [policy, 'taken']));
    expect(filterOf('{}', 'MessageAttributes')).toBeNull();
  });

  it('leaves out a body that is no JSON object, and an attribute whose array is no JSON', () => {
    const filter = read({ key: [{ exists: false }] }, 'MessageBody');
    expect(['plain text', '"a text"', '[{"other": 1}]', 'null', '5'].map((body) => verdictOf(filter, bodyAsRead(body), new FilterWork()))).toEqual(Array(5).fill('unwanted'));
    expect(says(read({ key: ['a'] }, 'MessageAttributes'), 'MessageAttributes', { key: { DataType: 'String.Array', StringValue: 'a, b' } })).toBe('unwanted');
  });

  it('is refused before it is read when its "or"s or its depth would take for ever', () => {
    const nested = (levels: number): string => `${'{"key":'.repeat(levels)}["a"]${'}'.repeat(levels)}`;
    const ors = (levels: number): object => (levels === 0 ? { a: ['a'] } : { [`k${levels % 2}`]: { $or: [{ a: ['a'] }, { b: ['b'] }] }, ...ors(levels - 1) });
    const branching = (levels: number): object => (levels === 0 ? { a: ['a'] } : { $or: [branching(levels - 1), branching(levels - 1)] });
    const started = performance.now();
    expect([refusalOf(() => filterOf(nested(150), 'MessageBody')), refusalOf(() => filterOf(nested(20_000), 'MessageBody'))]).toEqual(['taken', 'FilterPolicy: Filter policy is too complex']);
    expect(refusalOf(() => filterOf(`{"key":[{"numeric":[${'['.repeat(20_000)}${']'.repeat(20_000)}]}]}`, 'MessageBody'))).toBe('FilterPolicy: Invalid member in numeric match: [');
    expect(refusalOf(() => read(branching(13), 'MessageBody'))).toBe('FilterPolicy: Filter policy is too complex');
    expect(refusalOf(() => read(ors(2), 'MessageBody'))).toBe('taken');
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('goes through no more of the messages than one publish may, and says of the rest that it has not read them', () => {
    const filter = read({ key: '{150 values}' }, 'MessageBody');
    const work = new FilterWork();
    const long = { key: Array.from({ length: 100_000 }, (_, n) => `other${n}`) };
    const deep = (levels: number) => bodyAsRead(`{"key": ${'['.repeat(levels)}"value1"${']'.repeat(levels)}}`);
    const started = performance.now();
    expect(says(filter, 'MessageBody', { key: 'value1' }, work)).toBe('wanted');
    // One too deep to read is left alone: the next is read.
    expect([deep(400), deep(100_000), deep(1)].map((body) => verdictOf(filter, body, work))).toEqual(['wanted', 'unread', 'wanted']);
    expect(says(filter, 'MessageBody', long, work)).toBe('unread');
    expect(says(filter, 'MessageBody', { key: 'value1' }, work)).toBe('unread');
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
