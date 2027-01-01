#!/usr/bin/env node
// AWS's SDK for JavaScript v3 through a topic's life, and the two validators of a message's signature that Node.js's
// users have, sns-validator and @aws-sdk/lib-sns, each told the endpoint's host: on a message in a queue, and on those
// posted to an HTTP address, which confirms its subscription by the link it is given.
//   MODULES=<a folder with the clients> ENDPOINT=… NODE_EXTRA_CA_CERTS=<the endpoint's certificate> node sdk-check.mjs
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { step } from './steps.mjs';

const require = createRequire(`${process.env.MODULES}/`);
const { SNSClient, paginateListTopics, ...sns } = require('@aws-sdk/client-sns');
const { SQSClient, CreateQueueCommand, ReceiveMessageCommand, GetQueueAttributesCommand } = require('@aws-sdk/client-sqs');
const { MessageValidator } = require('@aws-sdk/lib-sns');
const SnsValidator = require('sns-validator');

const endpoint = process.env.ENDPOINT;
const client = new SNSClient({ endpoint });
const queues = new SQSClient({ endpoint });
const send = (name, input) => client.send(new sns[`${name}Command`](input));
const HOST = /^127\.0\.0\.1(:\d+)?$/;

const byOlder = (message) => new Promise((resolve, reject) => new SnsValidator(HOST).validate(message, (error) => (error ? reject(error) : resolve('valid'))));
const byNewer = (pattern) => async (message) => {
  await new MessageValidator(pattern).validate(message);
  return 'valid';
};
const receive = async (QueueUrl, count = 1) => {
  const { Messages = [] } = await queues.send(new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 2, MessageAttributeNames: ['All'], MessageSystemAttributeNames: ['All'] }));
  if (Messages.length !== count) throw new Error(`${Messages.length} messages, not ${count}`);
  return Messages;
};

const { QueueUrl } = await queues.send(new CreateQueueCommand({ QueueName: 'sdk-orders' }));
const queueArn = (await queues.send(new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ['QueueArn'] }))).Attributes.QueueArn;
const { QueueUrl: fifoUrl } = await queues.send(new CreateQueueCommand({ QueueName: 'sdk-orders.fifo', Attributes: { FifoQueue: 'true' } }));

const TopicArn = await step('CreateTopic', 'ok', async () => (await send('CreateTopic', { Name: 'sdk-orders', Attributes: { DisplayName: 'Orders & "more"' }, Tags: [{ Key: 'team', Value: 'shop' }] })).TopicArn);
await step('CreateTopic again, without attributes', 'ok', async () => (await send('CreateTopic', { Name: 'sdk-orders' })).TopicArn === TopicArn);
await step('CreateTopic again, with another attribute', 'InvalidParameter', () => send('CreateTopic', { Name: 'sdk-orders', Attributes: { DisplayName: 'Other' } }));
await step('GetTopicAttributes, its text unescaped', 'ok', async () => {
  const { Attributes } = await send('GetTopicAttributes', { TopicArn });
  if (Attributes.DisplayName !== 'Orders & "more"') throw new Error(Attributes.DisplayName);
  return Object.keys(Attributes).sort().join(' ');
});
await step('GetTopicAttributes of a topic that is not there', 'NotFound', () => send('GetTopicAttributes', { TopicArn: `${TopicArn}-no` }));
const SubscriptionArn = await step('Subscribe a queue', 'ok', async () => (await send('Subscribe', { TopicArn, Protocol: 'sqs', Endpoint: queueArn })).SubscriptionArn);
await step('Publish, with attributes of each type', 'ok', async () => (await send('Publish', {
  TopicArn, Subject: 'An order', Message: 'harissa, 2 jars é', MessageAttributes: { kind: { DataType: 'String', StringValue: 'order' }, price: { DataType: 'Number', StringValue: '12.5' }, tags: { DataType: 'String.Array', StringValue: '["a","b"]' }, blob: { DataType: 'Binary', BinaryValue: new Uint8Array([1, 2, 3]) } },
})).MessageId);
const [delivered] = await receive(QueueUrl);
const document = JSON.parse(delivered.Body);
await step('the document in the queue', 'ok', async () => `${Object.keys(document).join(' ')} | attributes ${JSON.stringify(document.MessageAttributes)}`);
await step('sns-validator, told the host', 'ok', () => byOlder({ ...document }));
await step('sns-validator, a changed message', 'signature is invalid', () => byOlder({ ...document, Message: 'harissa, 200 jars' }));
await step('sns-validator, as it comes', 'invalid domain', () => new Promise((resolve, reject) => new SnsValidator().validate({ ...document }, (error) => (error ? reject(error) : resolve()))));
await step('lib-sns, told the host', 'ok', () => byNewer(HOST)({ ...document }));
await step('lib-sns, as it comes', 'domain', async () => {
  try {
    await byNewer()({ ...document });
  } catch (error) {
    throw new Error(error.message);
  }
});
await step('SetTopicAttributes, SignatureVersion 2', 'ok', () => send('SetTopicAttributes', { TopicArn, AttributeName: 'SignatureVersion', AttributeValue: '2' }).then(() => undefined));
await send('Publish', { TopicArn, Message: 'signed with SHA256' });
const second = JSON.parse((await receive(QueueUrl))[0].Body);
await step('version 2, sns-validator', 'ok', () => byOlder({ ...second }));
await step('version 2, lib-sns', 'ok', () => byNewer(HOST)({ ...second }));
await step('SetSubscriptionAttributes, raw', 'ok', () => send('SetSubscriptionAttributes', { SubscriptionArn, AttributeName: 'RawMessageDelivery', AttributeValue: 'true' }).then(() => undefined));
await step('PublishBatch', 'ok', async () => {
  const { Successful, Failed } = await send('PublishBatch', { TopicArn, PublishBatchRequestEntries: [{ Id: 'a', Message: '1', MessageAttributes: { n: { DataType: 'Number', StringValue: '1' } } }, { Id: 'b', Message: '2' }] });
  return `${Successful.length} in, ${Failed.length} out`;
});
await step('raw: the message and its attributes alone', 'ok', async () => (await receive(QueueUrl, 2)).map((message) => `${message.Body} ${JSON.stringify(message.MessageAttributes ?? {})}`).join(' | '));
await step('PublishBatch, an ID twice', 'BatchEntryIdsNotDistinct', () => send('PublishBatch', { TopicArn, PublishBatchRequestEntries: [{ Id: 'a', Message: '1' }, { Id: 'a', Message: '2' }] }));

