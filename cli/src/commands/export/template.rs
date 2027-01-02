//! The export's SAM template: the functions with their roles, URLs, schedules, queues read, topics' and
//! buckets' events and settings for calls that don't wait; the queues; the topics with what gets their
//! messages; the buckets. What AWS takes otherwise than FF has it is written as AWS takes it, and said
//! in the notes `MIGRATION.md` lists.

use std::collections::{BTreeMap, HashMap};

use serde_json::Value;

use super::super::queues::Queue;
use super::super::topics::Subscription;
use super::account::{
    Account, AsyncConfig, BucketRecord, FunctionRecord, Named, Notification, Notifications, OnAws, Resource, Senders,
    TopicRecord,
};
use super::aliases;
use super::names::{LogicalIds, lambda_names, renamed};
use super::roles::{self, Role, Target};
use super::yaml::Yaml;
use crate::api::types::{DEFAULT_MAX_INSTANCES, name_in_arn, qualified_name_in_arn};
use crate::cli::Runtime;
use crate::sam::plan::topics::DEFAULT_MESSAGE_BYTES;

/// The parameter that turns the schedules on at AWS, off until the move, so that none runs twice.
pub const SCHEDULES_STATE: &str = "ScheduleState";
/// What a move does with a function that gets FF's original event, after its name.
pub const WRAPPED_EVENT: &str = "gets FF's original event, its input in `event.body`: move it to Lambda's event on FF first, its handler reading `event` and its `eventFormat` set to `lambda` together, as the guide says, so that it runs as it will on Lambda";

/// A function of the export: its names on FF and on Lambda, its logical ID, its zip, and the
/// stack's output that gives its URL when it has one.
pub struct Exported {
    pub name: String,
    pub lambda_name: String,
    pub logical_id: String,
    pub code: String,
    pub url_output: Option<String>,
}

/// A value the template takes as a parameter and the export doesn't write.
pub struct Parameter {
    pub id: String,
    pub function: String,
    pub name: String,
    pub secret: bool,
}

/// The template, as text, and what an export says about it.
pub struct Template {
    pub text: String,
    /// The same without the buckets' events, for a first deploy before the buckets' files are
    /// copied, which would each call them: none when no bucket has any.
    pub before_copy: Option<String>,
    pub functions: Vec<Exported>,
    pub parameters: Vec<Parameter>,
    /// What changed on the way, or what the template can't carry, for `MIGRATION.md`.
    pub notes: Vec<String>,
}

/// FF's runtimes as Lambda names them: FF runs Node.js 24 and Python 3.13.
pub fn lambda_runtime(runtime: &str) -> &str {
    [Runtime::Nodejs, Runtime::Python]
        .into_iter()
        .find(|ours| ours.as_str() == runtime)
        .map_or(runtime, |ours| ours.lambda())
}

/// The template of what the export read; `with_values` writes the functions' variables' values,
/// where they are parameters otherwise.
pub fn template(account: &Account, with_values: bool, header: &str) -> Template {
    let names: Vec<&str> = account.functions.iter().map(|record| record.function.name.as_str()).collect();
    let mut builder = Builder::new(account, with_values, &lambda_names(&names));
    let has_bucket_events = builder.has_bucket_events();
    let document = builder.document(true);
    let before_copy =
        has_bucket_events.then(|| Builder::new(account, with_values, &lambda_names(&names)).document(false));
    Template {
        text: format!("{header}{}", document.document()),
        before_copy: before_copy.map(|document| format!("{header}{}", document.document())),
        functions: builder.exported,
        parameters: builder.parameters,
        notes: builder.notes,
    }
}

struct Builder<'a> {
    account: &'a Account,
    with_values: bool,
    ids: LogicalIds,
    /// Each function's logical ID and name on Lambda, by its name on FF.
    functions: HashMap<&'a str, (String, String)>,
    queues: HashMap<&'a str, String>,
    topics: HashMap<&'a str, String>,
    buckets: HashMap<&'a str, String>,
    /// Each bucket's parameter for its name on S3: the template's, and the sites' a role uses.
    bucket_names: HashMap<&'a str, String>,
    /// Each function's role, by its name on FF.
    roles: HashMap<&'a str, Role>,
    /// The policy of each queue that has one on FF or that a bucket or a topic sends to, and of each topic.
    queue_policies: HashMap<&'a str, String>,
    topic_policies: HashMap<&'a str, String>,
    exported: Vec<Exported>,
    parameters: Vec<Parameter>,
    notes: Vec<String>,
}

