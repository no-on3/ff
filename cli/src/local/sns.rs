//! The template's topics at `ff local start`'s front door, as FF's SNS endpoint answers them
//! (`BE/src/topics/sns-operations.ts` and `topic-publisher.ts`): SNS's Query protocol, a POST of a form signed for
//! `sns`, or not at all, so that the SDKs and the CLI of AWS publish here with `AWS_ENDPOINT_URL_SNS` and nothing else
//! changed. Their cases are `BE/src/topics/sns-examples.json`'s, which the backend's tests read too.
//!
//! The topics are the template's, with their subscriptions, kept while `ff local start` runs. A message goes at once to
//! each queue and each function whose filter policy wants it, in SNS's JSON, alone, or in SNS's event for Lambda; and
//! to each address that has confirmed its subscription (`addresses`). What a subscription can't get goes to its
//! dead-letter queue, and is said on stderr either way, as is where each message went, since no metric counts it here.
//! A FIFO topic numbers its messages and leaves out a repeat, and every queue gets a group's in one order: a publish
//! has the topics alone until each of its messages is in each queue. What only FF has isn't here: the plan's limits
//! and rates, the credit, the audit log, the metrics and the bill, the tags; nor are topics made, changed or deleted,
//! or subscribed to, which the template does; nor messages signed, whose Signature is a stand-in.

mod addresses;
mod messages;

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};

use self::addresses::{Address, Addresses, Request as Posted};
pub use self::addresses::{Post, over_http};
use self::messages::{Confirmation, From as Origin, Publication, batch_entries, check_batch_size};
use super::http::{Request, Response, request_id};
use super::key::Key;
use super::query::{self, Input, InputError, Output};
use super::s3::requests::signed_service;
use super::schedule_expression::Millis;
use super::sqs::{Attributes, Outgoing, Queues, Repeats, Sent, allowed, sequence_number};
use crate::api::types::qualified_name_in_arn;
use crate::config::{is_fifo_queue_name, is_fifo_topic_name, is_topic_name};
use crate::dates::iso_millis;
use crate::delivery_policy::{self, DeliveryPolicy};
use crate::filter_policy::{Filter, MESSAGE_ATTRIBUTES, Verdict, Work, attributes_as_read};
use crate::sigv4::{Words, hex};

/// The service a request's signature is scoped to, its namespace, and the one version of its API.
const SERVICE: &str = "sns";
const NAMESPACE: &str = "http://sns.amazonaws.com/doc/2010-03-31/";
const API_VERSION: &str = "2010-03-31";
/// The most a request's body holds, as FF's endpoint takes: messages of 1 MiB together, as a form escapes them.
pub const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
/// SNS's most for one message, its attributes included, when its topic says nothing: 256 KiB.
const DEFAULT_MESSAGE_BYTES: usize = 262_144;
/// Where a signing key's certificate is on FF, its ID after it, as on SNS.
const CERTIFICATE_PATH: &str = "/SimpleNotificationService-";
/// How many topics or subscriptions a list gives at once, SNS's.
const PAGE: usize = 100;

/// SNS's operations that run here.
const OFFERED: [&str; 8] = [
    "ConfirmSubscription",
    "GetSubscriptionAttributes",
    "GetTopicAttributes",
    "ListSubscriptions",
    "ListSubscriptionsByTopic",
    "ListTopics",
    "Publish",
    "PublishBatch",
];
/// SNS's operations on the topics themselves and on what gets their messages, which the template does here.
const THE_TEMPLATES: [&str; 11] = [
    "AddPermission",
    "CreateTopic",
    "DeleteTopic",
    "ListTagsForResource",
    "RemovePermission",
    "SetSubscriptionAttributes",
    "SetTopicAttributes",
    "Subscribe",
    "TagResource",
    "Unsubscribe",
    "UntagResource",
];

/// Calls the function that an ARN names with an event, without waiting; why it can't, when it can't.
pub type Call<'a> = &'a dyn Fn(&str, Value) -> Result<(), String>;

/// An error as SNS answers it: its status, its code, which AWS's tools name it by, and its message.
#[derive(Debug, PartialEq)]
pub struct SnsError {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
}

impl SnsError {
    fn new(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        SnsError { status, code, message: message.into() }
    }

    fn response(&self, request_id: &str) -> Response {
        xml(self.status, query::error(NAMESPACE, "Sender", self.code, &self.message, request_id))
    }
}

/// An input that can't be read or isn't the operation's, in SNS's words.
impl From<InputError> for SnsError {
    fn from(error: InputError) -> Self {
        match error {
            InputError::Malformed(message) => SnsError::new(400, "MalformedQueryString", message),
            InputError::Missing(name) => invalid_parameter(format!("{name} Reason: no value for required parameter")),
            InputError::Invalid(message) => invalid_parameter(message),
        }
    }
}

fn invalid_parameter(reason: impl AsRef<str>) -> SnsError {
    SnsError::new(400, "InvalidParameter", format!("Invalid parameter: {}", reason.as_ref()))
}

fn not_found(message: &str) -> SnsError {
    SnsError::new(404, "NotFound", message)
}

