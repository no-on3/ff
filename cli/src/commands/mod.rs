//! One file per command.

mod account;
mod api_keys;
mod async_config;
mod bucket_notifications;
mod buckets;
mod caches;
mod completion;
mod config;
mod db;
mod deploy;
mod doctor;
mod email;
mod env;
mod event_sources;
mod export;
mod functions;
mod init;
mod invoke;
mod keys;
mod local;
mod local_konnect;
mod local_template;
mod login;
mod logs;
mod package;
mod queues;
mod schedule;
mod secrets;
mod sites;
mod stack;
mod template;
mod topics;
mod trace;
mod url;
mod version;
mod versions;
mod whoami;

use std::io;

use crate::cli::{
    AliasCommand, BucketsCommand, CachesCommand, Command, ConnectionArgs, DbCommand, DomainsCommand, EmailCommand,
    EnvCommand, EventSourcesCommand, LocalCommand, QueuesCommand, ScheduleCommand, SecretsCommand, SiteDomainsCommand,
    SitesCommand, TopicsCommand, UrlCommand,
};
use crate::config::Settings;
use crate::error::Error;
use crate::output::Output;

/// What a command works with: the connection's flags, and where its output goes.
pub struct Context<'a> {
    pub connection: &'a ConnectionArgs,
    pub out: &'a Output,
}

impl Context<'_> {
    /// The settings in effect, after saying what in ff's files needs fixing.
    pub fn settings(&self) -> Result<Settings, Error> {
        let settings = crate::config::load(self.connection)?;
        for warning in &settings.warnings {
            self.out.warn(warning);
        }
        Ok(settings)
    }
}