impl<'a> Builder<'a> {
    fn new(account: &'a Account, with_values: bool, lambda_names: &[String]) -> Builder<'a> {
        let mut ids = LogicalIds::default();
        let mut functions = HashMap::new();
        let mut exported = Vec::new();
        for (record, lambda_name) in account.functions.iter().zip(lambda_names) {
            let id = ids.give(&record.function.name, "Function");
            functions.insert(record.function.name.as_str(), (id.clone(), lambda_name.clone()));
            exported.push(Exported {
                name: record.function.name.clone(),
                lambda_name: lambda_name.clone(),
                logical_id: id,
                code: format!("code/{lambda_name}.zip"),
                url_output: record.url.as_ref().map(|_| ids.give(&record.function.name, "Url")),
            });
        }
        let queues = account.queues.iter().map(|queue| (queue.name.as_str(), ids.give(&queue.name, "Queue"))).collect();
        let buckets: HashMap<&str, String> = account
            .buckets
            .iter()
            .filter(|bucket| bucket.website.is_none())
            .map(|bucket| (bucket.name.as_str(), ids.give(&bucket.name, "Bucket")))
            .collect();
        let proved: Vec<&str> = account
            .identities
            .iter()
            .filter(|identity| identity.status == "SUCCESS")
            .map(|identity| identity.identity.as_str())
            .collect();
        let roles: HashMap<&str, Role> = account
            .functions
            .iter()
            .map(|record| (record.function.name.as_str(), roles::role(&record.uses, &proved)))
            .collect();
        let bucket_names = account
            .buckets
            .iter()
            .filter(|bucket| {
                buckets.contains_key(bucket.name.as_str())
                    || roles.values().any(|role| role.buckets().contains(&bucket.name.as_str()))
                    || account.a_variable_names(&bucket.name)
            })
            .map(|bucket| (bucket.name.as_str(), ids.give(&bucket.name, "BucketName")))
            .collect();
        let held = account.queues.iter().filter(|queue| queue.policy.is_some()).map(|queue| queue.name.as_str());
        let sent_to = account.queue_senders(|bucket| buckets.contains_key(bucket));
        let queue_policies = policy_ids(held.chain(sent_to.iter().map(|(queue, _)| *queue)), "QueuePolicy", &mut ids);
        let topics = account
            .topics
            .iter()
            .map(|TopicRecord { topic, .. }| (topic.name.as_str(), ids.give(&topic.name, "Topic")))
            .collect();
        let held = account.topics.iter().filter(|record| record.topic.policy.is_some());
        let held = held.map(|record| record.topic.name.as_str());
        let sent_to = account.topic_senders(|bucket| buckets.contains_key(bucket));
        let topic_policies = policy_ids(held.chain(sent_to.iter().map(|(topic, _)| *topic)), "TopicPolicy", &mut ids);
        Builder {
            account,
            with_values,
            ids,
            functions,
            queues,
            topics,
            buckets,
            bucket_names,
            roles,
            queue_policies,
            topic_policies,
            exported,
            parameters: Vec::new(),
            notes: Vec::new(),
        }
    }

    /// Whether a bucket of the template sends its events to a function, a queue or a topic of it.
    fn has_bucket_events(&self) -> bool {
        self.account.buckets.iter().filter(|bucket| self.buckets.contains_key(bucket.name.as_str())).any(|bucket| {
            bucket
                .notifications
                .lambda_function_configurations
                .iter()
                .any(|notification| self.calls_exported(notification))
                || !bucket.notifications.queue_configurations.is_empty()
                || !bucket.notifications.topic_configurations.is_empty()
        })
    }

    fn calls_exported(&self, notification: &Notification) -> bool {
        notification.lambda_function_arn.as_deref().is_some_and(|arn| self.functions.contains_key(name_in_arn(arn)))
    }

    fn document(&mut self, bucket_events: bool) -> Yaml {
        let mut parameters = Vec::new();
        let mut resources = Vec::new();
        let mut outputs = Vec::new();
        let account = self.account;
        if account.functions.iter().any(|record| record.schedules.iter().any(|schedule| schedule.enabled)) {
            parameters.push((
                SCHEDULES_STATE.to_owned(),
                Yaml::map([
                    ("Type", Yaml::from("String")),
                    ("AllowedValues", Yaml::list([Yaml::from("ENABLED"), Yaml::from("DISABLED")])),
                    ("Default", Yaml::from("DISABLED")),
                    (
                        "Description",
                        Yaml::from("ENABLED once FF's schedules are off, so that no schedule runs on both: MIGRATION.md says when"),
                    ),
                ]),
            ));
        }
        for bucket in &account.buckets {
            let Some(parameter) = self.bucket_names.get(bucket.name.as_str()) else { continue };
            let description = if bucket.website.is_some() {
                format!(
                    "The site {}'s bucket on S3, for the functions that use it: the output Bucket of data/s3-website.md's stack, FF's name until it is made",
                    bucket.name
                )
            } else {
                format!(
                    "The bucket {}'s name on S3, which names a bucket for all of S3: FF's may be taken there",
                    bucket.name
                )
            };
            parameters.push((
                parameter.clone(),
                Yaml::map([
                    ("Type", Yaml::from("String")),
                    ("Default", Yaml::from(bucket.name.as_str())),
                    ("Description", Yaml::from(description)),
                ]),
            ));
        }
        for record in &account.functions {
            let (id, lambda_name) = self.functions[record.function.name.as_str()].clone();
            let (function, function_parameters) = self.function(record, &lambda_name, bucket_events);
            parameters.extend(function_parameters);
            let url_output = self
                .exported
                .iter()
                .find(|exported| exported.name == record.function.name)
                .and_then(|exported| exported.url_output.clone());
            if let Some(output) = url_output {
                outputs.push((
                    output,
                    Yaml::map([
                        ("Description", Yaml::from(format!("{}'s URL", record.function.name))),
                        ("Value", Yaml::attribute(&format!("{id}Url"), "FunctionUrl")),
                    ]),
                ));
            }
            resources.push((id, function));
        }
        let visibility = self.visibility_needed();
        for queue in &account.queues {
            resources.push((
                self.queues[queue.name.as_str()].clone(),
                self.queue(queue, visibility.get(queue.name.as_str()).copied()),
            ));
        }
        for record in &account.topics {
            resources.push((self.topics[record.topic.name.as_str()].clone(), self.topic(record)));
            resources.extend(self.subscriptions(record));
        }
        for bucket in account.buckets.iter().filter(|bucket| self.buckets.contains_key(bucket.name.as_str())) {
            resources.push((self.buckets[bucket.name.as_str()].clone(), self.bucket(bucket, bucket_events)));
        }
        resources.extend(self.held_policies());
        resources.extend(self.senders_policies(bucket_events));
        self.policy_notes();
        self.site_notes();
        let mut document = vec![
            ("AWSTemplateFormatVersion".to_owned(), Yaml::from("2010-09-09")),
            ("Transform".to_owned(), Yaml::from("AWS::Serverless-2016-10-31")),
            (
                "Description".to_owned(),
                Yaml::from(format!("{} ({}), from FF: written by ff export", account.name, account.id)),
            ),
        ];
        if !parameters.is_empty() {
            document.push(("Parameters".to_owned(), Yaml::Map(parameters)));
        }
        document.push(("Resources".to_owned(), Yaml::Map(resources)));
        if !outputs.is_empty() {
            document.push(("Outputs".to_owned(), Yaml::Map(outputs)));
        }
        Yaml::Map(document)
    }

    /// The function's resource, and the parameters its environment takes.
    fn function(
        &mut self,
        record: &FunctionRecord,
        lambda_name: &str,
        bucket_events: bool,
    ) -> (Yaml, Vec<(String, Yaml)>) {
        let function = &record.function;
        let mut parameters = Vec::new();
        let mut properties = vec![
            ("FunctionName".to_owned(), Yaml::from(lambda_name)),
            ("CodeUri".to_owned(), Yaml::from(format!("code/{lambda_name}.zip"))),
            ("Handler".to_owned(), Yaml::from(function.handler.as_deref().unwrap_or("function.handler"))),
            ("Runtime".to_owned(), Yaml::from(lambda_runtime(&function.runtime))),
            ("MemorySize".to_owned(), Yaml::from(function.memory)),
            ("Timeout".to_owned(), Yaml::from(function.timeout)),
        ];
        if lambda_name != function.name {
            self.notes.push(format!("**{}** {}.", function.name, renamed(lambda_name)));
        }
        if function.event_format.as_deref() == Some("wrapped") {
            self.notes.push(format!("**{}** {WRAPPED_EVENT}.", function.name));
        }
        let mut variables = Vec::new();
        let environment = function.environment.iter().flatten();
        for (name, value) in environment {
            if let Some(reference) = self.named(&function.name, name, value) {
                variables.push((name.clone(), reference));
            } else if self.with_values {
                variables
                    .push((name.clone(), Yaml::from(value.as_str().map_or_else(|| value.to_string(), str::to_owned))));
            } else {
                let parameter = self.parameter(&function.name, name, false);
                variables.push((name.clone(), Yaml::reference(&parameter.0)));
                parameters.push(parameter);
            }
        }
        for secret in &record.secrets {
            let parameter = self.parameter(&function.name, secret, true);
            variables.push((secret.clone(), Yaml::reference(&parameter.0)));
            parameters.push(parameter);
        }
        if !variables.is_empty() {
            properties.push(("Environment".to_owned(), Yaml::map([("Variables", Yaml::Map(variables))])));
        }
        if let Some(policies) = self.policies(record) {
            properties.push(("Policies".to_owned(), policies));
        }
        let published = aliases::published(record);
        if let Some(alias) = published {
            properties.push(("AutoPublishAlias".to_owned(), Yaml::from(alias)));
        }
        if function.min_instances > 0 {
            properties.push((
                "ProvisionedConcurrencyConfig".to_owned(),
                Yaml::map([("ProvisionedConcurrentExecutions", Yaml::from(function.min_instances))]),
            ));
            self.notes.push(format!(
                "**{}** keeps {} instance(s) warm on FF: on AWS, provisioned concurrency on its alias `{}`, billed by the hour while it is set, called or not.",
                function.name,
                function.min_instances,
                published.unwrap_or_default()
            ));
        }
        if function.max_instances != DEFAULT_MAX_INSTANCES {
            properties.push(("ReservedConcurrentExecutions".to_owned(), Yaml::from(function.max_instances)));
            self.notes.push(format!(
                "**{}** runs {} instance(s) at most on FF: on AWS, reserved concurrency, which the account's quota must leave room for (Lambda keeps 100 unreserved).",
                function.name, function.max_instances
            ));
        }
        if let Some(url) = &record.url {
            properties.push((
                "FunctionUrlConfig".to_owned(),
                url_config(url.auth_type.as_str(), url.cors.as_ref(), url.invoke_mode.as_deref()),
            ));
            if url.auth_type == "AWS_IAM" {
                self.notes.push(format!(
                    "**{}**'s URL takes FF's API keys and FF's access keys' signatures on FF: on AWS, `AWS_IAM` takes a request signed by an IAM user or role allowed `lambda:InvokeFunctionUrl`, and no API key.",
                    function.name
                ));
            }
            for domain in &record.domains {
                self.notes.push(format!(
                    "**{}**'s URL answers at `{domain}` on FF: on AWS, a CloudFront distribution in front of the function URL does, as `data/lambda.md` says.",
                    function.name
                ));
            }
        }
        if let Some(config) = record.async_config.as_ref().and_then(|config| self.async_config(config, &function.name))
        {
            properties.push(("EventInvokeConfig".to_owned(), config));
        }
        if let Some(arn) = function.dead_letter_target_arn.as_deref() {
            let (kind, target) = self.sent_to(arn, &function.name, "the calls that failed for good");
            let dead_letters = Yaml::map([("Type", Yaml::from(kind)), ("TargetArn", target)]);
            properties.push(("DeadLetterQueue".to_owned(), dead_letters));
        }
        let events = self.events(record, bucket_events);
        if !events.is_empty() {
            properties.push(("Events".to_owned(), Yaml::Map(events)));
        }
        self.notes.extend(aliases::notes(self.account, record, lambda_name));
        let resource =
            Yaml::map([("Type", Yaml::from("AWS::Serverless::Function")), ("Properties", Yaml::Map(properties))]);
        (resource, parameters)
    }

    /// A variable's or a secret's parameter, by the function's name and its own, `SendReceiptsDatabaseUrl`:
    /// its ID and its declaration.
    fn parameter(&mut self, function: &str, name: &str, secret: bool) -> (String, Yaml) {
        let id = self.ids.give(&format!("{function} {name}"), "");
        let mut properties = vec![("Type".to_owned(), Yaml::from("String"))];
        if secret {
            properties.push(("NoEcho".to_owned(), Yaml::from(true)));
            properties.push(("Description".to_owned(), Yaml::from(format!("{function}'s secret {name}"))));
        } else {
            properties.push((
                "Description".to_owned(),
                Yaml::from(format!("{function}'s variable {name}, which `ff env list {function} --show` gives")),
            ));
        }
        self.parameters.push(Parameter {
            id: id.clone(),
            function: function.to_owned(),
            name: name.to_owned(),
            secret,
        });
        (id, Yaml::Map(properties))
    }

    /// The function's `Policies`: what its keys used on FF, through SAM's templates and a policy of
    /// statements for the rest; none when they used nothing.
    fn policies(&mut self, record: &FunctionRecord) -> Option<Yaml> {
        let function = &record.function.name;
        if record.uses.is_empty() {
            self.notes.push(format!(
                "**{function}**'s keys used no bucket, queue, topic or mail of the account on FF: its role allows none."
            ));
            return None;
        }
        let role = &self.roles[function.as_str()];
        for operation in &role.unknown {
            self.notes.push(format!(
                "**{function}**'s keys used {operation}, which this export knows no IAM action of: allow it in the function's `Policies`."
            ));
        }
        for bucket in role.buckets() {
            match self.account.buckets.iter().find(|held| held.name == bucket) {
                Some(site) if site.website.is_some() => self.notes.push(format!(
                    "**{function}**'s keys used the site `{bucket}`, whose bucket on AWS `data/s3-website.md`'s stack makes: give its name, that stack's output `Bucket`, as the parameter `{}`, FF's name until then.",
                    self.bucket_names[bucket]
                )),
                Some(_) => {}
                None => self.notes.push(format!(
                    "**{function}**'s keys used the bucket `{bucket}`, which the account no longer has: its role allows it by that name all the same."
                )),
            }
        }
        let queues = role.queues().into_iter().filter(|queue| !self.queues.contains_key(queue));
        let topics = role.topics().into_iter().filter(|topic| !self.topics.contains_key(topic));
        for (kind, gone) in queues.map(|queue| ("queue", queue)).chain(topics.map(|topic| ("topic", topic))) {
            self.notes.push(format!(
                "**{function}**'s keys used the {kind} `{gone}`, which the account no longer has: its role allows it by that name all the same, in the stack's account and region."
            ));
        }
        let mut policies: Vec<Yaml> = role
            .templates
            .iter()
            .map(|template| match template {
                roles::Template::Bucket(name, bucket) => {
                    Yaml::map([(*name, Yaml::map([("BucketName", self.bucket_name(bucket))]))])
                }
                roles::Template::Queue(name, queue) => {
                    Yaml::map([(*name, Yaml::map([("QueueName", self.queue_name(queue))]))])
                }
                roles::Template::Topic(name, topic) => {
                    Yaml::map([(*name, Yaml::map([("TopicName", self.topic_name(topic))]))])
                }
            })
            .collect();
        if !role.statements.is_empty() {
            let statements = role.statements.iter().map(|(target, actions)| {
                Yaml::map([
                    ("Effect", Yaml::from("Allow")),
                    ("Action", Yaml::list(actions.iter().map(|action| Yaml::from(action.as_str())))),
                    ("Resource", self.resource(target)),
                ])
            });
            policies.push(Yaml::map([("Version", Yaml::from("2012-10-17")), ("Statement", Yaml::list(statements))]));
        }
        (!policies.is_empty()).then_some(Yaml::List(policies))
    }

    /// A variable that names one of the account's buckets, queues or topics: what the template calls it, the bucket's
    /// parameter, said in the notes, since S3's names are global, or the queue's own name, URL or ARN, or the topic's ARN.
    fn named(&mut self, function: &str, variable: &str, value: &Value) -> Option<Yaml> {
        match self.account.named_by(value)? {
            Named::Bucket(bucket) => {
                let parameter = self.bucket_names.get(bucket)?.clone();
                self.notes.push(format!(
                    "**{function}**'s variable `{variable}` is the bucket `{bucket}`'s name: the template gives it `{parameter}`, the bucket's name on S3."
                ));
                Some(Yaml::reference(&parameter))
            }
            Named::Queue(queue) => self.queues.get(queue).map(|id| Yaml::attribute(id, "QueueName")),
            Named::QueueUrl(queue) => self.queues.get(queue).map(|id| Yaml::reference(id)),
            Named::QueueArn(queue) => self.queues.get(queue).map(|id| Yaml::attribute(id, "Arn")),
            Named::TopicArn(topic) => self.topics.get(topic).map(|id| Yaml::reference(id)),
        }
    }

    /// A bucket's name on S3: its parameter's when the template has one, FF's otherwise.
    fn bucket_name(&self, bucket: &str) -> Yaml {
        self.bucket_names.get(bucket).map_or_else(|| Yaml::from(bucket), |parameter| Yaml::reference(parameter))
    }

    /// A queue's name: its attribute when the template holds it, FF's otherwise.
    fn queue_name(&self, queue: &str) -> Yaml {
        self.queues.get(queue).map_or_else(|| Yaml::from(queue), |id| Yaml::attribute(id, "QueueName"))
    }

    /// A queue's ARN: its attribute when the template holds it, else in the stack's account and region.
    fn queue_arn(&self, queue: &str) -> Yaml {
        self.queues.get(queue).map_or_else(|| named_queue_arn(queue), |id| Yaml::attribute(id, "Arn"))
    }

    /// A topic's name: its attribute when the template holds it, FF's otherwise.
    fn topic_name(&self, topic: &str) -> Yaml {
        self.topics.get(topic).map_or_else(|| Yaml::from(topic), |id| Yaml::attribute(id, "TopicName"))
    }

    /// A topic's ARN: what `!Ref` gives when the template holds it, else in the stack's account and region.
    fn topic_arn(&self, topic: &str) -> Yaml {
        self.topics.get(topic).map_or_else(
            || Yaml::sub(format!("arn:aws:sns:${{AWS::Region}}:${{AWS::AccountId}}:{topic}")),
            |id| Yaml::reference(id),
        )
    }

    /// What a statement of a role allows its actions on, as IAM names it.
    fn resource(&self, target: &Target) -> Yaml {
        match target {
            Target::Bucket(bucket) | Target::Objects(bucket) => {
                let objects = if matches!(target, Target::Objects(_)) { "/*" } else { "" };
                match self.bucket_names.get(bucket.as_str()) {
                    Some(parameter) => Yaml::sub(format!("arn:aws:s3:::${{{parameter}}}{objects}")),
                    None => Yaml::from(format!("arn:aws:s3:::{bucket}{objects}")),
                }
            }
            Target::Queue(queue) => self.queue_arn(queue),
            Target::Topic(topic) => self.topic_arn(topic),
            // `${!` is a `${` that `!Sub` leaves as it is, which an address may hold.
            Target::Identity(identity) => Yaml::sub(format!(
                "arn:aws:ses:${{AWS::Region}}:${{AWS::AccountId}}:identity/{}",
                identity.replace("${", "${!")
            )),
            Target::Function(function) => Yaml::sub(format!(
                "arn:aws:lambda:${{AWS::Region}}:${{AWS::AccountId}}:function:{}",
                self.functions.get(function.as_str()).map_or(function.as_str(), |(_, lambda_name)| lambda_name)
            )),
            Target::Account => Yaml::from("*"),
        }
    }

    fn async_config(&mut self, config: &AsyncConfig, function: &str) -> Option<Yaml> {
        let mut properties = Vec::new();
        if let Some(retries) = config.maximum_retry_attempts {
            properties.push(("MaximumRetryAttempts".to_owned(), Yaml::from(retries)));
        }
        if let Some(age) = config.maximum_event_age_in_seconds {
            properties.push(("MaximumEventAgeInSeconds".to_owned(), Yaml::from(age)));
        }
        let mut destinations = Vec::new();
        for (field, destination) in
            [("OnSuccess", &config.destination_config.on_success), ("OnFailure", &config.destination_config.on_failure)]
        {
            if let Some(arn) = destination.destination.as_deref() {
                let (kind, target) = self.sent_to(arn, function, "its calls' records");
                let destination = Yaml::map([("Type", Yaml::from(kind)), ("Destination", target)]);
                destinations.push((field.to_owned(), destination));
            }
        }
        if !destinations.is_empty() {
            properties.push(("DestinationConfig".to_owned(), Yaml::Map(destinations)));
        }
        (!properties.is_empty()).then_some(Yaml::Map(properties))
    }

    /// Where a function sends its calls' records or its dead letters, by its type and ARN: a queue or a topic of the
    /// template by its attribute, a function by its ARN, written from its name, so that two functions naming each other
    /// make no cycle; said in the notes when the template doesn't hold it.
    fn sent_to(&mut self, arn: &str, function: &str, what: &str) -> (&'static str, Yaml) {
        let name = name_in_arn(arn);
        let (kind, is_held, service, target) = match arn.split(':').nth(2) {
            Some("sqs") => ("queue", self.queues.contains_key(name), "SQS", self.queue_arn(name)),
            Some("sns") => ("topic", self.topics.contains_key(name), "SNS", self.topic_arn(name)),
            _ => {
                let held = self.functions.get(name);
                let lambda_name = held.map_or(name, |(_, lambda_name)| lambda_name);
                let arn = format!("arn:aws:lambda:${{AWS::Region}}:${{AWS::AccountId}}:function:{lambda_name}");
                ("function", held.is_some(), "Lambda", Yaml::sub(arn))
            }
        };
        if !is_held {
            self.notes.push(format!(
                "**{function}** sends {what} to the {kind} `{name}`, which this export doesn't hold: it must be in the same AWS account and region."
            ));
        }
        (service, target)
    }

    /// The function's events: its schedules, the queues it reads, and the topics' and the buckets' that call it.
    fn events(&mut self, record: &FunctionRecord, bucket_events: bool) -> Vec<(String, Yaml)> {
        let mut ids = LogicalIds::default();
        let mut events = Vec::new();
        for schedule in &record.schedules {
            let mut properties = vec![("Schedule".to_owned(), Yaml::from(schedule.expression.as_str()))];
            if let Some(description) = schedule.description.as_deref().filter(|text| !text.is_empty()) {
                properties.push(("Description".to_owned(), Yaml::from(description)));
            }
            if !schedule.input.is_null() {
                properties.push(("Input".to_owned(), Yaml::from(schedule.input.to_string())));
            }
            let state = if schedule.enabled { Yaml::reference(SCHEDULES_STATE) } else { Yaml::from("DISABLED") };
            properties.push(("State".to_owned(), state));
            events.push((
                ids.give(&schedule.name, ""),
                Yaml::map([("Type", Yaml::from("Schedule")), ("Properties", Yaml::Map(properties))]),
            ));
        }
        for mapping in &record.event_sources {
            let name = name_in_arn(&mapping.event_source_arn);
            let mut properties = vec![
                ("Queue".to_owned(), self.queue_arn(name)),
                ("BatchSize".to_owned(), Yaml::from(mapping.batch_size)),
            ];
            if mapping.maximum_batching_window_in_seconds > 0 {
                properties.push((
                    "MaximumBatchingWindowInSeconds".to_owned(),
                    Yaml::from(mapping.maximum_batching_window_in_seconds),
                ));
            }
            if !mapping.function_response_types.is_empty() {
                properties.push((
                    "FunctionResponseTypes".to_owned(),
                    Yaml::list(mapping.function_response_types.iter().map(|kind| Yaml::from(kind.as_str()))),
                ));
            }
            if let Some(scaling) = &mapping.scaling_config {
                properties.push((
                    "ScalingConfig".to_owned(),
                    Yaml::map([("MaximumConcurrency", Yaml::from(scaling.maximum_concurrency))]),
                ));
            }
            let filters: Vec<Yaml> =
                mapping.patterns().map(|pattern| Yaml::map([("Pattern", Yaml::from(pattern))])).collect();
            if !filters.is_empty() {
                properties.push(("FilterCriteria".to_owned(), Yaml::map([("Filters", Yaml::list(filters))])));
            }
            if matches!(mapping.state.as_str(), "Disabled" | "Disabling") {
                properties.push(("Enabled".to_owned(), Yaml::from(false)));
            }
            events.push((
                ids.give(name, "Queue"),
                Yaml::map([("Type", Yaml::from("SQS")), ("Properties", Yaml::Map(properties))]),
            ));
        }
        for topic in &self.account.topics {
            for subscription in self.account.delivered(topic).filter(|subscription| subscription.protocol == "lambda") {
                if name_in_arn(&subscription.endpoint) != record.function.name {
                    continue;
                }
                let Some(mut properties) = self.subscription(subscription) else { continue };
                properties.insert(0, ("Topic".to_owned(), self.topic_arn(&topic.topic.name)));
                events.push((
                    ids.give(&topic.topic.name, "Topic"),
                    Yaml::map([("Type", Yaml::from("SNS")), ("Properties", Yaml::Map(properties))]),
                ));
            }
        }
        if bucket_events {
            for bucket in &self.account.buckets {
                let Some(bucket_id) = self.buckets.get(bucket.name.as_str()) else { continue };
                for notification in &bucket.notifications.lambda_function_configurations {
                    if notification.lambda_function_arn.as_deref().map(name_in_arn)
                        != Some(record.function.name.as_str())
                    {
                        continue;
                    }
                    let mut properties = vec![
                        ("Bucket".to_owned(), Yaml::reference(bucket_id)),
                        (
                            "Events".to_owned(),
                            Yaml::list(notification.events.iter().map(|event| Yaml::from(event.as_str()))),
                        ),
                    ];
                    if let Some(filter) = key_filter(notification) {
                        properties.push(("Filter".to_owned(), filter));
                    }
                    let id = format!("{} {}", bucket.name, notification.id.as_deref().unwrap_or("events"));
                    events.push((
                        ids.give(&id, ""),
                        Yaml::map([("Type", Yaml::from("S3")), ("Properties", Yaml::Map(properties))]),
                    ));
                }
            }
        }
        events
    }

    /// The queues' visibility timeouts raised to their readers', said in the notes.
    fn visibility_needed(&mut self) -> BTreeMap<&'a str, u64> {
        let account = self.account;
        let needed = account.raised_visibility();
        for (name, timeout) in &needed {
            let queue = account.queue_named(name).expect("a queue of the account");
            self.notes.push(format!(
                "The queue **{name}** hides a message it gives for {} s on FF, less than its readers' timeout: {timeout} s in the template, as AWS refuses a mapping to a function with a longer timeout than its queue's.",
                queue.visibility_timeout
            ));
        }
        needed
    }

