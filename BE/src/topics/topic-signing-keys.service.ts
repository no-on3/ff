import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createPrivateKey, generateKeyPair, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { DataSource, EntityManager, MoreThan } from 'typeorm';
import { describeError } from '../common/describe-error';
import { selfSignedCertificate } from '../common/self-signed-certificate';
import { EncryptionService } from '../encryption/encryption.service';
import { SigningKey, certificatePath } from './sns-signing';
import { TopicSigningKey } from './topic-signing-key.entity';

const DAY_MS = 86_400_000;

/** How long a key signs, before a new one does. */
const USED_MS = 365 * DAY_MS;

/** How long its certificate holds: another year, for the messages signed last and read late. */
const CERTIFIED_MS = 2 * USED_MS;

/** How long this backend signs with the key it read last before it looks for a newer one, which another may have made. */
const READ_AGAIN_MS = 10 * 60_000;

/** The private key a topic's messages are signed with, sealed for its ID. */
const sealedFor = (id: string): string => `sns-signing/${id}`;

const keyPair = promisify(generateKeyPair);

/**
 * The keys FF signs its topics' messages with (ADR 0021): one for the whole
 * platform, as SNS has one for a region, made at the first publish, kept
 * sealed, and replaced after a year. Each has a certificate of its own, at an
 * address of its own, which stays served.
 */
@Injectable()
export class TopicSigningKeys {
  private readonly logger = new Logger(TopicSigningKeys.name);
  private readonly base: string;
  private held?: { key: SigningKey; readAgainAt: number };
  private reading?: Promise<SigningKey>;
  /** The certificates served, which never change. */
  private readonly certificates = new Map<string, string>();

  constructor(
    private readonly dataSource: DataSource,
    private readonly encryption: EncryptionService,
    config: ConfigService,
  ) {
    this.base = config.getOrThrow<{ base: string }>('sns').base;
  }

  /** The key to sign with now: the one read last, while a newer one is looked for, so that only a backend's first publish waits for it. */
  async current(now = new Date()): Promise<SigningKey> {
    if (!this.held) return this.read(now);
    if (now.getTime() >= this.held.readAgainAt) {
      void this.read(now).catch((error: unknown) => this.logger.warn(`Could not look for a newer key to sign the topics' messages with, which the last one signs: ${describeError(error)}`));
    }
    return this.held.key;
  }

  /** The certificate of a key, by the ID its address names; null for none of FF's. */
  async certificate(id: string): Promise<string | null> {
    const known = this.certificates.get(id);
    if (known) return known;
    const row = await this.dataSource.getRepository(TopicSigningKey).findOne({ where: { id }, select: { id: true, certificate: true } });
    if (row) this.certificates.set(id, row.certificate);
    return row?.certificate ?? null;
  }

  private read(now: Date): Promise<SigningKey> {
    this.reading ??= this.newestOrMade(now)
      .then(({ id, privateKey }) => {
        const key = { privateKey: createPrivateKey(this.encryption.openJson<string>(privateKey, sealedFor(id))), certificateUrl: `${this.base}${certificatePath(id)}` };
        this.held = { key, readAgainAt: now.getTime() + READ_AGAIN_MS };
        return key;
      })
      .finally(() => (this.reading = undefined));
    return this.reading;
  }

  private async newestOrMade(now: Date): Promise<TopicSigningKey> {
    const newest = await this.newest(this.dataSource.manager, now);
    if (newest) return newest;
    const { privateKey } = await keyPair('rsa', { modulusLength: 2048 });
    const id = randomBytes(16).toString('hex');
    const made = {
      id,
      privateKey: this.encryption.sealJson(privateKey.export({ type: 'pkcs8', format: 'pem' }), sealedFor(id)),
      certificate: selfSignedCertificate(privateKey, new URL(this.base).hostname, now, new Date(now.getTime() + CERTIFIED_MS)),
      createdAt: now,
    };
    return this.dataSource.transaction(async (manager) => {
      await manager.query(`SELECT pg_advisory_xact_lock(hashtext('topic_signing_keys'))`);
      // Another backend's first publish may have made one meanwhile: one key signs for both.
      return (await this.newest(manager, now)) ?? manager.save(TopicSigningKey, manager.create(TopicSigningKey, made));
    });
  }

  /** The key made last, unless it has signed for its year. */
  private newest(manager: EntityManager, now: Date): Promise<TopicSigningKey | null> {
    return manager.findOne(TopicSigningKey, { where: { createdAt: MoreThan(new Date(now.getTime() - USED_MS)) }, order: { createdAt: 'DESC' } });
  }
}
