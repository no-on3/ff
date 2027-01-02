//! What an export reads of the account through FF's API: each function with its settings, the
//! queues, topics and buckets, and the names of the databases, caches and mail it has.

use std::collections::BTreeMap;

use serde::Deserialize;

use super::super::buckets::Bucket;
use super::super::caches::Cache;
use super::super::db::Database;
use super::super::email::Identity;
use super::super::event_sources::EventSource;
use super::super::queues::Queue;
use super::super::schedule::Schedule;
use super::super::secrets::Secrets;
use super::super::sites::Website;
use super::super::topics::{Subscription, Topic};
use super::super::url::{Domain, FunctionUrl};
use super::roles::{KeyUse, KeyUses};
use crate::api::types::{Function, FunctionAlias, MeAccount, aliases_of, name_in_arn};
use crate::api::{Call, Client};
use crate::error::{Error, Kind};

/// A function's settings for its calls that don't wait, as Lambda's EventInvokeConfig: null for
/// Lambda's defaults.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AsyncConfig {
    pub maximum_retry_attempts: Option<u32>,
    pub maximum_event_age_in_seconds: Option<u32>,
    #[serde(default)]
    pub destination_config: Destinations,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Destinations {
    #[serde(default)]
    pub on_success: Destination,
    #[serde(default)]
    pub on_failure: Destination,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct Destination {
    /// The function's, the queue's or the topic's ARN; none when there is none.
    pub destination: Option<String>,
}

/// A bucket's notifications, as S3's NotificationConfiguration in the API's JSON names.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Notifications {
    #[serde(default)]
    pub lambda_function_configurations: Vec<Notification>,
    #[serde(default)]
    pub queue_configurations: Vec<Notification>,
    #[serde(default)]
    pub topic_configurations: Vec<Notification>,
}

/// One configuration: its ID, its events, its filter, and the function, the queue or the topic it goes to.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Notification {
    #[serde(default)]
    pub id: Option<String>,
    pub events: Vec<String>,
    #[serde(default)]
    pub filter: Option<KeyFilter>,
    #[serde(default)]
    pub lambda_function_arn: Option<String>,
    #[serde(default)]
    pub queue_arn: Option<String>,
    #[serde(default)]
    pub topic_arn: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct KeyFilter {
    pub key: FilterRules,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterRules {
    pub filter_rules: Vec<FilterRule>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct FilterRule {
    pub name: String,
    pub value: String,
}

/// A function, and what calls it or what it calls.
pub struct FunctionRecord {
    pub function: Function,
    /// Its secrets' names, never a value.
    pub secrets: Vec<String>,
    /// `$LATEST`'s URL.
    pub url: Option<FunctionUrl>,
    /// The account's domains on its URL.
    pub domains: Vec<String>,
    /// Its aliases, as Lambda's: the one naming `$LATEST` the files publish, the others the runbook says.
    pub aliases: Vec<FunctionAlias>,
    /// Its aliases' own URLs.
    pub alias_urls: Vec<AliasUrl>,
    pub schedules: Vec<Schedule>,
    pub event_sources: Vec<EventSource>,
    pub async_config: Option<AsyncConfig>,
    /// What its keys used of the account's buckets, queues, topics and mail, which its role allows.
    pub uses: Vec<KeyUse>,
}

impl FunctionRecord {
    /// Where its calls that don't wait send, by ARN: its destinations, and its dead-letter queue.
    pub fn sends_to(&self) -> impl Iterator<Item = &str> {
        let destinations = self.async_config.iter().flat_map(|config| {
            let Destinations { on_success, on_failure } = &config.destination_config;
            [on_success, on_failure].into_iter().filter_map(|destination| destination.destination.as_deref())
        });
        destinations.chain(self.function.dead_letter_target_arn.as_deref())
    }
}

/// An alias's own URL, with the account's domains on it.
pub struct AliasUrl {
    pub alias: String,
    pub url: FunctionUrl,
    pub domains: Vec<String>,
}

/// A bucket, its notifications, and its site when it is one, with the site's domains.
pub struct BucketRecord {
    pub name: String,
    pub notifications: Notifications,
    pub website: Option<Website>,
    pub site_domains: Vec<String>,
}

/// A topic, and what gets its messages.
pub struct TopicRecord {
    pub topic: Topic,
    pub subscriptions: Vec<Subscription>,
}

/// What sends to a queue or to a topic, which on AWS its policy has to let: buckets their events, and topics their
/// messages and those they couldn't deliver.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Senders<'a> {
    pub buckets: Vec<&'a str>,
    pub topics: Vec<&'a str>,
}

/// The senders to each queue, or to each topic, in the order they are met.
type SendersTo<'a> = Vec<(&'a str, Senders<'a>)>;

fn senders_to<'s, 'a>(all: &'s mut SendersTo<'a>, name: &'a str) -> &'s mut Senders<'a> {
    let at = all.iter().position(|(had, _)| *had == name).unwrap_or_else(|| {
        all.push((name, Senders::default()));
        all.len() - 1
    });
    &mut all[at].1
}

fn add_once<'a>(names: &mut Vec<&'a str>, name: &'a str) {
    if !names.contains(&name) {
        names.push(name);
    }
}