/// A signature's problem in SNS's words.
fn signature_refusal(refused: Words) -> SnsError {
    match refused {
        Words::Token => {
            SnsError::new(403, "InvalidClientTokenId", "The security token included in the request is invalid.")
        }
        Words::Incomplete(message) => SnsError::new(400, "IncompleteSignature", message),
        Words::Mismatch(message) => SnsError::new(
            403,
            "SignatureDoesNotMatch",
            message.unwrap_or_else(|| {
                "The request signature we calculated does not match the signature you provided. Check your AWS Secret Access Key and signing method. Consult the service documentation for details.".to_owned()
            }),
        ),
    }
}

fn xml(status: u16, body: String) -> Response {
    Response { status, headers: vec![("content-type".into(), "text/xml".into())], body: body.into_bytes() }
}

/// Whether a request is SNS's: signed for it; or, unsigned, one of its operations in a form at `/`, in the body or after
/// the `?`, as the links in its messages are, and not of SQS's, which has operations of the same names and another
/// version; or a signing key's certificate asked for.
pub fn is_sns(request: &Request) -> bool {
    let (path, query) = request.target.split_once('?').unwrap_or((request.target.as_str(), ""));
    if let Some(service) = signed_service(request.header("authorization"), query) {
        return service == SERVICE;
    }
    if path.starts_with(CERTIFICATE_PATH) {
        return true;
    }
    if path != "/" || request.header("x-amz-target").is_some() {
        return false;
    }
    let form = if request.method == "GET" { query.into() } else { String::from_utf8_lossy(&request.body) };
    let said = |name: &str| form.split('&').find_map(|pair| pair.strip_prefix(name)?.strip_prefix('='));
    said("Action").is_some_and(|action| OFFERED.contains(&action) || THE_TEMPLATES.contains(&action))
        && said("Version").is_none_or(|version| version == API_VERSION)
}

/// SNS's answer to a request it couldn't read: over what a body holds, or not HTTP.
pub fn unreadable(too_large: bool) -> Response {
    let refused = match too_large {
        true => SnsError::new(413, "RequestEntityTooLarge", format!("The request is over {MAX_BODY_BYTES} bytes.")),
        false => SnsError::new(400, "IncompleteRequest", "The client went before its request ended."),
    };
    refused.response(&request_id())
}

/// A topic's settings that its messages and its attributes show, as the template gives them.
#[derive(Clone, Debug, Default)]
pub struct TopicSettings {
    display_name: String,
    /// None, SNS's default, which its attributes don't say.
    signature_version: Option<String>,
    maximum_message_size: Option<usize>,
    /// Its policy's text, without effect; none, SNS's own.
    policy: Option<String>,
    content_based_deduplication: bool,
    fifo_throughput_scope: Option<String>,
}

impl TopicSettings {
    /// A topic's settings as a plan gives them, by FF's API's names.
    pub fn of(attributes: &Value) -> Self {
        let text = |name: &str| attributes.get(name).and_then(Value::as_str).map(str::to_owned);
        let size = attributes.get("maximumMessageSize").and_then(Value::as_u64);
        TopicSettings {
            display_name: text("displayName").unwrap_or_default(),
            signature_version: text("signatureVersion"),
            maximum_message_size: size.map(|size| usize::try_from(size).unwrap_or(usize::MAX)),
            policy: attributes.get("policy").filter(|policy| !policy.is_null()).map(Value::to_string),
            content_based_deduplication: attributes.get("contentBasedDeduplication") == Some(&Value::Bool(true)),
            fifo_throughput_scope: text("fifoThroughputScope"),
        }
    }
}

/// A topic, and, when it is a FIFO one, the messages it knows a repeat of.
#[derive(Debug)]
pub struct Topic {
    settings: TopicSettings,
    repeats: Option<Repeats>,
}

impl Topic {
    /// A topic of that name: a FIFO topic when its name says so.
    fn named(name: &str, settings: TopicSettings) -> Self {
        Topic { settings, repeats: is_fifo_topic_name(name).then(Repeats::default) }
    }

    fn is_fifo(&self) -> bool {
        self.repeats.is_some()
    }
}

/// What gets a topic's messages, as the template says it.
#[derive(Clone, Debug)]
pub struct LocalSubscription {
    /// The topic's name.
    pub topic: String,
    /// `sqs`, `lambda` or `https`.
    pub protocol: &'static str,
    /// A queue's or a function's ARN, or an address.
    pub endpoint: String,
    /// Its attributes by FF's API's names, each of them.
    pub attributes: Value,
}

/// A subscription's settings: SNS's attributes, as the template gives them, its policies read.
#[derive(Debug)]
struct SubscriptionSettings {
    raw: bool,
    filter_policy: Value,
    filter_scope: String,
    filter: Option<Filter>,
    delivery_policy: Value,
    delivery: DeliveryPolicy,
    dead_letter_queue: Option<String>,
}

