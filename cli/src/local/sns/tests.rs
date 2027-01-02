//! The topics against the backend's own table, `BE/src/topics/sns-examples.json`, the template's part of each scenario
//! played by these tests; and what only a laptop has: the requests at its one port, its addresses, what it says.

use std::collections::BTreeMap;
use std::sync::mpsc;

use serde_json::{Map, Value, json};

use super::*;
use crate::local::query::tests::form;
use crate::local::sqs::{Caller, QueueSettings};

const REGION: &str = "tn-tunis-1";
const ACCOUNT: &str = "000000000001";
const BASE: &str = "http://127.0.0.1:3700";
/// 2026-11-09T10:00:00Z.
const AT: Millis = 1_794_218_400_000;

fn arn(service: &str, rest: &str) -> String {
    format!("arn:aws:{service}:{REGION}:{ACCOUNT}:{rest}")
}

/// What an address was posted: its URL, and the JSON of the body.
type Posted = (String, Value);

/// Topics with the queues the table's scenarios begin with and the function `resize`, which has the alias `live`.
struct Fixture {
    topics: Topics,
    queues: Arc<Queues>,
    /// Each topic's and each subscription's attributes, by its name or its ID, as a plan would have them.
    attributes: Mutex<BTreeMap<String, Value>>,
    called: Mutex<Vec<(Option<String>, Value)>>,
    said: Arc<Mutex<Vec<String>>>,
    posted: mpsc::Receiver<Posted>,
}

fn fixture() -> Fixture {
    let clock: Arc<dyn Fn() -> Millis + Send + Sync> = Arc::new(|| AT);
    let named = ["mail", "stock", "first.fifo", "second.fifo"].map(|name| (name.to_owned(), QueueSettings::default()));
    let queues = Arc::new(Queues::new(REGION, ACCOUNT, named, Arc::clone(&clock)));
    let said = Arc::new(Mutex::new(Vec::new()));
    let (to, posted) = mpsc::channel();
    let post: Post = Arc::new(move |sending| {
        let _ = to.send((sending.url.to_owned(), serde_json::from_str(sending.body).unwrap_or_default()));
        Ok(200)
    });
    let line = Arc::clone(&said);
    let say = Arc::new(move |text: &str| line.lock().unwrap().push(text.to_owned()));
    let place = Place { region: REGION.into(), account: ACCOUNT.into(), base: BASE.into() };
    let topics = Topics::new(place, Arc::clone(&queues), clock, say, Duration::from_millis(1), post);
    Fixture { topics, queues, attributes: Mutex::default(), called: Mutex::default(), said, posted }
}

/// An operation's answer, or its refusal: its status, its code, its message.
type Answered = Result<Value, (u16, String, String)>;

/// An answer as the table writes one.
fn written(output: &Output) -> Value {
    match output {
        Output::Text(text) => json!(text),
        Output::List(entries) => entries.iter().map(written).collect(),
        Output::Map(entries) => entries.iter().map(|(name, value)| ((*name).to_owned(), json!(value))).collect(),
        Output::Structure(fields) => {
            fields.iter().map(|(name, value)| ((*name).to_owned(), written(value))).collect::<Map<_, _>>().into()
        }
        Output::Elements(_) => unreachable!("SQS's answers alone are written so"),
    }
}

/// The same with the JSON that some attributes hold read, which the table writes as it is, and without how many
/// subscriptions were deleted: here, none is but by these tests.
fn compared(answer: &Value) -> Value {
    const JSON: [&str; 5] = ["Policy", "DeliveryPolicy", "EffectiveDeliveryPolicy", "RedrivePolicy", "FilterPolicy"];
    match answer {
        Value::Object(fields) => {
            let kept = fields.iter().filter(|(name, _)| *name != "SubscriptionsDeleted");
            kept.map(|(name, value)| match value.as_str().filter(|_| JSON.contains(&name.as_str())) {
                Some(text) => (name.clone(), serde_json::from_str(text).unwrap()),
                // The one flag of an answer, a text in its XML.
                None if name == "SenderFault" => {
                    (name.clone(), json!(value.as_bool().map_or(value.clone(), |flag| json!(flag.to_string()))))
                }
                None => (name.clone(), compared(value)),
            })
            .collect::<Map<_, _>>()
            .into()
        }
        Value::Array(entries) => entries.iter().map(compared).collect(),
        other => other.clone(),
    }
}

