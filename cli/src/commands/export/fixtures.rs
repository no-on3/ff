//! An account for the export's tests, read as the API answers: three functions, one with a name
//! from before Lambda's rule, two with what their keys used; three queues, a topic, a bucket with
//! events and a site, a database, a cache and a mail domain.

use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use super::account::{Account, AliasUrl, BucketRecord, FunctionRecord, TopicRecord};
use super::roles::KeyUse;

const ACCOUNT: &str = "123456789012";
const AT: &str = "2026-10-21T09:00:00.000Z";

fn read<T: DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).expect("the API's answer")
}

/// What a function's keys used, by service, resource and operation, seen from 2026-10-21 to 2026-10-31.
pub fn uses(rows: &[(&str, &str, &str)]) -> Vec<KeyUse> {
    rows.iter()
        .map(|(service, resource, operation)| {
            read(json!({ "service": service, "resource": resource, "operation": operation,
                         "firstDay": "2026-10-21", "lastDay": "2026-10-31" }))
        })
        .collect()
}

fn function(id: &str, name: &str, runtime: &str, settings: Value) -> Value {
    let mut function = json!({ "id": id, "name": name, "runtime": runtime, "code": "", "packageType": "inline",
                               "handler": "function.handler", "memory": 128, "timeout": 3, "status": "ACTIVE",
                               "eventFormat": "lambda", "minInstances": 0, "maxInstances": 3, "scaleToZero": true,
                               "environment": {}, "createdAt": AT, "updatedAt": AT });
    for (key, value) in settings.as_object().expect("settings") {
        function[key] = value.clone();
    }
    function
}

fn arn(service: &str, name: &str) -> String {
    match service {
        "lambda" => format!("arn:aws:lambda:tn-tunis-1:{ACCOUNT}:function:{name}"),
        _ => format!("arn:aws:{service}:tn-tunis-1:{ACCOUNT}:{name}"),
    }
}

fn queue(name: &str, visibility: u32, dead_letters: Option<&str>) -> Value {
    json!({ "name": name, "url": format!("https://sqs.ff.tn/{ACCOUNT}/{name}"), "arn": arn("sqs", name),
            "visibilityTimeout": visibility, "messageRetentionPeriod": 345_600, "delaySeconds": 0, "maximumMessageSize": 1_048_576,
            "receiveMessageWaitTimeSeconds": 0,
            "redrivePolicy": dead_letters.map(|name| json!({ "deadLetterTargetArn": arn("sqs", name), "maxReceiveCount": 5 })),
            "messages": { "available": 0, "inFlight": 0, "delayed": 0 }, "sizeBytes": 0, "createdAt": AT, "updatedAt": AT })
}

/// A topic with SNS's own settings.
fn topic(name: &str) -> Value {
    json!({ "name": name, "arn": arn("sns", name), "fifoTopic": false, "contentBasedDeduplication": false,
            "fifoThroughputScope": "Topic", "displayName": "", "signatureVersion": "1", "maximumMessageSize": 262_144,
            "deliveryPolicy": null, "policy": null, "subscriptions": { "confirmed": 0, "pending": 0, "deleted": 0 },
            "createdAt": AT, "updatedAt": AT })
}

/// A subscription confirmed, which gets every message of its topic's as SNS writes it.
fn subscription(topic: &str, protocol: &str, endpoint: &str) -> Value {
    let id = "0b7f2f0e-7c55-4c55-9f0e-4f3b6f1f2a10";
    json!({ "id": id, "arn": format!("{}:{id}", arn("sns", topic)), "topic": topic, "protocol": protocol, "endpoint": endpoint,
            "status": "confirmed", "rawMessageDelivery": false, "filterPolicy": null, "filterPolicyScope": "MessageAttributes",
            "deliveryPolicy": null, "deadLetterQueueArn": null, "createdAt": AT })
}

fn schedule(name: &str, expression: &str, input: Value, enabled: bool) -> Value {
    json!({ "id": name, "functionId": "f1", "qualifier": null, "name": name, "description": null, "expression": expression, "input": input,
            "enabled": enabled, "nextRunAt": null, "lastRunAt": null, "lastRequestId": null, "lastOutcome": null,
            "createdAt": AT, "updatedAt": AT })
}

/// A value with one field more, or changed.
fn with(mut value: Value, field: &str, given: Value) -> Value {
    value[field] = given;
    value
}

/// An alias of the function, naming `$LATEST` or a version, with a share of its calls to another.
fn alias(function: &str, name: &str, version: &str, share: Option<(&str, f64)>) -> Value {
    json!({ "aliasArn": format!("{}:{name}", arn("lambda", function)), "name": name, "functionVersion": version, "description": "",
            "routingConfig": share.map(|(other, weight)| json!({ "additionalVersionWeights": { other: weight } })),
            "revisionId": "r-1", "createdAt": AT, "updatedAt": AT })
}

