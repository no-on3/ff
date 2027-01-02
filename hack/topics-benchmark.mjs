#!/usr/bin/env node
// How many messages a second FF's topics take, and how long one is on its way to each subscriber, through their endpoint
// as a customer's code reaches it (lib/aws-request.mjs and lib/benchmark.mjs, beside which it runs).
// One JSON line for each measure: `publish` and `publish-batch`, requests and messages a second on each number of
// connections; `arrival`, from the moment before a publish to the moment a reader already waiting has the message, in
// each of its queues, and in the last of them; `start`, with --function, to the first line of its handler.
//   AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… node hack/topics-benchmark.mjs --sns https://sns.example.com
//     --sqs https://sqs.example.com --account <12 digits> [--region tn-tunis-1] [--measures publish,publish-batch,arrival]
//     [--subscriptions 1,10,100] [--connections 1,16] [--seconds 8] [--times 50] [--fifo] [--groups 1000] [--body 256]
//     [--function <its ARN> --answers <a queue's name>]
// The function is lib/benchmark-function.mjs, whose ANSWERS_URL is that queue's: run this on the function's own machine,
// whose clock both read. It makes its topics and queues, named ff-benchmark-…, and deletes them at the end; the plan of
// the key's account must allow as many, and the rate: a refusal for going too fast is counted apart, as `throttled`.
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { snsClient, sqsClient } from './lib/aws-request.mjs';
import { load, must, spread } from './lib/benchmark.mjs';

const { values: options } = parseArgs({
  options: {
    sns: { type: 'string' }, sqs: { type: 'string' }, account: { type: 'string' }, region: { type: 'string', default: 'tn-tunis-1' },
    measures: { type: 'string', default: 'publish,publish-batch,arrival' }, subscriptions: { type: 'string', default: '1,10,100' },
    connections: { type: 'string', default: '1,16' }, seconds: { type: 'string', default: '8' }, times: { type: 'string', default: '50' },
    fifo: { type: 'boolean', default: false }, groups: { type: 'string', default: '1000' }, body: { type: 'string', default: '256' },
    function: { type: 'string' }, answers: { type: 'string' },
  },
});
const { AWS_ACCESS_KEY_ID: key, AWS_SECRET_ACCESS_KEY: secret } = process.env;
if (!options.sns || !options.sqs || !options.account || !key || !secret || Boolean(options.function) !== Boolean(options.answers)) {
  console.error('needs --sns, --sqs, --account, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, and --function with --answers');
  process.exit(2);
}
const { region } = options;
const topics = snsClient({ endpoint: options.sns, key, secret, region });
const queues = sqsClient({ endpoint: options.sqs, key, secret, region });
const sns = must(topics.ask);
const sqs = must(queues.ask);
const numbers = (list) => list.split(',').map(Number);
const type = options.fifo ? 'fifo' : 'standard';
const fifo = options.fifo ? { Attributes: { FifoQueue: 'true' } } : {};
const text = 'x'.repeat(Number(options.body));

let sent = 0;
const message = (body = text) => ({ Message: body, ...(options.fifo ? { MessageGroupId: `g${Math.floor(Math.random() * Number(options.groups))}`, MessageDeduplicationId: `${process.pid}-${(sent += 1)}` } : {}) });

/** A topic with so many queues subscribed, each getting its messages raw, while `use` runs; then all deleted. */
async function withTopic(subscriptions, use) {
  const name = (what) => `ff-benchmark-${what}-${suffix}${options.fifo ? '.fifo' : ''}`;
  const suffix = randomBytes(4).toString('hex');
  // SNS's form writes an attribute as an entry, SQS's JSON as a field.
  const { TopicArn } = await sns('CreateTopic', { Name: name('topic'), ...(options.fifo ? { 'Attributes.entry.1.key': 'FifoTopic', 'Attributes.entry.1.value': 'true' } : {}) });
  const urls = [];
  try {
    for (let n = 0; n < subscriptions; n += 1) {
      urls.push((await sqs('CreateQueue', { QueueName: name(n), ...fifo })).QueueUrl);
      await sns('Subscribe', { TopicArn, Protocol: 'sqs', Endpoint: `arn:aws:sqs:${region}:${options.account}:${name(n)}`, 'Attributes.entry.1.key': 'RawMessageDelivery', 'Attributes.entry.1.value': 'true' });
    }
    await use(TopicArn, urls);
  } finally {
    const left = (what) => (error) => console.error(`left behind: ${what} (${error.message})`);
    await sns('DeleteTopic', { TopicArn }).catch(left(TopicArn));
    await Promise.all(urls.map((QueueUrl) => sqs('DeleteQueue', { QueueUrl }).catch(left(QueueUrl))));
  }
}

