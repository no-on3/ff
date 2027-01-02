/**
 * L1: SNS's filter policies (ADR 0021) and EventBridge's patterns (ADR 0010):
 * which messages each wants, and which are refused, as the tables say
 * (filter-policy-examples.json, event-pattern-examples.json); and that neither
 * one nor a message takes the backend more than its share of work.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EVENTBRIDGE_RULES, Filter, FilterPolicyError, FilterScope, FilterWork, Verdict, attributesAsRead, bodyAsRead, filterOf, verdictOf } from './filter-policy';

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

/** An entry of the table of EventBridge's patterns: what a pattern says of an event, or why it is refused. */
interface PatternEntry {
  name: string;
  pattern: unknown;
}

const patterns = JSON.parse(readFileSync(join(__dirname, 'event-pattern-examples.json'), 'utf8')) as Record<'recorded' | 'own', Array<PatternEntry & { event: unknown; says: Verdict }>> & {
  refused: Array<PatternEntry & { reason: string; says?: string }>;
};

const pattern = (value: unknown): Filter => filterOf(JSON.stringify(value), 'MessageBody', EVENTBRIDGE_RULES) as Filter;
const reasonOf = (value: unknown): string | undefined => {
  try {
    pattern(value);
  } catch (error) {
    if (error instanceof FilterPolicyError) return error.reason;
    throw error;
  }
  return undefined;
};

describe("one of EventBridge's patterns (L1)", () => {
  it.each(['recorded', 'own'] as const)('says of an event what the table says: %s', (kind) => {
    const said = patterns[kind].map(({ name, pattern: value, event }) => [name, verdictOf(pattern(value), event, new FilterWork())]);
    expect(said).toEqual(patterns[kind].map(({ name, says: verdict }) => [name, verdict]));
  });

  it('is refused for what the table says', () => {
    expect(patterns.refused.map(({ name, pattern: value }) => [name, reasonOf(value)])).toEqual(patterns.refused.map(({ name, reason, says: own }) => [name, own ?? reason]));
  });

  it('holds up to 30 keys that go together, and a thousand combinations of its "or"s', () => {
    const keys = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, n) => [`k${n}`, [n]]));
    const ors = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, n) => [`o${n}`, { $or: Array.from({ length: 10 }, (__, branch) => ({ [`b${branch}`]: [1] })) }]));
    expect([30, 31].map((count) => reasonOf(keys(count)))).toEqual([undefined, 'Filter policy can not have more than 30 keys']);
    expect([3, 4].map((count) => reasonOf(ors(count)))).toEqual([undefined, 'Filter policy is too complex']);
    const values = Object.fromEntries(Array.from({ length: 30 }, (_, n) => [`k${n}`, [n + 1, n]]));
    expect(verdictOf(pattern(keys(30)), values, new FilterWork())).toBe('wanted');
    expect(verdictOf(pattern(keys(30)), { ...values, k29: [1] }, new FilterWork())).toBe('unwanted');
  });

  it('goes through no more than its share of a message whose arrays satisfy its keys in every way, nor of a long text', () => {
    const started = performance.now();
    const arrays = Array.from({ length: 10 }, (_, n) => `a${n}`);
    const every = pattern(Object.fromEntries(arrays.map((name) => [name, { x: [1], y: [1], z: [1] }])));
    const pairs = [{ x: 1, y: 1 }, { y: 1, z: 1 }, { x: 1, z: 1 }];
    expect(verdictOf(every, Object.fromEntries(arrays.map((name) => [name, pairs])), new FilterWork())).toBe('unwanted');
    expect(verdictOf(every, Object.fromEntries(arrays.map((name) => [name, [...pairs, { x: 1, y: 1, z: 1 }]])), new FilterWork())).toBe('wanted');
    const long = { text: 'a'.repeat(1_000_000) };
    expect(verdictOf(pattern({ text: [{ wildcard: '*b*' }] }), long, new FilterWork())).toBe('unwanted');
    expect(verdictOf(pattern({ text: Array.from({ length: 200 }, (_, n) => ({ wildcard: `*b${n}*` })) }), long, new FilterWork())).toBe('unread');
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