/// A topic's attribute in SNS's names, by FF's API's, as the template gives it; none for one that no template gives.
fn of_a_topic(name: &str, value: &str) -> Option<Option<(&'static str, Value)>> {
    Some(Some(match name {
        "DisplayName" => ("displayName", json!(value)),
        "SignatureVersion" => ("signatureVersion", json!(value)),
        "MaximumMessageSize" => ("maximumMessageSize", json!(value.parse::<u64>().unwrap())),
        "ContentBasedDeduplication" => ("contentBasedDeduplication", json!(value == "true")),
        "FifoThroughputScope" => ("fifoThroughputScope", json!(value)),
        // What its name says, and what FF keeps without effect and shows no one.
        "FifoTopic" => return Some(None),
        _ => return None,
    }))
}

fn of_a_subscription(name: &str, value: &str) -> (&'static str, Value) {
    let read = || if value.is_empty() { Value::Null } else { serde_json::from_str(value).unwrap() };
    match name {
        "RawMessageDelivery" => ("rawMessageDelivery", json!(value.eq_ignore_ascii_case("true"))),
        "FilterPolicy" => ("filterPolicy", Some(read()).filter(|policy| *policy != json!({})).unwrap_or_default()),
        "FilterPolicyScope" => ("filterPolicyScope", json!(value)),
        "DeliveryPolicy" => ("deliveryPolicy", read()),
        "RedrivePolicy" => ("deadLetterQueueArn", read()["deadLetterTargetArn"].clone()),
        other => panic!("{other} is no attribute of a subscription's in the table"),
    }
}

/// An input's Attributes, in SNS's names.
fn given(input: &Value) -> Vec<(&str, &str)> {
    let entries = input.pointer("/Attributes/entry").and_then(Value::as_array);
    entries.into_iter().flatten().map(|entry| (text(entry, "key"), text(entry, "value"))).collect()
}

fn text<'a>(input: &'a Value, name: &str) -> &'a str {
    input[name].as_str().unwrap_or_default()
}

impl Fixture {
    fn run(&self, operation: &str, input: &Value) -> Answered {
        let call = |arn: &str, event: Value| {
            let qualifier =
                arn.strip_prefix(&self::arn("lambda", "function:resize")).map(|rest| rest.strip_prefix(':'));
            match qualifier {
                Some(qualifier @ (None | Some("live"))) => {
                    self.called.lock().unwrap().push((qualifier.map(str::to_owned), event));
                    Ok(())
                }
                _ => Err("it is no function here".to_owned()),
            }
        };
        let form = Input::read(&form(operation, input)).unwrap();
        let answer = self.topics.run(operation, &form, true, &call);
        let refused = |error: SnsError| (error.status, error.code.to_owned(), error.message);
        answer.map(|output| output.as_ref().map(written).unwrap_or_default()).map_err(refused)
    }

    /// A topic's settings, or a subscription's, with one more attribute.
    fn set(&self, of: &str, name: &'static str, value: Value) -> Value {
        let mut all = self.attributes.lock().unwrap();
        let attributes = all.entry(of.to_owned()).or_insert_with(|| json!({}));
        attributes[name] = value;
        attributes.clone()
    }

