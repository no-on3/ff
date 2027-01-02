//! A template's topics and what gets their messages: `AWS::SNS::Topic` with the subscriptions it lists,
//! `AWS::SNS::Subscription`, and a function's SNS events, which call it or go through a queue it reads, as SAM makes
//! them.

use std::collections::BTreeMap;

use serde_json::{Map, Value, json};

use super::{
    A_FUNCTION, A_QUEUE, A_TOPIC, DEAD_LETTER_QUEUE, DEFAULT_BATCH_SIZE, Fifo, Known, Mapping, Naming, Place, Policies,
    Problems, QUEUE, Reading, check_standard, fifo_attributes, is_fifo, is_fifo_queue_arn, own_arn, said,
};
use crate::api::types::{StackResource, name_in_arn, qualified_name_in_arn};
use crate::config::{is_fifo_topic_name, is_topic_name};
use crate::delivery_policy::DeliveryPolicy;
use crate::filter_policy::{Filter, MESSAGE_ATTRIBUTES, MESSAGE_BODY};
use crate::sam::resolve::{self, FUNCTION};
use crate::sigv4::sha256_hex;

pub const TOPIC: &str = "AWS::SNS::Topic";
/// A topic's own, of the types that subscribe to one, and what SAM makes of a function's SNS event.
pub const SUBSCRIPTION: &str = "AWS::SNS::Subscription";
/// A topic's policy, which FF keeps without effect, as one of the topic's attributes: its own account publishes to it.
pub const TOPIC_POLICY: &str = "AWS::SNS::TopicPolicy";

const FIFO_TOPIC: Fifo = Fifo {
    property: "FifoTopic",
    what: "topic",
    choices: &[("FifoThroughputScope", "fifoThroughputScope", ["Topic", "MessageGroup"])],
};

pub(super) const TOPICS: Naming = Naming {
    valid: |name| is_topic_name(name) && !is_fifo_topic_name(name),
    rule: "1 to 256 letters, digits, hyphens or underscores, as SNS's, a FIFO topic's alone ending with .fifo, which \
           FifoTopic true makes",
    ending: "",
    fifo: Some((FIFO_TOPIC.property, &FIFO_TOPICS)),
    ..FIFO_TOPICS
};

const FIFO_TOPICS: Naming = Naming {
    kind: TOPIC,
    property: "TopicName",
    what: "topic",
    valid: is_fifo_topic_name,
    rule: "1 to 256 letters, digits, hyphens or underscores, the last five .fifo, as SNS's for a FIFO topic",
    most: 256,
    ending: ".fifo",
    lower_case: false,
    fifo: None,
};

/// SNS's bounds on a topic's largest message and its default, in bytes, and the most characters of a name it shows.
const MESSAGE_BYTES: (i64, i64) = (1024, 1_048_576);
pub const DEFAULT_MESSAGE_BYTES: u32 = 262_144;
const MOST_DISPLAY_NAME: usize = 100;
/// The most characters of a resource's physical ID, which the stack keeps.
const MOST_PHYSICAL_ID: usize = 1024;

/// A topic of the template, as FF's API takes it.
#[derive(Debug, PartialEq)]
pub struct Topic {
    pub id: String,
    pub name: String,
    /// Its attributes by FF's API's names, each one CloudFormation sets: the template's, else SNS's default; its policy
    /// when the template gives it one, or null when the stack's last deploy did.
    pub attributes: Value,
    pub tags: BTreeMap<String, String>,
    pub policies: Policies,
}

impl Topic {
    pub(super) fn with_policy(mut self, policy: Option<Value>) -> Self {
        if let Some(policy) = policy {
            self.attributes["policy"] = policy;
        }
        self
    }

    /// What the stack keeps of it.
    pub fn resource(&self) -> StackResource {
        StackResource {
            logical_id: self.id.clone(),
            kind: TOPIC.to_owned(),
            physical_id: Some(self.name.clone()),
            deletion_policy: self.policies.deletion,
        }
    }
}

/// What gets a topic's messages, as FF's API takes it.
#[derive(Debug, PartialEq)]
pub struct Subscription {
    pub id: String,
    /// The topic's name.
    pub topic: String,
    /// `sqs`, `lambda` or `https`.
    pub protocol: &'static str,
    /// A queue's or a function's ARN, or an address.
    pub endpoint: String,
    /// Its attributes by FF's API's names, each of them: the template's, else what a new subscription has.
    pub attributes: Value,
    pub policies: Policies,
    /// Where the template says it: a JSON pointer, for a problem.
    pub at: String,
}

impl Subscription {
    /// What tells it from the account's others: its physical ID.
    pub fn key(&self) -> String {
        subscription_key(&self.topic, self.protocol, &self.endpoint)
    }

