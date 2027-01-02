/**
 * SNS's filter policies (ADR 0021): which of a topic's messages a subscription
 * gets, by their attributes or by their body. No side effect: a policy and a
 * message in, wanted or not out. Its cases are a table
 * (filter-policy-examples.json), each with where it comes from.
 */
import { BlockList, isIP } from 'node:net';

/** What a policy reads of a message: its attributes, or its body, a JSON object. */
export const FILTER_SCOPES = ['MessageAttributes', 'MessageBody'] as const;
export type FilterScope = (typeof FILTER_SCOPES)[number];

/** A policy SNS refuses, saying why in its words. */
export class FilterPolicyError extends Error {}

type Scalar = string | number | boolean | null;
type Json = Scalar | Json[] | { [name: string]: Json };
type JsonObject = { [name: string]: Json };

/** One of the values a policy lists for a key. */
interface Pattern {
  matches: (value: Scalar) => boolean;
  /** exists: false, which a message without the key satisfies, and no value does. */
  absent?: true;
  /** How many wildcards it has; undefined for a pattern of another kind. */
  wildcards?: number;
  /** What SNS counts it for, in a policy with wildcards. */
  points: number;
}

/** A key a policy names, by its path, and the values it takes, any of them. */
interface Key {
  path: string;
  patterns: Pattern[];
}

/** A policy read: lists of keys, a message being wanted when every key of one of them takes it. */
export type Filter = readonly (readonly Key[])[];

/** What a filter says of a message; `unread` for one that would take too long to go through. */
export type Verdict = 'wanted' | 'unwanted' | 'unread';

/** SNS's limits. */
const MAX_POLICY_BYTES = 256 * 1024;
const MAX_KEYS = 5;
const MAX_COMBINATIONS = 150;
const MAX_WILDCARDS = 3;
const MAX_WILDCARD_POINTS = 100;
const MAX_NUMBER = 1e9;

/** How much the filters of one publish go through together, each value read and each pattern it is held against one, so that no message holds the backend up: FF's own limit, some tens of milliseconds. */
const MOST_WORK = 1_000_000;

/** How deep a filter goes into a message, its arrays in arrays among its levels: FF's own limit, as a policy's keys are 150 levels down at most. */
const MAX_DEPTH = 500;

const TOO_COMPLEX = 'Filter policy is too complex';
const TOO_MANY_KEYS = `Filter policy can not have more than ${MAX_KEYS} keys`;

const refuse = (reason: string): never => {
  throw new FilterPolicyError(`FilterPolicy: ${reason}`);
};

/** The start of what a policy says, as a refusal repeats it: of an array or an object, its first character. */
const shown = (value: Json): string => (Array.isArray(value) ? '[' : isObject(value) ? '{' : String(value)).slice(0, 100);

const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A number as SNS compares it, to five digits after the point; null for one out of its range. */
const scaled = (value: number): number | null => (Math.abs(value) <= MAX_NUMBER ? Math.round(value * 1e5) : null);

const sameValue = (wanted: Scalar, value: Scalar): boolean =>
  wanted === value || (typeof wanted === 'number' && typeof value === 'number' && scaled(wanted) !== null && scaled(wanted) === scaled(value));

/** A pattern of the values that are texts for which `test` holds. */
const ofText = (test: (text: string) => boolean): Pattern => ({ matches: (value) => typeof value === 'string' && test(value), points: 0 });

/** A numeric's comparisons, and SNS's name for each in a refusal. */
const COMPARISONS: Record<string, { says: string; holds: (value: number, bound: number) => boolean }> = {
  '=': { says: 'equals', holds: (value, bound) => value === bound },
  '<': { says: '<', holds: (value, bound) => value < bound },
  '<=': { says: '<=', holds: (value, bound) => value <= bound },
  '>': { says: '>', holds: (value, bound) => value > bound },
  '>=': { says: '>=', holds: (value, bound) => value >= bound },
};

