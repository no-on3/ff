import { serviceWords } from '../common/signature-v4';
import { KeyedService } from '../storage/signed-key';
import { expiredToken, incompleteSignature, invalidSignature, missingAuthenticationToken, unrecognizedClient } from './lambda-error';

/**
 * Lambda, to the check of its requests' keys: its paths escaped twice, as
 * every service but S3 signs them, so that an ARN's colon, %3A on the wire,
 * is signed %253A (ADR 0014, 3); its refusals in Lambda's words. FF's keys
 * have no session token: a request that carries one is refused, as a token FF
 * never issued.
 */
export const LAMBDA: KeyedService = {
  name: 'lambda',
  paths: 'twice',
  refuse: serviceWords('lambda', { incomplete: incompleteSignature, mismatch: invalidSignature, token: unrecognizedClient }),
  unsigned: missingAuthenticationToken,
  unknown: unrecognizedClient,
  expired: expiredToken,
};