/// What the export read: the account's, or what the functions named reach.
pub struct Account {
    pub id: String,
    pub name: String,
    pub functions: Vec<FunctionRecord>,
    pub queues: Vec<Queue>,
    pub topics: Vec<TopicRecord>,
    pub buckets: Vec<BucketRecord>,
    pub databases: Vec<Database>,
    pub caches: Vec<Cache>,
    pub identities: Vec<Identity>,
}

fn function_record(client: &Client, listed: &Function) -> Result<FunctionRecord, Error> {
    let path = format!("/functions/{}", listed.id);
    let function: Function = client.json(&Call::get(&path))?;
    let secrets: Secrets = client.json(&Call::get(format!("{path}/secrets")))?;
    let urls: Vec<FunctionUrl> = client.json(&Call::get(format!("{path}/urls")))?;
    let (aliases_urls, mut latest_url): (Vec<_>, Vec<_>) = urls.into_iter().partition(|url| url.alias.is_some());
    let url = latest_url.pop();
    let domains = match url {
        Some(_) => domains_of(client, Call::get(format!("{path}/url/domains")))?,
        None => Vec::new(),
    };
    let mut alias_urls = Vec::new();
    for url in aliases_urls {
        let alias = url.alias.clone().unwrap_or_default();
        let domains = domains_of(client, Call::get(format!("{path}/url/domains")).query("qualifier", &alias))?;
        alias_urls.push(AliasUrl { alias, url, domains });
    }
    Ok(FunctionRecord {
        secrets: secrets.secrets.into_iter().map(|secret| secret.name).collect(),
        url,
        domains,
        aliases: aliases_of(client, &listed.id)?,
        alias_urls,
        schedules: client.json(&Call::get(format!("{path}/schedules")))?,
        event_sources: client.json(&Call::get(format!("{path}/event-sources")))?,
        async_config: client.json_if_any(&Call::get(format!("{path}/event-invoke-config")))?,
        uses: client.json::<KeyUses>(&Call::get(format!("{path}/key-uses")))?.uses,
        function,
    })
}

/// The names of the domains a URL or a site has.
fn domains_of(client: &Client, call: Call) -> Result<Vec<String>, Error> {
    let domains: Vec<Domain> = client.json(&call)?;
    Ok(domains.into_iter().map(|domain| domain.domain).collect())
}

fn bucket_record(client: &Client, bucket: Bucket) -> Result<BucketRecord, Error> {
    let path = format!("/buckets/{}", bucket.name);
    let website: Option<Website> = client.json_if_any(&Call::get(format!("{path}/website")))?;
    let site_domains = match website {
        Some(_) => domains_of(client, Call::get(format!("{path}/website/domains")))?,
        None => Vec::new(),
    };
    Ok(BucketRecord {
        notifications: client.json(&Call::get(format!("{path}/notifications")))?,
        website,
        site_domains,
        name: bucket.name,
    })
}

