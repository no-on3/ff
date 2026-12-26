# Buckets

FF gives your account buckets for its files, **as Amazon S3** does. The AWS SDKs and the AWS CLI use them as they are, with one setting changed, the service's address, and a bucket moves to S3 with `aws s3 sync`.

| | FF | Amazon S3 |
|---|---|---|
| API | S3's, signed as AWS signs: put, get, copy, list and delete objects, multipart uploads, presigned URLs (7 days at most). The rest answers `NotImplemented` | All of S3's |
| Names | S3's rules, without dots: 3 to 63 lower-case letters, digits and hyphens, unique across FF | Unique across AWS |
| Region | `tn-tunis-1` | Yours |
| From your functions | Nothing to set: each function has a key of its own | The function's role |
| Object versions | None: an object deleted or replaced is gone | If you choose |
| Limits on the Starter plan | 5 buckets, 5 GB together, 100 requests a second | No storage limit |
| Billing | As S3 Standard, in dinars: storage per GB-month and requests by S3's two classes. Free each month: 5 GB-months, 2,000 PUT and 20,000 GET requests | Storage, requests, and data sent out |

## Make a bucket

```bash
ff buckets create photos
ff buckets list
ff buckets get photos          # what it holds, its address, its region
```

A bucket's name is unique across all of FF, as on S3: if `photos` is taken, pick another.

## Use it from a function

Nothing to set. At its first deploy a function gets a key of its own, with the region and FF's address in its environment, so the SDK's default client works as it does on Lambda with a role:

```js
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
const s3 = new S3Client({});

export const handler = async (event) => {
  const Key = `in/${event.id}.json`;
  await s3.send(new PutObjectCommand({ Bucket: 'photos', Key, Body: JSON.stringify(event) }));
  return { kept: event.id };
};
```

```python
import boto3, json
s3 = boto3.client("s3")

def lambda_handler(event, context):
    s3.put_object(Bucket="photos", Key=f"in/{event['id']}.json", Body=json.dumps(event))
    return {"kept": event["id"]}
```

In Node.js, put `@aws-sdk/client-s3` in the function's `package.json` and deploy its folder. The function's key reaches every bucket of the account, and is revoked when the function is deleted.

## Use it from your machine

```bash
eval "$(ff keys create --bucket photos | grep '^export ')"
aws s3 cp ./cat.jpg s3://photos/2026/cat.jpg
aws s3 ls s3://photos/2026/
```

`ff keys create` makes an access key that reaches the buckets you name, and prints it once, as the seven variables AWS's tools read: the key, the region, and FF's addresses for S3, SQS, SES and Lambda. `--read-only` makes a key that can't write. [AWS's CLI, SDKs, SAM and Terraform](aws-tools.md) has the details.

```bash
ff keys list                   # each key: what it reaches, its last use; never its secret
ff keys revoke <id or name>    # refused at once
```

## Run a function when a file arrives

```bash
ff buckets notify photos make-thumbnail --prefix in/ --suffix .jpg
```

Each object made under `in/` calls the function with S3's event, without waiting. A function that writes under the prefix that calls it would call itself for each file it writes: write somewhere else, such as `out/`. With `--queue <name>`, the event goes to a queue instead.

## Its life

- **Past the plan's storage:** the account's buckets count together. Owners get an e-mail at 80% and at 100%; at 100%, uploads are refused until the buckets hold less. Reading and deleting go on.
- **Metrics and alarms:** as CloudWatch's for S3: its size, its objects, its requests, its errors.
- **Delete it:** `ff buckets delete photos`, after asking. A bucket that holds files needs `--force`, which deletes them first.

> [!WARNING]
> FF keeps **no second copy** of your buckets. The storage survives a failed disk; it doesn't undo a delete. Keep your own copy of files that matter: `aws s3 sync s3://photos ./photos`.

## Moving to Amazon S3

`aws s3 sync` from FF to a folder, then from the folder to an S3 bucket. `ff export` writes a script that does both: see [Moving to AWS](moving-to-aws.md).
