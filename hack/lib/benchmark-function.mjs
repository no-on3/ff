// The function hack/topics-benchmark.mjs times from a publish to the first line of its handler: it sends the time it
// read there to a queue, signed as FF's functions' own AWS clients sign, with the key and the endpoint FF gives each.
// Its environment: ANSWERS_URL, the queue's URL. Deployed with aws-request.mjs beside it: no AWS SDK, which the runtime hasn't.
import { sqsClient } from './aws-request.mjs';

const { AWS_ENDPOINT_URL_SQS: endpoint, AWS_ACCESS_KEY_ID: key, AWS_SECRET_ACCESS_KEY: secret, AWS_REGION: region } = process.env;
const { ask } = sqsClient({ endpoint, key, secret, region });

export const handler = async () => {
  const started = Date.now();
  const { status, document } = await ask('SendMessage', { QueueUrl: process.env.ANSWERS_URL, MessageBody: String(started) });
  if (status !== 200) throw new Error(`${status} ${JSON.stringify(document)}`);
};
