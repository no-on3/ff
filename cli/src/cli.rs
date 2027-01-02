//! The commands and flags, as clap reads them.

use std::path::PathBuf;

use clap::{Args, Parser, Subcommand, ValueEnum};
use clap_complete::Shell;

use crate::config::{is_account_id, is_profile_name};

/// `ff 0.1.0 (commit 1a2b3c4d5e6f)`, as `ff --version` and `ff version` print it.
pub const VERSION_TEXT: &str = concat!(env!("CARGO_PKG_VERSION"), " (commit ", env!("FF_COMMIT"), ")");

/// Deploy, invoke and read FF's functions, through FF's API.
#[derive(Parser)]
#[command(name = "ff", version = VERSION_TEXT, propagate_version = true)]
pub struct Cli {
    #[command(flatten)]
    pub global: GlobalArgs,

    #[command(subcommand)]
    pub command: Command,
}

/// The flags every command takes.
#[derive(Args)]
pub struct GlobalArgs {
    #[command(flatten)]
    pub connection: ConnectionArgs,

    /// Text for people, or one JSON document per command for scripts
    #[arg(long, global = true, value_enum, default_value_t = Format::Text)]
    pub output: Format,

    /// More detail
    #[arg(long, short, global = true, conflicts_with = "quiet")]
    pub verbose: bool,

    /// The result only: no progress or notes on stderr
    #[arg(long, short, global = true)]
    pub quiet: bool,

    /// No colors (NO_COLOR in the environment says the same)
    #[arg(long, global = true)]
    pub no_color: bool,
}

/// Which API, as whom: each overrides its environment variable and the profile.
#[derive(Args, Default, Debug)]
pub struct ConnectionArgs {
    /// The profile of ff's settings to use [env: FF_PROFILE] [default: default]
    #[arg(long, global = true, value_parser = profile_name)]
    pub profile: Option<String>,

    /// The API's address [env: FF_ENDPOINT] [default: http://localhost:3000]
    #[arg(long, global = true)]
    pub endpoint: Option<String>,

    /// The account to act for, when your login has several: 12 digits [env: FF_ACCOUNT]
    #[arg(long, global = true, value_parser = account_id)]
    pub account: Option<String>,

    /// Allow plain http:// to another machine than this one, such as a development stack's
    #[arg(long, global = true)]
    pub allow_http: bool,
}

fn profile_name(text: &str) -> Result<String, String> {
    if is_profile_name(text) {
        Ok(text.to_owned())
    } else {
        Err("a profile's name is letters, digits, '-' and '_'".to_owned())
    }
}

/// A metrics period: a minute, five, or an hour, as the API takes it.
fn period(text: &str) -> Result<u32, String> {
    match text {
        "60" | "300" | "3600" => Ok(text.parse().expect("digits")),
        _ => Err("a period is 60, 300 or 3600 seconds".to_owned()),
    }
}

fn account_id(text: &str) -> Result<String, String> {
    if is_account_id(text) { Ok(text.to_owned()) } else { Err("an account ID is 12 digits".to_owned()) }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, ValueEnum)]
pub enum Format {
    Text,
    Json,
}

#[derive(Subcommand)]
pub enum Command {
    /// Make a function's folder: its handler, an event to call it with, and a README; or an app's Terraform project, or
    /// a SAM application, sam init's hello world or an app to start from; --list names them
    Init {
        /// The function's name, and its folder's; a Terraform project's, which names its resources; a SAM
        /// application's, its stack's
        #[arg(required_unless_present = "list")]
        name: Option<String>,

        /// Its runtime; a Terraform project's or a SAM application's functions'
        #[arg(long, value_enum, required_unless_present = "list")]
        runtime: Option<Runtime>,

        /// What to make: a function's folder; a Terraform project, FF's provider block with the endpoints of the FF
        /// logged in to and four modules (a function with its URL, a queue worker, a bucket that runs a function, a
        /// site), which apply on FF and, with only the provider block changed, on AWS; or a SAM application, which
        /// ff deploy puts on FF, sam deploy on AWS and ff local start here: sam init's hello world, or an app to start
        /// from
        #[arg(long, value_enum, default_value = "function")]
        template: Template,

        /// Name the templates, with what each makes, and make nothing
        #[arg(long, conflicts_with_all = ["name", "runtime"])]
        list: bool,
    },

    /// Create a function from a file or a folder, or update the function of that name with what changed; or deploy a SAM
    /// template's functions as a stack, as `sam deploy` does
    Deploy(DeployArgs),

    /// Make a function's folder a zip with its libraries, as AWS Lambda takes one; ff deploy makes its own
    Package(PackageArgs),

    /// Call a function with an event, and print its answer
    Invoke(InvokeArgs),

    /// List the account's functions
    List,

    /// Show a function: its settings, its state, and its error when it has one
    Get {
        /// The function's name
        name: String,
    },

    /// Show a function's log lines: the newest of a window, every page of it, or the live tail; or a trace's, across
    /// the functions it called
    Logs(LogsArgs),

    /// Show a function's recent calls, newest first, with their request IDs and their traces
    History {
        /// The function's name
        name: String,

        /// How many calls
        #[arg(long, default_value_t = 10, value_parser = clap::value_parser!(u32).range(1..=100))]
        limit: u32,
    },

    /// Show one request's trail as a timeline: the account's calls in a trace, by time, across its functions
    Trace {
        /// The trace's ID, as ff history, the console and an answer's X-Amzn-Trace-Id name it: 1-<time>-<random>, or
        /// the header's Root=1-…
        id: String,
    },

    /// Set how many instances a function keeps running when idle, and runs at most
    Scale {
        /// The function's name
        name: String,

        /// Instances kept running when idle, billed as AWS bills provisioned concurrency; 0 scales to zero
        #[arg(long)]
        min: Option<u32>,

        /// The most instances it runs at once, within the plan's limit
        #[arg(long)]
        max: Option<u32>,
    },

    /// Delete a function, with its history and its logs
    Delete {
        /// The function's name
        name: String,

        /// Don't ask first: a script must say it
        #[arg(long, short)]
        yes: bool,
    },

    /// Delete a stack a SAM template's deploy made, with what it made, as `sam delete` does
    DeleteStack {
        /// The stack's name [default: samconfig.toml's stack_name, in this folder]
        name: Option<String>,

        /// Don't ask first: a script must say it
        #[arg(long, short)]
        yes: bool,
    },

    /// Publish a version of a function: its code, settings and variables as they are now, which never change, as AWS
    /// Lambda's PublishVersion
    Publish {
        /// The function's name
        name: String,

        /// What the version is
        #[arg(long)]
        description: Option<String>,
    },

    /// List a function's versions, newest first, with the aliases whose calls reach each; or delete one
    Versions {
        /// The function's name
        name: String,

        /// Delete this version, which no alias may name: its number is never given again
        #[arg(long, value_name = "VERSION", value_parser = clap::value_parser!(u32).range(1..))]
        delete: Option<u32>,

        /// With --delete, don't ask first: a script must say it
        #[arg(long, short, requires = "delete")]
        yes: bool,
    },

    /// A function's aliases, as AWS Lambda's: names for a version, or $LATEST, which calls (ff invoke orders:live),
    /// URLs, schedules and queue readers name
    #[command(subcommand)]
    Alias(AliasCommand),

    /// Run a function on this machine, in Docker, as production runs it
    #[command(subcommand)]
    Local(LocalCommand),

    /// A function's environment variables, as AWS Lambda's: readable like its code
    #[command(subcommand)]
    Env(EnvCommand),

    /// A function's secrets: variables whose values nobody reads back
    #[command(subcommand)]
    Secrets(SecretsCommand),

    /// A function's web address, as AWS Lambda's function URLs
    #[command(subcommand)]
    Url(UrlCommand),

    /// The account's own domains for a function's URL, proved by DNS
    #[command(subcommand)]
    Domains(DomainsCommand),

    /// A function's schedules: runs at the times an EventBridge expression names, in UTC
    #[command(subcommand)]
    Schedule(ScheduleCommand),

    /// A function's settings for its calls that don't wait: their retries, how long one is kept, and where each one's
    /// record goes, as AWS Lambda's asynchronous invocation settings
    AsyncConfig(AsyncConfigArgs),

    /// The account's PostgreSQL databases, as AWS RDS gives them
    #[command(subcommand)]
    Db(DbCommand),

    /// The account's caches, Valkey as AWS ElastiCache gives it
    #[command(subcommand)]
    Caches(CachesCommand),

    /// The account's mail, as AWS SES v2 sends it: its domains and addresses, its messages, its suppression list
    #[command(subcommand)]
    Email(EmailCommand),

    /// The account's buckets, as AWS S3 gives them
    #[command(subcommand)]
    Buckets(BucketsCommand),

    /// The account's access keys, as an IAM user's, for AWS's SDKs and CLI: each with its name and what it reaches,
    /// buckets, queues, topics, the mail and functions
    #[command(subcommand)]
    Keys(KeysCommand),

