#!/usr/bin/env node
// What the order test's traffic saw, with what its function saw of the first queue, judged queue by queue: one JSON
// document, the counts of what happened, `broken`, how many faults of each kind, and the first of each.
//   node report.mjs <history.json> [<the function's pods' output> <its queue's visibility timeout in seconds>]
import { readFileSync } from 'node:fs';
import { judge, throughTopic } from './judge.mjs';

const [historyFile, outputFile, visibility] = process.argv.slice(2);
const { topic, sent, queues, counts } = JSON.parse(readFileSync(historyFile, 'utf8'));
const calls = outputFile
  ? readFileSync(outputFile, 'utf8').split('\n').flatMap((line) => (line.includes('order {') ? [JSON.parse(line.slice(line.indexOf('order {') + 'order '.length))] : []))
  : [];
for (const { start, end, messages } of calls) {
  // FF received the batch before it called the function: when, a message received for the first time says.
  const asked = messages.find(({ count }) => count === 1)?.first;
  queues[0].received.push({
    by: 'the function', asked, answered: start, visibility: Number(visibility) * 1000,
    messages: messages.map(({ handled, ...message }) => ({ ...message, ...(handled ? { deleteAsked: end } : {}) })),
  });
}
const found = queues.flatMap(({ received, dead }) => judge(topic ? throughTopic({ sent, received, dead }) : { sent, received, dead }));
const faults = Map.groupBy(found, ({ kind }) => kind);
console.log(JSON.stringify({
  ...counts, function_batches: calls.length, dead_letters: queues.reduce((sum, { dead }) => sum + dead.length, 0),
  broken: Object.fromEntries([...faults].map(([kind, all]) => [kind, all.length])),
  first: Object.fromEntries([...faults].map(([kind, all]) => [kind, all[0].detail])),
}));