    fn queue(&self, queue: &Queue, visibility: Option<u64>) -> Yaml {
        let mut properties = vec![
            ("QueueName".to_owned(), Yaml::from(queue.name.as_str())),
            ("VisibilityTimeout".to_owned(), Yaml::from(visibility.unwrap_or(queue.visibility_timeout))),
            ("MessageRetentionPeriod".to_owned(), Yaml::from(queue.message_retention_period)),
            ("DelaySeconds".to_owned(), Yaml::from(queue.delay_seconds)),
            ("MaximumMessageSize".to_owned(), Yaml::from(queue.maximum_message_size)),
            ("ReceiveMessageWaitTimeSeconds".to_owned(), Yaml::from(queue.receive_message_wait_time_seconds)),
        ];
        if let Some(fifo) = queue.fifo() {
            properties.extend([
                ("FifoQueue".to_owned(), Yaml::from(true)),
                ("ContentBasedDeduplication".to_owned(), Yaml::from(fifo.content_based_deduplication)),
                ("DeduplicationScope".to_owned(), Yaml::from(fifo.deduplication_scope)),
                ("FifoThroughputLimit".to_owned(), Yaml::from(fifo.throughput_limit)),
            ]);
        }
        if let Some(policy) = &queue.redrive_policy {
            properties.push((
                "RedrivePolicy".to_owned(),
                Yaml::map([
                    ("deadLetterTargetArn", self.queue_arn(name_in_arn(&policy.dead_letter_target_arn))),
                    ("maxReceiveCount", Yaml::from(policy.max_receive_count)),
                ]),
            ));
        }
        if let Some((permission, queues)) = queue.redrive_allowed() {
            let mut policy = vec![("redrivePermission", Yaml::from(permission))];
            if !queues.is_empty() {
                // By their names, not `!GetAtt`: each of them names this queue already, and CloudFormation refuses a circle.
                policy.push(("sourceQueueArns", Yaml::list(queues.into_iter().map(named_queue_arn))));
            }
            properties.push(("RedriveAllowPolicy".to_owned(), Yaml::map(policy)));
        }
        Yaml::map([("Type", Yaml::from("AWS::SQS::Queue")), ("Properties", Yaml::Map(properties))])
    }

