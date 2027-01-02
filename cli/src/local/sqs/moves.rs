//! SQS's message move tasks on the template's queues, as FF answers them (`BE/src/queues/queue-move-tasks.ts`): a
//! dead-letter queue's messages sent back, each to the queue it came from or all to one, as new messages. On FF a
//! backend works on each move; here there is none to: each request to the queues first moves what is due by then, at
//! the move's rate, which gives the same answers.

use super::*;
use crate::local::http;

/// The most messages a move may be told to send back in a second, and the most moves one list gives: SQS's.
const MAX_MOVES_PER_SECOND: i64 = 500;
const MAX_MOVES_LISTED: i64 = 10;
/// The longest a move runs, SQS's: 36 hours.
const LONGEST: Millis = 36 * 3_600_000;

/// Why a message can't go, by SQS's names for the reasons.
const NO_SOURCE: &str = "CouldNotDetermineMessageSource";
const NO_QUEUE: &str = "AWS.SimpleQueueService.NonExistentQueue";

/// A move of a dead-letter queue's messages, running or ended.
#[derive(Clone, Debug)]
pub(super) struct Move {
    id: String,
    /// The dead-letter queue, by name.
    from: String,
    /// The queue its messages go to, by its ARN; none: each to the one it came from.
    destination: Option<String>,
    per_second: Option<usize>,
    status: &'static str,
    /// The messages the queue held when it started, and those moved since.
    to_move: usize,
    moved: usize,
    failure: Option<&'static str>,
    started_at: Millis,
}

impl Move {
    fn runs(&self) -> bool {
        self.status == "RUNNING"
    }

    /// How many messages it may have moved by now: a second's at its start, and as many with each second since.
    fn due(&self, now: Millis) -> usize {
        let seconds = usize::try_from((now - self.started_at) / 1000).unwrap_or(0);
        self.per_second.map_or(self.to_move, |rate| rate.saturating_mul(seconds + 1)).min(self.to_move)
    }

    /// The move as SQS lists it: its handle while it runs alone, and what it was given or came to, when it was.
    fn listed(&self, source_arn: &str) -> Value {
        let mut listed = json!({
            "Status": self.status,
            "SourceArn": source_arn,
            "ApproximateNumberOfMessagesMoved": self.moved,
            "ApproximateNumberOfMessagesToMove": self.to_move,
            "StartedTimestamp": self.started_at,
        });
        if self.runs() {
            listed["TaskHandle"] = handle(&self.id, source_arn).into();
        }
        if let Some(destination) = &self.destination {
            listed["DestinationArn"] = destination.as_str().into();
        }
        if let Some(rate) = self.per_second {
            listed["MaxNumberOfMessagesPerSecond"] = rate.into();
        }
        if let Some(failure) = self.failure {
            listed["FailureReason"] = failure.into();
        }
        listed
    }
}

/// A move's handle, as SQS gives it: what it names, in base64.
fn handle(id: &str, source_arn: &str) -> String {
    STANDARD.encode(json!({ "taskId": id, "sourceArn": source_arn }).to_string())
}

/// The move's ID and its queue's ARN that a handle names; refused, in SQS's words, when it is none.
fn named_by_handle(handle: &str) -> Result<(String, String), SqsError> {
    let named: Value = serde_json::from_slice(&http::lenient_base64(handle)).unwrap_or_default();
    let part = |name: &str| named.get(name).and_then(Value::as_str).map(str::to_owned);
    let is_id = |id: &String| {
        let parts: Vec<&str> = id.split('-').collect();
        parts.iter().map(|part| part.len()).eq([8, 4, 4, 4, 12])
            && parts.concat().bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    };
    part("taskId")
        .filter(is_id)
        .zip(part("sourceArn"))
        .ok_or_else(|| invalid_parameter("Value for parameter TaskHandle is invalid."))
}

fn resource_not_found(message: impl Into<String>) -> SqsError {
    SqsError::new(404, "ResourceNotFoundException", message)
}

impl State {
    /// What each move that runs has to move by now, moved. `arns` is what the queues' ARNs begin with.
    pub(super) fn work_on_moves(&mut self, now: Millis, arns: &str) {
        for index in 0..self.moves.len() {
            if self.moves[index].runs() {
                self.moves[index] = self.worked_on(self.moves[index].clone(), now, arns);
            }
        }
    }