fn topic_record(client: &Client, topic: Topic) -> Result<TopicRecord, Error> {
    let subscriptions = client.json(&Call::get(format!("/topics/{}/subscriptions", topic.name)))?;
    Ok(TopicRecord { topic, subscriptions })
}

/// Reads the account, every function in it or those named, each named one there first.
pub fn read(client: &Client, account: &MeAccount, only: &[String]) -> Result<Account, Error> {
    let mut functions: Vec<Function> = client.json(&Call::get("/functions"))?;
    if let Some(missing) = only.iter().find(|name| !functions.iter().any(|function| &function.name == *name)) {
        return Err(Error::new(
            Kind::Failed,
            format!("There is no function named \"{missing}\" in the account: `ff list` shows its functions"),
        ));
    }
    if !only.is_empty() {
        functions.retain(|function| only.contains(&function.name));
    }
    functions.sort_by(|a, b| a.name.cmp(&b.name));
    let functions =
        functions.iter().map(|function| function_record(client, function)).collect::<Result<Vec<_>, _>>()?;
    let queues: Vec<Queue> = client.json(&Call::get("/queues"))?;
    let topics: Vec<Topic> = client.json(&Call::get("/topics"))?;
    let topics = topics.into_iter().map(|topic| topic_record(client, topic)).collect::<Result<Vec<_>, _>>()?;
    let buckets: Vec<Bucket> = client.json(&Call::get("/buckets"))?;
    let buckets = buckets.into_iter().map(|bucket| bucket_record(client, bucket)).collect::<Result<Vec<_>, _>>()?;
    let mut read = Account {
        id: account.id.clone(),
        name: account.name.clone(),
        functions,
        queues,
        topics,
        buckets,
        databases: client.json(&Call::get("/databases"))?,
        caches: client.json(&Call::get("/caches"))?,
        identities: client.json(&Call::get("/email/identities"))?,
    };
    if !only.is_empty() {
        read.keep_what_the_functions_reach();
    }
    Ok(read)
}