    /// What a template does on FF, done here as `ff local start` does it with the template's own; its answer, or none
    /// when no template does it.
    fn play(&self, operation: &str, input: &Value) -> Option<Value> {
        let topic = text(input, "TopicArn").strip_prefix(&arn("sns", "")).unwrap_or_default().to_owned();
        let id = text(input, "SubscriptionArn").rsplit(':').next().unwrap_or_default().to_owned();
        match operation {
            "CreateTopic" => {
                let name = text(input, "Name");
                if input.get("Tags").is_some() {
                    return None;
                }
                let mut attributes = json!({});
                for (attribute, value) in given(input) {
                    if let Some((attribute, value)) = of_a_topic(attribute, value)? {
                        attributes = self.set(name, attribute, value);
                    }
                }
                if !self.topics.lock().topics.contains_key(name) {
                    self.topics.make(name, TopicSettings::of(&attributes));
                }
                Some(json!({ "TopicArn": arn("sns", name) }))
            }
            "SetTopicAttributes" => {
                let (attribute, value) = of_a_topic(text(input, "AttributeName"), text(input, "AttributeValue"))??;
                let attributes = self.set(&topic, attribute, value);
                self.topics.lock().topics.get_mut(&topic).unwrap().settings = TopicSettings::of(&attributes);
                Some(Value::Null)
            }
            "DeleteTopic" => {
                let mut state = self.topics.lock();
                state.topics.remove(&topic);
                state.subscriptions.retain(|one| one.topic != topic);
                Some(Value::Null)
            }
            "Subscribe" => {
                let endpoint = text(input, "Endpoint");
                let protocol = ["sqs", "lambda", "https"].into_iter().find(|one| *one == text(input, "Protocol"))?;
                let same = |one: &&Subscription| one.topic == topic && one.endpoint == endpoint;
                let known = self.topics.lock().subscriptions.iter().find(same).map(|one| one.id.clone());
                let id = known.unwrap_or_else(|| {
                    let attributes: Map<String, Value> = given(input)
                        .into_iter()
                        .map(|(name, value)| of_a_subscription(name, value))
                        .map(|(name, value)| (name.to_owned(), value))
                        .collect();
                    let attributes = Value::from(attributes);
                    let subscription = LocalSubscription {
                        topic: topic.clone(),
                        protocol,
                        endpoint: endpoint.to_owned(),
                        attributes: attributes.clone(),
                    };
                    let id = self.topics.subscribe(subscription);
                    self.attributes.lock().unwrap().insert(id.clone(), attributes);
                    id
                });
                let waits = protocol == "https" && text(input, "ReturnSubscriptionArn") != "true";
                let shown =
                    if waits { "pending confirmation".to_owned() } else { arn("sns", &format!("{topic}:{id}")) };
                Some(json!({ "SubscriptionArn": shown }))
            }
            "SetSubscriptionAttributes" => {
                let (attribute, value) = of_a_subscription(text(input, "AttributeName"), text(input, "AttributeValue"));
                let attributes = self.set(&id, attribute, value);
                let mut state = self.topics.lock();
                let subscription = state.subscriptions.iter_mut().find(|one| one.id == id).unwrap();
                subscription.settings = SubscriptionSettings::of(&attributes);
                Some(Value::Null)
            }
            "Unsubscribe" => {
                self.topics.lock().subscriptions.retain(|one| one.id != id);
                Some(Value::Null)
            }
            _ => None,
        }
    }

    /// What a queue has, taken from it: each message's body, its attributes, its group and its deduplication ID.
    fn taken(&self, queue: &str) -> Vec<Value> {
        let caller = Caller { key_id: "AKFF", endpoint: BASE };
        let url = format!("{BASE}/{ACCOUNT}/{queue}");
        let asked = json!({
            "QueueUrl": url, "MaxNumberOfMessages": 10, "AttributeNames": ["All"], "MessageAttributeNames": ["All"],
        });
        let answer = self.queues.run("ReceiveMessage", &asked, &caller).unwrap();
        let messages = answer["Messages"].as_array().cloned().unwrap_or_default();
        for message in &messages {
            let asked = json!({ "QueueUrl": url, "ReceiptHandle": message["ReceiptHandle"] });
            self.queues.run("DeleteMessage", &asked, &caller).unwrap();
        }
        messages
    }
}

/// What the table's names in braces stand for, as a scenario goes.
struct Names(BTreeMap<String, String>);

impl Names {
    fn new() -> Self {
        let known = [("region", REGION), ("account", ACCOUNT), ("endpoint", BASE)];
        Names(known.map(|(name, value)| (name.to_owned(), value.to_owned())).into())
    }

    /// The value with its names, those known, replaced by what they stand for.
    fn fill(&self, value: &Value) -> Value {
        match value {
            Value::String(text) => {
                let (mut filled, mut rest) = (String::new(), text.as_str());
                while let Some(at) = rest.find('{') {
                    filled.push_str(&rest[..at]);
                    rest = &rest[at..];
                    let name = rest.find('}').map(|end| &rest[1..end]);
                    let letters = name.and_then(|name| name.strip_suffix(" letters")?.parse::<usize>().ok());
                    let stands_for = letters
                        .map(|letters| "a".repeat(letters))
                        .or_else(|| name.and_then(|name| self.0.get(name)).cloned());
                    match (name, stands_for) {
                        (Some(name), Some(stands_for)) => {
                            filled.push_str(&stands_for);
                            rest = &rest[name.len() + 2..];
                        }
                        _ => {
                            filled.push('{');
                            rest = &rest[1..];
                        }
                    }
                }
                filled.push_str(rest);
                filled.into()
            }
            Value::Array(entries) => entries.iter().map(|entry| self.fill(entry)).collect(),
            Value::Object(fields) => {
                fields.iter().map(|(name, entry)| (name.clone(), self.fill(entry))).collect::<Map<_, _>>().into()
            }
            other => other.clone(),
        }
    }

