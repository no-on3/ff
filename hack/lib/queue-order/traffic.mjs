#!/usr/bin/env node
// The order test's traffic (hack/e2e-order.sh): several senders into the groups of one FIFO queue, and several
// consumers, as careless as real ones. Senders repeat one send in ten, the two at once, through two front doors.
// Consumers stop between a receive and its delete, have a connection cut in the middle of a receive, delete a batch
// one message at a time, and never delete a poisoned message, which goes to the dead-letter queue. Every request is
// asked again until one front door answers it, as an SDK does. Once the senders have ended and the queue is empty, it
// reads the dead-letter queue and writes what everyone saw, the history judge.mjs reads, in the file named.
//   ENDPOINTS=http://localhost:<port>[,…] ACCOUNT=<12 digits> QUEUE=<name>.fifo DEAD=<name>.fifo KEY=… SECRET=… \
//   [SENDING_SECONDS=60] [SENDERS=4] [CONSUMERS=6] [GROUPS=8] node traffic.mjs <history.json>
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { sqsClient } from '../sqs-request.mjs';

const { ENDPOINTS, ACCOUNT, QUEUE, DEAD, KEY, SECRET } = process.env;
const number = (name, byDefault) => Number(process.env[name] ?? byDefault);
const SENDING_MS = number('SENDING_SECONDS', 60) * 1000;
/** What a consumer asks: shorter than the queue's own, so that what one leaves comes back soon. */
const VISIBILITY = 2;
/** How long a request is asked again, and how long the queue may take to empty once the senders have ended. */
const PATIENCE_MS = 60_000;
const DRAIN_MS = 180_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const chance = (share) => Math.random() < share;
const doors = ENDPOINTS.split(',').map((endpoint) => ({ ...sqsClient({ endpoint, key: KEY, secret: SECRET, region: 'tn-tunis-1', timeout: 10_000 }), endpoint }));
const aDoor = () => doors[Math.floor(Math.random() * doors.length)];

const history = { sent: [], received: [], dead: [] };
const counts = { sent: 0, repeats: 0, batches: 0, empty: 0, stopped: 0, cut: 0, asked_again: 0, asked_again_for: {}, deletes_too_late: 0 };

/** One request, asked again of a front door after the other while FF is away, throttles or fails: its document. */
async function ask(operation, queue, input, door = aDoor()) {
  const until = Date.now() + PATIENCE_MS;
  for (;;) {
    let said;
    let why;
    try {
      const { status, document } = await door.ask(operation, { QueueUrl: `${door.endpoint}/${ACCOUNT}/${queue}`, ...input });
      if (status === 200) return document;
      said = `${status} ${document.__type ?? ''} ${document.message ?? ''}`;
      why = String(status);
      if (status < 500 && !/Throttl/.test(said)) throw Object.assign(new Error(`${operation}: ${said}`), { refused: true });
    } catch (error) {
      if (error.refused) throw error;
      said = error.message;
      why = error.code ?? 'no answer';
    }
    if (Date.now() > until) throw new Error(`${operation}: no answer in ${PATIENCE_MS / 1000} s, the last: ${said}`);
    counts.asked_again += 1;
    counts.asked_again_for[why] = (counts.asked_again_for[why] ?? 0) + 1;
    await sleep(50 + Math.random() * 150);
    door = doors[(doors.indexOf(door) + 1) % doors.length];
  }
}

const sendingUntil = Date.now() + SENDING_MS;
async function sender(name) {
  for (let n = 0; Date.now() < sendingUntil; ) {
    const messages = Array.from({ length: 1 + Math.floor(Math.random() * 3) }, () => ({ key: `${name}-${n}`, sender: name, n: n++, group: `g${Math.floor(Math.random() * number('GROUPS', 8))}` }));
    const Entries = messages.map(({ key, group }, Id) => ({ Id: String(Id), MessageGroupId: group, MessageDeduplicationId: key, MessageBody: JSON.stringify({ key, poison: chance(0.003) }) }));
    const sending = async (door) => {
      const { Successful = [], Failed = [] } = await ask('SendMessageBatch', QUEUE, { Entries }, door);
      if (Failed.length > 0) throw new Error(`SendMessageBatch refused ${JSON.stringify(Failed)}`);
      for (const { Id, MessageId, SequenceNumber } of Successful) history.sent.push({ ...messages[Id], id: MessageId, number: SequenceNumber });
    };
    const repeated = chance(0.1);
    await Promise.all([sending(doors[0]), ...(repeated ? [sending(doors.at(-1))] : [])]);
    counts.sent += messages.length;
    counts.repeats += repeated ? messages.length : 0;
    await sleep(Math.random() * 120);
  }
}

