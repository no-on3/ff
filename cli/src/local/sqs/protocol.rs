//! The two ways a request to SQS is written, and its answer, as FF's backend has them (`BE/src/queues/sqs-protocols.ts`):
//! JSON, which AWS's SDKs and CLI speak since November 2023, the operation in `X-Amz-Target`; and Query, the older one,
//! a form with the operation in `Action`, answered in XML. The operations take and give the JSON protocol's input and
//! output. Its cases are `BE/src/queues/sqs-query-examples.json`'s, which the backend's tests read too.

use serde_json::{Map, Value, json};

use super::{SqsError, invalid_parameter, missing_parameter};
use crate::local::http::{Request, Response};
use crate::local::query::{self, Input, InputError, Output, text_element};

const JSON_TYPE: &str = "application/x-amz-json-1.0";
/// Before the operation's name in the JSON protocol's target.
pub const TARGET_PREFIX: &str = "AmazonSQS.";

const FORM_TYPE: &str = "application/x-www-form-urlencoded";
const NAMESPACE: &str = "http://queue.amazonaws.com/doc/2012-11-05/";
/// The version of SQS's API that FF answers, its last; a request by hand may leave it out.
const API_VERSION: &str = "2012-11-05";
/// The most entries a list or a map of a form has: as many as a form has parameters.
const ANY_NUMBER: usize = usize::MAX;

/// The operations of that version: those whose answer holds a result, be it empty, and those whose answer holds none.
const WITH_RESULT: [&str; 14] = [
    "CancelMessageMoveTask",
    "ChangeMessageVisibilityBatch",
    "CreateQueue",
    "DeleteMessageBatch",
    "GetQueueAttributes",
    "GetQueueUrl",
    "ListDeadLetterSourceQueues",
    "ListMessageMoveTasks",
    "ListQueues",
    "ListQueueTags",
    "ReceiveMessage",
    "SendMessage",
    "SendMessageBatch",
    "StartMessageMoveTask",
];
const WITHOUT_RESULT: [&str; 9] = [
    "AddPermission",
    "ChangeMessageVisibility",
    "DeleteMessage",
    "DeleteQueue",
    "PurgeQueue",
    "RemovePermission",
    "SetQueueAttributes",
    "TagQueue",
    "UntagQueue",
];

/// The parameters that are a text in both protocols, by the same name; those that are a whole number in JSON; and the
/// lists of texts, by their entries' name in a form.
const TEXTS: [&str; 15] = [
    "QueueUrl",
    "QueueName",
    "QueueNamePrefix",
    "QueueOwnerAWSAccountId",
    "NextToken",
    "Label",
    "Id",
    "ReceiptHandle",
    "MessageBody",
    "MessageGroupId",
    "MessageDeduplicationId",
    "ReceiveRequestAttemptId",
    "SourceArn",
    "DestinationArn",
    "TaskHandle",
];
const NUMBERS: [&str; 6] = [
    "DelaySeconds",
    "MaxNumberOfMessages",
    "VisibilityTimeout",
    "WaitTimeSeconds",
    "MaxResults",
    "MaxNumberOfMessagesPerSecond",
];
const LISTS: [(&str, &str); 6] = [
    ("AttributeName", "AttributeNames"),
    ("MessageAttributeName", "MessageAttributeNames"),
    ("MessageSystemAttributeName", "MessageSystemAttributeNames"),
    ("TagKey", "TagKeys"),
    ("AWSAccountId", "AWSAccountIds"),
    ("ActionName", "Actions"),
];