    /// What the stack keeps of it.
    pub fn resource(&self) -> StackResource {
        StackResource {
            logical_id: self.id.clone(),
            kind: SUBSCRIPTION.to_owned(),
            physical_id: Some(self.key()),
            deletion_policy: self.policies.deletion,
        }
    }
}

/// What tells a subscription from the account's others, as SNS keeps one of an endpoint to a topic: the topic's name,
/// the protocol and the endpoint, a queue's or a function's by its name; an address too long for a physical ID by its
/// SHA-256. Known before the subscription is made, where its ARN isn't.
pub fn subscription_key(topic: &str, protocol: &str, endpoint: &str) -> String {
    let named = if protocol == "https" { endpoint } else { qualified_name_in_arn(endpoint) };
    let key = format!("{topic}:{protocol}:{named}");
    if key.chars().count() <= MOST_PHYSICAL_ID {
        return key;
    }
    format!("{topic}:{protocol}:{}", sha256_hex(endpoint.as_bytes()))
}

/// A subscription in words, by its physical ID: `the subscription of the queue mail to the topic orders`.
pub(super) fn subscription_in_words(key: &str) -> String {
    let mut parts = key.splitn(3, ':');
    let [topic, protocol, endpoint] = std::array::from_fn(|_| parts.next().unwrap_or_default());
    let what = match protocol {
        "sqs" => "the queue ",
        "lambda" => "the function ",
        _ => "",
    };
    format!("the subscription of {what}{endpoint} to the topic {topic}")
}

/// A topic of the template as FF's API takes it: SNS's attributes, a FIFO topic's own among them, and its tags.
pub(super) fn topic(reading: &mut Reading, name: String, policies: Policies) -> Option<Topic> {
    let display_name = if reading.has("DisplayName") { reading.text("DisplayName") } else { Some(String::new()) };
    if display_name.as_ref().is_some_and(|name| name.chars().count() > MOST_DISPLAY_NAME) {
        reading.problem("DisplayName", format!("DisplayName has {MOST_DISPLAY_NAME} characters at most, as SNS's"));
    }
    let signature = reading.one_of("SignatureVersion", ["1", "2"]);
    let (least, most) = MESSAGE_BYTES;
    let largest = match reading.has("MaximumMessageSize") {
        true => reading.number("MaximumMessageSize", least, most, "bytes"),
        false => Some(DEFAULT_MESSAGE_BYTES),
    };
    let fifo = fifo_attributes(reading, &FIFO_TOPIC, is_fifo_topic_name(&name));
    let tags = if reading.has("Tags") { reading.tag_list("Tags") } else { BTreeMap::new() };
    let mut attributes = fifo?;
    attributes.insert("displayName".to_owned(), display_name?.into());
    attributes.insert("signatureVersion".to_owned(), signature?.into());
    attributes.insert("maximumMessageSize".to_owned(), largest?.into());
    Some(Topic { id: reading.id.to_owned(), name, attributes: Value::Object(attributes), tags, policies })
}

/// What subscribes, and where the template says it.
struct Subscriber {
    topic: String,
    protocol: &'static str,
    endpoint: String,
    /// The path of what the template says of its endpoint.
    at: String,
}

/// The Protocol and the Endpoint under `at`, a path's start: a queue or a function of the account's, or an address.
fn subscriber(reading: &mut Reading, at: &str, topic: String, place: &Place) -> Option<Subscriber> {
    let (protocol_at, endpoint_at) = (format!("{at}Protocol"), format!("{at}Endpoint"));
    let given = reading.needed(&protocol_at, "sqs, lambda or https")?;
    let (protocol, endpoint) = match given.as_str() {
        "sqs" => ("sqs", own_arn(reading, &endpoint_at, A_QUEUE, place)?),
        "lambda" => ("lambda", own_arn(reading, &endpoint_at, A_FUNCTION, place)?),
        "https" => ("https", reading.needed(&endpoint_at, "the address, https://…")?),
        other => {
            reading.problem(&protocol_at, format!("{} {other}: sqs, lambda or https", said(&protocol_at)));
            return None;
        }
    };
    if protocol == "https" && !endpoint.starts_with("https://") {
        let message = format!("{} {endpoint}: an address that starts with https://", said(&endpoint_at));
        reading.problem(&endpoint_at, message);
        return None;
    }
    Some(Subscriber { topic, protocol, endpoint, at: endpoint_at })
}

/// A subscription of the template's, its attributes under `at`, a path's start.
fn subscription(
    reading: &mut Reading,
    at: &str,
    id: String,
    subscriber: Subscriber,
    place: &Place,
    policies: Policies,
) -> Option<Subscription> {
    if !is_fifo_topic_name(&subscriber.topic) {
        check_standard(reading, &subscriber.at, &subscriber.endpoint, "SNS's for a standard topic");
    } else if subscriber.protocol != "sqs" {
        let message = format!(
            "{}: a FIFO topic's messages go to queues alone, as SNS's: a function gets them through one, which its SNS \
             event's SqsSubscription makes",
            said(&subscriber.at)
        );
        reading.problem(&subscriber.at, message);
    }
    let attributes = attributes(reading, at, &subscriber, place)?;
    let Subscriber { topic, protocol, endpoint, at } = subscriber;
    Some(Subscription { id, topic, protocol, endpoint, attributes, policies, at: reading.pointer_to(&at) })
}

