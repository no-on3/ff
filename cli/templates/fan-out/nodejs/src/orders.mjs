// What {{name}}'s two functions share: a batch of their queue's orders, ten at most a call, as SQS's event gives them
// to Lambda, on FF as on AWS. The topic's subscription delivers each as it was published, so a message's body is the
// order. One that can't be done is named in the answer's batchItemFailures: the queue keeps it for another try and
// deletes the others, as ReportBatchItemFailures in template.yaml asks, and after three tries it goes to the queue of
// failed orders. An order may come twice, as a queue's messages may: what `work` does should bear it.

/** `work` done for each of the batch's orders, what it answers, or why it failed, a line of the log. */
export async function each(event, work) {
  const failed = [];
  for (const record of event.Records) {
    let name = null;
    try {
      const order = JSON.parse(record.body);
      if (typeof order !== 'object' || order === null) throw new Error('The message is no order');
      name = order.order ?? null;
      console.log(JSON.stringify({ order: name, done: await work(order) }));
    } catch (error) {
      const tries = Number(record.attributes?.ApproximateReceiveCount ?? 1);
      console.log(JSON.stringify({ order: name, failed: error.message, tries }));
      failed.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures: failed };
}
