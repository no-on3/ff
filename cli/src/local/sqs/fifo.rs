//! The template's FIFO queues, as FF keeps them (`BE/src/queues/fifo-store.ts`): a group's messages are received in the
//! order they were sent, by one receiver at a time, and a message sent again within five minutes is kept once. On FF a
//! group is held by a lock in the database; here one thread at a time has the queues, and nothing is held.
//!
//! A FIFO queue's messages are in the order of their numbers, which is the order they came in. A group can be received
//! when the first of its messages that remain is visible, and gives its messages up to the first hidden one.

use super::*;
use crate::sigv4::sha256_hex;

/// How long a deduplication ID is remembered, and a receive's attempt, SQS's: five minutes.
const REMEMBERED: Millis = 5 * 60_000;

/// What a FIFO queue remembers of what was asked of it.
#[derive(Debug, Default)]
pub(super) struct Remembered {
    sent: Repeats,
    /// The receives of the last five minutes that named their attempt, by that name.
    attempts: BTreeMap<String, Attempt>,
}

/// The messages a FIFO queue or a FIFO topic took in the last five minutes, by the group they are told apart in, if by
/// group, and their deduplication ID: what a repeat is answered, and until when.
#[derive(Debug, Default)]
pub(in crate::local) struct Repeats(BTreeMap<(Option<String>, String), (Sent, Millis)>);

impl Repeats {
    /// What the first message known by that ID is known by; none when this is the first, which `sent` is then
    /// remembered of.
    pub(in crate::local) fn first(
        &mut self,
        group: Option<String>,
        deduplication_id: String,
        sent: &Sent,
        now: Millis,
    ) -> Option<Sent> {
        self.0.retain(|_, (_, ends_at)| *ends_at > now);
        let key = (group, deduplication_id);
        if let Some((first, _)) = self.0.get(&key) {
            return Some(first.clone());
        }
        self.0.insert(key, (sent.clone(), now + REMEMBERED));
        None
    }
}

/// What a receive gave: its messages, each by its row and its receive, hidden until the same time.
#[derive(Debug)]
struct Attempt {
    receipts: Vec<(u64, u64)>,
    hidden_until: Millis,
    ends_at: Millis,
}

/// What a message kept is known by: its ID and, in a FIFO queue or a FIFO topic, its number.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::local) struct Sent {
    pub(in crate::local) message_id: String,
    pub(in crate::local) number: Option<u64>,
}

/// A message's number as SQS writes one: twenty digits, so that two compare as texts as they do as numbers.
pub(in crate::local) fn sequence_number(number: u64) -> String {
    format!("1{number:019}")
}

/// Which messages of a queue go, asked in their order: of a FIFO queue's group those before the first that doesn't, and
/// of a standard queue each on its own.
pub(super) struct Leading {
    in_order: bool,
    stopped: BTreeSet<String>,
}

impl Leading {
    pub(super) fn of(queue: &Queue) -> Self {
        Leading { in_order: queue.is_fifo(), stopped: BTreeSet::new() }
    }

    /// Whether the message goes, which by itself it would or not.
    pub(super) fn goes(&mut self, message: &Message, by_itself: bool) -> bool {
        let Some(group) = message.group.as_ref().filter(|_| self.in_order) else { return by_itself };
        if !by_itself {
            self.stopped.insert(group.clone());
        }
        !self.stopped.contains(group)
    }
}

impl Queue {
    pub(super) fn is_fifo(&self) -> bool {
        self.remembered.is_some()
    }

    /// What the message sent first answers a repeat of it; none for a message to keep, which `sent` is then remembered of.
    pub(super) fn repeated(&mut self, message: &Outgoing, sent: &Sent, now: Millis) -> Option<Sent> {
        let by_group = self.settings.deduplication_scope == "messageGroup";
        let group = message.group.clone().filter(|_| by_group);
        self.remembered.as_mut()?.sent.first(group, message.deduplication_id.clone()?, sent, now)
    }

