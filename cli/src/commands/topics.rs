//! `ff topics create|list|get|metrics|set|publish|subscribe|subscriptions|set-subscription|unsubscribe|delete`: the
//! account's topics, as Amazon SNS's, through FF's API, which runs SNS's own operations: AWS's SDKs and CLI see the
//! same topics at FF's SNS endpoint, with a key of `ff keys create`. What a topic's messages go to is given by its
//! name, a queue's or a function's, and not by its ARN.

use std::collections::BTreeMap;
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::Context;
use super::event_sources::is_uuid;
use super::queues::{Place, Total, arn_of, bytes, message_attributes, text_of};
use crate::api::types::{function_named, qualified_name_in_arn, split_qualified};
use crate::api::{Call, Client};
use crate::cli::{SubscriberArgs, SubscriptionAttributeArgs, TopicAttributeArgs, TopicDeduplicationScope};
use crate::config::{is_fifo_topic_name, is_topic_name};
use crate::error::{Error, Kind};
use crate::table::{table, time};

/// A topic's subscriptions, as SNS counts them.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SubscriptionCounts {
    confirmed: u64,
    /// Those that wait for their address to confirm them.
    pending: u64,
    deleted: u64,
}

/// A topic, as `GET /topics` and `GET /topics/:name` answer it: SNS's attributes by their names.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Topic {
    pub(super) name: String,
    pub(super) arn: String,
    pub(super) fifo_topic: bool,
    pub(super) content_based_deduplication: bool,
    /// Where one deduplication ID is one message: `Topic` or `MessageGroup`.
    pub(super) fifo_throughput_scope: String,
    pub(super) display_name: String,
    /// `1` or `2`.
    pub(super) signature_version: String,
    pub(super) maximum_message_size: u64,
    /// Null for SNS's own, as the policy below.
    pub(super) delivery_policy: Option<Value>,
    /// SNS's Policy, kept without effect.
    pub(super) policy: Option<Value>,
    subscriptions: SubscriptionCounts,
    /// Its tags, in a topic's own answer alone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) tags: Option<BTreeMap<String, String>>,
    created_at: String,
    updated_at: String,
}

/// What gets a topic's messages, and how.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Subscription {
    pub(super) id: String,
    pub(super) arn: String,
    pub(super) topic: String,
    /// `sqs`, `lambda` or `https`.
    pub(super) protocol: String,
    /// A queue's or a function's ARN, or an address.
    pub(super) endpoint: String,
    /// `pending` while it waits for its address to confirm it, else `confirmed`.
    pub(super) status: String,
    pub(super) raw_message_delivery: bool,
    pub(super) filter_policy: Option<Value>,
    /// `MessageAttributes` or `MessageBody`.
    pub(super) filter_policy_scope: String,
    pub(super) delivery_policy: Option<Value>,
    pub(super) dead_letter_queue_arn: Option<String>,
    created_at: String,
}

pub fn checked_name(name: &str) -> Result<&str, Error> {
    if is_topic_name(name) {
        Ok(name)
    } else {
        Err(Error::usage(format!(
            "\"{name}\" can't be a topic's name: 1 to 256 letters, digits, hyphens and underscores, as SNS names topics, \
             a FIFO topic's ending with .fifo"
        )))
    }
}

/// A subscription's ID, given as it is or as its ARN, which ends with it.
fn subscription_id(given: &str) -> Result<&str, Error> {
    let id = if given.starts_with("arn:") { given.rsplit(':').next().unwrap_or(given) } else { given };
    if is_uuid(id) {
        return Ok(id);
    }
    Err(Error::usage(format!(
        "\"{given}\" is no subscription's ID: a UUID, as `ff topics subscriptions <topic>` shows them, or its ARN"
    )))
}

/// A policy given to a flag: a JSON object, as text or `@file`.
fn policy(flag: &str, text: &str) -> Result<Value, Error> {
    let (given, _) = super::invoke::given(text, "policy")?;
    let refused = |why: String| Error::usage(format!("--{flag} takes a JSON object, or @file with one: {why}"));
    match serde_json::from_slice(&given) {
        Ok(Value::Object(policy)) => Ok(Value::Object(policy)),
        Ok(_) => Err(refused("this is JSON, and no object".to_owned())),
        Err(error) => Err(refused(error.to_string())),
    }
}

