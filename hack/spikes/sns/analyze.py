#!/usr/bin/env python3
"""What each client sent to the spike's endpoint (run.sh): its calls and how often, which attributes it set without being
   asked, its refusals, and whether every step went as wanted.   analyze.py <folder> <client>..."""
import base64
import collections
import json
import pathlib
import sys
import urllib.parse

folder = pathlib.Path(sys.argv[1])
print('| Client | Steps as wanted | Calls to SNS | Attributes of a topic or a subscription it set | Refused |')
print('|---|---|---|---|---|')
for client in sys.argv[2:]:
    steps = [json.loads(line) for line in (folder / f'{client}.steps.jsonl').read_text().splitlines()]
    requests = [json.loads(line) for line in (folder / f'{client}.requests.jsonl').read_text().splitlines()]
    sns = [one for one in requests if one['service'] == 'sns']
    calls = collections.Counter(one['operation'] for one in sns)
    set_names, refused = collections.Counter(), collections.Counter()
    for one in sns:
        form = urllib.parse.parse_qsl(base64.b64decode(one['body']).decode(), keep_blank_values=True)
        if one['operation'] in ('CreateTopic', 'Subscribe', 'SetTopicAttributes', 'SetSubscriptionAttributes'):
            set_names.update(value for name, value in form if name == 'AttributeName' or (name.startswith('Attributes.entry.') and name.endswith('.key')))
        if 'error' in one:
            refused[f"{one['operation']}: {one['error']}"] += 1
    shown = lambda counter: ', '.join(f'{name}{f" ×{count}" if count > 1 else ""}' for name, count in counter.most_common()) or 'none'
    print(f"| {client} | {sum(step['as_wanted'] for step in steps)} of {len(steps)} | {shown(calls)} | {shown(set_names)} | {shown(refused)} |")
print()
for client in sys.argv[2:]:
    sent = [json.loads(line) for line in (folder / f'{client}.requests.jsonl').read_text().splitlines()]
    kinds = sorted({(one['tool'], dict((name.lower(), value) for name, value in one['headers']).get('content-type')) for one in sent if one['service'] == 'sns'})
    print(f'- {client}: {", ".join(f"{tool} ({content})" for tool, content in kinds)}')
