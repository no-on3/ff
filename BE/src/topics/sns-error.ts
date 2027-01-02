import { queryError } from '../common/query-protocol';

/** SNS's namespace, which its answers declare. */
export const SNS_NAMESPACE = 'http://sns.amazonaws.com/doc/2010-03-31/';

/**
 * An error as Amazon SNS answers it in the Query protocol (ADR 0021): an HTTP
 * status, whose fault it is, and its code, which AWS's SDKs and CLI name the
 * error by.
 */
export class SnsError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fault: 'Sender' | 'Receiver' = 'Sender',
  ) {
    super(message);
  }

  /** The XML SNS answers, for the request of that ID. */
  document(requestId: string): string {
    return queryError(SNS_NAMESPACE, this, requestId);
  }
}

export const invalidParameter = (reason: string) => new SnsError(400, 'InvalidParameter', `Invalid parameter: ${reason}`);
export const notFound = (message: string) => new SnsError(404, 'NotFound', message);
/** What the key may not do, or the account: SNS says both with the one error. */
export const authorizationError = (message: string) => new SnsError(403, 'AuthorizationError', message);
export const missingAuthenticationToken = () => new SnsError(403, 'MissingAuthenticationToken', 'Request is missing Authentication Token');
export const invalidClientTokenId = () => new SnsError(403, 'InvalidClientTokenId', 'The security token included in the request is invalid.');
export const expiredToken = () => new SnsError(403, 'ExpiredToken', 'The security token included in the request is expired');
export const incompleteSignature = (message: string) => new SnsError(400, 'IncompleteSignature', message);
export const signatureDoesNotMatch = (
  message = 'The request signature we calculated does not match the signature you provided. Check your AWS Secret Access Key and signing method. Consult the service documentation for details.',
) => new SnsError(403, 'SignatureDoesNotMatch', message);
/** Over the plan's rate. The code and the status SNS itself answers, which every AWS SDK waits after and tries again; its model names another. */
export const throttling = (message: string) => new SnsError(400, 'Throttling', message);
export const malformedQuery = (message: string) => new SnsError(400, 'MalformedQueryString', message);
/** An operation SNS doesn't have, or one FF doesn't offer: no client tries it again. */
export const invalidAction = (message: string) => new SnsError(400, 'InvalidAction', message);
export const requestTooLarge = (limit: number) => new SnsError(413, 'RequestEntityTooLarge', `The request is over ${limit} bytes.`);
export const incompleteRequest = () => new SnsError(400, 'IncompleteRequest', 'The client went before its request ended.');
export const internalFailure = () => new SnsError(500, 'InternalError', 'We encountered an internal error. Please try again.', 'Receiver');