/** numeric: one comparison, or a range, from a bottom to a top. */
function numeric(terms: Json): Pattern {
  if (!Array.isArray(terms)) return refuse('Value of numeric must be an array.');
  const boundOf = (operator: string, bound: Json | undefined): number => {
    if (typeof bound !== 'number') return refuse(`Value of ${COMPARISONS[operator].says} must be numeric`);
    return scaled(bound) ?? refuse(`Value must be between ${-MAX_NUMBER} and ${MAX_NUMBER}, inclusive`);
  };
  const comparing = (test: (value: number) => boolean): Pattern => ({
    matches: (value) => {
      const number = typeof value === 'number' ? scaled(value) : null;
      return number !== null && test(number);
    },
    points: 0,
  });
  const [first, firstBound, second, secondBound] = terms;
  if (typeof first !== 'string') return refuse(`Invalid member in numeric match: ${terms.length === 0 ? ']' : shown(first)}`);
  if (!Object.hasOwn(COMPARISONS, first)) return refuse(`Unrecognized numeric range operator: ${shown(first)}`);
  const bottom = boundOf(first, firstBound);
  const { holds } = COMPARISONS[first];
  if (terms.length === 2) return comparing((value) => holds(value, bottom));
  if (!first.startsWith('>')) return refuse('Too many elements in numeric expression');
  if (typeof second !== 'string') return refuse(`Bad value in numeric range: ${shown(second)}`);
  if (second !== '<' && second !== '<=') return refuse(`Bad numeric range operator: ${shown(second)}`);
  const top = boundOf(second, secondBound);
  if (terms.length > 4) return refuse('Too many terms in numeric range expression');
  if (bottom >= top) return refuse('Bottom must be less than top');
  return comparing((value) => holds(value, bottom) && COMPARISONS[second].holds(value, top));
}

/** cidr: an address in a network, both of IP's version 4 or both of its 6. */
function cidr(network: Json): Pattern {
  // SNS's own words, which name another pattern.
  if (typeof network !== 'string') return refuse('prefix match pattern must be a string');
  const parts = network.split('/');
  if (parts.length !== 2) return refuse("Malformed CIDR, one '/' required");
  const [address, mask] = parts;
  if (!/^\d{1,9}$/.test(mask)) return refuse('Malformed CIDR, mask bits must be an integer');
  const version = isIP(address);
  if (version === 0 || address.includes('%')) return refuse(`Nonstandard IP address: ${shown(address)}`);
  const bits = version === 4 ? 32 : 128;
  if (Number(mask) > bits) return refuse(`Malformed CIDR, mask bits must be at most ${bits} for an IPv${version} address`);
  const type = version === 4 ? 'ipv4' : 'ipv6';
  const list = new BlockList();
  list.addSubnet(address, Number(mask), type);
  return ofText((text) => isIP(text) === version && list.check(text, type));
}

/** wildcard: a text in which each `*` stands for any characters, none included; `\*` and `\\` are the characters themselves. */
function wildcard(pattern: Json): Pattern {
  if (typeof pattern !== 'string') return refuse('wildcard match pattern must be a string');
  const literals = [''];
  for (let at = 0; at < pattern.length; at += 1) {
    const char = pattern[at];
    if (char === '*') {
      if (at > 0 && literals.length > 1 && literals[literals.length - 1] === '') return refuse(`Consecutive wildcard characters at pos ${at - 1}`);
      literals.push('');
      continue;
    }
    if (char === '\\') {
      at += 1;
      if (pattern[at] !== '*' && pattern[at] !== '\\') return refuse(`Invalid escape character at pos ${at - 1}`);
    }
    literals[literals.length - 1] += pattern[at];
  }
  const wildcards = literals.length - 1;
  if (wildcards > MAX_WILDCARDS) return refuse(`wildcard match pattern can not have more than ${MAX_WILDCARDS} wildcards`);
  const [first, ...others] = literals;
  const last = others.pop();
  const test = (text: string): boolean => {
    if (last === undefined) return text === first;
    if (!text.startsWith(first) || text.length < first.length + last.length || !text.endsWith(last)) return false;
    // What is between two wildcards is found where it comes first: no later place leaves the rest more room.
    let from = first.length;
    for (const literal of others) {
      const found = text.indexOf(literal, from);
      if (found < 0) return false;
      from = found + literal.length;
    }
    return from <= text.length - last.length;
  };
  return { ...ofText(test), wildcards, points: wildcards > 1 ? 3 * wildcards : wildcards };
}

const textPattern = (name: string, test: (text: string, wanted: string) => boolean) => (wanted: Json): Pattern =>
  typeof wanted === 'string' ? ofText((text) => test(text, wanted)) : refuse(`${name} match pattern must be a string`);

