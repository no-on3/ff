#!/usr/bin/env python3
"""Celery's messaging library, kombu, on a topic that fans out to two queues, with predefined nothing: it makes the topic,
   the queues, their subscriptions and the queues' policies itself. One JSON line a step.
   ENDPOINT=... AWS_ENDPOINT_URL=... python kombu_check.py"""
import json
import os
import socket
import sys

from kombu import Connection, Exchange, Queue

endpoint = os.environ['ENDPOINT'].removeprefix('http://')
received = []


def say(step, ok, detail):
    print(json.dumps({'step': step, 'want': 'ok', 'got': 'ok' if ok else 'failed', 'as_wanted': ok, 'detail': str(detail)[:400]}), flush=True)
    return ok


def run(exchange_name, queue_names, wanted, **message):
    received.clear()
    news = Exchange(exchange_name, type='fanout')
    queues = [Queue(name, news) for name in queue_names]
    with Connection(f"sqs://{os.environ['AWS_ACCESS_KEY_ID']}:{os.environ['AWS_SECRET_ACCESS_KEY']}@{endpoint}", transport_options={
            'region': os.environ['AWS_REGION'], 'supports_fanout': True, 'wait_time_seconds': 1, 'polling_interval': 0.1, 'is_secure': False}) as connection:
        def got(body, one):
            received.append((one.delivery_info.get('routing_key'), body))
            one.ack()
        with connection.Consumer(queues, callbacks=[got], accept=['json']):
            with connection.Producer() as producer:
                producer.publish({'order': 1}, exchange=news, routing_key='', serializer='json', declare=[news, *queues], **message)
            for _ in range(20):
                if len(received) >= wanted:
                    break
                try:
                    connection.drain_events(timeout=1)
                except socket.timeout:
                    pass
    return received


good = True
for step, arguments, more in [
        ('a fan-out exchange to two queues', ('kombu-news', ['kombu-mail', 'kombu-stock'], 2), {}),
        ('a FIFO fan-out exchange to two FIFO queues', ('kombu-news.fifo', ['kombu-mail.fifo', 'kombu-stock.fifo'], 2), {'MessageGroupId': 'order-1', 'MessageDeduplicationId': 'one'})]:
    try:
        messages = run(*arguments, **more)
        good = say(step, len(messages) == arguments[2], messages) and good
    except Exception as error:
        good = say(step, False, f'{type(error).__name__}: {error}') and good
sys.exit(0 if good else 1)
