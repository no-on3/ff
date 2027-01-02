//! How SNS delivers to an address, a subscription's delivery policy, as FF's backend reads one
//! (`BE/src/topics/delivery-policy.ts`): when a message that failed is tried again, how many go in a second, and what
//! type the request says its body has. What is left unsaid is SNS's default, the topic's own policy among it, which no
//! template gives. The cases of both are one table: what FF refuses at a deploy, ff refuses before it.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// How the delays grow over the backoff phase.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Backoff {
    Linear,
    Arithmetic,
    Geometric,
    Exponential,
}

impl Backoff {
    /// How far from the shortest delay to the longest it is at a retry of the backoff phase, from 0 at the first to 1
    /// at the last. AWS says it in a drawing alone: these go through its points.
    fn rise(self, retry: u32, last: u32) -> f64 {
        let (retry, last) = (f64::from(retry), f64::from(last));
        match self {
            Self::Linear => retry / last,
            Self::Arithmetic => (retry * (retry + 1.0)) / (last * (last + 1.0)),
            Self::Geometric => (retry / last).powf(2.5),
            Self::Exponential => (retry.exp2() - 1.0) / (last.exp2() - 1.0),
        }
    }
}

/// A retry policy's numbers, in SNS's order: delays in seconds, and the retries of its phases. One that isn't said is
/// SNS's default: three more tries, twenty seconds apart.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
struct RetryPolicy {
    min_delay_target: u32,
    max_delay_target: u32,
    num_retries: u32,
    num_max_delay_retries: u32,
    num_no_delay_retries: u32,
    num_min_delay_retries: u32,
    backoff_function: Backoff,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        RetryPolicy {
            min_delay_target: 20,
            max_delay_target: 20,
            num_retries: 3,
            num_max_delay_retries: 0,
            num_no_delay_retries: 0,
            num_min_delay_retries: 0,
            backoff_function: Backoff::Linear,
        }
    }
}

/// The longest delay, and the longest all the retries together may go on for, in seconds; and the most retries.
const LONGEST_SECONDS: u32 = 3600;
const MOST_RETRIES: u32 = 100;

impl RetryPolicy {
    fn check(&self) -> Result<(), String> {
        let of = |name: &str| format!("healthyRetryPolicy.{name}");
        for (name, delay) in [("minDelayTarget", self.min_delay_target), ("maxDelayTarget", self.max_delay_target)] {
            if !(1..=LONGEST_SECONDS).contains(&delay) {
                return Err(format!("{} must be a whole number from 1 to {LONGEST_SECONDS}", of(name)));
            }
        }
        if self.num_retries > MOST_RETRIES {
            return Err(format!("{} must be a whole number from 0 to {MOST_RETRIES}", of("numRetries")));
        }
        if self.min_delay_target > self.max_delay_target {
            let most = self.max_delay_target;
            return Err(format!("{} must be at most maxDelayTarget, {most}", of("minDelayTarget")));
        }
        let phases = [self.num_no_delay_retries, self.num_min_delay_retries, self.num_max_delay_retries];
        let phases: u64 = phases.into_iter().map(u64::from).sum();
        if phases > u64::from(self.num_retries) {
            return Err(format!("{} must be at least the retries of its phases, {phases}", of("numRetries")));
        }
        let seconds = self.delays().iter().sum::<f64>().round();
        if seconds > f64::from(LONGEST_SECONDS) {
            return Err(format!(
                "healthyRetryPolicy: its retries must end within {LONGEST_SECONDS} seconds, and not {seconds}"
            ));
        }
        Ok(())
    }

