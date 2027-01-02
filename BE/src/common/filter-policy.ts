/**
 * SNS's filter policies, which of a topic's messages a subscription gets, by
 * their attributes or by their body (ADR 0021); and EventBridge's patterns,
 * which of a queue's messages a function that reads it gets (ADR 0010): one
 * language, each service with rules of its own. No side effect: a policy and a
 * message in, wanted or not out. The cases of each are a table
 * (filter-policy-examples.json, event-pattern-examples.json), each with where
 * it comes from.
 */
import { BlockList, isIP } from 'node:net';

/** What a policy reads of a message: its attributes, or its body, a JSON object. */
export const FILTER_SCOPES = ['MessageAttributes', 'MessageBody'] as const;
export type FilterScope = (typeof FILTER_SCOPES)[number];

/** A policy refused: why, in AWS's words, and what SNS says of it. */
export class FilterPolicyError extends Error {
  constructor(
    readonly reason: string,
    said = `FilterPolicy: ${reason}`,
  ) {
    super(said);
  }
}

/** What the two services read differently. */
export interface PolicyRules {
  readonly maxBytes: number;
  readonly maxKeys: number;
  readonly maxCombinations: number;
  /** What a key's values count for among the combinations, by how deep the key is. */
  readonly combinations: (values: number, level: number) => number;
  /** The most wildcards in a text, and the most points that a policy's may cost together; none, as many as it holds. */
  readonly wildcards?: { readonly most: number; readonly points: number };
  /** The largest number compared, and a number as it is compared. */
  readonly maxNumber: number;
  readonly compared: (value: number) => number;
  /** Whether null and the empty text are values as any other for `exists`, and null for `anything-but`. */
  readonly nullIsAValue: boolean;
  /** Whether a prefix and a suffix may ignore the case, and an anything-but hold a list of any of them. */
  readonly nestsMore: boolean;
}

/** SNS's: its limits, and its numbers compared to five digits after the point. */
export const SNS_RULES: PolicyRules = {
  maxBytes: 256 * 1024,
  maxKeys: 5,
  maxCombinations: 150,
  combinations: (values, level) => values * level,
  wildcards: { most: 3, points: 100 },
  maxNumber: 1e9,
  compared: (value) => Math.round(value * 1e5),
  nullIsAValue: false,
  nestsMore: false,
};

/** EventBridge's, for a pattern of Lambda's, 4,096 characters at most: only its "or"s make combinations, and its numbers are compared as they are. */
export const EVENTBRIDGE_RULES: PolicyRules = {
  maxBytes: 16 * 1024,
  maxKeys: Infinity,
  maxCombinations: 1000,
  combinations: () => 1,
  maxNumber: 2 ** 53,
  compared: (value) => value,
  nullIsAValue: true,
  nestsMore: true,
};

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

/** The most keys that one message may have to satisfy together: FF's own limit, as which of them it does is a number's bits. */
const MOST_TOGETHER = 30;

/** How much the filters of one message go through together, each value read and each pattern it is held against one, so that no message holds the backend up: FF's own limit, some tens of milliseconds. */
const MOST_WORK = 1_000_000;

/** How much of a text one pattern goes through for each of these: a power of two. */
const TEXT_PER_WORK = 64;

/** How deep a filter goes into a message, its arrays in arrays among its levels: FF's own limit, as a policy's keys are 150 levels down at most. */
const MAX_DEPTH = 500;

const TOO_COMPLEX = 'Filter policy is too complex';
const tooManyKeys = (most: number): string => `Filter policy can not have more than ${most} keys`;

const refuse = (reason: string): never => {
  throw new FilterPolicyError(reason);
};

/** The start of what a policy says, as a refusal repeats it: of an array or an object, its first character. */
const shown = (value: Json): string => (Array.isArray(value) ? '[' : isObject(value) ? '{' : String(value)).slice(0, 100);

const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A number as the service compares it; null for one out of its range. */
const scaled = (value: number, { maxNumber, compared }: PolicyRules): number | null => (Math.abs(value) <= maxNumber ? compared(value) : null);

const sameValue = (wanted: Scalar, value: Scalar, rules: PolicyRules): boolean =>
  wanted === value || (typeof wanted === 'number' && typeof value === 'number' && scaled(wanted, rules) !== null && scaled(wanted, rules) === scaled(value, rules));

/** A pattern of the values that are texts for which `test` holds. */
const ofText = (test: (text: string) => boolean): Pattern => ({ matches: (value) => typeof value === 'string' && test(value), points: 0 });

