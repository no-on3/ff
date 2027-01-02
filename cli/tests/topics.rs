//! `ff topics` against a scripted API: a topic's ARN and attributes; a queue and a function subscribed by their
//! names, found before the subscription is asked for, and an address as it is; filters read from a file; a message
//! published from stdin with attributes of a type; a subscription changed and deleted by its ID or its ARN; what SNS
//! wouldn't take refused before any call; the API's refusals in its words.

mod common;

use common::{Reply, Server, ff, with_key};
use predicates::prelude::*;
use serde_json::{Value, json};

const ACCOUNT: &str = "000000000001";
const ID: &str = "0d6bd1b5-6c5c-4c7e-9df4-5b1b7e7a3a51";

fn arn(service: &str, rest: &str) -> String {
    format!("arn:aws:{service}:tn-tunis-1:{ACCOUNT}:{rest}")
}

fn topic(name: &str) -> Value {
    json!({
        "name": name,
        "arn": arn("sns", name),
        "fifoTopic": name.ends_with(".fifo"),
        "contentBasedDeduplication": false,
        "fifoThroughputScope": "Topic",
        "displayName": "",
        "signatureVersion": "1",
        "maximumMessageSize": 262_144,
        "deliveryPolicy": null,
        "policy": null,
        "subscriptions": { "confirmed": 2, "pending": 1, "deleted": 0 },
        "createdAt": "2027-01-02T08:00:00.000Z",
        "updatedAt": "2027-01-02T08:00:00.000Z"
    })
}

fn subscription(protocol: &str, endpoint: &str) -> Value {
    json!({
        "id": ID,
        "arn": arn("sns", &format!("orders:{ID}")),
        "topic": "orders",
        "protocol": protocol,
        "endpoint": endpoint,
        "status": "confirmed",
        "rawMessageDelivery": false,
        "filterPolicy": null,
        "filterPolicyScope": "MessageAttributes",
        "deliveryPolicy": null,
        "deadLetterQueueArn": null,
        "createdAt": "2027-01-02T08:00:00.000Z"
    })
}

fn queue(name: &str) -> Value {
    json!({
        "name": name,
        "url": format!("https://sqs.example.tn/{ACCOUNT}/{name}"),
        "arn": arn("sqs", name),
        "visibilityTimeout": 30,
        "messageRetentionPeriod": 345_600,
        "delaySeconds": 0,
        "maximumMessageSize": 1_048_576,
        "receiveMessageWaitTimeSeconds": 0,
        "redrivePolicy": null,
        "messages": { "available": 0, "inFlight": 0, "delayed": 0 },
        "sizeBytes": 0,
        "createdAt": "2026-10-24T08:00:00.000Z",
        "updatedAt": "2026-10-24T08:00:00.000Z"
    })
}

fn function(name: &str) -> Value {
    json!({ "id": "f1", "name": name, "runtime": "python", "code": "", "memory": 128, "timeout": 5, "status": "ACTIVE",
            "minInstances": 0, "maxInstances": 3, "scaleToZero": true, "createdAt": "2026-10-21T09:00:00.000Z", "updatedAt": "2026-10-21T09:00:00.000Z" })
}

fn calls(api: &Server) -> Vec<String> {
    api.requests().iter().map(|request| format!("{} {}", request.method, request.path)).collect()
}

fn body(api: &Server, index: usize) -> Value {
    serde_json::from_str(&api.requests()[index].body).unwrap()
}

