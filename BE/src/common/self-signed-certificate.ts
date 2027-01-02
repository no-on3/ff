import { KeyObject, createPublicKey, randomBytes, sign } from 'node:crypto';

/** A value of ASN.1 as DER writes it: its tag, its content's length, its content. */
function der(tag: number, ...contents: Buffer[]): Buffer {
  const content = Buffer.concat(contents);
  const bytes: number[] = [];
  for (let left = content.length; left > 0; left = Math.floor(left / 256)) bytes.unshift(left % 256);
  const length = content.length < 0x80 ? [content.length] : [0x80 + bytes.length, ...bytes];
  return Buffer.concat([Buffer.from([tag, ...length]), content]);
}

const sequence = (...contents: Buffer[]) => der(0x30, ...contents);
const identifier = (hex: string) => der(0x06, Buffer.from(hex, 'hex'));

const COMMON_NAME = identifier('550403');
const SHA256_WITH_RSA = sequence(identifier('2a864886f70d01010b'), der(0x05));
const KEY_USAGE = identifier('551d0f');
const BASIC_CONSTRAINTS = identifier('551d13');
const CRITICAL = der(0x01, Buffer.from([0xff]));
/** Its key signs, and does nothing else: the first bit of KeyUsage. */
const SIGNS_ONLY = der(0x03, Buffer.from([7, 0x80]));

/** A bit string of whole bytes. */
const bits = (content: Buffer) => der(0x03, Buffer.from([0]), content);

/** A time as a certificate writes one: two digits for a year before 2050, four from then on. */
function time(at: Date): Buffer {
  const text = `${at.toISOString().replace(/\.\d{3}Z$|[-:T]/g, '')}Z`;
  return at.getUTCFullYear() < 2050 ? der(0x17, Buffer.from(text.slice(2))) : der(0x18, Buffer.from(text));
}

/**
 * An X.509 certificate, PEM, that says whose an RSA key is, signed with that
 * key itself: for what checks a signature with the key a certificate at a
 * known address holds, as Amazon SNS's messages are checked, and asks no
 * authority who made it. Node.js reads certificates and makes none.
 */
export function selfSignedCertificate(privateKey: KeyObject, name: string, from: Date, to: Date): string {
  const named = sequence(der(0x31, sequence(COMMON_NAME, der(0x0c, Buffer.from(name)))));
  const serial = randomBytes(16);
  // Positive, and always of the same length.
  serial[0] = (serial[0] & 0x7f) | 0x40;
  const content = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    SHA256_WITH_RSA,
    named,
    sequence(time(from), time(to)),
    named,
    createPublicKey(privateKey).export({ type: 'spki', format: 'der' }),
    der(0xa3, sequence(sequence(BASIC_CONSTRAINTS, CRITICAL, der(0x04, sequence())), sequence(KEY_USAGE, CRITICAL, der(0x04, SIGNS_ONLY)))),
  );
  const certificate = sequence(content, SHA256_WITH_RSA, bits(sign('sha256', content, privateKey)));
  const lines = certificate.toString('base64').match(/.{1,64}/g) as string[];
  return ['-----BEGIN CERTIFICATE-----', ...lines, '-----END CERTIFICATE-----', ''].join('\n');
}