    /// Where the messages a receive gives are among the queue's: of the group free the longest first, as many as there
    /// are before the next group's.
    pub(super) fn next_in_order(&self, max: usize, now: Millis) -> Vec<usize> {
        let mut leading = Leading::of(self);
        let mut groups: BTreeMap<Option<&str>, (Millis, Vec<usize>)> = BTreeMap::new();
        for (at, message) in self.messages.iter().enumerate() {
            let (_, ready) = groups.entry(message.group.as_deref()).or_insert((message.visible_at, Vec::new()));
            if leading.goes(message, message.visible_at <= now) {
                ready.push(at);
            }
        }
        let mut groups: Vec<(Millis, Vec<usize>)> =
            groups.into_values().filter(|(_, ready)| !ready.is_empty()).collect();
        groups.sort();
        groups.into_iter().flat_map(|(_, ready)| ready).take(max).collect()
    }

    /// What the attempt of that name received in the last five minutes, hidden again from now under the same receipts;
    /// none when there was none, or when one of its messages was deleted, received again or hidden for another time
    /// since.
    pub(super) fn received_before(&mut self, name: &str, visibility: i64, now: Millis) -> Option<Vec<Message>> {
        let attempts = &mut self.remembered.as_mut()?.attempts;
        attempts.retain(|_, attempt| attempt.ends_at > now && attempt.hidden_until > now);
        let attempt = attempts.get_mut(name)?;
        let places: Option<Vec<usize>> = attempt
            .receipts
            .iter()
            .map(|receipt| {
                self.messages.iter().position(|message| {
                    (message.row, message.receive_count) == *receipt && message.visible_at == attempt.hidden_until
                })
            })
            .collect();
        let places = places?;
        attempt.hidden_until = now + visibility * 1000;
        for at in &places {
            self.messages[*at].visible_at = attempt.hidden_until;
        }
        Some(places.into_iter().map(|at| self.messages[at].clone()).collect())
    }

    /// What a receive gave, remembered under the name of its attempt.
    pub(super) fn remember_attempt(&mut self, name: &str, received: &[Message], now: Millis) {
        let (Some(remembered), Some(first)) = (self.remembered.as_mut(), received.first()) else { return };
        let receipts = received.iter().map(|message| (message.row, message.receive_count)).collect();
        let attempt = Attempt { receipts, hidden_until: first.visible_at, ends_at: now + REMEMBERED };
        remembered.attempts.insert(name.to_owned(), attempt);
    }

    /// Every message gone, and what a FIFO queue remembers, as SQS's purge does.
    pub(super) fn purge(&mut self) {
        self.messages.clear();
        self.remembered = self.is_fifo().then(Remembered::default);
    }
}

/// A parameter a queue of the other type takes.
fn not_for_queue_type(value: impl std::fmt::Display, parameter: &str) -> SqsError {
    invalid_value(value, parameter, "The request include parameter that is not valid for this queue type.")
}

/// A message's group, what a repeat of it is known by, and its delay, as [`Queues::place_of`] finds them.
pub(super) struct Place {
    pub(super) group: Option<String>,
    pub(super) deduplication_id: Option<String>,
    pub(super) delay_seconds: i64,
}

impl Queues {
    /// Where a message goes in its queue. In a FIFO queue it needs its group, in an entry of a batch under another code;
    /// its deduplication ID is the sender's or, where the queue has content-based deduplication, its body's; and its
    /// delay is the queue's, a delay of 0 changing nothing. In a standard queue a deduplication ID is refused.
    pub(super) fn place_of(
        entry: &Value,
        body: &str,
        batched: bool,
        fifo: bool,
        settings: &QueueSettings,
    ) -> Result<Place, SqsError> {
        let group = check_token(entry, "MessageGroupId")?;
        let given = check_token(entry, "MessageDeduplicationId")?;
        let delay_seconds = integer(entry, "DelaySeconds", 0, 900, settings.delay_seconds)?;
        if !fifo {
            return match given {
                Some(id) => Err(not_for_queue_type(id, "MessageDeduplicationId")),
                None => Ok(Place { group, deduplication_id: None, delay_seconds }),
            };
        }
        if group.is_none() {
            let missing = missing_parameter("MessageGroupId");
            return Err(if batched { invalid_parameter(missing.message) } else { missing });
        }
        let of_the_body = || settings.content_based_deduplication.then(|| sha256_hex(body.as_bytes()));
        let Some(id) = given.or_else(of_the_body) else {
            return Err(invalid_parameter(
                "The queue should either have ContentBasedDeduplication enabled or MessageDeduplicationId provided explicitly",
            ));
        };
        if entry.get("DelaySeconds").is_some_and(|delay| !delay.is_null()) && delay_seconds != 0 {
            return Err(not_for_queue_type(delay_seconds, "DelaySeconds"));
        }
        Ok(Place { group, deduplication_id: Some(id), delay_seconds: settings.delay_seconds })
    }