// An HTTP address that confirms by the link, as most do.
const posted = [];
const server = createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  const message = JSON.parse(body);
  if (message.Type === 'SubscriptionConfirmation') await fetch(message.SubscribeURL);
  posted.push({ headers: request.headers, message });
  response.end();
  server.emit('posted');
});
await once(server.listen(0, '127.0.0.1'), 'listening');
const postedOne = async () => posted.shift() ?? (await once(server, 'posted'), posted.shift());
const httpArn = await step('Subscribe an address', 'ok', async () => (await send('Subscribe', { TopicArn, Protocol: 'http', Endpoint: `http://127.0.0.1:${server.address().port}/hook`, ReturnSubscriptionArn: true })).SubscriptionArn);
const confirmation = await postedOne();
await step('its confirmation, sns-validator', 'ok', () => byOlder({ ...confirmation.message }));
await step('its confirmation, lib-sns', 'ok', () => byNewer(HOST)({ ...confirmation.message }));
await step('confirmed by the link', 'ok', async () => {
  const { Attributes } = await send('GetSubscriptionAttributes', { SubscriptionArn: httpArn });
  if (Attributes.PendingConfirmation !== 'false') throw new Error('still pending');
  return Object.keys(Attributes).sort().join(' ');
});
await step('ConfirmSubscription with a wrong token', 'InvalidParameter', () => send('ConfirmSubscription', { TopicArn, Token: 'no' }));
await send('Publish', { TopicArn, Message: 'to the address' });
const notification = await postedOne();
await step('its notification, lib-sns', 'ok', () => byNewer(HOST)({ ...notification.message }));
server.close();
server.closeAllConnections();

const fifo = await step('CreateTopic, FIFO', 'ok', async () => (await send('CreateTopic', { Name: 'sdk-orders.fifo', Attributes: { FifoTopic: 'true', ContentBasedDeduplication: 'true' } })).TopicArn);
await send('Subscribe', { TopicArn: fifo, Protocol: 'sqs', Endpoint: `${queueArn}.fifo` });
await step('Publish to a FIFO topic without a group', 'InvalidParameter', () => send('Publish', { TopicArn: fifo, Message: 'x' }));
await step('Publish to a FIFO topic', 'ok', async () => (await send('Publish', { TopicArn: fifo, Message: 'x', MessageGroupId: 'g' })).SequenceNumber);
await step('its document', 'ok', async () => (await receive(fifoUrl)).map((message) => `${Object.keys(JSON.parse(message.Body)).join(' ')} | group ${message.Attributes.MessageGroupId}`).join());
await step('ListTopics, by pages', 'ok', async () => {
  let count = 0;
  for await (const page of paginateListTopics({ client }, {})) count += page.Topics?.length ?? 0;
  return `${count} topics`;
});
await step('ListSubscriptionsByTopic', 'ok', async () => `${(await send('ListSubscriptionsByTopic', { TopicArn })).Subscriptions.length} subscriptions`);
await step('TagResource, UntagResource, ListTagsForResource', 'ok', async () => {
  await send('TagResource', { ResourceArn: TopicArn, Tags: [{ Key: 'stage', Value: 'x' }] });
  await send('UntagResource', { ResourceArn: TopicArn, TagKeys: ['team'] });
  return (await send('ListTagsForResource', { ResourceArn: TopicArn })).Tags;
});
await step('Unsubscribe', 'ok', () => send('Unsubscribe', { SubscriptionArn }).then(() => undefined));
await step('DeleteTopic, twice', 'ok', async () => {
  await send('DeleteTopic', { TopicArn });
  await send('DeleteTopic', { TopicArn });
});
await step('an operation the endpoint does not have', 'InvalidAction', () => send('ListPlatformApplications', {}));
