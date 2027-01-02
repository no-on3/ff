//! AWS's Query protocol, which SNS speaks in every SDK, and SQS in those from before November 2023, as FF's backend
//! reads and writes it (`BE/src/common/query-protocol.ts`): a request is a form, the operation in Action and its input
//! flattened into the names, a list's entries and a map's numbered from 1 (`TagKeys.member.1`,
//! `Attributes.entry.1.key`); an answer is XML in the service's namespace, with the request's ID in it. SQS's lists and
//! maps are flat: nothing stands between the name and the number (`TagKey.1`, `Attribute.1.Name`).

use std::collections::BTreeMap;

use super::s3::xml::{XML_DECLARATION, escape_xml};
use crate::sigv4::decode_escapes;

/// The most parameters a request has, and the deepest name read: FF's own.
const MAX_PARAMETERS: usize = 10_000;
const MAX_DEPTH: usize = 10;

/// A form that can't be read, or an input it doesn't hold as the operation has it.
#[derive(Debug, PartialEq)]
pub enum InputError {
    Malformed(String),
    /// The parameter that isn't there.
    Missing(String),
    Invalid(String),
}

/// A request's input, or a part of it: a value, and what is under it by name.
#[derive(Debug, Default)]
pub struct Input {
    /// This part's own name in the request, as a refusal names it.
    name: String,
    /// Whether the form's lists and maps are flat.
    flat: bool,
    value: Option<String>,
    parts: BTreeMap<String, Input>,
}

/// A text from the client in a refusal: its first 100 characters, quoted.
fn shown(text: &str) -> String {
    let short: String = text.chars().take(100).collect();
    let more = if short.len() < text.len() { "…" } else { "" };
    serde_json::Value::from(format!("{short}{more}")).to_string()
}

impl Input {
    /// A form, or a query string, read whole; one with a name given twice is refused, as either could be the one meant.
    pub fn read(form: &str) -> Result<Input, InputError> {
        Input::default().filled(form)
    }

    /// The same for a form whose lists and maps are flat.
    pub fn read_flat(form: &str) -> Result<Input, InputError> {
        Input { flat: true, ..Input::default() }.filled(form)
    }

    fn filled(mut self, form: &str) -> Result<Input, InputError> {
        let pairs: Vec<&str> = form.split('&').filter(|pair| !pair.is_empty()).take(MAX_PARAMETERS + 1).collect();
        if pairs.len() > MAX_PARAMETERS {
            return Err(InputError::Malformed(format!("The request has more than {MAX_PARAMETERS} parameters.")));
        }
        let decoded = |text: &str| decode_escapes(&text.replace('+', " "));
        for pair in pairs {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            let name = decoded(name);
            let part = self.part(&name)?;
            if part.value.is_some() {
                return Err(InputError::Malformed(format!("The request gives {} twice.", shown(&name))));
            }
            part.value = Some(decoded(value));
        }
        Ok(self)
    }

    /// The part of that name, made when it isn't there.
    fn part(&mut self, name: &str) -> Result<&mut Input, InputError> {
        let names: Vec<&str> = name.split('.').collect();
        if names.len() > MAX_DEPTH || names.contains(&"") {
            let message = format!("The request names a parameter {}, which no operation has.", shown(name));
            return Err(InputError::Malformed(message));
        }
        let mut part = self;
        for one in names {
            let (name, flat) = (part.named(one), part.flat);
            part = part.parts.entry(one.to_owned()).or_insert_with(|| Input { name, flat, ..Input::default() });
        }
        Ok(part)
    }

    /// A parameter under this part, as the request names it.
    fn named(&self, name: &str) -> String {
        if self.name.is_empty() { name.to_owned() } else { format!("{}.{name}", self.name) }
    }

    /// A parameter's text; none when it isn't there.
    pub fn text(&self, name: &str) -> Option<&str> {
        self.parts.get(name)?.value.as_deref()
    }

    /// This part's own text, empty when it has none, as AWS's CLI sends an empty one.
    pub fn held(&self) -> &str {
        self.value.as_deref().unwrap_or_default()
    }