    /// A topic, and in the notes what the template can't say of it.
    fn topic(&mut self, record: &TopicRecord) -> Yaml {
        let topic = &record.topic;
        let mut properties = vec![("TopicName".to_owned(), Yaml::from(topic.name.as_str()))];
        if !topic.display_name.is_empty() {
            properties.push(("DisplayName".to_owned(), Yaml::from(topic.display_name.as_str())));
        }
        if topic.fifo_topic {
            properties.extend([
                ("FifoTopic".to_owned(), Yaml::from(true)),
                ("ContentBasedDeduplication".to_owned(), Yaml::from(topic.content_based_deduplication)),
                ("FifoThroughputScope".to_owned(), Yaml::from(topic.fifo_throughput_scope.as_str())),
            ]);
        }
        properties.push(("SignatureVersion".to_owned(), Yaml::from(topic.signature_version.as_str())));
        // SNS's own default otherwise, which goes unsaid: the SAM CLI's linter doesn't know the property yet.
        if topic.maximum_message_size != u64::from(DEFAULT_MESSAGE_BYTES) {
            properties.push(("MaximumMessageSize".to_owned(), Yaml::from(topic.maximum_message_size)));
            self.notes.push(format!(
                "The topic **{}** takes messages of up to {} bytes, its `MaximumMessageSize`, which CloudFormation has and the linter in the SAM CLI 1.169.0 doesn't: where `sam validate --lint` finds that property alone, `sam deploy` takes the template.",
                topic.name, topic.maximum_message_size
            ));
        }
        if let Some(policy) = &topic.delivery_policy {
            self.notes.push(format!(
                "The topic **{}** says how addresses are delivered to, which CloudFormation's topics don't take: on AWS, `aws sns set-topic-attributes --topic-arn <its ARN> --attribute-name DeliveryPolicy --attribute-value {}`; Terraform's files give it.",
                topic.name,
                shell_json(policy)
            ));
        }
        self.subscription_notes(record);
        Yaml::map([("Type", Yaml::from("AWS::SNS::Topic")), ("Properties", Yaml::Map(properties))])
    }

