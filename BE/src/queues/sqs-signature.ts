import { serviceWords } from '../common/signature-v4';
import { KeyedService } from '../storage/signed-key';
import { expiredToken, incompleteSignature, invalidClientTokenId, missingAuthenticationToken, signatureDoesNotMatch } from './sqs-error';

/**
 * SQS, to the check of its requests' keys: its paths signed as every service
 * but S3's, its refusals in SQS's words. FF's keys have no session token: a
 * request that carries one is refused, as a token FF never issued.
 */
export const SQS: KeyedService = {
  name: 'sqs',
  paths: 'twice',
  refuse: serviceWords('sqs', { incomplete: incompleteSignature, mismatch: signatureDoesNotMatch, token: invalidClientTokenId }),
  unsigned: missingAuthenticationToken,
  unknown: invalidClientTokenId,
  expired: expiredToken,
};
