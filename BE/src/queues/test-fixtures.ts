// The queues' stand-ins for tests (not part of the build: tsconfig.build.json excludes test-fixtures.ts).
import { QueueEvents } from './queue-events';

/** The readers of no backend: for a test where no one waits for a message. */
export const noReaders = (): QueueEvents => ({ messageCame: () => undefined, callKept: () => undefined }) as unknown as QueueEvents;