    /// The account's sites: a bucket's files, public at its own address, as S3's website hosting serves them
    #[command(subcommand)]
    Sites(SitesCommand),

    /// The account's queues, as Amazon SQS's standard queues, which AWS's SDKs and CLI reach with a key of
    /// `ff keys create`
    #[command(subcommand)]
    Queues(QueuesCommand),

    /// The account's topics, as Amazon SNS's: a message published to one goes to every queue, function and address
    /// subscribed to it; AWS's SDKs and CLI reach them with a key of `ff keys create`
    #[command(subcommand)]
    Topics(TopicsCommand),

    /// Functions reading queues of the account in batches, as AWS Lambda's event source mappings for SQS
    #[command(subcommand)]
    EventSources(EventSourcesCommand),

    /// Check a function's folder, or a file, for what works on FF and not on AWS Lambda: FF's API keys, variables and
    /// hosts, its original event, files written outside /tmp, a TypeScript handler, a package over Lambda's size, its
    /// template; with --deployed, what in the account still points at FF
    Doctor(DoctorArgs),

    /// Write what a move to AWS needs in a new folder: a SAM template of the account's functions, queues and
    /// buckets, each function's code as Lambda runs it, a page for each kind of resource, and MIGRATION.md
    Export(ExportArgs),

    /// Log in with your browser, by OAuth's device flow: the login kept for the profile, renewed as it is used
    Login {
        /// Remove the API key the profile holds, which ff would use before the login
        #[arg(long)]
        replace: bool,

        /// Print the address to open, without opening a browser
        #[arg(long)]
        no_browser: bool,
    },

    /// Log out: the login revoked where it was made, then its tokens removed from the profile
    Logout {
        /// Remove the tokens without revoking the login, when its server can't be reached: a copy of them then works
        /// until it goes unused for as long as the server allows, 30 days by default
        #[arg(long)]
        no_revoke: bool,
    },

    /// Say who the token is, an API key or a user, and the account it acts for
    Whoami,

    /// List the accounts the token reaches, the role in each, the current one marked
    Accounts,

    /// Show the current account: its status, the role in it, its plan's limits, its internet access
    Account,

    /// The account's API keys, for a script or a CI to call FF with: each with its scopes, made and revoked by an
    /// owner's login, never by a key
    #[command(subcommand)]
    ApiKeys(ApiKeysCommand),

    /// Show a month's usage per function, with its estimated cost
    Usage {
        /// The month, YYYY-MM, by the UTC calendar [default: this month]
        #[arg(long)]
        month: Option<String>,

        /// The API's CSV, for a spreadsheet
        #[arg(long)]
        csv: bool,
    },

    /// Show the account's balance, this month's charges, and whether calls go on
    Balance,

    /// Show a function's metrics, or the account's: invocations, errors, throttles, durations, a row per period
    Metrics {
        /// The function's name [default: the whole account]
        name: Option<String>,

        /// Seconds per row
        #[arg(long, default_value_t = 60, value_parser = period)]
        period: u32,

        /// How far back: 30m, 6h, 2d
        #[arg(long, default_value = "1h")]
        since: String,
    },

    /// ff's settings: the API's address, the account, the token
    #[command(subcommand)]
    Config(ConfigCommand),

    /// Print ff's version, the commit it was built from, and the platform it was built for
    Version,

    /// Print a completion script for a shell, such as: ff completion bash > ~/.local/share/bash-completion/completions/ff
    Completion {
        /// The shell
        shell: Shell,
    },

    /// Serve ff's commands to an AI coding agent as the Model Context Protocol's tools, on stdin and stdout: the
    /// functions, their logs, calls and metrics, usage, balance, the cost on AWS, queues, topics, buckets, databases, caches
    /// and doctor, each run with this profile's login or key and answered with its JSON document; with
    /// --allow-write, deploy, invoke, env set, publish, alias set, queues send, topics publish and sites deploy too
    Mcp {
        /// Run the tools that change the account, which are refused without it; still none that deletes, nor keys,
        /// secrets or the login
        #[arg(long)]
        allow_write: bool,
    },
}

#[derive(Args)]
pub struct DeployArgs {
    /// The function's file, its code alone: .ts, .js or .cjs for Node.js, .py for Python; or its folder, which ff packages with its libraries; or a SAM template, .yaml or .yml, `sam build`'s .aws-sam/build/template.yaml among them
    pub path: PathBuf,

    /// Its name, else the file's without its extension, or for function.ts or .py, its folder's; a folder's own
    #[arg(long)]
    pub name: Option<String>,

    /// Its runtime, else the file's extension says, or a folder's package.json (nodejs), requirements.txt or pyproject.toml (python)
    #[arg(long, value_enum)]
    pub runtime: Option<Runtime>,

    /// What the runtime calls, as AWS Lambda's handler: <file>.<function>, such as src/app.handler [default: the function's, else function.handler; for a folder, index.handler or lambda_function.lambda_handler when it has that file]
    #[arg(long)]
    pub handler: Option<String>,

    #[command(flatten)]
    pub build: BuildArgs,

    /// Memory in MB [default for a new function: 128]
    #[arg(long)]
    pub memory: Option<u32>,

    /// Timeout in seconds [default for a new function: 5]
    #[arg(long)]
    pub timeout: Option<u32>,

    /// Instances kept running when idle, once it is live
    #[arg(long)]
    pub min_instances: Option<u32>,

    /// The most instances it runs at once
    #[arg(long)]
    pub max_instances: Option<u32>,

    /// Its environment variables, KEY=value, repeated: all of them, as on Lambda, those not named removed
    #[arg(long = "env", value_name = "KEY=value")]
    pub env: Vec<String>,

    /// Publish a version once it is deployed, as SAM's AutoPublishAlias does: the function as it is then, which never
    /// changes
    #[arg(long)]
    pub publish: bool,

    /// With --publish, point this alias at the new version, making it if the function hasn't it
    #[arg(long, requires = "publish", value_name = "NAME")]
    pub alias: Option<String>,

    /// A template's stack [default: samconfig.toml's stack_name]
    #[arg(long, value_name = "NAME")]
    pub stack_name: Option<String>,

    /// A template's parameters' values, as `sam deploy` takes them, in place of samconfig.toml's; one not given keeps
    /// the stack's last value, else its Default
    #[arg(long, num_args = 1.., value_name = "KEY=VALUE")]
    pub parameter_overrides: Vec<String>,

    /// Delete what a template no longer has without asking: a script must say it
    #[arg(long, short)]
    pub yes: bool,
}

/// How a folder's libraries go into its package.
#[derive(Args)]
pub struct BuildArgs {
    /// Install the libraries in a container of the runtime's base, for its platform exactly, as sam build --use-container: Docker
    #[arg(long, conflicts_with = "no_build")]
    pub container: bool,

    /// Install nothing: the folder as it is, its node_modules included
    #[arg(long)]
    pub no_build: bool,

    /// Leave out the bytecode ff compiles for a Python package, for one near its size's limit: Python then compiles the modules as the function starts
    #[arg(long)]
    pub no_bytecode: bool,
}

#[derive(Args)]
pub struct ExportArgs {
    /// The folder to write, new or empty
    pub folder: PathBuf,

    /// The functions to export, with the queues and buckets that call them or that they send to [default: every one]
    #[arg(long, value_delimiter = ',', value_name = "NAME,...")]
    pub functions: Vec<String>,

    /// Write the functions' variables with their values in the template, where they are parameters otherwise; secrets
    /// stay parameters, FF never showing their values back
    #[arg(long)]
    pub with_values: bool,
}

#[derive(Args)]
pub struct DoctorArgs {
    /// The function's folder, or one file of code
    #[arg(default_value = ".")]
    pub path: PathBuf,

    /// Fail on warnings too, not on errors alone
    #[arg(long)]
    pub strict: bool,

    /// Check what is deployed in the account instead, as `ff export` reads it: what in it still points at FF
    #[arg(long, conflicts_with = "path")]
    pub deployed: bool,

    /// A SAM template's parameters' values, as `sam deploy` takes them, in place of samconfig.toml's:
    /// Key=Value or ParameterKey=Key,ParameterValue=Value, apart by spaces
    #[arg(long, num_args = 1.., value_name = "KEY=VALUE", conflicts_with = "deployed")]
    pub parameter_overrides: Vec<String>,
}

#[derive(Args)]
pub struct PackageArgs {
    /// The function's folder
    #[arg(default_value = ".")]
    pub folder: PathBuf,

    /// The zip to write [default: the folder's .ff/<name>.zip, which no package holds]
    #[arg(long, value_name = "FILE")]
    pub zip: Option<PathBuf>,

    /// Its runtime, else package.json says nodejs, requirements.txt or pyproject.toml python
    #[arg(long, value_enum)]
    pub runtime: Option<Runtime>,

    /// The handler to look for in the package [default: function.handler, else index.handler or lambda_function.lambda_handler when it has that file]
    #[arg(long)]
    pub handler: Option<String>,