/// The attributes a topic's flags give, as the API names them, checked before any call.
fn attributes_body(name: &str, args: &TopicAttributeArgs) -> Result<Map<String, Value>, Error> {
    let mut body = Map::new();
    if let Some(display_name) = &args.display_name {
        body.insert("displayName".to_owned(), json!(display_name));
    }
    if let Some(version) = &args.signature_version {
        body.insert("signatureVersion".to_owned(), json!(version));
    }
    if let Some(size) = args.max_message_size {
        body.insert("maximumMessageSize".to_owned(), json!(size));
    }
    if let Some(text) = &args.delivery_policy {
        body.insert("deliveryPolicy".to_owned(), policy("delivery-policy", text)?);
    }
    if let Some(by_content) = args.content_based_deduplication {
        body.insert("contentBasedDeduplication".to_owned(), json!(by_content));
    }
    if let Some(scope) = args.deduplication_scope {
        body.insert("fifoThroughputScope".to_owned(), json!(scope.as_str()));
    }
    if (args.content_based_deduplication.is_some() || args.deduplication_scope.is_some()) && !is_fifo_topic_name(name) {
        return Err(Error::usage(format!(
            "--content-based-deduplication and --deduplication-scope are a FIFO topic's, whose name ends with .fifo: \
             {name} is a standard one"
        )));
    }
    Ok(body)
}

/// A topic's type, in a word.
fn kind(topic: &Topic) -> &'static str {
    if topic.fifo_topic { "FIFO" } else { "standard" }
}

/// How a FIFO topic knows a message published again, in words; none for a standard one, which delivers each.
fn repeats_known(topic: &Topic) -> Option<String> {
    if !topic.fifo_topic {
        return None;
    }
    let by = if topic.content_based_deduplication {
        "by their deduplication ID, or their text when published without one"
    } else {
        "by their deduplication ID, which each message is published with"
    };
    let by_group = topic.fifo_throughput_scope == TopicDeduplicationScope::MessageGroup.as_str();
    Some(format!("{by}, in {}", if by_group { "their group" } else { "the whole topic" }))
}

/// How many subscriptions get a topic's messages, and how many wait for their address.
fn subscriptions_count(counts: &SubscriptionCounts) -> String {
    match counts.pending {
        0 => counts.confirmed.to_string(),
        pending => format!("{}, and {pending} waiting for its address to confirm it", counts.confirmed),
    }
}

/// SNS's attributes of the topic, in words.
fn attributes_text(topic: &Topic) -> String {
    let mut lines = Vec::new();
    if !topic.display_name.is_empty() {
        lines.push(format!("display name        {}", topic.display_name));
    }
    let hash = if topic.signature_version == "2" { "SHA256" } else { "SHA1" };
    lines.push(format!("signature           version {}, with {hash}", topic.signature_version));
    lines.push(format!("largest message     {} bytes", topic.maximum_message_size));
    lines.push(match &topic.delivery_policy {
        Some(policy) => format!("delivery policy     {policy}"),
        None => "delivery policy     SNS's own: three more tries at an address, twenty seconds apart".to_owned(),
    });
    lines.extend(repeats_known(topic).map(|how| format!("repeats known       {how}")));
    lines.join("\n")
}

pub fn create(name: &str, fifo: bool, args: &TopicAttributeArgs, context: &Context) -> Result<(), Error> {
    let name = if fifo && !name.ends_with(".fifo") { format!("{name}.fifo") } else { name.to_owned() };
    let name = checked_name(&name)?;
    let mut body = attributes_body(name, args)?;
    body.insert("name".to_owned(), json!(name));
    let client = Client::new(&context.settings()?)?;
    let topic: Topic = client.json(&Call::post("/topics", Value::Object(body)))?;
    context.out.result(&topic, || {
        format!(
            "{0} made\narn                 {1}\n`ff topics subscribe {0} --queue <queue>` sends its messages to a queue; \
             `ff keys create --topic {0}` makes an access key for AWS's SDKs and CLI",
            topic.name, topic.arn
        )
    })
}

pub fn list(context: &Context) -> Result<(), Error> {
    let client = Client::new(&context.settings()?)?;
    let topics: Vec<Topic> = client.json(&Call::get("/topics"))?;
    context.out.result(&topics, || {
        if topics.is_empty() {
            return "The account has no topic: `ff topics create <name>` makes one".to_owned();
        }
        let rows: Vec<Vec<String>> = topics
            .iter()
            .map(|topic| {
                vec![
                    topic.name.clone(),
                    kind(topic).to_owned(),
                    topic.subscriptions.confirmed.to_string(),
                    topic.subscriptions.pending.to_string(),
                    time(&topic.created_at),
                ]
            })
            .collect();
        table(&["NAME", "TYPE", "SUBSCRIPTIONS", "PENDING", "CREATED (UTC)"], &rows)
    })
}

