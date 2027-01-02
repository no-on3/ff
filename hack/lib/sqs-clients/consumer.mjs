#!/usr/bin/env node
// sqs-consumer, which many Node.js apps read their queues with, on a FIFO queue of FF's, with its defaults but for a
// batch of ten and what fails given back at once: each group's messages handled in order, though the first batch fails.
// One JSON line a check, {client, want, got, what}, for hack/e2e.sh.
//   MODULES=<folder with node_modules> ENDPOINT=http://localhost:<port> KEY=… SECRET=… node consumer.mjs
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(`${process.env.MODULES}/`);
const { SQSClient, CreateQueueCommand, SendMessageBatchCommand, GetQueueAttributesCommand, DeleteQueueCommand } = require('@aws-sdk/client-sqs');
const { Consumer } = await import(pathToFileURL(require.resolve('sqs-consumer')));
const { ENDPOINT, KEY, SECRET } = process.env;
const sqs = new SQSClient({ endpoint: ENDPOINT, region: 'tn-tunis-1', credentials: { accessKeyId: KEY, secretAccessKey: SECRET } });
const say = (what, actual, wanted) => {
  const ok = JSON.stringify(actual) === JSON.stringify(wanted);
  console.log(JSON.stringify({ client: 'sqs-consumer', want: 'ok', got: ok ? 'ok' : 'refused', what, detail: ok ? '' : `got ${JSON.stringify(actual)}, not ${JSON.stringify(wanted)}`.slice(0, 200) }));
};

const { QueueUrl } = await sqs.send(new CreateQueueCommand({ QueueName: 'e2e-sqs-consumer.fifo', Attributes: { FifoQueue: 'true', ContentBasedDeduplication: 'true' } }));
const groups = ['shop-1', 'shop-2'];
const numbers = [1, 2, 3, 4, 5, 6];
await sqs.send(new SendMessageBatchCommand({ QueueUrl, Entries: numbers.slice(0, 5).flatMap((n) => groups.map((group) => ({ Id: `${group}-${n}`, MessageGroupId: group, MessageBody: `${group} ${n}` }))) }));
await sqs.send(new SendMessageBatchCommand({ QueueUrl, Entries: groups.map((group) => ({ Id: group, MessageGroupId: group, MessageBody: `${group} 6` })) }));

const handled = [];
let batches = 0;
const consumer = Consumer.create({
  queueUrl: QueueUrl, sqs, batchSize: 10, terminateVisibilityTimeout: true, suppressFifoWarning: true, waitTimeSeconds: 1,
  handleMessageBatch: async (messages) => {
    batches += 1;
    if (batches === 1) throw new Error('the first batch fails');
    handled.push(...messages.map(({ Body }) => Body));
    return messages;
  },
});
const errors = [];
consumer.on('error', (error) => errors.push(error.message));
consumer.start();
for (let waited = 0; waited < 300 && handled.length < 12; waited += 1) await new Promise((resolve) => setTimeout(resolve, 100));
const stopped = new Promise((resolve) => consumer.once('stopped', resolve));
consumer.stop();
await stopped;
for (const group of groups) say(`${group}'s six messages handled in the order they were sent, though the first batch failed`, handled.filter((body) => body.startsWith(group)), numbers.map((n) => `${group} ${n}`));
const { Attributes } = await sqs.send(new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ['All'] }));
// The library tells of the batch that failed as of any other error: that one alone, and none of FF's.
say('the queue is empty after, and the library met no error but that batch\'s', [Attributes.ApproximateNumberOfMessages, Attributes.ApproximateNumberOfMessagesNotVisible, ...errors], ['0', '0', 'Unexpected message batch handler failure: the first batch fails']);
await sqs.send(new DeleteQueueCommand({ QueueUrl }));
