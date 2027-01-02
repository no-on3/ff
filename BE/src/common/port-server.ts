import { Logger, OnModuleDestroy } from '@nestjs/common';
import { IncomingMessage, Server, ServerResponse, createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { closeHttp, listenHttp } from './http-server';

/**
 * A server of FF's on a port of its own, beside the API's: an endpoint AWS's
 * tools reach, functions' addresses, buckets' sites. main.ts starts each one
 * once the API listens; a stop takes no more requests, and waits for those
 * under way.
 */
export abstract class PortServer implements OnModuleDestroy {
  protected readonly logger = new Logger(this.constructor.name);
  private server?: Server;
  /** Once the server stops, an answer may close its connection: a client kept alive then doesn't hold the stop up. */
  protected stopping = false;

  /** Starts answering on the port. Port 0 takes any free one, as the tests do. */
  async listen(port: number, host?: string): Promise<AddressInfo> {
    const server = this.create();
    const address = await listenHttp(server, port, host);
    this.server = server;
    return address;
  }

  /** Stops taking requests, and waits for those under way. */
  async onModuleDestroy(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.stopping = true;
    if (server) await closeHttp(server);
  }

  /** The HTTP server, before it listens: every request to serve(). */
  protected create(): Server {
    return createServer((request, response) => void this.serve(request, response));
  }

  /** Answers one request; never throws, as nothing would catch it. */
  protected abstract serve(request: IncomingMessage, response: ServerResponse): Promise<void>;
}
