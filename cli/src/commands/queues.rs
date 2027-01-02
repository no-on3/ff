//! `ff queues create|list|get|set|send|receive|delete-message|redrive|purge|delete`: the account's queues, as
//! Amazon SQS's, through FF's API, which runs SQS's own operations: AWS's SDKs and CLI
//! see the same queues at FF's SQS endpoint, with a key of `ff keys create`. Sending,
//! receiving and deleting a message are there to debug a queue, or for a script.

use std::collections::BTreeMap;
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::Context;
use crate::api::types::name_in_arn;
use crate::api::{Call, Client};
use crate::cli::{DeduplicationScope, QueueAttributeArgs};
use crate::config::{is_fifo_queue_name, is_queue_name};
use crate::error::{Error, Kind};
use crate::table::{table, time};

/// A queue's messages, as SQS counts them: roughly, at the moment it was asked.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Messages {
    available: u64,
    in_flight: u64,
    delayed: u64,
}

/// A FIFO queue's groups: those that have messages, and those of them with one received and hidden.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Groups {
    total: u64,
    in_flight: u64,
}

/// Where a queue's messages go after too many receives.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RedrivePolicy {
    pub(super) dead_letter_target_arn: String,
    pub(super) max_receive_count: u32,
}

/// A queue, as `GET /queues` and `GET /queues/:name` answer it: SQS's attributes by their names, in seconds and bytes.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Queue {
    pub(super) name: String,
    url: String,
    pub(super) arn: String,
    pub(super) visibility_timeout: u64,
    pub(super) message_retention_period: u64,
    pub(super) delay_seconds: u64,
    pub(super) maximum_message_size: u64,
    pub(super) receive_message_wait_time_seconds: u64,
    pub(super) redrive_policy: Option<RedrivePolicy>,
    /// SQS's RedriveAllowPolicy: which queues may use it as their dead-letter queue.
    pub(super) redrive_allow_policy: Option<Value>,
    /// SQS's Policy, kept without effect.
    pub(super) policy: Option<Value>,
    /// Whether it is a FIFO queue: an API from before them says nothing of it, and has none.
    #[serde(default)]
    fifo_queue: bool,
    /// A FIFO queue's alone, as the two after it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    content_based_deduplication: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    deduplication_scope: Option<String>,
    /// Kept without effect.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fifo_throughput_limit: Option<String>,
    /// Its tags, in a queue's own answer alone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) tags: Option<BTreeMap<String, String>>,
    messages: Messages,
    /// A FIFO queue's groups, in its own answer alone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    groups: Option<Groups>,
    size_bytes: u64,
    created_at: String,
    updated_at: String,
}

/// A FIFO queue's settings of its own, by SQS's values.
pub(super) struct Fifo<'a> {
    pub(super) content_based_deduplication: bool,
    pub(super) deduplication_scope: &'a str,
    /// Without effect on FF.
    pub(super) throughput_limit: &'a str,
}

/// A message attribute: a string or a number as text, or bytes in base64.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct MessageAttribute {
    data_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    string_value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    binary_value: Option<String>,
}

/// A message received, as `POST /queues/:name/receive` answers it.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Received {
    message_id: String,
    receipt_handle: String,
    body: String,
    #[serde(default)]
    attributes: BTreeMap<String, MessageAttribute>,
    /// The group it was sent with, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    message_group_id: Option<String>,
    /// On a FIFO queue, its deduplication ID, as sent or made from its body.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    message_deduplication_id: Option<String>,
    /// On a FIFO queue, a number of twenty digits that grows within its group.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sequence_number: Option<String>,
    /// In a dead-letter queue, the ARN of the queue it came from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_queue_arn: Option<String>,
    receive_count: u64,
    sender_id: String,
    sent_at: String,
    /// Whether `--delete` deleted it: then it isn't received again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    deleted: Option<bool>,
}

/// A move of a dead-letter queue's messages, as the API answers one: running, or how it ended.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Move {
    id: String,
    status: String,
    /// The queue they go to, by its ARN; none: each to the queue it came from.
    destination_arn: Option<String>,
    max_number_of_messages_per_second: Option<u16>,
    moved: u64,
    /// The messages the queue held when it started.
    to_move: u64,
    /// Why it failed, by SQS's name for the reason.
    failure_reason: Option<String>,
    started_at: String,
    ended_at: Option<String>,
}

pub fn checked_name(name: &str) -> Result<&str, Error> {
    if is_queue_name(name) || is_fifo_queue_name(name) {
        Ok(name)
    } else {
        Err(Error::usage(format!(
            "\"{name}\" can't be a queue's name: 1 to 80 letters, digits, hyphens and underscores, as SQS names queues, \
             a FIFO queue's ending with .fifo"
        )))
    }
}

/// A number of seconds in its largest whole unit, as a flag takes it: 0s, 30s, 15m, 12h, 4d.
fn short(seconds: u64) -> String {
    match seconds {
        0 => "0s".to_owned(),
        s if s % 86_400 == 0 => format!("{}d", s / 86_400),
        s if s % 3600 == 0 => format!("{}h", s / 3600),
        s if s % 60 == 0 => format!("{}m", s / 60),
        s => format!("{s}s"),
    }
}

/// An age, short: seconds under two minutes, then minutes, hours, days.
fn age(seconds: u64) -> String {
    match seconds {
        s if s < 120 => format!("{s}s"),
        s if s < 7200 => format!("{}m", s / 60),
        s if s < 172_800 => format!("{}h", s / 3600),
        s => format!("{}d", s / 86_400),
    }
}

/// A number of seconds as people read it: days, hours or minutes when it is whole ones, else seconds.
fn words(seconds: u64) -> String {
    let plural = |n: u64, unit: &str| format!("{n} {unit}{}", if n == 1 { "" } else { "s" });
    match seconds {
        0 => "0 seconds".to_owned(),
        s if s % 86_400 == 0 => plural(s / 86_400, "day"),
        s if s % 3600 == 0 => plural(s / 3600, "hour"),
        s if s % 60 == 0 => plural(s / 60, "minute"),
        s => plural(s, "second"),
    }
}

