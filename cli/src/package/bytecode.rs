//! A Python package's bytecode, which `ff package` compiles in the build's copy after the
//! install, so that FF's Python runtime doesn't compile the modules again at each start. Hash-
//! based and unchecked (PEP 552): the code's image dates every file at the epoch, where a
//! time-stamped `.pyc` would never match its source, and Python would compile it again, saying
//! nothing. Made by the runtime's own Python version, 3.13, whose bytecode alone it reads: in
//! the container of the runtime's base with `--container`, else by this machine's Python when it
//! is 3.13; when it isn't, the package has none, and a line on stderr says so.

use std::ffi::OsStr;
use std::io;
use std::path::Path;
use std::process::{Command, Stdio};

use crate::error::Error;
use crate::output::Output;
use crate::progress::Progress;

/// The Python FF's runtime runs: a version's bytecode is its own.
pub const RUNTIME_PYTHON: &str = "3.13";

/// compileall's arguments: every module of the copy, the function's and its libraries', forced
/// over any `.pyc` a wheel brought, as unchecked hash-based bytecode that names its source where
/// the function finds it, /var/task, as its tracebacks then do; only the errors said. Isolated
/// (`-I`): run in the copy, `-m` would put it first on Python's path, and a module of the
/// package's named as one of Python's own, `logging.py`, would be imported in its place.
pub const COMPILE: &[&str] =
    &["-I", "-m", "compileall", "-q", "-f", "-j", "0", "--invalidation-mode", "unchecked-hash", "-d", "/var/task", "."];

/// The version of this machine's Python, `3.13`, asked in the build's copy as each of its steps
/// is; none when it isn't there or doesn't answer.
pub fn version(python: &OsStr, staging: &Path) -> Option<String> {
    let output = Command::new(python)
        .current_dir(staging)
        .args(["-I", "-c", "import sys; print('%d.%d' % sys.version_info[:2])"])
        .stdin(Stdio::null())
        .output()
        .ok()?;
    let version = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    (output.status.success() && !version.is_empty()).then_some(version)
}

/// Why a local build makes no bytecode, for its line on stderr: none when this machine's Python
/// is the runtime's.
pub fn not_compiled(version: Option<&str>) -> Option<String> {
    let found = match version {
        Some(RUNTIME_PYTHON) => return None,
        Some(version) => format!("this machine's Python is {version}"),
        None => "python3 isn't on the PATH here, or didn't say its version".to_owned(),
    };
    Some(format!(
        "no bytecode in the package: {found}, where FF's runtime reads {RUNTIME_PYTHON}'s alone, so the function compiles its modules as it starts; --container compiles them in Python {RUNTIME_PYTHON}, --no-bytecode leaves them out without this line"
    ))
}

/// The modules compileall couldn't compile, from what it wrote: `*** Error compiling './bad.py'...`.
fn not_compiled_files(stdout: &str) -> Vec<String> {
    stdout
        .lines()
        .filter_map(|line| line.strip_prefix("*** Error compiling '")?.split_once("'...").map(|(name, _)| name))
        .map(|name| name.trim_start_matches("./").to_owned())
        .collect()
}

/// Runs the compile, `command` being compileall's whole command, here or in a container: a
/// module that doesn't compile is said on stderr and left to Python, which compiles it as the
/// function starts and reports its error; anything else that fails stops the build.
pub fn compile(mut command: Command, doing: &str, missing: &str, out: &Output) -> Result<(), Error> {
    let progress = Progress::start(out, doing);
    let output = command.stdin(Stdio::null()).output();
    progress.stop();
    let output = output.map_err(|error| match error.kind() {
        io::ErrorKind::NotFound => super::failed(format!("{doing}: {missing}")),
        _ => super::failed(format!("{doing}: {error}")),
    })?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let files = not_compiled_files(&stdout);
    match output.status.code() {
        Some(0) => Ok(()),
        // compileall's own failure: a module, or more, that doesn't compile.
        Some(1) if !files.is_empty() => {
            let named = files.iter().take(3).cloned().collect::<Vec<_>>().join(", ");
            let more = if files.len() > 3 { format!(" and {} more", files.len() - 3) } else { String::new() };
            out.warn(&format!(
                "no bytecode of {named}{more}, which didn't compile: Python compiles it as the function starts, and reports its error"
            ));
            Ok(())
        }
        _ => {
            let said = [super::tail(&output.stderr), super::tail(&output.stdout)]
                .into_iter()
                .find(|text| !text.is_empty())
                .unwrap_or_default();
            Err(super::failed(format!("{doing} failed ({}):\n{said}", output.status)))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_why_a_local_build_makes_none_unless_this_machines_python_is_the_runtimes() {
        assert_eq!(not_compiled(Some("3.13")), None);
        let other = not_compiled(Some("3.12")).unwrap();
        assert!(
            other.starts_with(
                "no bytecode in the package: this machine's Python is 3.12, where FF's runtime reads 3.13's alone"
            ),
            "{other}"
        );
        assert!(other.contains("--container compiles them in Python 3.13"), "{other}");
        assert!(not_compiled(None).unwrap().contains("python3 isn't on the PATH here, or didn't say its version"));
    }

    #[test]
    fn reads_the_modules_compileall_couldnt_compile() {
        let said = "*** Error compiling './bad.py'...\n  File \"/var/task/bad.py\", line 1\n    def broken(:\n               ^\nSyntaxError: invalid syntax\n\n*** Error compiling './lib/old.py'...\n";
        assert_eq!(not_compiled_files(said), ["bad.py", "lib/old.py"]);
        assert!(not_compiled_files("").is_empty());
    }

    #[test]
    fn compiles_as_the_runtime_reads_it() {
        assert_eq!(COMPILE.join(" "), "-I -m compileall -q -f -j 0 --invalidation-mode unchecked-hash -d /var/task .");
    }
}