    /// Learns each name the table writes that isn't known yet, from what stands in its place.
    fn learn(&mut self, expected: &Value, actual: &Value) {
        match (expected, actual) {
            (Value::String(text), Value::String(actual)) => {
                let name = text.strip_prefix('{').and_then(|text| text.strip_suffix('}'));
                let is_name = |name: &&str| name.bytes().all(|byte| byte.is_ascii_lowercase());
                if let Some(name) = name.filter(is_name) {
                    self.0.entry(name.to_owned()).or_insert_with(|| actual.clone());
                }
            }
            (Value::Object(expected), Value::Object(actual)) => {
                expected.iter().for_each(|(name, entry)| self.learn(entry, actual.get(name).unwrap_or(&Value::Null)));
            }
            (Value::Array(expected), Value::Array(actual)) => {
                expected.iter().zip(actual).for_each(|(expected, actual)| self.learn(expected, actual));
            }
            _ => {}
        }
    }
}

/// SNS's JSON with its time and its signature, which no table knows, taken out, each checked to be what it is here.
fn without_signature(mut message: Value, certificate: &str) -> Value {
    let fields = message.as_object_mut().unwrap();
    assert_eq!(fields.remove("Timestamp"), Some(json!("2026-11-09T10:00:00.000Z")));
    if fields.contains_key("SignatureVersion") {
        assert_eq!(fields.remove("Signature"), Some(json!("RVhBTVBMRQ==")));
        let address = format!("{BASE}/SimpleNotificationService-{}.pem", "0".repeat(32));
        assert_eq!(fields.remove(certificate), Some(json!(address)));
    }
    message
}

/// The table's, without the same.
fn expected_message(mut message: Value, certificate: &str) -> Value {
    let fields = message.as_object_mut().unwrap();
    for name in ["Timestamp", "Signature", certificate] {
        fields.remove(name);
    }
    message
}

/// A scenario played, each step's answer, its queues' messages and its function's calls the table's; whether it was
/// played whole, which one that does what no template does isn't.
fn played(title: &str, steps: &[Value]) -> bool {
    let (fixture, mut names) = (fixture(), Names::new());
    for (place, step) in steps.iter().enumerate() {
        let operation = text(step, "operation");
        let at = format!("{title}: step {}, {operation}", place + 1);
        let input = names.fill(&step["input"]);
        let is_the_templates = THE_TEMPLATES.contains(&operation);
        if let Some(refused) = step.get("refused") {
            // What FF refuses a template, a deploy refuses too, or `ff local start`, before any topic is made.
            if !is_the_templates {
                let (status, code, message) = fixture.run(operation, &input).unwrap_err();
                assert_eq!(json!([status, code, message]), names.fill(refused), "{at}");
            }
        } else {
            let answer = match is_the_templates {
                true => match fixture.play(operation, &input) {
                    Some(answer) => answer,
                    None => return false,
                },
                false => {
                    compared(&fixture.run(operation, &input).unwrap_or_else(|refused| panic!("{at}: {refused:?}")))
                }
            };
            let expected = step.get("answer").map(compared).unwrap_or_default();
            names.learn(&expected, &answer);
            assert_eq!(answer, names.fill(&expected), "{at}");
        }
        for (queue, messages) in step.get("received").and_then(Value::as_object).into_iter().flatten() {
            let (came, messages) = (fixture.taken(queue), names.fill(messages));
            let messages = messages.as_array().unwrap();
            assert_eq!(came.len(), messages.len(), "{at}: {queue}: {came:?}");
            for (came, message) in came.iter().zip(messages) {
                let beside = |name: &str| came.pointer(&format!("/Attributes/{name}")).cloned().unwrap_or_default();
                assert_eq!(
                    (&came["MessageAttributes"], beside("MessageGroupId"), beside("MessageDeduplicationId")),
                    (&message["attributes"], message["group"].clone(), message["deduplication"].clone()),
                    "{at}: {queue}"
                );
                match message.get("json") {
                    None => assert_eq!(came["Body"], message["body"], "{at}: {queue}"),
                    Some(json) => {
                        let body = text(came, "Body");
                        let sent = without_signature(serde_json::from_str(body).unwrap(), "SigningCertURL");
                        assert_eq!(sent, expected_message(json.clone(), "SigningCertURL"), "{at}: {queue}");
                    }
                }
            }
        }
        let mut called = std::mem::take(&mut *fixture.called.lock().unwrap());
        called.sort_by(|a, b| a.0.cmp(&b.0));
        let expected = names.fill(step.pointer("/called/resize").unwrap_or(&json!([])));
        let expected = expected.as_array().unwrap();
        assert_eq!(called.len(), expected.len(), "{at}: {called:?}");
        for ((qualifier, mut event), call) in called.into_iter().zip(expected) {
            assert_eq!(json!(qualifier), call["qualifier"], "{at}");
            let mut wanted = call["event"].clone();
            let (sent, asked) = (event["Records"][0]["Sns"].take(), wanted["Records"][0]["Sns"].take());
            assert_eq!(event, wanted, "{at}");
            assert_eq!(without_signature(sent, "SigningCertUrl"), expected_message(asked, "SigningCertUrl"), "{at}");
        }
    }
    true
}

