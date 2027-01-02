// A function reading the order test's FIFO queue, as an app's would: each group's messages in order, a poisoned one and
// those after it left for later by its partial answer, and one call in twenty failing whole. Each call says what it had
// and when, on a line of its output: the test reads its pods', which keep it whatever becomes of the backend.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const handler = async (event) => {
  const start = Date.now();
  await sleep(Math.random() * 100);
  const failing = Math.random() < 0.05;
  const stopped = new Set();
  const messages = (event.Records ?? []).map(({ messageId, body, attributes }) => {
    const { key, poison } = JSON.parse(body);
    const group = attributes.MessageGroupId;
    if (poison) stopped.add(group);
    return {
      key, id: messageId, number: attributes.SequenceNumber, group, count: Number(attributes.ApproximateReceiveCount),
      first: Number(attributes.ApproximateFirstReceiveTimestamp), handled: !failing && !stopped.has(group),
    };
  });
  if (messages.length > 0) console.log(`order ${JSON.stringify({ start, end: Date.now(), messages })}`);
  if (failing) throw new Error('one call in twenty');
  return { batchItemFailures: messages.filter(({ handled }) => !handled).map(({ id }) => ({ itemIdentifier: id })) };
};
