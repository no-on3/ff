import { IncomingMessage } from 'node:http';
import { DoorAnswer } from '../common/aws-front-door';
import { requestTarget, single } from '../common/http-request';
import { FlatList, MAX_PARAMETERS, QueryInput, QueryInputError, QueryOutput, QueryStructure, queryAnswer, queryError } from '../common/query-protocol';
import { parseQueueUrl } from './sqs-attributes';
import { SqsError, invalidParameter, missingParameter } from './sqs-error';

type Members = Record<string, unknown>;

/** An operation asked for, by SQS's name, with its input as the JSON protocol has it, which is how SqsOperations takes it. */
export interface SqsRequest {
  operation: string;
  input: Members;
}

/**
 * How a request to SQS is written, and its answer. AWS's SDKs and CLI speak
 * JSON since November 2023, and Query, a form answered in XML, before; the
 * operations, their checks and their limits are the same in both.
 */
export interface SqsProtocol {
  /** The most a request's body holds. */
  readonly maxBodyBytes: number;
  /** The operation a request asks for. */
  read(request: IncomingMessage, body: Buffer): SqsRequest;
  answer(operation: string, output: Members, requestId: string): DoorAnswer;
  refusal(error: SqsError, requestId: string): DoorAnswer;
}

const JSON_TYPE = 'application/x-amz-json-1.0';
const TARGET_PREFIX = 'AmazonSQS.';

const json = (status: number, document: unknown, headers: Record<string, string> = {}): DoorAnswer => ({ status, headers: { 'content-type': JSON_TYPE, ...headers }, body: JSON.stringify(document) });