/// A duration flag, in whole seconds from `min` to `max`: a number of seconds, or a duration such as 30s, 15m or 4d.
pub fn seconds(flag: &str, text: &str, min: u64, max: u64) -> Result<u64, Error> {
    let refused = || {
        Error::usage(format!(
            "--{flag} takes whole seconds from {} to {}, such as 30s, 15m or 4d",
            short(min),
            short(max)
        ))
    };
    let duration = match text.parse::<u64>() {
        Ok(seconds) => Duration::from_secs(seconds),
        Err(_) => humantime::parse_duration(text).map_err(|_| refused())?,
    };
    if duration.subsec_nanos() != 0 || !(min..=max).contains(&duration.as_secs()) {
        return Err(refused());
    }
    Ok(duration.as_secs())
}

/// What a queue's messages hold, as people read it: bytes, KB under a megabyte, then MB as `ff db` says sizes.
pub(super) fn bytes(size: u64) -> String {
    match size {
        1 => "1 byte".to_owned(),
        s if s < 1024 => format!("{s} bytes"),
        s if s < 1_048_576 => {
            let kb = (s as f64 / 1024.0 * 10.0).round() / 10.0;
            if kb.fract() == 0.0 { format!("{kb:.0} KB") } else { format!("{kb:.1} KB") }
        }
        s => super::db::size(Some(s)),
    }
}

/// The SQS endpoint a queue's URL is under, which AWS_ENDPOINT_URL_SQS names: its scheme and host.
fn endpoint_of(url: &str) -> String {
    url.splitn(4, '/').take(3).collect::<Vec<_>>().join("/")
}

/// A queue's messages, in a few words: those in flight and delayed when there are some.
fn messages_text(messages: &Messages) -> String {
    let mut parts = vec![format!("{} waiting", messages.available)];
    if messages.in_flight > 0 {
        parts.push(format!("{} in flight", messages.in_flight));
    }
    if messages.delayed > 0 {
        parts.push(format!("{} delayed", messages.delayed));
    }
    parts.join(", ")
}

/// A FIFO queue's groups, in a line of their own after its messages.
fn groups_text(groups: &Groups) -> String {
    format!("\ngroups              {}, {} with a message in flight", groups.total, groups.in_flight)
}

/// Where the queue is reached: its URL, its ARN for a function's destination, and the endpoint AWS's tools take.
fn reach(queue: &Queue) -> String {
    format!(
        "url                 {}\narn                 {}\nendpoint            {} (AWS_ENDPOINT_URL_SQS)",
        queue.url,
        queue.arn,
        endpoint_of(&queue.url)
    )
}

/// SQS's attributes of the queue, in words.
fn attributes_text(queue: &Queue) -> String {
    let dead_letters = match &queue.redrive_policy {
        Some(policy) => format!(
            "to {} after {} receive{}",
            name_in_arn(&policy.dead_letter_target_arn),
            policy.max_receive_count,
            if policy.max_receive_count == 1 { "" } else { "s" }
        ),
        None => "none: a message is received until it is deleted or its retention ends".to_owned(),
    };
    let taken = match taken_from(queue) {
        Some(queues) => format!("\ndead letters of     {queues}"),
        None => String::new(),
    };
    format!(
        "visibility timeout  {}\nretention           {}\ndelivery delay      {}\nreceive wait        {}\nlargest message     {} bytes\ndead letters        {dead_letters}{taken}{}",
        words(queue.visibility_timeout),
        words(queue.message_retention_period),
        words(queue.delay_seconds),
        words(queue.receive_message_wait_time_seconds),
        queue.maximum_message_size,
        repeats_known(queue).map(|how| format!("\nrepeats known       {how}")).unwrap_or_default()
    )
}

/// How a FIFO queue knows a message sent again, in words; none for a standard queue, which keeps each one.
fn repeats_known(queue: &Queue) -> Option<String> {
    let fifo = queue.fifo()?;
    let by = if fifo.content_based_deduplication {
        "by their deduplication ID, or their body when sent without one"
    } else {
        "by their deduplication ID, which each message is sent with"
    };
    let by_group = fifo.deduplication_scope == DeduplicationScope::MessageGroup.as_str();
    Some(format!("{by}, in {}", if by_group { "their group" } else { "the whole queue" }))
}

impl Queue {
    /// A FIFO queue's settings of its own; none for a standard queue.
    pub(super) fn fifo(&self) -> Option<Fifo<'_>> {
        self.fifo_queue.then(|| Fifo {
            content_based_deduplication: self.content_based_deduplication == Some(true),
            deduplication_scope: self.deduplication_scope.as_deref().unwrap_or(DeduplicationScope::Queue.as_str()),
            throughput_limit: self.fifo_throughput_limit.as_deref().unwrap_or("perQueue"),
        })
    }

    /// Its redrive allow policy's permission, and the queues it names, by name: those of byQueue.
    pub(super) fn redrive_allowed(&self) -> Option<(&str, Vec<&str>)> {
        let policy = self.redrive_allow_policy.as_ref()?;
        let arns = policy["sourceQueueArns"].as_array().into_iter().flatten().filter_map(Value::as_str);
        Some((policy["redrivePermission"].as_str()?, arns.map(name_in_arn).collect()))
    }
}

/// Which queues may use it as their dead-letter queue, when not every one may.
fn taken_from(queue: &Queue) -> Option<String> {
    match queue.redrive_allowed()? {
        ("denyAll", _) => Some("no queue".to_owned()),
        ("byQueue", queues) => Some(format!("only {}", queues.join(", "))),
        _ => None,
    }
}