/// A subscription's attributes as FF's API takes them, each what a new subscription has when it is left out.
fn attributes(reading: &mut Reading, at: &str, subscriber: &Subscriber, place: &Place) -> Option<Value> {
    let path = |name: &str| format!("{at}{name}");
    let (filter_at, raw_at, delivery_at) = (path("FilterPolicy"), path("RawMessageDelivery"), path("DeliveryPolicy"));
    let scope = reading.one_of(&path("FilterPolicyScope"), [MESSAGE_ATTRIBUTES, MESSAGE_BODY]);
    let filter = match reading.has(&filter_at) {
        true => filter_policy(reading, &filter_at, scope.as_deref()),
        false => Some(Value::Null),
    };
    let raw = reading.boolean(&raw_at, false);
    if raw == Some(true) && subscriber.protocol == "lambda" {
        reading.problem(&raw_at, format!("{}: a function gets SNS's event always, as SNS's", said(&raw_at)));
    }
    let delivery = if reading.has(&delivery_at) { json_object(reading, &delivery_at) } else { Some(Value::Null) };
    if let Some(policy) = delivery.as_ref().filter(|policy| policy.is_object()) {
        let refused = match subscriber.protocol {
            "https" => DeliveryPolicy::of(policy, raw == Some(true)).err(),
            _ => Some("it says how an address is delivered to, and this is none".to_owned()),
        };
        if let Some(why) = refused {
            reading.problem(&delivery_at, format!("{}: {why}", said(&delivery_at)));
        }
    }
    let dead_letters = match reading.has(&path("RedrivePolicy")) {
        true => dead_letter_queue(reading, &path("RedrivePolicy"), subscriber, place).map(Value::from),
        false => Some(Value::Null),
    };
    Some(json!({
        "rawMessageDelivery": raw?,
        "filterPolicy": filter?,
        "filterPolicyScope": scope?,
        "deliveryPolicy": delivery?,
        "deadLetterQueueArn": dead_letters?,
    }))
}

/// A JSON object, given as one or as its text, as CloudFormation takes one.
fn json_object(reading: &mut Reading, path: &str) -> Option<Value> {
    let given = reading.known(path)?;
    let object = match given {
        Value::String(text) => serde_json::from_str(&text).ok(),
        given => Some(given),
    };
    let object = object.filter(Value::is_object);
    if object.is_none() {
        reading.problem(path, format!("{} is a JSON object, or its text", said(path)));
    }
    object
}

/// A FilterPolicy, null for the empty one, which every message passes; one SNS refuses is a problem in its words.
fn filter_policy(reading: &mut Reading, path: &str, scope: Option<&str>) -> Option<Value> {
    let policy = json_object(reading, path)?;
    match Filter::of(&policy, scope.unwrap_or(MESSAGE_BODY)) {
        Ok(filter) => Some(filter.map_or(Value::Null, |_| policy)),
        Err(why) => {
            let why = why.strip_prefix("FilterPolicy: ").unwrap_or(&why);
            reading.problem(path, format!("{}: {why}, as SNS says", said(path)));
            None
        }
    }
}

/// The queue a RedrivePolicy names, by its ARN: where what can't be delivered goes, FIFO for a FIFO queue's
/// subscription, standard for a standard topic's.
fn dead_letter_queue(reading: &mut Reading, path: &str, subscriber: &Subscriber, place: &Place) -> Option<String> {
    let target_at = format!("{path}/deadLetterTargetArn");
    let target = own_arn(reading, &target_at, DEAD_LETTER_QUEUE, place)?;
    if !is_fifo_topic_name(&subscriber.topic) {
        check_standard(reading, &target_at, &target, "SNS's for a standard topic");
    } else if is_fifo_queue_arn(&subscriber.endpoint) && !is_fifo_queue_arn(&target) {
        let message = format!(
            "{} {target}: the dead-letter queue of a FIFO queue's subscription is a FIFO queue, as SNS's, and this one \
             is a standard one",
            said(&target_at)
        );
        reading.problem(&target_at, message);
    }
    Some(target)
}