#[test]
fn the_topics_answer_and_deliver_as_the_backends_do() {
    let table: Value = serde_json::from_str(include_str!("../../../../BE/src/topics/sns-examples.json")).unwrap();
    let scenarios = table["scenarios"].as_array().unwrap();

    let whole = |scenario: &&Value| played(text(scenario, "title"), scenario["steps"].as_array().unwrap());
    let (played, left): (Vec<_>, Vec<_>) = scenarios.iter().partition(whole);

    // What no template gives a topic: tags FF shows, a permission apart from its policy, a way to deliver of its own, and
    // what is kept without effect.
    let left: Vec<&str> = left.into_iter().map(|scenario| text(scenario, "title")).collect();
    assert_eq!((played.len(), left.len()), (16, 6), "left: {left:#?}");
}

/// A request to the topics: a form at `/`, in the body, or after the `?` of a link.
fn asked(method: &str, target: &str, body: &str) -> Request {
    let kind = ("Content-Type".to_owned(), "application/x-www-form-urlencoded".to_owned());
    Request {
        method: method.into(),
        target: target.into(),
        protocol: "HTTP/1.1".into(),
        headers: vec![kind],
        body: body.as_bytes().to_vec(),
    }
}

impl Fixture {
    /// The answer to a request, its key the local one: its status and its XML.
    fn answer(&self, request: &Request) -> (u16, String) {
        let key = Key { id: "AKFFLOCALKEY0000TEST".into(), secret: "a-secret".into() };
        let answer = self.topics.answer(request, &key, "a-request", &|_, _| Ok(()), |_| {});
        assert_eq!(answer.headers, [("content-type".to_owned(), "text/xml".to_owned())]);
        (answer.status, String::from_utf8(answer.body).unwrap())
    }

    fn subscribed(&self, topic: &str, protocol: &'static str, endpoint: &str, attributes: Value) -> String {
        let (topic, endpoint) = (topic.to_owned(), endpoint.to_owned());
        self.topics.subscribe(LocalSubscription { topic, protocol, endpoint, attributes })
    }

    fn said(&self) -> Vec<String> {
        std::mem::take(&mut *self.said.lock().unwrap())
    }
}

#[test]
fn a_request_is_snss_by_its_signature_or_by_an_operation_of_its_in_a_form() {
    let signed = |service: &str| Request {
        headers: vec![(
            "Authorization".into(),
            format!(
                "AWS4-HMAC-SHA256 Credential=AKFF/20261109/{REGION}/{service}/aws4_request, SignedHeaders=host, Signature=0"
            ),
        )],
        ..asked("POST", "/", "")
    };
    assert!(is_sns(&signed("sns")));
    assert!(!is_sns(&signed("sqs")));
    assert!(is_sns(&asked("POST", "/", "Action=Publish&Message=hello")));
    assert!(is_sns(&asked("GET", "/?Action=ConfirmSubscription&TopicArn=a&Token=b", "")));
    assert!(is_sns(&asked("GET", "/SimpleNotificationService-00.pem", "")));
    // SQS's: an operation of its own, or one that both have, of SQS's version.
    assert!(!is_sns(&asked("POST", "/", "Action=ListQueues")));
    assert!(!is_sns(&asked("POST", "/", "Action=AddPermission&Version=2012-11-05")));
    // A list of the buckets, and a folder's file.
    assert!(!is_sns(&asked("GET", "/", "")));
    assert!(!is_sns(&asked("GET", "/photos?Action=Publish", "")));
}

