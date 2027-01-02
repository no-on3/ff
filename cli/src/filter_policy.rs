//! SNS's filter policies, which of a topic's messages a subscription gets, and EventBridge's patterns, which of a
//! queue's messages a function that reads it gets, as FF's backend reads them (BE/src/common/filter-policy.ts): one
//! language, each service with rules of its own; a policy and a message in, wanted or not out. The cases of both are the
//! backend's tables, so that ff refuses a template's policy in the words FF's API would, and leaves out the messages FF
//! leaves out.

use std::collections::BTreeSet;
use std::net::IpAddr;

use serde_json::{Map, Value};

/// What a policy reads of a message, by SNS's names: its attributes, or its body, a JSON object.
pub const MESSAGE_ATTRIBUTES: &str = "MessageAttributes";
pub const MESSAGE_BODY: &str = "MessageBody";

/// What the two services read differently.
#[derive(Debug)]
pub struct Rules {
    max_bytes: usize,
    max_keys: usize,
    max_combinations: u64,
    /// What a key's values count for among the combinations, by how deep the key is.
    combinations: fn(u64, u64) -> u64,
    /// The most wildcards in a text, and the most points that a policy's may cost together; None, as many as it holds.
    wildcards: Option<(usize, usize)>,
    /// The largest number compared, and a number as it is compared.
    max_number: f64,
    compared: fn(f64) -> f64,
    /// Whether null and the empty text are values as any other for `exists`, and null for `anything-but`.
    null_is_a_value: bool,
    /// Whether a prefix and a suffix may ignore the case, and an anything-but hold a list of any of them.
    nests_more: bool,
}

/// SNS's: its limits, and its numbers compared to five digits after the point.
static SNS: Rules = Rules {
    max_bytes: 256 * 1024,
    max_keys: 5,
    max_combinations: 150,
    combinations: |values, level| values * level,
    wildcards: Some((3, 100)),
    max_number: 1e9,
    compared: |value| (value * 1e5 + 0.5).floor(),
    null_is_a_value: false,
    nests_more: false,
};

/// EventBridge's, for a pattern of Lambda's, 4,096 characters at most: only its "or"s make combinations, and its
/// numbers are compared as they are.
static EVENTBRIDGE: Rules = Rules {
    max_bytes: 16 * 1024,
    max_keys: usize::MAX,
    max_combinations: 1000,
    combinations: |_, _| 1,
    wildcards: None,
    max_number: 9_007_199_254_740_992.0,
    compared: |value| value,
    null_is_a_value: true,
    nests_more: true,
};

/// The most keys that one message may have to satisfy together: as many as the backend's, where which of them it does
/// is a number's bits, as here.
const MOST_TOGETHER: usize = 30;

/// How much the filters of one message go through together, each value read and each pattern it is held against one,
/// how much of a text one pattern goes through for each of these, and how deep a filter goes into a message: FF's own
/// limits.
const MOST_WORK: i64 = 1_000_000;
const TEXT_PER_WORK: usize = 64;
const MAX_DEPTH: usize = 500;

const TOO_COMPLEX: &str = "Filter policy is too complex";
const NOT_NESTED: &str = "Filter policy scope MessageAttributes does not support nested filter policy";
const ANYTHING_BUT_WHAT: &str = "Value of anything-but must be an array or single string/number value.";
const IGNORING_CASE: &str = "equals-ignore-case";
const OPERATORS: [&str; 8] =
    ["prefix", "suffix", IGNORING_CASE, "wildcard", "cidr", "numeric", "exists", "anything-but"];

/// Why a policy is refused, in AWS's words.
type Refused = String;

fn refused<T>(reason: impl Into<String>) -> Result<T, Refused> {
    Err(reason.into())
}

fn too_many_keys(most: usize) -> Refused {
    format!("Filter policy can not have more than {most} keys")
}

/// A numeric's comparison with a bound.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Comparison {
    Equal,
    Less,
    LessOrEqual,
    Greater,
    GreaterOrEqual,
}

impl Comparison {
    fn of(operator: &str) -> Option<Self> {
        Some(match operator {
            "=" => Self::Equal,
            "<" => Self::Less,
            "<=" => Self::LessOrEqual,
            ">" => Self::Greater,
            ">=" => Self::GreaterOrEqual,
            _ => return None,
        })
    }

    fn holds(self, value: f64, bound: f64) -> bool {
        match self {
            Self::Equal => value == bound,
            Self::Less => value < bound,
            Self::LessOrEqual => value <= bound,
            Self::Greater => value > bound,
            Self::GreaterOrEqual => value >= bound,
        }
    }
}

/// One of the values a policy lists for a key.
#[derive(Debug)]
enum Pattern {
    Value(Value),
    Text(TextTest, String),
    /// The same whatever the case, with a text in lower case.
    TextIgnoringCase(TextTest, String),
    /// The texts between the wildcards, one more than there are of them.
    Wildcard(Vec<String>),
    /// A network of one of IP's versions: an address, and how many of its first bits count.
    Network(IpAddr, u32),
    /// Every comparison, each with its bound.
    Numeric(Vec<(Comparison, f64)>),
    /// Whether the message has the key, to SNS with a value that is neither null nor empty.
    Exists(bool),
    /// A value, which null is not to SNS, that none of these takes.
    AnythingBut(Vec<Pattern>),
}