/// A topic of the account's, as the API answers it, which says so when there is none of that name.
fn topic_named(client: &Client, name: &str) -> Result<Topic, Error> {
    client.json(&Call::get(format!("/topics/{name}")))
}

pub fn get(name: &str, context: &Context) -> Result<(), Error> {
    let name = checked_name(name)?;
    let topic = topic_named(&Client::new(&context.settings()?)?, name)?;
    context.out.result(&topic, || {
        format!(
            "{}\ntype                {}\narn                 {}\nsubscriptions       {}\n{}\ncreated             {} UTC",
            topic.name,
            kind(&topic),
            topic.arn,
            subscriptions_count(&topic.subscriptions),
            attributes_text(&topic),
            time(&topic.created_at)
        )
    })
}

pub fn set(name: &str, args: &TopicAttributeArgs, no_delivery_policy: bool, context: &Context) -> Result<(), Error> {
    let name = checked_name(name)?;
    let mut body = attributes_body(name, args)?;
    if no_delivery_policy {
        body.insert("deliveryPolicy".to_owned(), Value::Null);
    }
    if body.is_empty() {
        return Err(Error::usage(
            "Say what changes: --display-name, --signature-version, --max-message-size, --delivery-policy or \
             --no-delivery-policy; a FIFO topic's --content-based-deduplication or --deduplication-scope",
        ));
    }
    let client = Client::new(&context.settings()?)?;
    let topic: Topic = client.json(&Call::patch(format!("/topics/{name}"), Value::Object(body)))?;
    context.out.result(&topic, || format!("{} changed\n{}", topic.name, attributes_text(&topic)))
}

/// A topic's metric of its messages' sizes, in bytes: none for a period without a message.
#[derive(Deserialize)]
struct Sizes {
    #[serde(rename = "Maximum")]
    maximum: Vec<Option<u64>>,
}

/// The topic's metrics a table shows, as CloudWatch names SNS's.
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct TopicSeries {
    number_of_messages_published: Total,
    number_of_notifications_delivered: Total,
    number_of_notifications_failed: Total,
    number_of_notifications_filtered_out: Total,
    number_of_notifications_redriven_to_dlq: Total,
    publish_size: Sizes,
}

#[derive(Deserialize)]
struct TopicMetrics {
    period: u64,
    timestamps: Vec<String>,
    metrics: TopicSeries,
}

/// A topic's metrics over the last `since`, a row per period: the messages published and the largest of them, and
/// their copies, one for each subscription: delivered, failed, left out by a filter, sent to a dead-letter queue.
pub fn metrics(name: &str, period: u32, since: &str, context: &Context) -> Result<(), Error> {
    let name = checked_name(name)?;
    let start = super::account::start_of(since, SystemTime::now())?;
    let client = Client::new(&context.settings()?)?;
    let answer: Value =
        client.json(&Call::get(format!("/topics/{name}/metrics")).query("period", period).query("start", &start))?;
    let metrics: TopicMetrics = serde_json::from_value(answer.clone())
        .map_err(|error| Error::new(Kind::Failed, format!("the API answered metrics ff can't read: {error}")))?;
    let series = &metrics.metrics;
    let rows: Vec<Vec<String>> = metrics
        .timestamps
        .iter()
        .enumerate()
        .map(|(index, timestamp)| {
            vec![
                time(timestamp),
                series.number_of_messages_published.sum[index].to_string(),
                series.publish_size.maximum[index].map_or("-".to_owned(), bytes),
                series.number_of_notifications_delivered.sum[index].to_string(),
                series.number_of_notifications_failed.sum[index].to_string(),
                series.number_of_notifications_filtered_out.sum[index].to_string(),
                series.number_of_notifications_redriven_to_dlq.sum[index].to_string(),
            ]
        })
        .collect();
    let summary = format!(
        "{name} for {}, a point each {}: published {}; copies delivered {}, failed {}, filtered out {}, sent to a \
         dead-letter queue {}",
        humantime::format_duration(Duration::from_secs(u64::from(period) * metrics.timestamps.len() as u64)),
        humantime::format_duration(Duration::from_secs(metrics.period)),
        series.number_of_messages_published.whole(),
        series.number_of_notifications_delivered.whole(),
        series.number_of_notifications_failed.whole(),
        series.number_of_notifications_filtered_out.whole(),
        series.number_of_notifications_redriven_to_dlq.whole()
    );
    let head = ["TIME (UTC)", "PUBLISHED", "LARGEST", "DELIVERED", "FAILED", "FILTERED OUT", "DEAD LETTERS"];
    context.out.result(&answer, || format!("{}\n{summary}", table(&head, &rows)))
}