/// What a function's variable names: one of the account's buckets, one of its queues by its name, its URL or its ARN, or
/// one of its topics by its ARN, the one thing SNS's operations name a topic by.
pub enum Named<'a> {
    Bucket(&'a str),
    Queue(&'a str),
    QueueUrl(&'a str),
    QueueArn(&'a str),
    TopicArn(&'a str),
}

/// How a file of the export writes, in a text, what is the account's on FF and another on AWS: its region, its ID and
/// its buckets' names, each by a reference, and the text around them as the file's own.
pub struct OnAws<'a> {
    pub region: &'a str,
    pub account: &'a str,
    pub bucket: &'a dyn Fn(&str) -> Option<String>,
    pub literal: fn(&str) -> String,
}

/// A queue or a topic of the account, by its name.
pub enum Resource<'a> {
    Queue(&'a str),
    Topic(&'a str),
}

impl Account {
    /// A string of the policy of a queue or a topic, `holder` its ARN, where the files go: a queue or a topic of the
    /// account by `named`, what else it names of the account by `template`, and any other string as it is.
    pub fn policy_text<T: for<'t> From<&'t str>>(
        &self,
        holder: &str,
        text: &str,
        to: &OnAws,
        named: impl Fn(Resource) -> T,
        template: impl Fn(&str) -> T,
    ) -> T {
        if let Some(queue) = self.queues.iter().find(|queue| queue.arn == text) {
            return named(Resource::Queue(&queue.name));
        }
        if let Some(topic) = self.topic_at(text) {
            return named(Resource::Topic(topic));
        }
        let literal = (to.literal)(text);
        let of_a_bucket = literal.strip_prefix("arn:aws:s3:::").and_then(|rest| {
            let (bucket, objects) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
            Some(format!("arn:aws:s3:::{}{objects}", (to.bucket)(bucket)?))
        });
        let region = holder.split(':').nth(3).unwrap_or_default();
        let moved = of_a_bucket.unwrap_or_else(|| literal.clone());
        let moved = moved.replace(&format!(":{region}:"), &format!(":{}:", to.region)).replace(&self.id, to.account);
        if moved == literal { T::from(text) } else { template(&moved) }
    }

    /// Each queue of the account that buckets send their events to, those `held` of them, or topics what they get.
    pub fn queue_senders(&self, held: impl Fn(&str) -> bool) -> SendersTo<'_> {
        let mut senders = Vec::new();
        let queue_at = |arn: &str| self.queue_named(name_in_arn(arn)).map(|queue| queue.name.as_str());
        for bucket in self.buckets.iter().filter(|bucket| held(&bucket.name)) {
            let queues =
                bucket.notifications.queue_configurations.iter().filter_map(|sends| sends.queue_arn.as_deref());
            for queue in queues.filter_map(queue_at) {
                add_once(&mut senders_to(&mut senders, queue).buckets, &bucket.name);
            }
        }
        for record in &self.topics {
            for subscription in self.delivered(record) {
                let gets = (subscription.protocol == "sqs").then_some(subscription.endpoint.as_str());
                let queues = gets.into_iter().chain(subscription.dead_letter_queue_arn.as_deref());
                for queue in queues.filter_map(queue_at) {
                    add_once(&mut senders_to(&mut senders, queue).topics, &record.topic.name);
                }
            }
        }
        senders
    }

    /// Each topic of the account that buckets send their events to, those `held` of them.
    pub fn topic_senders(&self, held: impl Fn(&str) -> bool) -> SendersTo<'_> {
        let mut senders = Vec::new();
        for bucket in self.buckets.iter().filter(|bucket| held(&bucket.name)) {
            let topics =
                bucket.notifications.topic_configurations.iter().filter_map(|sends| sends.topic_arn.as_deref());
            for topic in topics.filter_map(|arn| self.topic_at(arn)) {
                add_once(&mut senders_to(&mut senders, topic).buckets, &bucket.name);
            }
        }
        senders
    }

    /// A topic's subscriptions that the files hold: those confirmed, to a queue or a function of the export's or to an
    /// address, a function once, as the files have one version or alias of it get every event.
    pub fn delivered<'a>(&'a self, record: &'a TopicRecord) -> impl Iterator<Item = &'a Subscription> {
        let mut functions: Vec<&str> = Vec::new();
        record.subscriptions.iter().filter(move |subscription| {
            let name = name_in_arn(&subscription.endpoint);
            subscription.status == "confirmed"
                && self.holds(subscription)
                && (subscription.protocol != "lambda" || {
                    let first = !functions.contains(&name);
                    functions.push(name);
                    first
                })
        })
    }

    /// Whether the export holds what a subscription sends to: an address is its own.
    pub fn holds(&self, subscription: &Subscription) -> bool {
        let name = name_in_arn(&subscription.endpoint);
        match subscription.protocol.as_str() {
            "sqs" => self.queue_named(name).is_some(),
            "lambda" => self.functions.iter().any(|record| record.function.name == name),
            _ => true,
        }
    }

    pub fn queue_named(&self, name: &str) -> Option<&Queue> {
        self.queues.iter().find(|queue| queue.name == name)
    }

    /// The name of the account's topic at an ARN.
    fn topic_at(&self, arn: &str) -> Option<&str> {
        self.topics.iter().find(|record| record.topic.arn == arn).map(|record| record.topic.name.as_str())
    }

    /// The bucket, the queue or the topic a variable's value names, which the export writes by reference, so that what AWS
    /// calls it reaches the functions: S3's names are global, and a URL and an ARN are of their account and region.
    pub fn named_by(&self, value: &serde_json::Value) -> Option<Named<'_>> {
        let text = value.as_str()?;
        if let Some(bucket) = self.buckets.iter().find(|bucket| bucket.name == text) {
            return Some(Named::Bucket(&bucket.name));
        }
        if let Some(topic) = self.topic_at(text) {
            return Some(Named::TopicArn(topic));
        }
        let at_url = self.name_in_url(text);
        self.queues.iter().find_map(|queue| match queue.name.as_str() {
            name if name == text => Some(Named::Queue(name)),
            name if queue.arn == text => Some(Named::QueueArn(name)),
            name if at_url == Some(name) => Some(Named::QueueUrl(name)),
            _ => None,
        })
    }

    /// The name a queue's URL ends with, `<endpoint>/<account>/<name>`, whichever endpoint of FF's it is at: the public
    /// one, or the one functions reach inside the cluster.
    fn name_in_url<'t>(&self, text: &'t str) -> Option<&'t str> {
        let rest = text.strip_prefix("https://").or_else(|| text.strip_prefix("http://"))?;
        rest.split_once('/')?.1.strip_prefix(self.id.as_str())?.strip_prefix('/')
    }

    /// Whether one of the functions' variables holds the bucket's name.
    pub fn a_variable_names(&self, bucket: &str) -> bool {
        self.functions
            .iter()
            .flat_map(|record| record.function.environment.iter().flatten())
            .any(|(_, value)| value.as_str() == Some(bucket))
    }

    /// Each queue's visibility timeout where a function reading it has a longer timeout, which AWS
    /// refuses a mapping for: the longest such timeout, by queue.
    pub fn raised_visibility(&self) -> BTreeMap<&str, u64> {
        let mut needed: BTreeMap<&str, u64> = BTreeMap::new();
        for record in &self.functions {
            for mapping in &record.event_sources {
                let Some(queue) = self.queue_named(name_in_arn(&mapping.event_source_arn)) else { continue };
                let timeout = u64::from(record.function.timeout);
                if queue.visibility_timeout < timeout
                    && needed.get(queue.name.as_str()).is_none_or(|longest| *longest < timeout)
                {
                    needed.insert(queue.name.as_str(), timeout);
                }
            }
        }
        needed
    }

    /// The buckets that call the functions or that their keys use; the topics that call them, that they use or send their
    /// calls' records to, or that get these buckets' events; and the queues the functions read, use or send their calls'
    /// records to, or that get these buckets' events or these topics' messages, with these queues' dead-letter queues.
    fn keep_what_the_functions_reach(&mut self) {
        let functions: Vec<&str> = self.functions.iter().map(|record| record.function.name.as_str()).collect();
        let used = |service: &str| -> Vec<String> {
            self.functions
                .iter()
                .flat_map(|record| &record.uses)
                .filter(|used| used.service == service && !used.resource.is_empty())
                .map(|used| used.resource.clone())
                .collect()
        };
        let (used_buckets, used_queues, used_topics) = (used("s3"), used("sqs"), used("sns"));
        self.buckets.retain(|bucket| {
            used_buckets.contains(&bucket.name)
                || bucket.notifications.lambda_function_configurations.iter().any(|notification| {
                    notification.lambda_function_arn.as_deref().is_some_and(|arn| functions.contains(&name_in_arn(arn)))
                })
        });
        let sent_to: Vec<&str> = self.functions.iter().flat_map(FunctionRecord::sends_to).collect();
        let events_to: Vec<&str> = self
            .buckets
            .iter()
            .flat_map(|bucket| &bucket.notifications.topic_configurations)
            .filter_map(|notification| notification.topic_arn.as_deref())
            .collect();
        self.topics.retain(|TopicRecord { topic, subscriptions }| {
            let arn = topic.arn.as_str();
            used_topics.contains(&topic.name)
                || sent_to.contains(&arn)
                || events_to.contains(&arn)
                || subscriptions.iter().any(|subscription| {
                    subscription.protocol == "lambda" && functions.contains(&name_in_arn(&subscription.endpoint))
                })
        });
        let mut queues: Vec<String> = self
            .functions
            .iter()
            .flat_map(|record| {
                let read = record.event_sources.iter().map(|mapping| mapping.event_source_arn.as_str());
                read.chain(record.sends_to()).collect::<Vec<_>>()
            })
            .chain(self.buckets.iter().flat_map(|bucket| {
                bucket
                    .notifications
                    .queue_configurations
                    .iter()
                    .filter_map(|notification| notification.queue_arn.as_deref())
            }))
            .chain(self.topics.iter().flat_map(|record| &record.subscriptions).flat_map(|subscription| {
                [Some(subscription.endpoint.as_str()), subscription.dead_letter_queue_arn.as_deref()]
                    .into_iter()
                    .flatten()
            }))
            .filter(|arn| arn.starts_with("arn:aws:sqs:"))
            .map(|arn| name_in_arn(arn).to_owned())
            .chain(used_queues)
            .collect();
        // A queue's dead-letter queue, and that one's, as far as they go.
        let mut next = 0;
        while next < queues.len() {
            let dead_letters = self
                .queue_named(&queues[next])
                .and_then(|queue| queue.redrive_policy.as_ref())
                .map(|policy| name_in_arn(&policy.dead_letter_target_arn).to_owned());
            if let Some(dead_letters) = dead_letters.filter(|name| !queues.contains(name)) {
                queues.push(dead_letters);
            }
            next += 1;
        }
        self.queues.retain(|queue| queues.contains(&queue.name));
    }
}

