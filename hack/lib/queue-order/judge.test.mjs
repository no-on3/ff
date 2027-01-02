// The judge of a queue's order, on histories made by hand: a good one passes, with everything a real one holds, and
// each fault is found, by its name and alone.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judge, throughTopic } from './judge.mjs';

const number = (n) => `1${String(n).padStart(19, '0')}`;
/** A message of the group g, the n-th of its sender s, whose number is `at`. */
const sent = (n, at = n, more = {}) => ({ key: `s-${n}`, group: 'g', sender: 's', n, id: `id-${n}`, number: number(at), ...more });
/** The same message as a batch gives it; its delete asked and answered at the times given. */
const taken = (n, deleteAsked, deleted = deleteAsked && deleteAsked + 10, at = n) => ({ key: `s-${n}`, group: 'g', id: `id-${n}`, number: number(at), count: 1, deleteAsked, deleted });
const batch = (by, asked, answered, messages) => ({ by, asked, answered, visibility: 1000, messages });
const kinds = (history) => [...new Set(judge({ sent: [], received: [], dead: [], ...history }).map(({ kind }) => kind))];

test('a good history: a batch deleted, one left for its timeout and received again, a repeat, a dead letter', () => {
  const history = {
    sent: [1, 2, 3, 4, 5].map((n) => sent(n)).concat(sent(2)),
    received: [
      batch('one', 0, 10, [taken(1, 50), taken(2, 50)]),
      batch('two', 60, 70, [taken(3), taken(4)]), // it stops here
      batch('one', 1065, 1075, [taken(3), taken(4)]),
      batch('two', 2070, 2080, [taken(4, 2100), taken(5, 2100)]), // the third is in the dead-letter queue by now
    ],
    dead: [{ key: 's-3', group: 'g', number: number(90) }],
  };
  assert.deepEqual(judge(history), []);
});

test('two groups at once, and a group received the moment its batch before is deleted, are no fault', () => {
  const other = { ...sent(9), key: 't-9', group: 'h', sender: 't' };
  assert.deepEqual(kinds({
    sent: [sent(1), sent(2), other],
    received: [
      batch('one', 0, 10, [taken(1, 50)]),
      batch('two', 20, 30, [{ ...taken(9, 90), key: 't-9', group: 'h' }]),
      // Asked before the delete and answered after it: FF may have acted in that order.
      batch('two', 40, 55, [taken(2, 90)]),
    ],
  }), []);
});

test('a batch whose receive time is not known proves no hold, but must follow the order', () => {
  const unknown = batch('a function', undefined, 20, [taken(1, 60)]);
  assert.deepEqual(kinds({ sent: [sent(1)], received: [batch('one', 0, 10, [taken(1)]), unknown] }), []);
  assert.deepEqual(kinds({ sent: [sent(1), sent(2)], received: [batch('a function', undefined, 20, [taken(2, 60)]), batch('one', 70, 80, [taken(1, 90)])] }), ['passed over']);
});

test('each fault is found', () => {
  const two = [sent(1), sent(2)];
  const faults = {
    'held by two': { sent: two, received: [batch('one', 0, 10, [taken(1, 200)]), batch('two', 5, 20, [taken(1), taken(2)]), batch('two', 1100, 1110, [taken(2, 1120)])] },
    'passed over': { sent: two, received: [batch('one', 0, 10, [taken(2, 20)]), batch('one', 30, 40, [taken(1, 50)])] },
    'received out of order': { sent: two, received: [batch('one', 0, 10, [taken(2, 20), taken(1, 20)])] },
    'came back': { sent: two, received: [batch('one', 0, 10, [taken(1, 20)]), batch('two', 40, 50, [taken(1, 60), taken(2, 60)])] },
    'sent out of order': { sent: [sent(1, 2), sent(2, 1)], received: [batch('one', 0, 10, [taken(2, 20, 30, 1), taken(1, 20, 30, 2)])] },
    'repeat kept': { sent: [sent(1), sent(1, 2, { id: 'another' })], received: [batch('one', 0, 10, [taken(1, 20)])] },
    'repeat delivered': { sent: [sent(1)], received: [batch('one', 0, 10, [taken(1, 20), { ...taken(1, 20, 30, 2), id: 'another' }])] },
    'unknown message': { sent: [sent(1)], received: [batch('one', 0, 10, [taken(1, 20), taken(7, 20)])] },
    'dead letters out of order': {
      sent: two, received: [batch('one', 0, 10, [taken(1), taken(2)])],
      dead: [{ key: 's-2', group: 'g', number: number(90) }, { key: 's-1', group: 'g', number: number(91) }],
    },
  };
  for (const [kind, history] of Object.entries(faults)) assert.deepEqual(kinds(history), [kind], kind);
});

test('a message never delivered, and one received and never deleted, are lost', () => {
  const faults = judge({ sent: [sent(1), sent(2)], received: [batch('one', 0, 10, [taken(1)])], dead: [] });
  assert.deepEqual(faults.map(({ kind }) => kind), ['lost', 'lost']);
  assert.match(faults[0].detail, /s-1 was received, never deleted/);
  assert.match(faults[1].detail, /s-2 was never delivered/);
});

test('what was held is counted from the request, so a timeout that has just passed is no fault', () => {
  const received = (asked, answered) => [batch('one', 0, 300, [taken(1)]), batch('two', asked, answered, [taken(1, 1500)])];
  assert.deepEqual(kinds({ sent: [sent(1)], received: received(990, 1001) }), []);
  assert.deepEqual(kinds({ sent: [sent(1)], received: received(900, 950) }), ['held by two']);
});

test("a topic's queue is held against the topic's order, its copies' IDs and numbers its own", () => {
  /** The copy of the n-th message a queue keeps, under a number of its own. */
  const copy = (n, at, deleteAsked) => ({ ...taken(n, deleteAsked, undefined, 1000 + at), id: `copy-${n}` });
  const through = (received) => kinds(throughTopic({ sent: [sent(1), sent(2), sent(3)], received, dead: [] }));

  assert.deepEqual(through([batch('one', 0, 10, [copy(1, 1, 50), copy(2, 2, 50)]), batch('two', 60, 70, [copy(3, 3, 90)])]), []);
  // The queue put the second before the first: in order by its own numbers, and not by the topic's.
  assert.deepEqual(through([batch('one', 0, 10, [copy(2, 1, 50), copy(1, 2, 50)]), batch('two', 60, 70, [copy(3, 3, 90)])]), ['received out of order']);
  assert.deepEqual(through([batch('one', 0, 10, [copy(2, 1, 50)]), batch('two', 60, 70, [copy(1, 2, 90), copy(3, 3, 90)])]), ['passed over']);
  // A message published once, and kept twice.
  assert.deepEqual(through([batch('one', 0, 10, [copy(1, 1, 50), copy(2, 2, 50), copy(3, 3, 50), { ...copy(3, 4, 50), id: 'again' }])]), ['repeat delivered']);
});