pub fn run(command: Command, context: &Context) -> Result<(), Error> {
    match command {
        Command::Init { list: true, .. } => init::list(context),
        Command::Init { name, runtime, template, .. } => {
            let (Some(name), Some(runtime)) = (name, runtime) else {
                unreachable!("clap requires both without --list")
            };
            init::run(&name, runtime, template, context)
        }
        Command::Deploy(args) => deploy::run(args, context),
        Command::Package(args) => package::run(args, context),
        Command::Doctor(args) => doctor::run(args, context),
        Command::Export(args) => export::run(args, context),
        Command::Invoke(args) => invoke::run(args, context),
        Command::AsyncConfig(args) => async_config::run(args, context),
        Command::List => functions::list(context),
        Command::Get { name } => functions::get(&name, context),
        Command::Logs(args) => logs::run(args, context),
        Command::History { name, limit } => functions::history(&name, limit, context),
        Command::Trace { id } => trace::run(&id, context),
        Command::Scale { name, min, max } => functions::scale(&name, min, max, context),
        Command::Delete { name, yes } => functions::delete(&name, yes, context),
        Command::DeleteStack { name, yes } => stack::delete_stack(name.as_deref(), yes, context),
        Command::Publish { name, description } => versions::publish(&name, description.as_deref(), context),
        Command::Versions { name, delete: Some(version), yes } => versions::delete(&name, version, yes, context),
        Command::Versions { name, delete: None, .. } => versions::list(&name, context),
        Command::Alias(AliasCommand::Set { function, alias, version, also, description }) => {
            let route = versions::AliasRoute::from_args(&version, also.as_deref())?;
            versions::alias_set(&function, &alias, route, description.as_deref(), context)
        }
        Command::Alias(AliasCommand::List { function }) => versions::alias_list(&function, context),
        Command::Alias(AliasCommand::Remove { function, alias, yes }) => {
            versions::alias_remove(&function, &alias, yes, context)
        }
        Command::Local(LocalCommand::Invoke { function, data, raw }) => {
            local::invoke(&function, data.as_deref(), raw, context)
        }
        Command::Local(LocalCommand::Start {
            function,
            port,
            watch,
            url,
            secrets,
            idle,
            stack_name,
            parameter_overrides,
            sites,
            with,
        }) => {
            let options = local_template::Options {
                port,
                watch,
                secrets: secrets.as_deref(),
                idle: idle.as_deref(),
                stack_name: stack_name.as_deref(),
                parameter_overrides: &parameter_overrides,
                sites: &sites,
                with: &with,
            };
            local::start(&function, url, &options, context)
        }
        Command::Local(LocalCommand::Run { schedule, path }) => {
            local_template::run(&schedule, path.as_deref(), context)
        }
        Command::Local(LocalCommand::Mail { path }) => local_template::mail(path.as_deref(), context),
        Command::Local(LocalCommand::Reset { path, data, yes }) => {
            local_template::reset(path.as_deref(), data, yes, context)
        }
        Command::Local(LocalCommand::Konnect { port, key, wallet, delay }) => {
            local_konnect::start(port, key, wallet, delay.as_deref(), context)
        }
        Command::Env(EnvCommand::List { name, show }) => env::list(&name, show, context),
        Command::Env(EnvCommand::Set { name, variables }) => env::set(&name, &variables, context),
        Command::Env(EnvCommand::Unset { name, keys }) => env::unset(&name, &keys, context),
        Command::Secrets(SecretsCommand::List { name }) => secrets::list(&name, context),
        Command::Secrets(SecretsCommand::Set { name, secrets }) => secrets::set(&name, &secrets, context),
        Command::Secrets(SecretsCommand::Unset { name, secrets }) => secrets::unset(&name, &secrets, context),
        Command::Url(UrlCommand::Show { name, alias }) => url::show(&name, alias.as_deref(), context),
        Command::Url(UrlCommand::Enable { name, alias, auth, cors_origins, cors_methods, cors_headers }) => {
            url::enable(&name, alias.as_deref(), auth, url::cors(&cors_origins, &cors_methods, &cors_headers), context)
        }
        Command::Url(UrlCommand::Disable { name, alias, yes }) => url::disable(&name, alias.as_deref(), yes, context),
        Command::Domains(DomainsCommand::List { name, alias }) => url::domains_list(&name, alias.as_deref(), context),
        Command::Domains(DomainsCommand::Add { name, alias, domain }) => {
            url::domains_add(&name, alias.as_deref(), &domain, context)
        }
        Command::Domains(DomainsCommand::Verify { name, alias, domain }) => {
            url::domains_verify(&name, alias.as_deref(), &domain, context)
        }
        Command::Domains(DomainsCommand::Remove { name, alias, domain, yes }) => {
            url::domains_remove(&name, alias.as_deref(), &domain, yes, context)
        }
        Command::Schedule(ScheduleCommand::List { name }) => schedule::list(&name, context),
        Command::Schedule(ScheduleCommand::Set {
            name,
            expression,
            schedule,
            qualifier,
            input,
            no_input,
            description,
            disabled,
        }) => {
            let input = schedule::input(input.as_deref())?;
            let changes = schedule::ScheduleChanges { expression, qualifier, input, no_input, description, disabled };
            schedule::set(&name, &schedule, changes, context)
        }
        Command::Schedule(ScheduleCommand::Enable { name, schedule }) => {
            schedule::enable(&name, &schedule, true, context)
        }
        Command::Schedule(ScheduleCommand::Disable { name, schedule }) => {
            schedule::enable(&name, &schedule, false, context)
        }
        Command::Schedule(ScheduleCommand::Remove { name, schedule }) => schedule::remove(&name, &schedule, context),
        Command::Db(DbCommand::Create { name, secret }) => {
            db::create(&name, &secret.functions, &secret.secret_name, context)
        }
        Command::Db(DbCommand::List) => db::list(context),
        Command::Db(DbCommand::Get { name }) => db::get(&name, context),
        Command::Db(DbCommand::Password { name, secret }) => {
            db::password(&name, &secret.functions, &secret.secret_name, context)
        }
        Command::Db(DbCommand::Delete { name, yes }) => db::delete(&name, yes, context),
        Command::Caches(CachesCommand::Create { name, secret }) => {
            caches::create(&name, &secret.functions, &secret.secret_name, context)
        }
        Command::Caches(CachesCommand::List) => caches::list(context),
        Command::Caches(CachesCommand::Get { name }) => caches::get(&name, context),
        Command::Caches(CachesCommand::Password { name, secret }) => {
            caches::password(&name, &secret.functions, &secret.secret_name, context)
        }
        Command::Caches(CachesCommand::Delete { name, yes }) => caches::delete(&name, yes, context),
        Command::Email(EmailCommand::Identities) => email::identities(context),
        Command::Email(EmailCommand::Add { identity }) => email::add(&identity, context),
        Command::Email(EmailCommand::Get { identity }) => email::get(&identity, context),
        Command::Email(EmailCommand::Verify { identity }) => email::verify(&identity, context),
        Command::Email(EmailCommand::Delete { identity, yes }) => email::delete(&identity, yes, context),
        Command::Email(EmailCommand::Account) => email::account(context),
        Command::Email(EmailCommand::Send { from, to, cc, bcc, subject, text, html }) => email::send(
            email::Send {
                from: &from,
                to: &to,
                cc: &cc,
                bcc: &bcc,
                subject: &subject,
                text: text.as_deref(),
                html: html.as_deref(),
            },
            context,
        ),
        Command::Email(EmailCommand::Messages { limit }) => email::messages(limit, context),
        Command::Email(EmailCommand::Suppressions) => email::suppressions(context),
        Command::Email(EmailCommand::Suppress { address, reason }) => email::suppress(&address, &reason, context),
        Command::Email(EmailCommand::Unsuppress { address }) => email::unsuppress(&address, context),
        Command::Sites(SitesCommand::Deploy { bucket, folder, spa, no_spa, index_document, error_document, keep }) => {
            let options = sites::DeployOptions {
                single_page_app: if spa {
                    Some(true)
                } else if no_spa {
                    Some(false)
                } else {
                    None
                },
                index_document,
                error_document,
                keep,
            };
            sites::deploy(&bucket, &folder, &options, context)
        }
        Command::Sites(SitesCommand::Get { bucket }) => sites::get(&bucket, context),
        Command::Sites(SitesCommand::Remove { bucket, yes }) => sites::remove(&bucket, yes, context),
        Command::Sites(SitesCommand::Metrics { bucket, period, since }) => {
            sites::metrics(&bucket, period, &since, context)
        }
        Command::Sites(SitesCommand::Domains(SiteDomainsCommand::List { bucket })) => {
            sites::domains_list(&bucket, context)
        }
        Command::Sites(SitesCommand::Domains(SiteDomainsCommand::Add { bucket, domain })) => {
            sites::domains_add(&bucket, &domain, context)
        }
        Command::Sites(SitesCommand::Domains(SiteDomainsCommand::Verify { bucket, domain })) => {
            sites::domains_verify(&bucket, &domain, context)
        }
        Command::Sites(SitesCommand::Domains(SiteDomainsCommand::Remove { bucket, domain, yes })) => {
            sites::domains_remove(&bucket, &domain, yes, context)
        }
        Command::Buckets(BucketsCommand::Create { name }) => buckets::create(&name, context),
        Command::Buckets(BucketsCommand::List) => buckets::list(context),
        Command::Buckets(BucketsCommand::Get { name }) => buckets::get(&name, context),
        Command::Buckets(BucketsCommand::Delete { name, force, yes }) => buckets::delete(&name, force, yes, context),
        Command::Keys(command) | Command::Buckets(BucketsCommand::Keys(command)) => keys::run(command, context),
        Command::Buckets(BucketsCommand::Notify { bucket, function, queue, topic, events, prefix, suffix, id }) => {
            let (target, to) = match (&function, &queue, &topic) {
                (Some(function), ..) => (bucket_notifications::Target::Function, function),
                (_, Some(queue), _) => (bucket_notifications::Target::Queue, queue),
                (.., Some(topic)) => (bucket_notifications::Target::Topic, topic),
                _ => unreachable!("clap requires a function, --queue or --topic"),
            };
            let new = bucket_notifications::NewConfiguration {
                target,
                to,
                events: &events,
                prefix: prefix.as_deref(),
                suffix: suffix.as_deref(),
                id: id.as_deref(),
            };
            bucket_notifications::notify(&bucket, &new, context)
        }
        Command::Buckets(BucketsCommand::Notifications { bucket, remove, clear, yes }) => match (remove, clear) {
            (Some(id), _) => bucket_notifications::remove(&bucket, &id, context),
            (None, true) => bucket_notifications::clear(&bucket, yes, context),
            (None, false) => bucket_notifications::list(&bucket, context),
        },
        Command::Queues(QueuesCommand::Create { name, fifo, attributes }) => {
            queues::create(&name, fifo, &attributes, context)
        }
        Command::Queues(QueuesCommand::List) => queues::list(context),
        Command::Queues(QueuesCommand::Get { name }) => queues::get(&name, context),
        Command::Queues(QueuesCommand::Metrics { name, period, since }) => {
            queues::metrics(&name, period, &since, context)
        }
        Command::Queues(QueuesCommand::Set { name, attributes, no_dead_letter_queue }) => {
            queues::set(&name, &attributes, no_dead_letter_queue, context)
        }
        Command::Queues(QueuesCommand::Send { name, body, delay, attributes, group, deduplication_id }) => {
            let place = queues::Place { group: group.as_deref(), deduplication_id: deduplication_id.as_deref() };
            queues::send(&name, &body, delay.as_deref(), &attributes, place, context)
        }
        Command::Queues(QueuesCommand::Receive { name, max, wait, visibility_timeout, delete }) => {
            queues::receive(&name, max, wait.as_deref(), visibility_timeout.as_deref(), delete, context)
        }
        Command::Queues(QueuesCommand::DeleteMessage { name, receipt_handle }) => {
            queues::delete_message(&name, &receipt_handle, context)
        }
        Command::Queues(QueuesCommand::Redrive { name, to, rate, status, cancel }) => match (status, cancel) {
            (true, _) => queues::moves(&name, context),
            (_, true) => queues::cancel_move(&name, context),
            _ => queues::redrive(&name, to.as_deref(), rate, context),
        },
        Command::Queues(QueuesCommand::Purge { name, yes }) => queues::purge(&name, yes, context),
        Command::Queues(QueuesCommand::Delete { name, yes }) => queues::delete(&name, yes, context),
        Command::Topics(TopicsCommand::Create { name, fifo, attributes }) => {
            topics::create(&name, fifo, &attributes, context)
        }
        Command::Topics(TopicsCommand::List) => topics::list(context),
        Command::Topics(TopicsCommand::Get { name }) => topics::get(&name, context),
        Command::Topics(TopicsCommand::Metrics { name, period, since }) => {
            topics::metrics(&name, period, &since, context)
        }
        Command::Topics(TopicsCommand::Set { name, attributes, no_delivery_policy }) => {
            topics::set(&name, &attributes, no_delivery_policy, context)
        }
        Command::Topics(TopicsCommand::Publish {
            name,
            message,
            subject,
            attributes,
            per_protocol,
            group,
            deduplication_id,
        }) => {
            let new = topics::NewMessage {
                message: &message,
                subject: subject.as_deref(),
                attributes: &attributes,
                per_protocol,
                place: queues::Place { group: group.as_deref(), deduplication_id: deduplication_id.as_deref() },
            };
            topics::publish(&name, &new, context)
        }
        Command::Topics(TopicsCommand::Subscribe { name, to, attributes }) => {
            topics::subscribe(&name, &to, &attributes, context)
        }
        Command::Topics(TopicsCommand::Subscriptions { name }) => topics::subscriptions(&name, context),
        Command::Topics(TopicsCommand::SetSubscription {
            subscription,
            attributes,
            no_filter,
            no_delivery_policy,
            no_dead_letter_queue,
        }) => {
            let removed = topics::Removed {
                filter: no_filter,
                delivery_policy: no_delivery_policy,
                dead_letter_queue: no_dead_letter_queue,
            };
            topics::set_subscription(&subscription, &attributes, &removed, context)
        }
        Command::Topics(TopicsCommand::Unsubscribe { subscription, yes }) => {
            topics::unsubscribe(&subscription, yes, context)
        }
        Command::Topics(TopicsCommand::Delete { name, yes }) => topics::delete(&name, yes, context),
        Command::EventSources(EventSourcesCommand::Add {
            queue,
            function,
            qualifier,
            batches,
            report_batch_item_failures,
            disabled,
        }) => {
            let settings = event_sources::Settings {
                qualifier,
                batch_size: batches.batch_size,
                batching_window: batches.batching_window.as_deref(),
                report_batch_item_failures: report_batch_item_failures.then_some(true),
                max_concurrency: batches.max_concurrency.map(Some),
                filters: (!batches.filter.is_empty()).then_some(batches.filter.as_slice()),
                enabled: disabled.then_some(false),
            };
            event_sources::add(&queue, &function, &settings, context)
        }
        Command::EventSources(EventSourcesCommand::List { function, queue }) => {
            event_sources::list(function.as_deref(), queue.as_deref(), context)
        }
        Command::EventSources(EventSourcesCommand::Get { uuid }) => event_sources::get(&uuid, context),
        Command::EventSources(EventSourcesCommand::Update {
            uuid,
            qualifier,
            batches,
            report_batch_item_failures,
            no_report_batch_item_failures,
            no_max_concurrency,
            no_filter,
            enable,
            disable,
        }) => {
            let settings = event_sources::Settings {
                qualifier,
                batch_size: batches.batch_size,
                batching_window: batches.batching_window.as_deref(),
                report_batch_item_failures: if report_batch_item_failures {
                    Some(true)
                } else {
                    no_report_batch_item_failures.then_some(false)
                },
                max_concurrency: if no_max_concurrency { Some(None) } else { batches.max_concurrency.map(Some) },
                filters: (no_filter || !batches.filter.is_empty()).then_some(batches.filter.as_slice()),
                enabled: if enable { Some(true) } else { disable.then_some(false) },
            };
            event_sources::update(&uuid, &settings, context)
        }
        Command::EventSources(EventSourcesCommand::Remove { uuid, yes }) => event_sources::remove(&uuid, yes, context),
        Command::Login { replace, no_browser } => login::login(replace, no_browser, context),
        Command::Logout { no_revoke } => login::logout(no_revoke, context),
        Command::Whoami => whoami::run(context),
        Command::Accounts => account::accounts(context),
        Command::Account => account::account(context),
        Command::ApiKeys(command) => api_keys::run(command, context),
        Command::Usage { month, csv } => account::usage(month.as_deref(), csv, context),
        Command::Balance => account::balance(context),
        Command::Metrics { name, period, since } => account::metrics(name.as_deref(), period, &since, context),
        Command::Config(command) => config::run(command, context),
        Command::Version => version::run(context.out),
        Command::Completion { shell } => completion::run(shell, context.out),
        Command::Mcp { allow_write } => crate::mcp::serve(io::stdin().lock(), io::stdout(), allow_write, context),
    }
}
