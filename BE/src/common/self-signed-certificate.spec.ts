/**
 * L1: a certificate FF signs with the key it is of: read back by Node.js's
 * own X.509 reader, and by OpenSSL, which reads what other languages' checks
 * of a signature read.
 */
import { execFileSync } from 'node:child_process';
import { X509Certificate, generateKeyPairSync } from 'node:crypto';
import { selfSignedCertificate } from './self-signed-certificate';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const FROM = new Date('2027-01-02T03:04:05.678Z');
const made = (to: Date, name = 'sns.example.com') => selfSignedCertificate(privateKey, name, FROM, to);

describe('a certificate signed with its own key (L1)', () => {
  it('says whose key it is and when it holds, and its signature is the key’s', () => {
    const certificate = new X509Certificate(made(new Date('2029-01-02T03:04:05Z')));

    expect([certificate.subject, certificate.issuer]).toEqual(['CN=sns.example.com', 'CN=sns.example.com']);
    expect([new Date(certificate.validFrom), new Date(certificate.validTo)]).toEqual([new Date('2027-01-02T03:04:05Z'), new Date('2029-01-02T03:04:05Z')]);
    expect(certificate.publicKey.equals(publicKey)).toBe(true);
    expect([certificate.checkPrivateKey(privateKey), certificate.verify(publicKey), certificate.ca]).toEqual([true, true, false]);
    expect(certificate.serialNumber).toMatch(/^[4-7][0-9A-F]{31}$/);
    expect(made(new Date('2029-01-02')).split('\n').every((line) => line.length <= 64)).toBe(true);
  });

  it('holds past 2049, where a certificate writes its years with four digits, and has a name of any length', () => {
    const certificate = new X509Certificate(made(new Date('2050-06-07T08:09:10Z'), `sns.${'a'.repeat(300)}.example`));
    expect(new Date(certificate.validTo)).toEqual(new Date('2050-06-07T08:09:10Z'));
    expect(certificate.subject).toBe(`CN=sns.${'a'.repeat(300)}.example`);
  });

  it('is read and found good by OpenSSL, its key for signatures alone', () => {
    const input = made(new Date('2029-01-02T03:04:05Z'));
    const text = execFileSync('openssl', ['x509', '-noout', '-text'], { input, encoding: 'utf8' });
    expect(text).toMatch(/Version: 3/);
    expect(text).toMatch(/Key Usage: critical\s+Digital Signature\n/);
    expect(text).toMatch(/Basic Constraints: critical\s+CA:FALSE/);
    expect(execFileSync('openssl', ['x509', '-noout', '-pubkey'], { input, encoding: 'utf8' })).toBe(publicKey.export({ type: 'spki', format: 'pem' }));
  });
});