    /// A receive's attempt, which a FIFO queue alone takes.
    pub(super) fn attempt_of(input: &Value, fifo: bool) -> Result<Option<String>, SqsError> {
        match check_token(input, "ReceiveRequestAttemptId")? {
            Some(attempt) if !fifo => Err(not_for_queue_type(attempt, "ReceiveRequestAttemptId")),
            attempt => Ok(attempt),
        }
    }

    /// Messages an event source mapping received from a FIFO queue and has no room for, given back: each can be
    /// received at once in its place, and its receive isn't counted.
    pub fn give_back<'a>(&self, name: &str, handles: impl IntoIterator<Item = &'a str>) {
        let receipts: Vec<Receipt> = handles.into_iter().filter_map(parse_receipt).collect();
        let now = self.now();
        let mut state = self.lock();
        for message in &mut state.queue(name).messages {
            if message.visible_at > now && receipts.iter().any(|receipt| message.receipt_matches(receipt)) {
                message.receive_count -= 1;
                message.visible_at = now;
                message.first_received_at = message.first_received_at.filter(|_| message.receive_count > 0);
            }
        }
        drop(state);
        self.news.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicI64, Ordering};

    use super::*;

    const REGION: &str = "tn-tunis-1";
    const ACCOUNT: &str = "000000000001";
    const CALLER: Caller = Caller { key_id: "AKFFAAAAAAAAAAAAAAAA", endpoint: "http://127.0.0.1:9000" };

    /// FIFO queues on a clock the test sets: `orders.fifo` with the settings given, and `dead.fifo` and the standard
    /// queue `mail` beside it.
    struct Fifo {
        queues: Queues,
        at: Arc<AtomicI64>,
    }

    fn arn(name: &str) -> String {
        format!("arn:aws:sqs:{REGION}:{ACCOUNT}:{name}")
    }

    fn fifo(settings: Value) -> Fifo {
        let at = Arc::new(AtomicI64::new(1_792_742_400_000));
        let clock = Arc::clone(&at);
        let queues = [
            ("orders.fifo".to_owned(), QueueSettings::of(&settings)),
            ("dead.fifo".to_owned(), QueueSettings::default()),
            ("mail".to_owned(), QueueSettings::default()),
        ];
        Fifo { queues: Queues::new(REGION, ACCOUNT, queues, Arc::new(move || clock.load(Ordering::SeqCst))), at }
    }

    impl Fifo {
        fn run(&self, operation: &str, queue: &str, more: Value) -> Result<Value, SqsError> {
            let mut input = json!({ "QueueUrl": format!("{}/{ACCOUNT}/{queue}", CALLER.endpoint) });
            input.as_object_mut().unwrap().extend(more.as_object().cloned().unwrap_or_default());
            self.queues.run(operation, &input, &CALLER)
        }

        /// A message sent to `orders.fifo`, known by its body; its ID and its number.
        fn send(&self, group: &str, body: &str) -> (Value, Value) {
            self.send_as(group, body, body)
        }

        fn send_as(&self, group: &str, body: &str, id: &str) -> (Value, Value) {
            let message = json!({ "MessageBody": body, "MessageGroupId": group, "MessageDeduplicationId": id });
            let sent = self.run("SendMessage", "orders.fifo", message).unwrap();
            (sent["MessageId"].clone(), sent["SequenceNumber"].clone())
        }

        /// Up to ten messages received from a queue, each its body and its receipt handle.
        fn receive(&self, queue: &str, more: Value) -> Vec<(String, String)> {
            let mut input = json!({ "MaxNumberOfMessages": 10 });
            input.as_object_mut().unwrap().extend(more.as_object().cloned().unwrap_or_default());
            let answer = self.run("ReceiveMessage", queue, input).unwrap();
            let text = |message: &Value, field: &str| message[field].as_str().unwrap().to_owned();
            let messages = answer["Messages"].as_array().cloned().unwrap_or_default();
            messages.iter().map(|message| (text(message, "Body"), text(message, "ReceiptHandle"))).collect()
        }

        fn bodies(&self, queue: &str, more: Value) -> Vec<String> {
            self.receive(queue, more).into_iter().map(|(body, _)| body).collect()
        }

        fn delete(&self, handle: &str) -> Result<Value, SqsError> {
            self.run("DeleteMessage", "orders.fifo", json!({ "ReceiptHandle": handle }))
        }

        fn later(&self, seconds: i64) {
            self.at.fetch_add(seconds * 1000, Ordering::SeqCst);
        }
    }

    #[test]
    fn a_groups_messages_come_in_order_and_wait_for_the_one_in_flight_while_another_groups_go_on() {
        let fifo = fifo(json!({}));
        for (group, body) in [("a", "a1"), ("a", "a2"), ("b", "b1"), ("a", "a3")] {
            fifo.send(group, body);
            fifo.later(1);
        }

        let first = fifo.receive("orders.fifo", json!({ "MaxNumberOfMessages": 1 }));
        assert_eq!(first[0].0, "a1");
        assert_eq!(fifo.bodies("orders.fifo", json!({})), ["b1"], "a's wait for a1");
        fifo.later(1);
        fifo.delete(&first[0].1).unwrap();
        let rest = fifo.receive("orders.fifo", json!({}));
        assert_eq!(rest.iter().map(|(body, _)| body.as_str()).collect::<Vec<_>>(), ["a2", "a3"]);

        // The one after deleted, the first still holds its group; its time over, it comes again, and its old handle is refused.
        fifo.delete(&rest[1].1).unwrap();
        assert!(fifo.bodies("orders.fifo", json!({})).is_empty());
        fifo.later(30);
        assert!(fifo.delete(&rest[0].1).unwrap_err().message.ends_with("Reason: The receipt handle has expired."));
        assert_eq!(fifo.bodies("orders.fifo", json!({})), ["b1", "a2"], "the group free the longest first");
    }

    #[test]
    fn a_message_sent_again_within_five_minutes_is_answered_as_the_first_and_not_kept() {
        let fifo = fifo(json!({}));
        let first = fifo.send_as("a", "one", "order-1");
        assert_eq!(first.1, "10000000000000000001");
        assert_eq!(fifo.send_as("b", "two", "order-1"), first, "in the whole queue, whatever its group and its body");
        let (_, handle) = fifo.receive("orders.fifo", json!({})).remove(0);
        fifo.delete(&handle).unwrap();
        fifo.later(299);
        assert_eq!(fifo.send_as("a", "one", "order-1"), first, "deleted meanwhile or not");
        fifo.later(1);
        assert_ne!(fifo.send_as("a", "one", "order-1"), first);
        assert_eq!(fifo.bodies("orders.fifo", json!({})), ["one"]);

        fifo.run("PurgeQueue", "orders.fifo", json!({})).unwrap();
        fifo.send_as("a", "one", "order-1");
        assert_eq!(fifo.bodies("orders.fifo", json!({})), ["one"], "a purge forgets what was sent");
    }

    #[test]
    fn repeats_are_told_by_group_where_the_queue_says_so_and_by_the_body_where_no_id_is_given() {
        let by_group = fifo(json!({ "deduplicationScope": "messageGroup", "contentBasedDeduplication": true }));
        for group in ["a", "b", "a"] {
            let message = json!({ "MessageBody": "same", "MessageGroupId": group });
            by_group.run("SendMessage", "orders.fifo", message).unwrap();
        }
        assert_eq!(by_group.bodies("orders.fifo", json!({})), ["same", "same"]);
    }

    #[test]
    fn a_receive_asked_again_under_its_attempt_answers_the_same_messages_until_one_changes() {
        let fifo = fifo(json!({}));
        fifo.send("a", "a1");
        fifo.send("a", "a2");
        let attempt = json!({ "ReceiveRequestAttemptId": "attempt-1" });
        let received = fifo.receive("orders.fifo", attempt.clone());
        assert_eq!(received.len(), 2);
        fifo.later(20);
        assert_eq!(fifo.receive("orders.fifo", attempt.clone()), received);
        fifo.later(20);
        assert!(fifo.bodies("orders.fifo", json!({})).is_empty(), "hidden from when they were asked for again");
        fifo.delete(&received[0].1).unwrap();
        assert!(fifo.receive("orders.fifo", attempt).is_empty());
    }

    #[test]
    fn a_dead_letter_lets_its_group_go_on_and_a_move_sends_a_groups_back_in_order_behind_what_it_has() {
        let to_dead = json!({ "deadLetterTargetArn": arn("dead.fifo"), "maxReceiveCount": 1 });
        let fifo = fifo(json!({ "redrivePolicy": to_dead, "visibilityTimeout": 0 }));
        let sent = [fifo.send("a", "a1"), fifo.send("a", "a2")];
        fifo.send("b", "b1");
        let one = json!({ "MaxNumberOfMessages": 1 });
        assert_eq!(fifo.bodies("orders.fifo", json!({ "MaxNumberOfMessages": 2 })), ["a1", "a2"]);
        fifo.later(1);
        assert_eq!(fifo.bodies("orders.fifo", json!({ "MaxNumberOfMessages": 1, "VisibilityTimeout": 60 })), ["b1"]);

        let all = json!({ "AttributeNames": ["All"], "MaxNumberOfMessages": 10, "VisibilityTimeout": 0 });
        let dead = fifo.run("ReceiveMessage", "dead.fifo", all).unwrap();
        let dead: Vec<&Value> = dead["Messages"].as_array().unwrap().iter().collect();
        assert_eq!(dead.iter().map(|message| &message["Body"]).collect::<Vec<_>>(), ["a1", "a2"]);
        let attributes = &dead[0]["Attributes"];
        assert_eq!(dead[0]["MessageId"], sent[0].0, "the ID it had");
        assert_eq!(attributes["MessageDeduplicationId"], sent[0].0);
        assert_eq!(attributes["ApproximateReceiveCount"], "2");
        assert!(attributes["SequenceNumber"].as_str() > sent[1].1.as_str(), "a number of its own there");

        fifo.send("a", "a3");
        let to_standard = json!({ "SourceArn": arn("dead.fifo"), "DestinationArn": arn("mail") });
        assert_eq!(
            fifo.run("StartMessageMoveTask", "", to_standard).unwrap_err().message,
            "The destination must be a FIFO queue, as the one its messages leave."
        );
        // The first one hidden, neither goes: the second waits for it.
        let hidden = fifo.receive("dead.fifo", json!({ "MaxNumberOfMessages": 1, "VisibilityTimeout": 30 }));
        assert_eq!(hidden[0].0, "a1");
        fifo.run("StartMessageMoveTask", "", json!({ "SourceArn": arn("dead.fifo") })).unwrap();
        let moves = fifo.run("ListMessageMoveTasks", "", json!({ "SourceArn": arn("dead.fifo") })).unwrap();
        let running = &moves["Results"][0];
        assert_eq!(
            [
                &running["Status"],
                &running["ApproximateNumberOfMessagesMoved"],
                &running["ApproximateNumberOfMessagesToMove"]
            ],
            [&json!("RUNNING"), &json!(0), &json!(2)]
        );
        fifo.later(30);
        assert_eq!(fifo.bodies("orders.fifo", one), ["a3"]);
        let left: Vec<String> =
            fifo.queues.lock().queues["orders.fifo"].messages.iter().map(|message| message.body.clone()).collect();
        assert_eq!(left, ["b1", "a3", "a1", "a2"]);
    }
}
