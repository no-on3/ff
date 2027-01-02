import { KeyObject, sign } from 'node:crypto';
import { promisify } from 'node:util';

/** What signs the topics' messages: a key, and the address its certificate is served at. */
export interface SigningKey {
  privateKey: KeyObject;
  certificateUrl: string;
}

/** SNS's SignatureVersion: 1, its default, or 2. */
export type SignatureVersion = '1' | '2';

/** The hash each version signs with RSA. */
const HASHES: Record<SignatureVersion, string> = { '1': 'sha1', '2': 'sha256' };

/** What a message says of its signature, in SNS's names and order. */
export interface Signature {
  SignatureVersion: SignatureVersion;
  Signature: string;
  SigningCertURL: string;
}

/** Where a key's certificate is served: SNS's own form, which those who check a message look for. */
export const certificatePath = (id: string): string => `/SimpleNotificationService-${id}.pem`;

/** The key a certificate's address names; undefined for any other path. */
export const certificateOf = (path: string): string | undefined => /^\/SimpleNotificationService-([0-9a-f]{32})\.pem$/.exec(path)?.[1];

/** What is signed of a message: its fields that it has, in the order of their names' bytes, each name and each value on a line. */
export const stringToSign = (fields: Readonly<Record<string, string | undefined>>): string =>
  Object.entries(fields)
    .filter((field): field is [string, string] => field[1] !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, value]) => `${name}\n${value}\n`)
    .join('');

const signed = promisify<string, Buffer, KeyObject, Buffer>(sign);

/** A message's signature, as SNS signs one: made off the main thread, as RSA takes most of a millisecond. */
export async function signatureOf(fields: Readonly<Record<string, string | undefined>>, version: SignatureVersion, { privateKey, certificateUrl }: SigningKey): Promise<Signature> {
  const signature = await signed(HASHES[version], Buffer.from(stringToSign(fields)), privateKey);
  return { SignatureVersion: version, Signature: signature.toString('base64'), SigningCertURL: certificateUrl };
}