/// Whether a path is a queue's: `/<account>/<name>`, the account's twelve digits.
pub fn is_queue_path(path: &str) -> bool {
    let (account, name) = path.strip_prefix('/').and_then(|path| path.split_once('/')).unwrap_or_default();
    let is_name = !name.is_empty() && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_-.".contains(&byte));
    account.len() == 12 && account.bytes().all(|byte| byte.is_ascii_digit()) && is_name
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Protocol {
    Json,
    Query,
}

impl Protocol {
    /// The protocol a request is written in; none for a request in neither.
    pub fn of(request: &Request) -> Option<Self> {
        let content_type = request.header("content-type").unwrap_or_default().to_ascii_lowercase();
        let is_post = request.method == "POST";
        let has_target = request.header("x-amz-target").is_some_and(|target| target.starts_with(TARGET_PREFIX));
        if is_post && has_target && content_type.starts_with(JSON_TYPE) {
            return Some(Protocol::Json);
        }
        let (_, query) = request.target.split_once('?').unwrap_or_default();
        let is_asked = (is_post || request.method == "GET") && query.split('&').any(|pair| pair.starts_with("Action="));
        (is_asked || is_post && content_type.starts_with(FORM_TYPE)).then_some(Protocol::Query)
    }

    /// The most a request's body holds: a batch of messages of 1 MiB together, in JSON, binary attributes in base64;
    /// or in a form, where a byte that isn't a plain letter is three.
    pub fn max_body_bytes(self) -> usize {
        match self {
            Protocol::Json => 3 * 1024 * 1024,
            Protocol::Query => 4 * 1024 * 1024,
        }
    }

    /// The operation a request asks for, and its input as the JSON protocol has it.
    pub fn read(self, request: &Request) -> Result<(String, Value), SqsError> {
        match self {
            Protocol::Json => {
                let target = request.header("x-amz-target").unwrap_or_default();
                let operation = target.strip_prefix(TARGET_PREFIX).unwrap_or_default().to_owned();
                let not_json = |_| invalid_parameter("The request body is not JSON.");
                let input = match request.body.is_empty() {
                    true => json!({}),
                    false => serde_json::from_slice(&request.body).map_err(not_json)?,
                };
                match input.is_object() {
                    true => Ok((operation, input)),
                    false => Err(invalid_parameter("The request body must be a JSON object.")),
                }
            }
            Protocol::Query => read_form(request),
        }
    }

    pub fn answer(self, operation: &str, output: &Value, request_id: &str) -> Response {
        match self {
            Protocol::Json => json_response(200, output, Vec::new()),
            Protocol::Query => {
                let result =
                    (!WITHOUT_RESULT.contains(&operation)).then(|| Output::Elements(written(operation, output)));
                xml_response(200, query::answer(NAMESPACE, operation, result.as_ref(), request_id))
            }
        }
    }

    /// An error: in JSON, by SQS's two names for it, the body's `__type` and the `x-amzn-query-error` header, which
    /// boto3 and the AWS CLI read; in the older protocol by its older name, a throttled request and a limit at 403.
    pub fn refusal(self, error: &SqsError, request_id: &str) -> Response {
        let (code, fault) = (error.query_code(), error.fault());
        match self {
            Protocol::Json => {
                let document =
                    json!({ "__type": format!("com.amazonaws.sqs#{}", error.kind), "message": error.message });
                json_response(error.status, &document, vec![("x-amzn-query-error".into(), format!("{code};{fault}"))])
            }
            Protocol::Query => {
                let (status, message) = match error.kind {
                    "RequestThrottled" | "OverLimit" => (403, error.message.as_str()),
                    "QueueDoesNotExist" => (error.status, "The specified queue does not exist for this wsdl version."),
                    _ => (error.status, error.message.as_str()),
                };
                xml_response(status, query::error(NAMESPACE, fault, &code, message, request_id))
            }
        }
    }
}

fn json_response(status: u16, document: &Value, more: Vec<(String, String)>) -> Response {
    let mut headers = vec![("content-type".into(), JSON_TYPE.into())];
    headers.extend(more);
    Response { status, headers, body: document.to_string().into_bytes() }
}

fn xml_response(status: u16, body: String) -> Response {
    Response { status, headers: vec![("content-type".into(), "text/xml".into())], body: body.into_bytes() }
}

impl From<InputError> for SqsError {
    fn from(error: InputError) -> Self {
        match error {
            InputError::Missing(name) => missing_parameter(&name),
            InputError::Malformed(message) | InputError::Invalid(message) => invalid_parameter(message),
        }
    }
}

/// The operation a form names, in the body or after the `?`, and its input; the queue in `QueueUrl`, or the path the
/// request is sent to, its URL's.
fn read_form(request: &Request) -> Result<(String, Value), SqsError> {
    let (path, query) = request.target.split_once('?').unwrap_or((request.target.as_str(), ""));
    let form = if request.body.is_empty() { query.into() } else { String::from_utf8_lossy(&request.body) };
    let form = Input::read_flat(&form)?;
    let operation = form.text("Action").filter(|operation| !operation.is_empty());
    let operation = operation.ok_or_else(|| missing_parameter("Action"))?;
    let short = |text: &str, most: usize| text.chars().take(most).collect::<String>();
    let version = form.text("Version").unwrap_or(API_VERSION);
    if version != API_VERSION {
        let version = short(version, 20);
        let message = format!("FF's SQS endpoint answers the version {API_VERSION} of SQS's API, not {version}.");
        return Err(SqsError::new(400, "InvalidAction", message));
    }
    if !WITH_RESULT.contains(&operation) && !WITHOUT_RESULT.contains(&operation) {
        let message = format!("The action {} is not valid for this endpoint.", short(operation, 100));
        return Err(SqsError::new(400, "InvalidAction", message));
    }
    let mut input = members_of(operation, &form)?;
    if !input.contains_key("QueueUrl") && is_queue_path(path) {
        input.insert("QueueUrl".into(), path.into());
    }
    Ok((operation.to_owned(), input.into()))
}

/// A form's parameters, or those of a batch's entry, as the JSON protocol's members. What no operation has is left
/// out, as SQS leaves it; a list or a map the form doesn't name is absent.
fn members_of(operation: &str, form: &Input) -> Result<Map<String, Value>, SqsError> {
    let mut members = Map::new();
    for name in TEXTS {
        if let Some(text) = form.text(name) {
            members.insert(name.into(), text.into());
        }
    }
    for name in NUMBERS {
        if let Some(text) = form.text(name) {
            members.insert(name.into(), number_of(text));
        }
    }
    for (entry, name) in LISTS {
        let texts = form.texts(entry, ANY_NUMBER)?;
        if !texts.is_empty() {
            members.insert(name.into(), texts.into());
        }
    }
    // CreateQueue alone spells its tags in lower case, in JSON.
    let tags = if operation == "CreateQueue" { "tags" } else { "Tags" };
    let maps = [
        ("Attributes", texts_by(form, "Attribute", "Name")?),
        (tags, texts_by(form, "Tag", "Key")?),
        ("MessageAttributes", attributes_in(form, "MessageAttribute")?),
        ("MessageSystemAttributes", attributes_in(form, "MessageSystemAttribute")?),
    ];
    for (name, map) in maps {
        if !map.is_empty() {
            members.insert(name.into(), map.into());
        }
    }
    let entries = form.list(&format!("{operation}RequestEntry"), ANY_NUMBER)?;
    if !entries.is_empty() {
        let entries: Result<Vec<Value>, SqsError> =
            entries.into_iter().map(|entry| Ok(members_of("", entry)?.into())).collect();
        members.insert("Entries".into(), entries?.into());
    }
    Ok(members)
}

/// A whole number as JSON has it; any other text as it is, which the operation refuses as SQS does.
fn number_of(text: &str) -> Value {
    let digits = text.strip_prefix('-').unwrap_or(text);
    let is_number = (1..=15).contains(&digits.len()) && digits.bytes().all(|byte| byte.is_ascii_digit());
    text.parse::<i64>().ok().filter(|_| is_number).map_or_else(|| text.into(), Value::from)
}

/// A map of texts, each under the text of the name `key`.
fn texts_by(form: &Input, name: &str, key: &str) -> Result<Map<String, Value>, SqsError> {
    let entries = form.map(name, ANY_NUMBER, key, "Value")?;
    Ok(entries.into_iter().map(|(key, value)| (key.to_owned(), value.map_or("", Input::held).into())).collect())
}

/// Message attributes: each by its name, with its type and its value, binary in base64 as in JSON.
fn attributes_in(form: &Input, name: &str) -> Result<Map<String, Value>, SqsError> {
    let mut attributes = Map::new();
    for (attribute, value) in form.map(name, ANY_NUMBER, "Name", "Value")? {
        let mut members = Map::new();
        if let Some(value) = value {
            for name in ["DataType", "StringValue", "BinaryValue"] {
                if let Some(text) = value.text(name) {
                    members.insert(name.into(), text.into());
                }
            }
            for (entry, name) in [("StringListValue", "StringListValues"), ("BinaryListValue", "BinaryListValues")] {
                let texts = value.texts(entry, ANY_NUMBER)?;
                if !texts.is_empty() {
                    members.insert(name.into(), texts.into());
                }
            }
        }
        attributes.insert(attribute.to_owned(), members.into());
    }
    Ok(attributes)
}

/// The JSON protocol's output, or an entry of it, as the older one's answer has it: an element for each entry of a
/// list or a map, by the entries' name in XML; the rest texts, numbers and flags, by their own names.
fn written(operation: &str, output: &Value) -> String {
    let result_entry = format!("{operation}ResultEntry");
    let each = |name: &str, value: &Value| -> String {
        let structures = |entry: &str| -> String {
            let list = value.as_array().into_iter().flatten();
            list.map(|one| format!("<{entry}>{}</{entry}>", written(operation, one))).collect()
        };
        let map = |entry: &str, key: &str| -> String {
            let held = |value: &Value| match value.is_object() {
                true => format!("<Value>{}</Value>", written(operation, value)),
                false => text_element("Value", &super::shown(value)),
            };
            let map = value.as_object().into_iter().flatten();
            map.map(|(name, value)| format!("<{entry}>{}{}</{entry}>", text_element(key, name), held(value))).collect()
        };
        match name {
            "QueueUrls" | "queueUrls" => {
                let urls = value.as_array().into_iter().flatten();
                urls.map(|url| text_element("QueueUrl", &super::shown(url))).collect()
            }
            "Attributes" => map("Attribute", "Name"),
            "MessageAttributes" => map("MessageAttribute", "Name"),
            "Tags" => map("Tag", "Key"),
            "Messages" => structures("Message"),
            "Successful" | "Results" => structures(&result_entry),
            "Failed" => structures("BatchResultErrorEntry"),
            name => text_element(name, &super::shown(value)),
        }
    };
    output.as_object().into_iter().flatten().map(|(name, value)| each(name, value)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table() -> Value {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../BE/src/queues/sqs-query-examples.json");
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    fn cases(table: &Value, group: &str) -> Vec<Value> {
        table[group].as_array().unwrap().clone()
    }

    fn text<'a>(case: &'a Value, name: &str) -> &'a str {
        case[name].as_str().unwrap_or_else(|| panic!("no {name} in {case}"))
    }

    fn request(method: &str, target: String, body: &str) -> Request {
        let headers = match method {
            "POST" => vec![("Content-Type".into(), "application/x-www-form-urlencoded; charset=utf-8".into())],
            _ => Vec::new(),
        };
        let (method, protocol) = (method.to_owned(), "HTTP/1.1".to_owned());
        Request { method, target, protocol, headers, body: body.as_bytes().to_vec() }
    }

    /// The case's form, in a body and after the `?`.
    fn requests(case: &Value) -> [Request; 2] {
        let (path, form) = (case["path"].as_str().unwrap_or("/"), text(case, "form"));
        [request("POST", path.to_owned(), form), request("GET", format!("{path}?{form}"), "")]
    }

    #[test]
    fn reads_the_forms_older_clients_send_as_the_backend_does() {
        let table = table();
        let cases = cases(&table, "requests");
        for case in &cases {
            for request in requests(case) {
                assert_eq!(Protocol::of(&request), Some(Protocol::Query), "{}", case["title"]);
                let (operation, input) = Protocol::Query.read(&request).unwrap();
                assert_eq!(
                    (operation.as_str(), &input),
                    (text(case, "operation"), &case["input"]),
                    "{}",
                    case["title"]
                );
            }
        }
        let operations: std::collections::BTreeSet<&str> = cases.iter().map(|case| text(case, "operation")).collect();
        let known: std::collections::BTreeSet<&str> = WITH_RESULT.into_iter().chain(WITHOUT_RESULT).collect();
        assert_eq!(operations, known, "every operation of SQS's");
    }

    #[test]
    fn refuses_the_forms_the_backend_refuses_in_its_words() {
        for case in cases(&table(), "unreadable") {
            let error = Protocol::Query.read(&requests(&case)[0]).unwrap_err();
            let said = json!({ "status": error.status, "code": error.query_code(), "message": error.message });
            assert_eq!(said, case["refused"], "{}", case["title"]);
        }
    }

    /// An answer's elements, each with what it holds, by name: the table has them in the backend's order, and they are
    /// written here by name. Those of one name keep their order, but a map's entries, which have none.
    fn by_name(mut xml: &str) -> Vec<(&str, String)> {
        let mut elements = Vec::new();
        while let Some((name, rest)) = xml.strip_prefix('<').and_then(|rest| rest.split_once('>')) {
            let (inside, rest) = rest.split_once(&format!("</{name}>")).expect("the element ends");
            let inside = if inside.starts_with('<') { format!("{:?}", by_name(inside)) } else { inside.to_owned() };
            elements.push((name, inside));
            xml = rest;
        }
        assert_eq!(xml, "", "elements alone");
        let entry = |(name, inside): &(&str, String)| match *name {
            "Attribute" | "MessageAttribute" | "Tag" => inside.clone(),
            _ => String::new(),
        };
        elements.sort_by_key(|element| (element.0, entry(element)));
        elements
    }

    #[test]
    fn answers_in_the_xml_the_backend_writes() {
        for case in cases(&table(), "answers") {
            let operation = text(&case, "operation");
            let response = Protocol::Query.answer(operation, &case["output"], "r-1");
            let body = String::from_utf8(response.body).unwrap();
            let start =
                format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<{operation}Response xmlns=\"{NAMESPACE}\">");
            let end = format!("<ResponseMetadata><RequestId>r-1</RequestId></ResponseMetadata></{operation}Response>");
            let result = body.strip_prefix(&start).and_then(|rest| rest.strip_suffix(&end)).expect("the answer's own");
            assert_eq!(by_name(result), by_name(text(&case, "result")), "{}", case["title"]);
            assert_eq!((response.status, response.headers[0].1.as_str()), (200, "text/xml"));
        }
    }

    #[test]
    fn answers_an_error_by_its_older_name_at_its_older_status() {
        for case in cases(&table(), "errors") {
            let kind = text(&case, "type").to_owned().leak();
            let status = u16::try_from(case["status"].as_u64().unwrap()).unwrap();
            let refused = &case["refused"];
            let response = Protocol::Query.refusal(&SqsError::new(status, kind, text(&case, "message")), "r-2");
            let body = String::from_utf8(response.body).unwrap();
            let said = [("Type", "Sender"), ("Code", text(refused, "code")), ("Message", text(refused, "message"))]
                .map(|(name, held)| text_element(name, held))
                .concat();
            assert!(
                body.ends_with(&format!("\"><Error>{said}</Error><RequestId>r-2</RequestId></ErrorResponse>")),
                "{body}"
            );
            assert_eq!(json!(response.status), refused["status"], "{}", case["title"]);
        }
    }

    #[test]
    fn tells_the_protocols_and_a_queues_path_from_the_rest() {
        let of = |method: &str, target: &str, headers: &[(&str, &str)]| {
            let headers = headers.iter().map(|(name, value)| ((*name).to_owned(), (*value).to_owned())).collect();
            Protocol::of(&Request { headers, ..request(method, target.to_owned(), "") })
        };
        let json = [("content-type", JSON_TYPE), ("x-amz-target", "AmazonSQS.ListQueues")];
        assert_eq!(of("POST", "/", &json), Some(Protocol::Json));
        assert_eq!(of("POST", "/", &json[..1]), None, "no target");
        assert_eq!(of("GET", "/", &json), None);
        assert_eq!(of("POST", "/?Action=ListQueues", &[]), Some(Protocol::Query));
        assert_eq!(of("PUT", "/?Action=ListQueues", &[]), None);
        assert!(is_queue_path("/000000000001/orders.fifo"));
        for other in ["/", "/orders", "/00000000001/orders", "/000000000001/", "/000000000001/a/b", "/photos/a.png"] {
            assert!(!is_queue_path(other), "{other}");
        }
    }
}
