//! The messages published to a template's topics, as FF takes and writes them (`BE/src/topics/sns-messages.ts`): a
//! Publish's, or a batch's entries, each checked in SNS's words; then what each kind of subscriber gets of one, SNS's
//! JSON or its event for Lambda.

use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;
use serde_json::{Map, Value, json};

use super::{DEFAULT_MESSAGE_BYTES, SnsError, Topic, invalid_parameter};
use crate::local::http::request_id;
use crate::local::query::{Input, InputError};
use crate::local::sqs::{Attribute, Attributes, allowed, is_base64, is_finite_number, message_size};
use crate::sigv4::sha256_hex;

/// The most attributes a message has, and entries a batch has: SNS's, and FF's for the first, as SNS says none.
const MAX_ATTRIBUTES: usize = 100;
const MAX_BATCH: usize = 10;
/// SNS's most characters in a Subject.
const MAX_SUBJECT: usize = 100;
/// What stands where a message's signature would be, as in AWS's example events: ff local signs none.
const NO_SIGNATURE: &str = "RVhBTVBMRQ==";

/// A message published to a topic, checked as SNS checks one.
#[derive(Debug)]
pub struct Publication {
    pub message_id: String,
    message: String,
    /// With MessageStructure json: the message of each protocol, for those it names; the others get `message`.
    per_protocol: BTreeMap<String, String>,
    subject: Option<String>,
    pub attributes: Attributes,
    /// A standard topic's goes on to its queues; a FIFO topic's is the group whose order it keeps.
    pub group: Option<String>,
    /// What a repeat of it is known by: a FIFO topic's message always has one, and no other has.
    pub deduplication_id: Option<String>,
    /// Its number, once a FIFO topic has taken it in.
    pub sequence_number: Option<String>,
    /// What was published, its attributes with it, as SNS sizes a message.
    size: usize,
}

fn parameter_value_invalid(message: String) -> SnsError {
    SnsError::new(400, "ParameterValueInvalid", message)
}

/// What is wrong with a message attribute's name, in SNS's words.
fn name_problem(name: &str) -> Option<String> {
    let other = |character: &char| !(character.is_ascii_alphanumeric() || "_.-".contains(*character));
    if name.is_empty() {
        return Some("Message attribute name can not be empty.".to_owned());
    }
    if name.len() > 256 {
        return Some("Length of message attribute name must be less than 256 bytes.".to_owned());
    }
    if let Some(character) = name.chars().find(other) {
        return Some(format!(
            "Invalid non-alphanumeric character '#x{:X}' was found in the message attribute name. Can only include alphanumeric characters, hyphens, underscores, or dots.",
            u32::from(character)
        ));
    }
    if name.starts_with('.') {
        return Some("Invalid message attribute name starting with character '.' was found.".to_owned());
    }
    if name.ends_with('.') {
        return Some("Invalid message attribute name ending with character '.' was found.".to_owned());
    }
    name.contains("..").then(|| "Message attribute name can not have successive '.' character.".to_owned())
}

/// Whether a type is SNS's: String, Number or Binary, or one made from them, of printable characters.
fn is_attribute_type(kind: &str) -> bool {
    let base = ["String", "Number", "Binary"].into_iter().find_map(|base| kind.strip_prefix(base));
    base.is_some_and(|rest| {
        rest.is_empty()
            || rest
                .strip_prefix('.')
                .is_some_and(|made| (1..=249).contains(&made.len()) && made.bytes().all(|byte| byte.is_ascii_graphic()))
    })
}

