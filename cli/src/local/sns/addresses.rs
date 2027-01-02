//! A topic's messages posted to the addresses subscribed to it, as FF's backend posts them
//! (`BE/src/topics/address-deliveries.ts`): SNS's headers, an answer within 15 seconds, no redirect followed; tried
//! again as the subscription's delivery policy says when the address fails or doesn't answer, and then in its
//! dead-letter queue, when it has one. Each message goes by itself, and what becomes of it is said on stderr. An address
//! of this machine or of its network is posted to as any other, which FF refuses: it is where one under development is.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::in_dead_letters;
use crate::api::agent_config;
use crate::delivery_policy::DeliveryPolicy;
use crate::local::sqs::{Outgoing, Queues};

/// How long an address has to answer, SNS's.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(15);

/// A subscription's address, and how it is delivered to.
pub struct Address {
    pub url: String,
    pub topic: String,
    pub topic_arn: String,
    pub subscription_arn: String,
    /// Whether it gets each message as it was published, and not in SNS's JSON.
    pub raw: bool,
    pub policy: DeliveryPolicy,
    pub dead_letter_queue: Option<String>,
}

/// What is posted to one.
pub struct Request {
    /// SNS's Type: a message of the topic, a `Notification`, or what the address is asked.
    pub kind: &'static str,
    pub message_id: String,
    pub body: String,
    /// What its dead-letter queue keeps of it once it has had every try: nothing of what it is asked.
    pub dead_letter: Option<Outgoing>,
}

/// A request as it goes: where, with which headers, and its body.
pub struct Sending<'a> {
    pub url: &'a str,
    pub headers: Vec<(&'static str, &'a str)>,
    pub body: &'a str,
}

/// Posts a request; the status it was answered with, or why it wasn't.
pub type Post = Arc<dyn Fn(&Sending) -> Result<u16, String> + Send + Sync>;

/// Posts to the address itself.
pub fn over_http() -> Post {
    let agent: ureq::Agent = agent_config().max_redirects(0).timeout_global(Some(ANSWER_TIMEOUT)).build().into();
    Arc::new(move |sending| {
        let request = sending
            .headers
            .iter()
            .fold(agent.post(sending.url), |request, (name, value)| request.header(*name, *value));
        request.send(sending.body).map(|answer| answer.status().as_u16()).map_err(|error| error.to_string())
    })
}

/// How a try ended.
enum Outcome {
    Delivered,
    /// Another try may do: the address failed, asked for fewer, or didn't answer.
    Again(String),
    /// None will: the address refused it.
    Refused(String),
}

fn outcome_of(answer: Result<u16, String>) -> Outcome {
    match answer {
        Ok(200..=299) => Outcome::Delivered,
        Ok(status @ (429 | 500..)) => Outcome::Again(format!("it answered {status}")),
        Ok(status) => Outcome::Refused(format!("it answered {status}")),
        Err(why) => Outcome::Again(why),
    }
}

/// SNS's headers of a request, as FF sends them.
fn headers_of<'a>(address: &'a Address, request: &'a Request) -> Vec<(&'static str, &'a str)> {
    let is_notification = request.kind == "Notification";
    let mut headers = vec![
        ("x-amz-sns-message-type", request.kind),
        ("x-amz-sns-message-id", request.message_id.as_str()),
        ("x-amz-sns-topic-arn", address.topic_arn.as_str()),
    ];
    if is_notification {
        // One that isn't confirmed has no ARN to show yet.
        headers.push(("x-amz-sns-subscription-arn", &address.subscription_arn));
    }
    if is_notification && address.raw {
        headers.push(("x-amz-sns-rawdelivery", "true"));
    }
    // The policy's type is for the topic's messages: what the address is asked is always SNS's JSON, in text.
    let content_type = if is_notification { address.policy.content_type() } else { "text/plain; charset=UTF-8" };
    headers.extend([
        ("content-type", content_type),
        ("user-agent", "Amazon Simple Notification Service Agent"),
        ("accept-encoding", "gzip,deflate"),
    ]);
    headers
}

pub struct Addresses {
    queues: Arc<Queues>,
    say: Arc<dyn Fn(&str) + Send + Sync>,
    /// How long a second of a delivery policy's lasts: a second, but in the tests and the `ff` suite's builds.
    second: Duration,
    post: Post,
    /// When the next message may go to each subscription whose policy bounds how many go in a second.
    next: Mutex<BTreeMap<String, Instant>>,
}

