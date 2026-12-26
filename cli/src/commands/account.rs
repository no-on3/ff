//! The account's commands: `ff accounts` and `ff account`, from `GET /me`; `ff usage`,
//! `ff balance` and `ff metrics`, what the account used, owes, and how its functions ran.

use std::time::{Duration, SystemTime};

use serde::Deserialize;
use serde_json::Value;

use super::Context;
use super::estimate::{self, AwsEstimate};
use crate::api::types::{Me, MeAccount, function_named};
use crate::api::{Call, Client};
use crate::auth;
use crate::cli::Format;
use crate::config::Settings;
use crate::error::{Error, Kind};
use crate::table::{table, time};

pub(super) fn me(client: &Client) -> Result<Me, Error> {
    client.json(&Call::get("/me"))
}

/// The account the commands act for: the one named (`--account`, `FF_ACCOUNT`, the profile), or
/// the only one the token reaches, as an API key's.
pub fn current<'a>(me: &'a Me, settings: &Settings) -> Result<&'a MeAccount, Error> {
    if let Some(named) = &settings.account {
        return me
            .accounts
            .iter()
            .find(|account| account.id == named.value)
            .ok_or_else(|| Error::new(Kind::Failed, auth::not_a_member(named)));
    }
    match me.accounts.as_slice() {
        [only] => Ok(only),
        [] => Err(Error::new(Kind::Failed, "This login has no account yet: make one in the console")),
        _ => Err(Error::new(Kind::Failed, auth::several_accounts(&me.accounts))),
    }
}

pub fn accounts(context: &Context) -> Result<(), Error> {
    let settings = context.settings()?;
    let me = me(&Client::new(&settings)?)?;
    let chosen = current(&me, &settings).ok().map(|account| account.id.clone());
    context.out.result(&me.accounts, || {
        let rows: Vec<Vec<String>> = me
            .accounts
            .iter()
            .map(|account| {
                vec![
                    if chosen.as_deref() == Some(account.id.as_str()) { "*".to_owned() } else { String::new() },
                    account.id.clone(),
                    account.name.clone(),
                    account.status.clone(),
                    account.role.clone(),
                    account.plan.name.clone(),
                ]
            })
            .collect();
        table(&["", "ID", "NAME", "STATUS", "ROLE", "PLAN"], &rows)
    })
}

/// A plan's limits as people read them, in the order they matter to a developer.
fn limits(limits: &serde_json::Map<String, Value>) -> Vec<String> {
    let number = |key: &str| limits.get(key).and_then(Value::as_u64);
    let mut lines = Vec::new();
    let mut add = |key: &str, text: &dyn Fn(u64) -> String| {
        if let Some(value) = number(key) {
            lines.push(text(value));
        }
    };
    add("functions", &|n| format!("{n} functions"));
    add("memoryMb", &|n| format!("{n} MB of memory a function at most"));
    add("timeoutSeconds", &|n| format!("a timeout of {n} s at most"));
    add("instancesPerFunction", &|n| format!("{n} instances a function at most"));
    add("codeStorageMb", &|n| format!("{n} MB of code, versions' included"));
    add("invokesPerSecond", &|n| format!("{n} invocations a second"));
    add("writesPerMinute", &|n| format!("{n} changes a minute"));
    add("logRetentionDays", &|n| format!("logs kept {n} days"));
    add("historyRetentionDays", &|n| format!("invocation history kept {n} days"));
    add("idleSeconds", &|n| format!("scaled to zero after {} min idle", n / 60));
    add("customDomains", &|n| format!("{n} custom domains"));
    add("schedules", &|n| format!("{n} schedules"));
    add("databases", &|n| if n == 1 { "1 database".to_string() } else { format!("{n} databases") });
    add("databaseStorageMb", &|n| format!("{n} MB a database"));
    add("databaseConnections", &|n| format!("{n} sessions a database"));
    add("buckets", &|n| if n == 1 { "1 bucket".to_string() } else { format!("{n} buckets") });
    add("bucketStorageMb", &|n| format!("{n} MB in the buckets"));
    add("storageRequestsPerSecond", &|n| format!("{n} requests to the buckets a second"));
    add("maxObjectMb", &|n| format!("{n} MB a file in one upload"));
    add("siteTransferGbPerMonth", &|n| format!("{n} GB a month from the sites"));
    add("queues", &|n| if n == 1 { "1 queue".to_string() } else { format!("{n} queues") });
    add("eventSourceMappingsPerFunction", &|n| format!("{n} queues read by a function"));
    add("queueRequestsPerSecond", &|n| format!("{n} requests to the queues a second"));
    add("queueStorageMb", &|n| format!("{n} MB of messages waiting"));
    add("caches", &|n| if n == 1 { "1 cache".to_string() } else { format!("{n} caches") });
    add("cacheMb", &|n| format!("{n} MB a cache"));
    add("emailIdentities", &|n| {
        if n == 1 { "1 domain to send mail from".to_string() } else { format!("{n} domains to send mail from") }
    });
    add("emailsPerDay", &|n| format!("{n} e-mails a day"));
    add("emailsPerSecond", &|n| format!("{n} e-mails a second"));
    add("accessKeys", &|n| if n == 1 { "1 access key".to_string() } else { format!("{n} access keys") });
    lines
}

