#!/usr/bin/env node
// How many requests a second FF's queues carry, through their endpoint as a customer's code reaches it: HTTPS, AWS's
// signature, one request at a time on each connection, Node.js's standard library only so that the client costs little.
// One JSON line for each measure and number of connections: requests and messages a second, and the time of a request.
//   AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… node hack/queues-benchmark.mjs --endpoint https://sqs.example.com
//     [--region tn-tunis-1] [--measures send,send-batch,cycle,cycle-batch,idle-receive] [--connections 1,16,64] [--seconds 8]
//     [--fifo] [--groups 1000] [--body 256] [--queues 1]
// It makes its queues, named ff-benchmark-…, and deletes them at the end, with what is left in them. The plan of the
// key's account must allow the rate: a refusal for going too fast is counted apart, as `throttled`.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { Agent, request as httpRequest } from 'node:http';
import { Agent as TlsAgent, request as httpsRequest } from 'node:https';
import { parseArgs } from 'node:util';

const { values: options } = parseArgs({
  options: {
    endpoint: { type: 'string' }, region: { type: 'string', default: 'tn-tunis-1' }, measures: { type: 'string', default: 'send,send-batch,cycle,cycle-batch' },
    connections: { type: 'string', default: '1,16,64' }, seconds: { type: 'string', default: '8' }, fifo: { type: 'boolean', default: false },
    groups: { type: 'string', default: '1000' }, body: { type: 'string', default: '256' }, queues: { type: 'string', default: '1' },
  },
});
const { AWS_ACCESS_KEY_ID: key, AWS_SECRET_ACCESS_KEY: secret } = process.env;
if (!options.endpoint || !key || !secret) {
  console.error('needs --endpoint, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY');
  process.exit(2);
}
const endpoint = new URL(options.endpoint);
const secure = endpoint.protocol === 'https:';
const agent = new (secure ? TlsAgent : Agent)({ keepAlive: true, maxSockets: Infinity });
const send = secure ? httpsRequest : httpRequest;
const seconds = Number(options.seconds);
const body = 'x'.repeat(Number(options.body));

const hmac = (with_, data) => createHmac('sha256', with_).update(data).digest();
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const signingKeys = new Map();
function signingKey(day) {
  if (!signingKeys.has(day)) signingKeys.set(day, hmac(hmac(hmac(hmac(`AWS4${secret}`, day), options.region), 'sqs'), 'aws4_request'));
  return signingKeys.get(day);
}

/** One request to SQS, signed: its answer's status and document. */
function sqs(operation, input) {
  const payload = JSON.stringify(input);
  const date = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
  const target = `AmazonSQS.${operation}`;
  const signed = 'content-type;host;x-amz-date;x-amz-target';
  const canonical = `POST\n/\n\ncontent-type:application/x-amz-json-1.0\nhost:${endpoint.host}\nx-amz-date:${date}\nx-amz-target:${target}\n\n${signed}\n${sha256(payload)}`;
  const scope = `${date.slice(0, 8)}/${options.region}/sqs/aws4_request`;
  const signature = createHmac('sha256', signingKey(date.slice(0, 8))).update(`AWS4-HMAC-SHA256\n${date}\n${scope}\n${sha256(canonical)}`).digest('hex');
  return new Promise((resolve, reject) => {
    const request = send(endpoint, {
      method: 'POST', agent, timeout: 30_000,
      headers: {
        'content-type': 'application/x-amz-json-1.0', 'x-amz-date': date, 'x-amz-target': target, 'content-length': Buffer.byteLength(payload),
        authorization: `AWS4-HMAC-SHA256 Credential=${key}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
      },
    }, (response) => {
      let text = '';
      response.setEncoding('utf8').on('data', (chunk) => (text += chunk)).on('end', () => {
        let document;
        try {
          document = JSON.parse(text || '{}');
        } catch {
          document = { message: text.slice(0, 200) };
        }
        resolve({ status: response.statusCode, document });
      });
    });
    request.on('timeout', () => request.destroy(new Error('no answer in 30 s'))).on('error', reject).end(payload);
  });
}
/** The same, for what must succeed: a queue made, or deleted. */
async function must(operation, input) {
  const { status, document } = await sqs(operation, input);
  if (status !== 200) throw new Error(`${operation}: ${status} ${document.__type ?? ''} ${document.message ?? ''}`);
  return document;
}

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

async function measure(name, connections) {
  const suffix = `${randomBytes(4).toString('hex')}${options.fifo ? '.fifo' : ''}`;
  const urls = await Promise.all(Array.from({ length: Number(options.queues) }, async (_, n) =>
    (await must('CreateQueue', { QueueName: `ff-benchmark-${n}-${suffix}`, ...(options.fifo ? { Attributes: { FifoQueue: 'true' } } : {}) })).QueueUrl));
  const times = [];
  const refusals = {};
  let messages = 0;
  let emptyReceives = 0;
  let throttled = 0;
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const until = started + seconds * 1000;
  try {
    await Promise.all(Array.from({ length: connections }, async (_, n) => {
      const ask = async (operation, input) => {
        const from = performance.now();
        const { status, document } = await sqs(operation, input);
        if (status === 200) {
          times.push(performance.now() - from);
          if (operation === 'ReceiveMessage' && !document.Messages) emptyReceives += 1;
        } else if (/Throttl/.test(document.__type ?? '')) throttled += 1;
        else refusals[`${status} ${document.__type ?? document.message}`] = (refusals[`${status} ${document.__type ?? document.message}`] ?? 0) + 1;
        return document;
      };
      while (performance.now() < until) {
        try {
          // Added once it is known: `messages += await …` would read the sum before the wait, and lose the others'.
          const carried = await MEASURES[name](ask, urls[n % urls.length]);
          messages += carried;
        } catch (error) {
          refusals[error.code ?? error.message] = (refusals[error.code ?? error.message] ?? 0) + 1;
        }
      }
    }));
  } finally {
    await Promise.all(urls.map((QueueUrl) => must('DeleteQueue', { QueueUrl }).catch((error) => console.error(`left behind: ${QueueUrl} (${error.message})`))));
  }
  const took = (performance.now() - started) / 1000;
  times.sort((a, b) => a - b);
  const at = (share) => Number((times[Math.min(times.length - 1, Math.floor(times.length * share))] ?? 0).toFixed(1));
  console.log(JSON.stringify({
    measure: name, type: options.fifo ? 'fifo' : 'standard', connections, queues: urls.length, at: startedAt, requests_per_second: Math.round(times.length / took), messages_per_second: Math.round(messages / took),
    p50_ms: at(0.5), p99_ms: at(0.99), empty_receives: emptyReceives, throttled, refusals,
  }));
}

for (const name of options.measures.split(',')) {
  if (!MEASURES[name]) throw new Error(`no measure ${name}: ${Object.keys(MEASURES).join(', ')}`);
  for (const connections of options.connections.split(',').map(Number)) await measure(name, connections);
}
agent.destroy();
