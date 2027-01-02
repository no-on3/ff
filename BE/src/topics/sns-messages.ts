import { randomUUID } from 'node:crypto';
import { QueryInput } from '../common/query-protocol';
import { isXmlText } from '../common/xml';
import { MessageAttribute, contentDeduplicationId, isBase64, messageSize } from '../queues/sqs-messages';
import { DEFAULT_MESSAGE_BYTES } from './sns-attributes';
import { SnsError, invalidParameter, parameterValueInvalid } from './sns-error';
import { Signature } from './sns-signing';
import { SubscriptionProtocol } from './topic-subscription.entity';
import { Topic } from './topic.entity';

/** A message published to a topic, checked as SNS checks one. */
export interface Publication {
  messageId: string;
  message: string;
  /** With MessageStructure json: the message of each protocol, for those it names; the others get `message`, its default. */
  perProtocol: Partial<Record<SubscriptionProtocol, string>>;
  subject?: string;
  attributes: Record<string, MessageAttribute>;
  /** A standard topic's goes on to its queues, which deal their messages out fairly by it; a FIFO topic's is the group whose order it keeps. */
  messageGroupId?: string;
  /** What a repeat of it is known by: a FIFO topic's message always has one, and no other has. */
  deduplicationId?: string;
  /** Its number, once a FIFO topic has taken it in: it grows within its group. */
  sequenceNumber?: string;
  /** What was published, its attributes with it, as SNS sizes a message and as it is billed. */
  sizeBytes: number;
}

/** What a subscriber by this protocol gets of a message: the text it has for it, else its default one. */
export const textFor = (protocol: SubscriptionProtocol, { message, perProtocol }: Publication): string => perProtocol[protocol] ?? message;

/** The most attributes a message has: SNS says no number, and a queue's message takes a hundred. */
const MAX_ATTRIBUTES = 100;

/** SNS's most characters in a Subject. */
const MAX_SUBJECT = 100;

/** What is wrong with a message attribute's name, in SNS's words. */
function nameProblem(name: string): string | undefined {
  if (name === '') return 'Message attribute name can not be empty.';
  if (Buffer.byteLength(name) > 256) return 'Length of message attribute name must be less than 256 bytes.';
  const other = /[^A-Za-z0-9_.-]/u.exec(name)?.[0].codePointAt(0);
  if (other !== undefined) {
    return `Invalid non-alphanumeric character '#x${other.toString(16).toUpperCase()}' was found in the message attribute name. Can only include alphanumeric characters, hyphens, underscores, or dots.`;
  }
  if (name.startsWith('.')) return "Invalid message attribute name starting with character '.' was found.";
  if (name.endsWith('.')) return "Invalid message attribute name ending with character '.' was found.";
  return name.includes('..') ? "Message attribute name can not have successive '.' character." : undefined;
}

/** A message attribute as SNS takes one: a type, String, Number, Binary or one made from them, and a value of that kind. */
function attributeOf(name: string, value: QueryInput): MessageAttribute {
  const problem = nameProblem(name);
  if (problem) throw parameterValueInvalid(problem);
  const type = value.required('DataType');
  if (!/^(String|Number|Binary)(\.[!-~]{1,249})?$/.test(type)) {
    throw parameterValueInvalid(`The message attribute '${name}' has an invalid message attribute type, the set of supported type prefixes is Binary, Number, and String.`);
  }
  const kind = type.startsWith('Binary') ? 'Binary' : 'String';
  const held = { String: value.text('StringValue'), Binary: value.text('BinaryValue') };
  if (held[kind] === undefined && (held.String ?? held.Binary) !== undefined) {
    throw parameterValueInvalid(`The message attribute '${name}' with type '${type}' must use field '${kind}'.`);
  }
  const text = held[kind];
  if (!text) throw parameterValueInvalid(`The message attribute '${name}' must contain non-empty message attribute value for message attribute type '${type}'.`);
  if (kind === 'Binary') {
    if (!isBase64(text)) throw parameterValueInvalid(`The message attribute '${name}' is not base64, as its type '${type}' is sent.`);
    return { DataType: type, BinaryValue: text };
  }
  if (/^Number/.test(type) && !Number.isFinite(Number(text))) throw parameterValueInvalid(`The message attribute '${name}' of type '${type}' is not a number.`);
  return { DataType: type, StringValue: text };
}