#[test]
fn the_answers_are_snss_xml_and_what_the_template_does_is_refused_saying_so() {
    let fixture = fixture();
    fixture.topics.make("orders", TopicSettings::default());

    let (status, body) = fixture.answer(&asked("POST", "/", "Action=ListTopics&Version=2010-03-31"));
    assert_eq!(status, 200);
    let expected = format!(
        "<ListTopicsResponse xmlns=\"{NAMESPACE}\"><ListTopicsResult><Topics><member><TopicArn>{}</TopicArn></member></Topics></ListTopicsResult><ResponseMetadata><RequestId>a-request</RequestId></ResponseMetadata></ListTopicsResponse>",
        arn("sns", "orders")
    );
    assert!(body.ends_with(&expected), "{body}");

    let refused = |body: &str| {
        let (status, body) = fixture.answer(&asked("POST", "/", body));
        let between = |name: &str| {
            let (_, rest) = body.split_once(&format!("<{name}>")).unwrap();
            rest.split_once("</").unwrap().0.to_owned()
        };
        (status, between("Code"), between("Message"))
    };
    for operation in THE_TEMPLATES {
        let (status, code, message) = refused(&format!("Action={operation}"));
        assert_eq!((status, code.as_str()), (400, "InvalidAction"));
        assert!(message.contains(&format!(": {operation} is for those on FF")), "{message}");
    }
    let message = "FF&#39;s topics don&#39;t offer the operation &#34;CreatePlatformApplication&#34;.";
    let (status, code, said) = refused("Action=CreatePlatformApplication");
    assert_eq!((status, code.as_str()), (400, "InvalidAction"));
    assert_eq!(unescaped(&said), unescaped(message));
    let (_, _, said) = refused("Action=Publish&Version=2009-01-01");
    assert_eq!(said, "Could not find operation Publish for version 2009-01-01");
    let certificate = asked("GET", "/SimpleNotificationService-00000000000000000000000000000000.pem", "");
    assert_eq!(fixture.answer(&certificate).0, 404);
}

/// A text of an answer's XML, its marks as they were.
fn unescaped(text: &str) -> String {
    [("&#39;", "'"), ("&apos;", "'"), ("&#34;", "\""), ("&quot;", "\"")]
        .into_iter()
        .fold(text.to_owned(), |text, (escaped, mark)| text.replace(escaped, mark))
}

#[test]
fn a_list_is_given_a_hundred_at_a_time() {
    let fixture = fixture();
    for number in 0..101 {
        fixture.topics.make(&format!("topic-{number:03}"), TopicSettings::default());
    }

    let first = fixture.run("ListTopics", &json!({})).unwrap();
    assert_eq!(first["Topics"].as_array().unwrap().len(), 100);
    let rest = fixture.run("ListTopics", &json!({ "NextToken": first["NextToken"] })).unwrap();
    assert_eq!(rest, json!({ "Topics": [{ "TopicArn": arn("sns", "topic-100") }] }));

    let refused = fixture.run("ListTopics", &json!({ "NextToken": "!" })).unwrap_err();
    assert_eq!(refused, (400, "InvalidParameter".into(), "Invalid parameter: NextToken".into()));
}

