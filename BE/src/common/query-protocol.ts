import { XML_DECLARATION, asXmlText, escapeXml } from './xml';

/**
 * AWS's Query protocol, which SNS speaks in every SDK, and SQS in those from
 * before November 2023: a request is a form, the operation in Action and its
 * input flattened into the names, a list's entries and a map's numbered from 1
 * (TagKeys.member.1, Attributes.entry.1.key); an answer is XML in the
 * service's namespace, with the request's ID in it. SQS's lists and maps are
 * flat: nothing stands between the name and the number (TagKey.1,
 * Attribute.1.Name), and in an answer each entry is an element of its own.
 */

/** The most parameters a request has: a batch of ten messages with a hundred attributes each is under half of it. */
export const MAX_PARAMETERS = 10_000;

/** The deepest name read: PublishBatchRequestEntries.member.1.MessageAttributes.entry.1.Value.StringValue is 8 parts. */
const MAX_DEPTH = 10;

/** A form that can't be read, or an input it doesn't hold as the operation has it; each service answers it under its own name. */
export class QueryInputError extends Error {
  constructor(
    readonly kind: 'malformed' | 'missing' | 'invalid',
    message: string,
  ) {
    super(message);
  }
}

/** An input written here rather than read from a form, its lists and maps as a form has them: `{ member: [...] }` and `{ entry: [...] }`. */
export type QueryValue = string | number | boolean | undefined | readonly QueryValue[] | { readonly [name: string]: QueryValue };

/**
 * A request's input, or a part of it: a value, and what is under it by name.
 * The names and the numbers are the client's, so they are keys of a map: no
 * number is an index, and no name means anything else.
 */
export class QueryInput {
  private value?: string;
  private readonly parts = new Map<string, QueryInput>();

  /** `name`: this part's own in the request, as a refusal names it; `flat`: whether its lists and maps are. */
  private constructor(
    private readonly name = '',
    private readonly flat = false,
  ) {}

  /** A form, or a query string, read whole, its lists and maps flat or not; one with a name given twice is refused, as either could be the one meant. */
  static read(form: string, { flat = false } = {}): QueryInput {
    const input = new QueryInput('', flat);
    const pairs = form.split('&', MAX_PARAMETERS + 1).filter(Boolean);
    if (pairs.length > MAX_PARAMETERS) throw new QueryInputError('malformed', `The request has more than ${MAX_PARAMETERS} parameters.`);
    for (const pair of pairs) {
      const at = pair.indexOf('=');
      const name = decoded(at < 0 ? pair : pair.slice(0, at));
      const names = name.split('.');
      if (names.length > MAX_DEPTH || names.includes('')) throw new QueryInputError('malformed', `The request names a parameter ${shown(name)}, which no operation has.`);
      let part: QueryInput = input;
      for (const [depth, one] of names.entries()) {
        let next = part.parts.get(one);
        if (!next) part.parts.set(one, (next = new QueryInput(names.slice(0, depth + 1).join('.'), flat)));
        part = next;
      }
      if (part.value !== undefined) throw new QueryInputError('malformed', `The request gives ${shown(name)} twice.`);
      part.value = decoded(at < 0 ? '' : pair.slice(at + 1));
    }
    return input;
  }

  /** An input as a form of these values would give it, for a caller that has no form, such as FF's API. */
  static of(values: { readonly [name: string]: QueryValue }): QueryInput {
    return new QueryInput().filled(values);
  }

  private filled(value: QueryValue): this {
    if (typeof value !== 'object') {
      this.value = String(value);
      return this;
    }
    const parts = Array.isArray(value) ? (value as readonly QueryValue[]).map((entry, place): [string, QueryValue] => [String(place + 1), entry]) : Object.entries(value);
    for (const [name, part] of parts) if (part !== undefined) this.parts.set(name, new QueryInput(this.named(name)).filled(part));
    return this;
  }

  /** A parameter's text; undefined when it isn't there. */
  text(name: string): string | undefined {
    return this.parts.get(name)?.value;
  }

  /** A parameter's text, which must be there; it may be empty. */
  required(name: string): string {
    const text = this.text(name);
    if (text === undefined) throw new QueryInputError('missing', this.named(name));
    return text;
  }

  /** A parameter that is true or false; undefined when it isn't there. */
  flag(name: string): boolean | undefined {
    const text = this.text(name);
    if (text === undefined) return undefined;
    if (text !== 'true' && text !== 'false') throw new QueryInputError('invalid', `${this.named(name)} must be true or false, not ${shown(text)}.`);
    return text === 'true';
  }

  /** A list's entries in their numbers' order, `most` at most; none when it isn't there. */
  list(name: string, most: number): QueryInput[] {
    return this.entries(name, 'member', most);
  }

  /** A list of texts. */
  texts(name: string, most: number): string[] {
    return this.list(name, most).map((entry) => {
      if (entry.value === undefined) throw new QueryInputError('invalid', `${entry.name} must be a text.`);
      return entry.value;
    });
  }

