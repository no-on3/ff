import { serviceWords } from '../common/signature-v4';
import { KeyedService } from '../storage/signed-key';
import { expiredToken, incompleteSignature, invalidClientTokenId, missingAuthenticationToken, signatureDoesNotMatch } from './sns-error';

/**
 * SNS, to the check of its requests' keys: its paths signed as every service
 * but S3's, its refusals in SNS's words. FF's keys have no session token: a
 * request that carries one is refused, as a token FF never issued.
 */
export const SNS: KeyedService = {
  name: 'sns',
  paths: 'twice',
  refuse: serviceWords('sns', { incomplete: incompleteSignature, mismatch: signatureDoesNotMatch, token: invalidClientTokenId }),
  unsigned: missingAuthenticationToken,
  unknown: invalidClientTokenId,
  expired: expiredToken,
};