/** SQS's JSON protocol: the operation in X-Amz-Target, its input and its answer JSON; an error has SQS's two names for it, the body's __type and the x-amzn-query-error header. */
export const JSON_PROTOCOL: SqsProtocol = {
  // A batch of messages of 1 MiB together, in JSON, binary attributes in base64.
  maxBodyBytes: 3 * 1024 * 1024,
  read(request, body) {
    let input: unknown;
    try {
      input = body.length ? JSON.parse(body.toString('utf8')) : {};
    } catch {
      throw invalidParameter('The request body is not JSON.');
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalidParameter('The request body must be a JSON object.');
    return { operation: (single(request.headers['x-amz-target']) ?? '').slice(TARGET_PREFIX.length), input: input as Members };
  },
  answer: (_operation, output) => json(200, output),
  refusal: (error) => json(error.status, error.document(), { 'x-amzn-query-error': error.queryError() }),
};

const FORM_TYPE = 'application/x-www-form-urlencoded';
const NAMESPACE = 'http://queue.amazonaws.com/doc/2012-11-05/';
/** The version of SQS's API that FF answers, its last; a request by hand may leave it out. */
const API_VERSION = '2012-11-05';

/** The operations of that version: those whose answer holds a result, be it empty, and those whose answer holds none. */
const WITH_RESULT = new Set([
  'CancelMessageMoveTask', 'ChangeMessageVisibilityBatch', 'CreateQueue', 'DeleteMessageBatch', 'GetQueueAttributes', 'GetQueueUrl', 'ListDeadLetterSourceQueues', 'ListMessageMoveTasks',
  'ListQueues', 'ListQueueTags', 'ReceiveMessage', 'SendMessage', 'SendMessageBatch', 'StartMessageMoveTask',
]);
const WITHOUT_RESULT = new Set(['AddPermission', 'ChangeMessageVisibility', 'DeleteMessage', 'DeleteQueue', 'PurgeQueue', 'RemovePermission', 'SetQueueAttributes', 'TagQueue', 'UntagQueue']);

/** The parameters that are a text in both protocols, by the same name; and those that are a whole number in JSON. */
const TEXTS = [
  'QueueUrl', 'QueueName', 'QueueNamePrefix', 'QueueOwnerAWSAccountId', 'NextToken', 'Label', 'Id', 'ReceiptHandle', 'MessageBody', 'MessageGroupId', 'MessageDeduplicationId',
  'ReceiveRequestAttemptId', 'SourceArn', 'DestinationArn', 'TaskHandle',
];
const NUMBERS = ['DelaySeconds', 'MaxNumberOfMessages', 'VisibilityTimeout', 'WaitTimeSeconds', 'MaxResults', 'MaxNumberOfMessagesPerSecond'];

/** The lists of texts, by their entries' name in a form. */
const LISTS: ReadonlyArray<readonly [string, string]> = [
  ['AttributeName', 'AttributeNames'],
  ['MessageAttributeName', 'MessageAttributeNames'],
  ['MessageSystemAttributeName', 'MessageSystemAttributeNames'],
  ['TagKey', 'TagKeys'],
  ['AWSAccountId', 'AWSAccountIds'],
  ['ActionName', 'Actions'],
];

/** A whole number as JSON has it; any other text as it is, which the operation refuses as SQS does. */
const numberOf = (text: string): number | string => (/^-?\d{1,15}$/.test(text) ? Number(text) : text);

/** Message attributes: each by its name, with its type and its value, binary in base64 as in JSON. */
const attributesIn = (form: QueryInput, name: string): Members =>
  Object.fromEntries(
    [...form.map(name, MAX_PARAMETERS, { key: 'Name', value: 'Value' })].map(([attribute, value]) => {
      const lists = { StringListValues: value.texts('StringListValue', MAX_PARAMETERS), BinaryListValues: value.texts('BinaryListValue', MAX_PARAMETERS) };
      return [attribute, present({ DataType: value.text('DataType'), StringValue: value.text('StringValue'), BinaryValue: value.text('BinaryValue'), ...lists })];
    }),
  );

/** The members that hold something: a list or a map a form doesn't name is absent, as in JSON. */
const present = (members: Members): Members =>
  Object.fromEntries(Object.entries(members).filter(([, value]) => value !== undefined && (typeof value !== 'object' || Object.keys(value as object).length > 0)));

/** A form's parameters, or those of a batch's entry, as the JSON protocol's members. What no operation has is left out, as SQS leaves it. */
function membersOf(operation: string, form: QueryInput): Members {
  const texts = TEXTS.map((name) => [name, form.text(name)]);
  const numbers = NUMBERS.map((name) => {
    const text = form.text(name);
    return [name, text === undefined ? undefined : numberOf(text)];
  });
  const lists = LISTS.map(([entry, name]) => [name, form.texts(entry, MAX_PARAMETERS)]);
  return present({
    ...(Object.fromEntries([...texts, ...numbers, ...lists]) as Members),
    Attributes: Object.fromEntries(form.textMap('Attribute', MAX_PARAMETERS, { key: 'Name', value: 'Value' })),
    // CreateQueue alone spells its tags in lower case, in JSON.
    [operation === 'CreateQueue' ? 'tags' : 'Tags']: Object.fromEntries(form.textMap('Tag', MAX_PARAMETERS, { key: 'Key', value: 'Value' })),
    MessageAttributes: attributesIn(form, 'MessageAttribute'),
    MessageSystemAttributes: attributesIn(form, 'MessageSystemAttribute'),
    Entries: form.list(`${operation}RequestEntry`, MAX_PARAMETERS).map((entry) => membersOf('', entry)),
  });
}

/** A map in an answer: an element for each entry, its key and its value under these names. */
const flatMap = (map: unknown, key: string, valueOf: (value: unknown) => QueryOutput = (value) => value as string): FlatList =>
  new FlatList(Object.entries(map as Members).map(([name, value]) => ({ [key]: name, Value: valueOf(value) })));

const structures = (operation: string, list: unknown): FlatList => new FlatList((list as Members[]).map((one) => resultOf(operation, one)));

/** How each list and map of an answer is written: its entries' name in XML, and its entries. The rest is texts, numbers and flags, by their own names. */
const WRITTEN: Record<string, (value: unknown, operation: string) => [string, FlatList]> = {
  QueueUrls: (urls) => ['QueueUrl', new FlatList(urls as string[])],
  queueUrls: (urls) => ['QueueUrl', new FlatList(urls as string[])],
  Attributes: (attributes) => ['Attribute', flatMap(attributes, 'Name')],
  MessageAttributes: (attributes) => ['MessageAttribute', flatMap(attributes, 'Name', (value) => value as QueryStructure)],
  Tags: (tags) => ['Tag', flatMap(tags, 'Key')],
  Messages: (messages, operation) => ['Message', structures(operation, messages)],
  Successful: (entries, operation) => [`${operation}ResultEntry`, structures(operation, entries)],
  Failed: (entries, operation) => ['BatchResultErrorEntry', structures(operation, entries)],
  Results: (tasks, operation) => [`${operation}ResultEntry`, structures(operation, tasks)],
};

/** The JSON protocol's output, or an entry of it, as the older one's answer has it. */
const resultOf = (operation: string, output: Members): QueryStructure =>
  Object.fromEntries(Object.entries(output).map(([name, value]) => (Object.hasOwn(WRITTEN, name) ? WRITTEN[name](value, operation) : [name, value as QueryOutput])));

/** What the older protocol answers otherwise than the JSON one, by the error's type: boto3 tries a throttled request again only at 403. */
const OTHERWISE: ReadonlyMap<string, { status?: number; message?: string }> = new Map([
  ['RequestThrottled', { status: 403 }],
  ['OverLimit', { status: 403 }],
  ['QueueDoesNotExist', { message: 'The specified queue does not exist for this wsdl version.' }],
]);

const xml = (status: number, body: string): DoorAnswer => ({ status, headers: { 'content-type': 'text/xml' }, body });

/**
 * SQS's Query protocol, which AWS's SDKs and CLI spoke before November 2023:
 * the operation and its input in a form, or after the URL's "?"; the queue in
 * QueueUrl, or the path the request is sent to, its URL's; an answer, or an
 * error under its older name, XML.
 */
export const QUERY_PROTOCOL: SqsProtocol = {
  // A batch of messages of 1 MiB together, each byte of theirs three in a form when it isn't a plain letter, and what is around them.
  maxBodyBytes: 4 * 1024 * 1024,
  read(request, body) {
    const { rawPath, rawQuery } = requestTarget(request.url);
    try {
      const form = QueryInput.read(body.length ? body.toString('utf8') : rawQuery, { flat: true });
      const operation = form.text('Action');
      if (!operation) throw missingParameter('Action');
      const version = form.text('Version') ?? API_VERSION;
      if (version !== API_VERSION) throw new SqsError(400, 'InvalidAction', `FF's SQS endpoint answers the version ${API_VERSION} of SQS's API, not ${version.slice(0, 20)}.`);
      if (!WITH_RESULT.has(operation) && !WITHOUT_RESULT.has(operation)) throw new SqsError(400, 'InvalidAction', `The action ${operation.slice(0, 100)} is not valid for this endpoint.`);
      const input = membersOf(operation, form);
      return { operation, input: input.QueueUrl === undefined && parseQueueUrl(rawPath) ? { ...input, QueueUrl: rawPath } : input };
    } catch (error) {
      if (!(error instanceof QueryInputError)) throw error;
      throw error.kind === 'missing' ? missingParameter(error.message) : invalidParameter(error.message);
    }
  },
  answer: (operation, output, requestId) => xml(200, queryAnswer(NAMESPACE, operation, WITHOUT_RESULT.has(operation) ? undefined : resultOf(operation, output), requestId)),
  refusal(error, requestId) {
    const { status = error.status, message = error.message } = OTHERWISE.get(error.type) ?? {};
    return xml(status, queryError(NAMESPACE, { fault: error.fault, code: error.queryCode, message }, requestId));
  },
};

/** The protocol a request is written in; null for a request in neither. */
export function protocolOf(request: IncomingMessage): SqsProtocol | null {
  const type = single(request.headers['content-type']) ?? '';
  if (request.method === 'POST' && type.startsWith(JSON_TYPE) && single(request.headers['x-amz-target'])?.startsWith(TARGET_PREFIX)) return JSON_PROTOCOL;
  const form = request.method === 'POST' && type.toLowerCase().startsWith(FORM_TYPE);
  const asked = (request.method === 'POST' || request.method === 'GET') && new URLSearchParams(requestTarget(request.url).rawQuery).has('Action');
  return form || asked ? QUERY_PROTOCOL : null;
}