    #[command(flatten)]
    pub build: BuildArgs,

    /// Compile TypeScript with the project's own tsc, leaving out its sources, for AWS Lambda, which runs JavaScript alone
    #[arg(long, conflicts_with = "no_build")]
    pub compile: bool,
}

#[derive(Subcommand)]
pub enum AliasCommand {
    /// Point an alias at a version, or $LATEST, making it if the function hasn't it; with --also, a share of its calls
    /// to a second version. A rollback is a set to the version before
    Set {
        /// The function's name
        function: String,

        /// The alias's name: letters, digits, - and _, not digits alone
        alias: String,

        /// The version its calls go to: its number, or $LATEST (latest), the function as it is
        // Its id is its own, as clap keeps `version` for --version.
        #[arg(id = "to", value_name = "VERSION")]
        version: String,

        /// A second version and its share of the calls, 10% or 0.1, as Lambda's weighted aliases; without it, every call
        /// goes to the first
        #[arg(long, num_args = 2, value_names = ["VERSION", "SHARE"])]
        also: Option<Vec<String>>,

        /// What it is for
        #[arg(long)]
        description: Option<String>,
    },

    /// List a function's aliases: where each one's calls go, and its URL
    List {
        /// The function's name
        function: String,
    },

    /// Remove an alias: its URL goes with it, and the versions it named stay
    Remove {
        /// The function's name
        function: String,

        /// The alias's name
        alias: String,

        /// Don't ask first: a script must say it
        #[arg(long, short)]
        yes: bool,
    },
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug, ValueEnum)]
pub enum Runtime {
    Nodejs,
    Python,
}

impl Runtime {
    pub fn as_str(self) -> &'static str {
        match self {
            Runtime::Nodejs => "nodejs",
            Runtime::Python => "python",
        }
    }

    /// The runtime as Lambda names it, which a template writes and an export writes for AWS.
    pub const fn lambda(self) -> &'static str {
        match self {
            Runtime::Nodejs => "nodejs24.x",
            Runtime::Python => "python3.13",
        }
    }
}

/// What `ff init` makes.
#[derive(Clone, Copy, PartialEq, Eq, Debug, ValueEnum)]
pub enum Template {
    Function,
    Terraform,
    Sam,
    RestApi,
    CronJob,
    QueueWorker,
    FanOut,
    SiteWithApi,
    ImageResize,
    Webhook,
}

impl Template {
    pub fn as_str(self) -> &'static str {
        match self {
            Template::Function => "function",
            Template::Terraform => "terraform",
            Template::Sam => "sam",
            Template::RestApi => "rest-api",
            Template::CronJob => "cron-job",
            Template::QueueWorker => "queue-worker",
            Template::FanOut => "fan-out",
            Template::SiteWithApi => "site-with-api",
            Template::ImageResize => "image-resize",
            Template::Webhook => "webhook",
        }
    }
}

#[derive(Args)]
pub struct InvokeArgs {
    /// The function's name, with a version or an alias after a colon to call it (orders:live, orders:3)
    pub name: String,

    /// The event: JSON, @file for a file's, or - for stdin's [default: {}]
    #[arg(long, short)]
    pub data: Option<String>,

    /// Print the answer only, as compact JSON, for a pipe
    #[arg(long)]
    pub raw: bool,

    /// Call it through its URL instead, as a browser or a webhook does: a method and a path, such as GET /orders?status=new
    #[arg(long, num_args = 2, value_names = ["METHOD", "PATH"], conflicts_with_all = ["asynchronous", "dry_run"])]
    pub http: Option<Vec<String>>,

    /// Run it without waiting, as AWS Lambda's invocation type Event: its request ID at once, and the call retried on
    /// failure; ff history shows its attempts
    #[arg(long = "async", id = "asynchronous", conflicts_with = "dry_run")]
    pub asynchronous: bool,

    /// Only check that the call could be made, as Lambda's invocation type DryRun: nothing runs
    #[arg(long)]
    pub dry_run: bool,

    /// With --http, a header of the request, "name: value", repeated
    #[arg(long = "header", short = 'H', requires = "http")]
    pub headers: Vec<String>,
}

#[derive(Args)]
pub struct AsyncConfigArgs {
    /// The function's name
    pub name: String,

    /// How many times a call that fails is retried: 0, 1 or 2
    #[arg(long, value_parser = clap::value_parser!(u8).range(0..=2))]
    pub retries: Option<u8>,

    /// How long a call is kept at most, from 1m to 6h, such as 30m
    #[arg(long)]
    pub max_age: Option<String>,

    /// Another function of the account, by name or ARN, an alias or a version of it after a colon (failed-orders:live), or a queue of it, by ARN, which gets the record of each call that succeeds
    #[arg(long, conflicts_with = "no_on_success")]
    pub on_success: Option<String>,

    /// No destination for the calls that succeed
    #[arg(long)]
    pub no_on_success: bool,

    /// Another function of the account, by name or ARN, an alias or a version of it after a colon (failed-orders:live), or a queue of it, by ARN, which gets the record of each call that fails for good
    #[arg(long, conflicts_with = "no_on_failure")]
    pub on_failure: Option<String>,

    /// No destination for the calls that fail for good
    #[arg(long)]
    pub no_on_failure: bool,

    /// Back to AWS Lambda's defaults: retried twice, kept 6 hours, no destination
    #[arg(long, conflicts_with_all = ["retries", "max_age", "on_success", "no_on_success", "on_failure", "no_on_failure"])]
    pub reset: bool,
}

#[derive(Args)]
pub struct LogsArgs {
    /// The function's name; with --trace, its lines of the trace alone
    #[arg(required_unless_present = "trace")]
    pub name: Option<String>,

    /// How many lines: the newest of the window
    #[arg(long, default_value_t = 100, value_parser = clap::value_parser!(u32).range(1..=1000))]
    pub tail: u32,

    /// The window starts this long ago: 30s, 15m, 2h, 1d
    #[arg(long, conflicts_with = "start")]
    pub since: Option<String>,

    /// The window's start, RFC 3339, such as 2026-10-21T09:00:00Z
    #[arg(long)]
    pub start: Option<String>,

    /// The window's end, RFC 3339 [default: now]
    #[arg(long)]
    pub end: Option<String>,

    /// Only the lines with this phrase, as whole words, case included
    #[arg(long)]
    pub grep: Option<String>,

    /// Only one call's lines: the request ID that ff invoke and ff history show
    #[arg(long)]
    pub request_id: Option<String>,

    /// Every line of the window, page after page, rather than the newest
    #[arg(long)]
    pub all: bool,

    /// Then each new line as it comes, until Ctrl-C
    #[arg(long, short)]
    pub follow: bool,

    /// With --follow, ask every 2 s rather than hold a stream open, through a proxy that holds streams back
    #[arg(long, requires = "follow")]
    pub poll: bool,

    /// Every line of one request's trail, by time, across the functions it called, each line naming its function: the
    /// trace's ID, as ff trace takes it
    #[arg(long, conflicts_with_all = ["tail", "since", "start", "end", "request_id", "all", "follow"])]
    pub trace: Option<String>,
}

#[derive(Subcommand)]
pub enum LocalCommand {
    /// Run it once, and print its answer and its log; the container is removed after
    Invoke {
        #[command(flatten)]
        function: LocalArgs,

        /// The event: JSON, @file for a file's, or - for stdin's [default: {}]
        #[arg(long, short)]
        data: Option<String>,

        /// Print the answer only, as compact JSON, for a pipe
        #[arg(long)]
        raw: bool,
    },

    /// Keep it running on a port of this machine, its log as it comes, until Ctrl-C; or a SAM template's app, each
    /// function started at its first call through one front door
    Start {
        #[command(flatten)]
        function: LocalArgs,

        /// The port on 127.0.0.1 [default: any free one; a template's front door 3700]
        #[arg(long)]
        port: Option<u16>,

        /// Start it again when its code changes; with a template, a running function whose code changed
        #[arg(long)]
        watch: bool,

        /// Serve it as its URL would: any request calls it with AWS Lambda's URL event, its answer the response
        #[arg(long)]
        url: bool,

        /// With a template, the secrets every function gets, KEY=value lines [default: .env.local beside it, if there]
        #[arg(long, value_name = "FILE")]
        secrets: Option<PathBuf>,

        /// With a template, how long a function is kept without a call before it stops [default: 10m]
        #[arg(long, value_name = "DURATION")]
        idle: Option<String>,

        /// With a template, its stack's name, which AWS::StackName gives [default: samconfig.toml's, else the folder's]
        #[arg(long, value_name = "NAME")]
        stack_name: Option<String>,

        /// With a template, its parameters' values, as `sam deploy` takes them, in place of samconfig.toml's
        #[arg(long, num_args = 1.., value_name = "KEY=VALUE")]
        parameter_overrides: Vec<String>,

        /// With a template, a bucket's site answering a folder's files, as `ff sites deploy` would upload them,
        /// without a copy; once for each site
        #[arg(long = "site", value_name = "BUCKET=FOLDER")]
        sites: Vec<String>,

        /// With a template, a PostgreSQL or a Valkey beside its functions, at DATABASE_URL or REDIS_URL unless the
        /// secrets file names them, their data kept in Docker's volumes of the project's
        #[arg(long = "with", value_enum, value_delimiter = ',', value_name = "SERVICE")]
        with: Vec<crate::local::services::Service>,
    },