    /// The seconds before each retry, its four phases one after the other: at once, the shortest delay, the delays
    /// that grow, the longest.
    fn delays(&self) -> Vec<f64> {
        let (shortest, longest) = (f64::from(self.min_delay_target), f64::from(self.max_delay_target));
        let (at_once, short, long) =
            (self.num_no_delay_retries, self.num_min_delay_retries, self.num_max_delay_retries);
        let growing = self.num_retries.saturating_sub(at_once.saturating_add(short).saturating_add(long));
        let rise = |retry: u32| if retry == 0 { 0.0 } else { self.backoff_function.rise(retry, growing - 1) };
        let phase = |retries: u32, delay: f64| (0..retries).map(move |_| delay);
        phase(at_once, 0.0)
            .chain(phase(short, shortest))
            .chain((0..growing).map(|retry| shortest + (longest - shortest) * rise(retry)))
            .chain(phase(long, longest))
            .collect()
    }
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
struct ThrottlePolicy {
    max_receives_per_second: Option<u32>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
struct RequestPolicy {
    header_content_type: Option<String>,
}

/// What a request says its body is, unless its policy does.
const DEFAULT_CONTENT_TYPE: &str = "text/plain; charset=UTF-8";
/// The types SNS's JSON may be said to have, and those a message delivered alone may have too.
const JSON_TYPES: [&str; 2] = ["text/plain", "application/json"];
const RAW_TYPES: [&str; 10] = [
    "text/css",
    "text/csv",
    "text/html",
    "text/xml",
    "application/atom+xml",
    "application/octet-stream",
    "application/soap+xml",
    "application/x-www-form-urlencoded",
    "application/xhtml+xml",
    "application/xml",
];

/// Whether a content type is among those a message may have, its character set, when it says one, left out.
fn is_content_type(given: &str, raw: bool) -> bool {
    let (kind, charset) = match given.split_once(';') {
        Some((kind, rest)) => (kind, Some(rest.strip_prefix(' ').unwrap_or(rest).to_ascii_lowercase())),
        None => (given, None),
    };
    let kind = kind.to_ascii_lowercase();
    let is_charset = |text: &str| {
        text.strip_prefix("charset=").is_some_and(|name| {
            (1..=40).contains(&name.len()) && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
    };
    charset.is_none_or(|charset| is_charset(&charset))
        && (JSON_TYPES.contains(&kind.as_str()) || (raw && RAW_TYPES.contains(&kind.as_str())))
}

/// The policy without its members that are null, which are as those left out.
fn without_nulls(policy: &Value) -> Value {
    match policy {
        Value::Object(members) => {
            let said = members.iter().filter(|(_, member)| !member.is_null());
            said.map(|(name, member)| (name.clone(), without_nulls(member))).collect()
        }
        other => other.clone(),
    }
}

/// A subscription's delivery policy, as SNS gives one back.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub struct DeliveryPolicy {
    healthy_retry_policy: Option<RetryPolicy>,
    /// SNS has none any more, and says so.
    sickly_retry_policy: Option<Value>,
    throttle_policy: Option<ThrottlePolicy>,
    request_policy: Option<RequestPolicy>,
    guaranteed: bool,
}

impl DeliveryPolicy {
    /// A policy read, of a subscription whose messages are delivered alone, `raw`, or in SNS's JSON; refused saying
    /// why.
    pub fn of(policy: &Value, raw: bool) -> Result<Self, String> {
        let read: Self = serde_json::from_value(without_nulls(policy)).map_err(|error| error.to_string())?;
        if read.guaranteed || read.sickly_retry_policy.is_some() {
            return Err("SNS has no sicklyRetryPolicy any more, and guaranteed is false".to_owned());
        }
        if let Some(retries) = &read.healthy_retry_policy {
            retries.check()?;
        }
        if read.throttle_policy.as_ref().and_then(|policy| policy.max_receives_per_second) == Some(0) {
            return Err("throttlePolicy.maxReceivesPerSecond must be a whole number of 1 or more".to_owned());
        }
        let said = read.request_policy.as_ref().and_then(|policy| policy.header_content_type.as_deref());
        if said.is_some_and(|said| !is_content_type(said, raw)) {
            let types = JSON_TYPES.into_iter().chain(RAW_TYPES.into_iter().filter(|_| raw)).collect::<Vec<_>>();
            let unless = if raw { "" } else { ", unless the message is delivered raw" };
            return Err(format!("requestPolicy.headerContentType must be one of {}{unless}", types.join(", ")));
        }
        Ok(read)
    }

    /// The same with SNS's default for what it doesn't say: how the messages go.
    pub fn in_effect(&self) -> Self {
        let throttle = self.throttle_policy.clone().filter(|policy| policy.max_receives_per_second.is_some());
        let request = self.request_policy.clone().filter(|policy| policy.header_content_type.is_some());
        DeliveryPolicy {
            healthy_retry_policy: Some(self.healthy_retry_policy.clone().unwrap_or_default()),
            throttle_policy: throttle,
            request_policy: request
                .or_else(|| Some(RequestPolicy { header_content_type: Some(DEFAULT_CONTENT_TYPE.to_owned()) })),
            ..self.clone()
        }
    }

    /// The seconds before each of the tries after the first.
    pub fn delays(&self) -> Vec<f64> {
        self.healthy_retry_policy.clone().unwrap_or_default().delays()
    }

    /// The most messages a second, when it bounds them.
    pub fn most_a_second(&self) -> Option<u32> {
        self.throttle_policy.as_ref()?.max_receives_per_second
    }

    /// What a request with one of the topic's messages says its body is.
    pub fn content_type(&self) -> &str {
        let said = self.request_policy.as_ref().and_then(|policy| policy.header_content_type.as_deref());
        said.unwrap_or(DEFAULT_CONTENT_TYPE)
    }

    /// Its text, in SNS's order.
    pub fn text(&self) -> String {
        serde_json::to_string(self).expect("a policy of texts and numbers")
    }
}

/// How a topic without a policy of its own delivers, as SNS says it: EffectiveDeliveryPolicy, SNS's defaults.
pub fn of_a_topic() -> String {
    let defaults = serde_json::to_string(&RetryPolicy::default()).expect("a policy of numbers");
    format!(
        r#"{{"http":{{"defaultHealthyRetryPolicy":{defaults},"disableSubscriptionOverrides":false,"defaultRequestPolicy":{{"headerContentType":"{DEFAULT_CONTENT_TYPE}"}}}}}}"#
    )
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn table() -> Value {
        serde_json::from_str(include_str!("../../BE/src/topics/delivery-policy-examples.json")).unwrap()
    }

    fn cases(table: &Value, kind: &str) -> Vec<Value> {
        table[kind].as_array().unwrap().clone()
    }

    #[test]
    fn tries_again_after_the_delays_the_backend_waits() {
        for case in cases(&table(), "delays") {
            let policy = DeliveryPolicy::of(&json!({ "healthyRetryPolicy": case["policy"] }), false).unwrap();
            let delays: Vec<f64> = policy.delays().iter().map(|delay| (delay * 10.0).round() / 10.0).collect();
            let expected: Vec<f64> = serde_json::from_value(case["delays"].clone()).unwrap();
            assert_eq!(delays, expected, "{}", case["title"]);
        }
    }

    #[test]
    fn a_subscriptions_policy_is_in_effect_with_snss_defaults_for_what_it_leaves_out() {
        // A template gives no topic a policy: the cases whose topic has one are the backend's alone.
        let table = table();
        let cases = cases(&table, "ofASubscription").into_iter().filter(|case| case["topic"].is_null());
        let mut count = 0;
        for case in cases {
            let policy = DeliveryPolicy::of(&case["sent"], case["raw"] == true).unwrap();
            let effective: Value = serde_json::from_str(&policy.in_effect().text()).unwrap();
            assert_eq!(effective, case["effective"], "{}", case["title"]);
            count += 1;
        }
        assert_eq!(count, 1);
        assert_eq!(
            DeliveryPolicy::default().in_effect().text(),
            r#"{"healthyRetryPolicy":{"minDelayTarget":20,"maxDelayTarget":20,"numRetries":3,"numMaxDelayRetries":0,"numNoDelayRetries":0,"numMinDelayRetries":0,"backoffFunction":"linear"},"sicklyRetryPolicy":null,"throttlePolicy":null,"requestPolicy":{"headerContentType":"text/plain; charset=UTF-8"},"guaranteed":false}"#
        );
    }

    #[test]
    fn refuses_what_the_backend_refuses_of_a_subscription() {
        let mut count = 0;
        for case in
            cases(&table(), "refused").iter().filter(|case| case["of"] == "subscription" && !case["sent"].is_string())
        {
            let why = DeliveryPolicy::of(&case["sent"], case["raw"] == true).expect_err(&case["title"].to_string());
            assert!(!why.is_empty(), "{}", case["title"]);
            count += 1;
        }
        assert_eq!(count, 17);
    }
}