/** With MessageStructure json, the message of each protocol, and the default one, which SNS requires. */
function structured(text: string): { message: string; perProtocol: Record<string, string> } {
  const wrong = (reason: string) => invalidParameter(`Message Structure - ${reason}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw wrong('JSON message body failed to parse');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw wrong('JSON message body failed to parse');
  // What isn't a text isn't a message: SNS passes over it. Nor is an empty one, which no queue takes.
  const { default: message, ...perProtocol } = Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== ''));
  if (message === undefined) throw wrong('No default entry in JSON message body');
  return { message, perProtocol };
}

/** A Subject as SNS takes one: a line of text, as the one of a mail. */
function subjectOf(input: QueryInput): string | undefined {
  const subject = input.text('Subject');
  if (subject === undefined) return undefined;
  if (subject === '' || [...subject].length > MAX_SUBJECT || !isXmlText(subject) || /\p{Cc}/u.test(subject)) throw invalidParameter('Subject');
  return subject;
}

/** One of the two names a FIFO topic knows a message by, as SNS takes one. */
function nameOf(input: QueryInput, parameter: 'MessageGroupId' | 'MessageDeduplicationId'): string | undefined {
  const name = input.text(parameter);
  if (name !== undefined && !/^[!-~]{1,128}$/.test(name)) throw invalidParameter(`${parameter} Reason: it is 1 to 128 letters, digits and punctuation marks`);
  return name;
}

/** The group a message is in, and, in a FIFO topic, what a repeat of it is known by: the ID given, or its text's SHA-256 where the topic says so. */
function groupOf(input: QueryInput, text: string, { fifo, contentBasedDeduplication }: PublishedTo): Pick<Publication, 'messageGroupId' | 'deduplicationId'> {
  const messageGroupId = nameOf(input, 'MessageGroupId');
  if (!fifo) {
    if (input.text('MessageDeduplicationId') !== undefined) {
      throw invalidParameter('MessageDeduplicationId Reason: The request includes MessageDeduplicationId parameter that is not valid for this topic type');
    }
    return messageGroupId === undefined ? {} : { messageGroupId };
  }
  if (messageGroupId === undefined) throw invalidParameter('The MessageGroupId parameter is required for FIFO topics');
  const deduplicationId = nameOf(input, 'MessageDeduplicationId') ?? (contentBasedDeduplication ? contentDeduplicationId(text) : undefined);
  if (deduplicationId === undefined) {
    throw invalidParameter('The topic should either have ContentBasedDeduplication enabled or MessageDeduplicationId provided explicitly');
  }
  return { messageGroupId, deduplicationId };
}

/** What a topic says of the messages it takes. */
type PublishedTo = Pick<Topic, 'maximumMessageSize' | 'fifo' | 'contentBasedDeduplication'>;

/** The message a Publish, or an entry of a PublishBatch, asks its topic to send. */
export function publicationOf(input: QueryInput, topic: PublishedTo): Publication {
  const sent = input.text('Message');
  if (!sent) throw invalidParameter('Empty message');
  const structure = input.text('MessageStructure');
  if (structure !== undefined && structure !== 'json') throw invalidParameter('MessageStructure');
  const subject = subjectOf(input);
  const attributes = Object.fromEntries(
    [...input.map('MessageAttributes', MAX_ATTRIBUTES, { key: 'Name', value: 'Value' })].map(([name, value]) => [name, attributeOf(name, value)]),
  );
  const sizeBytes = messageSize(sent, attributes);
  if (sizeBytes > (topic.maximumMessageSize ?? DEFAULT_MESSAGE_BYTES)) throw invalidParameter('Message too long');
  return {
    messageId: randomUUID(),
    ...(structure === 'json' ? structured(sent) : { message: sent, perProtocol: {} }),
    ...(subject === undefined ? {} : { subject }),
    attributes,
    ...groupOf(input, sent, topic),
    sizeBytes,
  };
}

/** SNS's most messages in a batch. */
const MAX_BATCH = 10;

/** A PublishBatch's entries, as SNS checks them together: 1 to 10, each with an ID of its own. */
export function batchEntries(input: QueryInput): Array<{ id: string; entry: QueryInput }> {
  // One more than it takes is read, to be refused in its words.
  const entries = input.list('PublishBatchRequestEntries', MAX_BATCH * 10).map((entry) => ({ id: entry.required('Id'), entry }));
  if (entries.length === 0) throw new SnsError(400, 'EmptyBatchRequest', "The batch request doesn't contain any entries.");
  if (entries.length > MAX_BATCH) throw new SnsError(400, 'TooManyEntriesInBatchRequest', 'The batch request contains more entries than permissible.');
  if (entries.some(({ id }) => !/^[A-Za-z0-9_-]{1,80}$/.test(id))) {
    throw new SnsError(400, 'InvalidBatchEntryId', "The Id of a batch entry in a batch request doesn't abide by the specification.");
  }
  if (new Set(entries.map(({ id }) => id)).size < entries.length) throw new SnsError(400, 'BatchEntryIdsNotDistinct', 'Two or more batch entries in the request have the same Id.');
  return entries;
}

/** A batch's messages together, within what one may hold, as SNS bounds them. */
export function checkBatchSize(publications: readonly Publication[], topic: Pick<Topic, 'maximumMessageSize'>): void {
  const bytes = publications.reduce((sum, { sizeBytes }) => sum + sizeBytes, 0);
  if (bytes > (topic.maximumMessageSize ?? DEFAULT_MESSAGE_BYTES)) {
    throw new SnsError(400, 'BatchRequestTooLong', 'The length of all the batch messages put together is more than the limit.');
  }
}

/** What SNS's JSON of a message says first, which its signature covers. */
interface NotificationFields extends Record<string, string | undefined> {
  Type: 'Notification';
  MessageId: string;
  /** A FIFO topic's message's alone. */
  SequenceNumber: string | undefined;
  TopicArn: string;
  Subject: string | undefined;
  Message: string;
  Timestamp: string;
}

/** What a message needs beside itself to become SNS's JSON: its topic, its time, its subscribers' links, and its signature, of which a FIFO topic's has none. */
interface NotificationContext {
  topicArn: string;
  at: Date;
  unsubscribeUrl: (subscriptionArn: string) => string;
  sign: (fields: NotificationFields) => Promise<Partial<Signature>>;
}

/** What a message says first, before its signature. */
const fieldsOf = ({ messageId, sequenceNumber, subject }: Publication, message: string, { topicArn, at }: NotificationContext): NotificationFields => ({
  Type: 'Notification',
  MessageId: messageId,
  SequenceNumber: sequenceNumber,
  TopicArn: topicArn,
  Subject: subject,
  Message: message,
  Timestamp: at.toISOString(),
});

/** A message's attributes as SNS's JSON shows them. */
const shownAttributes = ({ attributes }: Publication): Record<string, { Type: string; Value?: string }> =>
  Object.fromEntries(Object.entries(attributes).map(([name, { DataType, StringValue, BinaryValue }]) => [name, { Type: DataType, Value: StringValue ?? BinaryValue }]));

/**
 * A JSON of which each subscriber gets its own, by a text or two alone, which
 * the signature leaves out: the rest, the message in it, is written, signed
 * and counted once.
 */
class JsonForEach {
  private readonly sharedBytes: number;

  /** `shared` are the parts that are the same for every subscriber, and `own` the texts between them. */
  protected constructor(
    private readonly shared: readonly string[],
    private readonly own: (subscriptionArn: string) => string[],
  ) {
    this.sharedBytes = shared.reduce((sum, part) => sum + Buffer.byteLength(part), 0);
  }

  /** The one the subscription of that ARN gets, and its bytes, known without going through it again. */
  for(subscriptionArn: string): { body: string; sizeBytes: number } {
    const own = this.own(subscriptionArn).map((text) => JSON.stringify(text));
    return {
      body: this.shared.reduce((text, part, place) => `${text}${own[place - 1]}${part}`),
      sizeBytes: own.reduce((sum, text) => sum + Buffer.byteLength(text), this.sharedBytes),
    };
  }
}

/** SNS's JSON of a message, which a queue gets as its message's body and an address as its request's: each subscriber's has its own link to unsubscribe. */
export class Notification extends JsonForEach {
  /** Whether a queue takes it: JSON escapes every character that one doesn't, but for two. */
  readonly isSendable: boolean;

  static async of(publication: Publication, message: string, context: NotificationContext): Promise<Notification> {
    const fields = fieldsOf(publication, message, context);
    const attributes = shownAttributes(publication);
    return new Notification(
      [
        `${JSON.stringify({ ...fields, ...(await context.sign(fields)) }).slice(0, -1)},"UnsubscribeURL":`,
        Object.keys(attributes).length > 0 ? `,"MessageAttributes":${JSON.stringify(attributes)}}` : '}',
      ],
      context,
    );
  }

  private constructor(shared: string[], { unsubscribeUrl }: NotificationContext) {
    super(shared, (subscriptionArn) => [unsubscribeUrl(subscriptionArn)]);
    this.isSendable = shared.every(isXmlText);
  }
}

/**
 * SNS's event, which a function gets of a message: one record, the message's
 * fields under its `Sns`, two of its addresses named as Lambda's event names
 * them, no subject written as null and no attributes as none. Each
 * subscriber's has its subscription's ARN, and its link to unsubscribe.
 */
export class NotificationEvent extends JsonForEach {
  static async of(publication: Publication, message: string, context: NotificationContext): Promise<NotificationEvent> {
    const fields = fieldsOf(publication, message, context);
    const { SigningCertURL: SigningCertUrl, ...signature } = await context.sign(fields);
    const sns = JSON.stringify({ ...fields, Subject: fields.Subject ?? null, ...signature, SigningCertUrl });
    return new NotificationEvent(
      [
        '{"Records":[{"EventSource":"aws:sns","EventVersion":"1.0","EventSubscriptionArn":',
        `,"Sns":${sns.slice(0, -1)},"UnsubscribeUrl":`,
        `,"MessageAttributes":${JSON.stringify(shownAttributes(publication))}}}]}`,
      ],
      (subscriptionArn) => [subscriptionArn, context.unsubscribeUrl(subscriptionArn)],
    );
  }
}
