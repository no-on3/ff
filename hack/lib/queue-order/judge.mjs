// Whether a FIFO queue kept its order, judged from what its clients saw: a history of every message sent, of every
// batch received and what became of it, and of what the dead-letter queue held at the end. Nothing here talks to FF,
// so that made-up histories, good and broken, test it (judge.test.mjs).
//
// Every time is the client's, in milliseconds, all from one machine's clock. When FF acted between a request and its
// answer isn't known, so only what is certain counts: a batch is held from its answer until its delete is asked, or
// until its visibility timeout has passed since it was asked for, whichever is first. A fault can be missed so; none
// is invented.
//
// history:
//   sent      { key, group, sender, n, id, number }: each message kept; `number` its sequence number, `n` its place
//             among its sender's. A repeat's answer is an entry too, of the same key.
//   received  { by, asked, answered, visibility, messages: [{ key, id, number, group, count, deleteAsked?, deleted? }] }:
//             each batch; `deleteAsked` when its delete was first asked, `deleted` when it was answered as done. A
//             batch whose receive time isn't known has no `asked`, and proves no hold.
//   dead      { key, group, number }: the dead-letter queue's messages, with the numbers it gave them
const byNumber = (a, b) => (BigInt(a.number) < BigInt(b.number) ? -1 : 1);
/**
 * What a queue gave of a topic's messages, as a history whose numbers are the topic's. The queue gives each copy an ID
 * and a number of its own, so a message is known by its key: the first copy seen is the topic's message, and another,
 * with another ID or number, stays what it is, which is a fault. So the queue's order is held against the topic's.
 */
export function throughTopic({ sent, received, dead }) {
  const published = new Map(sent.map((message) => [message.key, message]));
  const copies = new Map();
  const asPublished = (taken) => {
    const message = published.get(taken.key);
    if (!copies.has(taken.key)) copies.set(taken.key, taken);
    const copy = copies.get(taken.key);
    return message && copy.id === taken.id && copy.number === taken.number ? { ...taken, id: message.id, number: message.number } : taken;
  };
  return { sent, dead, received: received.map((batch) => ({ ...batch, messages: batch.messages.map(asPublished) })) };
}

/** More than the clock's own grain: two things this close are taken as at once. */
const GRAIN_MS = 2;

/** What broke, as { kind, detail }; empty when the order held. */
export function judge({ sent, received, dead }) {
  const broken = [];
  const say = (kind, detail) => broken.push({ kind, detail });

  // One message for each key, whatever was repeated.
  const messages = new Map();
  for (const one of sent) {
    const first = messages.get(one.key);
    if (!first) messages.set(one.key, { ...one, goneFrom: Infinity, deletedAt: Infinity, seen: false });
    else if (first.id !== one.id || first.number !== one.number) {
      say('repeat kept', `${one.key} sent again was answered ${one.id} ${one.number}, not ${first.id} ${first.number}`);
    }
  }

  // When each could first have left the queue, and when it had for certain.
  const lastSeen = new Map();
  for (const batch of received) {
    for (const taken of batch.messages) {
      const message = messages.get(taken.key);
      if (!message) {
        say('unknown message', `${batch.by} received ${taken.key}, which nobody sent`);
        continue;
      }
      if (message.id !== taken.id || message.number !== taken.number) {
        say('repeat delivered', `${taken.key} came as ${taken.id} ${taken.number}, kept as ${message.id} ${message.number}`);
      }
      message.seen = true;
      message.goneFrom = Math.min(message.goneFrom, taken.deleteAsked ?? Infinity);
      message.deletedAt = Math.min(message.deletedAt, taken.deleted ?? Infinity);
      lastSeen.set(taken.key, Math.max(lastSeen.get(taken.key) ?? 0, batch.answered));
    }
  }
  for (const { key } of dead) {
    const message = messages.get(key);
    if (!message) say('unknown message', `the dead-letter queue holds ${key}, which nobody sent`);
    else {
      message.seen = true;
      message.goneFrom = Math.min(message.goneFrom, lastSeen.get(key) ?? 0);
    }
  }

  // Each sender's messages are in its order, a group at a time.
  const groups = new Map();
  for (const message of messages.values()) groups.set(message.group, [...(groups.get(message.group) ?? []), message]);
  for (const [group, all] of groups) {
    all.sort(byNumber);
    const last = new Map();
    for (const { sender, n, number } of all) {
      if ((last.get(sender) ?? -1) >= n) say('sent out of order', `${group}: ${sender}'s message ${n} has the number ${number}, after its ${last.get(sender)}'s`);
      last.set(sender, n);
    }
  }

  // Each batch, a group at a time: in order, none passed over, none that was deleted, and nobody else's meanwhile.
  const holds = new Map();
  for (const batch of received) {
    for (const [group, taken] of Map.groupBy(batch.messages.filter(({ key }) => messages.has(key)), (message) => message.group)) {
      const who = `${batch.by} at ${batch.answered}`;
      if (taken.some((message, at) => at > 0 && BigInt(message.number) <= BigInt(taken[at - 1].number))) {
        say('received out of order', `${group}: ${who} received ${taken.map(({ number }) => number).join(', ')}`);
      }
      const last = taken.reduce((highest, { number }) => (BigInt(number) > highest ? BigInt(number) : highest), 0n);
      const keys = new Set(taken.map(({ key }) => key));
      for (const message of groups.get(group)) {
        if (BigInt(message.number) >= last) break;
        if (!keys.has(message.key) && message.goneFrom > batch.answered + GRAIN_MS) {
          say('passed over', `${group}: ${who} received ${last} while ${message.number} was still in the queue`);
        }
      }
      if (batch.asked === undefined) continue;
      for (const { key } of taken) {
        if (messages.get(key).deletedAt + GRAIN_MS < batch.asked) say('came back', `${group}: ${who} received ${key}, deleted at ${messages.get(key).deletedAt}`);
      }
      const until = Math.max(...taken.map(({ deleteAsked }) => Math.min(deleteAsked ?? Infinity, batch.asked + batch.visibility)));
      if (until > batch.answered) holds.set(group, [...(holds.get(group) ?? []), { who, from: batch.answered, until }]);
    }
  }
  for (const [group, all] of holds) {
    all.sort((a, b) => a.from - b.from);
    let longest;
    for (const hold of all) {
      if (longest && hold.from + GRAIN_MS < longest.until) say('held by two', `${group}: ${hold.who}, while ${longest.who} held it until ${longest.until}`);
      if (!longest || hold.until > longest.until) longest = hold;
    }
  }

  // None lost, and the dead letters in the order they were sent.
  for (const message of messages.values()) {
    if (!message.seen || message.goneFrom === Infinity) say('lost', `${message.group}: ${message.key} was ${message.seen ? 'received, never deleted, and is in neither queue' : 'never delivered'}`);
  }
  for (const [group, letters] of Map.groupBy(dead.filter(({ key }) => messages.has(key)), (letter) => letter.group)) {
    const numbers = letters.toSorted(byNumber).map(({ key }) => BigInt(messages.get(key).number));
    if (numbers.some((number, at) => at > 0 && number <= numbers[at - 1])) say('dead letters out of order', `${group}: ${numbers.join(', ')}`);
  }
  return broken;
}