/// What a text is held against.
#[derive(Clone, Copy, Debug)]
enum TextTest {
    Prefix,
    Suffix,
    Equals,
}

impl TextTest {
    fn holds(self, text: &str, wanted: &str) -> bool {
        match self {
            Self::Prefix => text.starts_with(wanted),
            Self::Suffix => text.ends_with(wanted),
            Self::Equals => text == wanted,
        }
    }
}

impl Pattern {
    fn takes(&self, value: &Value, rules: &Rules) -> bool {
        let text = value.as_str();
        match self {
            Self::Value(wanted) => is_same(wanted, value, rules),
            Self::Text(test, wanted) => text.is_some_and(|text| test.holds(text, wanted)),
            Self::TextIgnoringCase(test, wanted) => text.is_some_and(|text| test.holds(&text.to_lowercase(), wanted)),
            Self::Wildcard(literals) => text.is_some_and(|text| fits(text, literals)),
            Self::Network(network, bits) => {
                text.and_then(|text| text.parse().ok()).is_some_and(|address| is_in(address, *network, *bits))
            }
            Self::Numeric(comparisons) => value
                .as_f64()
                .and_then(|number| scaled(number, rules))
                .is_some_and(|number| comparisons.iter().all(|(comparison, bound)| comparison.holds(number, *bound))),
            Self::Exists(wanted) => *wanted && (rules.null_is_a_value || (!value.is_null() && text != Some(""))),
            Self::AnythingBut(patterns) => {
                (rules.null_is_a_value || !value.is_null())
                    && !patterns.iter().any(|pattern| pattern.takes(value, rules))
            }
        }
    }

    /// Whether a message without the key satisfies it, which no value then does.
    fn is_absence(&self) -> bool {
        matches!(self, Self::Exists(false))
    }

    /// How many wildcards it has.
    fn wildcards(&self) -> usize {
        match self {
            Self::Wildcard(literals) => literals.len() - 1,
            Self::AnythingBut(patterns) => patterns.iter().map(Self::wildcards).sum(),
            _ => 0,
        }
    }

    /// What SNS counts it for, in a policy with wildcards.
    fn points(&self) -> usize {
        match (self.wildcards(), self) {
            (0, Self::AnythingBut(_)) => 1,
            (wildcards @ 0..=1, _) => wildcards,
            (wildcards, _) => 3 * wildcards,
        }
    }
}

/// A number as the service compares it; None for one out of its range.
fn scaled(value: f64, rules: &Rules) -> Option<f64> {
    (value.abs() <= rules.max_number).then(|| (rules.compared)(value))
}

fn is_same(wanted: &Value, value: &Value, rules: &Rules) -> bool {
    match (wanted.as_f64(), value.as_f64()) {
        (Some(wanted), Some(value)) => {
            wanted == value || scaled(wanted, rules).is_some_and(|wanted| Some(wanted) == scaled(value, rules))
        }
        _ => wanted == value,
    }
}

/// Whether a text is `literals` with any characters, none included, between each and the next.
fn fits(text: &str, literals: &[String]) -> bool {
    let [first, others @ .., last] = literals else { return literals.first().is_some_and(|only| only == text) };
    if text.len() < first.len() + last.len() || !text.starts_with(first.as_str()) || !text.ends_with(last.as_str()) {
        return false;
    }
    // What is between two wildcards is found where it comes first: no later place leaves the rest more room.
    let mut from = first.len();
    for literal in others {
        let Some(found) = text[from..].find(literal.as_str()) else { return false };
        from += found + literal.len();
    }
    from <= text.len() - last.len()
}

fn is_in(address: IpAddr, network: IpAddr, bits: u32) -> bool {
    let (address, network, width) = match (address, network) {
        (IpAddr::V4(address), IpAddr::V4(network)) => (u32::from(address).into(), u32::from(network).into(), 32),
        (IpAddr::V6(address), IpAddr::V6(network)) => (u128::from(address), u128::from(network), 128),
        _ => return false,
    };
    // No bit counts: every address of the version, and no shift by a whole number's width.
    (address ^ network).checked_shr(width - bits).unwrap_or(0) == 0
}

/// The start of what a policy says, as a refusal repeats it: of an array or an object, its first character.
fn shown(value: &Value) -> String {
    let text = match value {
        Value::Array(_) => "[".to_owned(),
        Value::Object(_) => "{".to_owned(),
        Value::String(text) => text.clone(),
        Value::Number(number) => number.as_f64().unwrap_or_default().to_string(),
        other => other.to_string(),
    };
    text.chars().take(100).collect()
}