/** A numeric's comparisons, and AWS's name for each in a refusal. */
const COMPARISONS: Record<string, { says: string; holds: (value: number, bound: number) => boolean }> = {
  '=': { says: 'equals', holds: (value, bound) => value === bound },
  '<': { says: '<', holds: (value, bound) => value < bound },
  '<=': { says: '<=', holds: (value, bound) => value <= bound },
  '>': { says: '>', holds: (value, bound) => value > bound },
  '>=': { says: '>=', holds: (value, bound) => value >= bound },
};

/** numeric: one comparison, or a range, from a bottom to a top. */
function numeric(terms: Json, rules: PolicyRules): Pattern {
  if (!Array.isArray(terms)) return refuse('Value of numeric must be an array.');
  const boundOf = (operator: string, bound: Json | undefined): number => {
    if (typeof bound !== 'number') return refuse(`Value of ${COMPARISONS[operator].says} must be numeric`);
    return scaled(bound, rules) ?? refuse(`Value must be between ${-rules.maxNumber} and ${rules.maxNumber}, inclusive`);
  };
  const comparing = (test: (value: number) => boolean): Pattern => ({
    matches: (value) => {
      const number = typeof value === 'number' ? scaled(value, rules) : null;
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
  // AWS's own words, which name another pattern.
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
function wildcard(pattern: Json, rules: PolicyRules): Pattern {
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
  const most = rules.wildcards?.most ?? Infinity;
  if (wildcards > most) return refuse(`wildcard match pattern can not have more than ${most} wildcards`);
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

const IGNORING_CASE = 'equals-ignore-case';

/** The tests of a text that a policy names, with what it is given. */
const TEXT_TESTS = {
  prefix: (text: string, wanted: string) => text.startsWith(wanted),
  suffix: (text: string, wanted: string) => text.endsWith(wanted),
  [IGNORING_CASE]: (text: string, wanted: string) => text === wanted,
};
type TextTest = keyof typeof TEXT_TESTS;

const ignoringCase = (name: TextTest, wanted: string): Pattern => {
  const lower = wanted.toLowerCase();
  return ofText((text) => TEXT_TESTS[name](text.toLowerCase(), lower));
};

/** prefix, suffix and equals-ignore-case; EventBridge's first two may ignore the case too. */
const textPattern = (name: TextTest) => (wanted: Json, rules: PolicyRules): Pattern => {
  if (typeof wanted === 'string') return name === IGNORING_CASE ? ignoringCase(name, wanted) : ofText((text) => TEXT_TESTS[name](text, wanted));
  if (rules.nestsMore && name !== IGNORING_CASE && isObject(wanted)) {
    const [nested, text] = operatorOf(wanted);
    if (nested === IGNORING_CASE && typeof text === 'string') return ignoringCase(name, text);
  }
  return refuse(`${name} match pattern must be a string`);
};

const prefix = textPattern('prefix');
const suffix = textPattern('suffix');
const equalsIgnoringCase = textPattern(IGNORING_CASE);

/** The one operator an object of a policy's list holds, and what it is given. */
function operatorOf(value: JsonObject): [string, Json] {
  const members = Object.entries(value);
  if (members.length === 0) return refuse('Empty objects are not allowed');
  if (members.length > 1) return refuse('Only one key allowed in match expression');
  return members[0];
}

const ANYTHING_BUT_WHAT = 'Value of anything-but must be an array or single string/number value.';

/** What an anything-but holds of another operator: one value, or a list of them where the rules let it. */
function nestedIn(name: string, given: Json, rules: PolicyRules): Pattern[] {
  const nested = { prefix, suffix, wildcard, ...(rules.nestsMore ? { [IGNORING_CASE]: equalsIgnoringCase } : {}) }[name];
  if (!nested) return refuse(`Unsupported anything-but pattern: ${shown(name)}`);
  if (!rules.nestsMore) return [nested(given, rules)];
  const values = Array.isArray(given) ? given : [given];
  if (values.length === 0) return refuse('Empty arrays are not allowed');
  for (const value of values) {
    if (typeof value === 'string' && (value !== '' || name === 'wildcard' || name === IGNORING_CASE)) continue;
    if (isObject(value)) return refuse(ANYTHING_BUT_WHAT);
    if (name === 'wildcard') return refuse('wildcard match pattern must be a string');
    if (name === IGNORING_CASE) return refuse('Inside anything-but/equals-ignore-case list, number|start|null|boolean is not supported.');
    return refuse(value === '' ? 'Null prefix/suffix not allowed' : 'prefix/suffix match pattern must be a string');
  }
  return values.map((value) => nested(value, rules));
}

/** anything-but: a value that is none of those listed, nor what a prefix, a suffix or a wildcard says. To SNS, null is no value. */
function anythingBut(refusedValues: Json, rules: PolicyRules): Pattern {
  const but = (patterns: Pattern[]): Pattern => {
    const wildcards = patterns.reduce((sum, pattern) => sum + (pattern.wildcards ?? 0), 0);
    return {
      matches: (value) => (value !== null || rules.nullIsAValue) && !patterns.some((pattern) => pattern.matches(value)),
      wildcards,
      points: wildcards ? patterns.reduce((sum, { points }) => sum + points, 0) : 1,
    };
  };
  if (isObject(refusedValues)) return but(nestedIn(...operatorOf(refusedValues), rules));
  const values = Array.isArray(refusedValues) ? refusedValues : [refusedValues];
  if (values.length === 0) return refuse('Empty arrays are not allowed');
  const kinds = new Set(values.map((value) => typeof value));
  if (![...kinds].every((kind) => kind === 'string' || kind === 'number')) return refuse(ANYTHING_BUT_WHAT);
  if (kinds.size > 1) return refuse('Inside anything but list, either all values are number or string, mixed type is not supported');
  return but([{ matches: (value) => values.some((one) => sameValue(one as Scalar, value, rules)), points: 1 }]);
}

/** exists: whether the message has the key, to SNS with a value that is neither null nor empty, or doesn't have it. */
function exists(wanted: Json, { nullIsAValue }: PolicyRules): Pattern {
  if (typeof wanted !== 'boolean') return refuse('exists match pattern must be either true or false.');
  return wanted ? { matches: (value) => nullIsAValue || (value !== null && value !== ''), points: 0 } : { matches: () => false, absent: true, points: 0 };
}

const OPERATORS: Record<string, (value: Json, rules: PolicyRules) => Pattern> = {
  prefix,
  suffix,
  [IGNORING_CASE]: equalsIgnoringCase,
  wildcard,
  cidr,
  numeric,
  exists,
  'anything-but': anythingBut,
};

function patternOf(value: Json, rules: PolicyRules): Pattern {
  if (Array.isArray(value)) return refuse('Match value must be String, number, true, false, or null');
  if (!isObject(value)) return { matches: (one) => sameValue(value, one, rules), points: 0 };
  const [name, given] = operatorOf(value);
  return Object.hasOwn(OPERATORS, name) ? OPERATORS[name](given, rules) : refuse(`Unrecognized match type ${shown(name)}`);
}

/** Whether a member is AWS's "or", two objects or more, none naming an operator: otherwise `$or` is a key as any other. */
const isOr = (name: string, value: Json): value is JsonObject[] =>
  name === '$or' && Array.isArray(value) && value.length > 1 && value.every((branch) => isObject(branch) && !Object.keys(branch).some((key) => Object.hasOwn(OPERATORS, key)));

const pathOf = (parent: string, name: string): string => (parent === '' ? name : `${parent}.${name}`);

/** AWS's rules on what a level of a policy holds. */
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
 * How many combinations a policy makes, as the service counts them: what each
 * key counts for, multiplied; a level's "or" the sum of its branches.
 * `paths` gets the keys' paths. Counted before the policy is read any further,
 * as what it is read into grows as they do.
 */
function combinationsOf(node: JsonObject, parent: string, level: number, paths: Set<string>, rules: PolicyRules): number {
  // Deeper than this, one key's one value is too many of SNS's.
  if (level > rules.maxCombinations) return refuse(TOO_COMPLEX);
  return membersOf(node).reduce((product, [name, value]) => {
    if (isOr(name, value)) return product * value.reduce((sum, branch) => sum + combinationsOf(branch, parent, level, paths, rules), 0);
    const path = pathOf(parent, name);
    if (isObject(value)) return product * combinationsOf(value, path, level + 1, paths, rules);
    paths.add(path);
    return product * rules.combinations((value as Json[]).length, level);
  }, 1);
}

/** The lists of keys a level of a policy says, each of its own "or"s taken a branch at a time. */
function keysOf(node: JsonObject, parent: string, rules: PolicyRules): Key[][] {
  return membersOf(node).reduce<Key[][]>(
    (lists, [name, value]) => {
      const more = isOr(name, value)
        ? value.flatMap((branch) => keysOf(branch, parent, rules))
        : isObject(value)
          ? keysOf(value, pathOf(parent, name), rules)
          : [[{ path: pathOf(parent, name), patterns: (value as Json[]).map((one) => patternOf(one, rules)) }]];
      return lists.flatMap((list) => more.map((added) => [...list, ...added]));
    },
    [[]],
  );
}

/** Whether the keys with wildcards are within what the service lets them cost, together. */
function checkWildcards(filter: Filter, { wildcards: limits }: PolicyRules): void {
  if (!limits) return;
  const points = [...new Set(filter.flat())]
    .filter(({ patterns }) => patterns.some(({ wildcards }) => wildcards))
    .reduce((sum, { patterns }) => sum + patterns.reduce((total, pattern) => total + pattern.points, 0) * patterns.length, 0);
  if (points > limits.points) refuse(TOO_COMPLEX);
}

/** A policy read, from the JSON that holds it, for the scope it is for; null for the empty one, which every message passes. */
export function filterOf(policy: string, scope: FilterScope, rules: PolicyRules = SNS_RULES): Filter | null {
  if (Buffer.byteLength(policy) > rules.maxBytes) return refuse(`Filter policy can not hold more than ${rules.maxBytes} bytes`);
  let parsed: Json;
  try {
    parsed = JSON.parse(policy) as Json;
  } catch {
    return refuse('failed to parse JSON.');
  }
  if (!isObject(parsed)) return refuse('Filter is not an object');
  if (Object.keys(parsed).length === 0) return null;
  const paths = new Set<string>();
  const combinations = combinationsOf(parsed, '', 1, paths, rules);
  if (paths.size > rules.maxKeys) return refuse(tooManyKeys(rules.maxKeys));
  if (combinations > rules.maxCombinations) return refuse(TOO_COMPLEX);
  if (scope === 'MessageAttributes' && isNested(parsed)) throw new FilterPolicyError(NOT_NESTED, NOT_NESTED);
  const filter = keysOf(parsed, '', rules);
  // An "or" inside another may name a key again: each list is as short as the keys may be many.
  const most = Math.min(rules.maxKeys, MOST_TOGETHER);
  if (filter.some((keys) => keys.length > most)) return refuse(tooManyKeys(most));
  checkWildcards(filter, rules);
  return filter;
}

const NOT_NESTED = 'Filter policy scope MessageAttributes does not support nested filter policy';

/** Whether a policy has a key under another. */
function isNested(policy: JsonObject): boolean {
  return Object.entries(policy).some(([name, value]) => isObject(value) || (isOr(name, value) && value.some(isNested)));
}

/** The work that one message's filters have left. */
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
  /** The paths of the filter's keys, and those that lead to one. */
  private readonly leading: ReadonlySet<string>;

  constructor(
    filter: Filter,
    private readonly work: FilterWork,
  ) {
    const paths = new Set(filter.flat().map(({ path }) => path));
    this.leading = new Set([...paths].flatMap((path) => [path, ...[...path.matchAll(/\./g)].map(({ index }) => path.slice(0, index))]));
  }

  /** Whether some of the message wasn't read: what the filter says of it can't be told. */
  get hasLeftSome(): boolean {
    return this.isTooDeep || this.work.isOver;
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
      return this.best(ways);
    }
    if (isObject(value)) {
      return this.children(value, path).reduce((ways, [child, at]) => {
        const more = this.ways(child, at, keys);
        if (!this.work.take(ways.size * more.size - 1)) return ways;
        return new Set([...ways].flatMap((way) => [...more].map((other) => way | other)));
      }, new Set([0]));
    }
    return new Set([keys.reduce((bits, key, place) => (key.path === path && this.takes(key, value) ? bits | (1 << place) : bits), 0)]);
  }

  /** The ways without those that another is as good as, satisfying the same keys and more. */
  private best(ways: Set<number>): Set<number> {
    if (ways.size === 1 || !this.work.take(ways.size ** 2)) return ways;
    const all = [...ways];
    return new Set(all.filter((way) => !all.some((other) => other !== way && (other & way) === way)));
  }

  private enters(depth: number): boolean {
    if (depth > MAX_DEPTH) this.isTooDeep = true;
    return this.work.take(1) && !this.isTooDeep;
  }

  private takes({ patterns }: Key, value: Scalar): boolean {
    const texts = typeof value === 'string' ? Math.floor(value.length / TEXT_PER_WORK) : 0;
    return this.work.take(patterns.length * (1 + texts)) && patterns.some((pattern) => pattern.matches(value));
  }

  /** The members of an object that lead to a key, with their paths: a name with dots in it says the same path as names one in the other. */
  private children(value: JsonObject, path: string): Array<[Json, string]> {
    const members = Object.entries(value);
    if (!this.work.take(members.length)) return [];
    return members.flatMap(([name, child]): Array<[Json, string]> => {
      const at = pathOf(path, name);
      return this.leading.has(at) ? [[child, at]] : [];
    });
  }
}

/** What a filter says of an object: a message's body, or its attributes as one. One that has nothing in it is wanted by no filter, as SNS says. */
export function verdictOf(filter: Filter, message: unknown, work: FilterWork): Verdict {
  if (!isObject(message) || Object.keys(message).length === 0) return 'unwanted';
  const reader = new Reader(filter, work);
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