pub fn account(context: &Context) -> Result<(), Error> {
    let settings = context.settings()?;
    let me = me(&Client::new(&settings)?)?;
    let account = current(&me, &settings)?;
    context.out.result(account, || {
        let mut lines = vec![
            format!("account      {} \"{}\"", account.id, account.name),
            format!("status       {}", account.status),
            format!("role         {}", account.role),
            format!("plan         {}: {}", account.plan.name, limits(&account.plan.limits).join(", ")),
        ];
        match account.internet_egress {
            Some(true) => lines.push("internet     its functions may reach the internet".to_owned()),
            Some(false) => lines.push(
                "internet     off: its functions reach FF's services only, and a call out fails; FF's operator turns it on".to_owned(),
            ),
            None => {}
        }
        if let Some(due) = &account.data_deletion_due_at {
            lines.push(match &account.data_deleted_at {
                Some(done) => format!("data         deleted on {} UTC", time(done)),
                None => format!("data         deleted on {} UTC, as the account is closed", time(due)),
            });
        }
        lines.join("\n")
    })
}

/// `YYYY-MM`, a month as the API takes it.
pub fn month(text: &str) -> Result<String, Error> {
    let valid = text.len() == 7
        && text.as_bytes()[4] == b'-'
        && text[..4].bytes().all(|byte| byte.is_ascii_digit())
        && matches!(text[5..].parse::<u8>(), Ok(1..=12));
    if valid {
        Ok(text.to_owned())
    } else {
        Err(Error::usage(format!("--month is a month as YYYY-MM, such as 2026-10: {text}")))
    }
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Usage {
    month: String,
    functions: Vec<FunctionUsage>,
    /// Absent from an API before customers' databases.
    #[serde(default)]
    databases: Vec<DatabaseUsage>,
    /// Absent from an API before customers' buckets.
    #[serde(default)]
    buckets: Vec<BucketUsage>,
    /// Absent from an API before customers' queues.
    #[serde(default)]
    queues: Vec<QueueUsage>,
    /// Absent from an API before customers' caches.
    #[serde(default)]
    caches: Vec<CacheUsage>,
    /// Absent from an API before customers' mail.
    #[serde(default)]
    email: Vec<EmailUsage>,
    totals: Amounts,
    estimate: Option<Estimate>,
}

/// A database's month, as its hourly measures counted it.
#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DatabaseUsage {
    name: String,
    deleted: bool,
    hours: u32,
    gb_months: String,
    cost: Option<String>,
}

/// A bucket's month, as its hourly measures and the front door's counts counted it.
#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct BucketUsage {
    name: String,
    deleted: bool,
    gb_months: String,
    tier1_requests: u64,
    tier2_requests: u64,
    /// What its requests sent out, counted and not billed. Absent from an API before it was shown.
    #[serde(default)]
    bytes_downloaded: u64,
    cost: Option<String>,
}

/// A queue's month, as its requests were counted: SQS's requests, and its messages.
#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct QueueUsage {
    name: String,
    deleted: bool,
    requests: u64,
    messages_sent: u64,
    messages_received: u64,
    cost: Option<String>,
}

/// A domain's or an address's mail in the month, as SES bills it: its recipients, and its attachments by the GB.
#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct EmailUsage {
    identity: String,
    deleted: bool,
    recipients: u64,
    attachment_bytes: u64,
    cost: Option<String>,
}