/// numeric: one comparison, or a range, from a bottom to a top.
fn numeric(terms: &Value, rules: &Rules) -> Result<Pattern, Refused> {
    let Some(terms) = terms.as_array() else { return refused("Value of numeric must be an array.") };
    let bound_of = |operator: &str, bound: Option<&Value>| match bound.and_then(Value::as_f64) {
        None => refused(format!("Value of {} must be numeric", if operator == "=" { "equals" } else { operator })),
        Some(bound) => scaled(bound, rules).map_or_else(
            || {
                let most = rules.max_number;
                refused(format!("Value must be between {} and {most}, inclusive", -most))
            },
            Result::Ok,
        ),
    };
    let first = match terms.first() {
        Some(Value::String(first)) => first,
        other => {
            let given = other.map_or("]".to_owned(), shown);
            return refused(format!("Invalid member in numeric match: {given}"));
        }
    };
    let Some(from) = Comparison::of(first) else {
        return refused(format!("Unrecognized numeric range operator: {}", shown(&terms[0])));
    };
    let bottom = bound_of(first, terms.get(1))?;
    let Some(second) = terms.get(2) else { return Ok(Pattern::Numeric(vec![(from, bottom)])) };
    if !matches!(from, Comparison::Greater | Comparison::GreaterOrEqual) {
        return refused("Too many elements in numeric expression");
    }
    let Some(operator) = second.as_str() else {
        return refused(format!("Bad value in numeric range: {}", shown(second)));
    };
    let Some(to @ (Comparison::Less | Comparison::LessOrEqual)) = Comparison::of(operator) else {
        return refused(format!("Bad numeric range operator: {}", shown(second)));
    };
    let top = bound_of(operator, terms.get(3))?;
    if terms.len() > 4 {
        return refused("Too many terms in numeric range expression");
    }
    if bottom >= top {
        return refused("Bottom must be less than top");
    }
    Ok(Pattern::Numeric(vec![(from, bottom), (to, top)]))
}

/// cidr: an address in a network, both of IP's version 4 or both of its 6.
fn cidr(network: &Value) -> Result<Pattern, Refused> {
    // AWS's own words, which name another pattern.
    let Some(network) = network.as_str() else { return refused("prefix match pattern must be a string") };
    let Some((address, mask)) = network.split_once('/').filter(|(_, mask)| !mask.contains('/')) else {
        return refused("Malformed CIDR, one '/' required");
    };
    let is_number = (1..=9).contains(&mask.len()) && mask.bytes().all(|byte| byte.is_ascii_digit());
    let Some(bits) = mask.parse::<u32>().ok().filter(|_| is_number) else {
        return refused("Malformed CIDR, mask bits must be an integer");
    };
    let Ok(parsed) = address.parse::<IpAddr>() else {
        return refused(format!("Nonstandard IP address: {}", shown(&address.into())));
    };
    let (version, most) = if parsed.is_ipv4() { (4, 32) } else { (6, 128) };
    if bits > most {
        return refused(format!("Malformed CIDR, mask bits must be at most {most} for an IPv{version} address"));
    }
    Ok(Pattern::Network(parsed, bits))
}

/// wildcard: a text in which each `*` stands for any characters, none included; `\*` and `\\` are the characters
/// themselves.
fn wildcard(pattern: &Value, rules: &Rules) -> Result<Pattern, Refused> {
    let Some(pattern) = pattern.as_str() else { return refused("wildcard match pattern must be a string") };
    let mut literals = vec![String::new()];
    let mut characters = pattern.chars().enumerate();
    while let Some((at, character)) = characters.next() {
        let character = match character {
            '*' => {
                if literals.len() > 1 && literals.last().is_some_and(String::is_empty) {
                    return refused(format!("Consecutive wildcard characters at pos {}", at - 1));
                }
                literals.push(String::new());
                continue;
            }
            '\\' => match characters.next() {
                Some((_, escaped @ ('*' | '\\'))) => escaped,
                _ => return refused(format!("Invalid escape character at pos {at}")),
            },
            other => other,
        };
        literals.last_mut().expect("one at least").push(character);
    }
    if let Some((most, _)) = rules.wildcards.filter(|(most, _)| literals.len() - 1 > *most) {
        return refused(format!("wildcard match pattern can not have more than {most} wildcards"));
    }
    Ok(Pattern::Wildcard(literals))
}

/// The one operator an object of a policy's list holds, and what it is given.
fn operator_of(value: &Map<String, Value>) -> Result<(&str, &Value), Refused> {
    let mut members = value.iter();
    match (members.next(), members.next()) {
        (None, _) => refused("Empty objects are not allowed"),
        (Some(_), Some(_)) => refused("Only one key allowed in match expression"),
        (Some((name, given)), None) => Ok((name, given)),
    }
}

/// What an anything-but holds of another operator: one value, or a list of them where the rules let it.
fn nested_in(name: &str, given: &Value, rules: &Rules) -> Result<Vec<Pattern>, Refused> {
    let is_nested = ["prefix", "suffix", "wildcard"].contains(&name) || (rules.nests_more && name == IGNORING_CASE);
    if !is_nested {
        return refused(format!("Unsupported anything-but pattern: {}", shown(&name.into())));
    }
    if !rules.nests_more {
        return Ok(vec![operator(name, given, rules)?]);
    }
    let values = given.as_array().map_or(std::slice::from_ref(given), Vec::as_slice);
    if values.is_empty() {
        return refused("Empty arrays are not allowed");
    }
    let is_end = ["prefix", "suffix"].contains(&name);
    let read = values.iter().map(|value| match value {
        Value::String(text) if is_end && text.is_empty() => refused("Null prefix/suffix not allowed"),
        Value::String(_) => operator(name, value, rules),
        Value::Object(_) => refused(ANYTHING_BUT_WHAT),
        _ if is_end => refused("prefix/suffix match pattern must be a string"),
        _ if name == IGNORING_CASE => {
            refused("Inside anything-but/equals-ignore-case list, number|start|null|boolean is not supported.")
        }
        _ => refused("wildcard match pattern must be a string"),
    });
    read.collect()
}

