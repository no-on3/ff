#!/usr/bin/env node
// AWS's two JavaScript libraries that check a topic's messages, sns-validator and @aws-sdk/lib-sns, against messages FF
// signed, each given FF's host as its one argument, as the guide says; then the link to unsubscribe, followed as a reader
// does. One JSON line per check, {client, want, got, what}, for hack/e2e.sh.
//   MODULES=<folder with node_modules> ENDPOINT=http://localhost:<SNS's port> SQS_ENDPOINT=http://localhost:<SQS's port> \
//   ACCOUNT=<12 digits> KEY=… SECRET=… node validators.mjs
import { createRequire } from 'node:module';

const require = createRequire(`${process.env.MODULES}/`);
const http = require('node:http');
const https = require('node:https');
const sns = require('@aws-sdk/client-sns');
const sqs = require('@aws-sdk/client-sqs');
const SnsValidator = require('sns-validator');
const { MessageValidator } = require('@aws-sdk/lib-sns');
const { ENDPOINT, SQS_ENDPOINT, ACCOUNT, KEY, SECRET } = process.env;
const region = 'tn-tunis-1';
const settings = { region, credentials: { accessKeyId: KEY, secretAccessKey: SECRET }, maxAttempts: 1 };
const topics = new sns.SNSClient({ ...settings, endpoint: ENDPOINT });
const queues = new sqs.SQSClient({ ...settings, endpoint: SQS_ENDPOINT });

// The suite's endpoint has no TLS, and both libraries take a certificate from an https:// address alone: here such an
// address is fetched without it. What they check is otherwise theirs.
https.get = (url, done) => http.get(String(url).replace(/^https:/, 'http:'), done);
const asServed = (message) => ({ ...message, SigningCertURL: message.SigningCertURL.replace(/^http:/, 'https:') });

const host = new RegExp(`^${new URL(ENDPOINT).host.replaceAll('.', '\\.')}$`);
const libraries = {
  'sns-validator': (message) => new Promise((resolve, reject) => new SnsValidator(host).validate(message, (error, valid) => (error ? reject(error) : resolve(valid)))),
  '@aws-sdk/lib-sns': (message) => new MessageValidator({ hostPattern: host }).validate(message),
};

async function check(client, what, run) {
  let got = 'ok';
  let detail = '';
  try {
    detail = String((await run()) ?? '');
  } catch (error) {
    got = 'refused';
    detail = `${error.name}: ${error.message}`;
  }
  console.log(JSON.stringify({ client, want: 'ok', got, what, detail: detail.slice(0, 200) }));
}
const expect = (actual, wanted) => {
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) throw new Error(`got ${JSON.stringify(actual)}, not ${JSON.stringify(wanted)}`);
  return JSON.stringify(actual);
};
const verdict = (library, message) => library(asServed(message)).then(() => 'good', (error) => error.message);

const { TopicArn } = await topics.send(new sns.CreateTopicCommand({ Name: 'e2e-signed' }));
const { QueueUrl } = await queues.send(new sqs.CreateQueueCommand({ QueueName: 'e2e-signed' }));
const { SubscriptionArn } = await topics.send(new sns.SubscribeCommand({ TopicArn, Protocol: 'sqs', Endpoint: `arn:aws:sqs:${region}:${ACCOUNT}:e2e-signed` }));
const published = async (message) => {
  await topics.send(new sns.PublishCommand({ TopicArn, ...message }));
  const { Messages } = await queues.send(new sqs.ReceiveMessageCommand({ QueueUrl, WaitTimeSeconds: 2 }));
  await queues.send(new sqs.DeleteMessageCommand({ QueueUrl, ReceiptHandle: Messages[0].ReceiptHandle }));
  return JSON.parse(Messages[0].Body);
};

const plain = await published({ Message: 'Bonjour é\n"2027"' });
const named = await published({ Message: 'with a subject', Subject: 'Ventes' });
await topics.send(new sns.SetTopicAttributesCommand({ TopicArn, AttributeName: 'SignatureVersion', AttributeValue: '2' }));
const second = await published({ Message: 'by SHA256' });

for (const [client, library] of Object.entries(libraries)) {
  await check(client, 'finds the messages FF signed good, with a subject or without, signed in version 1 or 2', async () =>
    expect([plain, named, second].map(({ SignatureVersion }) => SignatureVersion).concat(await Promise.all([plain, named, second].map((message) => verdict(library, message)))), ['1', '1', '2', 'good', 'good', 'good']),
  );
  await check(client, 'refuses one with a letter changed, in its message or in its subject', async () =>
    expect(await Promise.all([verdict(library, { ...plain, Message: `${plain.Message}.` }), verdict(library, { ...named, Subject: 'ventes' })]), Array(2).fill('The message signature is invalid.')),
  );
}
await check('fetch', 'the certificate is served to anyone, as PEM, and no other is', async () => {
  const answers = [await fetch(plain.SigningCertURL), await fetch(plain.SigningCertURL.replace(/-[0-9a-f]{32}/, `-${'0'.repeat(32)}`))];
  return expect([answers[0].status, (await answers[0].text()).startsWith('-----BEGIN CERTIFICATE-----\n'), answers[1].status], [200, true, 404]);
});
await check('fetch', 'the link to unsubscribe deletes the subscription, for whoever follows it, and answers again once it is gone', async () => {
  const [once, again] = [await fetch(plain.UnsubscribeURL), await fetch(plain.UnsubscribeURL)];
  const { Attributes } = await topics.send(new sns.GetTopicAttributesCommand({ TopicArn }));
  return expect([plain.UnsubscribeURL.endsWith(SubscriptionArn), once.status, again.status, Attributes.SubscriptionsConfirmed, Attributes.SubscriptionsDeleted], [true, 200, 200, '0', '1']);
});

await topics.send(new sns.DeleteTopicCommand({ TopicArn }));
await queues.send(new sqs.DeleteQueueCommand({ QueueUrl }));