    /// Run a schedule of the template's app that ff local start runs, now, as it would run on time: its function
    /// called without waiting, with EventBridge's Scheduled Event or the schedule's input; its log is ff local start's
    Run {
        /// The schedule: its name, or <function>/<name> when two functions have one so named
        schedule: String,

        /// The template, or its folder [default: this folder]
        path: Option<PathBuf>,
    },

    /// List the mail the template's functions sent, which ff local start keeps in .ff/local/mail/, never sent: each
    /// message a file a mail reader opens, the latest last
    Mail {
        /// The template, or its folder [default: this folder]
        path: Option<PathBuf>,
    },

    /// Remove what ff local start keeps for a template's project, in its .ff/local/: the functions' logs, the
    /// buckets' objects, the mail kept and the local key
    Reset {
        /// The template, or its folder [default: this folder]
        path: Option<PathBuf>,

        /// Remove the data of its --with services too, Docker's volumes of the project's
        #[arg(long)]
        data: bool,

        /// Don't ask first
        #[arg(long, short)]
        yes: bool,
    },

    /// Answer as Konnect's API does, on a port of this machine, until Ctrl-C: a shop's payments made, their pages paid
    /// or failed with a button, the shop's webhook called; nothing paid, the payments kept while it runs
    Konnect {
        /// The port on 127.0.0.1, and on Docker's gateway for ff local start's functions; 0 for any free one
        #[arg(long, default_value_t = crate::local::konnect::DEFAULT_PORT)]
        port: u16,

        /// The key it takes in x-api-key, the same at each start unless this says
        #[arg(long, default_value = crate::local::konnect::DEFAULT_KEY)]
        key: String,

        /// The ID of its one wallet, which receiverWalletId must name
        #[arg(long, default_value = crate::local::konnect::DEFAULT_WALLET)]
        wallet: String,

        /// How long each answer of its API waits first, a slow Konnect: a duration, such as 2s or 500ms
        #[arg(long, value_name = "DURATION")]
        delay: Option<String>,
    },
}

#[derive(Args)]
pub struct LocalArgs {
    /// The function's file, or its folder with a function.ts, .js, .mjs, .cjs or .py; or, to start, a SAM template
    pub path: PathBuf,

    /// Its name, as its context gives it, else the file's or the folder's
    #[arg(long)]
    pub name: Option<String>,

    /// Its runtime, else the file's extension says
    #[arg(long, value_enum)]
    pub runtime: Option<Runtime>,

    /// Memory in MB, the container's limit [default: 128]
    #[arg(long, value_parser = clap::value_parser!(u32).range(128..=10240))]
    pub memory: Option<u32>,

    /// Timeout in seconds [default: 5]
    #[arg(long, value_parser = clap::value_parser!(u32).range(1..=900))]
    pub timeout: Option<u32>,

    /// Environment variables for the run, KEY=value, repeated
    #[arg(long = "env", value_name = "KEY=value")]
    pub env: Vec<String>,
}

#[derive(Subcommand)]
pub enum EnvCommand {
    /// List its variables' names, and with --show their values
    List {
        /// The function's name
        name: String,

        /// Their values too
        #[arg(long)]
        show: bool,
    },

    /// Set variables, KEY=value; a KEY alone reads its value from stdin, or a prompt, which the shell doesn't keep
    Set {
        /// The function's name
        name: String,

        /// KEY=value, or KEY
        #[arg(required = true)]
        variables: Vec<String>,
    },

    /// Remove variables
    Unset {
        /// The function's name
        name: String,

        /// Their names
        #[arg(required = true)]
        keys: Vec<String>,
    },
}

#[derive(Subcommand)]
pub enum DbCommand {
    /// Make a database and its user: its connection string, with its password, printed this once
    Create {
        /// Its name: lower-case letters, digits and hyphens, as AWS RDS names its databases
        name: String,

        #[command(flatten)]
        secret: SecretFor,
    },

    /// List the account's databases: their status, storage and sessions now
    List,

    /// Show a database: how to reach it, its storage and sessions now
    Get {
        /// The database's name
        name: String,
    },

    /// Give a database a new password: its connection string printed this once; the old one opens no new session
    Password {
        /// The database's name
        name: String,

        #[command(flatten)]
        secret: SecretFor,
    },

    /// Delete a database and its user, with its data
    Delete {
        /// The database's name
        name: String,

        /// Don't ask first: a script must say it
        #[arg(long, short)]
        yes: bool,
    },
}

#[derive(Subcommand)]
pub enum CachesCommand {
    /// Make a cache: its address, with its password, printed this once
    Create {
        /// Its name: lower-case letters, digits and hyphens, as AWS ElastiCache names its clusters
        name: String,

        #[command(flatten)]
        secret: CacheSecretFor,
    },

    /// List the account's caches: their status, memory and connections now
    List,

    /// Show a cache: how to reach it, its memory and connections now
    Get {
        /// The cache's name
        name: String,
    },

    /// Give a cache a new password: its address printed this once; the old one logs no new connection in
    Password {
        /// The cache's name
        name: String,

        #[command(flatten)]
        secret: CacheSecretFor,
    },

    /// Delete a cache, with its keys
    Delete {
        /// The cache's name
        name: String,

        /// Don't ask first: a script must say it
        #[arg(long, short)]
        yes: bool,
    },
}

#[derive(Subcommand)]
pub enum EmailCommand {
    /// List the domains and addresses the account sends from, and where each one's proof is
    Identities,

    /// Add a domain to send from, with the records to publish, or an address, which gets a link to follow
    Add {
        /// A domain, such as shop.example.tn, or an address, such as orders@shop.example.tn
        identity: String,
    },

    /// Show a domain or an address: where its proof is, and the records a domain publishes
    Get {
        /// The domain or the address
        identity: String,
    },

    /// Look a domain's records up now, or e-mail an address its link again
    Verify {
        /// The domain or the address
        identity: String,
    },

    /// Delete a domain or an address: no mail goes from it after
    Delete {
        /// The domain or the address
        identity: String,

        /// Don't ask first: a script must say it
        #[arg(long, short)]
        yes: bool,
    },

    /// The account's sending: its sandbox, its quotas and what it sent, as SES's GetAccount says it
    Account,

    /// Send a message, as SES's SendEmail sends a simple one
    Send {
        /// From an address the account proved, or one at a domain it proved: "Shop <orders@shop.example.tn>"
        #[arg(long)]
        from: String,

        /// A recipient; given again for each other one
        #[arg(long = "to", required = true)]
        to: Vec<String>,

        /// A copy's recipient
        #[arg(long)]
        cc: Vec<String>,

        /// A recipient the others don't see
        #[arg(long)]
        bcc: Vec<String>,

        #[arg(long)]
        subject: String,

        /// The text body
        #[arg(long, required_unless_present = "html")]
        text: Option<String>,

        /// The HTML body
        #[arg(long)]
        html: Option<String>,
    },

    /// The account's latest messages, and what became of each recipient
    Messages {
        /// How many, the latest first: 1 to 100
        #[arg(long, default_value_t = 20, value_parser = clap::value_parser!(u32).range(1..=100))]
        limit: u32,
    },

    /// The account's suppression list: the addresses no mail of the account goes to
    Suppressions,

    /// Put an address on the suppression list
    Suppress {
        /// The address
        address: String,

        /// Why, as SES names it
        #[arg(long, default_value = "BOUNCE", value_parser = ["BOUNCE", "COMPLAINT"])]
        reason: String,
    },

    /// Take an address off the suppression list: the account's mail goes to it again
    Unsuppress {
        /// The address
        address: String,
    },
}

#[derive(Subcommand)]
pub enum BucketsCommand {
    /// Make a bucket: its name unique across FF, as on AWS
    Create {
        /// Its name: lower-case letters, digits and hyphens, as AWS names buckets, without dots
        name: String,
    },

    /// List the account's buckets
    List,

    /// Show a bucket: its endpoint, address and region
    Get {
        /// The bucket's name
        name: String,
    },

    /// Delete a bucket: an empty one, or with --force every file in it first
    Delete {
        /// The bucket's name
        name: String,

        /// Delete its files first, and the uploads under way
        #[arg(long)]
        force: bool,

        /// Don't ask first: a script must say it
        #[arg(long, short)]
        yes: bool,
    },

    /// The account's access keys, for AWS's SDKs and CLI: another name for `ff keys`
    #[command(subcommand)]
    Keys(KeysCommand),

