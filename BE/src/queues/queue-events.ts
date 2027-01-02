import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { setTimeout as pause } from 'node:timers/promises';
import { DataSource, QueryRunner } from 'typeorm';
import { describeError } from '../common/describe-error';

/** The channel that tells every backend, with the queue's ID, that a message came to a customer's queue. */
export const QUEUE_CHANNEL = 'ff_queue';
/** The channel that tells every backend that a function's asynchronous call was kept. */
export const ASYNC_CHANNEL = 'ff_async';
/** The channel that tells every backend that a message waits to be posted to an address subscribed to a topic. */
export const DELIVERY_CHANNEL = 'ff_delivery';
const RETRY_MS = 5_000;
/** Between two tellings: what is written meanwhile is told together, so that a busy queue costs one statement and not one a message. */
const TELL_EVERY_MS = 5;

interface Notification {
  channel: string;
  payload?: string;
}

/** The part of the pg client that LISTEN needs. */
interface ListeningClient {
  on(event: 'notification', listener: (message: Notification) => void): unknown;
  removeListener(event: 'notification', listener: (message: Notification) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  query(sql: string): Promise<unknown>;
}

/**
 * Every message written to a queue, or moved to it, told to every backend,
 * this one included, through PostgreSQL: who wrote it says so once the write
 * has committed, and one connection NOTIFYs the channel, what was written
 * meanwhile together. Never in the writing transaction: PostgreSQL commits
 * those that NOTIFY one at a time, for the whole database. A long poll waits
 * for its queue's news, and the workers for asynchronous calls and for
 * topics' addresses for theirs, rather than asking the database again and
 * again. A lost connection is opened again; what
 * was missed meanwhile, or never told by a backend that stopped just after it
 * wrote, the waits' own deadlines and the worker's own looks cover.
 */
@Injectable()
export class QueueEvents implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(QueueEvents.name);
  private readonly subscribers = new Set<(queueId: string) => void>();
  private readonly asyncSubscribers = new Set<() => void>();
  private readonly deliverySubscribers = new Set<() => void>();
  /** What is to be told: by channel, each queue once however many messages came. */
  private readonly news = new Map<string, Set<string>>();
  private telling?: Promise<void>;
  private listening?: { runner: QueryRunner; client: ListeningClient; onNotification: (message: Notification) => void };
  private retry?: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly dataSource: DataSource) {}

  /** A message came to the customer's queue: to be said once its write has committed (afterCommit). */
  messageCame(queueId: string): void {
    this.tell(QUEUE_CHANNEL, queueId);
  }

  /** An asynchronous call was kept: to be said once its write has committed (afterCommit). */
  callKept(): void {
    this.tell(ASYNC_CHANNEL, '');
  }

  /** A message waits for an address subscribed to a topic: to be said once its write has committed (afterCommit). */
  deliveryKept(): void {
    this.tell(DELIVERY_CHANNEL, '');
  }

  /** Calls `subscriber` with each customer's queue a message comes to; answers how to stop. */
  subscribe(subscriber: (queueId: string) => void): () => void {
    this.subscribers.add(subscriber);
    return () => void this.subscribers.delete(subscriber);
  }

  /** Calls `subscriber` as each asynchronous call of a function is kept; answers how to stop. */
  onAsyncCall(subscriber: () => void): () => void {
    this.asyncSubscribers.add(subscriber);
    return () => void this.asyncSubscribers.delete(subscriber);
  }

  /** Calls `subscriber` as messages come to wait for the addresses subscribed to topics; answers how to stop. */
  onDelivery(subscriber: () => void): () => void {
    this.deliverySubscribers.add(subscriber);
    return () => void this.deliverySubscribers.delete(subscriber);
  }

  /** Waits until a message comes to the queue, or `ms` pass, or `signal` aborts. */
  wait(queueId: string, ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        stop();
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      const stop = this.subscribe((id) => id === queueId && done());
      signal?.addEventListener('abort', done);
    });
  }

  onModuleInit(): Promise<void> {
    return this.listen();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.retry);
    await this.telling;
    const listening = this.listening;
    this.listening = undefined;
    if (!listening) return;
    // The connection goes back to the pool: it must not listen, or tell this listener, any more.
    await listening.client.query('UNLISTEN *').catch(() => undefined);
    listening.client.removeListener('notification', listening.onNotification);
    await listening.runner.release().catch(() => undefined);
  }

  private tell(channel: string, payload: string): void {
    const payloads = this.news.get(channel);
    if (payloads) payloads.add(payload);
    else this.news.set(channel, new Set([payload]));
    this.telling ??= this.tellAll().finally(() => (this.telling = undefined));
  }

  /** Tells what there is, then, a little later, what came since, until there is nothing left. One that can't be told is said: its readers look by themselves. */
  private async tellAll(): Promise<void> {
    while (this.news.size > 0) {
      const news = [...this.news].flatMap(([channel, payloads]) => [...payloads].map((payload) => ({ channel, payload })));
      this.news.clear();
      await this.dataSource
        .query('SELECT pg_notify(n."channel", n."payload") FROM unnest($1::text[], $2::text[]) AS n("channel", "payload")', [
          news.map(({ channel }) => channel),
          news.map(({ payload }) => payload),
        ])
        .catch((error: unknown) => this.logger.error(`Could not tell the queues' readers of new messages, which they find at their next look: ${describeError(error)}`));
      await pause(TELL_EVERY_MS);
    }
  }

  private async listen(): Promise<void> {
    if (this.stopped) return;
    const runner = this.dataSource.createQueryRunner();
    try {
      const client = (await runner.connect()) as ListeningClient;
      const onNotification = (message: Notification) => {
        if (message.channel === ASYNC_CHANNEL) {
          for (const subscriber of [...this.asyncSubscribers]) subscriber();
        } else if (message.channel === DELIVERY_CHANNEL) {
          for (const subscriber of [...this.deliverySubscribers]) subscriber();
        } else if (message.channel === QUEUE_CHANNEL && message.payload) {
          for (const subscriber of [...this.subscribers]) subscriber(message.payload);
        }
      };
      client.on('notification', onNotification);
      client.on('error', (error) => this.lost(runner, error));
      await client.query(`LISTEN ${QUEUE_CHANNEL}`);
      await client.query(`LISTEN ${ASYNC_CHANNEL}`);
      await client.query(`LISTEN ${DELIVERY_CHANNEL}`);
      this.listening = { runner, client, onNotification };
    } catch (error) {
      this.lost(runner, error);
    }
  }

  /** TypeORM gives a broken connection back to the pool to be closed; this opens another. */
  private lost(runner: QueryRunner, error: unknown): void {
    if (this.listening?.runner === runner) this.listening = undefined;
    void runner.release().catch(() => undefined);
    if (this.stopped) return;
    this.logger.error(`Not listening to the queues: ${describeError(error)}. Again in ${RETRY_MS / 1000} s`);
    this.retry = setTimeout(() => void this.listen(), RETRY_MS);
  }
}