    /// The move once what it has to move by now is moved, a FIFO queue's groups each in their order: ended when it moved as many messages as its queue held at
    /// its start, when none is left there, hidden ones waited for, when a message can't go, or after 36 hours.
    fn worked_on(&mut self, mut task: Move, now: Millis, arns: &str) -> Move {
        let mut leading = fifo::Leading::of(self.queue(&task.from));
        let messages = std::mem::take(&mut self.queue(&task.from).messages);
        let mut left = Vec::new();
        for message in messages.into_iter().filter(|message| message.expires_at > now) {
            let due = task.failure.is_none() && task.moved < task.due(now) && message.visible_at <= now;
            if !leading.goes(&message, due) {
                left.push(message);
                continue;
            }
            match self.goes_to(&task, &message, arns) {
                Ok(name) => {
                    self.keep_moved(&name, message, now);
                    task.moved += 1;
                }
                Err(reason) => {
                    task.failure = Some(reason);
                    left.push(message);
                }
            }
        }
        if task.failure.is_none() && now - task.started_at > LONGEST {
            task.failure = Some("TaskTimedOut");
        }
        if task.failure.is_some() {
            task.status = "FAILED";
        } else if task.moved >= task.to_move || left.is_empty() {
            task.status = "COMPLETED";
        }
        self.queue(&task.from).messages = left;
        task
    }

    /// The queue here a message goes to, by name, or why it can't go.
    fn goes_to(&self, task: &Move, message: &Message, arns: &str) -> Result<String, &'static str> {
        let arn = task.destination.as_deref().or(message.source.as_deref()).ok_or(NO_SOURCE)?;
        arn.strip_prefix(arns).filter(|name| self.queues.contains_key(*name)).map(str::to_owned).ok_or(NO_QUEUE)
    }

    /// A message moved to a queue as a new one: another ID, sent now, its receives and its source forgotten.
    fn keep_moved(&mut self, name: &str, message: Message, now: Millis) {
        let retention = self.queue(name).settings.retention_seconds;
        let message = Message {
            message_id: new_message_id(),
            sent_at: now,
            visible_at: now,
            expires_at: now + retention * 1000,
            receive_count: 0,
            first_received_at: None,
            source: None,
            earlier_receives: 0,
            ..message
        };
        self.append(name, message);
    }
}

impl Queues {
    /// The queue here an ARN names, as the operations that take one find it.
    fn queue_by_arn(&self, input: &Value, parameter: &str) -> Result<String, SqsError> {
        let arn = text(input, parameter).filter(|arn| !arn.is_empty()).ok_or_else(|| missing_parameter(parameter))?;
        self.named_by(arn).ok_or_else(|| {
            resource_not_found(format!("The resource that you specified for the {parameter} parameter doesn't exist."))
        })
    }

    pub(super) fn start_move(&self, input: &Value) -> Result<Value, SqsError> {
        let from = self.queue_by_arn(input, "SourceArn")?;
        let source_arn = self.arn(&from);
        let destination = match text(input, "DestinationArn") {
            Some(_) => Some(self.arn(&self.queue_by_arn(input, "DestinationArn")?)),
            None => None,
        };
        if destination.as_ref() == Some(&source_arn) {
            return Err(invalid_parameter("The destination must be another queue than the one its messages leave."));
        }
        let fifo = is_fifo_queue_name(&from);
        if destination.as_deref().is_some_and(|arn| is_fifo_queue_name(arn.rsplit(':').next().unwrap_or(arn)) != fifo) {
            let kind = if fifo { "FIFO" } else { "standard" };
            return Err(invalid_parameter(format!(
                "The destination must be a {kind} queue, as the one its messages leave."
            )));
        }
        let per_second = match input.get("MaxNumberOfMessagesPerSecond") {
            None | Some(Value::Null) => None,
            Some(_) => {
                let rate = integer(input, "MaxNumberOfMessagesPerSecond", 1, MAX_MOVES_PER_SECOND, 1)?;
                usize::try_from(rate).ok()
            }
        };
        let now = self.now();
        let mut state = self.lock();
        let goes_there = |queue: &Queue| {
            queue.settings.redrive.as_ref().is_some_and(|redrive| redrive.dead_letter_target_arn == source_arn)
        };
        if !state.queues.values().any(goes_there) {
            return Err(invalid_parameter("Source queue must be configured as a Dead Letter Queue."));
        }
        if state.moves.iter().any(|task| task.from == from && task.runs()) {
            return Err(invalid_parameter(
                "There is already a task running. Only one active task is allowed for a source queue arn at a given time.",
            ));
        }
        let held = state.counts(&from, now);
        let id = new_message_id();
        state.moves.push(Move {
            id: id.clone(),
            from,
            destination,
            per_second,
            status: "RUNNING",
            to_move: held.visible + held.not_visible + held.delayed,
            moved: 0,
            failure: None,
            started_at: now,
        });
        drop(state);
        // A long poll looks again, which moves what is due.
        self.news.notify_all();
        Ok(json!({ "TaskHandle": handle(&id, &source_arn) }))
    }