/// A message attribute as SNS takes one: a type, and a value of that kind.
fn attribute_of(name: &str, value: Option<&Input>) -> Result<Attribute, SnsError> {
    if let Some(problem) = name_problem(name) {
        return Err(parameter_value_invalid(problem));
    }
    let absent = Input::default();
    let value = value.unwrap_or(&absent);
    let kind = value.required("DataType")?;
    if !is_attribute_type(kind) {
        return Err(parameter_value_invalid(format!(
            "The message attribute '{name}' has an invalid message attribute type, the set of supported type prefixes is Binary, Number, and String."
        )));
    }
    let (string, binary) = (value.text("StringValue"), value.text("BinaryValue"));
    let is_binary = kind.starts_with("Binary");
    let (field, held, other) = if is_binary { ("Binary", binary, string) } else { ("String", string, binary) };
    if held.is_none() && other.is_some() {
        return Err(parameter_value_invalid(format!(
            "The message attribute '{name}' with type '{kind}' must use field '{field}'."
        )));
    }
    let Some(held) = held.filter(|held| !held.is_empty()) else {
        return Err(parameter_value_invalid(format!(
            "The message attribute '{name}' must contain non-empty message attribute value for message attribute type '{kind}'."
        )));
    };
    if is_binary {
        if !is_base64(held) {
            return Err(parameter_value_invalid(format!(
                "The message attribute '{name}' is not base64, as its type '{kind}' is sent."
            )));
        }
        return Ok(Attribute { data_type: kind.to_owned(), string: None, binary: Some(held.to_owned()) });
    }
    if kind.starts_with("Number") && !is_finite_number(held) {
        return Err(parameter_value_invalid(format!(
            "The message attribute '{name}' of type '{kind}' is not a number."
        )));
    }
    Ok(Attribute::string(kind, held))
}

/// With MessageStructure json, the default message, which SNS requires, and that of each protocol. What isn't a text
/// isn't a message, nor is an empty one: SNS passes over it.
fn structured(text: &str) -> Result<(String, BTreeMap<String, String>), SnsError> {
    let wrong = |reason: &str| invalid_parameter(format!("Message Structure - {reason}"));
    let Ok(Value::Object(parsed)) = serde_json::from_str(text) else {
        return Err(wrong("JSON message body failed to parse"));
    };
    let texts = parsed.into_iter().filter_map(|(protocol, value)| Some((protocol, value.as_str()?.to_owned())));
    let mut messages: BTreeMap<String, String> = texts.filter(|(_, text)| !text.is_empty()).collect();
    let message = messages.remove("default").ok_or_else(|| wrong("No default entry in JSON message body"))?;
    Ok((message, messages))
}

/// A Subject as SNS takes one: a line of text, as the one of a mail.
fn subject_of(input: &Input) -> Result<Option<String>, SnsError> {
    let Some(subject) = input.text("Subject") else { return Ok(None) };
    let fits = (1..=MAX_SUBJECT).contains(&subject.chars().count());
    if !fits || !allowed(subject) || subject.chars().any(char::is_control) {
        return Err(invalid_parameter("Subject"));
    }
    Ok(Some(subject.to_owned()))
}

/// One of the two names a FIFO topic knows a message by, as SNS takes one.
fn name_of(input: &Input, parameter: &str) -> Result<Option<String>, SnsError> {
    let Some(name) = input.text(parameter) else { return Ok(None) };
    if !(1..=128).contains(&name.len()) || !name.bytes().all(|byte| byte.is_ascii_graphic()) {
        let reason = format!("{parameter} Reason: it is 1 to 128 letters, digits and punctuation marks");
        return Err(invalid_parameter(reason));
    }
    Ok(Some(name.to_owned()))
}

/// The group a message is in, and, in a FIFO topic, what a repeat of it is known by: the ID given, or its text's
/// SHA-256 where the topic says so.
fn group_of(input: &Input, text: &str, topic: &Topic) -> Result<(Option<String>, Option<String>), SnsError> {
    let group = name_of(input, "MessageGroupId")?;
    if !topic.is_fifo() {
        if input.text("MessageDeduplicationId").is_some() {
            return Err(invalid_parameter(
                "MessageDeduplicationId Reason: The request includes MessageDeduplicationId parameter that is not valid for this topic type",
            ));
        }
        return Ok((group, None));
    }
    if group.is_none() {
        return Err(invalid_parameter("The MessageGroupId parameter is required for FIFO topics"));
    }
    let of_content = || topic.settings.content_based_deduplication.then(|| sha256_hex(text.as_bytes()));
    match name_of(input, "MessageDeduplicationId")?.or_else(of_content) {
        Some(id) => Ok((group, Some(id))),
        None => Err(invalid_parameter(
            "The topic should either have ContentBasedDeduplication enabled or MessageDeduplicationId provided explicitly",
        )),
    }
}