/// anything-but: a value that is none of those listed, nor what a prefix, a suffix or a wildcard says.
fn anything_but(given: &Value, rules: &Rules) -> Result<Pattern, Refused> {
    if let Value::Object(nested) = given {
        let (name, value) = operator_of(nested)?;
        return Ok(Pattern::AnythingBut(nested_in(name, value, rules)?));
    }
    let values = given.as_array().map_or(std::slice::from_ref(given), Vec::as_slice);
    if values.is_empty() {
        return refused("Empty arrays are not allowed");
    }
    if !values.iter().all(|value| value.is_string() || value.is_number()) {
        return refused(ANYTHING_BUT_WHAT);
    }
    if values.iter().any(Value::is_string) && values.iter().any(Value::is_number) {
        return refused(
            "Inside anything but list, either all values are number or string, mixed type is not supported",
        );
    }
    Ok(Pattern::AnythingBut(values.iter().cloned().map(Pattern::Value).collect()))
}

/// prefix, suffix and equals-ignore-case; EventBridge's first two may ignore the case too.
fn text_pattern(name: &str, test: TextTest, given: &Value, rules: &Rules) -> Result<Pattern, Refused> {
    let ignoring_case = |text: &str| Ok(Pattern::TextIgnoringCase(test, text.to_lowercase()));
    match (given, test) {
        (Value::String(text), TextTest::Equals) => return ignoring_case(text),
        (Value::String(text), _) => return Ok(Pattern::Text(test, text.clone())),
        (Value::Object(nested), TextTest::Prefix | TextTest::Suffix) if rules.nests_more => {
            if let (IGNORING_CASE, Value::String(text)) = operator_of(nested)? {
                return ignoring_case(text);
            }
        }
        _ => {}
    }
    refused(format!("{name} match pattern must be a string"))
}

/// What an operator of AWS's makes of what it is given.
fn operator(name: &str, given: &Value, rules: &Rules) -> Result<Pattern, Refused> {
    match name {
        "prefix" => text_pattern(name, TextTest::Prefix, given, rules),
        "suffix" => text_pattern(name, TextTest::Suffix, given, rules),
        IGNORING_CASE => text_pattern(name, TextTest::Equals, given, rules),
        "wildcard" => wildcard(given, rules),
        "cidr" => cidr(given),
        "numeric" => numeric(given, rules),
        "exists" => match given.as_bool() {
            Some(wanted) => Ok(Pattern::Exists(wanted)),
            None => refused("exists match pattern must be either true or false."),
        },
        "anything-but" => anything_but(given, rules),
        other => refused(format!("Unrecognized match type {}", shown(&other.into()))),
    }
}

fn pattern_of(value: &Value, rules: &Rules) -> Result<Pattern, Refused> {
    match value {
        Value::Array(_) => refused("Match value must be String, number, true, false, or null"),
        Value::Object(members) => operator_of(members).and_then(|(name, given)| operator(name, given, rules)),
        scalar => Ok(Pattern::Value(scalar.clone())),
    }
}

/// The branches of AWS's "or", two objects or more, none naming an operator: otherwise `$or` is a key as any other.
fn or_branches<'a>(name: &str, value: &'a Value) -> Option<Vec<&'a Map<String, Value>>> {
    let is_branch = |branch: &&Map<String, Value>| !branch.keys().any(|key| OPERATORS.contains(&key.as_str()));
    let branches: Option<Vec<_>> = value.as_array()?.iter().map(|one| one.as_object().filter(is_branch)).collect();
    branches.filter(|branches| name == "$or" && branches.len() > 1)
}

fn path_of(parent: &str, name: &str) -> String {
    if parent.is_empty() { name.to_owned() } else { format!("{parent}.{name}") }
}