#[test]
fn create_sends_the_attributes_its_flags_give_and_fifo_adds_the_names_ending() {
    let api = Server::start(vec![Reply::json(201, topic("orders")), Reply::json(201, topic("payments.fifo"))]);
    let dir = with_key(&api.url);

    ff(&dir)
        .args(["topics", "create", "orders", "--display-name", "Orders", "--signature-version", "2"])
        .assert()
        .success()
        .stdout(format!(
            "orders made\narn                 arn:aws:sns:tn-tunis-1:{ACCOUNT}:orders\n\
             `ff topics subscribe orders --queue <queue>` sends its messages to a queue; `ff keys create --topic orders` \
             makes an access key for AWS's SDKs and CLI\n"
        ));
    ff(&dir)
        .args([
            "topics",
            "create",
            "payments",
            "--fifo",
            "--content-based-deduplication",
            "--deduplication-scope",
            "message-group",
        ])
        .assert()
        .success();
    assert_eq!(calls(&api), ["POST /topics", "POST /topics"]);
    assert_eq!(body(&api, 0), json!({ "name": "orders", "displayName": "Orders", "signatureVersion": "2" }));
    assert_eq!(
        body(&api, 1),
        json!({ "name": "payments.fifo", "contentBasedDeduplication": true, "fifoThroughputScope": "MessageGroup" })
    );
}

#[test]
fn what_sns_wouldnt_take_is_refused_before_any_call() {
    let api = Server::start(vec![]);
    let dir = with_key(&api.url);

    for (args, words) in [
        (vec!["create", ".fifo"], "as SNS names topics, a FIFO topic's ending with .fifo"),
        (vec!["create", "my news"], "can't be a topic's name: 1 to 256 letters, digits, hyphens and underscores"),
        (vec!["create", "news", "--content-based-deduplication"], "news is a standard one"),
        (vec!["set", "news"], "Say what changes: --display-name"),
        (vec!["set", "news", "--delivery-policy", "[]"], "--delivery-policy takes a JSON object, or @file with one"),
        (vec!["publish", "news", "x", "--attribute", "nameless"], "--attribute takes NAME=VALUE, or NAME:TYPE=VALUE"),
        (vec!["subscribe", "news", "--queue", "my queue"], "can't be a queue's name"),
        (
            vec!["subscribe", "news", "--https", "http://shop.example.tn"],
            "--https takes an address that starts with https://",
        ),
        (
            vec!["subscribe", "news", "--queue", "mail", "--filter", "{"],
            "--filter takes a JSON object, or @file with one",
        ),
        (vec!["set-subscription", ID], "Say what changes: --raw, --filter or --no-filter"),
        (vec!["set-subscription", "mail", "--raw"], "\"mail\" is no subscription's ID: a UUID"),
        (vec!["unsubscribe", &arn("sns", "news"), "--yes"], "is no subscription's ID"),
        (vec!["delete", "news"], "ff topics delete asks first, and there is no terminal to ask in: say --yes"),
    ] {
        ff(&dir).arg("topics").args(&args).assert().code(2).stderr(predicate::str::contains(words));
    }
    // What gets the messages is one thing, and one.
    for args in [vec!["subscribe", "news"], vec!["subscribe", "news", "--queue", "mail", "--function", "mail"]] {
        ff(&dir).arg("topics").args(&args).assert().code(2);
    }
    ff(&dir).args(["topics", "set", "news", "--max-message-size", "1023"]).assert().code(2);
    assert!(api.requests().is_empty());
}

#[test]
fn list_counts_each_topics_subscriptions_and_get_shows_one_in_words() {
    let mut fifo = topic("payments.fifo");
    fifo["contentBasedDeduplication"] = json!(true);
    let api = Server::start(vec![
        Reply::json(200, json!([topic("orders"), fifo.clone()])),
        Reply::json(200, json!([])),
        Reply::json(200, fifo),
    ]);
    let dir = with_key(&api.url);

    ff(&dir).args(["topics", "list"]).assert().success().stdout(
        "NAME           TYPE      SUBSCRIPTIONS  PENDING  CREATED (UTC)\n\
         orders         standard  2              1        2027-01-02 08:00:00\n\
         payments.fifo  FIFO      2              1        2027-01-02 08:00:00\n",
    );
    ff(&dir)
        .args(["topics", "list"])
        .assert()
        .success()
        .stdout("The account has no topic: `ff topics create <name>` makes one\n");
    ff(&dir).args(["topics", "get", "payments.fifo"]).assert().success().stdout(format!(
        "payments.fifo\ntype                FIFO\narn                 arn:aws:sns:tn-tunis-1:{ACCOUNT}:payments.fifo\n\
         subscriptions       2, and 1 waiting for its address to confirm it\n\
         signature           version 1, with SHA1\nlargest message     262144 bytes\n\
         delivery policy     SNS's own: three more tries at an address, twenty seconds apart\n\
         repeats known       by their deduplication ID, or their text when published without one, in the whole topic\n\
         created             2027-01-02 08:00:00 UTC\n"
    ));
    assert_eq!(calls(&api), ["GET /topics", "GET /topics", "GET /topics/payments.fifo"]);
}

