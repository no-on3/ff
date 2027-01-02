import { randomUUID } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import { describeError } from './describe-error';
import { PortServer } from './port-server';

/** An answer: its status, its headers beside those every answer has, its content type among them, and its body. */
export interface DoorAnswer {
  status: number;
  headers: Record<string, string>;
  body: string | Buffer;
}

/** A request under way: its ID, which its answer carries, and the signal that it is over: its client gone, or the server stopping. */
export interface UnderWay {
  id: string;
  signal: AbortSignal;
}

/**
 * An endpoint that answers AWS's SDKs and CLI as one of AWS's services does,
 * with only the endpoint changed: what each of them does the same way. A
 * request gets an ID, x-amzn-RequestId; an error the service doesn't know is
 * logged and answered as the service's own failure; a request waiting for
 * something is told when its client goes, or the server stops. What the
 * service says and how it says it is each endpoint's own.
 */
export abstract class AwsFrontDoor extends PortServer {
  /** A request, as the log names one that failed: "An SQS request". */
  protected abstract readonly requestName: string;
  private readonly underWay = new Set<AbortController>();

  /** The answer to a request the service does what it asks. */
  protected abstract answer(request: IncomingMessage, underWay: UnderWay): Promise<DoorAnswer>;

  /** The answer to the request of that ID, refused in the service's words; null for an error the service doesn't know. */
  protected abstract refusal(error: unknown, id: string, request: IncomingMessage): DoorAnswer | null;

  /** The answer to the request of that ID, which failed for no fault of its own. */
  protected abstract failure(id: string, request: IncomingMessage): DoorAnswer;

  /** Stops taking requests, ends those that wait for something, and waits for the rest. */
  async onModuleDestroy(): Promise<void> {
    const stopped = super.onModuleDestroy();
    for (const request of this.underWay) request.abort();
    await stopped;
  }

  protected async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const id = randomUUID();
    const over = new AbortController();
    this.underWay.add(over);
    response.on('close', () => over.abort());
    try {
      this.reply(request, response, id, await this.answer(request, { id, signal: over.signal }));
    } catch (error) {
      const refusal = this.refusal(error, id, request);
      if (!refusal) this.logger.error(`${this.requestName} failed (request ${id}): ${describeError(error)}`, error instanceof Error ? error.stack : undefined);
      this.reply(request, response, id, refusal ?? this.failure(id, request));
    } finally {
      this.underWay.delete(over);
    }
  }

  /** Sends an answer, unless the client went; a body not read is not waited for. */
  private reply(request: IncomingMessage, response: ServerResponse, id: string, { status, headers, body }: DoorAnswer): void {
    if (response.headersSent || response.destroyed) return;
    response.writeHead(status, {
      'content-length': Buffer.byteLength(body),
      'x-amzn-requestid': id,
      ...(request.complete && !this.stopping ? {} : { connection: 'close' }),
      ...headers,
    });
    response.end(body);
  }
}