const prefix = textPattern('prefix', (text, wanted) => text.startsWith(wanted));
const suffix = textPattern('suffix', (text, wanted) => text.endsWith(wanted));

/** The one operator an object of a policy's list holds, and what it is given. */
function operatorOf(value: JsonObject): [string, Json] {
  const members = Object.entries(value);
  if (members.length === 0) return refuse('Empty objects are not allowed');
  if (members.length > 1) return refuse('Only one key allowed in match expression');
  return members[0];
}

/** anything-but: a value that is none of those listed, nor what a prefix, a suffix or a wildcard says. Null is no value. */
function anythingBut(refusedValues: Json): Pattern {
  const but = (pattern: Pattern): Pattern => ({ ...pattern, matches: (value) => value !== null && !pattern.matches(value), points: pattern.wildcards ? pattern.points : 1 });
  if (isObject(refusedValues)) {
    const [name, value] = operatorOf(refusedValues);
    const nested = { prefix, suffix, wildcard }[name];
    return nested ? but(nested(value)) : refuse(`Unsupported anything-but pattern: ${shown(name)}`);
  }
  const values = Array.isArray(refusedValues) ? refusedValues : [refusedValues];
  if (values.length === 0) return refuse('Empty arrays are not allowed');
  const kinds = new Set(values.map((value) => typeof value));
  if (![...kinds].every((kind) => kind === 'string' || kind === 'number')) return refuse('Value of anything-but must be an array or single string/number value.');
  if (kinds.size > 1) return refuse('Inside anything but list, either all values are number or string, mixed type is not supported');
  return but({ matches: (value) => values.some((one) => sameValue(one as Scalar, value)), points: 1 });
}

/** exists: whether the message has the key, with a value that is neither null nor empty, or doesn't have it. */
function exists(wanted: Json): Pattern {
  if (typeof wanted !== 'boolean') return refuse('exists match pattern must be either true or false.');
  return wanted ? { matches: (value) => value !== null && value !== '', points: 0 } : { matches: () => false, absent: true, points: 0 };
}

const OPERATORS: Record<string, (value: Json) => Pattern> = {
  prefix,
  suffix,
  'equals-ignore-case': textPattern('equals-ignore-case', (text, wanted) => text.toLowerCase() === wanted.toLowerCase()),
  wildcard,
  cidr,
  numeric,
  exists,
  'anything-but': anythingBut,
};

function patternOf(value: Json): Pattern {
  if (Array.isArray(value)) return refuse('Match value must be String, number, true, false, or null');
  if (!isObject(value)) return { matches: (one) => sameValue(value, one), points: 0 };
  const [name, given] = operatorOf(value);
  return Object.hasOwn(OPERATORS, name) ? OPERATORS[name](given) : refuse(`Unrecognized match type ${shown(name)}`);
}

/** Whether a member is SNS's "or", two objects or more, none naming an operator: otherwise `$or` is a key as any other. */
const isOr = (name: string, value: Json): value is JsonObject[] =>
  name === '$or' && Array.isArray(value) && value.length > 1 && value.every((branch) => isObject(branch) && !Object.keys(branch).some((key) => Object.hasOwn(OPERATORS, key)));

const pathOf = (parent: string, name: string): string => (parent === '' ? name : `${parent}.${name}`);

/** SNS's rules on what a level of a policy holds. */
function membersOf(node: JsonObject): Array<[string, Json]> {
  const members = Object.entries(node);
  if (members.length === 0) return refuse('Empty objects are not allowed');
  for (const [name, value] of members) {
    if (typeof value !== 'object' || value === null) refuse(`"${shown(name)}" must be an object or an array`);
    if (Array.isArray(value) && value.length === 0) refuse('Empty arrays are not allowed');
  }
  return members;
}

/**
 * How many combinations a policy makes, as SNS counts them: each key's values
 * by how deep it is, multiplied; a level's "or" the sum of its branches.
 * `paths` gets the keys' paths. Counted before the policy is read any further,
 * as what it is read into grows as they do.
 */