    /// Send a bucket's events to a function of the account, called without waiting with S3's event, to a queue, or to
    /// a topic, as S3's notifications
    Notify {
        /// The bucket's name
        bucket: String,

        /// The function its events run, by name, an alias or a version of it after a colon (thumbnails:live)
        #[arg(required_unless_present_any = ["queue", "topic"], conflicts_with_all = ["queue", "topic"])]
        function: Option<String>,

        /// A queue of the account its events go to, as messages, by name
        #[arg(long, value_name = "NAME", conflicts_with = "topic")]
        queue: Option<String>,

        /// A topic of the account its events are published to, by name
        #[arg(long, value_name = "NAME")]
        topic: Option<String>,

        /// One of S3's event types, s3:ObjectCreated:* and its kinds, s3:ObjectRemoved:* and its; again for each
        /// [default: s3:ObjectCreated:*]
        #[arg(long = "event", value_name = "EVENT")]
        events: Vec<String>,

        /// Only the objects whose key begins with it
        #[arg(long)]
        prefix: Option<String>,

        /// Only the objects whose key ends with it
        #[arg(long)]
        suffix: Option<String>,

        /// The configuration's ID [default: one the API makes]
        #[arg(long)]
        id: Option<String>,
    },

    /// List a bucket's notifications, or remove one by its ID, or all of them
    Notifications {
        /// The bucket's name
        bucket: String,

        /// Remove the configuration of this ID
        #[arg(long, value_name = "ID", conflicts_with = "clear")]
        remove: Option<String>,

        /// Remove them all, after asking
        #[arg(long)]
        clear: bool,

        /// Don't ask first: a script must say it
        #[arg(long, short)]
        yes: bool,
    },
}

#[derive(Subcommand)]
pub enum SitesCommand {
    /// Upload a built site's folder to a bucket, as its site: the files that changed, each typed and cached by its
    /// name, then the bucket's files the folder hasn't deleted; the bucket made a site if it isn't one
    Deploy {
        /// The bucket's name
        bucket: String,

        /// The built site's folder, such as ./dist; names starting with a dot are left out, .well-known apart
        folder: PathBuf,

        /// A single-page app's: a path with no file answers the index document, with 200, for the app's own routes
        #[arg(long, conflicts_with = "no_spa")]
        spa: bool,

        /// No longer a single-page app's: a path with no file answers the error document, with 404
        #[arg(long)]
        no_spa: bool,

        /// The file a folder's path answers [default: the site's, else index.html]
        #[arg(long, value_name = "NAME")]
        index_document: Option<String>,

        /// The page a path with no file answers, with 404 [default: the site's, else the folder's 404.html]
        #[arg(long, value_name = "KEY")]
        error_document: Option<String>,

        /// Keep the bucket's files the folder hasn't: delete none
        #[arg(long)]
        keep: bool,
    },

    /// Show a bucket's site: its address and its settings
    Get {
        /// The bucket's name
        bucket: String,
    },

    /// Make a bucket no site: its address stops answering, its files are kept, private again
    Remove {
        /// The bucket's name
        bucket: String,

        /// Don't ask first: a script must say it
        #[arg(long, short)]
        yes: bool,
    },

    /// Show a site's visits, as CloudWatch names a CloudFront distribution's metrics: its requests, the bytes sent
    /// and the share that failed, a row per period
    Metrics {
        /// The bucket's name
        bucket: String,

        /// Seconds per row
        #[arg(long, default_value_t = 60, value_parser = period)]
        period: u32,

        /// How far back: 30m, 6h, 2d
        #[arg(long, default_value = "1h")]
        since: String,
    },

    /// The site's own domains, proved by DNS
    #[command(subcommand)]
    Domains(SiteDomainsCommand),
}

#[derive(Subcommand)]
pub enum SiteDomainsCommand {
    /// List the site's domains, verified or not
    List {
        /// The bucket's name
        bucket: String,
    },

    /// Add a domain of the account's, and show the DNS records that prove it
    Add {
        /// The bucket's name
        bucket: String,

        /// The domain, such as www.shop.tn
        domain: String,
    },

    /// Check the domain's DNS records again
    Verify {
        /// The bucket's name
        bucket: String,

        /// The domain
        domain: String,
    },

    /// Remove a domain: the site stops answering there at once
    Remove {
        /// The bucket's name
        bucket: String,

        /// The domain
        domain: String,

        /// Don't ask first: a script must say it
        #[arg(long, short)]
        yes: bool,
    },
}

#[derive(Subcommand)]
pub enum KeysCommand {
    /// List the account's access keys: each one's name, what it reaches, when it was last used; never a secret
    List,

    /// Make an access key: its secret printed this once, as the variables AWS's tools read. Naming nothing, it
    /// reaches every bucket, queue and topic of the account, and its mail; naming some of them, or functions, those alone.
    /// A key stays as it was made: another reach is another key
    Create(NewKeyArgs),

    /// Revoke an access key: whatever uses it is refused at once
    Revoke {
        /// The access key ID, AKFF and 16 characters, or its name
        key: String,

        /// Don't ask first: a script must say it
        #[arg(long, short)]
        yes: bool,
    },
}

#[derive(Subcommand)]
pub enum ApiKeysCommand {
    /// List the account's API keys, newest first: each one's scopes, whether it works, when it was last used; never
    /// the key itself
    List,

    /// Make an API key: the key printed this once, for FF_TOKEN or `ff config set-token` where it is used
    Create {
        /// What it is for, e.g. "CI deploys": 1 to 100 characters
        #[arg(long)]
        name: String,

        /// What it may do, within its creator's role; a list, or again for each
        #[arg(long = "scopes", value_delimiter = ',', value_name = "SCOPE,...", required = true,
              value_parser = clap::builder::PossibleValuesParser::new(API_KEY_SCOPES))]
        scopes: Vec<String>,

        /// When it stops working: in a while, as 90d, 12h or 2w, or at a time, as 2027-01-31T00:00:00Z [default: never]
        #[arg(long, value_name = "WHEN")]
        expires: Option<String>,
    },

    /// Revoke an API key: whatever uses it is refused at once
    Revoke {
        /// The key ID, 12 hex characters, or the name of the one working key of that name
        key: String,

        /// Don't ask first: a script must say it
        #[arg(long, short)]
        yes: bool,
    },
}

/// What an API key may do, as the API names it.
pub const API_KEY_SCOPES: [&str; 22] = [
    "functions:read",
    "functions:write",
    "functions:invoke",
    "logs:read",
    "metrics:read",
    "alarms:read",
    "alarms:write",
    "usage:read",
    "databases:read",
    "databases:write",
    "storage:read",
    "storage:write",
    "queues:read",
    "queues:write",
    "topics:read",
    "topics:write",
    "caches:read",
    "caches:write",
    "email:read",
    "email:write",
    "stacks:read",
    "stacks:write",
];

#[derive(Args)]
pub struct NewKeyArgs {
    /// Its name, as an IAM user's: 1 to 64 letters, digits and +=,.@_-, once among the account's keys. Without it,
    /// the key is named by its ID
    #[arg(long)]
    pub name: Option<String>,

    /// A bucket it reaches, by name; again for each
    #[arg(long = "bucket", value_name = "NAME")]
    pub buckets: Vec<String>,

    /// A queue it reaches, by name; again for each
    #[arg(long = "queue", value_name = "NAME")]
    pub queues: Vec<String>,

    /// A topic it reaches, by name; again for each
    #[arg(long = "topic", value_name = "NAME")]
    pub topics: Vec<String>,

    /// Its buckets, queues and topics read and listed only: no upload, copy or delete, no message sent, received or deleted
    #[arg(long)]
    pub read_only: bool,

    /// A function it reaches, by name, or '*' alone for all the account's; again for each
    #[arg(long = "function", value_name = "NAME")]
    pub functions: Vec<String>,

    /// What it may do with its functions, as IAM groups Lambda's actions: read lists and reads them; invoke reads
    /// and calls them; write does every operation, deploys and deletes among them [default: invoke]
    #[arg(long, value_enum, requires = "functions")]
    pub function_access: Option<FunctionAccess>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, ValueEnum)]
pub enum FunctionAccess {
    Read,
    Invoke,
    Write,
}

impl FunctionAccess {
    pub fn as_str(self) -> &'static str {
        match self {
            FunctionAccess::Read => "read",
            FunctionAccess::Invoke => "invoke",
            FunctionAccess::Write => "write",
        }
    }
}

#[derive(Subcommand)]
pub enum QueuesCommand {
    /// Make a queue: SQS's defaults for the attributes not given
    Create {
        /// Its name: 1 to 80 letters, digits, hyphens and underscores; one ending with .fifo makes a FIFO queue, within
        /// the plan's
        name: String,

        /// A FIFO queue, the messages of each group received in the order they were sent: its name gets its .fifo ending
        #[arg(long)]
        fifo: bool,

        #[command(flatten)]
        attributes: QueueAttributeArgs,
    },

    /// List the account's queues, with their messages
    List,