/// The account, as `ff export` reads it.
pub fn shop() -> Account {
    let send_receipts = FunctionRecord {
        function: read(function(
            "f1",
            "send-receipts",
            "nodejs",
            json!({ "memory": 256, "timeout": 60,
                    "environment": { "LOG_LEVEL": "info", "ORDERS_TOPIC_ARN": arn("sns", "orders-placed") } }),
        )),
        secrets: vec!["DATABASE_URL".to_owned()],
        url: Some(read(json!({ "functionUrl": "https://abc.fn.ff.tn/", "functionId": "f1", "authType": "AWS_IAM",
                               "cors": { "allowOrigins": ["https://shop.tn"], "allowMethods": ["POST"], "maxAge": 300, "allowCredentials": null },
                               "invokeMode": "BUFFERED", "createdAt": AT, "updatedAt": AT }))),
        domains: vec!["api.shop.tn".to_owned()],
        aliases: [
            alias("send-receipts", "live", "$LATEST", None),
            alias("send-receipts", "next", "$LATEST", None),
            alias("send-receipts", "stable", "4", None),
        ]
        .into_iter()
        .map(read)
        .collect(),
        alias_urls: vec![AliasUrl {
            alias: "stable".to_owned(),
            url: read(
                json!({ "functionUrl": "https://stable.fn.ff.tn/", "functionId": "f1", "alias": "stable", "authType": "NONE",
                              "cors": null, "invokeMode": "BUFFERED", "createdAt": AT, "updatedAt": AT }),
            ),
            domains: vec!["stable.shop.tn".to_owned()],
        }],
        schedules: vec![
            read(schedule("nightly", "cron(0 2 * * ? *)", json!({ "report": true }), true)),
            read(with(schedule("weekly", "rate(7 days)", Value::Null, false), "qualifier", json!("stable"))),
        ],
        event_sources: vec![read(
            json!({ "uuid": "9a1c1b52-5c87-4e0e-9a43-0d2f6f0d6c11", "eventSourceArn": arn("sqs", "orders"),
                                          "functionArn": format!("{}:4", arn("lambda", "send-receipts")), "batchSize": 10,
                                          "maximumBatchingWindowInSeconds": 2, "functionResponseTypes": ["ReportBatchItemFailures"],
                                          "scalingConfig": { "maximumConcurrency": 5 },
                                          "filterCriteria": { "filters": [
                                              { "pattern": r#"{"body": {"kind": ["order"], "total": [{"numeric": [">", 0]}]}}"# },
                                              { "pattern": r#"{"body": ["hello"]}"# } ] },
                                          "state": "Enabled",
                                          "stateTransitionReason": "USER_INITIATED", "lastModified": AT }),
        )],
        async_config: Some(read(
            json!({ "functionArn": format!("{}:$LATEST", arn("lambda", "send-receipts")), "maximumRetryAttempts": 1,
                                        "maximumEventAgeInSeconds": null,
                                        "destinationConfig": { "onSuccess": { "destination": format!("{}:live", arn("lambda", "audit")) },
                                                               "onFailure": { "destination": arn("sqs", "failed-receipts") } },
                                        "lastModified": AT }),
        )),
        // The site, a bucket gone since, a queue gone since, the account's mail and its own.
        uses: uses(&[
            ("s3", "archive", "GetObject"),
            ("s3", "photos", "GetBucketNotificationConfiguration"),
            ("s3", "photos", "GetObject"),
            ("s3", "photos", "ListObjectsV2"),
            ("s3", "www", "PutObject"),
            ("sesv2", "", "GetAccount"),
            ("sesv2", "receipts@shop.tn", "SendEmail"),
            ("sns", "orders-placed", "Publish"),
            ("sqs", "failed-receipts", "SendMessage"),
            ("sqs", "invoices", "SendMessageBatch"),
            ("sqs", "orders", "GetQueueAttributes"),
        ]),
    };
    let make_thumbnail = FunctionRecord {
        function: read(function(
            "f2",
            "make-thumbnail",
            "python",
            json!({ "packageType": "zip", "handler": "app.handler", "memory": 512, "timeout": 30, "minInstances": 1, "maxInstances": 10 }),
        )),
        secrets: Vec::new(),
        url: None,
        domains: Vec::new(),
        aliases: vec![read(alias("make-thumbnail", "beta", "2", Some(("3", 0.1))))],
        alias_urls: Vec::new(),
        schedules: Vec::new(),
        event_sources: Vec::new(),
        async_config: None,
        uses: uses(&[
            ("s3", "", "ListBuckets"),
            ("s3", "photos", "DeleteObject"),
            ("s3", "photos", "GetObject"),
            ("s3", "photos", "PutObject"),
        ]),
    };
    let report = FunctionRecord {
        function: read(function("f3", "report.v1", "nodejs", json!({ "eventFormat": "wrapped" }))),
        secrets: Vec::new(),
        url: None,
        domains: Vec::new(),
        aliases: Vec::new(),
        alias_urls: Vec::new(),
        schedules: Vec::new(),
        event_sources: Vec::new(),
        async_config: None,
        uses: Vec::new(),
    };
    let photos = BucketRecord {
        name: "photos".to_owned(),
        notifications: read(json!({
            "lambdaFunctionConfigurations": [{ "id": "thumbnails", "events": ["s3:ObjectCreated:*"],
                                               "filter": { "key": { "filterRules": [{ "name": "prefix", "value": "in/" }, { "name": "suffix", "value": ".jpg" }] } },
                                               "lambdaFunctionArn": format!("{}:beta", arn("lambda", "make-thumbnail")) }],
            "queueConfigurations": [{ "id": "removed", "events": ["s3:ObjectRemoved:Delete", "s3:ObjectRemoved:DeleteMarkerCreated"],
                                      "queueArn": arn("sqs", "orders") }],
            "topicConfigurations": [{ "id": "copies", "events": ["s3:ObjectCreated:Copy"],
                                      "filter": { "key": { "filterRules": [{ "name": "prefix", "value": "out/" }] } },
                                      "topicArn": arn("sns", "orders-placed") }],
        })),
        website: None,
        site_domains: Vec::new(),
    };
    // Its queue gets some of its messages as they are, its function those its filter wants of their text, and a partner's
    // address every one; another address never confirmed.
    let to_queue = subscription("orders-placed", "sqs", &arn("sqs", "orders"));
    let to_queue =
        with(to_queue, "filterPolicy", json!({ "total": [{ "numeric": [">=", 0.5] }], "kind": ["new", "changed"] }));
    let to_function = subscription("orders-placed", "lambda", &format!("{}:live", arn("lambda", "send-receipts")));
    let to_function = with(to_function, "filterPolicy", json!({ "order": { "paid": [true] } }));
    let to_address = subscription("orders-placed", "https", "https://partner.tn/hooks/orders?shop=7");
    let to_address = with(to_address, "deliveryPolicy", json!({ "healthyRetryPolicy": { "numRetries": 5 } }));
    let never_confirmed = subscription("orders-placed", "https", "https://old.partner.tn/hooks");
    let orders_placed = TopicRecord {
        topic: read(with(topic("orders-placed"), "displayName", json!("Orders"))),
        subscriptions: vec![
            read(with(to_queue, "rawMessageDelivery", json!(true))),
            read(with(to_function, "filterPolicyScope", json!("MessageBody"))),
            read(with(to_address, "deadLetterQueueArn", json!(arn("sqs", "orders-dlq")))),
            read(with(never_confirmed, "status", json!("pending"))),
        ],
    };
    let www = BucketRecord {
        name: "www".to_owned(),
        notifications: read(json!({})),
        website: Some(read(
            json!({ "indexDocument": { "suffix": "index.html" }, "singlePageApp": true, "url": "https://www.site.ff.tn" }),
        )),
        site_domains: vec!["shop.tn".to_owned()],
    };
    Account {
        id: ACCOUNT.to_owned(),
        name: "Shop".to_owned(),
        functions: vec![make_thumbnail, report, send_receipts],
        queues: vec![
            read(queue("failed-receipts", 30, None)),
            read(queue("orders", 30, Some("orders-dlq"))),
            read(queue("orders-dlq", 30, None)),
        ],
        topics: vec![orders_placed],
        buckets: vec![photos, www],
        databases: vec![read(
            json!({ "id": "d1", "name": "shop", "status": "available", "host": "db.ff.tn", "port": 5432, "database": "shop",
                                     "user": "shop", "connectionUrl": "postgresql://shop@db.ff.tn:5432/shop", "sizeBytes": 52_428_800,
                                     "connections": 0, "connectionLimit": 10, "storageLimitMb": 1024, "passwordSetAt": AT, "createdAt": AT }),
        )],
        caches: vec![read(
            json!({ "name": "sessions", "status": "active", "host": "cache.ff.tn", "port": 6400, "address": "rediss://cache.ff.tn:6400",
                                  "memoryMb": 64, "bytesUsedForCache": null, "currConnections": null, "engine": "valkey 9.1",
                                  "passwordSetAt": AT, "createdAt": AT }),
        )],
        identities: vec![read(
            json!({ "identity": "shop.tn", "type": "DOMAIN", "status": "SUCCESS", "sendingEnabled": true,
                                      "dkimSelector": "ff1", "mailFromDomain": null, "mailFromVerified": false, "records": [],
                                      "verifiedAt": AT, "createdAt": AT }),
        )],
    }
}

/// The queue `orders`, to which the bucket `photos` sends its events, holding a policy that names each, the account,
/// another one, and a queue the account hasn't.
pub fn hold_a_policy(account: &mut Account) {
    let orders = account.queues.iter_mut().find(|queue| queue.name == "orders").expect("the shop's queue");
    orders.policy = Some(json!({
        "Version": "2012-10-17",
        "Statement": [
            { "Effect": "Allow", "Principal": "*", "Action": "sqs:SendMessage", "Resource": arn("sqs", "orders"),
              "Condition": { "ArnLike": { "aws:SourceArn": "arn:aws:s3:::photos" }, "StringEquals": { "aws:SourceAccount": ACCOUNT } } },
            { "Effect": "Deny", "Action": "sqs:*", "Resource": arn("sqs", "gone"),
              "Principal": { "AWS": [format!("arn:aws:iam::{ACCOUNT}:user/${{aws:username}}"), "arn:aws:iam::210987654321:root"] } },
        ],
    }));
}

/// The queue `orders-dlq`, where the dead letters of `orders` go, saying that no other queue may use it so.
pub fn allow_orders_alone(account: &mut Account) {
    let dead_letters = account.queues.iter_mut().find(|queue| queue.name == "orders-dlq").expect("the shop's queue");
    dead_letters.redrive_allow_policy =
        Some(json!({ "redrivePermission": "byQueue", "sourceQueueArns": [arn("sqs", "orders")] }));
}

/// `report.v1` sends the calls that failed for good to `failed-receipts`, which a variable of its own names by its URL
/// inside the cluster, another by its ARN.
pub fn keep_dead_letters(account: &mut Account) {
    let report = &mut account.functions.iter_mut().find(|record| record.function.name == "report.v1").unwrap().function;
    report.dead_letter_target_arn = Some(arn("sqs", "failed-receipts"));
    let environment = report.environment.get_or_insert_default();
    let url = format!("http://ff-sqs.ff-system.svc.cluster.local:3004/{ACCOUNT}/failed-receipts");
    environment.insert("FAILED_URL".to_owned(), json!(url));
    environment.insert("FAILED_ARN".to_owned(), json!(arn("sqs", "failed-receipts")));
}

/// The topic `orders-placed`, to which the bucket `photos` sends its events, with a policy of its own, which names it, the
/// queue `orders` and the account, and with a delivery policy; and a filter with a null.
pub fn hold_a_topics_policy(account: &mut Account) {
    let record = &mut account.topics[0];
    record.topic.policy = Some(json!({
        "Statement": [{ "Effect": "Allow", "Principal": { "AWS": format!("arn:aws:iam::{ACCOUNT}:root") }, "Action": "sns:Publish",
                        "Resource": arn("sns", "orders-placed"), "Condition": { "ArnEquals": { "aws:SourceArn": arn("sqs", "orders") } } }],
    }));
    record.topic.delivery_policy = Some(json!({ "http": { "defaultHealthyRetryPolicy": { "numRetries": 7 } } }));
    record.subscriptions[1].filter_policy = Some(json!({ "order": { "voucher": [null] } }));
}

/// A FIFO queue more, `steps.fifo`, and a FIFO topic of that name, which sends to it.
pub fn add_fifo(account: &mut Account) {
    let settings = [
        ("fifoQueue", json!(true)),
        ("contentBasedDeduplication", json!(true)),
        ("deduplicationScope", json!("messageGroup")),
        ("fifoThroughputLimit", json!("perMessageGroupId")),
    ];
    let steps =
        settings.into_iter().fold(queue("steps.fifo", 30, None), |queue, (field, value)| with(queue, field, value));
    account.queues.push(read(steps));
    let settings = [
        ("fifoTopic", json!(true)),
        ("contentBasedDeduplication", json!(true)),
        ("fifoThroughputScope", json!("MessageGroup")),
    ];
    let steps = settings.into_iter().fold(topic("steps.fifo"), |topic, (field, value)| with(topic, field, value));
    let to_queue = subscription("steps.fifo", "sqs", &arn("sqs", "steps.fifo"));
    account.topics.push(TopicRecord { topic: read(steps), subscriptions: vec![read(to_queue)] });
}