/// The subscriptions a topic lists, an Endpoint and a Protocol each, under logical IDs of their own: the topic's with
/// `Subscription1`, past those the template gives another resource.
pub(super) fn inline_subscriptions(
    reading: &mut Reading,
    topic: &str,
    place: &Place,
    policies: Policies,
    resources: &Map<String, Value>,
) -> Vec<Subscription> {
    let Some(listed) = reading.at("Subscription") else { return Vec::new() };
    let Some(listed) = listed.as_array() else {
        reading.problem("Subscription", "Subscription is a list of an Endpoint and a Protocol each".to_owned());
        return Vec::new();
    };
    let own = reading.id;
    let free = (1..).map(|number| format!("{own}Subscription{number}")).filter(|id| !resources.contains_key(id));
    let mut subscriptions = Vec::new();
    for (index, id) in (0..listed.len()).zip(free) {
        let at = format!("Subscription/{index}/");
        let Some(subscriber) = subscriber(reading, &at, topic.to_owned(), place) else { continue };
        subscriptions.extend(subscription(reading, &at, id, subscriber, place, policies));
    }
    subscriptions
}

/// An `AWS::SNS::Subscription` of the template.
pub(super) fn resource(reading: &mut Reading, place: &Place, policies: Policies) -> Option<Subscription> {
    let topic = own_arn(reading, "TopicArn", A_TOPIC, place);
    let subscriber = subscriber(reading, "", name_in_arn(&topic?).to_owned(), place)?;
    subscription(reading, "", reading.id.to_owned(), subscriber, place, policies)
}

/// A function's SNS event: its subscription to the topic, which calls the function, or with SqsSubscription sends to a
/// queue, and the function's reading of that queue.
pub(super) fn event(
    reading: &mut Reading,
    event: &str,
    at: &str,
    arn: &str,
    place: &Place,
    policies: Policies,
) -> Option<(Subscription, Option<Mapping>)> {
    let (topic_at, through) = (format!("{at}/Topic"), format!("{at}/SqsSubscription"));
    let topic = own_arn(reading, &topic_at, A_TOPIC, place);
    let goes_through = reading.at(&through).is_some_and(|given| *given != Value::Bool(false));
    let mapping = if goes_through { Some(event_queue(reading, event, &through, place)?) } else { None };
    let topic = name_in_arn(&topic?).to_owned();
    let subscriber = match &mapping {
        Some(mapping) => {
            let at = format!("{through}/QueueArn");
            Subscriber { topic, protocol: "sqs", endpoint: mapping.queue_arn.clone(), at }
        }
        None => Subscriber { topic, protocol: "lambda", endpoint: arn.to_owned(), at: topic_at },
    };
    let id = format!("{}{event}", reading.id);
    Some((subscription(reading, &format!("{at}/"), id, subscriber, place, policies)?, mapping))
}

/// The function reading the queue its SNS event goes through: one of the account's, its QueueArn and its QueueUrl
/// given, or the one SAM makes for `true`, which `with_event_queues` wrote there.
fn event_queue(reading: &mut Reading, event: &str, at: &str, place: &Place) -> Option<Mapping> {
    match reading.at(at) {
        Some(Value::Bool(_)) => {
            let message = format!(
                "{}: SAM names the queue it makes {}, as another resource of the template is named",
                said(at),
                event_queue_id(reading.id, event)
            );
            reading.problem(at, message);
            return None;
        }
        Some(Value::Object(_)) => {}
        _ => {
            reading.problem(at, format!("{} is true, or a queue's QueueArn and its QueueUrl", said(at)));
            return None;
        }
    }
    let queue_arn = own_arn(reading, &format!("{at}/QueueArn"), A_QUEUE, place);
    reading.needed(&format!("{at}/QueueUrl"), "the queue's URL, as SAM wants both");
    let size_at = format!("{at}/BatchSize");
    let batch_size = match reading.has(&size_at) {
        // SAM gives the mapping no batching window, without which Lambda takes ten at most.
        true => reading.sam_number(&size_at, 1, DEFAULT_BATCH_SIZE.into(), "messages"),
        false => Some(DEFAULT_BATCH_SIZE),
    };
    Some(Mapping {
        event: event.to_owned(),
        ending: format!("{event}EventSourceMapping"),
        at: reading.pointer_to(&format!("{at}/QueueArn")),
        queue_arn: queue_arn?,
        batch_size: batch_size?,
        batching_window: 0,
        report_batch_item_failures: false,
        max_concurrency: None,
        filters: Vec::new(),
        // SAM enables it whatever the event's Enabled says.
        enabled: true,
    })
}

/// The logical ID SAM gives the queue it makes for a function's SNS event.
fn event_queue_id(function: &str, event: &str) -> String {
    format!("{function}{event}Queue")
}

