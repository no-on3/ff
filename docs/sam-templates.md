# SAM templates on FF

`ff deploy template.yaml` takes a SAM template as `sam deploy` takes it, within FF's subset of SAM: what this page
lists. Every piece of a template outside it is named at its line, with why and what FF has instead, in one refusal
that changes nothing; `ff doctor template.yaml` names the same pieces as warnings, since AWS takes them. The
[getting-started guide](getting-started.md#sam-templates) shows the commands, and [ADR 0016](adr/0016-sam-templates.md)
the choices behind the subset.

The functions, queues, topics and buckets of a template are deployed today, the functions with their URLs, aliases,
asynchronous settings and [events](#events), the topics with what is subscribed to them, the buckets with their sites
and their notifications.

## `sam init`'s hello world

`sam init`'s hello world is outside the subset by its `Api` event: it makes an API Gateway REST API, which FF hasn't.
`ff init <name> --template sam --runtime nodejs|python` writes FF's version of it, which `sam deploy` takes to AWS as
it is. These are its only changes to `sam init`'s template:

```diff
       CodeUri: hello-world/
       Handler: app.lambdaHandler
-      Runtime: nodejs22.x
+      Runtime: nodejs24.x
       Architectures:
         - x86_64
-      Events:
-        HelloWorld:
-          Type: Api
-          Properties:
-            Path: /hello
-            Method: get
+      FunctionUrlConfig:
+        AuthType: NONE

 Outputs:
   HelloWorldApi:
-    Description: "API Gateway endpoint URL for Prod stage for Hello World function"
-    Value: !Sub "https://${ServerlessRestApi}.execute-api.${AWS::Region}.${AWS::URLSuffix}/Prod/hello/"
+    Description: "Function URL for Hello World function"
+    Value: !GetAtt HelloWorldFunctionUrl.FunctionUrl
   HelloWorldFunction:
     Description: "Hello World Lambda Function ARN"
     Value: !GetAtt HelloWorldFunction.Arn
-  HelloWorldFunctionIamRole:
-    Description: "Implicit IAM Role created for Hello World function"
-    Value: !GetAtt HelloWorldFunctionRole.Arn
```

- **The runtime:** FF runs `nodejs24.x` and `python3.13`; Python's hello world has its runtime already.
- **The URL:** `FunctionUrlConfig` gives the function a URL on FF and on AWS alike, which any path of reaches, `/hello`
  among them. `HelloWorldApi`, the output that named the API, is that URL.
- **The role's output** is left out: SAM makes the function an IAM role, and FF has no IAM.
- **The event,** `events/event.json`, is a function URL's request, Lambda's payload of version 2.0, which FF's URLs
  send; `sam init`'s is API Gateway's. The handler stays `sam init`'s: its `statusCode` and `body` are a URL's answer
  as they were API Gateway's.

Its test needs no library, and sits outside the code's folder so that no package holds it: `node --test`, or
`python3 -m unittest`, from the application's folder.

## The template's sections

| Section | On FF |
|---|---|
| `Transform` | SAM's, `AWS::Serverless-2016-10-31`, which a template of `AWS::Serverless` resources needs, as on AWS |
| `Parameters` | Of the types `String`, `Number`, `CommaDelimitedList` and `List<Number>`, their value from `--parameter-overrides`, else `samconfig.toml`, else the stack's last deploy, else `Default`, as `sam deploy` gives them. `AllowedValues`, the lengths and the bounds are checked as CloudFormation checks them; `AllowedPattern` is left to AWS; a `NoEcho` value isn't kept |
| `Globals` | Its `Function` section, merged into each function as SAM merges it; SAM's keys of each function alone (`FunctionName`, `Events`, `Policies`, `Role`, `InlineCode`) are refused there, as SAM refuses them |
| `Resources` | The types below |
| `Outputs` | Printed once FF knows what they name, a function's URL and its version among them, and in `--output json`. An `Export` is outside: FF's stacks share no values |
| `Metadata`, `Description`, `AWSTemplateFormatVersion` | Read, and left as they are |
| `Conditions`, `Fn::If`, a resource's `Condition` | Outside: each resource is made, each value as written |
| `Mappings`, `Rules` | Outside: a parameter gives a value, and its `AllowedValues` check it |

**The intrinsic functions** are `Ref`, `Fn::GetAtt`, `Fn::Sub` and `Fn::Join`, short or long; the others are outside.
**The pseudo parameters** are FF's: `AWS::Region`, FF's region; `AWS::AccountId`, the account's ID; `AWS::StackName`;
and `AWS::Partition`, `aws`, which FF's ARNs are in. `AWS::URLSuffix` is outside, AWS's endpoints' domain, which FF's
aren't on, and so are `AWS::NoValue` and `AWS::NotificationARNs`.

**What a function's name gives:** `!Ref` of a function, its name; `!GetAtt <function>.Arn`; with its
`FunctionUrlConfig`, `!GetAtt <function>Url.FunctionUrl` and `.FunctionArn`; with its `AutoPublishAlias`,
`!Ref <function>.Alias`, `!Ref <function>.Version` and `!Ref <function>Alias<alias>`, as SAM names them. A queue's
`!Ref` and `!GetAtt <queue>.QueueUrl` give its URL, the one functions reach inside the cluster in a function's
variables and the public one in `Outputs`; `.Arn` and `.QueueName` the rest. A value FF can't know before the deploy,
such as a function's URL in another function's variables, is refused.

## Functions: `AWS::Serverless::Function`

| Property | On FF |
|---|---|
| `CodeUri` | A folder, built as `ff deploy <folder>` builds one, with its libraries, or a .zip, deployed as it is; `sam build`'s `.aws-sam/build/template.yaml` names folders it built, which are deployed as they are |
| `Handler`, `MemorySize`, `Timeout`, `Description`, `Tags` | As Lambda's |
| `Runtime` | `nodejs24.x` or `python3.13` |
| `FunctionName` | Its name; without it, the stack's last deploy's, else one made as CloudFormation makes one, the stack's name, the logical ID and 12 random letters and digits, within 64 characters. A function of that name outside the stack is refused: `ff deploy` doesn't take it over |
| `Environment` | Its `Variables`. A variable with the name of one of the function's secrets is refused: secrets stay with `ff secrets`, out of the template |
| `ReservedConcurrentExecutions` | The most instances it runs; 0, which would stop every call, is refused |
| `ProvisionedConcurrencyConfig` | The instances kept running, with `AutoPublishAlias`, as SAM's |
| `AutoPublishAlias` | A version published at each deploy, and the alias moved to it; the URL is then the alias's |
| `FunctionUrlConfig` | Its `AuthType`, `NONE` or `AWS_IAM`, which on FF takes FF's API keys; its `Cors`; `InvokeMode` `BUFFERED`, as FF doesn't stream answers |
| `EventInvokeConfig` | Its retries and event age, and its destinations, a queue, a topic or a function of the account, standard queues and topics alone, as Lambda's |
| `DeadLetterQueue` | A queue of the account, `Type: SQS`, or a topic, `Type: SNS`, a standard one |
| `Architectures`, `Tracing`, `PackageType` | FF's one value each: `x86_64`, `PassThrough` or `Disabled`, `Zip` |
| `Policies`, `Role`, `PermissionsBoundary`, `RolePath`, `AssumeRolePolicyDocument` | Read and left for AWS: on FF, a function's own key stands for its role, and reaches its account |
| `Events` | `Schedule`, `ScheduleV2`, `SQS`, `SNS`, `S3`, and `HttpApi` whose routes all go to the function, as [Events](#events) says. An `Api` event is outside, as above |
| `Layers` | Outside: the libraries go in the function's package |
| `VpcConfig` | Outside: a function reaches its account's buckets, queues and databases without one |
| `KmsKeyArn`, `CodeSigningConfigArn`, `SnapStart`, `EphemeralStorage`, `LoggingConfig`, `FileSystemConfigs` | Outside: FF seals what it keeps with its own keys, signs no code, starts instances without snapshots, gives 512 MB of `/tmp` and keeps the log as the code writes it, and mounts no file system |
| `ImageUri`, `ImageConfig`, `InlineCode` | Outside: FF builds a .zip package from the function's folder |
| `DeploymentPreference` | Outside: FF moves an alias at once |

## Events

| Type | On FF |
|---|---|
| `Schedule` | One of the function's schedules, as an EventBridge rule: its `Schedule`, `rate(…)` or `cron(…)`, in UTC, as EventBridge reads it; `Input`, JSON text, the function's event, else EventBridge's Scheduled Event; `State`, `ENABLED` or `DISABLED`, or `Enabled`; `Description`; and `Name`, the schedule's, else the event's key. `RetryPolicy` and `DeadLetterConfig` are outside: FF's schedules run the function, retried as an asynchronous call is |
| `ScheduleV2` | The same, as EventBridge Scheduler's schedule: its `ScheduleExpression` in UTC, its `ScheduleExpressionTimezone` `UTC` alone; `at(…)`, a run once, is outside |
| `SQS` | The function reading a queue: `Queue`, the queue's ARN, `!GetAtt <queue>.Arn` of one of the template's, else one of the account's, `arn:aws:sqs:<region>:<account>:<name>`, which `!Sub arn:aws:sqs:${AWS::Region}:${AWS::AccountId}:<name>` gives; `BatchSize`, `MaximumBatchingWindowInSeconds`, 1 to 300 for over 10 messages, `FunctionResponseTypes`, `ReportBatchItemFailures`, `ScalingConfig`'s `MaximumConcurrency`, `FilterCriteria`, a list of `Filters`, five at most, each its `Pattern`, one of EventBridge's as a JSON text, checked before any change, and `Enabled`, Lambda's defaults where left out. From a FIFO queue, `BatchSize` is 10 at most and there is no window, as on Lambda. A function reads a queue once, as on Lambda. |
| `SNS` | The function called with each message of a topic: `Topic`, the topic's ARN, `!Ref` of one of the template's, else one of the account's, `arn:aws:sns:<region>:<account>:<name>`; `FilterPolicy` and `FilterPolicyScope`, which messages it gets; `RedrivePolicy`, the queue that gets what can't be delivered. With `AutoPublishAlias` the topic calls the alias. `SqsSubscription: true` puts a queue between them, which SAM makes, `<function><event>Queue`, a FIFO one when the topic is a FIFO topic of the template, and the function reads it ten messages at a time; given a `QueueArn` and its `QueueUrl`, it is that queue, with a `BatchSize` of 10 at most. A FIFO topic's messages reach a function through a queue alone, as on AWS. `Region` is outside: FF has one |
| `HttpApi` | Its routes go to the function's URL, made with `AuthType: NONE` if the function has no `FunctionUrlConfig`: each path and method reaches the function, whose code reads them in the event's `rawPath` and `requestContext.http.method`, its `routeKey` `$default`. `TimeoutInMillis` is left, the function's `Timeout` being its own. One function's `HttpApi` events alone, of `PayloadFormatVersion` `2.0`; `ApiId`, `Auth` and `RouteSettings` are outside |
| `S3` | A notification of its bucket, one of the template's, `!Ref` of it, as SAM writes it in the bucket's `NotificationConfiguration`: `Events`, one of S3's event types or a list of them, those FF's buckets send, `s3:ObjectCreated:*` and its `Put`, `Post`, `Copy` and `CompleteMultipartUpload`, `s3:ObjectRemoved:*` and its `Delete` and `DeleteMarkerCreated`; `Filter`'s `S3Key` `Rules`, a `prefix` and a `suffix`, once each. With `AutoPublishAlias` the bucket calls the alias. As on AWS, the function can't `!Ref` that bucket: CloudFormation refuses the circle, which `sam validate --lint` says, where FF would take it |

An event's `BatchSize`, `MaximumBatchingWindowInSeconds` and `Enabled` are a number and a boolean, not text, as SAM's
transform takes them, where CloudFormation would take text. With `AutoPublishAlias`, each schedule runs the alias and
the alias reads each queue, as SAM's events call it. Before any change, `ff deploy` reads each expression with FF's own
parser and looks for each queue a function reads, and each function, queue and topic that a bucket tells or a
subscription names, which the template doesn't make; two of a bucket's notifications that could both take one event are refused, as S3 refuses them as ambiguous:
what it wouldn't take is in its one refusal. A schedule or a queue's reader of the function made outside the template,
with `ff schedule` or `ff event-sources`, stays as it is; a bucket's notifications are the template's, its own and its
functions' `S3` events, and those `ff buckets notify` added go.

## Other resources

| Type | On FF |
|---|---|
| `AWS::Lambda::Permission` | Kept without effect: a function's URL, and its account's buckets and queues, call it with no permission |
| `AWS::SQS::Queue` | A queue, made before the functions, each dead-letter queue first, and changed by what differs: `QueueName`, else the stack's last, else a name CloudFormation's way, `<stack>-<logical ID>-<12 letters and digits>` within SQS's 80 characters; `VisibilityTimeout`, `MessageRetentionPeriod`, `DelaySeconds`, `MaximumMessageSize` and `ReceiveMessageWaitTimeSeconds`, SQS's defaults where left out, as CloudFormation sets back an attribute removed; `RedrivePolicy`, its `deadLetterTargetArn` another queue of the account, the template's or not, and its `maxReceiveCount`, 1 to 1000, a circle of dead-letter queues refused, as CloudFormation refuses one; `RedriveAllowPolicy`, which queues may use it as their dead-letter queue: its `redrivePermission`, `allowAll`, `denyAll` or `byQueue`, with 1 to 10 `sourceQueueArns`, written with `!Sub`, as `!GetAtt` from both queues would go round in a circle; `Tags`, CloudFormation's list of `Key` and `Value`. `!Ref` of it and `!GetAtt <queue>.QueueUrl` give its URL: in a function's variables the one functions reach inside the cluster, which AWS's SDKs send to, in `Outputs` the public one; `Arn` and `QueueName` the rest. A name the account has outside the stack is refused, as CloudFormation refuses a name that exists. `FifoQueue: true` makes a FIFO queue, within the plan's `fifoQueues`: its `QueueName` ends with `.fifo`, as does the name a stack gives it; `ContentBasedDeduplication`, `DeduplicationScope` and `FifoThroughputLimit`, which FF keeps without effect, are its own, refused on a standard queue; its dead-letter queue is a FIFO queue too, and a standard queue's a standard one. A queue doesn't change its type: with `FifoQueue` added or removed, it is another queue, and the one before goes, as on AWS |
| `AWS::SQS::QueuePolicy` | Given to each of the template's queues it names, as the queue's policy, which FF keeps without effect: on FF a queue's own account sends to it. Its `PolicyDocument` is a map with a `Statement`, 20 KB at most; one that names what FF doesn't know before the deploy, such as a role of IAM's, isn't sent, and the queue keeps the policy it has. A queue whose policy the template no longer has loses it |
| `AWS::SNS::Topic` | A topic, made after the queues and before the functions, and changed by what differs: `TopicName`, else the stack's last, else a name CloudFormation's way within SNS's 256 characters; `DisplayName`, `SignatureVersion` and `MaximumMessageSize`, SNS's defaults where left out; `Tags`. `Subscription` lists what is subscribed to it, a `Protocol` and an `Endpoint` each, as in the next row. `FifoTopic: true` makes a FIFO topic, its name ending with `.fifo`, with its `ContentBasedDeduplication` and its `FifoThroughputScope`; like a queue, a topic doesn't change its type. `!Ref` of it and `TopicArn` give its ARN, `TopicName` its name. Within the plan's `topics`, 0 until FF gives the account some. `TracingConfig` is `PassThrough`; `KmsMasterKeyId`, `ArchivePolicy`, `DataProtectionPolicy` and `DeliveryStatusLogging` are outside |
| `AWS::SNS::Subscription` | What gets a topic's messages, made once the functions are: `TopicArn`, a topic of the account; `Protocol`, `sqs`, `lambda` or `https`, and `Endpoint`, a queue's or a function's ARN, or an address, which gets no message before it confirms, within two days; `FilterPolicy`, read before any change as SNS reads one, and `FilterPolicyScope`; `RawMessageDelivery`; `RedrivePolicy`'s `deadLetterTargetArn`; and an address's `DeliveryPolicy`. Of a standard topic, standard queues alone, and of a FIFO topic, queues alone. SNS keeps one subscription of an endpoint to a topic: one the account has already becomes the stack's, and two in a template are refused. `!Ref` and `Arn` give its ARN, in `Outputs` alone. `Region`, `ReplayPolicy` and `SubscriptionRoleArn` are outside |
| `AWS::SNS::TopicPolicy` | Given to each of the template's topics it names, as the topic's policy, which FF keeps without effect, as a queue's is |
| `AWS::S3::Bucket` | A bucket, made first, and changed by what differs: `BucketName`, else the stack's last, else a name CloudFormation's way in lower case, `<stack>-<logical id>-<12 letters and digits>` within S3's 63 characters, without dots on FF; `Tags`, CloudFormation's list; `WebsiteConfiguration`, its `IndexDocument` and `ErrorDocument`: the bucket a site, which `ff sites deploy` fills, no longer one when the template has none, its single-page app's setting, `ff sites deploy --spa`, kept, as a template can't say it; `NotificationConfiguration`'s `LambdaConfigurations`, `QueueConfigurations` and `TopicConfigurations`, each an `Event`, a `Function`, a `Queue` or a `Topic` of the account by its ARN, and a `Filter` as an `S3` event's, those of one destination and one filter one configuration on FF, as S3's API takes them, put whole with the functions' `S3` events once the functions are made. `!Ref` gives its name, `Arn` its ARN, `DomainName` and `RegionalDomainName` its host under FF's S3 endpoint, and `WebsiteURL`, in `Outputs`, its site's address, which FF's API gives once the site is made. A name the account has outside the stack is refused before any change; one another account has, as a bucket's name is its own across FF, when the bucket is made, before anything else. A bucket is deleted empty, as CloudFormation deletes one: with files, the deploy or `ff delete-stack` stops there, saying how to go on. `PublicAccessBlockConfiguration` is kept without effect |
| `AWS::S3::BucketPolicy` | Kept without effect: on FF a bucket's own account reaches it, and its website configuration alone makes its files public |
| `AWS::Lambda::Function`, `Url`, `Alias`, `Version`, `EventInvokeConfig`, `EventSourceMapping` | Outside: SAM's function gives each, by its `CodeUri`, `FunctionUrlConfig`, `AutoPublishAlias`, `EventInvokeConfig` and `SQS` event |
| `AWS::Events::Rule`, `AWS::Scheduler::Schedule` | Outside: a function's `Schedule` or `ScheduleV2` event makes its schedule |
| `AWS::IAM::…` | Outside: FF has no IAM |
| `AWS::Serverless::LayerVersion`, `AWS::Lambda::LayerVersion` | Outside: FF has no layers |
| `AWS::Serverless::SimpleTable`, `AWS::DynamoDB::…` | Outside: FF's databases are PostgreSQL's, made with `ff db create` beside the template |
| `AWS::Serverless::Api`, `AWS::Serverless::HttpApi`, `AWS::ApiGateway::…`, `AWS::ApiGatewayV2::…` | Outside: a function's `FunctionUrlConfig` gives it a URL |
| `AWS::SNS::TopicInlinePolicy` | Outside: a topic's policy is an `AWS::SNS::TopicPolicy` |
| `AWS::Serverless::StateMachine`, `AWS::StepFunctions::…` | Outside: FF has no Step Functions |
| `AWS::Serverless::Application`, `AWS::CloudFormation::Stack` | Outside: each template is deployed on its own |

## The stack FF keeps

A deploy keeps the stack in FF: each logical ID with its type and the FF resource it made, by SAM's names, `<function>`,
`<function>Url`, `<function>Alias<alias>`, `<function>EventInvokeConfig` and `<function><event>`, an event's schedule,
reading of a queue or subscription to a topic, each queue, topic, subscription and bucket by its logical ID, those a
topic lists as `<topic>Subscription<n>`, and each permission and each queue's, topic's and bucket's policy, kept without
effect; the template's SHA-256, and the parameters' values, a `NoEcho` one left out. The next deploy
changes what the template changed and deletes, after asking (`--yes` in a script), what it no longer has, last: the
subscriptions, then the functions, the buckets, the topics and the queues, as CloudFormation cleans up. `ff get` and the console name a
function's stack, and `ff delete-stack` deletes it with what it made.

**A resource's `DeletionPolicy: Retain`** leaves what it made in the account, out of the stack, once the template has it
no more and at `ff delete-stack`, as CloudFormation does with the policy of the template it was made by. A function's
URL, alias, settings and events follow the function's policy, as SAM gives them its. **`UpdateReplacePolicy: Retain`**
does the same for what a new name replaces, a function given another `FunctionName`, a queue another `QueueName`, a
topic another `TopicName`, a bucket another `BucketName` or a schedule another `Name`, by the
new template's policy. What is left is the account's, as any function made with `ff`: a template that names it again is
refused, as CloudFormation refuses a name that exists, until `ff delete` deletes it or the template names another.

## The templates `ff init` writes

`ff init <name> --template <template> --runtime nodejs|python` writes an app inside the subset, with its code, its tests
and a README for here, FF and AWS ([the guide's "Templates"](getting-started.md#templates)). What of the subset each
uses:

- `sam`: `sam init`'s hello world, above: one function and its `FunctionUrlConfig`.
- `rest-api`: `Globals`; one function at its URL, its `Cors` for one origin, the parameter `AllowedOrigin` in its
  `AllowOrigins`; `DATABASE_URL`, FF's secret, out of the template.
- `cron-job`: a `Schedule` event, `cron(0 6 * * ? *)`; a bucket named CloudFormation's way, `!Ref` in `S3CrudPolicy`; a
  queue kept 14 days (`MessageRetentionPeriod`), the destination of `EventInvokeConfig`'s `OnFailure`.
- `queue-worker`: two functions, one at its URL sending to the queue (`SQSSendMessagePolicy`), the other reading it by
  its `SQS` event, `BatchSize` and `ReportBatchItemFailures`; the queue's `RedrivePolicy` to a dead-letter queue; the
  parameter `JobsVisibilityTimeout`, a `Number`, its `VisibilityTimeout`.
- `fan-out`: an `AWS::SNS::Topic`; two `AWS::SNS::Subscription`s of queues, `RawMessageDelivery`, one with a
  `FilterPolicy` of the message's text (`FilterPolicyScope: MessageBody`); two functions, each reading its queue by an
  `SQS` event with `ReportBatchItemFailures`; one dead-letter queue for both queues; an `AWS::SQS::QueuePolicy`, kept
  without effect; the parameter `RetryAfterSeconds`, a `Number`, the queues' `VisibilityTimeout`.
- `site-with-api`: one function at its URL, its `Cors` for any origin; a bucket for its entries, `!Ref` in its
  variables; a bucket with `WebsiteConfiguration` and its `AWS::S3::BucketPolicy`, kept without effect, the site's
  `WebsiteURL` in `Outputs`.
- `image-resize`: an `S3` event for `s3:ObjectCreated:*`, its `Filter` the prefix `uploads/`; the bucket's `BucketName`
  made with `!Sub` from the stack's name and `AWS::AccountId`, as its `S3CrudPolicy` names it.
- `webhook`: one function at its URL; three `String` parameters in its `Environment`, two empty unless given;
  `DATABASE_URL` and `KONNECT_API_KEY`, FF's secrets, out of the template, and on AWS parameters with `NoEcho`.

## Checking a template

`ff doctor template.yaml` reads it as `ff deploy` does, with the parameters' values `sam deploy` would take: what is
outside the subset is a warning, since AWS takes it, and what CloudFormation would refuse an error. AWS's own linter
checks it too, with one of AWS's regions, since FF's isn't in its list:

```bash
sam validate --lint --region eu-west-3
```

Every SAM template the repository keeps, the fixtures of `ff`'s tests, `ff init`'s templates and the one `ff export`
writes among them, passes it in the unit tests (`hack/test-sam-fixtures.sh`).

## A template `ff export` wrote

`ff export` writes its template inside the subset, and `ff deploy` takes it back, on FF, in another account too: the
same functions, with their code, settings, variables and URLs, the same queues, with their attributes and their
readers, the same topics, with their subscriptions and filters, and the same buckets, with their notifications, which
the `ff` suite compares through FF's API. What differs is what differs on AWS:

1. **The buckets' names** are parameters, as a bucket's name is its own across FF: give each another. A function's
   variable that held a bucket's name takes its parameter, one that held a queue's name, URL or ARN the queue's own, and
   one that held a topic's ARN the topic's.
2. **The secrets** are variables, their values the ones `secrets.template.env` asks for, as Lambda has no other: to
   keep one a secret on FF, take it out of the template and give it with `ff secrets set`.
3. **The schedules** are off until `ScheduleState` is `ENABLED`, so that none runs in both places.
4. **An alias that named `$LATEST`** is the function's `AutoPublishAlias`: the deploy publishes a version and points
   the alias at it, and the function's queues and buckets call the alias, as SAM's events do. An alias that names a
   version, and its own URL, stay out, as `MIGRATION.md` says, with the commands that make them.
5. **An https address subscribed to a topic** confirms again, as it does on AWS. One that never confirmed stays out, and
   so does a subscription whose filter has a null, which CloudFormation takes none of: `MIGRATION.md` names each.