/// What a member of a policy's level is.
enum Member<'a> {
    Or(Vec<&'a Map<String, Value>>),
    Level(&'a Map<String, Value>),
    Values(&'a [Value]),
}

/// A level's members, within AWS's rules on what it holds.
fn members_of(level: &Map<String, Value>) -> Result<Vec<(&str, Member<'_>)>, Refused> {
    if level.is_empty() {
        return refused("Empty objects are not allowed");
    }
    let members = level.iter().map(|(name, value)| {
        let member = match (or_branches(name, value), value) {
            (Some(branches), _) => Member::Or(branches),
            (None, Value::Object(level)) => Member::Level(level),
            (None, Value::Array(values)) if values.is_empty() => return refused("Empty arrays are not allowed"),
            (None, Value::Array(values)) => Member::Values(values),
            _ => return refused(format!("\"{}\" must be an object or an array", shown(&name.as_str().into()))),
        };
        Ok((name.as_str(), member))
    });
    members.collect()
}

/// How many combinations a policy makes, as the service counts them: what each key counts for, multiplied; a level's
/// "or" the sum of its branches. `paths` gets the keys' paths. Counted before the policy is read any further, as what it
/// is read into grows as they do.
fn combinations_of(
    level: &Map<String, Value>,
    parent: &str,
    depth: u64,
    paths: &mut BTreeSet<String>,
    rules: &Rules,
) -> Result<u64, Refused> {
    // Deeper than this, one key's one value is too many of SNS's.
    if depth > rules.max_combinations {
        return refused(TOO_COMPLEX);
    }
    let mut product = 1_u64;
    for (name, member) in members_of(level)? {
        let count = match member {
            Member::Or(branches) => {
                let mut sum = 0_u64;
                for branch in branches {
                    sum = sum.saturating_add(combinations_of(branch, parent, depth, paths, rules)?);
                }
                sum
            }
            Member::Level(level) => combinations_of(level, &path_of(parent, name), depth + 1, paths, rules)?,
            Member::Values(values) => {
                paths.insert(path_of(parent, name));
                (rules.combinations)(values.len() as u64, depth)
            }
        };
        product = product.saturating_mul(count);
    }
    Ok(product)
}

/// A key a policy names, by its path, and the values it takes, any of them.
#[derive(Debug)]
struct Key {
    path: String,
    patterns: Vec<Pattern>,
}

/// A policy read: its keys, and lists of them by their places, a message being wanted when every key of one list takes
/// it.
#[derive(Debug)]
pub struct Filter {
    rules: &'static Rules,
    keys: Vec<Key>,
    lists: Vec<Vec<usize>>,
    /// The paths of the keys, and those that lead to one.
    leading: BTreeSet<String>,
}

/// What a filter says of a message; `Unread` of one that would take too long to go through.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Verdict {
    Wanted,
    Unwanted,
    Unread,
}

impl Filter {
    /// A filter policy of SNS's read, for the scope it is for; None for the empty one, which every message passes.
    /// Refused as FF's API refuses it after "Invalid parameter: ".
    pub fn of(policy: &Value, scope: &str) -> Result<Option<Self>, Refused> {
        let said = |why: Refused| if why == NOT_NESTED { why } else { format!("FilterPolicy: {why}") };
        Self::read(policy, scope, &SNS).map_err(said)
    }

    /// One of EventBridge's patterns read, as a mapping's FilterCriteria holds them; None for the empty one. Refused
    /// with why, as FF's API says it after Lambda's words.
    pub fn of_pattern(pattern: &Value) -> Result<Option<Self>, Refused> {
        Self::read(pattern, MESSAGE_BODY, &EVENTBRIDGE)
    }

    fn read(policy: &Value, scope: &str, rules: &'static Rules) -> Result<Option<Self>, Refused> {
        if policy.to_string().len() > rules.max_bytes {
            return refused(format!("Filter policy can not hold more than {} bytes", rules.max_bytes));
        }
        let Some(policy) = policy.as_object() else { return refused("Filter is not an object") };
        if policy.is_empty() {
            return Ok(None);
        }
        let mut paths = BTreeSet::new();
        let combinations = combinations_of(policy, "", 1, &mut paths, rules)?;
        if paths.len() > rules.max_keys {
            return Err(too_many_keys(rules.max_keys));
        }
        if combinations > rules.max_combinations {
            return refused(TOO_COMPLEX);
        }
        if scope == MESSAGE_ATTRIBUTES && is_nested(policy) {
            return refused(NOT_NESTED);
        }
        let leading = paths.iter().flat_map(|path| {
            let before = path.match_indices('.').map(|(at, _)| path[..at].to_owned());
            before.chain([path.clone()])
        });
        let mut filter = Self { rules, keys: Vec::new(), lists: Vec::new(), leading: leading.collect() };
        filter.lists = filter.lists_of(policy, "")?;
        // An "or" inside another may name a key again: each list is as short as the keys may be many.
        let most = rules.max_keys.min(MOST_TOGETHER);
        if filter.lists.iter().any(|list| list.len() > most) {
            return Err(too_many_keys(most));
        }
        if rules.wildcards.is_some_and(|(_, points)| filter.wildcard_points() > points) {
            return refused(TOO_COMPLEX);
        }
        Ok(Some(filter))
    }

    /// The lists of keys a level of a policy says, each of its own "or"s taken a branch at a time; the keys added to
    /// the filter's.
    fn lists_of(&mut self, level: &Map<String, Value>, parent: &str) -> Result<Vec<Vec<usize>>, Refused> {
        let mut lists = vec![Vec::new()];
        for (name, member) in members_of(level)? {
            let more = match member {
                Member::Or(branches) => {
                    let mut all = Vec::new();
                    for branch in branches {
                        all.append(&mut self.lists_of(branch, parent)?);
                    }
                    all
                }
                Member::Level(level) => self.lists_of(level, &path_of(parent, name))?,
                Member::Values(values) => {
                    let patterns =
                        values.iter().map(|value| pattern_of(value, self.rules)).collect::<Result<_, _>>()?;
                    self.keys.push(Key { path: path_of(parent, name), patterns });
                    vec![vec![self.keys.len() - 1]]
                }
            };
            let with_each =
                |list: &Vec<usize>| more.iter().map(|added| [&list[..], added].concat()).collect::<Vec<_>>();
            lists = lists.iter().flat_map(with_each).collect();
        }
        Ok(lists)
    }

    /// What SNS lets the keys with wildcards cost, together.
    fn wildcard_points(&self) -> usize {
        let with_wildcards = self.keys.iter().filter(|key| key.patterns.iter().any(|one| one.wildcards() > 0));
        with_wildcards.map(|key| key.patterns.iter().map(Pattern::points).sum::<usize>() * key.patterns.len()).sum()
    }

    /// What the filter says of an object: a message's body, or its attributes as one (`attributes_as_read`). One that
    /// has nothing in it is wanted by no filter, as SNS says.
    pub fn verdict(&self, message: &Value, work: &mut Work) -> Verdict {
        self.verdict_among(message, work, |_| true)
    }

    /// The same by the lists of keys alone whose every path `counts` takes, the others wanting nothing.
    pub fn verdict_among(&self, message: &Value, work: &mut Work, counts: impl Fn(&str) -> bool) -> Verdict {
        if message.as_object().is_none_or(Map::is_empty) {
            return Verdict::Unwanted;
        }
        let mut reader = Reader { filter: self, work, is_too_deep: false };
        let mut present = BTreeSet::new();
        reader.present(message, "", 0, &mut present);
        if reader.has_left_some() {
            return Verdict::Unread;
        }
        let mut lists = self.lists.iter().filter(|list| list.iter().all(|place| counts(&self.keys[*place].path)));
        let wanted = lists.any(|list| {
            // What a missing key satisfies is settled by the whole message; the others, by values that go together.
            let keys: Vec<&Key> = list
                .iter()
                .map(|place| &self.keys[*place])
                .filter(|key| present.contains(&key.path) || !key.patterns.iter().any(Pattern::is_absence))
                .collect();
            keys.iter().all(|key| present.contains(&key.path))
                && reader.ways(message, "", &keys).contains(&((1 << keys.len()) - 1))
        });
        match (reader.has_left_some(), wanted) {
            (true, _) => Verdict::Unread,
            (false, true) => Verdict::Wanted,
            (false, false) => Verdict::Unwanted,
        }
    }
}

/// Whether a policy has a key under another.
fn is_nested(policy: &Map<String, Value>) -> bool {
    policy.iter().any(|(name, value)| {
        value.is_object() || or_branches(name, value).is_some_and(|branches| branches.into_iter().any(is_nested))
    })
}

/// The work that one message's filters have left.
pub struct Work(i64);

impl Default for Work {
    fn default() -> Self {
        Self(MOST_WORK)
    }
}

impl Work {
    /// Takes `amount` of it; false when there isn't that much.
    fn take(&mut self, amount: usize) -> bool {
        self.0 = self.0.saturating_sub_unsigned(amount as u64);
        self.0 >= 0
    }
}

/// Goes through a message for the keys of a filter.
struct Reader<'a> {
    filter: &'a Filter,
    work: &'a mut Work,
    is_too_deep: bool,
}