    /// A parameter's text, which must be there; it may be empty.
    pub fn required(&self, name: &str) -> Result<&str, InputError> {
        self.text(name).ok_or_else(|| InputError::Missing(self.named(name)))
    }

    /// A list's entries in their numbers' order, `most` at most; none when it isn't there.
    pub fn list(&self, name: &str, most: usize) -> Result<Vec<&Input>, InputError> {
        self.entries(name, "member", most)
    }

    /// A list of texts.
    pub fn texts(&self, name: &str, most: usize) -> Result<Vec<&str>, InputError> {
        let text = |entry: &Input| InputError::Invalid(format!("{} must be a text.", entry.name));
        self.list(name, most)?.into_iter().map(|entry| entry.value.as_deref().ok_or_else(|| text(entry))).collect()
    }

    /// A map's entries, each under its key, a text of the name `key`, with the part named `value` that holds its
    /// value, if it is there. A key given twice is refused.
    pub fn map(
        &self,
        name: &str,
        most: usize,
        key: &str,
        value: &str,
    ) -> Result<Vec<(&str, Option<&Input>)>, InputError> {
        let mut map: Vec<(&str, Option<&Input>)> = Vec::new();
        for entry in self.entries(name, "entry", most)? {
            let named = entry.required(key)?;
            if map.iter().any(|(known, _)| *known == named) {
                return Err(InputError::Invalid(format!("{} names {} twice.", self.named(name), shown(named))));
            }
            map.push((named, entry.parts.get(value)));
        }
        Ok(map)
    }

    /// What is under `<name>.<kind>.<number>`, or `<name>.<number>` in a flat form, by number; a flat list of one may
    /// leave its number out, as boto 2 does.
    fn entries(&self, name: &str, kind: &str, most: usize) -> Result<Vec<&Input>, InputError> {
        let Some(part) = self.parts.get(name) else { return Ok(Vec::new()) };
        if self.flat && !part.parts.keys().any(|number| number.starts_with(|first: char| first.is_ascii_digit())) {
            return Ok(vec![part]);
        }
        let (listed, within) = match self.flat {
            true => (Some(part), self.named(name)),
            false => (part.parts.get(kind), format!("{}.{kind}", self.named(name))),
        };
        let Some(listed) = listed else { return Ok(Vec::new()) };
        let mut numbered = Vec::new();
        for (number, entry) in &listed.parts {
            let digits = number.len() <= 9 && number.bytes().all(|byte| byte.is_ascii_digit());
            match number.parse::<u32>() {
                Ok(place) if digits && !number.starts_with('0') => numbered.push((place, entry)),
                _ => {
                    let message = format!("{within}.{number} isn't a numbered entry.");
                    return Err(InputError::Malformed(message));
                }
            }
        }
        if numbered.len() > most {
            let message = format!("{} has {} entries, and may have {most}.", self.named(name), numbered.len());
            return Err(InputError::Invalid(message));
        }
        numbered.sort_by_key(|(place, _)| *place);
        Ok(numbered.into_iter().map(|(_, entry)| entry).collect())
    }
}

