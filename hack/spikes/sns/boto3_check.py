#!/usr/bin/env python3
"""boto3 through a topic's life, with its defaults and only the endpoint, the region and a key. One JSON line a step.
   ENDPOINT=... python boto3_check.py"""
import json
import os
import sys

import boto3
from botocore.exceptions import ClientError

endpoint = os.environ['ENDPOINT']
sns = boto3.client('sns', endpoint_url=endpoint)
sqs = boto3.client('sqs', endpoint_url=endpoint)
failed = False


def step(name, want, action):
    global failed
    detail = None
    try:
        detail = action()
        got = 'ok'
    except ClientError as error:
        got, detail = error.response['Error']['Code'], error.response['Error']['Message']
    except Exception as error:  # what the client itself refuses, or can't read
        got, detail = type(error).__name__, str(error)
    failed = failed or got != want
    shown = str(detail) if got == 'ok' else f'{got}: {detail}'
    print(json.dumps({'step': name, 'want': want, 'got': got, 'ok': got == want, 'shown': shown[:400]}), flush=True)
    return detail


url = sqs.create_queue(QueueName='boto3-orders')['QueueUrl']
queue_arn = sqs.get_queue_attributes(QueueUrl=url, AttributeNames=['QueueArn'])['Attributes']['QueueArn']
arn = step('create_topic', 'ok', lambda: sns.create_topic(Name='boto3-orders', Attributes={}, Tags=[])['TopicArn'])
step('create_topic again, with a tag', 'InvalidParameter', lambda: sns.create_topic(Name='boto3-orders', Tags=[{'Key': 'a', 'Value': 'b'}]))
step('get_topic_attributes', 'ok', lambda: sorted(sns.get_topic_attributes(TopicArn=arn)['Attributes']))
step('get_topic_attributes of none', 'NotFound', lambda: sns.get_topic_attributes(TopicArn=arn + '-no'))
step('get_topic_attributes of no ARN', 'InvalidParameter', lambda: sns.get_topic_attributes(TopicArn='orders'))
subscription = step('subscribe a queue, filtered, raw', 'ok', lambda: sns.subscribe(
    TopicArn=arn, Protocol='sqs', Endpoint=queue_arn, ReturnSubscriptionArn=True,
    Attributes={'RawMessageDelivery': 'true', 'FilterPolicy': json.dumps({'kind': ['order']})})['SubscriptionArn'])
step('subscribe an address of mail', 'InvalidParameter', lambda: sns.subscribe(TopicArn=arn, Protocol='email', Endpoint='someone@example.com'))
step('publish', 'ok', lambda: sns.publish(TopicArn=arn, Message='é <&> "quoted"\nsecond line', Subject='s', MessageAttributes={
    'kind': {'DataType': 'String', 'StringValue': 'order'}, 'blob': {'DataType': 'Binary', 'BinaryValue': b'\x00\xff'}})['MessageId'])
step('the message as received', 'ok', lambda: [(m['Body'], m.get('MessageAttributes')) for m in sqs.receive_message(QueueUrl=url, MessageAttributeNames=['All'], WaitTimeSeconds=1)['Messages']])
step('publish, one message a protocol', 'ok', lambda: sns.publish(TopicArn=arn, MessageStructure='json', Message=json.dumps({'default': 'd', 'sqs': 'for queues'}))['MessageId'])
step('the one for queues', 'ok', lambda: sqs.receive_message(QueueUrl=url, WaitTimeSeconds=1)['Messages'][0]['Body'])
step('publish, no default', 'InvalidParameter', lambda: sns.publish(TopicArn=arn, MessageStructure='json', Message='{"sqs": "x"}'))
step('publish to a telephone', 'InvalidParameter', lambda: sns.publish(PhoneNumber='+10000000000', Message='x'))
step('publish_batch', 'ok', lambda: len(sns.publish_batch(TopicArn=arn, PublishBatchRequestEntries=[{'Id': str(n), 'Message': str(n)} for n in range(10)])['Successful']))
step('publish_batch of eleven', 'TooManyEntriesInBatchRequest', lambda: sns.publish_batch(TopicArn=arn, PublishBatchRequestEntries=[{'Id': str(n), 'Message': str(n)} for n in range(11)]))
step('publish_batch of none', 'EmptyBatchRequest', lambda: sns.publish_batch(TopicArn=arn, PublishBatchRequestEntries=[]))
step('set_subscription_attributes, an empty policy', 'ok', lambda: sns.set_subscription_attributes(SubscriptionArn=subscription, AttributeName='FilterPolicy', AttributeValue='{}')['ResponseMetadata']['HTTPStatusCode'])
step('set_subscription_attributes, no value', 'ok', lambda: sns.set_subscription_attributes(SubscriptionArn=subscription, AttributeName='RedrivePolicy')['ResponseMetadata']['HTTPStatusCode'])
step('get_subscription_attributes', 'ok', lambda: sorted(sns.get_subscription_attributes(SubscriptionArn=subscription)['Attributes']))
step('add_permission, remove_permission', 'ok', lambda: [sns.add_permission(TopicArn=arn, Label='l', AWSAccountId=['123456789012'], ActionName=['Publish']), sns.remove_permission(TopicArn=arn, Label='l')] and None)
resource = boto3.resource('sns', endpoint_url=endpoint)
step('the resource: create_topic, publish, its subscriptions', 'ok', lambda: [resource.create_topic(Name='boto3-orders').publish(Message='r')['MessageId'], [one.arn for one in resource.Topic(arn).subscriptions.all()]])
step('unsubscribe, twice', 'ok', lambda: [sns.unsubscribe(SubscriptionArn=subscription) for _ in range(2)] and None)
step('delete_topic', 'ok', lambda: sns.delete_topic(TopicArn=arn) and None)
step('list_topics, by pages', 'ok', lambda: [topic for page in sns.get_paginator('list_topics').paginate() for topic in page['Topics']])
sys.exit(1 if failed else 0)
