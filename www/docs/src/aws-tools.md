# AWS's CLI, SDKs, SAM and Terraform

FF's services speak their AWS counterparts' APIs, signed as AWS signs requests. So the tools you already use work against FF with two things changed: **a key of FF's**, and **each service's address**.

| Service | Its address on FF | The variable AWS's tools read |
|---|---|---|
| Lambda | `https://lambda.dev.ffunc.cloud` | `AWS_ENDPOINT_URL_LAMBDA` |
| S3 | `https://s3.dev.ffunc.cloud` | `AWS_ENDPOINT_URL_S3` |
| SQS | `https://sqs.dev.ffunc.cloud` | `AWS_ENDPOINT_URL_SQS` |
| SNS | `https://sns.dev.ffunc.cloud` | `AWS_ENDPOINT_URL_SNS` |
| SES v2 | `https://email.dev.ffunc.cloud` | `AWS_ENDPOINT_URL_SESV2` |

The region is `tn-tunis-1`. The console's Account page shows the same addresses.

## An access key

```bash
ff keys create --name laptop
```

`ff keys create` makes an access key, as IAM gives a user, and prints it once as `export` lines: the key's ID and secret, `AWS_REGION`, and FF's addresses, the five above among them. A key reaches what it names, and nothing else, as an IAM policy would say:

| What you name | What the key reaches |
|---|---|
| Nothing | Every bucket, queue and topic of the account, and its mail |
| `--bucket NAME`, `--queue NAME`, `--topic NAME` | Those alone; say each again for more |
| `--function NAME`, or `'*'` for all | Those functions through Lambda's API, at a level: `--function-access read`, `invoke` (the default) or `write`, which deploys and deletes |
| `--read-only` | Its buckets, queues and topics, to read and list alone |

A key stays as it was made: another reach is another key. Load one into your shell and AWS's tools need no other option:

```bash
eval "$(ff keys create --name laptop | grep '^export ')"
aws s3 ls
aws sqs list-queues
```

An account has 10 keys at most on the Starter plan. `ff keys list` shows them, never their secrets; `ff keys revoke` refuses one at once.

## A profile, to keep AWS and FF apart

To keep your AWS account's settings as they are, give FF a profile of its own in `~/.aws/config`, with the key under `[ff]` in `~/.aws/credentials`:

```ini
[profile ff]
region   = tn-tunis-1
services = ff-endpoints

[services ff-endpoints]
lambda =
  endpoint_url = https://lambda.dev.ffunc.cloud
s3 =
  endpoint_url = https://s3.dev.ffunc.cloud
sqs =
  endpoint_url = https://sqs.dev.ffunc.cloud
sesv2 =
  endpoint_url = https://email.dev.ffunc.cloud
```

Then `AWS_PROFILE=ff aws lambda list-functions`. On AWS, the same commands run without the profile.

## Inside a function

Nothing to set. FF gives each function the four addresses and a key of its own in its environment, so `new S3Client({})` in Node.js and `boto3.client("s3")` in Python work as they do on Lambda with a role.

## Functions through Lambda's API

```bash
eval "$(ff keys create --name deployer --function '*' --function-access write | grep '^export ')"
zip -j hello.zip index.mjs
aws lambda create-function --function-name hello --runtime nodejs24.x --handler index.handler \
  --role arn:aws:iam::123456789012:role/hello --zip-file fileb://hello.zip
aws lambda wait function-active-v2 --function-name hello
aws lambda invoke --function-name hello --cli-binary-format raw-in-base64-out \
  --payload '{"name": "Ada"}' answer.json
```

FF answers the 41 operations of Lambda's API that AWS's tools call for functions, versions, aliases, URLs and event source mappings. The others answer `UnknownOperationException`, naming the operation and what FF offers instead. The role is required by the tool, kept by FF, and has no effect: FF has no IAM.

## SAM templates

```bash
ff init shop --template sam --runtime nodejs     # sam init's hello world, as FF takes it
cd shop
ff deploy template.yaml                          # the stack samconfig.toml names
ff delete-stack shop                             # the stack and what it made, as sam delete
```

`ff deploy template.yaml` reads a SAM template as `sam deploy` does, and deploys the part of SAM that FF has:

| In the template | On FF |
|---|---|
| `AWS::Serverless::Function` | A function, with its `FunctionUrlConfig`, `AutoPublishAlias` and `EventInvokeConfig` |
| Its events `Schedule` and `ScheduleV2` | Its schedules |
| Its event `SQS` | The function reading a queue |
| Its event `SNS` | The function subscribed to a topic |
| Its event `S3` | A bucket's notification |
| Its event `HttpApi` | Routes to the function's address |
| `AWS::SQS::Queue` | A queue |
| `AWS::SNS::Topic`, `AWS::SNS::Subscription` | A topic, and who gets its messages |
| `AWS::S3::Bucket` | A bucket, with its site and its notifications |
| `Parameters`, `Globals`, `Outputs`, `!Ref`, `!Sub`, `!GetAtt` | Read as CloudFormation reads them |

Anything else (an `Api` event, DynamoDB tables, IAM resources, layers, `Conditions`) is refused, each piece named at its line, and nothing is changed. Check before you deploy:

```bash
ff doctor template.yaml      # names each piece FF wouldn't take
```

`samconfig.toml` gives the stack's name and its parameters' values, as for `sam deploy`; `--stack-name` and `--parameter-overrides` say otherwise. Databases, caches and mail identities have no SAM resource: make them with `ff db create`, `ff caches create` and `ff email add`.

## Terraform and OpenTofu

```bash
ff init shop --template terraform --runtime nodejs     # logged in: it reads FF's addresses
cd shop
```

The project has four modules (a function at an address, a queue and its worker, a bucket that calls a function, a site), and uses Terraform's AWS provider with FF's region and addresses in `providers.tf`. Its README gives the `ff keys create` line that makes a key naming the project's resources, then:

```bash
tofu init && tofu apply      # or terraform init && terraform apply
```

The same modules apply on AWS with `providers.tf` alone changed.

## What isn't there

FF has no IAM, no CloudFormation, no API Gateway, no DynamoDB and no VPC. [Functions](functions.md#what-differs-from-aws-lambda) lists what differs for Lambda, and each service's page has its own table.