impl SubscriptionSettings {
    /// The settings as a plan gives them, its policies ones it has read.
    fn of(attributes: &Value) -> Self {
        let text = |name: &str| attributes.get(name).and_then(Value::as_str).map(str::to_owned);
        let held = |name: &str| attributes.get(name).cloned().unwrap_or_default();
        let raw = attributes.get("rawMessageDelivery") == Some(&Value::Bool(true));
        let (filter_policy, delivery_policy) = (held("filterPolicy"), held("deliveryPolicy"));
        let filter_scope = text("filterPolicyScope").unwrap_or_else(|| MESSAGE_ATTRIBUTES.to_owned());
        let filter = match filter_policy.is_null() {
            true => None,
            false => Filter::of(&filter_policy, &filter_scope).unwrap_or_default(),
        };
        let delivery = match delivery_policy.is_null() {
            true => DeliveryPolicy::default(),
            false => DeliveryPolicy::of(&delivery_policy, raw).unwrap_or_default(),
        };
        let dead_letter_queue = text("deadLetterQueueArn");
        SubscriptionSettings { raw, filter_policy, filter_scope, filter, delivery_policy, delivery, dead_letter_queue }
    }
}

#[derive(Debug)]
struct Subscription {
    id: String,
    topic: String,
    protocol: &'static str,
    endpoint: String,
    settings: SubscriptionSettings,
    /// An address's: what it is asked to give back, which confirms it.
    token: Option<String>,
    confirmed: bool,
    /// Whether the key's holder confirmed it: a queue's or a function's is the account's own.
    authenticated: bool,
}

impl Subscription {
    /// Its endpoint in words: a queue's or a function's name, or the address.
    fn shown(&self) -> &str {
        if self.protocol == "https" { &self.endpoint } else { qualified_name_in_arn(&self.endpoint) }
    }
}

#[derive(Debug, Default)]
struct State {
    topics: BTreeMap<String, Topic>,
    /// By their IDs' order, as the lists give them.
    subscriptions: Vec<Subscription>,
    /// The number of the next message a FIFO topic takes, whichever it is.
    next_number: u64,
}

/// Where the topics are, as their ARNs and their messages' links say it.
#[derive(Clone)]
pub struct Place {
    pub region: String,
    pub account: String,
    /// The front door's address on this machine.
    pub base: String,
}

/// The template's topics, kept in memory while ff local start runs.
pub struct Topics {
    place: Place,
    state: Mutex<State>,
    queues: Arc<Queues>,
    addresses: Arc<Addresses>,
    clock: Arc<dyn Fn() -> Millis + Send + Sync>,
    say: Arc<dyn Fn(&str) + Send + Sync>,
}

impl Topics {
    /// No topic yet, but for what sends their messages on: to these queues, and to addresses by `post`, `second` being
    /// how long a second between two tries of one is.
    pub fn new(
        place: Place,
        queues: Arc<Queues>,
        clock: Arc<dyn Fn() -> Millis + Send + Sync>,
        say: Arc<dyn Fn(&str) + Send + Sync>,
        second: Duration,
        post: Post,
    ) -> Self {
        let addresses = Arc::new(Addresses::new(Arc::clone(&queues), Arc::clone(&say), second, post));
        Topics { place, state: Mutex::default(), queues, addresses, clock, say }
    }

    /// The same for a test of something else: no address answers.
    #[cfg(test)]
    pub fn of_queues(queues: &Arc<Queues>, say: Arc<dyn Fn(&str) + Send + Sync>) -> Self {
        let (region, account) = ("tn-tunis-1".to_owned(), "000000000000".to_owned());
        let place = Place { region, account, base: "http://127.0.0.1:3700".to_owned() };
        let clock = Arc::new(|| super::schedules::now_ms(0));
        let post: Post = Arc::new(|_| Err("no address answers a test".to_owned()));
        Topics::new(place, Arc::clone(queues), clock, say, Duration::from_millis(1), post)
    }

    /// A topic made, by its name.
    pub fn make(&self, name: &str, settings: TopicSettings) {
        self.lock().topics.insert(name.to_owned(), Topic::named(name, settings));
    }