    /// The queue's moves, the last started first.
    pub(super) fn list_moves(&self, input: &Value) -> Result<Value, SqsError> {
        let from = self.queue_by_arn(input, "SourceArn")?;
        let most = usize::try_from(integer(input, "MaxResults", 1, MAX_MOVES_LISTED, 1)?).unwrap_or(1);
        let arn = self.arn(&from);
        let state = self.lock();
        let listed = state.moves.iter().rev().filter(|task| task.from == from).take(most).map(|task| task.listed(&arn));
        Ok(json!({ "Results": listed.collect::<Vec<_>>() }))
    }

    /// Stops a move: what it moved stays moved.
    pub(super) fn cancel_move(&self, input: &Value) -> Result<Value, SqsError> {
        let handle = text(input, "TaskHandle")
            .filter(|handle| !handle.is_empty())
            .ok_or_else(|| missing_parameter("TaskHandle"))?;
        let (id, source_arn) = named_by_handle(handle)?;
        let from = self.queue_by_arn(&json!({ "SourceArn": source_arn }), "SourceArn")?;
        let mut state = self.lock();
        let task = state
            .moves
            .iter_mut()
            .find(|task| task.id == id && task.from == from)
            .ok_or_else(|| resource_not_found("Task does not exist."))?;
        if !task.runs() {
            return Err(unsupported(format!(
                "The task has ended, {}: only a running one can be cancelled.",
                task.status
            )));
        }
        task.status = "CANCELLED";
        Ok(json!({ "ApproximateNumberOfMessagesMoved": task.moved }))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicI64, Ordering};

    use super::*;

    const REGION: &str = "tn-tunis-1";
    const ACCOUNT: &str = "000000000001";
    const CALLER: Caller = Caller { key_id: "AKFFAAAAAAAAAAAAAAAA", endpoint: "http://127.0.0.1:9000" };

    fn arn(name: &str) -> String {
        format!("arn:aws:sqs:{REGION}:{ACCOUNT}:{name}")
    }

    /// `orders` and `mail`, whose dead letters go to `dead` after one receive, `jobs` beside them, and their clock.
    fn queues() -> (Queues, Arc<AtomicI64>) {
        let at = Arc::new(AtomicI64::new(1_792_742_400_000));
        let to_dead = || QueueSettings {
            visibility_timeout: 0,
            redrive: Some(Redrive { dead_letter_target_arn: arn("dead"), max_receive_count: 1 }),
            ..QueueSettings::default()
        };
        let queues = [
            ("orders".to_owned(), to_dead()),
            ("mail".to_owned(), to_dead()),
            ("dead".to_owned(), QueueSettings::default()),
            ("jobs".to_owned(), QueueSettings::default()),
        ];
        let clock = Arc::clone(&at);
        (Queues::new(REGION, ACCOUNT, queues, Arc::new(move || clock.load(Ordering::SeqCst))), at)
    }

    fn run(queues: &Queues, operation: &str, input: Value) -> Result<Value, SqsError> {
        queues.run(operation, &input, &CALLER)
    }

    fn url(name: &str) -> String {
        format!("{}/{ACCOUNT}/{name}", CALLER.endpoint)
    }

    /// A message sent to a queue, and moved to its dead-letter queue by the receive after its only one.
    fn dead_letter(queues: &Queues, name: &str, body: &str) {
        run(queues, "SendMessage", json!({ "QueueUrl": url(name), "MessageBody": body })).unwrap();
        for _ in 0..2 {
            run(queues, "ReceiveMessage", json!({ "QueueUrl": url(name) })).unwrap();
        }
    }

    /// What a queue holds: each message's body, and its receives.
    fn held(queues: &Queues, name: &str) -> Vec<(String, u64)> {
        queues.lock().queues[name].messages.iter().map(|message| (message.body.clone(), message.receives())).collect()
    }

    fn last_move(queues: &Queues) -> Value {
        run(queues, "ListMessageMoveTasks", json!({ "SourceArn": arn("dead") })).unwrap()["Results"][0].clone()
    }

    #[test]
    fn dead_letters_go_back_to_the_queues_they_came_from_as_new_messages() {
        let (queues, _) = queues();
        dead_letter(&queues, "orders", "one");
        dead_letter(&queues, "mail", "two");
        assert_eq!(held(&queues, "dead"), [("one".to_owned(), 1), ("two".to_owned(), 1)]);
        let before: Vec<String> = queues.lock().queues["dead"].messages.iter().map(|m| m.message_id.clone()).collect();

        let started = run(&queues, "StartMessageMoveTask", json!({ "SourceArn": arn("dead") })).unwrap();

        assert_eq!(named_by_handle(started["TaskHandle"].as_str().unwrap()).unwrap().1, arn("dead"));
        assert_eq!(
            last_move(&queues),
            json!({
                "Status": "COMPLETED", "SourceArn": arn("dead"), "ApproximateNumberOfMessagesMoved": 2,
                "ApproximateNumberOfMessagesToMove": 2, "StartedTimestamp": 1_792_742_400_000_i64,
            })
        );
        assert_eq!(held(&queues, "orders"), [("one".to_owned(), 0)]);
        assert_eq!(held(&queues, "mail"), [("two".to_owned(), 0)]);
        assert!(held(&queues, "dead").is_empty());
        let state = queues.lock();
        assert!(!before.contains(&state.queues["orders"].messages[0].message_id));
        assert_eq!(state.queues["orders"].messages[0].source, None);
    }