#[test]
fn an_address_gets_nothing_until_it_confirms_by_the_link_it_is_sent() {
    let fixture = fixture();
    fixture.topics.make("orders", TopicSettings::default());
    let id = fixture.subscribed("orders", "https", "https://shop.example/hooks", json!({}));

    fixture.topics.ask_addresses();

    let (url, asked_for) = fixture.posted.recv().unwrap();
    assert_eq!(
        (url.as_str(), text(&asked_for, "Type"), text(&asked_for, "TopicArn")),
        ("https://shop.example/hooks", "SubscriptionConfirmation", arn("sns", "orders").as_str())
    );
    let link = text(&asked_for, "SubscribeURL");
    let asks = format!(
        "orders: https://shop.example/hooks is asked to confirm its subscription, and gets nothing until then. To confirm it from here: {link}"
    );
    assert!(fixture.said().contains(&asks));
    let publish = json!({ "TopicArn": arn("sns", "orders"), "Message": "before" });
    let before = fixture.run("Publish", &publish).unwrap();
    assert!(
        fixture.said().contains(&format!("orders: the message {} goes to no one", text(&before, "MessageId"))),
        "nothing goes to an address that waits"
    );

    // The link opened, in a browser as by the address itself; and opened again.
    for _ in 0..2 {
        let (status, body) = fixture.answer(&asked("GET", link.strip_prefix(BASE).unwrap(), ""));
        assert_eq!(status, 200, "{body}");
        assert!(body.contains(&format!("<SubscriptionArn>{}:{id}</SubscriptionArn>", arn("sns", "orders"))), "{body}");
    }
    let confirmed =
        "orders: https://shop.example/hooks confirmed its subscription: it gets the topic's messages from now on";
    assert_eq!(fixture.said().iter().filter(|line| *line == confirmed).count(), 1);

    fixture.run("Publish", &json!({ "TopicArn": arn("sns", "orders"), "Message": "after" })).unwrap();
    let (_, message) = fixture.posted.recv().unwrap();
    assert_eq!((text(&message, "Type"), text(&message, "Message")), ("Notification", "after"));
    let asked_of = json!({ "SubscriptionArn": format!("{}:{id}", arn("sns", "orders")) });
    let attributes = fixture.run("GetSubscriptionAttributes", &asked_of).unwrap();
    let attributes = &attributes["Attributes"];
    assert_eq!(
        (text(attributes, "PendingConfirmation"), text(attributes, "ConfirmationWasAuthenticated")),
        ("false", "false")
    );
}

#[test]
fn what_becomes_of_each_message_is_said() {
    let fixture = fixture();
    fixture.topics.make("orders", TopicSettings::default());
    fixture.subscribed("orders", "sqs", &arn("sqs", "mail"), json!({}));
    fixture.subscribed("orders", "sqs", &arn("sqs", "stock"), json!({ "filterPolicy": { "kind": ["stock"] } }));
    let dead = json!({ "deadLetterQueueArn": arn("sqs", "stock") });
    fixture.subscribed("orders", "lambda", &arn("lambda", "function:gone"), dead);

    let publish = json!({ "TopicArn": arn("sns", "orders"), "Message": "hello" });
    let sent = fixture.run("Publish", &publish).unwrap();

    let id = text(&sent, "MessageId");
    let mut said = fixture.said();
    said.sort();
    assert_eq!(
        said,
        [
            format!("orders: the message {id} goes to mail; not wanted by the filter of stock"),
            format!(
                "orders: the message {id} was not delivered to gone: it is no function here; it is in its dead-letter queue stock"
            ),
        ]
    );
    assert_eq!(fixture.taken("stock").len(), 1);
}

#[test]
fn what_ff_itself_publishes_goes_as_a_customers_own_within_the_topics_size() {
    let fixture = fixture();
    let settings = json!({ "maximumMessageSize": 1024, "signatureVersion": "2" });
    fixture.topics.make("files", TopicSettings::of(&settings));
    fixture.subscribed("files", "sqs", &arn("sqs", "mail"), json!({}));
    let publish = |arn: &str, text: String| {
        fixture.topics.publish_as_ff(arn, text, Some("Amazon S3 Notification"), Attributes::new(), &|_, _| Ok(()))
    };

    publish(&arn("sns", "files"), "an event".into()).unwrap();

    let message: Value = serde_json::from_str(text(&fixture.taken("mail")[0], "Body")).unwrap();
    assert_eq!(
        (text(&message, "Subject"), text(&message, "Message"), text(&message, "SignatureVersion")),
        ("Amazon S3 Notification", "an event", "2")
    );
    assert_eq!(publish(&arn("sns", "files"), "a".repeat(1025)), Err("Invalid parameter: Message too long".to_owned()));
    let gone = arn("sns", "gone");
    assert_eq!(publish(&gone, "an event".into()), Err(format!("{gone} is no topic here")));
}
