#!/usr/bin/env node
// How many requests a second FF's queues carry, through their endpoint as a customer's code reaches it: HTTPS, AWS's
// signature, one request at a time on each connection (lib/aws-request.mjs and lib/benchmark.mjs, beside which it runs).
// One JSON line for each measure and number of connections: requests and messages a second, and the time of a request.
//   AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… node hack/queues-benchmark.mjs --endpoint https://sqs.example.com
//     [--region tn-tunis-1] [--measures send,send-batch,cycle,cycle-batch,idle-receive] [--connections 1,16,64] [--seconds 8]
//     [--fifo] [--groups 1000] [--body 256] [--queues 1] [--backlog 0]
// With --fifo --backlog 1000000, each queue has so many messages of one group first, of which one is received and kept,
// so that the others wait behind it: the measures then run on the other groups.
// It makes its queues, named ff-benchmark-…, and deletes them at the end, with what is left in them. The plan of the
// key's account must allow the rate: a refusal for going too fast is counted apart, as `throttled`.
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { sqsClient } from './lib/aws-request.mjs';
import { load, must } from './lib/benchmark.mjs';

const { values: options } = parseArgs({
  options: {
    endpoint: { type: 'string' }, region: { type: 'string', default: 'tn-tunis-1' }, measures: { type: 'string', default: 'send,send-batch,cycle,cycle-batch' },
    connections: { type: 'string', default: '1,16,64' }, seconds: { type: 'string', default: '8' }, fifo: { type: 'boolean', default: false },
    groups: { type: 'string', default: '1000' }, body: { type: 'string', default: '256' }, queues: { type: 'string', default: '1' },
    backlog: { type: 'string', default: '0' },
  },
});
const { AWS_ACCESS_KEY_ID: key, AWS_SECRET_ACCESS_KEY: secret } = process.env;
if (!options.endpoint || !key || !secret) {
  console.error('needs --endpoint, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY');
  process.exit(2);
}
const { ask: client, close } = sqsClient({ endpoint: options.endpoint, key, secret, region: options.region });
const seconds = Number(options.seconds);
const body = 'x'.repeat(Number(options.body));

const sqs = must(client);

let sent = 0;
const entry = () => ({ MessageBody: body, ...(options.fifo ? { MessageGroupId: `g${Math.floor(Math.random() * Number(options.groups))}`, MessageDeduplicationId: `${process.pid}-${(sent += 1)}` } : {}) });
const entries = () => Array.from({ length: 10 }, (_, Id) => ({ Id: String(Id), ...entry() }));
const receiptsOf = (document) => (document.Messages ?? []).map(({ ReceiptHandle }, Id) => ({ Id: String(Id), ReceiptHandle }));

/** Each measure: one turn of a connection, through `ask`, which counts and times each request; the messages it carried. */
const MEASURES = {
  async send(ask, QueueUrl) {
    await ask('SendMessage', { QueueUrl, ...entry() });
    return 1;
  },
  async 'send-batch'(ask, QueueUrl) {
    await ask('SendMessageBatch', { QueueUrl, Entries: entries() });
    return 10;
  },
  async cycle(ask, QueueUrl) {
    await ask('SendMessage', { QueueUrl, ...entry() });
    const [receipt] = receiptsOf(await ask('ReceiveMessage', { QueueUrl, MaxNumberOfMessages: 1 }));
    if (!receipt) return 0;
    await ask('DeleteMessage', { QueueUrl, ReceiptHandle: receipt.ReceiptHandle });
    return 1;
  },
  async 'cycle-batch'(ask, QueueUrl) {
    await ask('SendMessageBatch', { QueueUrl, Entries: entries() });
    const receipts = receiptsOf(await ask('ReceiveMessage', { QueueUrl, MaxNumberOfMessages: 10 }));
    if (receipts.length === 0) return 0;
    await ask('DeleteMessageBatch', { QueueUrl, Entries: receipts });
    return receipts.length;
  },
  async 'idle-receive'(ask, QueueUrl) {
    await ask('ReceiveMessage', { QueueUrl, MaxNumberOfMessages: 10 });
    return 0;
  },
};

/** Messages of one group, then the group held by a receive that outlives the measure. */
async function pileUp(QueueUrl, count) {
  let left = count;
  await Promise.all(Array.from({ length: 16 }, async () => {
    while (left > 0) {
      const many = Math.min(10, left);
      left -= many;
      await sqs('SendMessageBatch', { QueueUrl, Entries: entries().slice(0, many).map((each) => ({ ...each, MessageGroupId: 'backlog' })) });
    }
  }));
  await sqs('ReceiveMessage', { QueueUrl, MaxNumberOfMessages: 1, VisibilityTimeout: 3600 });
}

async function measure(name, connections) {
  const suffix = `${randomBytes(4).toString('hex')}${options.fifo ? '.fifo' : ''}`;
  const urls = await Promise.all(Array.from({ length: Number(options.queues) }, async (_, n) =>
    (await sqs('CreateQueue', { QueueName: `ff-benchmark-${n}-${suffix}`, ...(options.fifo ? { Attributes: { FifoQueue: 'true' } } : {}) })).QueueUrl));
  let emptyReceives = 0;
  try {
    const backlog = Number(options.backlog);
    if (backlog > 0) for (const url of urls) await pileUp(url, backlog);
    const at = new Date().toISOString();
    const { refusals, throttled, ...figures } = await load({
      client, connections, seconds,
      turn: (ask, n) => MEASURES[name](ask, urls[n % urls.length]),
      answered: (operation, document) => (emptyReceives += operation === 'ReceiveMessage' && !document.Messages ? 1 : 0),
    });
    console.log(JSON.stringify({
      measure: name, type: options.fifo ? 'fifo' : 'standard', connections, queues: urls.length, ...(options.fifo ? { groups: Number(options.groups), backlog } : {}), at,
      ...figures, empty_receives: emptyReceives, throttled, refusals,
    }));
  } finally {
    await Promise.all(urls.map((QueueUrl) => sqs('DeleteQueue', { QueueUrl }).catch((error) => console.error(`left behind: ${QueueUrl} (${error.message})`))));
  }
}

for (const name of options.measures.split(',')) {
  if (!MEASURES[name]) throw new Error(`no measure ${name}: ${Object.keys(MEASURES).join(', ')}`);
  for (const connections of options.connections.split(',').map(Number)) await measure(name, connections);
}
close();