    /// A subscription to one of them added, an address's waiting to be confirmed; its ID.
    pub fn subscribe(&self, given: LocalSubscription) -> String {
        let LocalSubscription { topic, protocol, endpoint, attributes } = given;
        let (id, is_address) = (request_id(), protocol == "https");
        let mut state = self.lock();
        state.subscriptions.push(Subscription {
            id: id.clone(),
            topic,
            protocol,
            endpoint,
            settings: SubscriptionSettings::of(&attributes),
            token: is_address.then(token),
            confirmed: !is_address,
            authenticated: !is_address,
        });
        state.subscriptions.sort_by(|a, b| a.id.cmp(&b.id));
        id
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn now(&self) -> Millis {
        (self.clock)()
    }

    /// A topic's ARN, as SNS's: in the region, under the account.
    pub fn arn(&self, name: &str) -> String {
        format!("arn:aws:sns:{}:{}:{name}", self.place.region, self.place.account)
    }

    /// The topic's name an ARN names, when it is one of these.
    fn named_by(&self, arn: &str) -> Option<String> {
        let name = arn.strip_prefix(&self.arn(""))?;
        self.lock().topics.contains_key(name).then(|| name.to_owned())
    }

    /// Asks each address that waits whether it is to get its topic's messages, as SNS does when it is subscribed:
    /// posts it a token, whose link is said too, for whoever reads it here.
    pub fn ask_addresses(&self) {
        let state = self.lock();
        for subscription in state.subscriptions.iter().filter(|subscription| !subscription.confirmed) {
            let Some(token) = &subscription.token else { continue };
            let topic_arn = self.arn(&subscription.topic);
            let link = format!("{}/?Action=ConfirmSubscription&TopicArn={topic_arn}&Token={token}", self.place.base);
            (self.say)(&format!(
                "{}: {} is asked to confirm its subscription, and gets nothing until then. To confirm it from here: {link}",
                subscription.topic, subscription.endpoint
            ));
            let (time, message_id) = (iso_millis(self.now()), request_id());
            let signature_version = self.signature_version(&state.topics[&subscription.topic]);
            let origin = Origin { topic_arn: &topic_arn, time: &time, base: &self.place.base, signature_version };
            let message = format!(
                "You have chosen to subscribe to the topic {topic_arn}.\nTo confirm the subscription, visit the SubscribeURL included in this message."
            );
            let asked = Confirmation {
                kind: "SubscriptionConfirmation",
                message_id: &message_id,
                token,
                topic_arn: &topic_arn,
                message,
                subscribe_url: &link,
                timestamp: &time,
                signature: origin.signature(),
            };
            let body = serde_json::to_string(&asked).expect("a message of texts");
            self.addresses
                .send(self.address_of(subscription), Posted { kind: asked.kind, message_id, body, dead_letter: None });
        }
    }

    /// The SignatureVersion a topic's messages say; none for a FIFO topic, which signs none.
    fn signature_version<'t>(&self, topic: &'t Topic) -> Option<&'t str> {
        (!topic.is_fifo()).then(|| topic.settings.signature_version.as_deref().unwrap_or("1"))
    }

    fn address_of(&self, subscription: &Subscription) -> Address {
        Address {
            url: subscription.endpoint.clone(),
            topic: subscription.topic.clone(),
            topic_arn: self.arn(&subscription.topic),
            subscription_arn: self.subscription_arn(subscription),
            raw: subscription.settings.raw,
            policy: subscription.settings.delivery.clone(),
            dead_letter_queue: subscription.settings.dead_letter_queue.clone(),
        }
    }

    fn subscription_arn(&self, subscription: &Subscription) -> String {
        format!("{}:{}", self.arn(&subscription.topic), subscription.id)
    }

    /// A message FF itself publishes to the topic of that ARN, as a bucket's events and a call's record are, its
    /// functions called by `call`; refused saying why.
    pub fn publish_as_ff(
        &self,
        arn: &str,
        text: String,
        subject: Option<&str>,
        attributes: Attributes,
        call: Call,
    ) -> Result<(), String> {
        let name = self.named_by(arn).ok_or_else(|| format!("{arn} is no topic here"))?;
        let mut state = self.lock();
        let publication = Publication::by_ff(text, subject, attributes, &state.topics[&name]);
        let publication = publication.map_err(|refused| refused.message)?;
        self.publish(&mut state, &name, vec![publication], call);
        Ok(())
    }

    /// Messages published to a topic, each to each subscription that wants it, in the order given, which a FIFO topic
    /// numbers them in, a repeat going nowhere; what each was published as, a repeat as the first. Every one is in
    /// every queue before another publish begins, which `state` is held for.
    fn publish(&self, state: &mut State, name: &str, publications: Vec<Publication>, call: Call) -> Vec<Sent> {
        let now = self.now();
        let mut work = Work::default();
        let mut answers = Vec::new();
        for mut publication in publications {
            let mut sent = Sent { message_id: publication.message_id.clone(), number: None };
            let topic = state.topics.get_mut(name).expect("a topic found before");
            let by_group = topic.settings.fifo_throughput_scope.as_deref() == Some("MessageGroup");
            if let Some(repeats) = &mut topic.repeats {
                state.next_number += 1;
                sent.number = Some(state.next_number);
                let group = publication.group.clone().filter(|_| by_group);
                let id = publication.deduplication_id.clone().unwrap_or_default();
                if let Some(first) = repeats.first(group, id, &sent, now) {
                    (self.say)(&format!("{name}: a repeat of the message {}, sent to no one", first.message_id));
                    answers.push(first);
                    continue;
                }
                publication.sequence_number = sent.number.map(sequence_number);
            }
            self.send(state, name, &publication, now, &mut work, call);
            answers.push(sent);
        }
        answers
    }

    /// A message sent to each of the topic's subscriptions that wants it, and where it went said.
    fn send(&self, state: &State, name: &str, publication: &Publication, now: Millis, work: &mut Work, call: Call) {
        let (topic_arn, time) = (self.arn(name), iso_millis(now));
        let signature_version = self.signature_version(&state.topics[name]);
        let origin = Origin { topic_arn: &topic_arn, time: &time, base: &self.place.base, signature_version };
        let (mut to, mut left_out) = (Vec::new(), Vec::new());
        // Those that wait for their address to confirm them get nothing.
        let subscriptions = state.subscriptions.iter().filter(|one| one.topic == name && one.confirmed);
        for subscription in subscriptions {
            let sent = match verdict(subscription, publication, work) {
                Verdict::Unwanted => {
                    left_out.push(subscription.shown());
                    continue;
                }
                Verdict::Unread => Err("its filter policy would take too long to read it".to_owned()),
                Verdict::Wanted => self.deliver(subscription, publication, &origin, call),
            };
            match sent {
                Ok(()) => to.push(subscription.shown()),
                Err(why) => self.fail(subscription, publication, &origin, &why),
            }
        }
        let named = |names: &[&str]| names.join(", ");
        let id = &publication.message_id;
        let went = if to.is_empty() { "to no one".to_owned() } else { format!("to {}", named(&to)) };
        let by_filter = match left_out.is_empty() {
            true => String::new(),
            false => format!("; not wanted by the filter of {}", named(&left_out)),
        };
        (self.say)(&format!("{name}: the message {id} goes {went}{by_filter}"));
    }

    /// The message given to a subscription that wants it; why it can't have it, when it can't.
    fn deliver(
        &self,
        subscription: &Subscription,
        publication: &Publication,
        origin: &Origin,
        call: Call,
    ) -> Result<(), String> {
        let arn = self.subscription_arn(subscription);
        match subscription.protocol {
            "lambda" => call(&subscription.endpoint, publication.event(&arn, origin)),
            "sqs" => self.to_queue(&subscription.endpoint, subscription, publication, origin),
            _ => {
                let body = match subscription.settings.raw {
                    true => publication.text_for(subscription.protocol).to_owned(),
                    false => publication.notification(subscription.protocol, &arn, origin),
                };
                let dead_letter = self.message_for(subscription, publication, origin, false).ok();
                let message_id = publication.message_id.clone();
                let posted = Posted { kind: "Notification", message_id, body, dead_letter };
                self.addresses.send(self.address_of(subscription), posted);
                Ok(())
            }
        }
    }

    /// The message as the subscription has it, in a queue: the one it is of, or its dead-letter queue.
    fn to_queue(
        &self,
        queue_arn: &str,
        subscription: &Subscription,
        publication: &Publication,
        origin: &Origin,
    ) -> Result<(), String> {
        let message = self.message_for(subscription, publication, origin, is_fifo_queue_name(name_of(queue_arn)))?;
        self.queues.send_for_topic(queue_arn, message)
    }

    /// A queue's message: SNS's JSON, or what was published alone, with its attributes. A FIFO topic's group and
    /// deduplication ID go to a FIFO queue alone. One with a character that no queue takes is refused.
    fn message_for(
        &self,
        subscription: &Subscription,
        publication: &Publication,
        origin: &Origin,
        fifo_queue: bool,
    ) -> Result<Outgoing, String> {
        let (body, attributes) = match subscription.settings.raw {
            true => (publication.text_for(subscription.protocol).to_owned(), publication.attributes.clone()),
            false => {
                let arn = self.subscription_arn(subscription);
                (publication.notification(subscription.protocol, &arn, origin), Attributes::new())
            }
        };
        let texts = attributes.values().filter_map(|attribute| attribute.string.as_deref());
        if !texts.chain([body.as_str()]).all(allowed) {
            return Err("it holds a character that no queue takes".to_owned());
        }
        let message = Outgoing::sent_by_ff(body, attributes, origin.topic_arn.to_owned());
        let is_grouped = fifo_queue || publication.deduplication_id.is_none();
        let group = publication.group.clone().filter(|_| is_grouped);
        Ok(message.in_group(group, publication.deduplication_id.clone().filter(|_| is_grouped)))
    }

    /// A message a subscription can't get, or whose filter can't say: in its dead-letter queue when it has one that
    /// takes it, and said.
    fn fail(&self, subscription: &Subscription, publication: &Publication, origin: &Origin, why: &str) {
        let queue = subscription.settings.dead_letter_queue.as_deref();
        let sent = queue.map(|queue| (queue, self.to_queue(queue, subscription, publication, origin)));
        (self.say)(&format!(
            "{}: the message {} was not delivered to {}: {why}{}",
            subscription.topic,
            publication.message_id,
            subscription.shown(),
            in_dead_letters(sent)
        ));
    }

    /// A request at the front door, in SNS's Query protocol: signed with the local key, or unsigned, as the local
    /// key's; its functions called by `call`; `other_key` is told of a key that isn't the local one.
    pub fn answer(
        &self,
        request: &Request,
        key: &Key,
        request_id: &str,
        call: Call,
        other_key: impl Fn(&str),
    ) -> Response {
        match self.answered(request, key, call, other_key) {
            Ok((action, result)) => xml(200, query::answer(NAMESPACE, &action, result.as_ref(), request_id)),
            Err(refused) => refused.response(request_id),
        }
    }

    fn answered(
        &self,
        request: &Request,
        key: &Key,
        call: Call,
        other_key: impl Fn(&str),
    ) -> Result<(String, Option<Output>), SnsError> {
        let (path, query) = request.target.split_once('?').unwrap_or((request.target.as_str(), ""));
        if path.starts_with(CERTIFICATE_PATH) {
            return Err(not_found("Certificate does not exist: ff local signs no message"));
        }
        let is_signed = key.check(request, SERVICE, self.now() / 1000, other_key).map_err(signature_refusal)?;
        let form = if request.method == "GET" { query.into() } else { String::from_utf8_lossy(&request.body) };
        let input = Input::read(&form)?;
        let action = input.text("Action").unwrap_or_default();
        let version = input.text("Version").unwrap_or(API_VERSION);
        if version != API_VERSION {
            let message = format!("Could not find operation {action} for version {version}");
            return Err(SnsError::new(400, "InvalidAction", message));
        }
        Ok((action.to_owned(), self.run(action, &input, is_signed, call)?))
    }

    /// The operation's answer, by SNS's name for it; none for one that answers nothing.
    fn run(&self, operation: &str, input: &Input, is_signed: bool, call: Call) -> Result<Option<Output>, SnsError> {
        if THE_TEMPLATES.contains(&operation) {
            return Err(SnsError::new(
                400,
                "InvalidAction",
                format!(
                    "ff local's topics are the template's, and so are their subscriptions: {operation} is for those on FF, where the template's AWS::SNS::Topic and AWS::SNS::Subscription make them."
                ),
            ));
        }
        let output = match operation {
            "ConfirmSubscription" => self.confirm(input, is_signed)?,
            "GetSubscriptionAttributes" => self.subscription_attributes(input)?,
            "GetTopicAttributes" => self.topic_attributes(input)?,
            "ListSubscriptions" => self.list_subscriptions(input, None)?,
            "ListSubscriptionsByTopic" => {
                let topic = self.topic_of(input, "TopicArn")?;
                self.list_subscriptions(input, Some(&topic))?
            }
            "ListTopics" => self.list_topics(input)?,
            "Publish" => self.publish_one(input, call)?,
            "PublishBatch" => self.publish_batch(input, call)?,
            other => {
                let message = format!("FF's topics don't offer the operation \"{other}\".");
                return Err(SnsError::new(400, "InvalidAction", message));
            }
        };
        Ok(Some(output))
    }

    /// The topic a request names in this parameter.
    fn topic_of(&self, input: &Input, parameter: &str) -> Result<String, SnsError> {
        let arn = input.required(parameter)?;
        check_arn(arn, parameter)?;
        self.named_by(arn).ok_or_else(|| not_found("Topic does not exist"))
    }

    fn topic_attributes(&self, input: &Input) -> Result<Output, SnsError> {
        let name = self.topic_of(input, "TopicArn")?;
        let arn = self.arn(&name);
        let state = self.lock();
        let (topic, count) = (&state.topics[&name], |confirmed: bool| {
            let those = state.subscriptions.iter().filter(|one| one.topic == name && one.confirmed == confirmed);
            those.count().to_string()
        });
        let settings = &topic.settings;
        let mut all = vec![
            ("TopicArn", arn.clone()),
            ("Owner", self.place.account.clone()),
            ("DisplayName", settings.display_name.clone()),
            ("Policy", settings.policy.clone().unwrap_or_else(|| default_policy(&arn, &self.place.account))),
            ("EffectiveDeliveryPolicy", delivery_policy::of_a_topic()),
            ("SubscriptionsConfirmed", count(true)),
            ("SubscriptionsPending", count(false)),
            ("SubscriptionsDeleted", "0".to_owned()),
        ];
        if topic.is_fifo() {
            let of_content = settings.content_based_deduplication.to_string();
            all.extend([("FifoTopic", "true".to_owned()), ("ContentBasedDeduplication", of_content)]);
        }
        let size = settings.maximum_message_size.map(|size| size.to_string());
        let said = [
            ("FifoThroughputScope", settings.fifo_throughput_scope.clone()),
            ("SignatureVersion", settings.signature_version.clone()),
            ("MaximumMessageSize", size),
        ];
        all.extend(said.into_iter().filter_map(|(name, value)| Some((name, value?))));
        Ok(Output::Structure(vec![("Attributes", Output::Map(all))]))
    }

    fn subscription_attributes(&self, input: &Input) -> Result<Output, SnsError> {
        let arn = input.required("SubscriptionArn")?;
        check_arn(arn, "SubscriptionArn")?;
        let state = self.lock();
        let found = state.subscriptions.iter().find(|one| self.subscription_arn(one) == arn);
        let subscription = found.ok_or_else(|| not_found("Subscription does not exist"))?;
        let settings = &subscription.settings;
        let mut all = vec![
            ("SubscriptionArn", arn.to_owned()),
            ("TopicArn", self.arn(&subscription.topic)),
            ("Protocol", subscription.protocol.to_owned()),
            ("Endpoint", subscription.endpoint.clone()),
            ("Owner", self.place.account.clone()),
            ("SubscriptionPrincipal", format!("arn:aws:iam::{}:root", self.place.account)),
            ("RawMessageDelivery", settings.raw.to_string()),
            ("PendingConfirmation", (!subscription.confirmed).to_string()),
            ("ConfirmationWasAuthenticated", subscription.authenticated.to_string()),
        ];
        if !settings.delivery_policy.is_null() {
            all.push(("DeliveryPolicy", settings.delivery_policy.to_string()));
        }
        if subscription.protocol == "https" {
            all.push(("EffectiveDeliveryPolicy", settings.delivery.in_effect().text()));
        }
        if let Some(queue) = &settings.dead_letter_queue {
            all.push(("RedrivePolicy", json!({ "deadLetterTargetArn": queue }).to_string()));
        }
        if !settings.filter_policy.is_null() {
            all.push(("FilterPolicy", settings.filter_policy.to_string()));
            all.push(("FilterPolicyScope", settings.filter_scope.clone()));
        }
        Ok(Output::Structure(vec![("Attributes", Output::Map(all))]))
    }

    fn list_topics(&self, input: &Input) -> Result<Output, SnsError> {
        let state = self.lock();
        let names = state.topics.keys().map(|name| (name.as_str(), name.as_str())).collect();
        let (names, next) = page(names, input, is_topic_name)?;
        let topics = names.into_iter().map(|name| Output::Structure(vec![("TopicArn", self.arn(name).into())]));
        Ok(listed("Topics", topics.collect(), next))
    }

    /// The subscriptions, a topic's or each topic's.
    fn list_subscriptions(&self, input: &Input, topic: Option<&str>) -> Result<Output, SnsError> {
        let state = self.lock();
        let those = state.subscriptions.iter().filter(|one| topic.is_none_or(|topic| one.topic == topic));
        let is_id = |text: &str| text.len() == 36;
        let (those, next) = page(those.map(|one| (one.id.as_str(), one)).collect(), input, is_id)?;
        let shown = those.into_iter().map(|one| {
            let arn = if one.confirmed { self.subscription_arn(one) } else { "PendingConfirmation".to_owned() };
            Output::Structure(vec![
                ("SubscriptionArn", arn.into()),
                ("Owner", self.place.account.as_str().into()),
                ("Protocol", one.protocol.into()),
                ("Endpoint", one.endpoint.as_str().into()),
                ("TopicArn", self.arn(&one.topic).into()),
            ])
        });
        Ok(listed("Subscriptions", shown.collect(), next))
    }

    /// Confirms the subscription that a token is of, asked with the key or by the link alone.
    fn confirm(&self, input: &Input, is_signed: bool) -> Result<Output, SnsError> {
        let arn = input.required("TopicArn")?;
        if !arn.strip_prefix(&self.arn("")).is_some_and(is_topic_name) {
            return Err(invalid_parameter("Topic"));
        }
        let token = input.required("Token")?;
        // What no token looks like is refused in words of its own, as SNS does.
        if token.is_empty() || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(SnsError::new(400, "InvalidParameter", "Invalid token"));
        }
        let mut state = self.lock();
        let found = state.subscriptions.iter_mut().find(|one| one.token.as_deref() == Some(token));
        let subscription = found.ok_or_else(|| invalid_parameter("Token"))?;
        if !subscription.confirmed {
            (subscription.confirmed, subscription.authenticated) = (true, is_signed);
            (self.say)(&format!(
                "{}: {} confirmed its subscription: it gets the topic's messages from now on",
                subscription.topic, subscription.endpoint
            ));
        }
        Ok(Output::Structure(vec![("SubscriptionArn", self.subscription_arn(subscription).into())]))
    }

    fn publish_one(&self, input: &Input, call: Call) -> Result<Output, SnsError> {
        if input.text("PhoneNumber").is_some() {
            return Err(invalid_parameter("PhoneNumber Reason: FF sends no text messages"));
        }
        let target = if input.text("TopicArn").is_some() { "TopicArn" } else { "TargetArn" };
        if input.text(target).is_none() {
            let reason = "TopicArn or TargetArn Reason: no value for required parameter";
            return Err(invalid_parameter(reason));
        }
        let name = self.topic_of(input, target)?;
        let mut state = self.lock();
        let publication = Publication::of(input, &state.topics[&name])?;
        let sent = self.publish(&mut state, &name, vec![publication], call).remove(0);
        Ok(Output::Structure(answer_of(sent)))
    }

    /// A batch, each of its messages answered on its own: those SNS refuses, and the others.
    fn publish_batch(&self, input: &Input, call: Call) -> Result<Output, SnsError> {
        let name = self.topic_of(input, "TopicArn")?;
        let mut state = self.lock();
        let (mut ids, mut publications, mut failed) = (Vec::new(), Vec::new(), Vec::new());
        for (id, entry) in batch_entries(input)? {
            match Publication::of(entry, &state.topics[&name]) {
                Ok(publication) => {
                    ids.push(id);
                    publications.push(publication);
                }
                Err(refused) => failed.push(Output::Structure(vec![
                    ("Id", id.into()),
                    ("Code", refused.code.into()),
                    ("Message", refused.message.into()),
                    ("SenderFault", "true".into()),
                ])),
            }
        }
        check_batch_size(&publications, &state.topics[&name])?;
        let sent = self.publish(&mut state, &name, publications, call);
        let successful = ids.into_iter().zip(sent).map(|(id, sent)| {
            let mut answer = vec![("Id", id.into())];
            answer.extend(answer_of(sent));
            Output::Structure(answer)
        });
        Ok(Output::Structure(vec![
            ("Successful", Output::List(successful.collect())),
            ("Failed", Output::List(failed)),
        ]))
    }
}