    /// The topic's subscriptions of its queues and its addresses: SAM's `SNS` events give the functions'.
    fn subscriptions(&mut self, record: &TopicRecord) -> Vec<(String, Yaml)> {
        let account = self.account;
        let mut resources = Vec::new();
        for subscription in account.delivered(record).filter(|subscription| subscription.protocol != "lambda") {
            let Some(rest) = self.subscription(subscription) else { continue };
            let (to, endpoint) = match subscription.protocol.as_str() {
                "sqs" => (name_in_arn(&subscription.endpoint), self.queue_arn(name_in_arn(&subscription.endpoint))),
                _ => (host_of(&subscription.endpoint), Yaml::from(subscription.endpoint.as_str())),
            };
            let mut properties = vec![
                ("TopicArn".to_owned(), self.topic_arn(&record.topic.name)),
                ("Protocol".to_owned(), Yaml::from(subscription.protocol.as_str())),
                ("Endpoint".to_owned(), endpoint),
            ];
            properties.extend(rest);
            resources.push((
                self.ids.give(&format!("{} to {to}", record.topic.name), "Subscription"),
                Yaml::map([("Type", Yaml::from("AWS::SNS::Subscription")), ("Properties", Yaml::Map(properties))]),
            ));
        }
        resources
    }

    /// What a subscription says of the messages it gets, as a subscription's resource and SAM's event both take it; none
    /// when its filter holds a null, which no template may hold.
    fn subscription(&self, subscription: &Subscription) -> Option<Vec<(String, Yaml)>> {
        let mut properties = Vec::new();
        if let Some(policy) = &subscription.filter_policy {
            if holds_null(policy) {
                return None;
            }
            properties.push(("FilterPolicy".to_owned(), Yaml::json(policy)?));
            properties.push(("FilterPolicyScope".to_owned(), Yaml::from(subscription.filter_policy_scope.as_str())));
        }
        if subscription.raw_message_delivery {
            properties.push(("RawMessageDelivery".to_owned(), Yaml::from(true)));
        }
        if let Some(policy) = subscription.delivery_policy.as_ref().and_then(Yaml::json) {
            properties.push(("DeliveryPolicy".to_owned(), policy));
        }
        if let Some(queue) = &subscription.dead_letter_queue_arn {
            let policy = Yaml::map([("deadLetterTargetArn", self.queue_arn(name_in_arn(queue)))]);
            properties.push(("RedrivePolicy".to_owned(), policy));
        }
        Some(properties)
    }

    /// What of a topic's subscriptions the files leave out, or what their addresses have to do.
    fn subscription_notes(&mut self, record: &TopicRecord) {
        let (account, topic) = (self.account, &record.topic.name);
        for subscription in &record.subscriptions {
            let (protocol, endpoint) = (subscription.protocol.as_str(), subscription.endpoint.as_str());
            let (kind, name) = match protocol {
                "sqs" => ("The queue ", name_in_arn(endpoint)),
                "lambda" => ("The function ", qualified_name_in_arn(endpoint)),
                _ => ("", endpoint),
            };
            let note = if subscription.status != "confirmed" {
                format!(
                    "never confirmed that it takes the messages of the topic **{topic}** on FF: the files leave it out"
                )
            } else if !account.holds(subscription) {
                format!(
                    "gets the messages of the topic **{topic}** on FF, and this export doesn't hold it: subscribe it on AWS once it is there, `aws sns subscribe --topic-arn <its ARN> --protocol {protocol} --notification-endpoint <its ARN>`"
                )
            } else if subscription.filter_policy.as_ref().is_some_and(holds_null) {
                let policy = subscription.filter_policy.as_ref().map(shell_json).unwrap_or_default();
                format!(
                    "gets the messages of the topic **{topic}** that its filter wants, which has a null, and CloudFormation takes none: the template leaves the subscription out, Terraform's files have it, and `aws sns subscribe` takes it with `FilterPolicy` {policy}"
                )
            } else if protocol == "https" {
                format!(
                    "gets the messages of the topic **{topic}**: it confirms AWS's subscription as it confirmed FF's, within two days of the deploy, and checks a signature by a certificate at AWS's own address, as `data/sns.md` says"
                )
            } else {
                continue;
            };
            self.notes.push(format!("{kind}`{name}` {note}."));
        }
    }