impl Reader<'_> {
    /// Whether some of the message wasn't read: what the filter says of it can't be told.
    fn has_left_some(&self) -> bool {
        self.is_too_deep || self.work.0 < 0
    }

    /// The paths of the filter's keys that the message has a value for, added to `found`.
    fn present(&mut self, value: &Value, path: &str, depth: usize, found: &mut BTreeSet<String>) {
        self.is_too_deep |= depth > MAX_DEPTH;
        if !self.work.take(1) || self.is_too_deep {
            return;
        }
        match value {
            Value::Array(elements) => {
                for element in elements {
                    self.present(element, path, depth + 1, found);
                }
            }
            Value::Object(members) => {
                for (child, at) in self.children(members, path) {
                    self.present(child, &at, depth + 1, found);
                }
            }
            _ => {
                found.insert(path.to_owned());
            }
        }
    }

    /// Which of `keys` the value satisfies together, each way it does as the keys' bits: of an array, one element at a
    /// time, so that two keys under it hold for the same element; of an object, every member at once. For a message
    /// that `present` has read whole, so no deeper than it goes.
    fn ways(&mut self, value: &Value, path: &str, keys: &[&Key]) -> BTreeSet<u32> {
        let none = BTreeSet::from([0]);
        if !self.work.take(1) {
            return none;
        }
        match value {
            Value::Array(elements) => {
                let ways = elements.iter().fold(none, |ways, element| &ways | &self.ways(element, path, keys));
                self.best(ways)
            }
            Value::Object(members) => self.children(members, path).into_iter().fold(none, |ways, (child, at)| {
                let more = self.ways(child, &at, keys);
                if !self.work.take(ways.len() * more.len() - 1) {
                    return ways;
                }
                ways.iter().flat_map(|way| more.iter().map(move |other| way | other)).collect()
            }),
            scalar => {
                let taken = keys.iter().enumerate().filter(|(_, key)| key.path == path && self.takes(key, scalar));
                BTreeSet::from([taken.fold(0, |bits, (place, _)| bits | (1 << place))])
            }
        }
    }

    /// The ways without those that another is as good as, satisfying the same keys and more.
    fn best(&mut self, ways: BTreeSet<u32>) -> BTreeSet<u32> {
        if ways.len() == 1 || !self.work.take(ways.len() * ways.len()) {
            return ways;
        }
        let is_best = |way: &&u32| !ways.iter().any(|other| other != *way && other & **way == **way);
        ways.iter().filter(is_best).copied().collect()
    }

    fn takes(&mut self, key: &Key, value: &Value) -> bool {
        let texts = value.as_str().map_or(0, |text| text.len() / TEXT_PER_WORK);
        let rules = self.filter.rules;
        self.work.take(key.patterns.len() * (1 + texts))
            && key.patterns.iter().any(|pattern| pattern.takes(value, rules))
    }

    /// The members of an object that are one of the filter's keys or lead to one, with their paths: a name with dots in
    /// it says the same path as names one in the other.
    fn children<'v>(&mut self, members: &'v Map<String, Value>, path: &str) -> Vec<(&'v Value, String)> {
        if !self.work.take(members.len()) {
            return Vec::new();
        }
        let children = members.iter().map(|(name, child)| (child, path_of(path, name)));
        children.filter(|(_, at)| self.filter.leading.contains(at)).collect()
    }
}

