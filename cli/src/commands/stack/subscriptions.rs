//! A template's subscriptions to topics, made and changed as `ff deploy` goes: each found again by its topic, its
//! protocol and its endpoint, as SNS keeps one of an endpoint to a topic, its ARN known only once it is made.

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::{Map, Value};

use super::{Record, attribute_changes, missing};
use crate::api::types::{name_in_arn, qualified_name_in_arn};
use crate::api::{Call, Client};
use crate::commands::template::Problems;
use crate::commands::topics::Subscription;
use crate::error::Error;
use crate::sam::plan::{self, Target, subscription_key};

/// What the deploy did to one of the template's subscriptions.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Deployed {
    pub logical_id: String,
    pub arn: String,
    topic: String,
    protocol: String,
    endpoint: String,
    /// `pending` while it waits for its address to confirm it, else `confirmed`.
    status: String,
    /// created, updated or unchanged.
    pub action: &'static str,
    /// Its attributes changed, by FF's API's names.
    pub changed: Vec<String>,
}

impl Deployed {
    pub fn in_words(&self) -> String {
        let to = match self.protocol.as_str() {
            "https" => self.endpoint.as_str(),
            _ => qualified_name_in_arn(&self.endpoint),
        };
        format!("the subscription of {to} to {}", self.topic)
    }

    /// What is left to do for it, after the report's line.
    pub fn waits(&self) -> &'static str {
        if self.status == "pending" { ", which waits for its address to confirm it, within two days" } else { "" }
    }
}

/// The topic's subscriptions, none when it is gone.
fn of_topic(client: &Client, topic: &str) -> Result<Vec<Subscription>, Error> {
    Ok(client.json_if_any(&Call::get(format!("/topics/{topic}/subscriptions")))?.unwrap_or_default())
}

/// A subscription's place among its account's, as the stack keeps it.
fn key(subscription: &Subscription) -> String {
    subscription_key(&subscription.topic, &subscription.protocol, &subscription.endpoint)
}

/// What a subscription names that neither the template nor the account has: its topic, what it sends to, and its
/// dead-letter queue.
pub(super) fn check(client: &Client, deployment: &plan::Plan, problems: &mut Problems) -> Result<(), Error> {
    for subscription in &deployment.subscriptions {
        let id = &subscription.id;
        let mut named = vec![(Target::Topic, subscription.topic.as_str(), "its topic")];
        // A queue that a function reads for its SNS event is said there.
        let is_read = deployment.functions.iter().flat_map(|one| &one.mappings).any(|one| one.at == subscription.at);
        match subscription.protocol {
            "sqs" if !is_read => named.push((Target::Queue, name_in_arn(&subscription.endpoint), "its queue")),
            "lambda" => named.push((Target::Function, name_in_arn(&subscription.endpoint), "its function")),
            _ => {}
        }
        if let Some(arn) = subscription.attributes["deadLetterQueueArn"].as_str() {
            named.push((Target::Queue, name_in_arn(arn), "its dead-letter queue"));
        }
        for (target, name, what) in named {
            if let Some(why) = missing(client, deployment, target, name)? {
                problems.at(&subscription.at, &format!("{id}: the subscription names {what} {name}, {why}"));
            }
        }
    }
    Ok(())
}

/// The subscriptions as the template says, once what they send to is made: each made, or what differs of its attributes
/// changed, one the account had already taken as the template's, as SNS's Subscribe answers it; each kept in the
/// stack's record.
pub(super) fn ensure(
    client: &Client,
    wanted: &[plan::Subscription],
    record: &mut Record,
) -> Result<Vec<Deployed>, Error> {
    let mut existing: BTreeMap<&str, Vec<Subscription>> = BTreeMap::new();
    for topic in wanted.iter().map(|one| one.topic.as_str()) {
        if !existing.contains_key(topic) {
            existing.insert(topic, of_topic(client, topic)?);
        }
    }
    let mut deployed = Vec::new();
    for subscription in wanted {
        let found = existing[subscription.topic.as_str()].iter().find(|one| key(one) == subscription.key());
        let (answer, action, changed) = match found {
            Some(found) => {
                let changes = attribute_changes(found, &subscription.attributes);
                if changes.is_empty() {
                    (found.clone(), "unchanged", Vec::new())
                } else {
                    let changed = changes.keys().cloned().collect();
                    let call = Call::patch(format!("/subscriptions/{}", found.id), Value::Object(changes));
                    (client.json(&call)?, "updated", changed)
                }
            }
            None => (client.json(&subscribe(subscription))?, "created", Vec::new()),
        };
        record.keep(&[subscription.resource()]);
        if action == "created" {
            record.save()?;
        }
        let Subscription { arn, topic, protocol, endpoint, status, .. } = answer;
        let logical_id = subscription.id.clone();
        deployed.push(Deployed { logical_id, arn, topic, protocol, endpoint, status, action, changed });
    }
    Ok(deployed)
}

/// The call that makes a subscription, with what it has besides what every new one has.
fn subscribe(subscription: &plan::Subscription) -> Call {
    let attributes = subscription.attributes.as_object().into_iter().flatten().filter(|(_, value)| !value.is_null());
    let mut body: Map<String, Value> = attributes.map(|(name, value)| (name.clone(), value.clone())).collect();
    body.insert("protocol".to_owned(), subscription.protocol.into());
    body.insert("endpoint".to_owned(), subscription.endpoint.clone().into());
    Call::post(format!("/topics/{}/subscriptions", subscription.topic), Value::Object(body))
}

/// What deletes a subscription of the stack, by what the stack keeps of it; none when it is gone already.
pub(super) fn deletion(client: &Client, kept: &str) -> Result<Option<Call>, Error> {
    let topic = kept.split(':').next().unwrap_or(kept);
    let found = of_topic(client, topic)?.into_iter().find(|one| key(one) == kept);
    Ok(found.map(|subscription| Call::delete(format!("/subscriptions/{}", subscription.id))))
}