/** The one message of a queue, once it is there, deleted. */
async function next(QueueUrl) {
  for (;;) {
    const { Messages: [got] = [] } = await sqs('ReceiveMessage', { QueueUrl, MaxNumberOfMessages: 1, WaitTimeSeconds: 20 });
    if (!got) continue;
    const at = performance.now();
    await sqs('DeleteMessage', { QueueUrl, ReceiptHandle: got.ReceiptHandle });
    return { at, body: got.Body };
  }
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const TURNS = {
  async publish(ask, TopicArn) {
    await ask('Publish', { TopicArn, ...message() });
    return 1;
  },
  async 'publish-batch'(ask, TopicArn) {
    await ask('PublishBatch', { TopicArn, PublishBatchRequestEntries: Array.from({ length: 10 }, (_, Id) => ({ Id, ...message() })) });
    return 10;
  },
};

async function arrival(TopicArn, urls) {
  const each = [];
  const last = [];
  for (let n = 0; n < Number(options.times); n += 1) {
    const readers = urls.map(next);
    await pause(200); // every reader's request is waiting by then
    const from = performance.now();
    const [arrived] = await Promise.all([Promise.all(readers), sns('Publish', { TopicArn, ...message() })]);
    const took = arrived.map(({ at }) => at - from);
    each.push(...took);
    last.push(Math.max(...took));
  }
  const { p50_ms: last_p50_ms, p99_ms: last_p99_ms } = spread(last);
  return { publishes: last.length, ...spread(each), last_p50_ms, last_p99_ms };
}

/** From a publish to the first line of the function's handler, which sends its clock's time to the answers' queue. */
async function start() {
  const { QueueUrl } = await sqs('GetQueueUrl', { QueueName: options.answers });
  const { TopicArn } = await sns('CreateTopic', { Name: `ff-benchmark-start-${randomBytes(4).toString('hex')}` });
  const times = [];
  try {
    await sns('Subscribe', { TopicArn, Protocol: 'lambda', Endpoint: options.function });
    for (let n = 0; n <= Number(options.times); n += 1) {
      const answer = next(QueueUrl);
      await pause(200);
      const from = Date.now();
      await sns('Publish', { TopicArn, Message: 'start' });
      const started = Number((await answer).body) - from;
      if (n > 0) times.push(started); // the first finds no instance: a cold start, which has figures of its own
    }
  } finally {
    await sns('DeleteTopic', { TopicArn }).catch((error) => console.error(`left behind: ${TopicArn} (${error.message})`));
  }
  return { publishes: times.length, ...spread(times) };
}

for (const measure of options.measures.split(',')) {
  if (measure !== 'arrival' && !TURNS[measure]) throw new Error(`no measure ${measure}: arrival, ${Object.keys(TURNS).join(', ')}`);
  for (const subscriptions of numbers(options.subscriptions)) {
    await withTopic(subscriptions, async (TopicArn, urls) => {
      const say = (figures) => console.log(JSON.stringify({ measure, type, subscriptions, at: new Date().toISOString(), ...figures }));
      if (measure === 'arrival') return say(await arrival(TopicArn, urls));
      for (const connections of numbers(options.connections)) {
        say({ connections, ...(await load({ client: topics.ask, connections, seconds: Number(options.seconds), turn: (ask) => TURNS[measure](ask, TopicArn) })) });
      }
    });
  }
}
if (options.function) console.log(JSON.stringify({ measure: 'start', at: new Date().toISOString(), ...(await start()) }));
topics.close();
queues.close();
