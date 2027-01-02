//! Lambda's FilterCriteria for a queue, which of its messages the function that reads it is called with, the others
//! deleted without a call, as FF's backend reads them (BE/src/event-sources/filter-criteria.ts): each filter one of
//! EventBridge's patterns, held against the message's record as the function would get it, its body read as JSON when it
//! is some; a message is given to the function when any of the filters takes it. The cases of both are one table.

use serde_json::Value;

use crate::filter_policy::{Filter, Verdict, Work};

/// Lambda's most filters for a mapping, as an account has without asking for more, and its most characters in one.
pub const MAX_FILTERS: usize = 5;
pub const MAX_PATTERN_LENGTH: usize = 4096;

/// What a pattern calls a message's body, and what its keys begin with.
const BODY: &str = "body";
const IN_BODY: &str = "body.";

/// A pattern read from its text; None for the empty one, which every message satisfies. Refused as FF's API refuses it:
/// in Lambda's words, and after them what is wrong, which Lambda doesn't say.
fn read(pattern: &str) -> Result<Option<Filter>, String> {
    let refused = |why: String| format!("Invalid filter pattern definition. {why}");
    let pattern = serde_json::from_str(pattern).map_err(|_| refused("failed to parse JSON.".to_owned()))?;
    Filter::of_pattern(&pattern).map_err(refused)
}

/// Why FF's API refuses a pattern, if it does.
pub fn pattern_problem(pattern: &str) -> Option<String> {
    // Counted as the API counts a text's length.
    if pattern.encode_utf16().count() > MAX_PATTERN_LENGTH {
        return Some(format!("{MAX_PATTERN_LENGTH} characters at most, as Lambda's"));
    }
    read(pattern).err()
}

/// A mapping's filters: which messages its function gets.
#[derive(Debug)]
pub struct MessageFilter(Vec<Option<Filter>>);

impl MessageFilter {
    /// The filters of these patterns, which `pattern_problem` took.
    pub fn of(patterns: &[String]) -> Self {
        Self(patterns.iter().map(|pattern| read(pattern).unwrap_or_default()).collect())
    }

    /// Whether the function gets a message, by its record. One too long to go through is given to it: what the filters
    /// say of it can't be told, and a message is never deleted on a guess.
    pub fn takes(&self, record: &Value) -> bool {
        if self.0.is_empty() {
            return true;
        }
        let parsed = record[BODY].as_str().and_then(|body| serde_json::from_str::<Value>(body).ok());
        let parsed = parsed.filter(|body| body.is_object() || body.is_array());
        // What a filter says of the body fits how the body is written, as Lambda's guide has it: a pattern for the keys
        // of a JSON body takes no other text, and one for a plain text takes no JSON object or array.
        let is_json = parsed.is_some();
        let counts = |path: &str| if is_json { path != BODY } else { !path.starts_with(IN_BODY) };
        let mut message = record.clone();
        if let Some(parsed) = parsed {
            message[BODY] = parsed;
        }
        let mut work = Work::default();
        let mut takes = |filter: &Filter| filter.verdict_among(&message, &mut work, counts) != Verdict::Unwanted;
        self.0.iter().any(|filter| filter.as_ref().is_none_or(&mut takes))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Map, json};

    use super::*;

    /// The backend's table, AWS's recorded answers among its cases.
    fn table() -> Value {
        serde_json::from_str(include_str!("../../BE/src/event-sources/filter-criteria-examples.json")).unwrap()
    }

    /// A message as the table gives one, in the record a function gets.
    fn record(sent: &Value) -> Value {
        let attribute = |(name, attribute): (&String, &Value)| {
            let value = json!({
                "stringValue": attribute["StringValue"],
                "stringListValues": [],
                "binaryListValues": [],
                "dataType": attribute["DataType"],
            });
            (name.clone(), value)
        };
        let attributes = sent["messageAttributes"].as_object().into_iter().flatten().map(attribute);
        json!({
            "messageId": "2f9c2a4e-0000-4000-8000-000000000001",
            "body": sent["body"],
            "attributes": { "ApproximateReceiveCount": "1" },
            "messageAttributes": attributes.collect::<Map<_, _>>(),
            "eventSource": "aws:sqs",
            "eventSourceARN": "arn:aws:sqs:tn-tunis-1:000000000001:orders",
            "awsRegion": "tn-tunis-1",
        })
    }

    #[test]
    fn a_function_gets_the_messages_the_backends_table_says() {
        let table = table();
        let cases = table["cases"].as_array().unwrap();
        assert!(cases.len() >= 18, "{}", cases.len());
        for case in cases {
            let patterns: Vec<String> = case["patterns"].as_array().unwrap().iter().map(Value::to_string).collect();
            assert!(patterns.iter().all(|pattern| pattern_problem(pattern).is_none()), "{}", case["title"]);
            let filter = MessageFilter::of(&patterns);
            for (kind, taken) in [("taken", true), ("left", false)] {
                for sent in case[kind].as_array().unwrap() {
                    assert_eq!(filter.takes(&record(sent)), taken, "{}: {sent}", case["title"]);
                }
            }
        }
        assert!(MessageFilter::of(&[]).takes(&record(&json!({ "body": "hello" }))));
    }

    #[test]
    fn a_pattern_is_refused_in_the_apis_words() {
        for case in table()["refused"].as_array().unwrap() {
            let reason = case["reason"].as_str().unwrap();
            assert_eq!(
                pattern_problem(case["pattern"].as_str().unwrap()),
                Some(format!("Invalid filter pattern definition. {reason}"))
            );
        }
        let long = json!({ "body": [ "é".repeat(MAX_PATTERN_LENGTH - r#"{"body":[""]}"#.len()) ] }).to_string();
        assert_eq!(pattern_problem(&long), None);
        assert_eq!(pattern_problem(&format!("{long} ")).unwrap(), "4096 characters at most, as Lambda's");
    }

    #[test]
    fn a_message_too_long_to_go_through_is_given_to_the_function() {
        let filter = MessageFilter::of(&[r#"{"body": {"key": ["never"]}}"#.to_owned()]);
        let holding = |count: usize| record(&json!({ "body": json!({ "key": vec![1; count] }).to_string() }));
        assert!(!filter.takes(&holding(1000)));
        assert!(filter.takes(&holding(500_000)));
    }

    #[test]
    fn the_limits_are_the_apis() {
        let source = include_str!("../../BE/src/event-sources/filter-criteria.ts");
        for (name, limit) in [("MAX_FILTERS", MAX_FILTERS), ("MAX_PATTERN_LENGTH", MAX_PATTERN_LENGTH)] {
            assert!(source.contains(&format!("export const {name} = {limit};")), "{name}");
        }
    }
}