/// The attributes the flags give, as the API names them, checked before any call: the dead-letter queue comes from
/// `redrive_policy`, which looks it up.
fn attributes_body(name: &str, args: &QueueAttributeArgs) -> Result<Map<String, Value>, Error> {
    let mut body = Map::new();
    let durations = [
        ("visibilityTimeout", "visibility-timeout", &args.visibility_timeout, 0, 43_200),
        ("messageRetentionPeriod", "retention", &args.retention, 60, 1_209_600),
        ("delaySeconds", "delay", &args.delay, 0, 900),
        ("receiveMessageWaitTimeSeconds", "receive-wait", &args.receive_wait, 0, 20),
    ];
    for (field, flag, text, min, max) in durations {
        if let Some(text) = text {
            body.insert(field.to_owned(), json!(seconds(flag, text, min, max)?));
        }
    }
    if let Some(size) = args.max_message_size {
        body.insert("maximumMessageSize".to_owned(), json!(size));
    }
    if let Some(dead_letter_queue) = &args.dead_letter_queue
        && checked_name(dead_letter_queue)? == name
    {
        return Err(Error::usage("A queue can't be its own dead-letter queue"));
    }
    if let Some(by_content) = args.content_based_deduplication {
        body.insert("contentBasedDeduplication".to_owned(), json!(by_content));
    }
    if let Some(scope) = args.deduplication_scope {
        body.insert("deduplicationScope".to_owned(), json!(scope.as_str()));
    }
    if (args.content_based_deduplication.is_some() || args.deduplication_scope.is_some()) && !is_fifo_queue_name(name) {
        return Err(Error::usage(format!(
            "--content-based-deduplication and --deduplication-scope are a FIFO queue's, whose name ends with .fifo: \
             {name} is a standard one"
        )));
    }
    Ok(body)
}

/// The redrive policy `--dead-letter-queue` names: that queue of the account's by the ARN the API answers for it, which
/// says so when the account has none of that name.
fn redrive_policy(client: &Client, args: &QueueAttributeArgs) -> Result<Option<Value>, Error> {
    let Some(dead_letter_queue) = &args.dead_letter_queue else { return Ok(None) };
    let arn = arn_of(client, dead_letter_queue)?;
    Ok(Some(json!({ "deadLetterTargetArn": arn, "maxReceiveCount": args.max_receive_count.unwrap_or(5) })))
}

/// The ARN of a queue of the account's, as the API answers it, which says so when there is none of that name.
pub(super) fn arn_of(client: &Client, name: &str) -> Result<String, Error> {
    let queue: Queue = client.json(&Call::get(format!("/queues/{}", checked_name(name)?)))?;
    Ok(queue.arn)
}

pub fn create(name: &str, fifo: bool, args: &QueueAttributeArgs, context: &Context) -> Result<(), Error> {
    let name = if fifo && !name.ends_with(".fifo") { format!("{name}.fifo") } else { name.to_owned() };
    let name = checked_name(&name)?;
    let mut body = attributes_body(name, args)?;
    let client = Client::new(&context.settings()?)?;
    if let Some(policy) = redrive_policy(&client, args)? {
        body.insert("redrivePolicy".to_owned(), policy);
    }
    body.insert("name".to_owned(), json!(name));
    let queue: Queue = client.json(&Call::post("/queues", Value::Object(body)))?;
    context.out.result(&queue, || {
        format!(
            "{} made\n{}\n`ff keys create --queue {}` makes an access key for AWS's SDKs and CLI",
            queue.name,
            reach(&queue),
            queue.name
        )
    })
}

/// A queue's type, in a word.
fn kind(queue: &Queue) -> &'static str {
    if queue.fifo_queue { "FIFO" } else { "standard" }
}

pub fn list(context: &Context) -> Result<(), Error> {
    let client = Client::new(&context.settings()?)?;
    let queues: Vec<Queue> = client.json(&Call::get("/queues"))?;
    context.out.result(&queues, || {
        if queues.is_empty() {
            return "The account has no queue: `ff queues create <name>` makes one".to_owned();
        }
        let rows: Vec<Vec<String>> = queues
            .iter()
            .map(|queue| {
                vec![
                    queue.name.clone(),
                    kind(queue).to_owned(),
                    queue.messages.available.to_string(),
                    queue.messages.in_flight.to_string(),
                    queue.messages.delayed.to_string(),
                    bytes(queue.size_bytes),
                    queue
                        .redrive_policy
                        .as_ref()
                        .map(|policy| name_in_arn(&policy.dead_letter_target_arn))
                        .unwrap_or("-")
                        .to_owned(),
                    time(&queue.created_at),
                ]
            })
            .collect();
        table(
            &["NAME", "TYPE", "WAITING", "IN FLIGHT", "DELAYED", "HOLDING", "DEAD LETTERS TO", "CREATED (UTC)"],
            &rows,
        )
    })
}

pub fn get(name: &str, context: &Context) -> Result<(), Error> {
    let name = checked_name(name)?;
    let client = Client::new(&context.settings()?)?;
    let queue: Queue = client.json(&Call::get(format!("/queues/{name}")))?;
    context.out.result(&queue, || {
        format!(
            "{}\ntype                {}\nmessages            {}{}\nholding             {}\n{}\n{}\ncreated             {} UTC",
            queue.name,
            kind(&queue),
            messages_text(&queue.messages),
            queue.groups.as_ref().map(groups_text).unwrap_or_default(),
            bytes(queue.size_bytes),
            reach(&queue),
            attributes_text(&queue),
            time(&queue.created_at)
        )
    })
}

/// A queue's metric that is sampled: each period's most.
#[derive(Deserialize)]
struct Most {
    #[serde(rename = "Maximum")]
    maximum: Vec<u64>,
}

/// A metric that is counted, a queue's or a topic's: each period's total.
#[derive(Deserialize)]
pub(super) struct Total {
    #[serde(rename = "Sum")]
    pub(super) sum: Vec<u64>,
}

impl Total {
    /// Every period's together.
    pub(super) fn whole(&self) -> u64 {
        self.sum.iter().sum()
    }
}

/// The queue's metrics a table shows, as CloudWatch names SQS's.
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct QueueSeries {
    approximate_number_of_messages_visible: Most,
    approximate_number_of_messages_not_visible: Most,
    approximate_age_of_oldest_message: Most,
    number_of_messages_sent: Total,
    number_of_messages_received: Total,
    number_of_messages_deleted: Total,
    number_of_empty_receives: Total,
    /// A FIFO queue's two: an API from before them gives neither.
    approximate_number_of_groups_with_inflight_messages: Option<Most>,
    number_of_deduplicated_sent_messages: Option<Total>,
}

#[derive(Deserialize)]
struct QueueMetrics {
    period: u64,
    timestamps: Vec<String>,
    metrics: QueueSeries,
}