impl Addresses {
    pub fn new(queues: Arc<Queues>, say: Arc<dyn Fn(&str) + Send + Sync>, second: Duration, post: Post) -> Self {
        Addresses { queues, say, second, post, next: Mutex::default() }
    }

    /// Posts it without waiting for the answer.
    pub fn send(self: &Arc<Self>, address: Address, request: Request) {
        let addresses = Arc::clone(self);
        std::thread::spawn(move || addresses.deliver(&address, request));
    }

    /// Posts it, until the address takes it, refuses it, or has had every try.
    fn deliver(&self, address: &Address, request: Request) {
        let (topic, url, id) = (&address.topic, &address.url, &request.message_id);
        let mut delays = address.policy.delays().into_iter();
        let why = loop {
            self.wait_for_turn(address);
            let sending = Sending { url, headers: headers_of(address, &request), body: &request.body };
            match outcome_of((self.post)(&sending)) {
                Outcome::Delivered => return (self.say)(&format!("{topic}: {url} took the message {id}")),
                Outcome::Refused(why) => break why,
                Outcome::Again(why) => match delays.next() {
                    None => break why,
                    Some(delay) => {
                        (self.say)(&format!(
                            "{topic}: {url} did not take the message {id}: {why}; tried again in {delay:.0} s"
                        ));
                        std::thread::sleep(self.second.mul_f64(delay));
                    }
                },
            }
        };
        let queue = address.dead_letter_queue.as_deref().zip(request.dead_letter);
        let sent = queue.map(|(queue, message)| (queue, self.queues.send_for_topic(queue, message)));
        (self.say)(&format!("{topic}: the message {id} was not delivered to {url}: {why}{}", in_dead_letters(sent)));
    }