    /// Show a queue: its URL, ARN and endpoint, its messages and its attributes
    Get {
        /// The queue's name
        name: String,
    },

    /// Show a queue's metrics, as CloudWatch names SQS's: what it held and its oldest message, its messages sent,
    /// received and deleted, a row per period
    Metrics {
        /// The queue's name
        name: String,

        /// Seconds per row
        #[arg(long, default_value_t = 60, value_parser = period)]
        period: u32,

        /// How far back: 30m, 6h, 2d
        #[arg(long, default_value = "1h")]
        since: String,
    },

    /// Change a queue's attributes, as SQS's SetQueueAttributes: those given change, the others stay
    Set {
        /// The queue's name
        name: String,

        #[command(flatten)]
        attributes: QueueAttributeArgs,

        /// No dead-letter queue: a message is received again and again until it is deleted or its retention ends
        #[arg(long, conflicts_with = "dead_letter_queue")]
        no_dead_letter_queue: bool,
    },

    /// Send a message, as SQS's SendMessage, to debug a queue
    Send {
        /// The queue's name
        name: String,

        /// Its body: text, such as JSON; @file for a file's, - for stdin's
        body: String,

        /// How long it waits before it can be received, from 0s to 15m, such as 30s; the queue's delay without it
        #[arg(long)]
        delay: Option<String>,

        /// A message attribute, NAME=VALUE, a string, or NAME:Number=VALUE, a number; again for each
        #[arg(long = "attribute", value_name = "NAME[:TYPE]=VALUE")]
        attributes: Vec<String>,

        /// The message's group, as SQS's MessageGroupId: a FIFO queue's message has one, and its group's are received in
        /// order; on a standard queue it is given back when the message is received, with no effect on the order
        #[arg(long)]
        group: Option<String>,

        /// On a FIFO queue, what a repeat of the message is known by for five minutes, as SQS's MessageDeduplicationId;
        /// its body's SHA-256 without it, on a queue with --content-based-deduplication
        #[arg(long, value_name = "ID")]
        deduplication_id: Option<String>,
    },

    /// Receive messages, as SQS's ReceiveMessage: each hidden from other receives for the visibility timeout, then
    /// received again unless deleted
    Receive {
        /// The queue's name
        name: String,

        /// How many at most
        #[arg(long, default_value_t = 1, value_parser = clap::value_parser!(u8).range(1..=10))]
        max: u8,

        /// How long to wait for a message, from 0s to 20s: a long poll; the queue's receive wait without it
        #[arg(long)]
        wait: Option<String>,

        /// How long each one is hidden, from 0s to 12h; the queue's visibility timeout without it
        #[arg(long)]
        visibility_timeout: Option<String>,

        /// Delete each message received, which is then not received again
        #[arg(long)]
        delete: bool,
    },

    /// Delete a message by the receipt handle its last receive gave; an older receive's handle deletes nothing
    DeleteMessage {
        /// The queue's name
        name: String,

        /// The receipt handle, as `ff queues receive` prints it
        receipt_handle: String,
    },

    /// Send a dead-letter queue's messages back, as SQS's StartMessageMoveTask: each to the queue it came from, as a
    /// new message, in the background
    Redrive {
        /// The dead-letter queue's name
        name: String,

        /// The queue they all go to, by name; each to the one it came from without it
        #[arg(long, value_name = "QUEUE")]
        to: Option<String>,

        /// How many messages at most in a second, 1 to 500; as fast as they go without it
        #[arg(long, value_name = "MESSAGES", value_parser = clap::value_parser!(u16).range(1..=500))]
        rate: Option<u16>,

        /// Show its last moves, how far each is or how it ended, and start none
        #[arg(long, conflicts_with_all = ["to", "rate", "cancel"])]
        status: bool,

        /// Stop the move that runs: the messages it moved stay moved
        #[arg(long, conflicts_with_all = ["to", "rate"])]
        cancel: bool,
    },

    /// Delete every message of a queue, as SQS's PurgeQueue
    Purge {
        /// The queue's name
        name: String,

        /// Don't ask first: a script must say it
        #[arg(long, short)]
        yes: bool,
    },

    /// Delete a queue, with its messages
    Delete {
        /// The queue's name
        name: String,

        /// Don't ask first: a script must say it
        #[arg(long, short)]
        yes: bool,
    },
}

#[derive(Subcommand)]
pub enum TopicsCommand {
    /// Make a topic: SNS's defaults for the attributes not given
    Create {
        /// Its name: 1 to 256 letters, digits, hyphens and underscores; one ending with .fifo makes a FIFO topic
        name: String,

        /// A FIFO topic, whose FIFO queues each get a group's messages in the order they were published: its name gets
        /// its .fifo ending
        #[arg(long)]
        fifo: bool,

        #[command(flatten)]
        attributes: TopicAttributeArgs,
    },

    /// List the account's topics, with their subscriptions counted
    List,

    /// Show a topic: its ARN, its subscriptions counted and its attributes
    Get {
        /// The topic's name
        name: String,
    },

    /// Show a topic's metrics, as CloudWatch names SNS's: the messages published, and their copies delivered, failed,
    /// left out by a filter and sent to a dead-letter queue, a row per period
    Metrics {
        /// The topic's name
        name: String,

        /// Seconds per row
        #[arg(long, default_value_t = 60, value_parser = period)]
        period: u32,

        /// How far back: 30m, 6h, 2d
        #[arg(long, default_value = "1h")]
        since: String,
    },

    /// Change a topic's attributes, as SNS's SetTopicAttributes: those given change, the others stay
    Set {
        /// The topic's name
        name: String,

        #[command(flatten)]
        attributes: TopicAttributeArgs,

        /// SNS's own delivery policy again: three more tries at an address, twenty seconds apart
        #[arg(long, conflicts_with = "delivery_policy")]
        no_delivery_policy: bool,
    },

    /// Publish a message to a topic, as SNS's Publish: every subscription whose filter takes it gets a copy
    Publish {
        /// The topic's name
        name: String,

        /// The message: text, such as JSON; @file for a file's, - for stdin's
        message: String,

        /// A line of text beside the message, 100 characters at most, in the JSON a queue, a function or an address gets
        #[arg(long)]
        subject: Option<String>,

        /// A message attribute, which a subscription's filter reads, NAME=VALUE for a string, NAME:Number=VALUE for a
        /// number, NAME:String.Array='["a","b"]' for a list; again for each
        #[arg(long = "attribute", value_name = "NAME[:TYPE]=VALUE")]
        attributes: Vec<String>,

        /// The message is a JSON object with a text for each protocol, sqs, lambda or https, and a default one, as SNS's
        /// MessageStructure json
        #[arg(long)]
        per_protocol: bool,

        /// The message's group, as SNS's MessageGroupId: a FIFO topic's message has one, and its group's arrive in order
        #[arg(long)]
        group: Option<String>,

        /// On a FIFO topic, what a repeat of the message is known by for five minutes, as SNS's MessageDeduplicationId;
        /// its text's SHA-256 without it, on a topic with --content-based-deduplication
        #[arg(long, value_name = "ID")]
        deduplication_id: Option<String>,
    },

    /// Subscribe a queue, a function or an address to a topic, as SNS's Subscribe: it gets each message published from
    /// then on
    Subscribe {
        /// The topic's name
        name: String,

        #[command(flatten)]
        to: SubscriberArgs,

        #[command(flatten)]
        attributes: SubscriptionAttributeArgs,
    },

    /// List a topic's subscriptions: what gets its messages, and how
    Subscriptions {
        /// The topic's name
        name: String,
    },

    /// Change a subscription, as SNS's SetSubscriptionAttributes: what is given changes, the rest stays
    SetSubscription {
        /// The subscription's ID, as `ff topics subscriptions` shows it, or its ARN
        subscription: String,

        #[command(flatten)]
        attributes: SubscriptionAttributeArgs,

        /// No filter: it gets every message
        #[arg(long, conflicts_with = "filter")]
        no_filter: bool,

        /// Its topic's delivery policy again
        #[arg(long, conflicts_with = "delivery_policy")]
        no_delivery_policy: bool,

        /// No dead-letter queue: a message that can't be delivered is lost
        #[arg(long, conflicts_with = "dead_letter_queue")]
        no_dead_letter_queue: bool,
    },

    /// Delete a subscription, as SNS's Unsubscribe: no message published from then on goes to it
    Unsubscribe {
        /// The subscription's ID, as `ff topics subscriptions` shows it, or its ARN
        subscription: String,

        /// Don't ask first: a script must say it
        #[arg(long, short)]
        yes: bool,
    },

    /// Delete a topic, with its subscriptions: what its queues have already stays there
    Delete {
        /// The topic's name
        name: String,

        /// Don't ask first: a script must say it
        #[arg(long, short)]
        yes: bool,
    },
}

/// What a topic's messages go to: one of the three.
#[derive(Args)]
#[group(required = true, multiple = false)]
pub struct SubscriberArgs {
    /// A queue of the account, by name; a FIFO one for a FIFO topic alone
    #[arg(long, value_name = "QUEUE")]
    pub queue: Option<String>,