/// A queue's metrics over the last `since`, a row per period: what it held at most and its oldest message, as
/// sampled each minute, and the messages sent, received and deleted, and the receives that found none; a FIFO queue's
/// groups with a message in flight and its repeats too.
pub fn metrics(name: &str, period: u32, since: &str, context: &Context) -> Result<(), Error> {
    let name = checked_name(name)?;
    let start = super::account::start_of(since, SystemTime::now())?;
    let client = Client::new(&context.settings()?)?;
    let answer: Value =
        client.json(&Call::get(format!("/queues/{name}/metrics")).query("period", period).query("start", &start))?;
    let metrics: QueueMetrics = serde_json::from_value(answer.clone())
        .map_err(|error| Error::new(Kind::Failed, format!("the API answered metrics ff can't read: {error}")))?;
    let series = &metrics.metrics;
    let fifo = series
        .approximate_number_of_groups_with_inflight_messages
        .as_ref()
        .zip(series.number_of_deduplicated_sent_messages.as_ref())
        .filter(|_| is_fifo_queue_name(name));
    let rows: Vec<Vec<String>> = metrics
        .timestamps
        .iter()
        .enumerate()
        .map(|(index, timestamp)| {
            let oldest = series.approximate_age_of_oldest_message.maximum[index];
            let mut row = vec![
                time(timestamp),
                series.approximate_number_of_messages_visible.maximum[index].to_string(),
                series.approximate_number_of_messages_not_visible.maximum[index].to_string(),
                if oldest == 0 { "-".to_owned() } else { age(oldest) },
                series.number_of_messages_sent.sum[index].to_string(),
                series.number_of_messages_received.sum[index].to_string(),
                series.number_of_messages_deleted.sum[index].to_string(),
                series.number_of_empty_receives.sum[index].to_string(),
            ];
            if let Some((groups, repeats)) = fifo {
                row.extend([groups.maximum[index].to_string(), repeats.sum[index].to_string()]);
            }
            row
        })
        .collect();
    let repeats = fifo.map(|(_, repeats)| format!(", repeats {}", repeats.whole())).unwrap_or_default();
    let summary = format!(
        "{name} for {}, a point each {}: sent {}, received {}, deleted {}, empty receives {}{repeats}; at most {} waiting",
        humantime::format_duration(Duration::from_secs(u64::from(period) * metrics.timestamps.len() as u64)),
        humantime::format_duration(Duration::from_secs(metrics.period)),
        series.number_of_messages_sent.whole(),
        series.number_of_messages_received.whole(),
        series.number_of_messages_deleted.whole(),
        series.number_of_empty_receives.whole(),
        series.approximate_number_of_messages_visible.maximum.iter().max().copied().unwrap_or(0)
    );
    let mut head = vec!["TIME (UTC)", "WAITING", "IN FLIGHT", "OLDEST", "SENT", "RECEIVED", "DELETED", "EMPTY"];
    if fifo.is_some() {
        head.extend(["GROUPS IN FLIGHT", "REPEATS"]);
    }
    context.out.result(&answer, || format!("{}\n{summary}", table(&head, &rows)))
}

pub fn set(name: &str, args: &QueueAttributeArgs, no_dead_letter_queue: bool, context: &Context) -> Result<(), Error> {
    let name = checked_name(name)?;
    let mut body = attributes_body(name, args)?;
    if body.is_empty() && args.dead_letter_queue.is_none() && !no_dead_letter_queue {
        return Err(Error::usage(
            "Say what changes: --visibility-timeout, --retention, --delay, --receive-wait, --max-message-size, \
             --dead-letter-queue or --no-dead-letter-queue; a FIFO queue's --content-based-deduplication or \
             --deduplication-scope",
        ));
    }
    let client = Client::new(&context.settings()?)?;
    if let Some(policy) = redrive_policy(&client, args)? {
        body.insert("redrivePolicy".to_owned(), policy);
    }
    if no_dead_letter_queue {
        body.insert("redrivePolicy".to_owned(), Value::Null);
    }
    let queue: Queue = client.json(&Call::patch(format!("/queues/{name}"), Value::Object(body)))?;
    context.out.result(&queue, || format!("{} changed\n{}", queue.name, attributes_text(&queue)))
}

/// `--attribute NAME=VALUE`, as SQS's and SNS's message attributes: a String, or of the type given after the name, as
/// in `price:Number=12`, which a topic's numeric filters need. A name has no colon.
pub(super) fn message_attributes(attributes: &[String]) -> Result<Map<String, Value>, Error> {
    let mut map = Map::new();
    for attribute in attributes {
        let given =
            attribute.split_once('=').map(|(key, value)| (key.split_once(':').unwrap_or((key, "String")), value));
        let Some(((name, kind), value)) = given.filter(|((name, kind), _)| !name.is_empty() && !kind.is_empty()) else {
            return Err(Error::usage(format!(
                "--attribute takes NAME=VALUE, or NAME:TYPE=VALUE: \"{attribute}\" has no name, no type after its colon, \
                 or no ="
            )));
        };
        map.insert(name.to_owned(), json!({ "dataType": kind, "stringValue": value }));
    }
    Ok(map)
}

/// A message's text, as given, a file's or stdin's.
pub(super) fn text_of(body: &str) -> Result<String, Error> {
    String::from_utf8(super::invoke::raw_data(body)?)
        .map_err(|_| Error::usage("A message's body is text, and this one isn't UTF-8: base64 it first"))
}

/// Where a message goes in a queue, or a topic's queues: its group, and what a repeat of it is known by, when they
/// are FIFO ones.
pub struct Place<'a> {
    pub group: Option<&'a str>,
    pub deduplication_id: Option<&'a str>,
}

pub fn send(
    name: &str,
    body: &str,
    delay: Option<&str>,
    attributes: &[String],
    place: Place,
    context: &Context,
) -> Result<(), Error> {
    let name = checked_name(name)?;
    let delay = delay.map(|text| seconds("delay", text, 0, 900)).transpose()?;
    let attributes = message_attributes(attributes)?;
    let text = text_of(body)?;
    let client = Client::new(&context.settings()?)?;
    let mut request = json!({ "body": text });
    if let Some(delay) = delay {
        request["delaySeconds"] = json!(delay);
    }
    if !attributes.is_empty() {
        request["attributes"] = Value::Object(attributes);
    }
    if let Some(group) = place.group {
        request["messageGroupId"] = json!(group);
    }
    if let Some(deduplication_id) = place.deduplication_id {
        request["messageDeduplicationId"] = json!(deduplication_id);
    }
    let sent: Value = client.json(&Call::post(format!("/queues/{name}/messages"), request))?;
    context.out.result(&sent, || {
        let number = sent["sequenceNumber"].as_str().map(|number| format!(", number {number}")).unwrap_or_default();
        format!("sent {} to {name}{number}", sent["messageId"].as_str().unwrap_or_default())
    })
}