/// The name in a queue's ARN.
fn name_of(arn: &str) -> &str {
    arn.rsplit(':').next().unwrap_or(arn)
}

/// What to say of a message that couldn't be delivered: whether its dead-letter queue has it, when it has one.
fn in_dead_letters(sent: Option<(&str, Result<(), String>)>) -> String {
    match sent {
        None => String::new(),
        Some((queue, Ok(()))) => format!("; it is in its dead-letter queue {}", name_of(queue)),
        Some((queue, Err(why))) => format!("; nor to its dead-letter queue {}: {why}", name_of(queue)),
    }
}

/// What a subscription's filter says of a message: wanted, when it has none.
fn verdict(subscription: &Subscription, publication: &Publication, work: &mut Work) -> Verdict {
    let SubscriptionSettings { filter: Some(filter), filter_scope, .. } = &subscription.settings else {
        return Verdict::Wanted;
    };
    let as_read = match filter_scope == MESSAGE_ATTRIBUTES {
        true => {
            let sent = publication.attributes.iter().map(|(name, attribute)| (name.clone(), attribute.json()));
            attributes_as_read(&sent.collect())
        }
        // What is no JSON object is wanted by no filter.
        false => serde_json::from_str(publication.text_for(subscription.protocol)).unwrap_or_default(),
    };
    filter.verdict(&as_read, work)
}

