import { serviceWords } from '../common/signature-v4';
import { KeyedService } from '../storage/signed-key';
import { expiredToken, incompleteSignature, missingAuthenticationToken, signatureDoesNotMatch, unrecognizedClient } from './ses-error';

/**
 * SES v2, to the check of its requests' keys: its paths escaped twice, as
 * every service but S3 signs them (ADR 0012), its refusals in SES's words.
 * FF's keys have no session token: a request that carries one is refused, as
 * a token FF never issued.
 */
export const SES: KeyedService = {
  name: 'ses',
  paths: 'twice',
  refuse: serviceWords('ses', { incomplete: incompleteSignature, mismatch: signatureDoesNotMatch, token: unrecognizedClient }),
  unsigned: missingAuthenticationToken,
  unknown: unrecognizedClient,
  expired: expiredToken,
};
