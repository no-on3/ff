/** The payload each request SQS bills carries: 64 KB. */
export const REQUEST_PAYLOAD_BYTES = 65_536;

/** A request as SQS bills it: each 64 KB of the messages it carries a request, one at least (a SendMessageBatch of 256 KB is 4). */
export const billedRequests = (payloadBytes: number): number => Math.max(1, Math.ceil(payloadBytes / REQUEST_PAYLOAD_BYTES));

/** What one request, or one of FF's deliveries, did to a customer's queue, as it counts. */
export interface QueueUse {
  queueId: string;
  accountId: string;
  queueName: string;
  /** Its requests as SQS bills them (billedRequests()); 0 for what isn't billed, such as FF's deletes after a function's batch. */
  requests: number;
  /** The size of each message kept, body and attributes. */
  sentSizes?: number[];
  /** Messages that repeated one a FIFO queue had, and weren't kept. */
  repeated?: number;
  received?: number;
  deleted?: number;
  /** 1 for a receive that answered no message. */
  emptyReceives?: number;
}
