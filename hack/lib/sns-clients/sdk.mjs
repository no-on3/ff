#!/usr/bin/env node
// AWS's SDK for JavaScript v3 against FF's SNS endpoint, with its defaults, as a customer's code has them: only the
// endpoints, the region and the key are given. One JSON line per check, {client, want, got, what}, for hack/e2e.sh.
//   MODULES=<folder with node_modules> ENDPOINT=http://localhost:<SNS's port> SQS_ENDPOINT=http://localhost:<SQS's port> \
//   ACCOUNT=<12 digits> KEY=… SECRET=… OTHER_TOPIC=<a topic of another account's> node sdk.mjs
import { createRequire } from 'node:module';

const require = createRequire(`${process.env.MODULES}/`);
const sns = require('@aws-sdk/client-sns');
const sqs = require('@aws-sdk/client-sqs');
const { ENDPOINT, SQS_ENDPOINT, ACCOUNT, KEY, SECRET, OTHER_TOPIC } = process.env;
const region = 'tn-tunis-1';
const settings = { region, credentials: { accessKeyId: KEY, secretAccessKey: SECRET }, maxAttempts: 1 };
const topics = new sns.SNSClient({ ...settings, endpoint: ENDPOINT });
const queues = new sqs.SQSClient({ ...settings, endpoint: SQS_ENDPOINT });

async function check(want, what, run) {
  let got = 'ok';
  let detail = '';
  try {
    detail = String((await run()) ?? '');
  } catch (error) {
    got = 'refused';
    detail = `${error.name}${error.Code ? ` (${error.Code})` : ''}: ${error.message}`;
  }
  console.log(JSON.stringify({ client: 'sdk', want, got, what, detail: detail.slice(0, 200) }));
}
/** Fails unless the answer is what it should be. */
const expect = (actual, wanted) => {
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) throw new Error(`got ${JSON.stringify(actual)}, not ${JSON.stringify(wanted)}`);
  return JSON.stringify(actual);
};
/** Refused, as the exception the SDK makes of it. */
const refusedAs = async (run, exception, message) => {
  try {
    await run();
  } catch (error) {
    return expect([error instanceof exception, error.message], [true, message]);
  }
  throw new Error('accepted');
};

const TopicArn = `arn:aws:sns:${region}:${ACCOUNT}:e2e-sdk`;
const QueueUrl = (await queues.send(new sqs.CreateQueueCommand({ QueueName: 'e2e-sdk-topic' }))).QueueUrl;
const queueArn = `arn:aws:sqs:${region}:${ACCOUNT}:e2e-sdk-topic`;
const received = async () => {
  const { Messages = [] } = await queues.send(new sqs.ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 2, MessageAttributeNames: ['All'], MessageSystemAttributeNames: ['All'] }));
  for (const { ReceiptHandle } of Messages) await queues.send(new sqs.DeleteMessageCommand({ QueueUrl, ReceiptHandle }));
  return Messages;
};

