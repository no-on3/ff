// The queues' stand-ins for tests (not part of the build: tsconfig.build.json excludes test-fixtures.ts).
import { DataSource } from 'typeorm';
import { CustomerQueues } from './customer-queues';
import { FifoStore } from './fifo-store';
import { QueueEvents } from './queue-events';
import { Queue } from './queue.entity';

/** The readers of no backend: for a test where no one waits for a message. */
export const noReaders = (): QueueEvents => ({ messageCame: () => undefined, callKept: () => undefined, deliveryKept: () => undefined, onDelivery: () => () => undefined }) as unknown as QueueEvents;

/** Customers' queues over a test's database, FIFO ones among them. */
export const customerQueuesOf = (dataSource: DataSource, events: QueueEvents = noReaders()): CustomerQueues =>
  new CustomerQueues(dataSource, dataSource.getRepository(Queue), events, new FifoStore(dataSource, events));
