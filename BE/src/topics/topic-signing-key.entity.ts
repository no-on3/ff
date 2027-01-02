import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';
import { Sealed } from '../encryption/envelope';

/**
 * A key FF signs its topics' messages with (ADR 0021), as SNS signs its own:
 * the newest is the one in use. An older one signs nothing more, and its
 * certificate stays served, as a message may be checked long after it was
 * sent.
 */
@Entity('topic_signing_keys')
export class TopicSigningKey {
  /** What its certificate's address names it by: 32 hexadecimal characters. */
  @PrimaryColumn({ type: 'char', length: 32 })
  id: string;

  /** The RSA private key, PKCS #8 PEM, sealed for this key's ID. */
  @Column({ type: 'jsonb' })
  privateKey: Sealed;

  /** Its certificate, PEM. */
  @Column({ type: 'text' })
  certificate: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