/// The template with the queue SAM makes for each SNS event whose SqsSubscription is true, a FIFO one for a FIFO topic
/// of the template, and the event naming it as it would one of the template's: what is left does as for a queue given.
pub(super) fn with_event_queues(mut template: Value, known: &Known) -> Value {
    let Some(resources) = template.get_mut("Resources").and_then(Value::as_object_mut) else { return template };
    let mut made = Vec::new();
    for (id, function) in resources.iter().filter(|(_, resource)| resource["Type"] == FUNCTION) {
        let events = function.pointer("/Properties/Events").and_then(Value::as_object);
        for (event, given) in events.into_iter().flatten() {
            let through = given.pointer("/Properties/SqsSubscription");
            let queue_id = event_queue_id(id, event);
            if given["Type"] != "SNS" || through != Some(&Value::Bool(true)) || resources.contains_key(&queue_id) {
                continue;
            }
            let topic = given.pointer("/Properties/Topic").and_then(resource_named).and_then(|id| resources.get(id));
            let is_fifo_topic = topic
                .and_then(|topic| topic.pointer("/Properties/FifoTopic"))
                .is_some_and(|given| is_fifo(Some(&known.resolve(given))));
            let mut queue = json!({ "Type": QUEUE, "Properties": {} });
            if is_fifo_topic {
                queue["Properties"]["FifoQueue"] = true.into();
            }
            for policy in ["DeletionPolicy", "UpdateReplacePolicy"] {
                if let Some(given) = function.get(policy) {
                    queue[policy] = given.clone();
                }
            }
            made.push((id.clone(), event.clone(), queue_id, queue));
        }
    }
    for (function, event, queue_id, queue) in made {
        resources[&function]["Properties"]["Events"][&event]["Properties"]["SqsSubscription"] =
            json!({ "QueueArn": { "Fn::GetAtt": [queue_id, "Arn"] }, "QueueUrl": { "Ref": queue_id } });
        resources.insert(queue_id, queue);
    }
    template
}

/// The resource a value names, by `Ref` or `Fn::GetAtt`.
fn resource_named(value: &Value) -> Option<&str> {
    match resolve::intrinsic(value.as_object()?)? {
        ("Ref", name) => name.as_str(),
        ("Fn::GetAtt", args) => args.get(0)?.as_str(),
        _ => None,
    }
}