/// An attribute's value as a filter compares it: a text, a number, or an array's values; None for a binary one, which no
/// filter reads.
fn attribute_value(attribute: &Value) -> Option<Value> {
    // SNS wants these characters escaped twice in a policy on attributes: a value is compared as JSON writes it.
    let as_compared = |text: &str| Value::from(text.replace('\\', "\\\\").replace('"', "\\\""));
    let kind = attribute["DataType"].as_str().unwrap_or_default();
    let text = attribute["StringValue"].as_str().unwrap_or_default();
    Some(match kind {
        kind if kind.starts_with("Binary") => return None,
        "String.Array" | "Number.Array" => {
            let values: Vec<Value> = serde_json::from_str(text).unwrap_or_default();
            let scalars = values.into_iter().filter(|value| !value.is_array() && !value.is_object());
            scalars.map(|value| value.as_str().map(as_compared).unwrap_or(value)).collect()
        }
        kind if kind.starts_with("Number") => text.trim().parse::<f64>().map_or(Value::Null, Value::from),
        _ => as_compared(text),
    })
}

/// A message's attributes, as SNS's Publish sends them, as the object a filter reads.
pub fn attributes_as_read(attributes: &Map<String, Value>) -> Value {
    attributes
        .iter()
        .filter_map(|(name, one)| Some((name.clone(), attribute_value(one)?)))
        .collect::<Map<_, _>>()
        .into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The backend's table of cases, where each is from among them.
    const TABLE: &str = include_str!("../../BE/src/common/filter-policy-examples.json");

    /// The table's entries of a kind, the numbers of values a policy says in braces made.
    fn entries(kind: &str) -> Vec<Value> {
        fn made(value: &mut Value) {
            match value {
                Value::String(text) => {
                    let count = text.strip_prefix('{').and_then(|text| text.strip_suffix(" values}"));
                    if let Some(count) = count.and_then(|count| count.parse::<usize>().ok()) {
                        *value = (0..count).map(|n| format!("value{n}")).collect();
                    }
                }
                Value::Array(values) => values.iter_mut().for_each(made),
                Value::Object(members) => members.values_mut().for_each(made),
                _ => {}
            }
        }
        let mut table: Value = serde_json::from_str(TABLE).unwrap();
        let mut entries: Vec<Value> = serde_json::from_value(table[kind].take()).unwrap();
        entries.iter_mut().for_each(|entry| made(&mut entry["policy"]));
        entries
    }

    fn read(policy: &Value, scope: &str) -> Result<Option<Filter>, String> {
        Filter::of(policy, scope)
    }

    fn body_filter(policy: Value) -> Filter {
        read(&policy, MESSAGE_BODY).unwrap().expect("a filter")
    }

    #[test]
    fn wants_and_leaves_out_the_messages_the_backends_table_says() {
        let cases = entries("cases");
        assert!(cases.len() >= 49, "{}", cases.len());
        for case in &cases {
            let scope = case["scope"].as_str().unwrap();
            let filter = read(&case["policy"], scope).unwrap().expect("a filter");
            for (kind, verdict) in [("wanted", Verdict::Wanted), ("unwanted", Verdict::Unwanted)] {
                for message in case[kind].as_array().unwrap() {
                    let attributes = (scope == MESSAGE_ATTRIBUTES).then(|| message.as_object().unwrap());
                    let as_read = attributes.map_or_else(|| message.clone(), attributes_as_read);
                    let said = filter.verdict(&as_read, &mut Work::default());
                    assert_eq!(said, verdict, "{}: {message}", case["title"]);
                }
            }
        }
    }

    #[test]
    fn refuses_the_policies_the_backends_table_refuses_in_its_words_and_takes_those_it_takes() {
        let said = |entry: &Value| read(&entry["policy"], entry["scope"].as_str().unwrap()).err();
        let refused = entries("refused");
        assert!(refused.len() >= 53, "{}", refused.len());
        for entry in &refused {
            assert_eq!(said(entry).as_deref(), entry["message"].as_str(), "{}", entry["policy"]);
        }
        for entry in &entries("taken") {
            assert_eq!(said(entry), None, "{}", entry["policy"]);
        }
        assert!(read(&json!({}), MESSAGE_ATTRIBUTES).unwrap().is_none());
        assert_eq!(
            read(&json!({ "key": ["é".repeat(131_072)] }), MESSAGE_BODY).unwrap_err(),
            "FilterPolicy: Filter policy can not hold more than 262144 bytes"
        );
    }

    #[test]
    fn leaves_out_a_body_that_is_no_object_and_an_attribute_whose_array_is_no_json() {
        let filter = body_filter(json!({ "key": [{ "exists": false }] }));
        for body in [json!("a text"), json!([{ "other": 1 }]), json!(null), json!(5)] {
            assert_eq!(filter.verdict(&body, &mut Work::default()), Verdict::Unwanted, "{body}");
        }
        let attributes = json!({ "key": { "DataType": "String.Array", "StringValue": "a, b" } });
        let as_read = attributes_as_read(attributes.as_object().unwrap());
        assert_eq!(body_filter(json!({ "key": ["a"] })).verdict(&as_read, &mut Work::default()), Verdict::Unwanted);
    }

    #[test]
    fn refuses_a_policy_whose_ors_or_depth_would_take_for_ever_before_it_reads_it() {
        let branching = |levels: usize| {
            (0..levels).fold(json!({ "a": ["a"] }), |branch, _| json!({ "$or": [branch.clone(), branch] }))
        };
        let nested = |levels: usize| (0..levels).fold(json!(["a"]), |inner, _| json!({ "key": inner }));

        let too_complex = "FilterPolicy: Filter policy is too complex";
        assert_eq!(read(&branching(13), MESSAGE_BODY).unwrap_err(), too_complex);
        assert_eq!(read(&nested(151), MESSAGE_BODY).unwrap_err(), too_complex);
        assert!(read(&nested(150), MESSAGE_BODY).is_ok());
    }

    #[test]
    fn goes_through_no_more_of_the_messages_than_one_publish_may_and_says_which_it_has_not_read() {
        let values: Value = (0..150).map(|n| format!("value{n}")).collect();
        let filter = body_filter(json!({ "key": values }));
        let deep = |levels: usize| json!({ "key": (0..levels).fold(json!("value1"), |inner, _| json!([inner])) });
        let long: Value = (0..100_000).map(|n| format!("other{n}")).collect();
        let mut work = Work::default();
        let mut says = |message: &Value| filter.verdict(message, &mut work);

        // One too deep to read is left alone: the next is read.
        let said = [deep(400), deep(600), deep(1)].map(|message| says(&message));
        assert_eq!(said, [Verdict::Wanted, Verdict::Unread, Verdict::Wanted]);
        assert_eq!(says(&json!({ "key": long })), Verdict::Unread);
        assert_eq!(says(&deep(1)), Verdict::Unread);
    }

    /// The backend's table of EventBridge's patterns, AWS's recorded answers among them.
    const PATTERNS: &str = include_str!("../../BE/src/common/event-pattern-examples.json");

    fn pattern(value: &Value) -> Filter {
        Filter::of_pattern(value).unwrap().expect("a filter")
    }

    #[test]
    fn says_of_an_event_what_the_backends_table_of_eventbridges_patterns_says() {
        let table: Value = serde_json::from_str(PATTERNS).unwrap();
        let cases: Vec<&Value> = ["recorded", "own"].iter().flat_map(|kind| table[kind].as_array().unwrap()).collect();
        assert!(cases.len() >= 127, "{}", cases.len());
        for case in cases {
            let verdict = if case["says"] == "wanted" { Verdict::Wanted } else { Verdict::Unwanted };
            let said = pattern(&case["pattern"]).verdict(&case["event"], &mut Work::default());
            assert_eq!(said, verdict, "{}", case["name"]);
        }
        for case in table["refused"].as_array().unwrap() {
            let reason = case.get("says").unwrap_or(&case["reason"]);
            assert_eq!(Filter::of_pattern(&case["pattern"]).unwrap_err(), reason.as_str().unwrap(), "{}", case["name"]);
        }
    }

    #[test]
    fn a_pattern_holds_up_to_30_keys_together_and_goes_through_no_more_than_its_share_of_a_message() {
        let keys = |count: usize| (0..count).map(|n| (format!("k{n}"), json!([n]))).collect::<Map<_, _>>().into();
        assert!(Filter::of_pattern(&keys(30)).is_ok());
        assert_eq!(Filter::of_pattern(&keys(31)).unwrap_err(), "Filter policy can not have more than 30 keys");
        let values: Value = (0..30).map(|n| (format!("k{n}"), json!([n + 1, n]))).collect::<Map<_, _>>().into();
        assert_eq!(pattern(&keys(30)).verdict(&values, &mut Work::default()), Verdict::Wanted);

        let arrays = |held: &Value| (0..10).map(|n| (format!("a{n}"), held.clone())).collect::<Map<_, _>>().into();
        let every = pattern(&arrays(&json!({ "x": [1], "y": [1], "z": [1] })));
        let pairs = json!([{ "x": 1, "y": 1 }, { "y": 1, "z": 1 }, { "x": 1, "z": 1 }]);
        assert_eq!(every.verdict(&arrays(&pairs), &mut Work::default()), Verdict::Unwanted);
        let wildcards: Value = (0..200).map(|n| json!({ "wildcard": format!("*b{n}*") })).collect();
        let long = json!({ "text": "a".repeat(1_000_000) });
        assert_eq!(pattern(&json!({ "text": wildcards })).verdict(&long, &mut Work::default()), Verdict::Unread);
    }
}
