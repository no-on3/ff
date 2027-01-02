#!/usr/bin/env node
// A topic through FF's edge, with AWS's SDK for JavaScript v3, as a customer reaches the SNS endpoint from outside: TLS
// checked with the test's authority, the endpoint's hosts taken to this machine. A message is published to a queue
// subscribed to the topic, and AWS's own library finds its signature good with the certificate that the edge serves, at
// the address the message names. Both are deleted after. One JSON object on stdout, for hack/e2e-platform.sh.
//   MODULES=<folder with node_modules> ENDPOINT=https://sns.ff.test:<port> SQS_ENDPOINT=https://sqs.ff.test:<port> CA=<root.crt> \
//   ACCOUNT=<12 digits> KEY=… SECRET=… node through-edge.mjs
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(`${process.env.MODULES}/`);
const https = require('node:https');
const sns = require('@aws-sdk/client-sns');
const sqs = require('@aws-sdk/client-sqs');
const { MessageValidator } = require('@aws-sdk/lib-sns');
const { NodeHttpHandler } = require('@smithy/node-http-handler');
const { ENDPOINT, SQS_ENDPOINT, CA, ACCOUNT, KEY, SECRET } = process.env;
const region = 'tn-tunis-1';
// Every name to this machine, where the cluster's edge answers on the port.
const lookup = (_hostname, options, callback) => (options.all ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4));
const agent = new https.Agent({ ca: readFileSync(CA), lookup });
const settings = { region, credentials: { accessKeyId: KEY, secretAccessKey: SECRET }, requestHandler: new NodeHttpHandler({ httpsAgent: agent }), maxAttempts: 1 };
const topics = new sns.SNSClient({ ...settings, endpoint: ENDPOINT });
const queues = new sqs.SQSClient({ ...settings, endpoint: SQS_ENDPOINT });
// The library gets the certificate itself: through the same agent.
const { get } = https;
https.get = (url, done) => get(url, { agent }, done);

const { TopicArn } = await topics.send(new sns.CreateTopicCommand({ Name: 'e2e-platform-told' }));
const { QueueUrl } = await queues.send(new sqs.CreateQueueCommand({ QueueName: 'e2e-platform-told' }));
await topics.send(new sns.SubscribeCommand({ TopicArn, Protocol: 'sqs', Endpoint: `arn:aws:sqs:${region}:${ACCOUNT}:e2e-platform-told` }));
await topics.send(new sns.PublishCommand({ TopicArn, Message: 'published through the edge' }));
const { Messages = [] } = await queues.send(new sqs.ReceiveMessageCommand({ QueueUrl, WaitTimeSeconds: 5 }));
const told = JSON.parse(Messages[0]?.Body ?? '{}');
const { host } = new URL(ENDPOINT);
const signature = await new MessageValidator({ hostPattern: new RegExp(`^${host.replaceAll('.', '\\.')}$`) }).validate(told).then(
  () => 'good',
  (error) => `${error.name}: ${error.message}`,
);
await topics.send(new sns.DeleteTopicCommand({ TopicArn }));
await queues.send(new sqs.DeleteQueueCommand({ QueueUrl }));
console.log(JSON.stringify({ topic: TopicArn, message: told.Message, certificate: new URL(told.SigningCertURL ?? ENDPOINT).origin, signature }));