/// Notes each subscription of an endpoint to a topic that has one already: SNS keeps one.
pub(super) fn check_once(subscriptions: &[Subscription], problems: &mut Problems) {
    for (index, subscription) in subscriptions.iter().enumerate() {
        let key = subscription.key();
        if let Some(other) = subscriptions[..index].iter().find(|other| other.key() == key) {
            let message = format!(
                "{}: {} is {}'s too: SNS keeps one of an endpoint to a topic",
                subscription.id,
                subscription_in_words(&key),
                other.id
            );
            problems.push((subscription.at.clone(), message));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::types::DeletionPolicy;
    use crate::sam::plan::tests::{PLACE, planned, resource, retained};
    use crate::sam::plan::{ALIAS, MAPPING, Output, outputs, removed};
    use crate::sam::read;

    /// A template's topics and their subscriptions of every kind, a fixture `sam validate --lint` takes.
    const WITH_TOPICS: &str = include_str!("../testdata/topics.yaml");

    fn arn(service: &str, name: &str) -> String {
        format!("arn:aws:{service}:tn-tunis-1:000000000001:{name}")
    }

    #[test]
    fn makes_a_templates_topics_and_subscribes_what_it_lists_its_own_resources_and_its_functions_events() {
        let plan = planned(WITH_TOPICS, &[], &[("Store", "tunis")]).unwrap();

        let [orders, steps] = &plan.topics[..] else { panic!("{plan:?}") };
        // SNS's defaults where the template says nothing; its policy as one of its attributes.
        let policy = json!({
            "Version": "2012-10-17",
            "Statement": [{
                "Effect": "Allow",
                "Principal": { "Service": "s3.amazonaws.com" },
                "Action": "sns:Publish",
                "Resource": arn("sns", "orders"),
            }],
        });
        assert_eq!(
            (orders.name.as_str(), &orders.attributes, orders.tags["team"].as_str()),
            (
                "orders",
                &json!({
                    "displayName": "Orders",
                    "signatureVersion": "2",
                    "maximumMessageSize": 262_144,
                    "policy": policy,
                }),
                "shop"
            )
        );
        assert_eq!(
            (steps.name.as_str(), &steps.attributes),
            (
                "shop-Steps-SUFFIX000002.fifo",
                &json!({
                    "displayName": "",
                    "signatureVersion": "1",
                    "maximumMessageSize": 262_144,
                    "contentBasedDeduplication": true,
                    "fifoThroughputScope": "MessageGroup",
                })
            )
        );

        let attributes = |changed: Value| {
            let mut attributes = json!({
                "rawMessageDelivery": false,
                "filterPolicy": null,
                "filterPolicyScope": "MessageAttributes",
                "deliveryPolicy": null,
                "deadLetterQueueArn": null,
            });
            attributes.as_object_mut().unwrap().extend(changed.as_object().unwrap().clone());
            attributes
        };
        let step_queue = "shop-ThanksStepQueue-SUFFIX000001.fifo";
        let wanted = [
            ("OrdersSubscription1", "orders", "sqs", arn("sqs", "mail"), attributes(json!({}))),
            (
                "Audit",
                "orders",
                "https",
                "https://audit.example.tn/orders".to_owned(),
                attributes(json!({
                    "rawMessageDelivery": true,
                    "deliveryPolicy": { "healthyRetryPolicy": { "numRetries": 5 } },
                    "deadLetterQueueArn": arn("sqs", "failed"),
                })),
            ),
            // The event calls the function's alias, as SAM's.
            (
                "ThanksPaid",
                "orders",
                "lambda",
                arn("lambda", "function:thanks:live"),
                attributes(json!({
                    "filterPolicy": { "store": ["tunis"], "price": [{ "numeric": [">=", 100] }] },
                    "filterPolicyScope": "MessageBody",
                })),
            ),
            // A FIFO topic's queue, which SAM makes, a FIFO one.
            ("ThanksStep", steps.name.as_str(), "sqs", arn("sqs", step_queue), attributes(json!({}))),
            ("ReportTaken", "orders", "sqs", arn("sqs", "reports"), attributes(json!({}))),
        ];
        let made: Vec<_> = plan
            .subscriptions
            .iter()
            .map(|one| {
                (one.id.as_str(), one.topic.as_str(), one.protocol, one.endpoint.clone(), one.attributes.clone())
            })
            .collect();
        assert_eq!(made, wanted);

        let [thanks, report] = &plan.functions[..] else { panic!("{plan:?}") };
        assert_eq!(thanks.dead_letter, Some(arn("sns", "orders")));
        let reads = |function: &crate::sam::plan::Function| {
            let [mapping] = &function.mappings[..] else { panic!("{function:?}") };
            (mapping.queue().to_owned(), mapping.batch_size, mapping.enabled)
        };
        assert_eq!(
            (reads(thanks), reads(report)),
            ((step_queue.to_owned(), 10, true), ("reports".to_owned(), 5, true))
        );

        let subscription = |id: &str, key: &str| resource(id, SUBSCRIPTION, Some(key));
        assert_eq!(
            plan.resources()[2..],
            [
                resource("ThanksStepEventSourceMapping", MAPPING, Some(&format!("thanks:{step_queue}"))),
                resource("Report", FUNCTION, Some("report")),
                resource("ReportTakenEventSourceMapping", MAPPING, Some("report:reports")),
                resource("Mail", QUEUE, Some("mail")),
                resource("Reports", QUEUE, Some("reports")),
                resource("Failed", QUEUE, Some("failed")),
                resource("ThanksStepQueue", QUEUE, Some(step_queue)),
                resource("Orders", TOPIC, Some("orders")),
                resource("Steps", TOPIC, Some(&steps.name)),
                subscription("OrdersSubscription1", "orders:sqs:mail"),
                retained("Audit", SUBSCRIPTION, Some("orders:https:https://audit.example.tn/orders")),
                subscription("ThanksPaid", "orders:lambda:thanks:live"),
                subscription("ThanksStep", &format!("{}:sqs:{step_queue}", steps.name)),
                subscription("ReportTaken", "orders:sqs:reports"),
                resource("OrdersPolicy", TOPIC_POLICY, None),
            ]
        );

        // A subscription's ARN is known once it is made.
        let values = BTreeMap::new();
        let audit = arn("sns", "orders:0d6bd1b5-6c5c-4c7e-9df4-5b1b7e7a3a51");
        let known = Known {
            topics: plan.topics.iter().map(|topic| (topic.id.clone(), topic.name.clone())).collect(),
            subscriptions: [("Audit".to_owned(), audit.clone())].into(),
            ..Known::new(&PLACE, &values, PLACE.sqs_endpoint)
        };
        let output = |name: &str, value: String| Output { name: name.into(), value: value.into(), description: None };
        assert_eq!(
            outputs(&read(WITH_TOPICS).unwrap(), &known),
            [output("OrdersTopic", arn("sns", "orders")), output("AuditSubscription", audit)]
        );
    }

    #[test]
    fn says_what_ff_cant_make_of_a_topic_and_of_what_gets_its_messages_each_at_its_property() {
        let template = "\
Transform: AWS::Serverless-2016-10-31
Resources:
  Steps:
    Type: AWS::SNS::Topic
    Properties:
      TopicName: steps
      FifoTopic: true
  Orders:
    Type: AWS::SNS::Topic
    Properties:
      TopicName: orders
      ContentBasedDeduplication: true
      MaximumMessageSize: 100
      SignatureVersion: '3'
      Subscription:
        - {Protocol: sqs, Endpoint: !GetAtt Mixed.Arn}
        - {Protocol: https, Endpoint: 'http://a.tn'}
        - {Protocol: lambda, Endpoint: 'arn:aws:lambda:us-east-1:123456789012:function:elsewhere'}
  Ordered:
    Type: AWS::SNS::Topic
    Properties:
      TopicName: ordered.fifo
      FifoTopic: true
  Mixed:
    Type: AWS::SQS::Queue
    Properties:
      QueueName: mixed.fifo
      FifoQueue: true
  Jobs:
    Type: AWS::SQS::Queue
    Properties:
      QueueName: jobs
  WorkerTakenQueue:
    Type: AWS::SQS::Queue
    Properties:
      QueueName: taken
  Filtered:
    Type: AWS::SNS::Subscription
    Properties:
      TopicArn: !Ref Orders
      Protocol: sqs
      Endpoint: !GetAtt Jobs.Arn
      FilterPolicy: {store: tunis}
      RawMessageDelivery: perhaps
      DeliveryPolicy: {healthyRetryPolicy: {numRetries: 5}}
      RedrivePolicy: {deadLetterTargetArn: !GetAtt Mixed.Arn}
  Kept:
    Type: AWS::SNS::Subscription
    Properties:
      TopicArn: !Ref Ordered
      Protocol: sqs
      Endpoint: !GetAtt Mixed.Arn
      RedrivePolicy: {deadLetterTargetArn: !GetAtt Jobs.Arn}
  Once:
    Type: AWS::SNS::Subscription
    Properties: {TopicArn: !Ref Orders, Protocol: sqs, Endpoint: !GetAtt Jobs.Arn}
  Again:
    Type: AWS::SNS::Subscription
    Properties: {TopicArn: !Ref Orders, Protocol: sqs, Endpoint: !GetAtt Jobs.Arn, RawMessageDelivery: true}
  Shop:
    Type: AWS::SNS::Subscription
    Properties:
      TopicArn: !Ref Orders
      Protocol: https
      Endpoint: https://shop.example/orders
      DeliveryPolicy: {healthyRetryPolicy: {numRetries: 101}}
  Worker:
    Type: AWS::Serverless::Function
    Properties:
      FunctionName: worker
      CodeUri: orders
      Handler: index.handler
      Runtime: nodejs24.x
      Events:
        Direct:
          Type: SNS
          Properties: {Topic: !Ref Ordered}
        Half:
          Type: SNS
          Properties:
            Topic: !Ref Orders
            SqsSubscription: {QueueArn: !GetAtt WorkerTakenQueue.Arn, BatchSize: 11}
        Nested:
          Type: SNS
          Properties:
            Topic: !Ref Orders
            FilterPolicy: {store: {city: [tunis]}}
        Taken:
          Type: SNS
          Properties: {Topic: !Ref Orders, SqsSubscription: true}
";
        let problems = planned(template, &[], &[]).unwrap_err();

        let (mixed, jobs) = (arn("sqs", "mixed.fifo"), arn("sqs", "jobs"));
        let event = |name: &str| format!("Worker/Properties/Events/{name}/Properties");
        let expected = [
            ("Steps/Properties/TopicName".to_owned(), "Steps: TopicName steps: 1 to 256 letters, digits, hyphens or underscores, the last five .fifo, as SNS's for a FIFO topic, known before the deploy".to_owned()),
            (event("Direct") + "/Topic", "Worker: event Direct's Topic: a FIFO topic's messages go to queues alone, as SNS's: a function gets them through one, which its SNS event's SqsSubscription makes".to_owned()),
            (event("Half") + "/SqsSubscription/QueueUrl", "Worker: event Half's SqsSubscription needs its QueueUrl: the queue's URL, as SAM wants both".to_owned()),
            (event("Half") + "/SqsSubscription/BatchSize", "Worker: event Half's SqsSubscription.BatchSize 11: a whole number of messages from 1 to 10".to_owned()),
            (event("Nested") + "/FilterPolicy", "Worker: event Nested's FilterPolicy: Filter policy scope MessageAttributes does not support nested filter policy, as SNS says".to_owned()),
            (event("Taken") + "/SqsSubscription", "Worker: event Taken's SqsSubscription: SAM names the queue it makes WorkerTakenQueue, as another resource of the template is named".to_owned()),
            ("Orders/Properties/Subscription/0/Endpoint".to_owned(), format!("Orders: Subscription[0].Endpoint {mixed}: a standard queue, as SNS's for a standard topic, and this one is a FIFO queue")),
            ("Orders/Properties/Subscription/1/Endpoint".to_owned(), "Orders: Subscription[1].Endpoint http://a.tn: an address that starts with https://".to_owned()),
            ("Orders/Properties/Subscription/2/Endpoint".to_owned(), format!("Orders: Subscription[2].Endpoint arn:aws:lambda:us-east-1:123456789012:function:elsewhere: the ARN of a function of the account, {}", arn("lambda", "function:<name>"))),
            ("Orders/Properties/SignatureVersion".to_owned(), "Orders: SignatureVersion 3: 1 or 2".to_owned()),
            ("Orders/Properties/MaximumMessageSize".to_owned(), "Orders: MaximumMessageSize 100: a whole number of bytes from 1024 to 1048576".to_owned()),
            ("Orders/Properties/ContentBasedDeduplication".to_owned(), "Orders: ContentBasedDeduplication is a FIFO topic's, which FifoTopic true makes".to_owned()),
            ("Filtered/Properties/FilterPolicy".to_owned(), "Filtered: FilterPolicy: \"store\" must be an object or an array, as SNS says".to_owned()),
            ("Filtered/Properties/RawMessageDelivery".to_owned(), "Filtered: RawMessageDelivery is true or false".to_owned()),
            ("Filtered/Properties/DeliveryPolicy".to_owned(), "Filtered: DeliveryPolicy: it says how an address is delivered to, and this is none".to_owned()),
            ("Filtered/Properties/RedrivePolicy/deadLetterTargetArn".to_owned(), format!("Filtered: RedrivePolicy.deadLetterTargetArn {mixed}: a standard queue, as SNS's for a standard topic, and this one is a FIFO queue")),
            ("Kept/Properties/RedrivePolicy/deadLetterTargetArn".to_owned(), format!("Kept: RedrivePolicy.deadLetterTargetArn {jobs}: the dead-letter queue of a FIFO queue's subscription is a FIFO queue, as SNS's, and this one is a standard one")),
            ("Shop/Properties/DeliveryPolicy".to_owned(), "Shop: DeliveryPolicy: healthyRetryPolicy.numRetries must be a whole number from 0 to 100".to_owned()),
            ("Again/Properties/Endpoint".to_owned(), "Again: the subscription of the queue jobs to the topic orders is Once's too: SNS keeps one of an endpoint to a topic".to_owned()),
        ]
        .map(|(at, message)| (format!("/Resources/{at}"), message));
        assert_eq!(problems, expected);
    }

    #[test]
    fn a_topics_policy_leaves_with_the_template_and_one_added_by_hand_stays() {
        let template = "Resources:\n  Orders:\n    Type: AWS::SNS::Topic\n    Properties:\n      TopicName: orders\n";
        let policy = |last: &[StackResource]| {
            let plan = planned(template, last, &[]).unwrap();
            plan.topics[0].attributes.get("policy").cloned()
        };

        assert_eq!(policy(&[]), None);
        assert_eq!(policy(&[resource("OrdersPolicy", TOPIC_POLICY, None)]), Some(Value::Null));
    }

    #[test]
    fn deletes_a_subscription_before_what_it_sends_to_and_its_topic_after_the_functions() {
        let last = [
            resource("Jobs", QUEUE, Some("jobs")),
            resource("Orders", TOPIC, Some("orders")),
            resource("OrdersSubscription1", SUBSCRIPTION, Some("orders:sqs:jobs")),
            resource("Thanks", FUNCTION, Some("thanks")),
            resource("ThanksAliaslive", ALIAS, Some("thanks:live")),
            resource("ThanksPaid", SUBSCRIPTION, Some("orders:lambda:thanks:live")),
            StackResource {
                deletion_policy: DeletionPolicy::Retain,
                ..resource("Audit", SUBSCRIPTION, Some("audit:https:https://audit.example.tn"))
            },
        ];
        // Listed in another order, a subscription has another logical ID and is the one it was.
        let next = [resource("OrdersSubscription2", SUBSCRIPTION, Some("orders:sqs:jobs"))];

        let gone = removed(&last, &[], &BTreeMap::new());
        let said = |resources: &[StackResource]| resources.iter().map(crate::sam::plan::in_words).collect::<Vec<_>>();
        assert_eq!(
            (said(&gone.deleted), said(&gone.kept)),
            (
                [
                    "the subscription of the queue jobs to the topic orders (OrdersSubscription1)",
                    "the subscription of the function thanks:live to the topic orders (ThanksPaid)",
                    "the function thanks (Thanks)",
                    "the topic orders (Orders)",
                    "the queue jobs (Jobs)",
                ]
                .map(str::to_owned)
                .into(),
                vec!["the subscription of https://audit.example.tn to the topic audit (Audit)".to_owned()]
            )
        );
        assert!(
            !said(&removed(&last, &next, &BTreeMap::new()).deleted).iter().any(|one| one.contains("queue jobs to"))
        );
    }

    #[test]
    fn an_address_too_long_for_a_physical_id_is_kept_by_its_sha_256() {
        let long = |letter: &str| format!("https://a.tn/{}", letter.repeat(1100));
        let key = subscription_key("orders", "https", &long("a"));
        assert_eq!(key, format!("orders:https:{}", sha256_hex(long("a").as_bytes())));
        assert_ne!(key, subscription_key("orders", "https", &long("b")));
    }
}