await check('ok', 'CreateTopic answers its ARN, and the same one when it is made again with its attributes and its tags', async () => {
  const make = () => topics.send(new sns.CreateTopicCommand({ Name: 'e2e-sdk', Attributes: { DisplayName: 'Orders & co' }, Tags: [{ Key: 'team', Value: 'shop' }] }));
  return expect([(await make()).TopicArn, (await make()).TopicArn], [TopicArn, TopicArn]);
});
let subscription;
await check('ok', "Subscribe a queue, confirmed at once, and its attributes read", async () => {
  subscription = (await topics.send(new sns.SubscribeCommand({ TopicArn, Protocol: 'sqs', Endpoint: queueArn, ReturnSubscriptionArn: true }))).SubscriptionArn;
  const { Attributes } = await topics.send(new sns.GetSubscriptionAttributesCommand({ SubscriptionArn: subscription }));
  return expect([Attributes.PendingConfirmation, Attributes.Endpoint, Attributes.RawMessageDelivery], ['false', queueArn, 'false']);
});
await check('ok', "GetTopicAttributes, SetTopicAttributes and the topic's tags", async () => {
  await topics.send(new sns.SetTopicAttributesCommand({ TopicArn, AttributeName: 'SignatureVersion', AttributeValue: '2' }));
  await topics.send(new sns.TagResourceCommand({ ResourceArn: TopicArn, Tags: [{ Key: 'stage', Value: 'dev' }] }));
  await topics.send(new sns.UntagResourceCommand({ ResourceArn: TopicArn, TagKeys: ['team'] }));
  const { Attributes } = await topics.send(new sns.GetTopicAttributesCommand({ TopicArn }));
  const { Tags } = await topics.send(new sns.ListTagsForResourceCommand({ ResourceArn: TopicArn }));
  return expect([Attributes.DisplayName, Attributes.SignatureVersion, Attributes.SubscriptionsConfirmed, Tags], ['Orders & co', '2', '1', [{ Key: 'stage', Value: 'dev' }]]);
});
await check('ok', "Publish with attributes of each type: the queue has SNS's JSON of it, with its bytes in base64", async () => {
  const { MessageId } = await topics.send(
    new sns.PublishCommand({
      TopicArn,
      Message: '{"order": 7} é',
      Subject: 'An order',
      MessageAttributes: { item: { DataType: 'String', StringValue: 'harissa' }, quantity: { DataType: 'Number', StringValue: '2' }, label: { DataType: 'Binary', BinaryValue: new Uint8Array([0, 1, 2, 255]) } },
    }),
  );
  const [message, ...more] = await received();
  const body = JSON.parse(message.Body);
  return expect(
    [more.length, body.Type, body.MessageId, body.TopicArn, body.Subject, body.Message, body.MessageAttributes],
    [0, 'Notification', MessageId, TopicArn, 'An order', '{"order": 7} é', { item: { Type: 'String', Value: 'harissa' }, quantity: { Type: 'Number', Value: '2' }, label: { Type: 'Binary', Value: 'AAEC/w==' } }],
  );
});
await check('ok', 'PublishBatch to a subscription made raw: each message alone, with its attributes and its group, one that SNS refuses answered as failed', async () => {
  await topics.send(new sns.SetSubscriptionAttributesCommand({ SubscriptionArn: subscription, AttributeName: 'RawMessageDelivery', AttributeValue: 'true' }));
  const { Successful, Failed } = await topics.send(
    new sns.PublishBatchCommand({
      TopicArn,
      PublishBatchRequestEntries: [
        { Id: 'one', Message: 'first', MessageGroupId: 'customer-7', MessageAttributes: { item: { DataType: 'String', StringValue: 'harissa' } } },
        { Id: 'two', Message: 'second', Subject: 'two\nlines' },
      ],
    }),
  );
  const messages = await received();
  return expect(
    [Successful.map(({ Id }) => Id), Failed.map(({ Id, Code, SenderFault }) => [Id, Code, SenderFault]), messages.map(({ Body, MessageAttributes, Attributes }) => [Body, MessageAttributes.item.StringValue, Attributes.MessageGroupId])],
    [['one'], [['two', 'InvalidParameter', true]], [['first', 'harissa', 'customer-7']]],
  );
});
await check('ok', "the SDK's pages of topics and of a topic's subscriptions", async () => {
  const [names, endpoints] = [[], []];
  for await (const page of sns.paginateListTopics({ client: topics }, {})) names.push(...page.Topics.map((topic) => topic.TopicArn));
  for await (const page of sns.paginateListSubscriptionsByTopic({ client: topics }, { TopicArn })) endpoints.push(...page.Subscriptions.map(({ Endpoint }) => Endpoint));
  return expect([names.includes(TopicArn), endpoints], [true, [queueArn]]);
});
await check('ok', "a topic that isn't there, and another account's: NotFoundException, as the SDK names it", async () => {
  await refusedAs(() => topics.send(new sns.PublishCommand({ TopicArn: `${TopicArn}-none`, Message: 'x' })), sns.NotFoundException, 'Topic does not exist');
  return refusedAs(() => topics.send(new sns.PublishCommand({ TopicArn: OTHER_TOPIC, Message: 'not mine' })), sns.NotFoundException, 'Topic does not exist');
});
await check('ok', 'an empty message, InvalidParameterException; an attribute without a value, InvalidParameterValueException', async () => {
  await refusedAs(() => topics.send(new sns.PublishCommand({ TopicArn, Message: '' })), sns.InvalidParameterException, 'Invalid parameter: Empty message');
  return refusedAs(
    () => topics.send(new sns.PublishCommand({ TopicArn, Message: 'x', MessageAttributes: { item: { DataType: 'String' } } })),
    sns.InvalidParameterValueException,
    "The message attribute 'item' must contain non-empty message attribute value for message attribute type 'String'.",
  );
});
await check('ok', "Unsubscribe and DeleteTopic, each again as on AWS, and the topic is there no more", async () => {
  for (let n = 0; n < 2; n += 1) await topics.send(new sns.UnsubscribeCommand({ SubscriptionArn: subscription }));
  for (let n = 0; n < 2; n += 1) await topics.send(new sns.DeleteTopicCommand({ TopicArn }));
  return refusedAs(() => topics.send(new sns.GetTopicAttributesCommand({ TopicArn })), sns.NotFoundException, 'Topic does not exist');
});
await queues.send(new sqs.DeleteQueueCommand({ QueueUrl }));