#[test]
fn set_changes_what_is_given_and_takes_sns_s_own_delivery_policy_back_with_null() {
    let api = Server::start(vec![Reply::json(200, topic("orders")), Reply::json(200, topic("orders"))]);
    let dir = with_key(&api.url);
    let policy = dir.path().join("delivery.json");
    std::fs::write(&policy, r#"{"http": {"defaultHealthyRetryPolicy": {"numRetries": 10}}}"#).unwrap();

    ff(&dir)
        .args(["topics", "set", "orders", "--display-name", "", "--delivery-policy"])
        .arg(format!("@{}", policy.display()))
        .assert()
        .success()
        .stdout(predicate::str::starts_with("orders changed\nsignature           version 1"));
    ff(&dir).args(["topics", "set", "orders", "--no-delivery-policy"]).assert().success();
    assert_eq!(calls(&api), ["PATCH /topics/orders", "PATCH /topics/orders"]);
    assert_eq!(
        body(&api, 0),
        json!({ "displayName": "", "deliveryPolicy": { "http": { "defaultHealthyRetryPolicy": { "numRetries": 10 } } } })
    );
    assert_eq!(body(&api, 1), json!({ "deliveryPolicy": null }));
}

#[test]
fn a_queue_is_subscribed_by_its_name_with_its_filter_and_its_dead_letter_queue() {
    let mut made = subscription("sqs", &arn("sqs", "mail"));
    made["rawMessageDelivery"] = json!(true);
    made["filterPolicy"] = json!({ "store": ["tunis"] });
    made["deadLetterQueueArn"] = json!(arn("sqs", "mail-failed"));
    let api = Server::start(vec![
        Reply::json(200, queue("mail")),
        Reply::json(200, queue("mail-failed")),
        Reply::json(201, made),
    ]);

    ff(&with_key(&api.url))
        .args(["topics", "subscribe", "orders", "--queue", "mail", "--raw", "--filter", r#"{"store": ["tunis"]}"#])
        .args(["--dead-letter-queue", "mail-failed"])
        .assert()
        .success()
        .stdout(format!(
            "subscribed to orders\nid                  {ID}\nto                  queue mail\n\
             gets                attributes {{\"store\":[\"tunis\"]}}\nas                  the message alone\n\
             dead letters        to mail-failed\n"
        ));
    assert_eq!(calls(&api), ["GET /queues/mail", "GET /queues/mail-failed", "POST /topics/orders/subscriptions"]);
    assert_eq!(
        body(&api, 2),
        json!({
            "protocol": "sqs",
            "endpoint": arn("sqs", "mail"),
            "rawMessageDelivery": true,
            "filterPolicy": { "store": ["tunis"] },
            "deadLetterQueueArn": arn("sqs", "mail-failed")
        })
    );
}

#[test]
fn a_function_is_subscribed_by_its_name_or_an_aliass_and_one_that_isnt_there_is_refused() {
    let live = arn("lambda", "function:mail:live");
    let api = Server::start(vec![
        Reply::json(200, json!([function("mail")])),
        Reply::json(200, topic("orders")),
        Reply::json(201, subscription("lambda", &live)),
        Reply::json(200, json!([])),
    ]);
    let dir = with_key(&api.url);

    ff(&dir)
        .args(["topics", "subscribe", "orders", "--function", "mail:live", "--filter-scope", "body"])
        .assert()
        .success()
        .stdout(predicate::str::contains("to                  function mail:live\ngets                every message\nas                  SNS's event\n"));
    assert_eq!(calls(&api), ["GET /functions?name=mail", "GET /topics/orders", "POST /topics/orders/subscriptions"]);
    assert_eq!(body(&api, 2), json!({ "protocol": "lambda", "endpoint": live, "filterPolicyScope": "MessageBody" }));
    ff(&dir)
        .args(["topics", "subscribe", "orders", "--function", "mial"])
        .assert()
        .code(3)
        .stderr(predicate::str::contains("There is no function named \"mial\" in the account"));
}

#[test]
fn an_address_is_subscribed_as_it_is_and_waits_to_confirm() {
    let mut made = subscription("https", "https://shop.example.tn/hook");
    made["status"] = json!("pending");
    let api = Server::start(vec![
        Reply::json(201, made.clone()),
        Reply::json(200, json!([made])),
        Reply::json(200, json!([])),
    ]);
    let dir = with_key(&api.url);

    ff(&dir)
        .args(["topics", "subscribe", "orders", "--https", "https://shop.example.tn/hook"])
        .assert()
        .success()
        .stdout(predicate::str::ends_with(
            "status              pending: FF has asked the address to confirm it, and it gets no message until it does, within two days\n",
        ));
    assert_eq!(body(&api, 0), json!({ "protocol": "https", "endpoint": "https://shop.example.tn/hook" }));
    ff(&dir).args(["topics", "subscriptions", "orders"]).assert().success().stdout(format!(
        "{:<36}  TO                            STATUS   RAW  DEAD LETTERS TO  GETS\n\
         {ID}  https://shop.example.tn/hook  pending  no   -                every message\n",
        "ID"
    ));
    ff(&dir)
        .args(["topics", "subscriptions", "orders"])
        .assert()
        .success()
        .stdout("orders has no subscription: its messages go nowhere until `ff topics subscribe orders` makes one\n");
}

#[test]
fn publish_takes_its_message_from_stdin_with_typed_attributes_and_a_fifo_topics_place() {
    let api = Server::start(vec![
        Reply::json(201, json!({ "messageId": "5b3d1c1e-6a35-4a5e-9d6a-0c5f6f0b6a11" })),
        Reply::json(
            201,
            json!({ "messageId": "5b3d1c1e-6a35-4a5e-9d6a-0c5f6f0b6a12", "sequenceNumber": "00000000000000001042" }),
        ),
    ]);
    let dir = with_key(&api.url);

    ff(&dir)
        .args(["topics", "publish", "orders", "-", "--subject", "A new order"])
        .args(["--attribute", "store=tunis", "--attribute", "price:Number=12"])
        .write_stdin("{\"order\": 42}")
        .assert()
        .success()
        .stdout("published 5b3d1c1e-6a35-4a5e-9d6a-0c5f6f0b6a11 to orders\n");
    ff(&dir)
        .args(["topics", "publish", "payments.fifo", r#"{"default": "paid"}"#, "--per-protocol"])
        .args(["--group", "customer-42", "--deduplication-id", "payment-7"])
        .assert()
        .success()
        .stdout("published 5b3d1c1e-6a35-4a5e-9d6a-0c5f6f0b6a12 to payments.fifo, number 00000000000000001042\n");
    assert_eq!(calls(&api), ["POST /topics/orders/publish", "POST /topics/payments.fifo/publish"]);
    assert_eq!(
        body(&api, 0),
        json!({
            "message": "{\"order\": 42}",
            "subject": "A new order",
            "attributes": {
                "store": { "dataType": "String", "stringValue": "tunis" },
                "price": { "dataType": "Number", "stringValue": "12" }
            }
        })
    );
    assert_eq!(
        body(&api, 1),
        json!({
            "message": "{\"default\": \"paid\"}",
            "messageStructure": "json",
            "messageGroupId": "customer-42",
            "deduplicationId": "payment-7"
        })
    );
}

#[test]
fn a_subscription_changes_by_its_id_or_its_arn_and_what_is_taken_away_is_null() {
    let mail = subscription("sqs", &arn("sqs", "mail"));
    let api =
        Server::start(vec![Reply::json(200, mail.clone()), Reply::json(200, mail), Reply::json(204, Value::Null)]);
    let dir = with_key(&api.url);

    ff(&dir)
        .args(["topics", "set-subscription", ID, "--raw=false", "--filter", r#"{"store": ["sfax"]}"#])
        .assert()
        .success()
        .stdout(predicate::str::starts_with(format!("subscription to orders changed\nid                  {ID}\n")));
    ff(&dir)
        .args(["topics", "set-subscription", &arn("sns", &format!("orders:{ID}"))])
        .args(["--no-filter", "--no-delivery-policy", "--no-dead-letter-queue"])
        .assert()
        .success();
    ff(&dir)
        .args(["topics", "unsubscribe", ID, "--yes"])
        .assert()
        .success()
        .stdout(format!("deleted the subscription {ID}\n"));
    let path = format!("/subscriptions/{ID}");
    assert_eq!(calls(&api), [format!("PATCH {path}"), format!("PATCH {path}"), format!("DELETE {path}")]);
    assert_eq!(body(&api, 0), json!({ "rawMessageDelivery": false, "filterPolicy": { "store": ["sfax"] } }));
    assert_eq!(body(&api, 1), json!({ "filterPolicy": null, "deliveryPolicy": null, "deadLetterQueueArn": null }));
}

#[test]
fn metrics_show_a_row_per_period_and_the_apis_own_json() {
    let answer = json!({
        "period": 3600, "start": "2027-01-02T07:00:00.000Z", "end": "2027-01-02T09:00:00.000Z",
        "timestamps": ["2027-01-02T07:00:00.000Z", "2027-01-02T08:00:00.000Z"],
        "metrics": {
            "NumberOfMessagesPublished": { "Sum": [3, 0] },
            "NumberOfNotificationsDelivered": { "Sum": [5, 0] },
            "NumberOfNotificationsFailed": { "Sum": [1, 2] },
            "NumberOfNotificationsFilteredOut": { "Sum": [3, 0] },
            "NumberOfNotificationsRedrivenToDlq": { "Sum": [0, 1] },
            "PublishSize": { "Average": [700.5, null], "Maximum": [1536, null] }
        }
    });
    let api = Server::start(vec![Reply::json(200, answer.clone()), Reply::json(200, answer)]);
    let dir = with_key(&api.url);

    ff(&dir).args(["topics", "metrics", "orders", "--period", "3600", "--since", "2h"]).assert().success().stdout(
        "TIME (UTC)           PUBLISHED  LARGEST  DELIVERED  FAILED  FILTERED OUT  DEAD LETTERS\n\
         2027-01-02 07:00:00  3          1.5 KB   5          1       3             0\n\
         2027-01-02 08:00:00  0          -        0          2       0             1\n\
         orders for 2h, a point each 1h: published 3; copies delivered 5, failed 3, filtered out 3, sent to a dead-letter queue 1\n",
    );
    let path = &api.requests()[0].path;
    assert!(path.starts_with("/topics/orders/metrics?period=3600&start=20"), "{path}");
    ff(&dir)
        .args(["topics", "metrics", "orders", "--output", "json"])
        .assert()
        .success()
        .stdout(predicate::str::contains("\"Average\""));
}

#[test]
fn the_apis_refusals_come_in_its_words_and_a_topic_is_deleted_when_a_script_says_yes() {
    let api = Server::start(vec![
        Reply::json(404, json!({ "statusCode": 404, "message": "No topic named orders" })),
        Reply::json(400, json!({ "statusCode": 400, "message": "Invalid parameter: TopicArn" })),
        Reply::json(204, Value::Null),
    ]);
    let dir = with_key(&api.url);

    ff(&dir)
        .args(["topics", "get", "orders"])
        .assert()
        .failure()
        .stderr(predicate::str::contains("No topic named orders"));
    ff(&dir)
        .args(["topics", "publish", "orders", "x"])
        .assert()
        .failure()
        .stderr(predicate::str::contains("Invalid parameter: TopicArn"));
    ff(&dir).args(["topics", "delete", "orders", "--yes"]).assert().success().stdout("deleted the topic orders\n");
    assert_eq!(calls(&api), ["GET /topics/orders", "POST /topics/orders/publish", "DELETE /topics/orders"]);
}