/// A message to publish, as its flags give it.
pub struct NewMessage<'a> {
    pub message: &'a str,
    pub subject: Option<&'a str>,
    pub attributes: &'a [String],
    /// The message is a JSON object with a text for each protocol.
    pub per_protocol: bool,
    pub place: Place<'a>,
}

/// The publish's body, as the API takes it.
fn publish_body(new: &NewMessage) -> Result<Value, Error> {
    let attributes = message_attributes(new.attributes)?;
    let mut body = json!({ "message": text_of(new.message)? });
    if let Some(subject) = new.subject {
        body["subject"] = json!(subject);
    }
    if new.per_protocol {
        body["messageStructure"] = json!("json");
    }
    if !attributes.is_empty() {
        body["attributes"] = Value::Object(attributes);
    }
    if let Some(group) = new.place.group {
        body["messageGroupId"] = json!(group);
    }
    if let Some(deduplication_id) = new.place.deduplication_id {
        body["deduplicationId"] = json!(deduplication_id);
    }
    Ok(body)
}

pub fn publish(name: &str, new: &NewMessage, context: &Context) -> Result<(), Error> {
    let name = checked_name(name)?;
    let body = publish_body(new)?;
    let client = Client::new(&context.settings()?)?;
    let published: Value = client.json(&Call::post(format!("/topics/{name}/publish"), body))?;
    context.out.result(&published, || {
        let number =
            published["sequenceNumber"].as_str().map(|number| format!(", number {number}")).unwrap_or_default();
        format!("published {} to {name}{number}", published["messageId"].as_str().unwrap_or_default())
    })
}

/// The attributes a subscription's flags give, as the API names them, its policies checked before any call: the
/// dead-letter queue, whose ARN the API answers, comes from `dead_letter_queue`.
fn subscription_body(args: &SubscriptionAttributeArgs) -> Result<Map<String, Value>, Error> {
    let mut body = Map::new();
    if let Some(raw) = args.raw {
        body.insert("rawMessageDelivery".to_owned(), json!(raw));
    }
    if let Some(text) = &args.filter {
        body.insert("filterPolicy".to_owned(), policy("filter", text)?);
    }
    if let Some(scope) = args.filter_scope {
        body.insert("filterPolicyScope".to_owned(), json!(scope.as_str()));
    }
    if let Some(text) = &args.delivery_policy {
        body.insert("deliveryPolicy".to_owned(), policy("delivery-policy", text)?);
    }
    if let Some(queue) = &args.dead_letter_queue {
        super::queues::checked_name(queue)?;
    }
    Ok(body)
}

/// Puts the ARN of the queue `--dead-letter-queue` names into a subscription's attributes.
fn dead_letter_queue(
    client: &Client,
    args: &SubscriptionAttributeArgs,
    body: &mut Map<String, Value>,
) -> Result<(), Error> {
    if let Some(queue) = &args.dead_letter_queue {
        body.insert("deadLetterQueueArn".to_owned(), json!(arn_of(client, queue)?));
    }
    Ok(())
}

/// The ARN of a function of a topic's account, from the topic's: arn:aws:lambda:<region>:<account>:function:<name>,
/// with the version or the alias after the name when there is one.
fn function_arn(topic_arn: &str, name: &str) -> String {
    let place = topic_arn.splitn(6, ':').skip(3).take(2).collect::<Vec<_>>().join(":");
    format!("arn:aws:lambda:{place}:function:{name}")
}

/// What is subscribed, by SNS's protocol and endpoint: a queue and a function found by their names, so that a name
/// mistyped is refused here, where SNS would subscribe what isn't there.
fn endpoint(client: &Client, topic: &str, to: &SubscriberArgs) -> Result<(&'static str, String), Error> {
    if let Some(queue) = &to.queue {
        return Ok(("sqs", arn_of(client, queue)?));
    }
    if let Some(function) = &to.function {
        let (name, qualifier) = split_qualified(function);
        function_named(client, name)?;
        let qualified = qualifier.map_or(name.to_owned(), |qualifier| format!("{name}:{qualifier}"));
        return Ok(("lambda", function_arn(&topic_named(client, topic)?.arn, &qualified)));
    }
    Ok(("https", to.https.clone().unwrap_or_default()))
}