    /// A function of the account, by name, with a version or an alias after a colon (orders:live): called with SNS's
    /// event, without waiting
    #[arg(long, value_name = "FUNCTION")]
    pub function: Option<String>,

    /// An https:// address, which gets a request to confirm the subscription first, and its messages once it has
    #[arg(long, value_name = "URL")]
    pub https: Option<String>,
}

/// SNS's attributes of a subscription, each by its own flag.
#[derive(Args)]
pub struct SubscriptionAttributeArgs {
    /// The message alone, with its attributes, rather than SNS's JSON around it (RawMessageDelivery; false); =false
    /// turns it off
    #[arg(long, value_name = "true|false", num_args = 0..=1, require_equals = true, default_missing_value = "true")]
    pub raw: Option<bool>,

    /// Which messages it gets, SNS's filter policy: a JSON object such as '{"store": ["tunis"]}', or @file (FilterPolicy)
    #[arg(long, value_name = "JSON")]
    pub filter: Option<String>,

    /// What the filter reads: the messages' attributes, or their body, a JSON object (FilterPolicyScope; attributes)
    #[arg(long, value_enum, value_name = "SCOPE")]
    pub filter_scope: Option<FilterScope>,

    /// How an address is tried again, and how fast messages go there, in place of its topic's: a JSON object, or @file
    /// (DeliveryPolicy)
    #[arg(long, value_name = "JSON")]
    pub delivery_policy: Option<String>,

    /// A queue of the account, by name, which gets each message that can't be delivered (RedrivePolicy)
    #[arg(long, value_name = "QUEUE")]
    pub dead_letter_queue: Option<String>,
}

/// SNS's FilterPolicyScope.
#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum FilterScope {
    Attributes,
    Body,
}

impl FilterScope {
    /// As SNS and the API name it.
    pub fn as_str(self) -> &'static str {
        match self {
            FilterScope::Attributes => "MessageAttributes",
            FilterScope::Body => "MessageBody",
        }
    }
}

/// SNS's attributes of a topic, each by its own flag.
#[derive(Args)]
pub struct TopicAttributeArgs {
    /// A name to show, 100 characters at most; "" for none (SNS's DisplayName)
    #[arg(long)]
    pub display_name: Option<String>,

    /// How its messages are signed: 1 with SHA1, 2 with SHA256 (SignatureVersion; 1)
    #[arg(long, value_name = "1|2", value_parser = ["1", "2"])]
    pub signature_version: Option<String>,

    /// The largest message, its text and attributes together, from 1024 to 1048576 bytes (MaximumMessageSize; 262144)
    #[arg(long, value_name = "BYTES", value_parser = clap::value_parser!(u32).range(1024..=1_048_576))]
    pub max_message_size: Option<u32>,

    /// How its https addresses are tried again, and how fast messages go there: a JSON object, or @file (DeliveryPolicy)
    #[arg(long, value_name = "JSON")]
    pub delivery_policy: Option<String>,

    /// On a FIFO topic, whether a message published without a deduplication ID is known by its text's SHA-256
    /// (ContentBasedDeduplication; false); =false turns it off
    #[arg(long, value_name = "true|false", num_args = 0..=1, require_equals = true, default_missing_value = "true")]
    pub content_based_deduplication: Option<bool>,

    /// On a FIFO topic, where one deduplication ID is one message: in the whole topic, or in each group
    /// (FifoThroughputScope; topic)
    #[arg(long, value_enum, value_name = "SCOPE")]
    pub deduplication_scope: Option<TopicDeduplicationScope>,
}

/// SNS's FifoThroughputScope.
#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum TopicDeduplicationScope {
    Topic,
    MessageGroup,
}

impl TopicDeduplicationScope {
    /// As SNS and the API name it.
    pub fn as_str(self) -> &'static str {
        match self {
            TopicDeduplicationScope::Topic => "Topic",
            TopicDeduplicationScope::MessageGroup => "MessageGroup",
        }
    }
}

#[derive(Subcommand)]
pub enum EventSourcesCommand {
    /// Have a function read a queue of the account, as Lambda's CreateEventSourceMapping
    Add {
        /// The queue's name
        queue: String,

        /// The function's name, with a version or an alias after a colon to have it read the queue (orders-worker:live)
        function: String,

        /// What reads the queue: a version's number, an alias's name, or $LATEST (latest), the function as it is
        #[arg(long)]
        qualifier: Option<String>,

        #[command(flatten)]
        batches: BatchArgs,

        /// The answer names the messages that failed, {"batchItemFailures": [{"itemIdentifier": "<messageId>"}]}, and the
        /// others are deleted (ReportBatchItemFailures)
        #[arg(long)]
        report_batch_item_failures: bool,

        /// Made disabled: nothing is read until `ff event-sources update <uuid> --enable`
        #[arg(long)]
        disabled: bool,
    },

    /// List the account's mappings: which function reads which queue, and how
    List {
        /// Those of this function
        #[arg(long, value_name = "NAME")]
        function: Option<String>,

        /// Those reading this queue
        #[arg(long, value_name = "NAME")]
        queue: Option<String>,
    },

    /// Show a mapping
    Get {
        /// The mapping's UUID, as `ff event-sources list` shows it
        uuid: String,
    },

    /// Change a mapping, as Lambda's UpdateEventSourceMapping: what is given changes, the rest stays
    Update {
        /// The mapping's UUID
        uuid: String,

        /// What reads the queue: a version's number, an alias's name, or $LATEST (latest), the function as it is
        #[arg(long)]
        qualifier: Option<String>,

        #[command(flatten)]
        batches: BatchArgs,

        /// The answer names the messages that failed (ReportBatchItemFailures)
        #[arg(long, conflicts_with = "no_report_batch_item_failures")]
        report_batch_item_failures: bool,

        /// A call that fails keeps its whole batch
        #[arg(long)]
        no_report_batch_item_failures: bool,

        /// As many batches at once as the function's instances
        #[arg(long, conflicts_with = "max_concurrency")]
        no_max_concurrency: bool,

        /// No filter: the function gets every message
        #[arg(long, conflicts_with = "filter")]
        no_filter: bool,

        /// Read the queue again
        #[arg(long, conflicts_with = "disable")]
        enable: bool,

        /// Read nothing: the messages wait in the queue
        #[arg(long)]
        disable: bool,
    },

    /// Stop a function reading a queue: its messages stay in the queue
    Remove {
        /// The mapping's UUID
        uuid: String,

        /// Don't ask first: a script must say it
        #[arg(long, short)]
        yes: bool,
    },
}

/// How a function's batches of a queue are made, by Lambda's settings.
#[derive(Args)]
pub struct BatchArgs {
    /// The most messages in one call, from 1 to 10000; over 10, with a batching window [default at first: 10]
    #[arg(long, value_parser = clap::value_parser!(u32).range(1..=10_000))]
    pub batch_size: Option<u32>,

    /// How long to wait to fill a batch, from 0s to 5m, such as 2s [default at first: 0s]
    #[arg(long)]
    pub batching_window: Option<String>,

    /// The most batches in calls at once, from 2 to 1000, within the function's instances [default: as many as them]
    #[arg(long, value_parser = clap::value_parser!(u32).range(2..=1000))]
    pub max_concurrency: Option<u32>,

    /// The messages the function gets, by one of EventBridge's patterns, {"body": {"status": ["paid"]}}, or @<file>
    /// with one: the others are deleted without a call (Lambda's FilterCriteria). Given again, up to 5 times, a message
    /// needs to satisfy one of them; on a change, they replace those there are [default: every message]
    #[arg(long, value_name = "PATTERN|@FILE")]
    pub filter: Vec<String>,
}

/// SQS's attributes of a queue, each by its own flag; durations such as 30s, 15m or 4d.
#[derive(Args)]
pub struct QueueAttributeArgs {
    /// How long a message received is hidden from other receives, from 0s to 12h (SQS's VisibilityTimeout; 30s)
    #[arg(long)]
    pub visibility_timeout: Option<String>,

    /// How long a message is kept, received or not, from 1m to 14d (MessageRetentionPeriod; 4d)
    #[arg(long)]
    pub retention: Option<String>,

    /// How long a new message waits before it can be received, from 0s to 15m (DelaySeconds; 0s)
    #[arg(long)]
    pub delay: Option<String>,

    /// How long a receive that names no wait waits for a message, from 0s to 20s (ReceiveMessageWaitTimeSeconds; 0s)
    #[arg(long)]
    pub receive_wait: Option<String>,

    /// The largest message, its body and attributes together, from 1024 to 1048576 bytes (MaximumMessageSize; 1048576)
    #[arg(long, value_name = "BYTES", value_parser = clap::value_parser!(u32).range(1024..=1_048_576))]
    pub max_message_size: Option<u32>,