    /// A bucket, its name a parameter, with its events to queues and topics: SAM's `S3` events give the functions'.
    fn bucket(&self, bucket: &BucketRecord, bucket_events: bool) -> Yaml {
        let mut properties = vec![("BucketName".to_owned(), Yaml::reference(&self.bucket_names[bucket.name.as_str()]))];
        let mut depends_on: Vec<Yaml> = Vec::new();
        let mut configurations = Vec::new();
        let Notifications { queue_configurations, topic_configurations, .. } = &bucket.notifications;
        let to_queues = |notification: &Notification| {
            let name = notification.queue_arn.as_deref().map(name_in_arn)?;
            Some((Yaml::attribute(self.queues.get(name)?, "Arn"), self.queue_policies.get(name)?))
        };
        let to_topics = |notification: &Notification| {
            let name = notification.topic_arn.as_deref().map(name_in_arn)?;
            Some((Yaml::reference(self.topics.get(name)?), self.topic_policies.get(name)?))
        };
        type To<'b> = &'b dyn Fn(&Notification) -> Option<(Yaml, &'b String)>;
        let kinds: [(&str, &str, &[Notification], To); 2] = [
            ("QueueConfigurations", "Queue", queue_configurations, &to_queues),
            ("TopicConfigurations", "Topic", topic_configurations, &to_topics),
        ];
        for (property, field, notifications, to) in kinds.into_iter().filter(|_| bucket_events) {
            let mut of_kind = Vec::new();
            for notification in notifications {
                let Some((target, policy)) = to(notification) else { continue };
                if !depends_on.contains(&Yaml::from(policy.as_str())) {
                    depends_on.push(Yaml::from(policy.as_str()));
                }
                // CloudFormation takes one event a configuration, where S3's API takes a list.
                for event in &notification.events {
                    let mut configuration =
                        vec![("Event".to_owned(), Yaml::from(event.as_str())), (field.to_owned(), target.clone())];
                    if let Some(filter) = key_filter(notification) {
                        configuration.push(("Filter".to_owned(), filter));
                    }
                    of_kind.push(Yaml::Map(configuration));
                }
            }
            if !of_kind.is_empty() {
                configurations.push((property.to_owned(), Yaml::List(of_kind)));
            }
        }
        if !configurations.is_empty() {
            properties.push(("NotificationConfiguration".to_owned(), Yaml::Map(configurations)));
        }
        let mut resource = vec![("Type".to_owned(), Yaml::from("AWS::S3::Bucket"))];
        if !depends_on.is_empty() {
            resource.push(("DependsOn".to_owned(), Yaml::List(depends_on)));
        }
        resource.push(("Properties".to_owned(), Yaml::Map(properties)));
        Yaml::Map(resource)
    }

    /// For each queue and each topic that holds no policy of its own, the policy that lets what sends to it do so, and
    /// nothing else: the buckets, in the stack's account, once they send their events, and the topics.
    fn senders_policies(&self, bucket_events: bool) -> Vec<(String, Yaml)> {
        let sends = |bucket: &str| bucket_events && self.buckets.contains_key(bucket);
        let queues = self.account.queue_senders(sends).into_iter().filter_map(|(name, senders)| {
            let (id, policy) = (self.queues.get(name)?, self.queue_policies.get(name)?);
            let document = self.senders_policy(&senders, "sqs:SendMessage", &Yaml::attribute(id, "Arn"));
            self.account.queue_named(name)?.policy.is_none().then(|| (policy.clone(), queue_policy(id, document)))
        });
        let topics = self.account.topic_senders(sends).into_iter().filter_map(|(name, senders)| {
            let (id, policy) = (self.topics.get(name)?, self.topic_policies.get(name)?);
            let document = self.senders_policy(&senders, "sns:Publish", &Yaml::reference(id));
            let holds_none =
                self.account.topics.iter().any(|held| held.topic.name == name && held.topic.policy.is_none());
            holds_none.then(|| (policy.clone(), topic_policy(id, document)))
        });
        queues.chain(topics).collect()
    }

    /// A policy that lets these buckets and topics do this on a queue or a topic. A topic's ARN says its account, where
    /// a bucket's doesn't.
    fn senders_policy(&self, senders: &Senders, action: &str, resource: &Yaml) -> Yaml {
        let statement = |service: &str, sources: Vec<Yaml>, account: bool| {
            let mut condition = vec![("ArnLike", Yaml::map([("aws:SourceArn", Yaml::List(sources))]))];
            if account {
                let account = Yaml::map([("aws:SourceAccount", Yaml::reference("AWS::AccountId"))]);
                condition.push(("StringEquals", account));
            }
            Yaml::map([
                ("Effect", Yaml::from("Allow")),
                ("Principal", Yaml::map([("Service", Yaml::from(service))])),
                ("Action", Yaml::from(action)),
                ("Resource", resource.clone()),
                ("Condition", Yaml::map(condition)),
            ])
        };
        let bucket = |bucket: &&str| Yaml::sub(format!("arn:aws:s3:::${{{}}}", self.bucket_names[bucket]));
        let buckets: Vec<Yaml> = senders.buckets.iter().map(bucket).collect();
        let topics: Vec<Yaml> = senders.topics.iter().map(|topic| self.topic_arn(topic)).collect();
        let statements = [("s3.amazonaws.com", buckets, true), ("sns.amazonaws.com", topics, false)]
            .into_iter()
            .filter(|(_, sources, _)| !sources.is_empty())
            .map(|(service, sources, account)| statement(service, sources, account));
        Yaml::map([("Version", Yaml::from("2012-10-17")), ("Statement", Yaml::list(statements))])
    }

    /// The policies the queues and the topics hold, which FF keeps without effect and AWS applies.
    fn held_policies(&self) -> Vec<(String, Yaml)> {
        let to = OnAws {
            region: "${AWS::Region}",
            account: "${AWS::AccountId}",
            bucket: &|bucket| self.bucket_names.get(bucket).map(|parameter| format!("${{{parameter}}}")),
            literal: |text| text.replace("${", "${!"),
        };
        let named = |named: Resource| match named {
            Resource::Queue(queue) => self.queue_arn(queue),
            Resource::Topic(topic) => self.topic_arn(topic),
        };
        let moved = |holder: &str, policy: &Value| {
            let text = |text: &str| self.account.policy_text(holder, text, &to, named, |text| Yaml::sub(text));
            Yaml::json_with(policy, &text)
        };
        let queues = self.account.queues.iter().filter_map(|queue| {
            let (id, policy) = (self.queues.get(queue.name.as_str())?, self.queue_policies.get(queue.name.as_str())?);
            Some((policy.clone(), queue_policy(id, moved(&queue.arn, queue.policy.as_ref()?)?)))
        });
        let topics = self.account.topics.iter().filter_map(|TopicRecord { topic, .. }| {
            let (id, policy) = (self.topics.get(topic.name.as_str())?, self.topic_policies.get(topic.name.as_str())?);
            Some((policy.clone(), topic_policy(id, moved(&topic.arn, topic.policy.as_ref()?)?)))
        });
        queues.chain(topics).collect()
    }

    /// The queues and the topics that hold a policy and that a bucket or a topic sends to: AWS wants that policy to let it.
    fn policy_notes(&mut self) {
        let held = |bucket: &str| self.buckets.contains_key(bucket);
        let holds = |name: &str| self.account.queue_named(name).is_some_and(|queue| queue.policy.is_some());
        let queues = self.account.queue_senders(held).into_iter().filter(|(name, _)| holds(name));
        let holds =
            |name: &str| self.account.topics.iter().any(|held| held.topic.name == name && held.topic.policy.is_some());
        let topics = self.account.topic_senders(held).into_iter().filter(|(name, _)| holds(name));
        let bold = |names: &[&str]| names.iter().map(|name| format!("**{name}**")).collect::<Vec<_>>().join(" and ");
        let mut notes = Vec::new();
        for (kind, (name, Senders { buckets, topics })) in
            queues.map(|queue| ("queue", queue)).chain(topics.map(|topic| ("topic", topic)))
        {
            let keeps =
                format!("The {kind} **{name}** keeps the policy it has on FF, which applies none: check that it lets");
            if !buckets.is_empty() {
                notes.push(format!(
                    "{keeps} S3 send the events of {}, as AWS refuses a bucket's events to a {kind} that doesn't.",
                    bold(&buckets)
                ));
            }
            if !topics.is_empty() {
                notes.push(format!(
                    "{keeps} SNS send the messages of {}, as AWS drops a topic's messages to a {kind} that doesn't.",
                    bold(&topics)
                ));
            }
        }
        self.notes.extend(notes);
    }

    /// The sites, which `data/s3-website.md`'s own template serves through CloudFront, as FF serves
    /// them over HTTPS, rather than this one.
    fn site_notes(&mut self) {
        for bucket in self.account.buckets.iter().filter(|bucket| bucket.website.is_some()) {
            self.notes.push(format!(
                "The bucket **{}** is a site: `data/s3-website.md` serves it through CloudFront, with a template of its own, rather than this one.",
                bucket.name
            ));
            if !bucket.notifications.lambda_function_configurations.is_empty()
                || !bucket.notifications.queue_configurations.is_empty()
                || !bucket.notifications.topic_configurations.is_empty()
            {
                self.notes.push(format!(
                    "The site **{}** sends its events to functions, queues or topics: give the bucket the site's template makes the same notifications.",
                    bucket.name
                ));
            }
        }
    }
}

/// A policy's logical ID for each of these queues or topics, each named once or more.
fn policy_ids<'a>(names: impl Iterator<Item = &'a str>, kind: &str, ids: &mut LogicalIds) -> HashMap<&'a str, String> {
    let mut given: HashMap<&str, String> = HashMap::new();
    for name in names {
        given.entry(name).or_insert_with(|| ids.give(name, kind));
    }
    given
}

/// The host of an address, for a name of the files: the rest of it may hold what its owner keeps to themselves.
pub fn host_of(address: &str) -> &str {
    let rest = address.split_once("://").map_or(address, |(_, rest)| rest);
    rest.split(['/', '?', '#', ':']).next().unwrap_or(rest)
}

/// Whether a JSON value holds a null, which CloudFormation takes nowhere in a template.
fn holds_null(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::Array(items) => items.iter().any(holds_null),
        Value::Object(entries) => entries.values().any(holds_null),
        _ => false,
    }
}

/// A JSON value as one word of a shell's command.
fn shell_json(value: &Value) -> String {
    format!("'{}'", value.to_string().replace('\'', r"'\''"))
}

