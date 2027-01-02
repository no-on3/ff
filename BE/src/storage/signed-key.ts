import { IncomingMessage } from 'node:http';
import { Account, AccountStatus } from '../accounts/entities/account.entity';
import { requestTarget } from '../common/http-request';
import { Actor } from '../common/request-context';
import { SignedService, checkAuthorization, readAuthorization } from '../common/signature-v4';
import { ActiveKey, EXPIRED, StorageDirectory } from './storage-directory.service';

/** One of AWS's services at an endpoint of FF's, to the check of its requests' keys: how it signs, and its words for a key it refuses. */
export interface KeyedService extends SignedService {
  /** A request with no signature. */
  unsigned(): Error;
  /** A key FF never issued, or one revoked. */
  unknown(): Error;
  /** A key past its end. */
  expired(): Error;
}

/**
 * The key a request is signed with, its signature checked with its secret
 * over the request and its body, as AWS's services but S3 check one, and its
 * use noted; refused in the service's words.
 */
export async function signedKey(directory: StorageDirectory, request: IncomingMessage, body: Buffer, service: KeyedService): Promise<ActiveKey> {
  const signature = readAuthorization(request.headers, service);
  if (!signature) throw service.unsigned();
  const key = await directory.key(signature.accessKeyId);
  if (key === EXPIRED) throw service.expired();
  if (!key) throw service.unknown();
  checkAuthorization({ method: request.method ?? 'GET', ...requestTarget(request.url), rawHeaders: request.rawHeaders }, body, signature, key.secret, new Date(), service);
  directory.touch(key.id);
  return key;
}

/** An account as an endpoint checks it. */
type DoorAccount = NonNullable<Awaited<ReturnType<StorageDirectory['account']>>>;

/** A key's account, active; any other is refused, its state named. */
export async function activeAccount(directory: StorageDirectory, accountId: string, refuse: (state: Account['status'] | 'gone') => Error): Promise<DoorAccount> {
  const account = await directory.account(accountId);
  if (!account || account.status !== AccountStatus.ACTIVE) throw refuse(account?.status ?? 'gone');
  return account;
}

/** An access key as the audit log names who made a change: a request at an endpoint of AWS's shape names no one else. */
export const keyActor = (key: Pick<ActiveKey, 'id'>): Actor => ({ id: `access_key:${key.id}`, label: `access key ${key.id}` });