    /// Waits until the subscription's policy lets another message go, when it bounds how many do in a second.
    fn wait_for_turn(&self, address: &Address) {
        let Some(most) = address.policy.most_a_second() else { return };
        let turn = {
            let mut next = self.next.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let free = next.entry(address.subscription_arn.clone()).or_insert_with(Instant::now);
            let turn = (*free).max(Instant::now());
            *free = turn + self.second / most;
            turn
        };
        std::thread::sleep(turn.saturating_duration_since(Instant::now()));
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;

    use serde_json::{Value, json};

    use super::*;
    use crate::local::sqs::{Attributes, QueueSettings};

    /// A request as an address had it: its headers and its body.
    type Had = (BTreeMap<String, String>, String);

    /// Addresses that answer what `answers` gives, one after the other, with a policy's second a millisecond: what
    /// they are posted, and what is said.
    fn answering(
        answers: Vec<Result<u16, String>>,
    ) -> (Arc<Addresses>, Arc<Queues>, mpsc::Receiver<Had>, mpsc::Receiver<String>) {
        let clock = Arc::new(|| 0);
        let dead = [("dead".to_owned(), QueueSettings::default())];
        let queues = Arc::new(Queues::new("tn-tunis-1", "000000000000", dead, clock));
        let (answers, (had, posted), (line, said)) =
            (Mutex::new(answers.into_iter()), mpsc::channel(), mpsc::channel());
        let post: Post = Arc::new(move |sending| {
            let headers = sending.headers.iter().map(|(name, value)| ((*name).to_owned(), (*value).to_owned()));
            had.send((headers.collect(), sending.body.to_owned())).unwrap();
            answers.lock().unwrap().next().expect("no more tries than answers")
        });
        let say = Arc::new(move |text: &str| line.send(text.to_owned()).unwrap());
        let addresses = Addresses::new(Arc::clone(&queues), say, Duration::from_millis(1), post);
        (Arc::new(addresses), queues, posted, said)
    }

    fn address(policy: Value, raw: bool) -> Address {
        Address {
            url: "https://shop.example/hooks".into(),
            topic: "news".into(),
            topic_arn: "arn:aws:sns:tn-tunis-1:000000000000:news".into(),
            subscription_arn: "arn:aws:sns:tn-tunis-1:000000000000:news:1".into(),
            raw,
            policy: DeliveryPolicy::of(&policy, raw).unwrap(),
            dead_letter_queue: Some("arn:aws:sqs:tn-tunis-1:000000000000:dead".into()),
        }
    }

    fn message(kind: &'static str) -> Request {
        let dead_letter = Outgoing::sent_by_ff("open on Sunday".into(), Attributes::new(), "news".into());
        Request { kind, message_id: "m-1".into(), body: "open on Sunday".into(), dead_letter: Some(dead_letter) }
    }

    fn held(queues: &Queues) -> usize {
        queues.receive_records("dead", 10, Duration::ZERO).len()
    }

    #[test]
    fn a_message_is_posted_with_snss_headers_its_type_the_policys() {
        let (addresses, queues, posted, said) = answering(vec![Ok(204)]);
        let policy = json!({ "requestPolicy": { "headerContentType": "application/json" } });

        addresses.send(address(policy, true), message("Notification"));

        let (headers, body) = posted.recv().unwrap();
        let expected = json!({
            "x-amz-sns-message-type": "Notification",
            "x-amz-sns-message-id": "m-1",
            "x-amz-sns-topic-arn": "arn:aws:sns:tn-tunis-1:000000000000:news",
            "x-amz-sns-subscription-arn": "arn:aws:sns:tn-tunis-1:000000000000:news:1",
            "x-amz-sns-rawdelivery": "true",
            "content-type": "application/json",
            "user-agent": "Amazon Simple Notification Service Agent",
            "accept-encoding": "gzip,deflate",
        });
        assert_eq!((json!(headers), body.as_str()), (expected, "open on Sunday"));
        assert_eq!(said.recv().unwrap(), "news: https://shop.example/hooks took the message m-1");
        assert_eq!(held(&queues), 0);
    }

    #[test]
    fn what_an_address_is_asked_shows_no_subscription_and_is_text_whatever_the_policy() {
        let (addresses, _, posted, _said) = answering(vec![Ok(200)]);
        let policy = json!({ "requestPolicy": { "headerContentType": "application/json" } });

        addresses.send(address(policy, false), message("SubscriptionConfirmation"));

        let (headers, _) = posted.recv().unwrap();
        assert_eq!(headers["x-amz-sns-message-type"], "SubscriptionConfirmation");
        assert_eq!(headers["content-type"], "text/plain; charset=UTF-8");
        assert!(!headers.contains_key("x-amz-sns-subscription-arn"), "{headers:?}");
    }

    #[test]
    fn an_address_that_fails_is_tried_again_as_its_policy_says_then_its_dead_letter_queue_has_the_message() {
        let failing = vec![Ok(500), Err("timeout: global".to_owned()), Ok(429)];
        let (addresses, queues, posted, said) = answering(failing);
        let policy = json!({ "healthyRetryPolicy": {
            "numRetries": 2, "numNoDelayRetries": 1, "minDelayTarget": 5, "maxDelayTarget": 5,
        } });

        addresses.send(address(policy, false), message("Notification"));

        let said: Vec<String> = said.iter().take(3).collect();
        let refused = "news: https://shop.example/hooks did not take the message m-1";
        assert_eq!(
            said,
            [
                format!("{refused}: it answered 500; tried again in 0 s"),
                format!("{refused}: timeout: global; tried again in 5 s"),
                "news: the message m-1 was not delivered to https://shop.example/hooks: it answered 429; it is in its dead-letter queue dead".to_owned(),
            ]
        );
        assert_eq!((posted.try_iter().count(), held(&queues)), (3, 1));
    }

    #[test]
    fn an_address_that_refuses_a_message_isnt_tried_again_nor_is_one_that_sends_it_elsewhere() {
        for status in [301, 400, 403, 404, 410] {
            let (addresses, queues, posted, said) = answering(vec![Ok(status)]);

            addresses.send(address(json!({}), false), message("Notification"));

            assert_eq!(
                said.recv().unwrap(),
                format!(
                    "news: the message m-1 was not delivered to https://shop.example/hooks: it answered {status}; it is in its dead-letter queue dead"
                )
            );
            assert_eq!((posted.try_iter().count(), held(&queues)), (1, 1));
        }
    }

    #[test]
    fn no_more_go_in_a_second_than_the_policy_lets() {
        let (addresses, _, posted, _said) = answering(vec![Ok(200); 4]);
        // A second is a millisecond here: one in each, so the fourth goes three after the first at the soonest.
        let policy = json!({ "throttlePolicy": { "maxReceivesPerSecond": 1 } });
        let began = Instant::now();

        for _ in 0..4 {
            addresses.send(address(policy.clone(), false), message("Notification"));
        }

        assert_eq!(posted.iter().take(4).count(), 4);
        assert!(began.elapsed() >= Duration::from_millis(3), "{:?}", began.elapsed());
    }
}