/// A function URL's configuration: who may call it, its CORS in Lambda's names, its mode when it streams.
fn url_config(auth_type: &str, cors: Option<&Value>, invoke_mode: Option<&str>) -> Yaml {
    let mut properties = vec![("AuthType".to_owned(), Yaml::from(auth_type))];
    if let Some(Value::Object(cors)) = cors {
        let fields: Vec<(String, Yaml)> = cors
            .iter()
            .filter_map(|(name, value)| {
                let mut chars = name.chars();
                let field: String =
                    chars.next().map(|first| first.to_ascii_uppercase()).into_iter().chain(chars).collect();
                Yaml::json(value).map(|value| (field, value))
            })
            .collect();
        if !fields.is_empty() {
            properties.push(("Cors".to_owned(), Yaml::Map(fields)));
        }
    }
    if let Some(mode) = invoke_mode.filter(|mode| *mode != "BUFFERED") {
        properties.push(("InvokeMode".to_owned(), Yaml::from(mode)));
    }
    Yaml::Map(properties)
}

/// A queue's ARN in the stack's region and account, by its name.
fn named_queue_arn(queue: &str) -> Yaml {
    Yaml::sub(format!("arn:aws:sqs:${{AWS::Region}}:${{AWS::AccountId}}:{queue}"))
}

/// A queue's policy, by the queue's ID in the template.
fn queue_policy(queue: &str, document: Yaml) -> Yaml {
    let properties = Yaml::map([("Queues", Yaml::list([Yaml::reference(queue)])), ("PolicyDocument", document)]);
    Yaml::map([("Type", Yaml::from("AWS::SQS::QueuePolicy")), ("Properties", properties)])
}

/// A topic's policy, by the topic's ID in the template.
fn topic_policy(topic: &str, document: Yaml) -> Yaml {
    let properties = Yaml::map([("Topics", Yaml::list([Yaml::reference(topic)])), ("PolicyDocument", document)]);
    Yaml::map([("Type", Yaml::from("AWS::SNS::TopicPolicy")), ("Properties", properties)])
}

/// A notification's filter, as CloudFormation names it: `S3Key`'s rules.
fn key_filter(notification: &Notification) -> Option<Yaml> {
    let rules = &notification.filter.as_ref()?.key.filter_rules;
    (!rules.is_empty()).then(|| {
        Yaml::map([(
            "S3Key",
            Yaml::map([(
                "Rules",
                Yaml::list(rules.iter().map(|rule| {
                    Yaml::map([("Name", Yaml::from(rule.name.as_str())), ("Value", Yaml::from(rule.value.as_str()))])
                })),
            )]),
        )])
    })
}

#[cfg(test)]
mod tests {
    use super::super::fixtures::{
        add_fifo, allow_orders_alone, hold_a_policy, hold_a_topics_policy, keep_dead_letters, shop,
    };
    use super::*;

    const HEADER: &str = "# ff export wrote this on 2026-10-31 from FF's account 123456789012.\n";

    #[test]
    fn the_template_declares_the_functions_queues_topics_and_buckets_as_aws_takes_them() {
        let template = template(&shop(), false, HEADER);

        // `sam validate --lint` takes it as it is (the SAM CLI 1.169.0, cfn-lint inside).
        assert_eq!(template.text, include_str!("testdata/shop-template.yaml"));
        let functions: Vec<(&str, &str, &str)> = template
            .functions
            .iter()
            .map(|function| (function.name.as_str(), function.lambda_name.as_str(), function.code.as_str()))
            .collect();
        assert_eq!(
            functions,
            [
                ("make-thumbnail", "make-thumbnail", "code/make-thumbnail.zip"),
                ("report.v1", "report_v1", "code/report_v1.zip"),
                ("send-receipts", "send-receipts", "code/send-receipts.zip"),
            ]
        );
    }

    #[test]
    fn what_the_template_changes_or_leaves_is_said_once_each() {
        let notes = template(&shop(), false, HEADER).notes;

        assert_eq!(
            notes
                .iter()
                .map(|note| note.split_once(": ").map_or(note.as_str(), |(start, _)| start))
                .collect::<Vec<_>>(),
            [
                "**make-thumbnail** keeps 1 instance(s) warm on FF",
                "**make-thumbnail** runs 10 instance(s) at most on FF",
                "**make-thumbnail**'s alias `beta` names version 2, 10% of its calls to version 3 on FF, whose code the export hasn't",
                "The bucket `photos`'s notification `thumbnails` calls **make-thumbnail** through the alias `beta` on FF",
                "**report.v1** is `report_v1` on Lambda, whose rule for names it is outside of",
                "**report.v1** gets FF's original event, its input in `event.body`",
                "**report.v1**'s keys used no bucket, queue, topic or mail of the account on FF",
                "**send-receipts**'s keys used the bucket `archive`, which the account no longer has",
                "**send-receipts**'s keys used the site `www`, whose bucket on AWS `data/s3-website.md`'s stack makes",
                "**send-receipts**'s keys used the queue `invoices`, which the account no longer has",
                "**send-receipts**'s URL takes FF's API keys and FF's access keys' signatures on FF",
                "**send-receipts**'s URL answers at `api.shop.tn` on FF",
                "**send-receipts** sends its calls' records to the function `audit`, which this export doesn't hold",
                "**send-receipts**'s alias `live` names `$LATEST` on FF",
                "**send-receipts**'s alias `next` names `$LATEST` on FF too, where the files publish `live`",
                "**send-receipts**'s alias `stable` names version 4 on FF, whose code the export hasn't",
                "**send-receipts**'s alias `stable` has a URL of its own on FF, `https://stable.fn.ff.tn/`",
                "**send-receipts**'s schedule `weekly` runs the alias `stable` on FF",
                "**send-receipts** reads the queue `orders` through version 4 on FF",
                "**send-receipts** sends the record of each call that doesn't wait and succeeds to `audit:live` on FF",
                "The queue **orders** hides a message it gives for 30 s on FF, less than its readers' timeout",
                "`https://partner.tn/hooks/orders?shop=7` gets the messages of the topic **orders-placed**",
                "`https://old.partner.tn/hooks` never confirmed that it takes the messages of the topic **orders-placed** on FF",
                "The bucket **www** is a site",
            ]
        );
    }

    #[test]
    fn a_first_deploy_leaves_the_buckets_events_out_and_values_go_in_when_asked() {
        let account = shop();
        let template = template(&account, true, HEADER);

        let before_copy = template.before_copy.expect("the buckets have events");
        for gone in
            ["Type: S3\n", "QueueConfigurations", "TopicConfigurations", "s3.amazonaws.com", "TopicPolicy", "DependsOn"]
        {
            assert!(template.text.contains(gone) && !before_copy.contains(gone), "{gone} in the template alone");
        }
        assert!(before_copy.contains(
            "  PhotosBucket:\n    Type: AWS::S3::Bucket\n    Properties:\n      BucketName: !Ref PhotosBucketName\n"
        ));
        // The topic reaches its queues from the first deploy: what publishes moves before the buckets' files are all there.
        assert_eq!(before_copy.matches("Service: sns.amazonaws.com").count(), 2);
        // The variable's value in the template, the secret still a parameter.
        assert!(
            template.text.contains("          LOG_LEVEL: info\n          ORDERS_TOPIC_ARN: !Ref OrdersPlacedTopic\n          DATABASE_URL: !Ref SendReceiptsDatabaseUrl\n")
        );
        assert!(!template.text.contains("SendReceiptsLogLevel"));
        let ids: Vec<&str> = template.parameters.iter().map(|parameter| parameter.id.as_str()).collect();
        assert_eq!(ids, ["SendReceiptsDatabaseUrl"]);

        let mut quiet = shop();
        quiet.buckets.retain(|bucket| bucket.website.is_some());
        assert!(super::template(&quiet, false, HEADER).before_copy.is_none(), "no bucket with events, one template");
    }

