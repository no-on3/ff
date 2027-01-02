// The function hack/topics-benchmark.mjs times from a publish to the first line of its handler: it sends the time it
// read there to a queue. Its environment: ANSWERS_URL, the queue's URL.
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';

const sqs = new SQSClient({});

export const handler = async () => {
  const started = Date.now();
  await sqs.send(new SendMessageCommand({ QueueUrl: process.env.ANSWERS_URL, MessageBody: String(started) }));
};
