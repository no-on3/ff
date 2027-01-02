/**
 * The names SQS's older protocol, Query, has for its errors, where they aren't
 * the types': boto3 and the AWS CLI know an error by them still.
 */
const QUERY_CODES: ReadonlyMap<string, string> = new Map([
  ...['BatchEntryIdsNotDistinct', 'BatchRequestTooLong', 'EmptyBatchRequest', 'InvalidBatchEntryId', 'MessageNotInflight', 'TooManyEntriesInBatchRequest', 'UnsupportedOperation'].map(
    (type) => [type, `AWS.SimpleQueueService.${type}`] as const,
  ),
  ['QueueDoesNotExist', 'AWS.SimpleQueueService.NonExistentQueue'],
  ['QueueNameExists', 'QueueAlreadyExists'],
  ['ExpiredTokenException', 'ExpiredToken'],
]);

/**
 * An error as Amazon SQS answers it in its JSON protocol: an HTTP status, the
 * body's `__type`, which AWS's SDK for JavaScript names the error by, and the
 * `x-amzn-query-error` header, `<code>;<Sender|Receiver>`, which boto3 and the
 * AWS CLI show, as SQS's older protocol named it (ADR 0010).
 */
export class SqsError extends Error {
  constructor(
    readonly status: number,
    /** The `__type`'s name, after `com.amazonaws.sqs#`. */
    readonly type: string,
    message: string,
    readonly fault: 'Sender' | 'Receiver' = 'Sender',
  ) {
    super(message);
  }

  /** The error's name in SQS's older protocol. */
  get queryCode(): string {
    return QUERY_CODES.get(this.type) ?? this.type;
  }

  /** The JSON body SQS answers. */
  document(): { __type: string; message: string } {
    return { __type: `com.amazonaws.sqs#${this.type}`, message: this.message };
  }

  /** The header boto3 and the AWS CLI read the error's name from. */
  queryError(): string {
    return `${this.queryCode};${this.fault}`;
  }
}

export const queueDoesNotExist = () => new SqsError(400, 'QueueDoesNotExist', 'The specified queue does not exist.');
export const invalidParameter = (message: string) => new SqsError(400, 'InvalidParameterValue', message);
/** A value as an error names it: a string as it is, anything else as JSON. */
const shown = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));
/** A parameter's value refused, in SQS's words. */
export const invalidValue = (value: unknown, parameter: string, reason: string) =>
  invalidParameter(`Value ${shown(value)} for parameter ${parameter} is invalid. Reason: ${reason}`);
/** A parameter of the other kind of queue's, standard or FIFO, in SQS's words. */
export const notForQueueType = (value: unknown, parameter: string) => invalidValue(value, parameter, 'The request include parameter that is not valid for this queue type.');
export const missingParameter = (name: string) => new SqsError(400, 'MissingParameter', `The request must contain the parameter ${name}.`);
export const invalidAttributeName = (message: string) => new SqsError(400, 'InvalidAttributeName', message);
export const invalidAttributeValue = (message: string) => new SqsError(400, 'InvalidAttributeValue', message);
export const receiptHandleIsInvalid = (handle: unknown) => new SqsError(400, 'ReceiptHandleIsInvalid', `The input receipt handle "${shown(handle)}" is not a valid receipt handle.`);
export const accessDenied = (message = 'Access to the resource is denied.') => new SqsError(403, 'AccessDenied', message);
export const invalidClientTokenId = () => new SqsError(403, 'InvalidClientTokenId', 'The security token included in the request is invalid.');
export const expiredToken = () => new SqsError(403, 'ExpiredTokenException', 'The security token included in the request is expired');
export const signatureDoesNotMatch = (message = 'The request signature we calculated does not match the signature you provided.') =>
  new SqsError(403, 'SignatureDoesNotMatch', message);
export const missingAuthenticationToken = () => new SqsError(403, 'MissingAuthenticationToken', 'Request is missing Authentication Token');
export const incompleteSignature = (message: string) => new SqsError(400, 'IncompleteSignature', message);
export const requestThrottled = (message: string) => new SqsError(400, 'RequestThrottled', message);
export const overLimit = (message: string) => new SqsError(400, 'OverLimit', message);
/** What an operation names isn't there: 404, where a queue that isn't there, named by its URL, is a 400 of its own. */
export const resourceNotFound = (message: string) => new SqsError(404, 'ResourceNotFoundException', message);
export const unsupportedOperation = (message: string) => new SqsError(400, 'UnsupportedOperation', message);
export const internalError = () => new SqsError(500, 'InternalError', 'We encountered an internal error. Please try again.', 'Receiver');