  /** A map's entries, each under its key: a text's name with the part that holds its value. A key given twice is refused. */
  map(name: string, most: number, { key = 'key', value = 'value' } = {}): Map<string, QueryInput> {
    const map = new Map<string, QueryInput>();
    for (const entry of this.entries(name, 'entry', most)) {
      const named = entry.required(key);
      if (map.has(named)) throw new QueryInputError('invalid', `${this.named(name)} names ${shown(named)} twice.`);
      map.set(named, entry.parts.get(value) ?? new QueryInput(`${entry.name}.${value}`, this.flat));
    }
    return map;
  }

  /** A map of texts; an entry with no value is an empty one, as AWS's CLI sends it. */
  textMap(name: string, most: number, names: { key?: string; value?: string } = {}): Map<string, string> {
    return new Map([...this.map(name, most, names)].map(([key, { value }]) => [key, value ?? '']));
  }

  /** What is under `<name>.<kind>.<number>`, or `<name>.<number>` in a flat form, by number; a flat list of one may leave its number out, as boto 2 does. */
  private entries(name: string, kind: 'member' | 'entry', most: number): QueryInput[] {
    const part = this.parts.get(name);
    const numbered = [...((this.flat ? part : part?.parts.get(kind))?.parts ?? [])];
    if (this.flat && part && !numbered.some(([number]) => /^\d/.test(number))) return [part];
    for (const [number] of numbered) {
      if (!/^[1-9]\d{0,8}$/.test(number)) throw new QueryInputError('malformed', `${this.named(name)}${this.flat ? '' : `.${kind}`}.${number} isn't a numbered entry.`);
    }
    if (numbered.length > most) throw new QueryInputError('invalid', `${this.named(name)} has ${numbered.length} entries, and may have ${most}.`);
    return numbered.sort(([a], [b]) => Number(a) - Number(b)).map(([, entry]) => entry);
  }

  /** A parameter under this part, as the request names it. */
  private named(name: string): string {
    return this.name ? `${this.name}.${name}` : name;
  }
}

/** A text from the client in a refusal: its first 100 characters, quoted. */
const shown = (text: string): string => JSON.stringify(text.length > 100 ? `${text.slice(0, 100)}…` : text);

/** A form's text: "+" a space, each %XX a byte, the bytes UTF-8. */
function decoded(text: string): string {
  try {
    return decodeURIComponent(text.replace(/\+/g, ' '));
  } catch {
    throw new QueryInputError('malformed', 'The request holds a % that begins no escape, or bytes that are not UTF-8.');
  }
}

/** A flat list in an answer: an element of the list's name for each entry. */
export class FlatList {
  constructor(readonly entries: readonly QueryOutput[]) {}
}

/** What an answer holds: a text, a number or a flag; a list; a map of texts; or a structure, whose absent members are left out. */
export type QueryOutput = string | number | boolean | readonly QueryOutput[] | FlatList | ReadonlyMap<string, string> | QueryStructure;
export interface QueryStructure {
  readonly [name: string]: QueryOutput | undefined;
}

/**
 * An element of an answer. A carriage return is escaped too: a parser would
 * read "\r\n" as a line feed alone, and a policy comes back as it was sent.
 * What XML can't hold, which a refusal may repeat from a request, is replaced.
 */
function element(name: string, value: QueryOutput): string {
  if (value instanceof FlatList) return value.entries.map((entry) => element(name, entry)).join('');
  const inside =
    value instanceof Map
      ? [...(value as ReadonlyMap<string, string>)].map(([key, text]) => `<entry>${element('key', key)}${element('value', text)}</entry>`).join('')
      : Array.isArray(value)
        ? (value as readonly QueryOutput[]).map((entry) => element('member', entry)).join('')
        : typeof value === 'object'
          ? elements(value as QueryStructure)
          : escapeXml(asXmlText(String(value))).replace(/\r/g, '&#13;');
  return `<${name}>${inside}</${name}>`;
}

const elements = (structure: QueryStructure): string =>
  Object.entries(structure)
    .map(([name, value]) => (value === undefined ? '' : element(name, value)))
    .join('');

/** An operation's answer: its result, when the operation has one, then the request's ID. */
export function queryAnswer(namespace: string, operation: string, result: QueryStructure | undefined, requestId: string): string {
  return (
    `${XML_DECLARATION}<${operation}Response xmlns="${namespace}">${result === undefined ? '' : element(`${operation}Result`, result)}` +
    `${element('ResponseMetadata', { RequestId: requestId })}</${operation}Response>`
  );
}

/** A refusal: whose fault it is, its code, which AWS's tools name the error by, and its message. */
export function queryError(namespace: string, error: { fault: 'Sender' | 'Receiver'; code: string; message: string }, requestId: string): string {
  return `${XML_DECLARATION}<ErrorResponse xmlns="${namespace}">${elements({ Error: { Type: error.fault, Code: error.code, Message: error.message }, RequestId: requestId })}</ErrorResponse>`;
}
