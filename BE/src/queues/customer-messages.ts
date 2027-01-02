import { TRACE_ATTRIBUTE } from '../functions/trace';
import { MessageAttribute } from './sqs-messages';

/** What a customer's message keeps beside its body: its attributes as sent, its system attributes, and who sent it. */
export interface MessageMeta {
  messageAttributes?: Record<string, MessageAttribute>;
  systemAttributes?: Record<string, MessageAttribute>;
  senderId?: string;
}

/** A message to send: its ID, its body, its group if any and what it keeps, its size, and how long it waits before it can be received. */
export interface Outgoing {
  messageId: string;
  body: string;
  /** A FIFO queue's message always has both: its group, and what a repeat of it is known by. */
  messageGroupId?: string;
  deduplicationId?: string;
  meta: MessageMeta;
  sizeBytes: number;
  delaySeconds: number;
}

/** What a send answers of a message: in a FIFO queue, those of the first one sent with its deduplication ID when it repeats it. */
export interface Sent {
  messageId: string;
  /** A FIFO queue's number for it, which grows within its group. */
  sequenceNumber?: string;
  /** Whether it repeats one sent within the last five minutes, and so was not kept. */
  repeated: boolean;
}

/** A message received: as it was sent, with its receive count in this queue, which its receipt handle names. */
export interface Received {
  id: string;
  messageId: string;
  body: string;
  messageGroupId?: string;
  /** In a FIFO queue alone, as its sequence number. */
  deduplicationId?: string;
  sequenceNumber?: string;
  meta: MessageMeta;
  sentAt: Date;
  receiveCount: number;
  firstReceivedAt: Date;
  /** In a dead-letter queue, the queue it came from, and its receives before it came. */
  deadLetterOf?: { sourceQueueArn: string; receives: number };
  /** Its body and attributes, as SQS sizes a message. */
  sizeBytes: number;
}

/** A message's system attributes, as a receive answers them and a function's record has them, by SQS's names. */
export function systemAttributesOf(message: Received): Record<string, string> {
  const trace = message.meta.systemAttributes?.[TRACE_ATTRIBUTE]?.StringValue;
  return {
    ApproximateReceiveCount: String(message.receiveCount + (message.deadLetterOf?.receives ?? 0)),
    SentTimestamp: String(message.sentAt.getTime()),
    SenderId: message.meta.senderId ?? '',
    ApproximateFirstReceiveTimestamp: String(message.firstReceivedAt.getTime()),
    ...(message.messageGroupId ? { MessageGroupId: message.messageGroupId } : {}),
    ...(message.deduplicationId ? { MessageDeduplicationId: message.deduplicationId } : {}),
    ...(message.sequenceNumber ? { SequenceNumber: message.sequenceNumber } : {}),
    ...(message.deadLetterOf ? { DeadLetterQueueSourceArn: message.deadLetterOf.sourceQueueArn } : {}),
    ...(trace ? { [TRACE_ATTRIBUTE]: trace } : {}),
  };
}

/** The columns of queue_messages, as `m`, that receivedOf() reads. */
export const RECEIVED_COLUMNS = `m."id", m."message_id", m."body", m."message_group_id", m."deduplication_id", m."sequence_number", m."attributes", m."sent_at",
  m."receive_count", m."first_received_at", m."size_bytes", m."source_queue_arn", m."earlier_receives"`;

/** Those columns, as a receive returns them. */
export interface ReceivedRow {
  id: string;
  message_id: string;
  body: string;
  message_group_id: string | null;
  deduplication_id: string | null;
  sequence_number: string | null;
  attributes: MessageMeta | null;
  sent_at: Date;
  receive_count: number;
  first_received_at: Date;
  size_bytes: number;
  source_queue_arn: string | null;
  earlier_receives: number;
}

/** A message's sequence number as SQS writes one: twenty digits whatever its value, so that two compare as text as they do as numbers. */
export const sequenceNumberText = (number: string): string => `1${number.padStart(19, '0')}`;

export function receivedOf(row: ReceivedRow): Received {
  return {
    id: row.id,
    messageId: row.message_id,
    body: row.body,
    ...(row.message_group_id === null ? {} : { messageGroupId: row.message_group_id }),
    ...(row.deduplication_id === null ? {} : { deduplicationId: row.deduplication_id }),
    ...(row.sequence_number === null ? {} : { sequenceNumber: sequenceNumberText(row.sequence_number) }),
    meta: row.attributes ?? {},
    sentAt: row.sent_at,
    receiveCount: row.receive_count,
    firstReceivedAt: row.first_received_at,
    ...(row.source_queue_arn === null ? {} : { deadLetterOf: { sourceQueueArn: row.source_queue_arn, receives: row.earlier_receives } }),
    sizeBytes: row.size_bytes,
  };
}

/** What one look at a queue's first messages gave: those received, and, by their rows, those it met that its redrive policy allows no more receives of. */
export interface Taken {
  received: Received[];
  spent: string[];
}

/** A receive's rows, in order: each message it looked at, its columns empty when it was spent, and so left as it is. */
export function takenOf(rows: Array<ReceivedRow | { id: string; message_id: null }>): Taken {
  return {
    received: rows.filter((row): row is ReceivedRow => row.message_id !== null).map(receivedOf),
    spent: rows.filter((row) => row.message_id === null).map(({ id }) => id),
  };
}