/// An address's token: 32 bytes, drawn at random.
fn token() -> String {
    let mut random = [0u8; 32];
    let _ = getrandom::fill(&mut random);
    hex(&random)
}

/// The parts SNS wants of any ARN before it looks at what it names.
const ARN_ELEMENTS: usize = 6;

/// A parameter that names a topic or a subscription, refused in SNS's words when it is no ARN at all.
fn check_arn(arn: &str, parameter: &str) -> Result<(), SnsError> {
    let elements = arn.split(':').count();
    if elements < ARN_ELEMENTS {
        return Err(invalid_parameter(format!(
            "{parameter} Reason: An ARN must have at least {ARN_ELEMENTS} elements, not {elements}"
        )));
    }
    Ok(())
}

/// What SNS answers of a message published: its ID, and a FIFO topic's number for it.
fn answer_of(sent: Sent) -> Vec<(&'static str, Output)> {
    let mut answer = vec![("MessageId", sent.message_id.into())];
    if let Some(number) = sent.number {
        answer.push(("SequenceNumber", sequence_number(number).into()));
    }
    answer
}

/// A page of a list, its entries in their keys' order, those after NextToken, which is the last one's key, of the form
/// keys have; and the token of the page after it, when there is one.
fn page<T>(
    entries: Vec<(&str, T)>,
    input: &Input,
    is_key: impl Fn(&str) -> bool,
) -> Result<(Vec<T>, Option<String>), SnsError> {
    let after = match input.text("NextToken").filter(|token| !token.is_empty()) {
        None => None,
        Some(token) => {
            let key = URL_SAFE_NO_PAD.decode(token).ok().and_then(|key| String::from_utf8(key).ok());
            Some(key.filter(|key| is_key(key)).ok_or_else(|| invalid_parameter("NextToken"))?)
        }
    };
    let mut left: Vec<(&str, T)> =
        entries.into_iter().filter(|(key, _)| after.as_deref().is_none_or(|after| *key > after)).collect();
    let more = left.len() > PAGE;
    left.truncate(PAGE);
    let next = left.last().filter(|_| more).map(|(key, _)| URL_SAFE_NO_PAD.encode(key));
    Ok((left.into_iter().map(|(_, entry)| entry).collect(), next))
}

fn listed(name: &'static str, entries: Vec<Output>, next: Option<String>) -> Output {
    let mut answer = vec![(name, Output::List(entries))];
    answer.extend(next.map(|next| ("NextToken", next.into())));
    Output::Structure(answer)
}

/// The policy SNS gives a topic made without one: the account's own users may do all there is to do with it.
fn default_policy(arn: &str, account: &str) -> String {
    let actions = [
        "GetTopicAttributes",
        "SetTopicAttributes",
        "AddPermission",
        "RemovePermission",
        "DeleteTopic",
        "Subscribe",
        "ListSubscriptionsByTopic",
        "Publish",
    ];
    json!({
        "Version": "2008-10-17",
        "Id": "__default_policy_ID",
        "Statement": [{
            "Sid": "__default_statement_ID",
            "Effect": "Allow",
            "Principal": { "AWS": "*" },
            "Action": actions.map(|action| format!("SNS:{action}")),
            "Resource": arn,
            "Condition": { "StringEquals": { "AWS:SourceOwner": account } },
        }],
    })
    .to_string()
}

#[cfg(test)]
mod tests;
