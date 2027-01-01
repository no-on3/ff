import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { QueueEvents } from './queue-events';

describe("QueueEvents: telling the queues' readers (L1)", () => {
  let told: Array<Array<[string, string]>>;
  let answer: () => Promise<void>;
  let events: QueueEvents;

  beforeEach(() => {
    told = [];
    answer = async () => undefined;
    events = new QueueEvents({
      query: async (_sql: string, [channels, payloads]: [string[], string[]]) => {
        told.push(channels.map((channel, index) => [channel, payloads[index]]));
        await answer();
      },
    } as unknown as DataSource);
  });
  afterEach(() => jest.restoreAllMocks());

  it('tells the first at once, and together what came while it did, each queue once', async () => {
    let tellFirst = () => {};
    answer = () => new Promise((resolve) => (tellFirst = resolve));
    events.messageCame('orders');
    events.messageCame('orders');
    events.messageCame('mail');
    events.callKept();
    events.callKept();
    events.messageCame('mail');
    answer = async () => undefined;
    tellFirst();
    await events.onModuleDestroy(); // waits for what is being told

    expect(told).toEqual([
      [['ff_queue', 'orders']],
      [
        ['ff_queue', 'orders'],
        ['ff_queue', 'mail'],
        ['ff_async', ''],
      ],
    ]);
  });

  it('says what it could not tell, and tells the next', async () => {
    const said = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    answer = async () => Promise.reject(new Error('the connection was cut'));
    events.messageCame('orders');
    await new Promise((resolve) => setImmediate(resolve));
    answer = async () => undefined;
    events.messageCame('mail');
    await events.onModuleDestroy();

    expect(told).toEqual([[['ff_queue', 'orders']], [['ff_queue', 'mail']]]);
    expect(said.mock.calls).toEqual([["Could not tell the queues' readers of new messages, which they find at their next look: the connection was cut"]]);
  });
});