/// What a subscription's messages go to, as people read it: a queue's or a function's name, or an address.
fn to_text(subscription: &Subscription) -> String {
    match subscription.protocol.as_str() {
        "sqs" => format!("queue {}", qualified_name_in_arn(&subscription.endpoint)),
        "lambda" => format!("function {}", qualified_name_in_arn(&subscription.endpoint)),
        _ => subscription.endpoint.clone(),
    }
}

/// Which messages a subscription gets, in a few words.
fn filter_text(subscription: &Subscription) -> String {
    match &subscription.filter_policy {
        None => "every message".to_owned(),
        Some(policy) if subscription.filter_policy_scope == "MessageBody" => format!("body {policy}"),
        Some(policy) => format!("attributes {policy}"),
    }
}

/// How a subscription is, in lines.
fn subscription_text(subscription: &Subscription) -> String {
    let form = match (subscription.protocol.as_str(), subscription.raw_message_delivery) {
        ("lambda", _) => "SNS's event",
        (_, true) => "the message alone",
        (_, false) => "SNS's JSON around the message",
    };
    let mut lines = vec![
        format!("id                  {}", subscription.id),
        format!("to                  {}", to_text(subscription)),
        format!("gets                {}", filter_text(subscription)),
        format!("as                  {form}"),
        match &subscription.dead_letter_queue_arn {
            Some(arn) => format!("dead letters        to {}", qualified_name_in_arn(arn)),
            None => "dead letters        none: a message that can't be delivered is lost".to_owned(),
        },
    ];
    lines.extend(subscription.delivery_policy.as_ref().map(|policy| format!("delivery policy     {policy}")));
    if subscription.status == "pending" {
        lines.push(
            "status              pending: FF has asked the address to confirm it, and it gets no message until it does, \
             within two days"
                .to_owned(),
        );
    }
    lines.join("\n")
}

pub fn subscribe(
    name: &str,
    to: &SubscriberArgs,
    args: &SubscriptionAttributeArgs,
    context: &Context,
) -> Result<(), Error> {
    let name = checked_name(name)?;
    let mut body = subscription_body(args)?;
    if let Some(address) = to.https.as_deref().filter(|address| !address.starts_with("https://")) {
        return Err(Error::usage(format!("--https takes an address that starts with https://, and not {address}")));
    }
    let client = Client::new(&context.settings()?)?;
    let (protocol, endpoint) = endpoint(&client, name, to)?;
    dead_letter_queue(&client, args, &mut body)?;
    body.insert("protocol".to_owned(), json!(protocol));
    body.insert("endpoint".to_owned(), json!(endpoint));
    let made: Subscription = client.json(&Call::post(format!("/topics/{name}/subscriptions"), Value::Object(body)))?;
    context.out.result(&made, || format!("subscribed to {name}\n{}", subscription_text(&made)))
}

pub fn subscriptions(name: &str, context: &Context) -> Result<(), Error> {
    let name = checked_name(name)?;
    let client = Client::new(&context.settings()?)?;
    let subscriptions: Vec<Subscription> = client.json(&Call::get(format!("/topics/{name}/subscriptions")))?;
    context.out.result(&subscriptions, || {
        if subscriptions.is_empty() {
            return format!(
                "{name} has no subscription: its messages go nowhere until `ff topics subscribe {name}` makes one"
            );
        }
        let rows: Vec<Vec<String>> = subscriptions
            .iter()
            .map(|subscription| {
                vec![
                    subscription.id.clone(),
                    to_text(subscription),
                    subscription.status.clone(),
                    if subscription.raw_message_delivery { "yes" } else { "no" }.to_owned(),
                    subscription.dead_letter_queue_arn.as_deref().map_or("-", qualified_name_in_arn).to_owned(),
                    filter_text(subscription),
                ]
            })
            .collect();
        table(&["ID", "TO", "STATUS", "RAW", "DEAD LETTERS TO", "GETS"], &rows)
    })
}