impl Publication {
    /// The message a Publish, or an entry of a PublishBatch, asks its topic to send.
    pub fn of(input: &Input, topic: &Topic) -> Result<Self, SnsError> {
        let sent = input.text("Message").filter(|text| !text.is_empty());
        let sent = sent.ok_or_else(|| invalid_parameter("Empty message"))?;
        let structure = input.text("MessageStructure");
        if structure.is_some_and(|structure| structure != "json") {
            return Err(invalid_parameter("MessageStructure"));
        }
        let subject = subject_of(input)?;
        let mut attributes = Attributes::new();
        for (name, value) in input.map("MessageAttributes", MAX_ATTRIBUTES, "Name", "Value")? {
            attributes.insert(name.to_owned(), attribute_of(name, value)?);
        }
        let size = message_size(sent, &attributes);
        if size > topic.largest_message() {
            return Err(invalid_parameter("Message too long"));
        }
        let (message, per_protocol) =
            if structure.is_some() { structured(sent)? } else { (sent.to_owned(), BTreeMap::new()) };
        let (group, deduplication_id) = group_of(input, sent, topic)?;
        let message_id = request_id();
        Ok(Publication {
            message_id,
            message,
            per_protocol,
            subject,
            attributes,
            group,
            deduplication_id,
            sequence_number: None,
            size,
        })
    }

    /// A message FF itself publishes, as its calls and its buckets do: of a standard topic, whose largest message
    /// bounds it.
    pub fn by_ff(text: String, subject: Option<&str>, attributes: Attributes, topic: &Topic) -> Result<Self, SnsError> {
        let size = message_size(&text, &attributes);
        if size > topic.largest_message() {
            return Err(invalid_parameter("Message too long"));
        }
        Ok(Publication {
            message_id: request_id(),
            message: text,
            per_protocol: BTreeMap::new(),
            subject: subject.map(str::to_owned),
            attributes,
            group: None,
            deduplication_id: None,
            sequence_number: None,
            size,
        })
    }

    /// What a subscriber by this protocol gets of it: the text it has for it, else its default one.
    pub fn text_for(&self, protocol: &str) -> &str {
        self.per_protocol.get(protocol).unwrap_or(&self.message)
    }

    /// Its attributes as SNS's JSON shows them.
    fn shown_attributes(&self) -> Map<String, Value> {
        let shown = |attribute: &Attribute| {
            let value = attribute.string.as_ref().or(attribute.binary.as_ref());
            json!({ "Type": attribute.data_type, "Value": value })
        };
        self.attributes.iter().map(|(name, attribute)| (name.clone(), shown(attribute))).collect()
    }

    /// SNS's JSON of it, for the subscription of that ARN, which gets it by this protocol.
    pub fn notification(&self, protocol: &str, subscription_arn: &str, from: &From) -> String {
        let notification = Notification {
            kind: "Notification",
            message_id: &self.message_id,
            sequence_number: self.sequence_number.as_deref(),
            topic_arn: from.topic_arn,
            subject: self.subject.as_deref(),
            message: self.text_for(protocol),
            timestamp: from.time,
            signature: from.signature(),
            unsubscribe_url: from.unsubscribe_url(subscription_arn),
            message_attributes: self.shown_attributes(),
        };
        serde_json::to_string(&notification).expect("a message of texts")
    }

    /// SNS's event, which a function gets of it: one record, no subject written as null, no attributes as none.
    pub fn event(&self, subscription_arn: &str, from: &From) -> Value {
        let signature = from.signature().expect("a standard topic's message: no other calls a function");
        json!({
            "Records": [{
                "EventSource": "aws:sns",
                "EventVersion": "1.0",
                "EventSubscriptionArn": subscription_arn,
                "Sns": {
                    "Type": "Notification",
                    "MessageId": self.message_id,
                    "TopicArn": from.topic_arn,
                    "Subject": self.subject,
                    "Message": self.text_for("lambda"),
                    "Timestamp": from.time,
                    "SignatureVersion": signature.version,
                    "Signature": signature.signature,
                    "SigningCertUrl": signature.certificate_url,
                    "UnsubscribeUrl": from.unsubscribe_url(subscription_arn),
                    "MessageAttributes": self.shown_attributes(),
                },
            }],
        })
    }
}

/// Where a topic's message comes from, and when.
pub struct From<'a> {
    pub topic_arn: &'a str,
    pub time: &'a str,
    /// The front door's address, where its links lead.
    pub base: &'a str,
    /// The topic's SignatureVersion; none for a FIFO topic, whose messages are not signed on AWS either.
    pub signature_version: Option<&'a str>,
}