    /// Another queue of the account, by name, which gets each message received more than --max-receive-count times
    /// (RedrivePolicy)
    #[arg(long, value_name = "QUEUE")]
    pub dead_letter_queue: Option<String>,

    /// The receives a message may have before it goes to the dead-letter queue, from 1 to 1000 [default: 5]
    #[arg(long, value_name = "COUNT", requires = "dead_letter_queue", value_parser = clap::value_parser!(u16).range(1..=1000))]
    pub max_receive_count: Option<u16>,

    /// On a FIFO queue, whether a message sent without a deduplication ID is known by its body's SHA-256
    /// (ContentBasedDeduplication; false); =false turns it off
    #[arg(long, value_name = "true|false", num_args = 0..=1, require_equals = true, default_missing_value = "true")]
    pub content_based_deduplication: Option<bool>,

    /// On a FIFO queue, where one deduplication ID is one message: in the whole queue, or in each group
    /// (DeduplicationScope; queue)
    #[arg(long, value_enum, value_name = "SCOPE")]
    pub deduplication_scope: Option<DeduplicationScope>,
}

/// SQS's DeduplicationScope.
#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum DeduplicationScope {
    Queue,
    MessageGroup,
}

impl DeduplicationScope {
    /// As SQS and the API name it.
    pub fn as_str(self) -> &'static str {
        match self {
            DeduplicationScope::Queue => "queue",
            DeduplicationScope::MessageGroup => "messageGroup",
        }
    }
}

/// Where the connection string goes besides the terminal: functions' secrets.
#[derive(Args)]
pub struct SecretFor {
    /// Set the connection string as a secret of this function too, which rolls it out; again for each function
    #[arg(long = "secret-for", value_name = "FUNCTION")]
    pub functions: Vec<String>,

    /// The secret's name, which the function reads from its environment
    #[arg(long, default_value = "DATABASE_URL", value_name = "NAME")]
    pub secret_name: String,
}

/// Where a cache's address goes besides the terminal: functions' secrets.
#[derive(Args)]
pub struct CacheSecretFor {
    /// Set the address as a secret of this function too, which rolls it out; again for each function
    #[arg(long = "secret-for", value_name = "FUNCTION")]
    pub functions: Vec<String>,

    /// The secret's name, which the function reads from its environment
    #[arg(long, default_value = "REDIS_URL", value_name = "NAME")]
    pub secret_name: String,
}

#[derive(Subcommand)]
pub enum SecretsCommand {
    /// List its secrets: their names, and when each was set; never a value
    List {
        /// The function's name
        name: String,
    },

    /// Set secrets: each value from a prompt that doesn't show it, or a line of stdin each, never the command line
    Set {
        /// The function's name
        name: String,

        /// The secrets' names
        #[arg(required = true)]
        secrets: Vec<String>,
    },

    /// Remove secrets
    Unset {
        /// The function's name
        name: String,

        /// The secrets' names
        #[arg(required = true)]
        secrets: Vec<String>,
    },
}

#[derive(Subcommand)]
pub enum UrlCommand {
    /// Show its address, who may call it, its CORS and its domains
    Show {
        /// The function's name
        name: String,

        /// An alias's URL, rather than $LATEST's: each alias may have one of its own
        #[arg(long)]
        alias: Option<String>,
    },

    /// Give it a URL, or change who may call it and its CORS
    Enable {
        /// The function's name
        name: String,

        /// An alias's URL, rather than $LATEST's: each alias may have one of its own
        #[arg(long)]
        alias: Option<String>,

        /// Who may call it: none, anyone; key, the account's access keys that may invoke it, signing for lambda, and its API
        /// keys with functions:invoke. Needed for a new URL
        #[arg(long, value_enum)]
        auth: Option<UrlAuth>,

        /// A site whose browsers may call it (CORS), such as https://shop.example.tn, repeated
        #[arg(long = "cors-origin")]
        cors_origins: Vec<String>,

        /// A method those browsers may use, repeated
        #[arg(long = "cors-method")]
        cors_methods: Vec<String>,

        /// A header those browsers may send, repeated
        #[arg(long = "cors-header")]
        cors_headers: Vec<String>,
    },

    /// Delete its URL: it stops answering at once
    Disable {
        /// The function's name
        name: String,

        /// An alias's URL, rather than $LATEST's: each alias may have one of its own
        #[arg(long)]
        alias: Option<String>,

        /// Don't ask first: a script must say it
        #[arg(long, short)]
        yes: bool,
    },
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, ValueEnum)]
pub enum UrlAuth {
    None,
    Key,
}

#[derive(Subcommand)]
pub enum DomainsCommand {
    /// List its URL's domains, verified or not
    List {
        /// The function's name
        name: String,

        /// An alias's URL, rather than $LATEST's: each alias may have one of its own
        #[arg(long)]
        alias: Option<String>,
    },

    /// Add a domain of the account's, and show the DNS records that prove it
    Add {
        /// The function's name
        name: String,

        /// An alias's URL, rather than $LATEST's: each alias may have one of its own
        #[arg(long)]
        alias: Option<String>,

        /// The domain, such as shop.example.tn
        domain: String,
    },

    /// Check the domain's DNS records again
    Verify {
        /// The function's name
        name: String,

        /// An alias's URL, rather than $LATEST's: each alias may have one of its own
        #[arg(long)]
        alias: Option<String>,

        /// The domain
        domain: String,
    },

    /// Remove a domain: the URL stops answering there
    Remove {
        /// The function's name
        name: String,

        /// An alias's URL, rather than $LATEST's: each alias may have one of its own
        #[arg(long)]
        alias: Option<String>,

        /// The domain
        domain: String,

        /// Don't ask first: a script must say it
        #[arg(long, short)]
        yes: bool,
    },
}

#[derive(Subcommand)]
pub enum ScheduleCommand {
    /// List its schedules: each one's expression, whether it runs, its next run and how its last went
    List {
        /// The function's name
        name: String,
    },

    /// Make a schedule, or change its expression, input or description; then say its next runs
    Set {
        /// The function's name
        name: String,

        /// EventBridge's, in UTC: rate(5 minutes), rate(1 hour), cron(0 2 * * ? *)…
        expression: String,

        /// The schedule's name, unique within the function
        #[arg(long = "name", default_value = "schedule")]
        schedule: String,

        /// What it runs: a version's number, an alias's name, or $LATEST (latest), the function as it is [default: what it
        /// runs already; $LATEST for a new schedule]
        #[arg(long)]
        qualifier: Option<String>,

        /// The function's event: JSON, @file or - for stdin [default: EventBridge's Scheduled Event]
        #[arg(long)]
        input: Option<String>,

        /// Back to EventBridge's Scheduled Event, rather than the input it has
        #[arg(long)]
        no_input: bool,

        /// What it is for
        #[arg(long)]
        description: Option<String>,

        /// Made, or kept, without running
        #[arg(long)]
        disabled: bool,
    },

    /// Let a schedule run again, from now
    Enable {
        /// The function's name
        name: String,

        /// The schedule's name
        #[arg(long = "name", default_value = "schedule")]
        schedule: String,
    },

    /// Stop a schedule's runs, keeping it
    Disable {
        /// The function's name
        name: String,

        /// The schedule's name
        #[arg(long = "name", default_value = "schedule")]
        schedule: String,
    },

    /// Remove a schedule: it runs no more
    Remove {
        /// The function's name
        name: String,

        /// The schedule's name
        #[arg(long = "name", default_value = "schedule")]
        schedule: String,
    },
}

#[derive(Subcommand)]
pub enum ConfigCommand {
    /// Set one of the profile's settings
    Set {
        /// endpoint (the API's address), account (for a login with several), dev_account (the account a development stack acts as), allow_http (true for plain http to a development stack) or update_check (false for no notice of a newer ff)
        key: ConfigKey,
        value: String,
    },

    /// Remove one of the profile's settings, or its token
    Unset { key: ConfigKey },

    /// Show the settings in effect, and where each comes from; the token masked
    Show,

    /// Save an API key for the profile, read from a prompt that doesn't show it, or from stdin
    SetToken,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, ValueEnum)]
#[value(rename_all = "snake_case")]
pub enum ConfigKey {
    Endpoint,
    Account,
    DevAccount,
    AllowHttp,
    UpdateCheck,
    Token,
}

impl ConfigKey {
    /// Its name in config.toml, as typed.
    pub fn name(self) -> &'static str {
        match self {
            ConfigKey::Endpoint => "endpoint",
            ConfigKey::Account => "account",
            ConfigKey::DevAccount => "dev_account",
            ConfigKey::AllowHttp => "allow_http",
            ConfigKey::UpdateCheck => "update_check",
            ConfigKey::Token => "token",
        }
    }
}

#[cfg(test)]
mod tests {
    use clap::CommandFactory;

    /// Clap's own check of every command's definition, those no other test runs among them: a mistake fails here,
    /// not when someone runs the command.
    #[test]
    fn every_command_is_defined_as_clap_takes_it() {
        super::Cli::command().debug_assert();
    }
}