/// What `ff topics set-subscription` takes away, each to what a new subscription has.
pub struct Removed {
    pub filter: bool,
    pub delivery_policy: bool,
    pub dead_letter_queue: bool,
}

pub fn set_subscription(
    subscription: &str,
    args: &SubscriptionAttributeArgs,
    removed: &Removed,
    context: &Context,
) -> Result<(), Error> {
    let id = subscription_id(subscription)?;
    let mut body = subscription_body(args)?;
    for (field, gone) in [
        ("filterPolicy", removed.filter),
        ("deliveryPolicy", removed.delivery_policy),
        ("deadLetterQueueArn", removed.dead_letter_queue),
    ] {
        if gone {
            body.insert(field.to_owned(), Value::Null);
        }
    }
    if body.is_empty() && args.dead_letter_queue.is_none() {
        return Err(Error::usage(
            "Say what changes: --raw, --filter or --no-filter, --filter-scope, --delivery-policy or \
             --no-delivery-policy, --dead-letter-queue or --no-dead-letter-queue",
        ));
    }
    let client = Client::new(&context.settings()?)?;
    dead_letter_queue(&client, args, &mut body)?;
    let changed: Subscription = client.json(&Call::patch(format!("/subscriptions/{id}"), Value::Object(body)))?;
    context
        .out
        .result(&changed, || format!("subscription to {} changed\n{}", changed.topic, subscription_text(&changed)))
}

pub fn unsubscribe(subscription: &str, yes: bool, context: &Context) -> Result<(), Error> {
    let id = subscription_id(subscription)?;
    let client = Client::new(&context.settings()?)?;
    if !super::functions::confirmed(
        "ff topics unsubscribe",
        &format!("Delete the subscription {id}? No message published from then on goes to it"),
        yes,
    )? {
        return context.out.result(&json!({ "deleted": false, "id": id }), || "Nothing deleted".to_owned());
    }
    client.done(&Call::delete(format!("/subscriptions/{id}")))?;
    context.out.result(&json!({ "deleted": true, "id": id }), || format!("deleted the subscription {id}"))
}

pub fn delete(name: &str, yes: bool, context: &Context) -> Result<(), Error> {
    let name = checked_name(name)?;
    let client = Client::new(&context.settings()?)?;
    if !super::functions::confirmed(
        "ff topics delete",
        &format!("Delete the topic {name}, with its subscriptions? What its queues have already stays there"),
        yes,
    )? {
        return context.out.result(&json!({ "deleted": false, "name": name }), || "Nothing deleted".to_owned());
    }
    client.done(&Call::delete(format!("/topics/{name}")))?;
    context.out.result(&json!({ "deleted": true, "name": name }), || format!("deleted the topic {name}"))
}

#[cfg(test)]
mod tests {
    use clap::ValueEnum;

    use super::*;
    use crate::backend_source::{class_fields, listed, sorted, sorted_keys};
    use crate::cli::FilterScope;

    const ID: &str = "0d6bd1b5-6c5c-4c7e-9df4-5b1b7e7a3a51";

    fn topic() -> Topic {
        serde_json::from_value(json!({
            "name": "orders",
            "arn": "arn:aws:sns:tn-tunis-1:000000000001:orders",
            "fifoTopic": false,
            "contentBasedDeduplication": false,
            "fifoThroughputScope": "Topic",
            "displayName": "",
            "signatureVersion": "1",
            "maximumMessageSize": 262_144,
            "deliveryPolicy": null,
            "policy": null,
            "subscriptions": { "confirmed": 2, "pending": 0, "deleted": 1 },
            "tags": { "team": "shop" },
            "createdAt": "2027-01-02T08:00:00.000Z",
            "updatedAt": "2027-01-02T08:00:00.000Z"
        }))
        .unwrap()
    }

    fn subscription(protocol: &str, endpoint: &str) -> Subscription {
        serde_json::from_value(json!({
            "id": ID,
            "arn": format!("arn:aws:sns:tn-tunis-1:000000000001:orders:{ID}"),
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
        }))
        .unwrap()
    }

    fn attributes() -> TopicAttributeArgs {
        TopicAttributeArgs {
            display_name: None,
            signature_version: None,
            max_message_size: None,
            delivery_policy: None,
            content_based_deduplication: None,
            deduplication_scope: None,
        }
    }

    fn subscription_attributes() -> SubscriptionAttributeArgs {
        SubscriptionAttributeArgs {
            raw: None,
            filter: None,
            filter_scope: None,
            delivery_policy: None,
            dead_letter_queue: None,
        }
    }