let emptied = false;
async function consumer(name) {
  while (!emptied) {
    const input = { MaxNumberOfMessages: 10, VisibilityTimeout: VISIBILITY, WaitTimeSeconds: 1, AttributeNames: ['All'], ReceiveRequestAttemptId: randomUUID() };
    // Counted from the first time it is asked: an attempt asked again may give what the first one took, hidden since.
    const asked = Date.now();
    if (chance(0.04)) {
      counts.cut += 1;
      const door = aDoor();
      await door.ask('ReceiveMessage', { QueueUrl: `${door.endpoint}/${ACCOUNT}/${QUEUE}`, ...input }, { signal: AbortSignal.timeout(Math.ceil(Math.random() * 25)) }).catch(() => undefined);
      // Half ask again under the same attempt; what the others' took, if anything, comes back after its timeout.
      if (chance(0.5)) continue;
    }
    const { Messages = [] } = await ask('ReceiveMessage', QUEUE, input);
    const answered = Date.now();
    if (Messages.length === 0) {
      counts.empty += 1;
      continue;
    }
    counts.batches += 1;
    const messages = Messages.map(({ MessageId, Body, Attributes, ReceiptHandle }) => ({
      ...JSON.parse(Body), id: MessageId, number: Attributes.SequenceNumber, group: Attributes.MessageGroupId, count: Number(Attributes.ApproximateReceiveCount), receipt: ReceiptHandle,
    }));
    history.received.push({ by: name, asked, answered, visibility: VISIBILITY * 1000, messages });
    if (chance(0.05)) {
      counts.stopped += 1;
      continue;
    }
    await sleep(Math.random() * 60);
    const poisoned = new Set();
    const handled = messages.filter(({ group, poison }) => {
      if (poison) poisoned.add(group);
      return !poisoned.has(group);
    });
    const size = chance(0.3) ? 1 : 10;
    for (let from = 0; from < handled.length; from += size) await remove(handled.slice(from, from + size));
  }
}
/** Deletes what a consumer has handled, each message marked with when that was asked, and when it was done. */
async function remove(messages) {
  if (messages.length === 0) return;
  for (const message of messages) message.deleteAsked = Date.now();
  const { Successful = [], Failed = [] } = await ask('DeleteMessageBatch', QUEUE, { Entries: messages.map(({ receipt }, Id) => ({ Id: String(Id), ReceiptHandle: receipt })) });
  for (const { Id } of Successful) messages[Id].deleted = Date.now();
  counts.deletes_too_late += Failed.length;
}

/** Ends the consumers once the senders have ended and nothing is left, twice in a row, in the queue. */
async function untilEmpty() {
  const until = Date.now() + DRAIN_MS;
  for (let quiet = 0; quiet < 2; ) {
    await sleep(500);
    const { Attributes } = await ask('GetQueueAttributes', QUEUE, { AttributeNames: ['All'] });
    const left = ['', 'NotVisible', 'Delayed'].reduce((sum, which) => sum + Number(Attributes[`ApproximateNumberOfMessages${which}`]), 0);
    quiet = left === 0 ? quiet + 1 : 0;
    if (Date.now() > until) throw new Error(`the queue still holds ${left} messages ${DRAIN_MS / 1000} s after the last was sent`);
  }
}
async function readDeadLetters() {
  for (;;) {
    const { Messages = [] } = await ask('ReceiveMessage', DEAD, { MaxNumberOfMessages: 10, VisibilityTimeout: 60, WaitTimeSeconds: 1, AttributeNames: ['All'] });
    if (Messages.length === 0) return;
    for (const { Body, Attributes } of Messages) history.dead.push({ key: JSON.parse(Body).key, group: Attributes.MessageGroupId, number: Attributes.SequenceNumber });
    await ask('DeleteMessageBatch', DEAD, { Entries: Messages.map(({ ReceiptHandle }, Id) => ({ Id: String(Id), ReceiptHandle })) });
  }
}

const crew = (size, work, prefix) => Array.from({ length: size }, (_, at) => work(`${prefix}${at}`));
try {
  const consuming = Promise.all(crew(number('CONSUMERS', 6), consumer, 'consumer '));
  const sendingThenEmpty = Promise.all(crew(number('SENDERS', 4), sender, 's')).then(untilEmpty).finally(() => (emptied = true));
  await Promise.all([consuming, sendingThenEmpty]);
  await readDeadLetters();
} catch (error) {
  history.stopped = error.message;
} finally {
  for (const { close } of doors) close();
}
writeFileSync(process.argv[2], JSON.stringify({ ...history, counts }));
if (history.stopped) {
  console.error(history.stopped);
  process.exit(1);
}