/// A message attribute as people read it: NAME=value, or the size of its bytes.
fn attribute_text(name: &str, attribute: &MessageAttribute) -> String {
    match (&attribute.string_value, &attribute.binary_value) {
        (Some(value), _) => format!("{name}={value} ({})", attribute.data_type),
        (None, Some(base64)) => format!("{name}=<{} characters of base64> ({})", base64.len(), attribute.data_type),
        (None, None) => format!("{name} ({})", attribute.data_type),
    }
}

/// The messages received, each with what SQS says of it, then its body.
fn received_text(name: &str, messages: &[Received]) -> String {
    if messages.is_empty() {
        return format!("No message: {name} had none to give within the wait");
    }
    let each: Vec<String> = messages
        .iter()
        .map(|message| {
            let mut lines = vec![format!(
                "message {}, received {} time{}, sent {} UTC by {}",
                message.message_id,
                message.receive_count,
                if message.receive_count == 1 { "" } else { "s" },
                time(&message.sent_at),
                message.sender_id
            )];
            lines.extend(message.message_group_id.iter().map(|group| format!("group {group}")));
            lines.extend(message.sequence_number.iter().map(|number| format!("number {number}")));
            lines.extend(message.message_deduplication_id.iter().map(|id| format!("deduplication ID {id}")));
            lines.extend(message.source_queue_arn.iter().map(|arn| format!("a dead letter of {}", name_in_arn(arn))));
            lines.extend(
                message
                    .attributes
                    .iter()
                    .map(|(attribute, value)| format!("attribute {}", attribute_text(attribute, value))),
            );
            lines.push(if message.deleted == Some(true) {
                "deleted".to_owned()
            } else {
                format!("handle {}", message.receipt_handle)
            });
            lines.push(message.body.clone());
            lines.join("\n")
        })
        .collect();
    each.join("\n\n")
}

pub fn receive(
    name: &str,
    max: u8,
    wait: Option<&str>,
    visibility_timeout: Option<&str>,
    delete: bool,
    context: &Context,
) -> Result<(), Error> {
    let name = checked_name(name)?;
    let wait = wait.map(|text| seconds("wait", text, 0, 20)).transpose()?;
    let visibility_timeout =
        visibility_timeout.map(|text| seconds("visibility-timeout", text, 0, 43_200)).transpose()?;
    let client = Client::new(&context.settings()?)?;
    let mut request = json!({ "maxMessages": max });
    if let Some(wait) = wait {
        request["waitTimeSeconds"] = json!(wait);
    }
    if let Some(visibility_timeout) = visibility_timeout {
        request["visibilityTimeout"] = json!(visibility_timeout);
    }
    // A long poll waits 20 s at most, the queue's own receive wait among them.
    let call = Call::post(format!("/queues/{name}/receive"), request).timeout(Duration::from_secs(60));
    let mut messages: Vec<Received> = client.json(&call)?;
    if delete {
        for message in &mut messages {
            client.done(&Call::delete(format!("/queues/{name}/messages/{}", message.receipt_handle)))?;
            message.deleted = Some(true);
        }
    }
    context.out.result(&messages, || received_text(name, &messages))
}