    /// The fields a class of the API's topic DTOs declares, in its order.
    fn api_fields(class: &str) -> Vec<String> {
        class_fields(include_str!("../../../BE/src/topics/dto/topic.dto.ts"), class)
    }

    #[test]
    fn what_ff_reads_and_sends_has_the_apis_fields() {
        assert_eq!(sorted_keys(&topic()), sorted(api_fields("TopicView")));
        assert_eq!(sorted_keys(&topic().subscriptions), sorted(api_fields("SubscriptionCountsView")));
        assert_eq!(sorted_keys(&subscription("sqs", "q")), sorted(api_fields("SubscriptionView")));

        // The bodies: every attribute's flag, and what only a template gives.
        let args = TopicAttributeArgs {
            display_name: Some("Orders".into()),
            signature_version: Some("2".into()),
            max_message_size: Some(2048),
            delivery_policy: Some("{}".into()),
            content_based_deduplication: Some(true),
            deduplication_scope: Some(TopicDeduplicationScope::MessageGroup),
        };
        let mut body = attributes_body("orders.fifo", &args).unwrap();
        for given_elsewhere in ["policy", "tags"] {
            body.insert(given_elsewhere.into(), Value::Null);
        }
        assert_eq!(sorted_keys(&body), sorted(api_fields("UpdateTopicDto")));
        assert_eq!(api_fields("CreateTopicDto"), ["name"]);

        let args = SubscriptionAttributeArgs {
            raw: Some(true),
            filter: Some("{}".into()),
            filter_scope: Some(FilterScope::Body),
            delivery_policy: Some("{}".into()),
            dead_letter_queue: Some("orders-dlq".into()),
        };
        let mut body = subscription_body(&args).unwrap();
        body.insert("deadLetterQueueArn".into(), Value::Null);
        assert_eq!(sorted_keys(&body), sorted(api_fields("UpdateSubscriptionDto")));
        assert_eq!(api_fields("CreateSubscriptionDto"), ["protocol", "endpoint"]);

        let attributes = ["item=harissa".to_owned()];
        let new = NewMessage {
            message: "m",
            subject: Some("s"),
            attributes: &attributes,
            per_protocol: true,
            place: Place { group: Some("g"), deduplication_id: Some("d") },
        };
        assert_eq!(sorted_keys(&publish_body(&new).unwrap()), sorted(api_fields("PublishMessageDto")));
    }

    #[test]
    fn the_flags_values_are_the_apis() {
        let scopes = TopicDeduplicationScope::value_variants().iter().map(|scope| scope.as_str().to_owned());
        assert_eq!(
            scopes.collect::<Vec<_>>(),
            listed(include_str!("../../../BE/src/topics/topic.entity.ts"), "FIFO_SCOPES")
        );
        let scopes = FilterScope::value_variants().iter().map(|scope| scope.as_str().to_owned());
        assert_eq!(
            scopes.collect::<Vec<_>>(),
            listed(include_str!("../../../BE/src/topics/filter-policy.ts"), "FILTER_SCOPES")
        );
    }

    #[test]
    fn names_follow_sns_as_the_api_does_a_fifo_topics_ending_with_fifo() {
        let (longest, too_long) = (format!("{}.fifo", "t".repeat(251)), format!("{}.fifo", "t".repeat(252)));
        for name in ["orders", "news_2027-a", &"t".repeat(256), "orders.fifo", &longest] {
            assert!(checked_name(name).is_ok(), "{name}");
        }
        for name in ["", "my news", "orders.v2", "é", &"t".repeat(257), ".fifo", "orders.FIFO", &too_long] {
            assert!(checked_name(name).unwrap_err().message.contains("can't be a topic's name"), "{name}");
        }
    }