function combinationsOf(node: JsonObject, parent: string, level: number, paths: Set<string>): number {
  // Deeper than this, one key's one value is too many.
  if (level > MAX_COMBINATIONS) return refuse(TOO_COMPLEX);
  return membersOf(node).reduce((product, [name, value]) => {
    if (isOr(name, value)) return product * value.reduce((sum, branch) => sum + combinationsOf(branch, parent, level, paths), 0);
    const path = pathOf(parent, name);
    if (isObject(value)) return product * combinationsOf(value, path, level + 1, paths);
    paths.add(path);
    return product * (value as Json[]).length * level;
  }, 1);
}

/** The lists of keys a level of a policy says, each of its own "or"s taken a branch at a time. */
function keysOf(node: JsonObject, parent: string): Key[][] {
  return membersOf(node).reduce<Key[][]>(
    (lists, [name, value]) => {
      const more = isOr(name, value)
        ? value.flatMap((branch) => keysOf(branch, parent))
        : isObject(value)
          ? keysOf(value, pathOf(parent, name))
          : [[{ path: pathOf(parent, name), patterns: (value as Json[]).map(patternOf) }]];
      return lists.flatMap((list) => more.map((added) => [...list, ...added]));
    },
    [[]],
  );
}

/** Whether the keys with wildcards are within what SNS lets them cost, together. */
function checkWildcards(filter: Filter): void {
  const points = [...new Set(filter.flat())]
    .filter(({ patterns }) => patterns.some(({ wildcards }) => wildcards))
    .reduce((sum, { patterns }) => sum + patterns.reduce((total, pattern) => total + pattern.points, 0) * patterns.length, 0);
  if (points > MAX_WILDCARD_POINTS) refuse(TOO_COMPLEX);
}

/** A policy read, from the JSON that holds it, for the scope it is for; null for the empty one, which every message passes. */
export function filterOf(policy: string, scope: FilterScope): Filter | null {
  if (Buffer.byteLength(policy) > MAX_POLICY_BYTES) return refuse(`Filter policy can not hold more than ${MAX_POLICY_BYTES} bytes`);
  let parsed: Json;
  try {
    parsed = JSON.parse(policy) as Json;
  } catch {
    return refuse('failed to parse JSON.');
  }
  if (!isObject(parsed)) return refuse('Filter is not an object');
  if (Object.keys(parsed).length === 0) return null;
  const paths = new Set<string>();
  const combinations = combinationsOf(parsed, '', 1, paths);
  if (paths.size > MAX_KEYS) return refuse(TOO_MANY_KEYS);
  if (combinations > MAX_COMBINATIONS) return refuse(TOO_COMPLEX);
  if (scope === 'MessageAttributes' && isNested(parsed)) throw new FilterPolicyError('Filter policy scope MessageAttributes does not support nested filter policy');
  const filter = keysOf(parsed, '');
  // An "or" inside another may name a key again: each list is as short as the keys may be many.
  if (filter.some((keys) => keys.length > MAX_KEYS)) return refuse(TOO_MANY_KEYS);
  checkWildcards(filter);
  return filter;
}

/** Whether a policy has a key under another. */
function isNested(policy: JsonObject): boolean {
  return Object.entries(policy).some(([name, value]) => isObject(value) || (isOr(name, value) && value.some(isNested)));
}

/** The work one publish's filters have left. */
export class FilterWork {
  constructor(private left = MOST_WORK) {}

  /** Takes `amount` of it; false when there isn't that much. */
  take(amount: number): boolean {
    this.left -= amount;
    return this.left >= 0;
  }

  get isOver(): boolean {
    return this.left < 0;
  }
}

/** Goes through a message for the keys of a filter. */
class Reader {
  private isTooDeep = false;

  constructor(
    private readonly paths: readonly string[],
    private readonly work: FilterWork,
  ) {}

  /** Whether some of the message wasn't read: what the filter says of it can't be told. */
  get hasLeftSome(): boolean {
    return this.isTooDeep || this.work.isOver;
  }

  /** Whether a path is one of the filter's keys, or leads to one. */
  private leads(path: string): boolean {
    return this.paths.some((key) => key === path || key.startsWith(`${path}.`));
  }

  /** The paths of the filter's keys that the message has a value for, added to `found`. */
  present(value: Json, path: string, found = new Set<string>(), depth = 0): Set<string> {
    if (!this.enters(depth)) return found;
    if (Array.isArray(value)) for (const element of value) this.present(element, path, found, depth + 1);
    else if (isObject(value)) for (const [child, at] of this.children(value, path)) this.present(child, at, found, depth + 1);
    else found.add(path);
    return found;
  }