/// A receipt handle as FF gives them: base64url.
pub fn is_receipt_handle(handle: &str) -> bool {
    !handle.is_empty() && handle.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

pub fn delete_message(name: &str, receipt_handle: &str, context: &Context) -> Result<(), Error> {
    let name = checked_name(name)?;
    if !is_receipt_handle(receipt_handle) {
        return Err(Error::usage(format!(
            "\"{receipt_handle}\" is no receipt handle of FF's: copy one from `ff queues receive`"
        )));
    }
    let client = Client::new(&context.settings()?)?;
    client.done(&Call::delete(format!("/queues/{name}/messages/{receipt_handle}")))?;
    context.out.result(&json!({ "deleted": true, "name": name, "receiptHandle": receipt_handle }), || {
        format!("deleted from {name} the message that handle received, if that was its last receive")
    })
}

/// How a move stands: its state in a word, and for a failed one, why, in words when ff knows the reason.
fn move_state(task: &Move) -> String {
    let reason = match task.failure_reason.as_deref() {
        None => return task.status.to_lowercase(),
        Some("CouldNotDetermineMessageSource") => "the next message came from no queue: say --to",
        Some("AWS.SimpleQueueService.NonExistentQueue") => "the queue the next message goes to is gone: say --to",
        Some("AccessDenied") => "the access key that started it doesn't name the queue the next message goes to",
        Some("TaskTimedOut") => "it ran for 36 hours, the longest a move may",
        Some(other) => other,
    };
    format!("{}: {reason}", task.status.to_lowercase())
}

/// Where a move's messages go, in words.
fn move_destination(task: &Move) -> &str {
    task.destination_arn.as_deref().map(name_in_arn).unwrap_or("where each came from")
}

pub fn redrive(name: &str, to: Option<&str>, rate: Option<u16>, context: &Context) -> Result<(), Error> {
    let name = checked_name(name)?;
    let to = to.map(checked_name).transpose()?;
    let client = Client::new(&context.settings()?)?;
    let mut request = Map::new();
    if let Some(to) = to {
        request.insert("destinationArn".to_owned(), json!(arn_of(&client, to)?));
    }
    if let Some(rate) = rate {
        request.insert("maxNumberOfMessagesPerSecond".to_owned(), json!(rate));
    }
    let started: Move = client.json(&Call::post(format!("/queues/{name}/redrive"), Value::Object(request)))?;
    context.out.result(&started, || {
        format!(
            "sending back the {} message{} of {name}, to {}: `ff queues redrive {name} --status` follows them",
            started.to_move,
            if started.to_move == 1 { "" } else { "s" },
            move_destination(&started)
        )
    })
}

/// The last moves of a dead-letter queue's messages, the last started first.
fn moves_of(client: &Client, name: &str) -> Result<Vec<Move>, Error> {
    client.json(&Call::get(format!("/queues/{name}/redrive")))
}

fn moves_text(name: &str, moves: &[Move]) -> String {
    if moves.is_empty() {
        return format!("No move of {name}'s messages in the last 30 days: `ff queues redrive {name}` starts one");
    }
    let rows: Vec<Vec<String>> = moves
        .iter()
        .map(|task| {
            vec![
                time(&task.started_at),
                format!("{} of {}", task.moved, task.to_move),
                move_destination(task).to_owned(),
                task.max_number_of_messages_per_second.map_or("-".to_owned(), |rate| format!("{rate}/s")),
                move_state(task),
            ]
        })
        .collect();
    table(&["STARTED (UTC)", "SENT BACK", "TO", "RATE", "STATE"], &rows)
}

pub fn moves(name: &str, context: &Context) -> Result<(), Error> {
    let name = checked_name(name)?;
    let client = Client::new(&context.settings()?)?;
    let moves = moves_of(&client, name)?;
    context.out.result(&moves, || moves_text(name, &moves))
}

pub fn cancel_move(name: &str, context: &Context) -> Result<(), Error> {
    let name = checked_name(name)?;
    let client = Client::new(&context.settings()?)?;
    let Some(running) = moves_of(&client, name)?.into_iter().find(|task| task.status == "RUNNING") else {
        return Err(Error::new(Kind::Failed, format!("No move of {name}'s messages runs: there is none to stop")));
    };
    let stopped: Move = client.json(&Call::delete(format!("/queues/{name}/redrive/{}", running.id)))?;
    context.out.result(&stopped, || {
        format!("stopped: {} of the {} messages of {name} were sent back, and stay", stopped.moved, stopped.to_move)
    })
}

pub fn purge(name: &str, yes: bool, context: &Context) -> Result<(), Error> {
    let name = checked_name(name)?;
    let client = Client::new(&context.settings()?)?;
    if !super::functions::confirmed(
        "ff queues purge",
        &format!("Delete every message of the queue {name}? Nothing can bring them back"),
        yes,
    )? {
        return context.out.result(&json!({ "purged": false, "name": name }), || "Nothing deleted".to_owned());
    }
    client.done(&Call::post(format!("/queues/{name}/purge"), json!({})))?;
    context.out.result(&json!({ "purged": true, "name": name }), || format!("deleted every message of {name}"))
}

pub fn delete(name: &str, yes: bool, context: &Context) -> Result<(), Error> {
    let name = checked_name(name)?;
    let client = Client::new(&context.settings()?)?;
    if !super::functions::confirmed(
        "ff queues delete",
        &format!("Delete the queue {name}, with its messages? Nothing can bring them back"),
        yes,
    )? {
        return context.out.result(&json!({ "deleted": false, "name": name }), || "Nothing deleted".to_owned());
    }
    client.done(&Call::delete(format!("/queues/{name}")))?;
    context.out.result(&json!({ "deleted": true, "name": name }), || format!("deleted the queue {name}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend_source::{class_fields, sorted, sorted_keys};

    fn attributes() -> QueueAttributeArgs {
        QueueAttributeArgs {
            visibility_timeout: None,
            retention: None,
            delay: None,
            receive_wait: None,
            max_message_size: None,
            dead_letter_queue: None,
            max_receive_count: None,
            content_based_deduplication: None,
            deduplication_scope: None,
        }
    }

    fn queue() -> Queue {
        serde_json::from_value(json!({
            "name": "orders",
            "url": "https://sqs.ffunc.cloud/000000000001/orders",
            "arn": "arn:aws:sqs:tn-tunis-1:000000000001:orders",
            "visibilityTimeout": 30,
            "messageRetentionPeriod": 345_600,
            "delaySeconds": 0,
            "maximumMessageSize": 1_048_576,
            "receiveMessageWaitTimeSeconds": 20,
            "redrivePolicy": { "deadLetterTargetArn": "arn:aws:sqs:tn-tunis-1:000000000001:orders-dlq", "maxReceiveCount": 3 },
            "redriveAllowPolicy": null,
            "policy": null,
            "fifoQueue": false,
            "tags": { "team": "shop" },
            "messages": { "available": 3, "inFlight": 1, "delayed": 0 },
            "sizeBytes": 2048,
            "createdAt": "2026-10-24T08:00:00.000Z",
            "updatedAt": "2026-10-24T08:00:00.000Z"
        }))
        .unwrap()
    }

    /// A move of twelve messages, three of them moved, to the queues they came from.
    fn task(status: &str, failure_reason: Option<&str>) -> Move {
        Move {
            id: "10f57157-fc38-4da9-a113-4de7e12d05dd".into(),
            status: status.into(),
            destination_arn: None,
            max_number_of_messages_per_second: None,
            moved: 3,
            to_move: 12,
            failure_reason: failure_reason.map(Into::into),
            started_at: "2027-01-02T08:00:00.000Z".into(),
            ended_at: None,
        }
    }

    /// The fields a class of the API's queue DTOs declares, in its order.
    fn api_fields(class: &str) -> Vec<String> {
        class_fields(include_str!("../../../BE/src/queues/dto/queue.dto.ts"), class)
    }

    #[test]
    fn what_ff_reads_and_sends_has_the_apis_fields() {
        let queue = Queue {
            fifo_queue: true,
            content_based_deduplication: Some(true),
            deduplication_scope: Some("queue".into()),
            fifo_throughput_limit: Some("perQueue".into()),
            groups: Some(Groups { total: 2, in_flight: 1 }),
            ..queue()
        };
        assert_eq!(sorted_keys(&queue), sorted(api_fields("QueueView")));
        assert_eq!(sorted_keys(&queue.messages), sorted(api_fields("QueueMessagesView")));
        assert_eq!(sorted_keys(queue.groups.as_ref().unwrap()), sorted(api_fields("QueueGroupsView")));
        assert_eq!(sorted_keys(queue.redrive_policy.as_ref().unwrap()), sorted(api_fields("RedrivePolicyDto")));
        let attribute = MessageAttribute {
            data_type: "String".into(),
            string_value: Some("a".into()),
            binary_value: Some("AA==".into()),
        };
        assert_eq!(sorted_keys(&attribute), sorted(api_fields("MessageAttributeDto")));
        let received = Received {
            message_id: "m".into(),
            receipt_handle: "h".into(),
            body: "b".into(),
            attributes: BTreeMap::new(),
            message_group_id: Some("g".into()),
            message_deduplication_id: Some("d".into()),
            sequence_number: Some("10000000000000000001".into()),
            source_queue_arn: Some("q".into()),
            receive_count: 1,
            sender_id: "s".into(),
            sent_at: "t".into(),
            deleted: None,
        };
        assert_eq!(sorted_keys(&received), sorted(api_fields("ReceivedMessageView")));
        assert_eq!(sorted_keys(&task("RUNNING", None)), sorted(api_fields("MoveTaskView")));
        assert_eq!(
            sorted(vec!["destinationArn".into(), "maxNumberOfMessagesPerSecond".into()]),
            sorted(api_fields("StartMoveDto"))
        );

        // The bodies: every attribute's flag, a dead-letter queue's policy, what only a template gives, and a message's
        // and a receive's fields.
        let mut args = attributes();
        args.receive_wait = Some("10s".into());
        for flag in [&mut args.visibility_timeout, &mut args.retention, &mut args.delay] {
            *flag = Some("10m".into());
        }
        args.max_message_size = Some(2048);
        args.content_based_deduplication = Some(true);
        args.deduplication_scope = Some(DeduplicationScope::MessageGroup);
        let mut body = attributes_body("orders.fifo", &args).unwrap();
        for given_elsewhere in ["redrivePolicy", "redriveAllowPolicy", "policy", "fifoThroughputLimit"] {
            body.insert(given_elsewhere.into(), Value::Null);
        }
        assert_eq!(sorted_keys(&body), sorted(api_fields("QueueAttributesDto")));
        assert_eq!(api_fields("CreateQueueDto"), ["name"]);
        assert_eq!(
            sorted(
                ["body", "attributes", "messageGroupId", "messageDeduplicationId", "delaySeconds"]
                    .map(Into::into)
                    .into()
            ),
            sorted(api_fields("SendMessageDto"))
        );
        assert_eq!(
            sorted(
                ["maxMessages", "waitTimeSeconds", "visibilityTimeout", "receiveRequestAttemptId"]
                    .map(Into::into)
                    .into()
            ),
            sorted(api_fields("ReceiveMessagesDto"))
        );
    }

    #[test]
    fn names_follow_sqs_as_the_api_does_a_fifo_queues_ending_with_fifo() {
        let (longest, too_long) = (format!("{}.fifo", "q".repeat(75)), format!("{}.fifo", "q".repeat(76)));
        for name in ["orders", "A", "orders_2-eu", &"q".repeat(80), "orders.fifo", &longest] {
            assert!(checked_name(name).is_ok(), "{name}");
        }
        for name in ["", "with space", "orders.v2", "é", &"q".repeat(81), ".fifo", "orders.FIFO", &too_long] {
            assert!(checked_name(name).unwrap_err().message.contains("can't be a queue's name"), "{name}");
        }
    }

    #[test]
    fn durations_are_whole_seconds_within_sqss_bounds_as_numbers_or_with_units() {
        assert_eq!(seconds("visibility-timeout", "30", 0, 43_200).unwrap(), 30);
        assert_eq!(seconds("visibility-timeout", "12h", 0, 43_200).unwrap(), 43_200);
        assert_eq!(seconds("retention", "14d", 60, 1_209_600).unwrap(), 1_209_600);
        assert_eq!(seconds("delay", "15m", 0, 900).unwrap(), 900);
        for refused in ["43201", "13h", "1.5s", "soon", "-1"] {
            let error = seconds("visibility-timeout", refused, 0, 43_200).unwrap_err();
            assert_eq!(
                (error.exit_code(), error.message.as_str()),
                (2, "--visibility-timeout takes whole seconds from 0s to 12h, such as 30s, 15m or 4d"),
                "{refused}"
            );
        }
        assert_eq!(
            seconds("retention", "59s", 60, 1_209_600).unwrap_err().message,
            "--retention takes whole seconds from 1m to 14d, such as 30s, 15m or 4d"
        );
    }

    #[test]
    fn the_flags_give_the_apis_attributes_and_a_queue_is_not_its_own_dead_letter_queue() {
        let mut args = attributes();
        args.visibility_timeout = Some("1m".into());
        args.retention = Some("1d".into());
        args.receive_wait = Some("20s".into());
        args.max_message_size = Some(262_144);
        args.dead_letter_queue = Some("orders-dlq".into());
        assert_eq!(
            Value::Object(attributes_body("orders", &args).unwrap()),
            json!({ "visibilityTimeout": 60, "messageRetentionPeriod": 86_400, "receiveMessageWaitTimeSeconds": 20, "maximumMessageSize": 262_144 })
        );
        args.dead_letter_queue = Some("orders".into());
        assert_eq!(attributes_body("orders", &args).unwrap_err().message, "A queue can't be its own dead-letter queue");
        args.dead_letter_queue = Some("dead.letters".into());
        assert_eq!(attributes_body("orders", &args).unwrap_err().exit_code(), 2);
        assert!(attributes_body("orders", &attributes()).unwrap().is_empty());
    }

    #[test]
    fn a_fifo_queues_flags_give_sqss_two_attributes_and_a_standard_queue_has_neither() {
        let mut args = attributes();
        args.content_based_deduplication = Some(false);
        args.deduplication_scope = Some(DeduplicationScope::MessageGroup);
        assert_eq!(
            Value::Object(attributes_body("orders.fifo", &args).unwrap()),
            json!({ "contentBasedDeduplication": false, "deduplicationScope": "messageGroup" })
        );
        let refused = attributes_body("orders", &args).unwrap_err();
        assert_eq!(refused.exit_code(), 2);
        assert!(
            refused.message.ends_with("whose name ends with .fifo: orders is a standard one"),
            "{}",
            refused.message
        );
    }

    #[test]
    fn a_fifo_queue_says_how_it_knows_a_repeat_and_its_groups() {
        let mut queue = queue();
        assert_eq!((kind(&queue), repeats_known(&queue)), ("standard", None));
        queue.fifo_queue = true;
        queue.content_based_deduplication = Some(false);
        queue.deduplication_scope = Some("queue".into());
        assert_eq!(kind(&queue), "FIFO");
        assert_eq!(
            repeats_known(&queue).as_deref(),
            Some("by their deduplication ID, which each message is sent with, in the whole queue")
        );
        queue.content_based_deduplication = Some(true);
        queue.deduplication_scope = Some("messageGroup".into());
        assert_eq!(
            repeats_known(&queue).as_deref(),
            Some("by their deduplication ID, or their body when sent without one, in their group")
        );
        assert_eq!(
            groups_text(&Groups { total: 7, in_flight: 2 }),
            "\ngroups              7, 2 with a message in flight"
        );
    }

    #[test]
    fn a_queue_reads_with_its_attributes_in_words_and_its_endpoint() {
        let queue = queue();
        assert_eq!(endpoint_of(&queue.url), "https://sqs.ffunc.cloud");
        assert_eq!(endpoint_of("http://localhost:3003/000000000001/orders"), "http://localhost:3003");
        assert_eq!(messages_text(&queue.messages), "3 waiting, 1 in flight");
        assert_eq!(
            attributes_text(&queue),
            "visibility timeout  30 seconds\nretention           4 days\ndelivery delay      0 seconds\nreceive wait        20 seconds\nlargest message     1048576 bytes\ndead letters        to orders-dlq after 3 receives"
        );
        assert_eq!(
            [bytes(0), bytes(1), bytes(46), bytes(1536), bytes(2048), bytes(5 * 1_048_576)],
            ["0 bytes", "1 byte", "46 bytes", "1.5 KB", "2 KB", "5 MB"]
        );
        assert_eq!([words(1), words(60), words(90), words(43_200)], ["1 second", "1 minute", "90 seconds", "12 hours"]);
    }

    #[test]
    fn a_dead_letter_queue_says_which_queues_may_use_it_when_not_every_one_may() {
        let mut queue = queue();
        let mut taken = |policy: Value| {
            queue.redrive_allow_policy = Some(policy);
            taken_from(&queue)
        };
        assert_eq!(taken(json!({ "redrivePermission": "allowAll" })), None);
        assert_eq!(taken(json!({ "redrivePermission": "denyAll" })).as_deref(), Some("no queue"));
        let arns = ["jobs", "mail"].map(|name| format!("arn:aws:sqs:tn-tunis-1:000000000001:{name}"));
        let only = taken(json!({ "redrivePermission": "byQueue", "sourceQueueArns": arns }));
        assert_eq!(only.as_deref(), Some("only jobs, mail"));
        assert!(attributes_text(&queue).ends_with("receives\ndead letters of     only jobs, mail"));
    }

    #[test]
    fn moves_read_with_how_far_each_is_where_to_and_why_one_failed() {
        assert!(moves_text("dlq", &[]).contains("`ff queues redrive dlq` starts one"));
        let to_jobs = Move {
            destination_arn: Some("arn:aws:sqs:tn-tunis-1:000000000001:jobs".into()),
            max_number_of_messages_per_second: Some(5),
            ..task("RUNNING", None)
        };
        let text = moves_text("dlq", &[to_jobs, task("FAILED", Some("CouldNotDetermineMessageSource"))]);
        let rows: Vec<String> =
            text.lines().map(|line| line.split_whitespace().collect::<Vec<_>>().join(" ")).collect();
        assert_eq!(rows[0], "STARTED (UTC) SENT BACK TO RATE STATE");
        assert!(rows[1].ends_with("3 of 12 jobs 5/s running"), "{}", rows[1]);
        assert!(
            rows[2].ends_with("3 of 12 where each came from - failed: the next message came from no queue: say --to"),
            "{}",
            rows[2]
        );
        assert_eq!(move_state(&task("FAILED", Some("SomethingNew"))), "failed: SomethingNew");
    }

    #[test]
    fn messages_received_read_with_their_attributes_and_handle_or_deleted() {
        let mut received: Vec<Received> = serde_json::from_value(json!([{
            "messageId": "7e4d1c2a-0000-4000-8000-000000000001",
            "receiptHandle": "MTo6MTo3ZTRk",
            "body": "{\"order\": 42}",
            "attributes": { "item": { "dataType": "String", "stringValue": "harissa" }, "picture": { "dataType": "Binary", "binaryValue": "AAEC" } },
            "messageGroupId": "customer-42",
            "receiveCount": 1,
            "senderId": "AKFF7Q2MLKX4RTZB3W5N",
            "sentAt": "2026-10-24T08:00:00.000Z"
        }]))
        .unwrap();
        assert_eq!(
            received_text("orders", &received),
            "message 7e4d1c2a-0000-4000-8000-000000000001, received 1 time, sent 2026-10-24 08:00:00 UTC by AKFF7Q2MLKX4RTZB3W5N\n\
             group customer-42\nattribute item=harissa (String)\nattribute picture=<4 characters of base64> (Binary)\nhandle MTo6MTo3ZTRk\n{\"order\": 42}"
        );
        received[0].deleted = Some(true);
        assert!(received_text("orders", &received).contains("\ndeleted\n"));
        assert_eq!(received_text("orders", &[]), "No message: orders had none to give within the wait");
    }

    #[test]
    fn attributes_are_name_equals_value_strings_and_handles_are_ffs() {
        assert_eq!(
            Value::Object(message_attributes(&["item=harissa".into(), "note=a=b".into(), "empty=".into()]).unwrap()),
            json!({
                "item": { "dataType": "String", "stringValue": "harissa" },
                "note": { "dataType": "String", "stringValue": "a=b" },
                "empty": { "dataType": "String", "stringValue": "" }
            })
        );
        assert_eq!(
            Value::Object(message_attributes(&["price:Number=12".into(), "note=a:b".into()]).unwrap()),
            json!({
                "price": { "dataType": "Number", "stringValue": "12" },
                "note": { "dataType": "String", "stringValue": "a:b" }
            })
        );
        for refused in ["item", "=harissa", "price:=12", ":Number=12"] {
            assert_eq!(message_attributes(&[refused.into()]).unwrap_err().exit_code(), 2, "{refused}");
        }
        assert!(is_receipt_handle("MTo6MTo3ZTRk_-"));
        for refused in ["", "a/b", "a b", "a+b=="] {
            assert!(!is_receipt_handle(refused), "{refused}");
        }
    }
}