/// A cache's month, as its hourly measures counted it: its memory by the hour, as ElastiCache bills a node.
#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CacheUsage {
    name: String,
    deleted: bool,
    hours: u32,
    memory_mb: u32,
    gb_hours: String,
    cost: Option<String>,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Amounts {
    requests: u64,
    billed_ms: u64,
    gb_seconds: String,
    throttled: u64,
    platform_errors: u64,
    lost: u64,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct FunctionUsage {
    function_name: String,
    deleted: bool,
    cost: Option<String>,
    #[serde(flatten)]
    amounts: Amounts,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Estimate {
    currency: String,
    usage: String,
    free_tier: String,
    total: String,
}

pub fn usage(month_asked: Option<&str>, csv: bool, context: &Context) -> Result<(), Error> {
    let month = month_asked.map(month).transpose()?;
    let client = Client::new(&context.settings()?)?;
    let mut call = Call::get("/usage");
    if let Some(month) = &month {
        call = call.query("month", month);
    }
    if csv {
        let text = client.text(&call.accept("text/csv"))?;
        return context.out.raw(text.as_bytes());
    }
    let usage: Usage = client.json(&call)?;
    context.out.result(&usage, || {
        let not_billed = |amounts: &Amounts| amounts.throttled + amounts.platform_errors + amounts.lost;
        let mut rows: Vec<Vec<String>> = usage
            .functions
            .iter()
            .map(|function| {
                vec![
                    if function.deleted {
                        format!("{} (deleted)", function.function_name)
                    } else {
                        function.function_name.clone()
                    },
                    function.amounts.requests.to_string(),
                    function.amounts.gb_seconds.clone(),
                    not_billed(&function.amounts).to_string(),
                    function.cost.clone().unwrap_or_default(),
                ]
            })
            .collect();
        rows.push(vec![
            "total".to_owned(),
            usage.totals.requests.to_string(),
            usage.totals.gb_seconds.clone(),
            not_billed(&usage.totals).to_string(),
            usage.estimate.as_ref().map(|estimate| estimate.usage.clone()).unwrap_or_default(),
        ]);
        let estimate = match &usage.estimate {
            Some(estimate) => format!(
                "estimated cost: {} {} ({} {} of usage, {} of free tier)",
                estimate.total, estimate.currency, estimate.usage, estimate.currency, estimate.free_tier
            ),
            None => "no estimate: no price book prices the month".to_owned(),
        };
        let databases = if usage.databases.is_empty() {
            String::new()
        } else {
            let rows: Vec<Vec<String>> = usage
                .databases
                .iter()
                .map(|database| {
                    vec![
                        if database.deleted { format!("{} (deleted)", database.name) } else { database.name.clone() },
                        database.hours.to_string(),
                        database.gb_months.clone(),
                        database.cost.clone().unwrap_or_default(),
                    ]
                })
                .collect();
            format!("\n{}", table(&["DATABASE", "HOURS", "GB-MONTHS", "COST"], &rows))
        };
        // As S3 bills them: storage by the GB-month, PUT, COPY, POST and LIST in its first class, GET and the others in its second;
        // what each sent out, counted and not billed.
        let buckets = if usage.buckets.is_empty() {
            String::new()
        } else {
            let rows: Vec<Vec<String>> = usage
                .buckets
                .iter()
                .map(|bucket| {
                    vec![
                        if bucket.deleted { format!("{} (deleted)", bucket.name) } else { bucket.name.clone() },
                        bucket.gb_months.clone(),
                        bucket.tier1_requests.to_string(),
                        bucket.tier2_requests.to_string(),
                        super::db::size(Some(bucket.bytes_downloaded)),
                        bucket.cost.clone().unwrap_or_default(),
                    ]
                })
                .collect();
            format!("\n{}", table(&["BUCKET", "GB-MONTHS", "PUT, LIST…", "GET…", "SENT OUT", "COST"], &rows))
        };
        // As SQS bills them: each 64 KB of a request's messages a request, a function's batch as the request that would
        // have received it.
        let queues = if usage.queues.is_empty() {
            String::new()
        } else {
            let rows: Vec<Vec<String>> = usage
                .queues
                .iter()
                .map(|queue| {
                    vec![
                        if queue.deleted { format!("{} (deleted)", queue.name) } else { queue.name.clone() },
                        queue.requests.to_string(),
                        queue.messages_sent.to_string(),
                        queue.messages_received.to_string(),
                        queue.cost.clone().unwrap_or_default(),
                    ]
                })
                .collect();
            format!("\n{}", table(&["QUEUE", "REQUESTS", "SENT", "RECEIVED", "COST"], &rows))
        };
        // As ElastiCache bills a node: its memory by the hour, whatever its keys use.
        let caches = if usage.caches.is_empty() {
            String::new()
        } else {
            let rows: Vec<Vec<String>> = usage
                .caches
                .iter()
                .map(|cache| {
                    vec![
                        if cache.deleted { format!("{} (deleted)", cache.name) } else { cache.name.clone() },
                        format!("{} MB", cache.memory_mb),
                        cache.hours.to_string(),
                        cache.gb_hours.clone(),
                        cache.cost.clone().unwrap_or_default(),
                    ]
                })
                .collect();
            format!("\n{}", table(&["CACHE", "MEMORY", "HOURS", "GB-HOURS", "COST"], &rows))
        };
        // As SES bills it: each recipient, a suppressed one too, and attachments by the GB, each recipient's copy.
        let email = if usage.email.is_empty() {
            String::new()
        } else {
            let rows: Vec<Vec<String>> = usage
                .email
                .iter()
                .map(|mail| {
                    vec![
                        if mail.deleted { format!("{} (deleted)", mail.identity) } else { mail.identity.clone() },
                        mail.recipients.to_string(),
                        if mail.attachment_bytes == 0 {
                            "-".to_owned()
                        } else {
                            super::db::size(Some(mail.attachment_bytes))
                        },
                        mail.cost.clone().unwrap_or_default(),
                    ]
                })
                .collect();
            format!("\n{}", table(&["SENT FROM", "RECIPIENTS", "ATTACHMENTS", "COST"], &rows))
        };
        format!(
            "{}\n{}{databases}{buckets}{queues}{caches}{email}\n{estimate}",
            usage.month,
            table(&["FUNCTION", "REQUESTS", "GB-SECONDS", "NOT BILLED", "COST"], &rows)
        )
    })
}

/// `ff usage --aws`: the last months as FF counted them at AWS's prices, an estimate, beside FF's.
pub fn aws_estimate(months: Option<u32>, without: &[String], context: &Context) -> Result<(), Error> {
    let call = estimate::call(months, without)?;
    let client = Client::new(&context.settings()?)?;
    let estimate: AwsEstimate = client.json(&call)?;
    context.out.result(&estimate, || {
        let (headers, rows) = estimate.table();
        let mut text = format!(
            "At AWS's prices, an estimate: {}.\n{}",
            estimate.priced_with(),
            table(&headers.iter().map(String::as_str).collect::<Vec<_>>(), &rows)
        );
        let assumptions = estimate.assumptions();
        if !assumptions.is_empty() {
            text.push_str(
                "\nWhat AWS bills that FF doesn't, each line an estimate of its own, which --without leaves out of the totals:",
            );
            for (line, _, assumption) in assumptions {
                text.push_str(&format!("\n  {line}: {assumption}"));
            }
        }
        text
    })
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Balance {
    currency: String,
    balance: String,
    shadow_mode: bool,
    month: String,
    charged: String,
    rated_until: Option<String>,
    credit: Credit,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Credit {
    state: String,
    invokes_stop_at: Option<String>,
}

pub fn balance(context: &Context) -> Result<(), Error> {
    let balance: Balance = Client::new(&context.settings()?)?.json(&Call::get("/billing/balance"))?;
    context.out.result(&balance, || {
        let rated = balance
            .rated_until
            .as_deref()
            .map(|until| format!(", rated until {} UTC", time(until)))
            .unwrap_or_default();
        let shadow = if balance.shadow_mode { " (shadow mode: rated, not debited)" } else { "" };
        let invokes = match (balance.credit.state.as_str(), &balance.credit.invokes_stop_at) {
            ("grace", Some(stop)) => {
                format!("go on until {} UTC: the balance is below its buffer; add credit", time(stop))
            }
            ("stopped", _) => "stopped: they answer 402 until credit is added".to_owned(),
            _ => "go on".to_owned(),
        };
        format!(
            "balance   {} {}\ncharged   {} {} in {}{rated}{shadow}\ninvokes   {invokes}",
            balance.balance, balance.currency, balance.charged, balance.currency, balance.month
        )
    })
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "PascalCase")]
struct Series {
    invocations: Vec<u64>,
    errors: Vec<u64>,
    throttles: Vec<u64>,
    cold_starts: Vec<u64>,
    /// How long the cold starts waited; absent from an API before it.
    #[serde(default)]
    init_duration: InitDurations,
    duration: Durations,
    instances: Instances,
    /// Lambda's metrics of calls that don't wait; absent from an API before them.
    #[serde(default)]
    async_events_received: Vec<u64>,
    #[serde(default)]
    async_events_dropped: Vec<u64>,
    #[serde(default)]
    destination_delivery_failures: Vec<u64>,
}

#[derive(Deserialize, serde::Serialize)]
struct Durations {
    p50: Vec<Option<f64>>,
    p95: Vec<Option<f64>>,
    #[serde(rename = "Maximum")]
    maximum: Vec<Option<f64>>,
}

/// The cold starts' waits, in milliseconds, from a call's arrival until its instance had loaded the code.
#[derive(Default, Deserialize, serde::Serialize)]
struct InitDurations {
    p50: Vec<Option<f64>>,
    p95: Vec<Option<f64>>,
    #[serde(rename = "Maximum")]
    maximum: Vec<Option<f64>>,
}

#[derive(Deserialize, serde::Serialize)]
struct Instances {
    #[serde(rename = "Maximum")]
    maximum: Vec<u64>,
}

#[derive(Deserialize, serde::Serialize)]
struct Metrics {
    period: u64,
    timestamps: Vec<String>,
    metrics: Series,
}

/// A window's start, `since` ago, as the API takes it.
pub fn start_of(since: &str, now: SystemTime) -> Result<String, Error> {
    let duration = humantime::parse_duration(since)
        .map_err(|error| Error::usage(format!("--since takes a duration such as 30m, 6h or 2d: {error}")))?;
    let start = now.checked_sub(duration).unwrap_or(now);
    Ok(humantime::format_rfc3339_seconds(start).to_string())
}

pub fn metrics(name: Option<&str>, period: u32, since: &str, context: &Context) -> Result<(), Error> {
    let start = start_of(since, SystemTime::now())?;
    let client = Client::new(&context.settings()?)?;
    let path = match name {
        Some(name) => format!("/functions/{}/metrics", function_named(&client, name)?.id),
        None => "/metrics".to_owned(),
    };
    let metrics: Metrics = client.json(&Call::get(path).query("period", period).query("start", &start))?;
    if context.out.format == Format::Json {
        return context.out.result(&metrics, String::new);
    }
    let milliseconds = |value: Option<f64>| value.map(|value| format!("{value:.1}")).unwrap_or_else(|| "-".to_owned());
    let series = &metrics.metrics;
    // A point of a series an older API doesn't give is none.
    let at = |values: &[Option<f64>], index: usize| values.get(index).copied().flatten();
    let rows: Vec<Vec<String>> = metrics
        .timestamps
        .iter()
        .enumerate()
        .map(|(index, timestamp)| {
            vec![
                time(timestamp),
                series.invocations[index].to_string(),
                series.errors[index].to_string(),
                series.throttles[index].to_string(),
                series.cold_starts[index].to_string(),
                milliseconds(at(&series.init_duration.p50, index)),
                milliseconds(at(&series.init_duration.p95, index)),
                milliseconds(series.duration.p50[index]),
                milliseconds(series.duration.p95[index]),
                milliseconds(series.duration.maximum[index]),
                series.instances.maximum[index].to_string(),
            ]
        })
        .collect();
    let total = |values: &[u64]| values.iter().sum::<u64>();
    // Its calls that don't wait, as Lambda's metrics count them, when there were any.
    let (kept, dropped, refused) = (
        total(&series.async_events_received),
        total(&series.async_events_dropped),
        total(&series.destination_delivery_failures),
    );
    let without_waiting = match (kept, dropped, refused) {
        (0, 0, 0) => String::new(),
        (_, _, 0) => format!("; calls without waiting: {kept} kept, {dropped} dropped"),
        (_, _, 1) => {
            format!("; calls without waiting: {kept} kept, {dropped} dropped, 1 record its destination didn't take")
        }
        _ => format!(
            "; calls without waiting: {kept} kept, {dropped} dropped, {refused} records their destination didn't take"
        ),
    };
    // The longest a cold start waited: unlike a median, it holds over the periods.
    let longest = series
        .init_duration
        .maximum
        .iter()
        .flatten()
        .copied()
        .reduce(f64::max)
        .map(|most| format!(", the longest {most:.0} ms"))
        .unwrap_or_default();
    let summary = format!(
        "{} for {}, a point each {}: invocations {}, errors {}, throttles {}, cold starts {}{longest}{without_waiting}",
        name.map(|name| format!("\"{name}\"")).unwrap_or_else(|| "the account".to_owned()),
        humantime::format_duration(Duration::from_secs(u64::from(period) * metrics.timestamps.len() as u64)),
        humantime::format_duration(Duration::from_secs(metrics.period)),
        total(&series.invocations),
        total(&series.errors),
        total(&series.throttles),
        total(&series.cold_starts)
    );
    context.out.result(&metrics, || {
        format!(
            "{}\n{summary}",
            table(
                &[
                    "TIME (UTC)",
                    "INVOCATIONS",
                    "ERRORS",
                    "THROTTLES",
                    "COLD",
                    "INIT P50 MS",
                    "INIT P95 MS",
                    "P50 MS",
                    "P95 MS",
                    "MAX MS",
                    "INSTANCES"
                ],
                &rows
            )
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{Setting, Source};

    fn me(ids: &[&str]) -> Me {
        let accounts: Vec<Value> = ids
            .iter()
            .map(|id| serde_json::json!({ "id": id, "name": "A", "status": "active", "role": "owner", "plan": { "id": "starter", "name": "Starter" } }))
            .collect();
        serde_json::from_value(serde_json::json!({ "user": null, "accounts": accounts })).unwrap()
    }

    fn settings(account: Option<&str>) -> Settings {
        Settings {
            account: account.map(|value| Setting { value: value.into(), source: Source::Flag("--account") }),
            ..Settings::example()
        }
    }

    #[test]
    fn the_current_account_is_the_one_named_or_the_only_one() {
        assert_eq!(current(&me(&["111111111111"]), &settings(None)).unwrap().id, "111111111111");
        assert_eq!(
            current(&me(&["111111111111", "222222222222"]), &settings(Some("222222222222"))).unwrap().id,
            "222222222222"
        );
        assert!(
            current(&me(&["111111111111", "222222222222"]), &settings(None))
                .unwrap_err()
                .message
                .starts_with("Your login has several accounts: name the one to act for with --account")
        );
        assert_eq!(
            current(&me(&["111111111111"]), &settings(Some("333333333333"))).unwrap_err().message,
            "You don't belong to account 333333333333 (from --account): `ff accounts` lists yours"
        );
    }

    #[test]
    fn a_plans_limits_read_as_sentences() {
        let limits = serde_json::json!({ "functions": 25, "memoryMb": 1024, "timeoutSeconds": 300, "codeStorageMb": 5120, "idleSeconds": 900, "accessKeys": 10, "quota": { "pods": 20 } });

        assert_eq!(
            super::limits(limits.as_object().unwrap()),
            [
                "25 functions",
                "1024 MB of memory a function at most",
                "a timeout of 300 s at most",
                "5120 MB of code, versions' included",
                "scaled to zero after 15 min idle",
                "10 access keys"
            ]
        );
    }

    #[test]
    fn a_month_is_yyyy_mm() {
        assert_eq!(month("2026-10").unwrap(), "2026-10");
        for wrong in ["2026-13", "2026-1", "26-10", "2026/10", "october"] {
            assert_eq!(month(wrong).unwrap_err().exit_code(), 2, "{wrong}");
        }
    }

    #[test]
    fn a_window_starts_its_duration_ago() {
        let now = SystemTime::UNIX_EPOCH + Duration::from_secs(1_792_569_600); // 2026-10-21T08:00:00Z

        assert_eq!(start_of("1h", now).unwrap(), "2026-10-21T07:00:00Z");
        assert_eq!(start_of("2d", now).unwrap(), "2026-10-19T08:00:00Z");
        assert_eq!(start_of("soon", now).unwrap_err().exit_code(), 2);
    }
}
