// A function that reads a FIFO queue as AWS's guide says to, with Powertools' FIFO processor: it stops at the first
// message it can't handle, and names it and every one after it in its answer, so that each group's order holds.
import { SqsFifoPartialProcessor, processPartialResponseSync } from '@aws-lambda-powertools/batch';

const processor = new SqsFifoPartialProcessor();

/** A message that says so fails the first time it is received. */
const handle = (record) => {
  if (JSON.parse(record.body).fails && record.attributes.ApproximateReceiveCount === '1') throw new Error('not this time');
};

export const handler = async (event, context) => processPartialResponseSync(event, handle, processor, { context });