/// What an answer holds: a text, a list, a map of texts, or a structure, in its members' order.
#[derive(Debug)]
pub enum Output {
    Text(String),
    List(Vec<Output>),
    Map(Vec<(&'static str, String)>),
    Structure(Vec<(&'static str, Output)>),
    /// Elements written already, each by `text_element` or around one: an answer's whose lists are flat.
    Elements(String),
}

impl From<&str> for Output {
    fn from(text: &str) -> Self {
        Output::Text(text.to_owned())
    }
}

impl From<String> for Output {
    fn from(text: String) -> Self {
        Output::Text(text)
    }
}

/// A text made safe in an answer. A carriage return is escaped too: a parser would read one before a line feed as the
/// line feed alone. What XML can't hold, which a refusal may repeat from a request, is replaced.
fn text(held: &str) -> String {
    let can_hold = |one: char| matches!(one, '\t' | '\n' | '\r' | ' '..='\u{FFFD}' | '\u{10000}'..);
    let held: String = held.chars().map(|one| if can_hold(one) { one } else { '\u{FFFD}' }).collect();
    escape_xml(&held).replace('\r', "&#13;")
}

/// An element that holds a text.
pub fn text_element(name: &str, held: &str) -> String {
    format!("<{name}>{}</{name}>", text(held))
}

/// An element of an answer.
fn element(name: &str, value: &Output) -> String {
    let inside: String = match value {
        Output::Text(held) => text(held),
        Output::List(entries) => entries.iter().map(|entry| element("member", entry)).collect(),
        Output::Map(entries) => entries
            .iter()
            .map(|(key, held)| format!("<entry><key>{}</key><value>{}</value></entry>", text(key), text(held)))
            .collect(),
        Output::Structure(members) => members.iter().map(|(member, held)| element(member, held)).collect(),
        Output::Elements(written) => written.clone(),
    };
    format!("<{name}>{inside}</{name}>")
}

/// An operation's answer: its result, when the operation has one, then the request's ID.
pub fn answer(namespace: &str, operation: &str, result: Option<&Output>, request_id: &str) -> String {
    let result = result.map(|result| element(&format!("{operation}Result"), result)).unwrap_or_default();
    let metadata = element("ResponseMetadata", &Output::Structure(vec![("RequestId", request_id.into())]));
    format!("{XML_DECLARATION}<{operation}Response xmlns=\"{namespace}\">{result}{metadata}</{operation}Response>")
}

/// A refusal: whose fault it is, its code, which AWS's tools name the error by, and its message.
pub fn error(namespace: &str, fault: &str, code: &str, message: &str, request_id: &str) -> String {
    let refused = vec![("Type", fault.into()), ("Code", code.into()), ("Message", message.into())];
    format!(
        "{XML_DECLARATION}<ErrorResponse xmlns=\"{namespace}\">{}{}</ErrorResponse>",
        element("Error", &Output::Structure(refused)),
        element("RequestId", &request_id.into())
    )
}

#[cfg(test)]
pub mod tests {
    use serde_json::{Value, json};

    use super::*;

    /// An operation's input as the backend's tables write it, a list under `member` and a map under `entry`, as the
    /// form a client sends.
    pub fn form(operation: &str, input: &Value) -> String {
        fn added(form: &mut String, name: &str, value: &Value) {
            let under = |part: &str| format!("{name}.{part}");
            match value {
                Value::Object(members) => members.iter().for_each(|(member, held)| added(form, &under(member), held)),
                Value::Array(entries) => {
                    entries.iter().enumerate().for_each(|(at, held)| added(form, &under(&(at + 1).to_string()), held))
                }
                held => {
                    let text = held.as_str().map_or_else(|| held.to_string(), str::to_owned);
                    form.push_str(&format!("&{name}={}", crate::sigv4::uri_encode(&text, false)));
                }
            }
        }
        let mut form = format!("Action={operation}&Version=2010-03-31");
        for (name, value) in input.as_object().into_iter().flatten() {
            added(&mut form, name, value);
        }
        form
    }

    #[test]
    fn reads_a_form_its_lists_and_maps_in_their_numbers_order_wherever_they_stand_in_it() {
        let written = form(
            "Publish",
            &json!({ "Message": "one & two = 3+\né", "Tags": { "member": [{ "Key": "a" }, { "Key": "b" }] } }),
        );
        let more = "&M.entry.10.Name=last&M.entry.2.Name=first&M.entry.2.Value.StringValue=v&Empty=&Spaced=a+b%20c";
        let input = Input::read(&format!("{written}{more}")).unwrap();

        assert_eq!(input.text("Message"), Some("one & two = 3+\né"));
        assert_eq!((input.text("Empty"), input.text("Spaced")), (Some(""), Some("a b c")));
        let keys: Vec<_> = input.list("Tags", 5).unwrap().iter().map(|tag| tag.required("Key").unwrap()).collect();
        assert_eq!(keys, ["a", "b"]);
        let map = input.map("M", 5, "Name", "Value").unwrap();
        assert_eq!(map.iter().map(|(name, _)| *name).collect::<Vec<_>>(), ["first", "last"]);
        assert_eq!((map[0].1.unwrap().text("StringValue"), map[1].1.is_none()), (Some("v"), true));
        assert!(input.list("Absent", 5).unwrap().is_empty());
    }

    #[test]
    fn refuses_a_form_it_cant_read_and_an_input_that_isnt_the_operations_saying_where() {
        let malformed = |form: &str| Input::read(form).map(|_| ()).unwrap_err();
        let says = |message: &str| InputError::Malformed(message.to_owned());
        assert_eq!(malformed("a=1&a=2"), says("The request gives \"a\" twice."));
        assert_eq!(malformed("a..b=1"), says("The request names a parameter \"a..b\", which no operation has."));
        let many = "a=1&".repeat(MAX_PARAMETERS + 1);
        assert_eq!(malformed(&many), says("The request has more than 10000 parameters."));

        let input = Input::read("L.member.0=a&M.entry.1.key=a&M.entry.2.key=a&N.member.1=a&N.member.2=b").unwrap();
        assert_eq!(input.list("L", 5).unwrap_err(), says("L.member.0 isn't a numbered entry."));
        assert_eq!(
            input.map("M", 5, "key", "value").unwrap_err(),
            InputError::Invalid("M names \"a\" twice.".to_owned())
        );
        assert_eq!(input.list("N", 1).unwrap_err(), InputError::Invalid("N has 2 entries, and may have 1.".to_owned()));
        let missing = input.list("N", 2).unwrap()[0].required("Id").unwrap_err();
        assert_eq!(missing, InputError::Missing("N.member.1.Id".to_owned()));
    }

    #[test]
    fn reads_a_flat_form_a_list_of_one_with_its_number_or_without() {
        let form = "TagKey.10=b&TagKey.2=a&A.1.Name=x&A.1.Value.Type=t&One=alone&B.Name=y&C.0=a&C.1=b";
        let input = Input::read_flat(form).unwrap();

        assert_eq!(input.texts("TagKey", 5).unwrap(), ["a", "b"]);
        let map = input.map("A", 5, "Name", "Value").unwrap();
        assert_eq!((map[0].0, map[0].1.unwrap().text("Type")), ("x", Some("t")));
        assert_eq!(input.texts("One", 5).unwrap(), ["alone"]);
        assert_eq!(input.map("B", 5, "Name", "Value").unwrap()[0].0, "y");
        let malformed = InputError::Malformed("C.0 isn't a numbered entry.".to_owned());
        assert_eq!(input.list("C", 5).unwrap_err(), malformed);
        assert!(input.texts("Absent", 5).unwrap().is_empty());
        assert_eq!(text_element("Message", "a\u{1}<b>\u{FFFF}"), "<Message>a\u{FFFD}&#60;b&#62;\u{FFFD}</Message>");
    }

    #[test]
    fn writes_an_answer_and_a_refusal_as_the_backend_does() {
        let result = Output::Structure(vec![
            ("Attributes", Output::Map(vec![("DisplayName", "Orders & co\r\n".into())])),
            ("Topics", Output::List(vec![Output::Structure(vec![("TopicArn", "a".into())])])),
        ]);
        assert_eq!(
            answer("http://sns", "Read", Some(&result), "id"),
            format!(
                "{XML_DECLARATION}<ReadResponse xmlns=\"http://sns\"><ReadResult><Attributes><entry><key>DisplayName</key>\
                 <value>Orders &#38; co&#13;\n</value></entry></Attributes><Topics><member><TopicArn>a</TopicArn></member>\
                 </Topics></ReadResult><ResponseMetadata><RequestId>id</RequestId></ResponseMetadata></ReadResponse>"
            )
        );
        assert!(answer("http://sns", "Set", None, "id").contains("\"><ResponseMetadata>"));
        assert_eq!(
            error("http://sns", "Sender", "NotFound", "Topic does not exist", "id"),
            format!(
                "{XML_DECLARATION}<ErrorResponse xmlns=\"http://sns\"><Error><Type>Sender</Type><Code>NotFound</Code>\
                 <Message>Topic does not exist</Message></Error><RequestId>id</RequestId></ErrorResponse>"
            )
        );
    }
}