    #[test]
    fn a_queues_own_policy_goes_with_it_in_the_stacks_region_account_and_buckets_and_lets_out_the_one_worked_out() {
        let mut account = shop();
        hold_a_policy(&mut account);
        let template = template(&account, false, HEADER);

        let policy = "  OrdersQueuePolicy:
    Type: AWS::SQS::QueuePolicy
    Properties:
      Queues:
        - !Ref OrdersQueue
      PolicyDocument:
        Statement:
          - Action: sqs:SendMessage
            Condition:
              ArnLike:
                aws:SourceArn: !Sub 'arn:aws:s3:::${PhotosBucketName}'
              StringEquals:
                aws:SourceAccount: !Sub '${AWS::AccountId}'
            Effect: Allow
            Principal: '*'
            Resource: !GetAtt OrdersQueue.Arn
          - Action: sqs:*
            Effect: Deny
            Principal:
              AWS:
                - !Sub 'arn:aws:iam::${AWS::AccountId}:user/${!aws:username}'
                - arn:aws:iam::210987654321:root
            Resource: !Sub 'arn:aws:sqs:${AWS::Region}:${AWS::AccountId}:gone'
        Version: '2012-10-17'
";
        assert!(template.text.contains(policy), "{}", template.text);
        // The dead-letter queue, which holds none, has the one that lets the topic send to it.
        assert_eq!(template.text.matches("AWS::SQS::QueuePolicy").count(), 2);
        // The policy is the queue's, not its bucket's events': a first deploy, without them, gives it too.
        assert!(template.before_copy.expect("the buckets have events").contains(policy));
        assert!(
            template.notes.iter().any(|note| note.starts_with("The queue **orders** keeps the policy it has on FF"))
        );
        assert!(
            template.notes.iter().any(|note| note.contains(
                "check that it lets SNS send the messages of **orders-placed**, as AWS drops a topic's messages to a queue that doesn't"
            )),
            "{:#?}",
            template.notes
        );
    }

    #[test]
    fn a_topics_own_policy_goes_with_it_and_what_a_template_cant_say_of_it_is_said_with_the_command_that_does() {
        let mut account = shop();
        hold_a_topics_policy(&mut account);
        account.topics[0].topic.maximum_message_size = 1_048_576;
        let template = template(&account, false, HEADER);

        let policy = "  OrdersPlacedTopicPolicy:
    Type: AWS::SNS::TopicPolicy
    Properties:
      Topics:
        - !Ref OrdersPlacedTopic
      PolicyDocument:
        Statement:
          - Action: sns:Publish
            Condition:
              ArnEquals:
                aws:SourceArn: !GetAtt OrdersQueue.Arn
            Effect: Allow
            Principal:
              AWS: !Sub 'arn:aws:iam::${AWS::AccountId}:root'
            Resource: !Ref OrdersPlacedTopic
";
        assert!(template.text.contains(policy), "{}", template.text);
        assert_eq!(template.text.matches("AWS::SNS::TopicPolicy").count(), 1);
        assert!(
            template.text.contains("      SignatureVersion: '1'\n      MaximumMessageSize: 1048576\n"),
            "{}",
            template.text
        );
        for said in [
            "The topic **orders-placed** takes messages of up to 1048576 bytes, its `MaximumMessageSize`, which CloudFormation has and the linter in the SAM CLI 1.169.0 doesn't: where `sam validate --lint` finds that property alone, `sam deploy` takes the template.",
            "The topic **orders-placed** says how addresses are delivered to, which CloudFormation's topics don't take: on AWS, `aws sns set-topic-attributes --topic-arn <its ARN> --attribute-name DeliveryPolicy --attribute-value '{\"http\":{\"defaultHealthyRetryPolicy\":{\"numRetries\":7}}}'`; Terraform's files give it.",
            "The function `send-receipts:live` gets the messages of the topic **orders-placed** that its filter wants, which has a null, and CloudFormation takes none: the template leaves the subscription out, Terraform's files have it, and `aws sns subscribe` takes it with `FilterPolicy` '{\"order\":{\"voucher\":[null]}}'.",
            "The topic **orders-placed** keeps the policy it has on FF, which applies none: check that it lets S3 send the events of **photos**, as AWS refuses a bucket's events to a topic that doesn't.",
        ] {
            assert!(template.notes.iter().any(|note| note == said), "{said} in {:#?}", template.notes);
        }
        // A filter without its null would want other messages: the event goes, rather than that.
        assert!(!template.text.contains("Type: SNS\n"), "{}", template.text);
    }

    #[test]
    fn a_subscription_of_what_the_export_doesnt_hold_is_left_out_and_said() {
        let mut account = shop();
        account.queues.retain(|queue| queue.name != "orders");
        account.functions.retain(|record| record.function.name != "send-receipts");
        let template = template(&account, false, HEADER);

        assert_eq!(template.text.matches("AWS::SNS::Subscription").count(), 1, "the partner's address alone");
        for said in ["The queue `orders` gets", "The function `send-receipts:live` gets"] {
            let note = template.notes.iter().find(|note| note.starts_with(said)).expect(said);
            assert!(note.contains("this export doesn't hold it: subscribe it on AWS once it is there"), "{note}");
        }
    }

    #[test]
    fn a_dead_letter_queue_says_which_queues_may_use_it_by_their_names_which_go_round_in_no_circle() {
        let mut account = shop();
        allow_orders_alone(&mut account);
        let text = template(&account, false, HEADER).text;

        let policy = "      RedriveAllowPolicy:
        redrivePermission: byQueue
        sourceQueueArns:
          - !Sub 'arn:aws:sqs:${AWS::Region}:${AWS::AccountId}:orders'
";
        assert!(text.contains(policy), "{text}");
        assert_eq!(text.matches("RedriveAllowPolicy").count(), 1);
    }

    #[test]
    fn a_functions_dead_letter_queue_goes_with_it_and_a_variable_naming_a_queue_by_its_url_or_its_arn_follows_it() {
        let mut account = shop();
        keep_dead_letters(&mut account);
        let report = "      Environment:
        Variables:
          FAILED_ARN: !GetAtt FailedReceiptsQueue.Arn
          FAILED_URL: !Ref FailedReceiptsQueue
      DeadLetterQueue:
        Type: SQS
        TargetArn: !GetAtt FailedReceiptsQueue.Arn
";
        let text = template(&account, false, HEADER).text;
        assert!(text.contains(report), "{text}");

        // A queue the export doesn't hold is written by its name, and said.
        account.queues.retain(|queue| queue.name != "failed-receipts");
        let template = template(&account, false, HEADER);
        let target = "TargetArn: !Sub 'arn:aws:sqs:${AWS::Region}:${AWS::AccountId}:failed-receipts'";
        assert!(template.text.contains(target), "{}", template.text);
        let note = "**report.v1** sends the calls that failed for good to the queue `failed-receipts`, which this export doesn't hold";
        assert!(template.notes.iter().any(|said| said.starts_with(note)), "{:?}", template.notes);
    }

    #[test]
    fn a_fifo_queue_or_topic_is_one_on_aws_with_its_settings() {
        let mut account = shop();
        add_fifo(&mut account);
        let text = template(&account, false, HEADER).text;

        let queue = "      QueueName: steps.fifo
      VisibilityTimeout: 30
      MessageRetentionPeriod: 345600
      DelaySeconds: 0
      MaximumMessageSize: 1048576
      ReceiveMessageWaitTimeSeconds: 0
      FifoQueue: true
      ContentBasedDeduplication: true
      DeduplicationScope: messageGroup
      FifoThroughputLimit: perMessageGroupId
";
        assert!(text.contains(queue), "{text}");
        assert_eq!(text.matches("FifoQueue: ").count(), 1, "a standard queue has none, which CloudFormation refuses");
        let topic = "      TopicName: steps.fifo
      FifoTopic: true
      ContentBasedDeduplication: true
      FifoThroughputScope: MessageGroup
";
        assert!(text.contains(topic), "{text}");
        assert_eq!(text.matches("FifoTopic: ").count(), 1, "nor does a standard topic");
    }

    #[test]
    fn a_variable_holding_a_buckets_or_a_queues_name_follows_it_with_values_or_without() {
        let mut account = shop();
        let receipts = account.functions.iter_mut().find(|record| record.function.name == "send-receipts").unwrap();
        let environment = receipts.function.environment.get_or_insert_default();
        environment.insert("PHOTOS".into(), Value::from("photos"));
        environment.insert("ORDERS".into(), Value::from("orders"));

        for with_values in [false, true] {
            let template = template(&account, with_values, HEADER);
            for line in
                ["          PHOTOS: !Ref PhotosBucketName\n", "          ORDERS: !GetAtt OrdersQueue.QueueName\n"]
            {
                assert!(template.text.contains(line), "{line}");
            }
            assert!(
                !template.parameters.iter().any(|parameter| ["PHOTOS", "ORDERS"].contains(&parameter.name.as_str()))
            );
            assert!(template.notes.contains(
                &"**send-receipts**'s variable `PHOTOS` is the bucket `photos`'s name: the template gives it `PhotosBucketName`, the bucket's name on S3.".to_owned()
            ));
        }
    }
}