  /**
   * Which of `keys` the value satisfies together, each way it does as the keys'
   * bits: of an array, one element at a time, so that two keys under it hold
   * for the same element; of an object, every member at once. For a message
   * that present() has read whole, so no deeper than it goes.
   */
  ways(value: Json, path: string, keys: readonly Key[]): Set<number> {
    if (!this.work.take(1)) return new Set([0]);
    if (Array.isArray(value)) {
      const ways = new Set([0]);
      for (const element of value) for (const way of this.ways(element, path, keys)) ways.add(way);
      return ways;
    }
    if (isObject(value)) {
      return this.children(value, path).reduce((ways, [child, at]) => {
        const more = this.ways(child, at, keys);
        return new Set([...ways].flatMap((way) => [...more].map((other) => way | other)));
      }, new Set([0]));
    }
    return new Set([keys.reduce((bits, key, place) => (key.path === path && this.takes(key, value) ? bits | (1 << place) : bits), 0)]);
  }

  private enters(depth: number): boolean {
    if (depth > MAX_DEPTH) this.isTooDeep = true;
    return this.work.take(1) && !this.isTooDeep;
  }

  private takes({ patterns }: Key, value: Scalar): boolean {
    return this.work.take(patterns.length) && patterns.some((pattern) => pattern.matches(value));
  }

  /** The members of an object that lead to a key, with their paths: a name with dots in it says the same path as names one in the other. */
  private children(value: JsonObject, path: string): Array<[Json, string]> {
    const members = Object.entries(value);
    if (!this.work.take(members.length)) return [];
    return members.flatMap(([name, child]): Array<[Json, string]> => {
      const at = pathOf(path, name);
      return this.leads(at) ? [[child, at]] : [];
    });
  }
}

/** What a filter says of an object: a message's body, or its attributes as one. One that has nothing in it is wanted by no filter, as SNS says. */
export function verdictOf(filter: Filter, message: unknown, work: FilterWork): Verdict {
  if (!isObject(message) || Object.keys(message).length === 0) return 'unwanted';
  const reader = new Reader([...new Set(filter.flat().map(({ path }) => path))], work);
  const present = reader.present(message, '');
  if (reader.hasLeftSome) return 'unread';
  const wanted = filter.some((list) => {
    // What a missing key satisfies is settled by the whole message; the others, by values that go together.
    const keys = list.filter(({ path, patterns }) => present.has(path) || !patterns.some(({ absent }) => absent));
    return keys.every(({ path }) => present.has(path)) && reader.ways(message, '', keys).has((1 << keys.length) - 1);
  });
  if (reader.hasLeftSome) return 'unread';
  return wanted ? 'wanted' : 'unwanted';
}

/** A message's attribute, as far as a filter reads it. */
interface Attribute {
  DataType: string;
  StringValue?: string;
}

/** The characters SNS wants escaped twice in a policy on attributes: a value is compared as JSON writes it. */
const asCompared = (text: string): string => text.replace(/["\\]/g, '\\$&');

/** An attribute's value as a filter compares it: a text, a number, or an array's values; undefined for a binary one, which no filter reads. */
function attributeValue({ DataType, StringValue = '' }: Attribute): Json | undefined {
  if (DataType.startsWith('Binary')) return undefined;
  if (/^(String|Number)\.Array$/.test(DataType)) {
    let values: unknown;
    try {
      values = JSON.parse(StringValue);
    } catch {
      return [];
    }
    return Array.isArray(values) ? values.filter((value) => typeof value !== 'object' || value === null).map((value: Scalar) => (typeof value === 'string' ? asCompared(value) : value)) : [];
  }
  return DataType.startsWith('Number') ? Number(StringValue) : asCompared(StringValue);
}

/** A message's attributes as the object a filter reads. */
export function attributesAsRead(attributes: Readonly<Record<string, Attribute>>): JsonObject {
  return Object.fromEntries(
    Object.entries(attributes).flatMap(([name, attribute]): Array<[string, Json]> => {
      const value = attributeValue(attribute);
      return value === undefined ? [] : [[name, value]];
    }),
  );
}

/** A message's body as a filter reads it: what its JSON holds, or nothing when it isn't JSON. */
export function bodyAsRead(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}