    #[test]
    fn a_standard_topic_takes_no_fifo_attribute_and_a_policy_is_a_json_object() {
        let mut args = attributes();
        assert!(attributes_body("orders", &args).unwrap().is_empty());
        args.content_based_deduplication = Some(false);
        let refused = attributes_body("orders", &args).unwrap_err();
        assert_eq!(refused.exit_code(), 2);
        assert!(
            refused.message.ends_with("whose name ends with .fifo: orders is a standard one"),
            "{}",
            refused.message
        );
        assert_eq!(
            Value::Object(attributes_body("orders.fifo", &args).unwrap()),
            json!({ "contentBasedDeduplication": false })
        );

        let mut args = subscription_attributes();
        args.filter = Some(r#"{"store": ["tunis"]}"#.into());
        assert_eq!(Value::Object(subscription_body(&args).unwrap()), json!({ "filterPolicy": { "store": ["tunis"] } }));
        for (refused, why) in [(r#"["tunis"]"#, "this is JSON, and no object"), ("store=tunis", "expected value")] {
            args.filter = Some(refused.into());
            let error = subscription_body(&args).unwrap_err();
            assert_eq!(error.exit_code(), 2);
            assert!(
                error.message.starts_with("--filter takes a JSON object, or @file with one: "),
                "{}",
                error.message
            );
            assert!(error.message.contains(why), "{}", error.message);
        }
    }

    #[test]
    fn a_subscription_is_named_by_its_id_or_its_arn_and_a_functions_arn_comes_from_its_topics() {
        assert_eq!(subscription_id(ID).unwrap(), ID);
        assert_eq!(subscription_id(&subscription("sqs", "q").arn).unwrap(), ID);
        for refused in ["orders", "", "arn:aws:sns:tn-tunis-1:000000000001:orders"] {
            assert_eq!(subscription_id(refused).unwrap_err().exit_code(), 2, "{refused}");
        }
        assert_eq!(
            function_arn(&topic().arn, "mail:live"),
            "arn:aws:lambda:tn-tunis-1:000000000001:function:mail:live"
        );
    }

    #[test]
    fn a_topic_reads_with_its_attributes_in_words() {
        let mut topic = topic();
        assert_eq!((kind(&topic), repeats_known(&topic)), ("standard", None));
        assert_eq!(
            attributes_text(&topic),
            "signature           version 1, with SHA1\nlargest message     262144 bytes\n\
             delivery policy     SNS's own: three more tries at an address, twenty seconds apart"
        );
        topic.display_name = "Orders".into();
        topic.signature_version = "2".into();
        topic.delivery_policy = Some(json!({ "http": { "disableSubscriptionOverrides": true } }));
        topic.fifo_topic = true;
        assert_eq!(
            attributes_text(&topic),
            "display name        Orders\nsignature           version 2, with SHA256\nlargest message     262144 bytes\n\
             delivery policy     {\"http\":{\"disableSubscriptionOverrides\":true}}\n\
             repeats known       by their deduplication ID, which each message is published with, in the whole topic"
        );
        topic.content_based_deduplication = true;
        topic.fifo_throughput_scope = "MessageGroup".into();
        assert_eq!(
            repeats_known(&topic).as_deref(),
            Some("by their deduplication ID, or their text when published without one, in their group")
        );
        assert_eq!(subscriptions_count(&topic.subscriptions), "2");
        topic.subscriptions.pending = 1;
        assert_eq!(subscriptions_count(&topic.subscriptions), "2, and 1 waiting for its address to confirm it");
    }

    #[test]
    fn a_subscription_reads_with_what_gets_the_messages_which_ones_and_in_what_form() {
        let mut queue = subscription("sqs", "arn:aws:sqs:tn-tunis-1:000000000001:mail");
        queue.raw_message_delivery = true;
        queue.filter_policy = Some(json!({ "store": ["tunis"] }));
        queue.dead_letter_queue_arn = Some("arn:aws:sqs:tn-tunis-1:000000000001:mail-failed".into());
        assert_eq!(
            subscription_text(&queue),
            format!(
                "id                  {ID}\nto                  queue mail\n\
                 gets                attributes {{\"store\":[\"tunis\"]}}\nas                  the message alone\n\
                 dead letters        to mail-failed"
            )
        );
        queue.filter_policy_scope = "MessageBody".into();
        assert_eq!(filter_text(&queue), r#"body {"store":["tunis"]}"#);

        let function = subscription("lambda", "arn:aws:lambda:tn-tunis-1:000000000001:function:mail:live");
        assert_eq!(
            (to_text(&function).as_str(), filter_text(&function).as_str()),
            ("function mail:live", "every message")
        );
        assert!(subscription_text(&function).contains("as                  SNS's event\n"));

        let mut address = subscription("https", "https://shop.example.tn/hook");
        address.status = "pending".into();
        let text = subscription_text(&address);
        assert!(text.contains("to                  https://shop.example.tn/hook\n"), "{text}");
        assert!(text.contains("\nstatus              pending: FF has asked the address to confirm it"), "{text}");
    }
}