    #[test]
    fn a_move_keeps_to_its_rate_and_its_cancel_keeps_what_it_moved() {
        let (queues, at) = queues();
        for body in ["one", "two", "three"] {
            dead_letter(&queues, "orders", body);
        }
        let input =
            json!({ "SourceArn": arn("dead"), "DestinationArn": arn("jobs"), "MaxNumberOfMessagesPerSecond": 1 });
        let started = run(&queues, "StartMessageMoveTask", input.clone()).unwrap();
        assert_eq!(last_move(&queues)["ApproximateNumberOfMessagesMoved"], 1);
        assert!(
            run(&queues, "StartMessageMoveTask", input)
                .unwrap_err()
                .message
                .starts_with("There is already a task running.")
        );
        at.fetch_add(1000, Ordering::SeqCst);
        let running = last_move(&queues);
        assert_eq!(
            [&running["Status"], &running["TaskHandle"], &running["DestinationArn"]],
            [&json!("RUNNING"), &started["TaskHandle"], &json!(arn("jobs"))]
        );
        assert_eq!(running["MaxNumberOfMessagesPerSecond"], 1);

        let cancelled = run(&queues, "CancelMessageMoveTask", started.clone()).unwrap();

        assert_eq!(cancelled, json!({ "ApproximateNumberOfMessagesMoved": 2 }));
        at.fetch_add(5000, Ordering::SeqCst);
        assert_eq!((last_move(&queues)["Status"].as_str(), held(&queues, "jobs").len()), (Some("CANCELLED"), 2));
        assert_eq!(held(&queues, "dead"), [("three".to_owned(), 1)]);
        let again = run(&queues, "CancelMessageMoveTask", started).unwrap_err();
        assert_eq!(
            (again.kind, again.message.as_str()),
            ("UnsupportedOperation", "The task has ended, CANCELLED: only a running one can be cancelled.")
        );
        let unknown = json!({ "TaskHandle": handle(&new_message_id(), &arn("dead")) });
        assert_eq!(run(&queues, "CancelMessageMoveTask", unknown).unwrap_err().message, "Task does not exist.");
    }

    #[test]
    fn a_move_waits_for_hidden_messages_and_fails_on_one_that_came_from_no_queue() {
        let (queues, at) = queues();
        dead_letter(&queues, "orders", "one");
        run(&queues, "ReceiveMessage", json!({ "QueueUrl": url("dead") })).unwrap();
        run(&queues, "StartMessageMoveTask", json!({ "SourceArn": arn("dead") })).unwrap();
        assert_eq!((last_move(&queues)["Status"].as_str(), held(&queues, "orders").len()), (Some("RUNNING"), 0));
        at.fetch_add(30_000, Ordering::SeqCst);
        assert_eq!((last_move(&queues)["Status"].as_str(), held(&queues, "orders").len()), (Some("COMPLETED"), 1));

        run(&queues, "SendMessage", json!({ "QueueUrl": url("dead"), "MessageBody": "by hand" })).unwrap();
        run(&queues, "StartMessageMoveTask", json!({ "SourceArn": arn("dead") })).unwrap();
        let failed = last_move(&queues);
        assert_eq!([&failed["Status"], &failed["FailureReason"]], [&json!("FAILED"), &json!(NO_SOURCE)]);
        assert_eq!(held(&queues, "dead"), [("by hand".to_owned(), 0)]);

        // Received and kept hidden, a message is waited for 36 hours at most.
        let hide = json!({ "QueueUrl": url("dead"), "VisibilityTimeout": 43_200 });
        run(&queues, "ReceiveMessage", hide.clone()).unwrap();
        run(&queues, "StartMessageMoveTask", json!({ "SourceArn": arn("dead"), "DestinationArn": arn("jobs") }))
            .unwrap();
        for _ in 0..3 {
            assert_eq!(last_move(&queues)["Status"], "RUNNING");
            at.fetch_add(43_200_000 - 1000, Ordering::SeqCst);
            let mut state = queues.lock();
            state.queue("dead").messages[0].visible_at += 43_200_000;
        }
        at.fetch_add(10_000, Ordering::SeqCst);
        assert_eq!(last_move(&queues)["FailureReason"], "TaskTimedOut");
    }
}