impl<'a> From<'a> {
    pub fn signature(&self) -> Option<Signature<'a>> {
        Some(Signature {
            version: self.signature_version?,
            signature: NO_SIGNATURE,
            certificate_url: format!("{}{}{:032}.pem", self.base, super::CERTIFICATE_PATH, 0),
        })
    }

    fn unsubscribe_url(&self, subscription_arn: &str) -> String {
        format!("{}/?Action=Unsubscribe&SubscriptionArn={subscription_arn}", self.base)
    }
}

/// What a message says of its signature, in SNS's names.
#[derive(Serialize)]
pub struct Signature<'a> {
    #[serde(rename = "SignatureVersion")]
    version: &'a str,
    #[serde(rename = "Signature")]
    signature: &'static str,
    #[serde(rename = "SigningCertURL")]
    certificate_url: String,
}

/// SNS's JSON of a message, in its order.
#[derive(Serialize)]
#[serde(rename_all = "PascalCase")]
struct Notification<'a> {
    #[serde(rename = "Type")]
    kind: &'static str,
    message_id: &'a str,
    /// A FIFO topic's message's alone.
    #[serde(skip_serializing_if = "Option::is_none")]
    sequence_number: Option<&'a str>,
    topic_arn: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    subject: Option<&'a str>,
    message: &'a str,
    timestamp: &'a str,
    #[serde(flatten)]
    signature: Option<Signature<'a>>,
    #[serde(rename = "UnsubscribeURL")]
    unsubscribe_url: String,
    #[serde(skip_serializing_if = "Map::is_empty")]
    message_attributes: Map<String, Value>,
}

/// SNS's JSON of what it asks an address: whether it is to get a topic's messages.
#[derive(Serialize)]
#[serde(rename_all = "PascalCase")]
pub struct Confirmation<'a> {
    #[serde(rename = "Type")]
    pub kind: &'static str,
    pub message_id: &'a str,
    pub token: &'a str,
    pub topic_arn: &'a str,
    pub message: String,
    #[serde(rename = "SubscribeURL")]
    pub subscribe_url: &'a str,
    pub timestamp: &'a str,
    #[serde(flatten)]
    pub signature: Option<Signature<'a>>,
}

/// A PublishBatch's entries, as SNS checks them together: 1 to 10, each with an ID of its own.
pub fn batch_entries(input: &Input) -> Result<Vec<(&str, &Input)>, SnsError> {
    // More than it takes are read, to be refused in its words.
    let entries = input.list("PublishBatchRequestEntries", MAX_BATCH * 10)?;
    let named: Vec<(&str, &Input)> =
        entries.into_iter().map(|entry| Ok((entry.required("Id")?, entry))).collect::<Result<_, InputError>>()?;
    let refused = |code, message| Err(SnsError::new(400, code, message));
    if named.is_empty() {
        return refused("EmptyBatchRequest", "The batch request doesn't contain any entries.");
    }
    if named.len() > MAX_BATCH {
        let message = "The batch request contains more entries than permissible.";
        return refused("TooManyEntriesInBatchRequest", message);
    }
    let is_id = |id: &str| {
        (1..=80).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
    };
    if !named.iter().all(|(id, _)| is_id(id)) {
        let message = "The Id of a batch entry in a batch request doesn't abide by the specification.";
        return refused("InvalidBatchEntryId", message);
    }
    if named.iter().map(|(id, _)| id).collect::<BTreeSet<_>>().len() < named.len() {
        return refused("BatchEntryIdsNotDistinct", "Two or more batch entries in the request have the same Id.");
    }
    Ok(named)
}

/// A batch's messages together, within what one may hold, as SNS bounds them.
pub fn check_batch_size(publications: &[Publication], topic: &Topic) -> Result<(), SnsError> {
    let bytes: usize = publications.iter().map(|publication| publication.size).sum();
    if bytes > topic.largest_message() {
        let message = "The length of all the batch messages put together is more than the limit.";
        return Err(SnsError::new(400, "BatchRequestTooLong", message));
    }
    Ok(())
}

impl Topic {
    /// The most bytes of a message to it, and of a batch's together.
    fn largest_message(&self) -> usize {
        self.settings.maximum_message_size.unwrap_or(DEFAULT_MESSAGE_BYTES)
    }
}