#[cfg(test)]
mod tests {
    use super::super::fixtures::shop;
    use super::Senders;

    #[test]
    fn the_functions_named_keep_the_buckets_that_call_them_or_that_they_use_and_the_queues_they_reach_with_their_dead_letters()
     {
        let mut account = shop();
        account.functions.retain(|record| record.function.name == "make-thumbnail");

        account.keep_what_the_functions_reach();

        let buckets: Vec<&str> = account.buckets.iter().map(|bucket| bucket.name.as_str()).collect();
        let queues: Vec<&str> = account.queues.iter().map(|queue| queue.name.as_str()).collect();
        // photos calls make-thumbnail, and sends its deletions to orders, whose dead letters go to orders-dlq.
        assert_eq!(buckets, ["photos"]);
        assert_eq!(queues, ["orders", "orders-dlq"]);
        // Its copies go to orders-placed, whose messages go to orders too.
        assert_eq!(
            account.topics.iter().map(|record| record.topic.name.as_str()).collect::<Vec<_>>(),
            ["orders-placed"]
        );

        let mut account = shop();
        account.functions.retain(|record| record.function.name == "send-receipts");
        account.keep_what_the_functions_reach();
        // No bucket calls send-receipts: its keys use photos and the site www, and send to invoices, gone since.
        let buckets: Vec<&str> = account.buckets.iter().map(|bucket| bucket.name.as_str()).collect();
        assert_eq!(buckets, ["photos", "www"]);
        let queues: Vec<&str> = account.queues.iter().map(|queue| queue.name.as_str()).collect();
        assert_eq!(queues, ["failed-receipts", "orders", "orders-dlq"]);

        // Nothing of report.v1's names a topic.
        let mut account = shop();
        account.functions.retain(|record| record.function.name == "report.v1");
        account.keep_what_the_functions_reach();
        assert!(account.topics.is_empty() && account.queues.is_empty() && account.buckets.is_empty());
    }

    #[test]
    fn a_queues_senders_are_the_buckets_and_the_topics_that_reach_it_each_once() {
        let account = shop();

        let senders = account.queue_senders(|_| true);
        assert_eq!(
            senders,
            [
                ("orders", Senders { buckets: vec!["photos"], topics: vec!["orders-placed"] }),
                // What the topic couldn't deliver to the partner's address.
                ("orders-dlq", Senders { buckets: vec![], topics: vec!["orders-placed"] }),
            ]
        );
        assert!(account.queue_senders(|_| false).iter().all(|(_, senders)| senders.buckets.is_empty()));
        assert_eq!(
            account.topic_senders(|_| true),
            [("orders-placed", Senders { buckets: vec!["photos"], topics: vec![] })]
        );
    }
}
