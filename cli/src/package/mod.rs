//! `ff package`'s work: a function's folder as a zip for FF, and for AWS Lambda. The folder
//! is copied, never built in place; its libraries are installed into the copy for the runtimes'
//! platform, on this machine or in a container of the runtime's base; what goes in is zipped the
//! same way each time, so that the same folder gives the same SHA-256 and a deploy can say "no
//! changes".

mod bytecode;
pub mod ignore;
mod project;
mod zip;

use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;

use crate::cli::Runtime;
use crate::error::{Error, Kind};
use crate::output::Output;
use crate::progress::Progress;
use ignore::{Ignore, is_env_file};
use project::{Build, Libraries};
pub use project::{Project, default_handler, handler_problem};

/// AWS Lambda's limits on a package uploaded directly, which FF's API applies too.
const MAX_ZIP_BYTES: u64 = 50 * 1024 * 1024;
pub const MAX_UNPACKED_BYTES: u64 = 250 * 1024 * 1024;
const MAX_FILES: usize = 20_000;

/// What a container build runs in: the runtimes' own bases, which have npm and pip, on the
/// platform the runtimes run on.
const NODE_BUILD_IMAGE: &str = "node:24-trixie-slim";
const PYTHON_BUILD_IMAGE: &str = "python:3.13-slim";
const BUILD_PLATFORM: &str = "linux/amd64";

pub struct Options {
    pub runtime: Option<Runtime>,
    /// The libraries installed in a container of the runtime's base, rather than on this machine.
    pub container: bool,
    /// The folder as it is, its node_modules included: nothing installed.
    pub no_build: bool,
    /// TypeScript compiled by the project's own tsc, its sources left out, for AWS Lambda.
    pub compile: bool,
    /// No Python bytecode in the package: Python compiles the modules as the function starts.
    pub no_bytecode: bool,
    /// The Python a local build runs, for its libraries' install and its bytecode: `python3` on
    /// the PATH unless one is named.
    pub python: Option<PathBuf>,
    /// A file of the folder not to package: the zip being written.
    pub leave_out: Option<PathBuf>,
}

/// A function's package, made.
pub struct Package {
    pub zip: Vec<u8>,
    /// Its SHA-256 in base64, as AWS Lambda's CodeSha256.
    pub code_sha256: String,
    /// Its files' names, sorted: where a handler is looked for.
    pub files: Vec<String>,
    pub unpacked: u64,
    /// Of `unpacked`, the bytes of the bytecode the build compiled.
    pub bytecode: u64,
    pub runtime: Runtime,
}

pub(crate) fn failed(message: impl Into<String>) -> Error {
    Error::new(Kind::Failed, message)
}

/// A folder of the system's temporary one, removed with what it holds when dropped.
struct Staging(PathBuf);

impl Staging {
    fn new() -> Result<Staging, Error> {
        let mut random = [0u8; 8];
        getrandom::fill(&mut random)
            .map_err(|error| failed(format!("No randomness for a temporary folder: {error}")))?;
        let suffix: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
        let path = std::env::temp_dir().join(format!("ff-package-{suffix}"));
        std::fs::create_dir(&path).map_err(|error| failed(format!("Couldn't make {}: {error}", path.display())))?;
        // Its own path, links resolved, as the walks compare paths with it.
        match std::fs::canonicalize(&path) {
            Ok(resolved) => Ok(Staging(resolved)),
            Err(error) => {
                let _ = std::fs::remove_dir(&path);
                Err(failed(format!("Couldn't read {}: {error}", path.display())))
            }
        }
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Whether a file is a program, which Lambda's zip keeps at 0755: on Unix, as its mode says.
#[cfg(unix)]
fn is_executable(path: &Path) -> io::Result<bool> {
    use std::os::unix::fs::PermissionsExt;
    Ok(std::fs::metadata(path)?.permissions().mode() & 0o111 != 0)
}

/// Elsewhere, which keeps no such mode, by how the file starts.
#[cfg(not(unix))]
fn is_executable(path: &Path) -> io::Result<bool> {
    use std::io::Read;
    let mut start = Vec::with_capacity(4);
    std::fs::File::open(path)?.take(4).read_to_end(&mut start)?;
    Ok(starts_a_program(&start))
}

/// A script, which starts with `#!`, or a Linux program, which starts with ELF's mark, as a build in a container
/// installs them (esbuild's, Prisma's engines).
#[cfg(any(not(unix), test))]
fn starts_a_program(start: &[u8]) -> bool {
    start.starts_with(b"#!") || start.starts_with(b"\x7fELF")
}

/// What a package left out that one may have meant to put in, said once.
#[derive(Default)]
struct LeftOut {
    env_files: Vec<String>,
    links: Vec<String>,
}

/// The file a link leads to, when it is in `root`; a link out of it, to a folder or to nothing
/// leads nowhere a package goes.
fn link_target(link: &Path, root: &Path) -> Option<PathBuf> {
    std::fs::canonicalize(link).ok().filter(|target| target.starts_with(root) && target.is_file())
}

/// A folder's entries, in the order of their names.
fn entries(folder: &Path) -> io::Result<Vec<std::fs::DirEntry>> {
    let mut entries: Vec<_> = std::fs::read_dir(folder)?.collect::<Result<_, _>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    Ok(entries)
}

/// The folder copied for its build.
struct Copy<'a> {
    /// The folder, its path's links resolved.
    root: &'a Path,
    /// ff's own rules: what `.ffignore` names may be what the build makes the package from.
    rules: Ignore,
    /// The folder's node_modules, which npm installs again.
    skip_node_modules: bool,
    leave_out: Option<PathBuf>,
}

impl Copy<'_> {
    /// `from` into `to`: `.env` files left out, and links but those to a file in the folder,
    /// which is copied.
    fn copy(&self, from: &Path, to: &Path, left_out: &mut LeftOut) -> io::Result<()> {
        for entry in entries(from)? {
            let path = entry.path();
            let name = path.strip_prefix(self.root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            let file_type = entry.file_type()?;
            if file_type.is_symlink() && link_target(&path, self.root).is_none() {
                left_out.links.push(name);
            } else if file_type.is_dir() {
                let reinstalled = self.skip_node_modules && name == "node_modules";
                if reinstalled || self.rules.excludes(&name, true) {
                    continue;
                }
                let into = to.join(entry.file_name());
                std::fs::create_dir(&into)?;
                self.copy(&path, &into, left_out)?;
            } else if is_env_file(&entry.file_name().to_string_lossy()) {
                left_out.env_files.push(name);
            } else if !self.rules.excludes(&name, false) && self.leave_out.as_deref() != Some(path.as_path()) {
                // Through a link, its file; with its permissions, the executable bit included.
                std::fs::copy(&path, to.join(entry.file_name()))?;
            }
        }
        Ok(())
    }
}

/// What a walk of the build's copy keeps: what the package's rules don't leave out; once
/// TypeScript is compiled, none of its sources outside node_modules; and the `__pycache__`
/// folders of the bytecode the build compiled, which the rules leave out of the folder itself.
struct Kept<'a> {
    rules: &'a Ignore,
    typescript_compiled: bool,
    bytecode: bool,
}

/// The files of the build's copy, as the zip holds them: '/'-separated names, those `kept` keeps;
/// links followed to their files inside the copy, as npm makes them.
fn collect(
    root: &Path,
    at: &Path,
    kept: &Kept,
    files: &mut Vec<zip::Entry>,
    links: &mut Vec<String>,
) -> io::Result<()> {
    for entry in entries(at)? {
        let path = entry.path();
        let name = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
        let file_type = entry.file_type()?;
        let source = if file_type.is_symlink() {
            match link_target(&path, root) {
                Some(target) => target,
                None => {
                    links.push(name);
                    continue;
                }
            }
        } else if file_type.is_dir() {
            // The copy has no __pycache__ of the folder's own, which its rules leave out: one there now is the build's.
            let bytecode = kept.bytecode && entry.file_name() == "__pycache__";
            if bytecode || !kept.rules.excludes(&name, true) {
                collect(root, &path, kept, files, links)?;
            }
            continue;
        } else {
            path
        };
        let typescript = kept.typescript_compiled
            && !name.starts_with("node_modules/")
            && [".ts", ".mts", ".cts"].iter().any(|extension| name.ends_with(extension));
        if !kept.rules.excludes(&name, false) && !typescript {
            let executable = is_executable(&source)?;
            files.push(zip::Entry { name, source, executable });
        }
    }
    Ok(())
}

/// A file of a folder as its package holds it: its name in the zip, '/'-separated, where it is,
/// its size.
pub struct FolderFile {
    pub name: String,
    pub path: PathBuf,
    pub size: u64,
}

/// The folder's files as its package holds them before a build: what the package's rules leave
/// out left out, `.env` files too, links followed to the folder's own files.
fn unbuilt_entries(root: &Path) -> Result<Vec<zip::Entry>, Error> {
    let unreadable = |error: io::Error| failed(format!("Couldn't read {}: {error}", root.display()));
    let resolved = std::fs::canonicalize(root).map_err(unreadable)?;
    let mut entries = Vec::new();
    let kept = Kept { rules: &Ignore::of(&resolved)?, typescript_compiled: false, bytecode: false };
    collect(&resolved, &resolved, &kept, &mut entries, &mut Vec::new()).map_err(unreadable)?;
    entries.retain(|entry| !is_env_file(entry.name.rsplit('/').next().unwrap_or_default()));
    Ok(entries)
}

/// The folder as its package would hold it unbuilt, zipped: the size and the SHA-256 in base64, as AWS Lambda's
/// CodeSize and CodeSha256 say them, of what a function runs from it on this machine.
pub fn unbuilt_code(root: &Path) -> Result<(u64, String), Error> {
    let zip = zip::write(unbuilt_entries(root)?)
        .map_err(|error| failed(format!("Couldn't zip {}: {error}", root.display())))?;
    Ok((zip.len() as u64, STANDARD.encode(ring::digest::digest(&ring::digest::SHA256, &zip))))
}

/// The folder's files as its package holds them before a build.
pub fn folder_files(root: &Path) -> Result<Vec<FolderFile>, Error> {
    Ok(unbuilt_entries(root)?
        .into_iter()
        .map(|entry| FolderFile {
            size: std::fs::metadata(&entry.source).map_or(0, |metadata| metadata.len()),
            name: entry.name,
            path: entry.source,
        })
        .collect())
}

/// package.json, as JSON, when it reads as such.
fn package_json(root: &Path) -> Option<serde_json::Value> {
    std::fs::read_to_string(root.join("package.json")).ok().and_then(|text| serde_json::from_str(&text).ok())
}

/// `--compile` runs the project's own TypeScript compiler on its tsconfig.json.
fn check_compile(project: &Project) -> Result<(), Error> {
    if project.runtime != Runtime::Nodejs {
        return Err(Error::usage("--compile is for TypeScript, which runs on Node.js"));
    }
    let typescript = package_json(&project.root).is_some_and(|package| {
        ["/devDependencies/typescript", "/dependencies/typescript"].iter().any(|at| package.pointer(at).is_some())
    });
    if project.libraries != Libraries::Npm || !typescript {
        return Err(Error::usage(
            "--compile runs the project's own TypeScript compiler: add typescript to its package.json's devDependencies",
        ));
    }
    if !project.root.join("tsconfig.json").is_file() {
        return Err(Error::usage(format!(
            "--compile runs tsc on the project's tsconfig.json, which {} hasn't",
            project.root.display()
        )));
    }
    Ok(())
}

/// The last lines a failed step wrote, for its error.
pub(crate) fn tail(output: &[u8]) -> String {
    let text = String::from_utf8_lossy(output);
    let lines: Vec<&str> = text.lines().filter(|line| !line.trim().is_empty()).collect();
    lines[lines.len().saturating_sub(12)..].join("\n")
}

/// Runs a step of the build: its error says what it was doing, what it wrote last, and when
/// its program isn't there, what to install.
fn run(mut command: Command, doing: &str, missing: &str, out: &Output) -> Result<(), Error> {
    let progress = Progress::start(out, doing);
    let output = command.stdin(Stdio::null()).output();
    progress.stop();
    let output = output.map_err(|error| match error.kind() {
        io::ErrorKind::NotFound => failed(format!("{doing}: {missing}")),
        _ => failed(format!("{doing}: {error}")),
    })?;
    if !output.status.success() {
        let said =
            [tail(&output.stderr), tail(&output.stdout)].into_iter().find(|text| !text.is_empty()).unwrap_or_default();
        return Err(failed(format!("{doing} failed ({}):\n{said}", output.status)));
    }
    if let Some(skipped) = skipped_scripts(&String::from_utf8_lossy(&output.stderr)) {
        out.warn(&skipped);
    }
    Ok(())
}

/// npm's notice of the dependencies' install scripts it didn't run, as the folder's package.json
/// doesn't allow them (`allowScripts`, which npm 11.19 reads), said again: ff shows what npm
/// writes only when it fails, and a library that builds itself when installed may not work.
fn skipped_scripts(stderr: &str) -> Option<String> {
    let lines: Vec<&str> = stderr
        .lines()
        .filter_map(|line| line.strip_prefix("npm warn install-scripts"))
        .filter(|line| !line.trim().is_empty())
        .collect();
    if lines.is_empty() {
        return None;
    }
    // The packages are the indented lines, between npm's count of them and its advice.
    let packages: Vec<&str> = lines.iter().filter(|line| line.starts_with("  ")).map(|line| line.trim()).collect();
    if packages.is_empty() {
        return Some(format!("npm: {}", lines.iter().map(|line| line.trim()).collect::<Vec<_>>().join("\n")));
    }
    Some(format!(
        "npm didn't run the install scripts of {}, which the folder's package.json doesn't allow (allowScripts): a library that builds itself when installed may not work; `npm install-scripts approve <package>` in the folder allows one",
        packages.join(", ")
    ))
}

/// What Docker says it lacks, for a container build.
const DOCKER_MISSING: &str = "Docker isn't installed here, or isn't on the PATH: --container builds in it";

/// `docker run` of a container of `image`, on the runtimes' platform, the copy mounted as its
/// working folder, as this user, so that what it writes stays this user's; what it runs follows.
fn in_container(staging: &Path, image: &str) -> Result<Command, Error> {
    let mut command = Command::new("docker");
    command.args(["run", "--rm", "--platform", BUILD_PLATFORM, "-v"]);
    command.arg(format!("{}:/build", staging.display())).args(["-w", "/build", "-e", "HOME=/tmp"]);
    // On Unix, as the folder's owner. On Windows, Docker Desktop gives what a container writes in a folder it
    // mounts to the machine's user, whoever writes it.
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let owner = std::fs::metadata(staging)
            .map_err(|error| failed(format!("Couldn't read {}: {error}", staging.display())))?;
        command.arg("--user").arg(format!("{}:{}", owner.uid(), owner.gid()));
    }
    command.arg(image);
    Ok(command)
}

/// The Python a local build runs.
fn local_python(options: &Options) -> &std::ffi::OsStr {
    options.python.as_deref().map_or("python3".as_ref(), |python| python.as_os_str())
}

/// Runs the build's steps in the copy: here, or in a container of the runtime's base.
fn run_steps(
    project: &Project,
    steps: &[Vec<String>],
    staging: &Path,
    options: &Options,
    out: &Output,
) -> Result<(), Error> {
    if options.container {
        let image = match project.runtime {
            Runtime::Nodejs => NODE_BUILD_IMAGE,
            Runtime::Python => PYTHON_BUILD_IMAGE,
        };
        let script = steps.iter().map(|step| step.join(" ")).collect::<Vec<_>>().join(" && ");
        let mut command = in_container(staging, image)?;
        command.args(["sh", "-c", &script]);
        return run(command, &format!("installing the libraries in {image}"), DOCKER_MISSING, out);
    }
    for step in steps {
        let program = if step[0] == "python3" { local_python(options) } else { step[0].as_ref() };
        let mut command = Command::new(program);
        command.args(&step[1..]).current_dir(staging);
        let missing = match step[0].as_str() {
            "python3" => {
                "Python 3 isn't installed here, or isn't on the PATH: install it, with pip, or package with --container, which needs Docker"
            }
            _ => {
                "Node.js and npm aren't installed here, or aren't on the PATH: install them, or package with --container, which needs Docker"
            }
        };
        run(command, &format!("running {}", step.join(" ")), missing, out).map_err(|mut error| {
            if step[0] == "python3" && error.message.contains("No matching distribution") {
                error.message.push_str(
                    "\nHere pip takes wheels for Linux x86_64 alone: a library published as source alone needs --container",
                );
            }
            error
        })?;
    }
    Ok(())
}

/// A file's path with its folder's links resolved, whether or not the file is there yet.
fn resolved(file: &Path) -> Option<PathBuf> {
    let name = file.file_name()?;
    let folder = match file.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    };
    Some(std::fs::canonicalize(folder).ok()?.join(name))
}

/// The function in `root` as a package: copied, its libraries installed, zipped, within
/// Lambda's limits. Warns about what it left out that one may have meant to put in.
pub fn build(root: &Path, options: &Options, out: &Output) -> Result<Package, Error> {
    let project = Project::detect(root, options.runtime)?;
    if options.compile {
        check_compile(&project)?;
    }
    let rules = Ignore::of(root)?;
    let building = !options.no_build && project.libraries != Libraries::None;
    let native = cfg!(all(target_os = "linux", target_arch = "x86_64"));
    if building && !options.container && project.libraries == Libraries::Npm && !native {
        out.warn(&format!(
            "npm installs libraries for this machine, {}-{}: FF runs them on Linux x86_64, where a library with native code needs --container",
            std::env::consts::OS,
            std::env::consts::ARCH
        ));
    }

    let root =
        std::fs::canonicalize(root).map_err(|error| failed(format!("Couldn't read {}: {error}", root.display())))?;
    let staging = Staging::new()?;
    let mut left_out = LeftOut::default();
    let copy = Copy {
        root: &root,
        rules: Ignore::always(),
        skip_node_modules: building && project.libraries == Libraries::Npm,
        leave_out: options.leave_out.as_deref().and_then(resolved),
    };
    copy.copy(&root, &staging.0, &mut left_out)
        .map_err(|error| failed(format!("Couldn't copy {}: {error}", root.display())))?;
    if !left_out.env_files.is_empty() {
        out.warn(&format!(
            "not packaged: {}, which usually hold secrets: `ff secrets set` gives a function its secrets",
            left_out.env_files.join(", ")
        ));
    }

    if building {
        let requirements = staging.0.join("requirements.txt");
        if let Libraries::Pyproject(dependencies) = &project.libraries {
            std::fs::write(&requirements, dependencies.join("\n") + "\n")
                .map_err(|error| failed(format!("Couldn't write pyproject.toml's dependencies for pip: {error}")))?;
        }
        let build = Build {
            lockfile: root.join("package-lock.json").is_file() || root.join("npm-shrinkwrap.json").is_file(),
            build_script: package_json(&root).is_some_and(|package| package.pointer("/scripts/build").is_some()),
            compile: options.compile,
            container: options.container,
        };
        run_steps(&project, &project::build_steps(&project, build), &staging.0, options, out)?;
        if matches!(project.libraries, Libraries::Pyproject(_)) {
            // pip's list, which the folder hasn't: the package is its files and their libraries.
            let _ = std::fs::remove_file(&requirements);
        }
    }

    let bytecode = project.runtime == Runtime::Python && !options.no_build && !options.no_bytecode;
    if bytecode {
        compile_bytecode(&staging.0, options, out)?;
    }

    let mut entries = Vec::new();
    let kept = Kept { rules: &rules, typescript_compiled: options.compile, bytecode };
    collect(&staging.0, &staging.0, &kept, &mut entries, &mut left_out.links)
        .map_err(|error| failed(format!("Couldn't read the build's copy: {error}")))?;
    if !left_out.links.is_empty() {
        left_out.links.sort();
        out.warn(&format!(
            "not packaged: {} link(s) out of the package, to a folder or to nothing, such as {}",
            left_out.links.len(),
            left_out.links[0]
        ));
    }
    if entries.is_empty() {
        return Err(Error::usage(format!("{} has no file to package", root.display())));
    }
    let (mut unpacked, mut bytecode_bytes) = (0, 0);
    for entry in &entries {
        let bytes = std::fs::metadata(&entry.source).map(|metadata| metadata.len()).unwrap_or(0);
        unpacked += bytes;
        if entry.name.contains("__pycache__/") {
            bytecode_bytes += bytes;
        }
    }
    within_limits(entries.len(), unpacked)?;
    let mut files: Vec<String> = entries.iter().map(|entry| entry.name.clone()).collect();
    files.sort();
    let progress = Progress::start(out, &format!("zipping {} files", files.len()));
    let zip = zip::write(entries);
    progress.stop();
    let zip = zip.map_err(|error| failed(format!("Couldn't zip the package: {error}")))?;
    zip_within_limit(&zip)?;
    let code_sha256 = STANDARD.encode(ring::digest::digest(&ring::digest::SHA256, &zip));
    Ok(Package { zip, code_sha256, files, unpacked, bytecode: bytecode_bytes, runtime: project.runtime })
}

/// The bytecode of the copy's Python modules, after the install (bytecode.rs): in the runtime's
/// base with --container, else here when this machine's Python is the runtime's, else none, and
/// a line on stderr says why.
fn compile_bytecode(staging: &Path, options: &Options, out: &Output) -> Result<(), Error> {
    let doing = format!("compiling the Python modules for Python {}", bytecode::RUNTIME_PYTHON);
    if options.container {
        let mut command = in_container(staging, PYTHON_BUILD_IMAGE)?;
        command.arg("python3").args(bytecode::COMPILE);
        return bytecode::compile(command, &doing, DOCKER_MISSING, out);
    }
    let python = local_python(options);
    if let Some(why) = bytecode::not_compiled(bytecode::version(python, staging).as_deref()) {
        out.warn(&why);
        return Ok(());
    }
    let mut command = Command::new(python);
    command.args(bytecode::COMPILE).current_dir(staging);
    bytecode::compile(command, &doing, "python3 isn't on the PATH here", out)
}

/// A package's files and their size unpacked within what FF and AWS Lambda take.
fn within_limits(files: usize, unpacked: u64) -> Result<(), Error> {
    if files > MAX_FILES {
        return Err(Error::usage(format!("The package has {files} files: 20,000 at most, as FF takes one")));
    }
    if unpacked > MAX_UNPACKED_BYTES {
        return Err(Error::usage(format!(
            "The package is {unpacked} bytes unpacked: 250 MB (262,144,000 bytes) at most, as AWS Lambda takes one"
        )));
    }
    Ok(())
}

fn zip_within_limit(zip: &[u8]) -> Result<(), Error> {
    if zip.len() as u64 > MAX_ZIP_BYTES {
        return Err(Error::usage(format!(
            "The package's zip is {} bytes: 50 MB (52,428,800 bytes) at most, as AWS Lambda takes one uploaded directly",
            zip.len()
        )));
    }
    Ok(())
}

/// A zip made elsewhere, as it is, such as one a template's CodeUri names: its files read from it for the handler's
/// check, within the limits a package FF makes has.
pub fn from_zip(path: &Path, runtime: Runtime) -> Result<Package, Error> {
    let zip =
        std::fs::read(path).map_err(|error| Error::usage(format!("Couldn't read {}: {error}", path.display())))?;
    zip_within_limit(&zip)?;
    let listed = zip::files(&zip).map_err(|why| Error::usage(format!("Can't deploy {}: {why}", path.display())))?;
    if listed.is_empty() {
        return Err(Error::usage(format!("{} holds no file", path.display())));
    }
    let unpacked = listed.iter().map(|(_, size)| size).sum();
    within_limits(listed.len(), unpacked)?;
    let mut files: Vec<String> = listed.into_iter().map(|(name, _)| name).collect();
    files.sort();
    let code_sha256 = STANDARD.encode(ring::digest::digest(&ring::digest::SHA256, &zip));
    // Made elsewhere: ff compiled no bytecode of it.
    Ok(Package { zip, code_sha256, files, unpacked, bytecode: 0, runtime })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(files: &[(&str, &str)]) -> tempfile::TempDir {
        let dir = tempfile::TempDir::new().unwrap();
        for (name, text) in files {
            let path = dir.path().join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        dir
    }

    const AS_IT_IS: Options = Options {
        runtime: None,
        container: false,
        no_build: true,
        compile: false,
        no_bytecode: false,
        python: None,
        leave_out: None,
    };

    #[test]
    fn packages_a_folder_the_same_twice_leaving_out_secrets_version_control_and_what_ffignore_names() {
        let packaged = [
            ("index.js", "exports.handler = async () => require('./lib/greet')('FF');\n"),
            ("lib/greet.js", "module.exports = (name) => `Hello ${name}`;\n"),
            ("node_modules/ms/index.js", "module.exports = () => 1;\n"),
            ("package.json", "{}"),
        ];
        let left_out = [
            (".env", "DB_PASSWORD=hunter2\n"),
            (".git/HEAD", "ref: refs/heads/main\n"),
            ("test/greet.test.js", "test()\n"),
            (".ffignore", "test/\n"),
            (".ff/orders.zip", "PK"),
        ];
        let dir = folder(&[&packaged[..], &left_out[..]].concat());

        let first = build(dir.path(), &AS_IT_IS, &Output::quiet()).unwrap();
        let again = build(dir.path(), &AS_IT_IS, &Output::quiet()).unwrap();

        assert_eq!(first.files, packaged.map(|(name, _)| name));
        assert_eq!(first.unpacked, packaged.iter().map(|(_, text)| text.len() as u64).sum::<u64>());
        assert_eq!(first.runtime, Runtime::Nodejs);
        assert_eq!(first.zip, again.zip);
        assert_eq!(first.code_sha256, STANDARD.encode(ring::digest::digest(&ring::digest::SHA256, &first.zip)));
    }

    #[test]
    fn leaves_out_the_zip_being_written_into_the_folder() {
        let dir = folder(&[("index.js", "exports.handler = 1;\n"), ("orders.zip", "PK")]);
        let options = Options { leave_out: Some(dir.path().join("orders.zip")), ..AS_IT_IS };

        assert_eq!(build(dir.path(), &options, &Output::quiet()).unwrap().files, ["index.js"]);
        assert_eq!(build(dir.path(), &AS_IT_IS, &Output::quiet()).unwrap().files, ["index.js", "orders.zip"]);
    }

    /// A link at `at` to `target`, a folder's or a file's, which Windows tells apart.
    #[cfg(unix)]
    fn link(target: &Path, at: &Path, _folder: bool) {
        std::os::unix::fs::symlink(target, at).unwrap();
    }

    #[cfg(windows)]
    fn link(target: &Path, at: &Path, folder: bool) {
        let made = if folder {
            std::os::windows::fs::symlink_dir(target, at)
        } else {
            std::os::windows::fs::symlink_file(target, at)
        };
        made.expect("Windows lets an administrator make a link, or anyone in its Developer Mode");
    }

    /// The same on Windows, whose links Rust reads as Unix's.
    #[test]
    fn follows_links_to_files_inside_the_package_and_leaves_out_the_others() {
        let dir = folder(&[("index.js", "exports.handler = 1;\n"), ("lib/real.js", "x\n")]);
        let outside = tempfile::TempDir::new().unwrap();
        std::fs::write(outside.path().join("secret"), "hunter2").unwrap();
        link(&Path::new("lib").join("real.js"), &dir.path().join("alias.js"), false);
        link(&outside.path().join("secret"), &dir.path().join("leak"), false);
        link(Path::new("lib"), &dir.path().join("lib-again"), true);
        link(Path::new("gone.js"), &dir.path().join("broken.js"), false);

        let package = build(dir.path(), &AS_IT_IS, &Output::quiet()).unwrap();

        assert_eq!(package.files, ["alias.js", "index.js", "lib/real.js"]);
    }

    /// On Unix by its mode; on Windows, which has none, by its `#!`.
    #[test]
    fn keeps_what_runs_runnable() {
        let dir = folder(&[("index.js", "exports.handler = 1;\n"), ("bin/tool", "#!/bin/sh\n")]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(dir.path().join("bin/tool"), std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let package = build(dir.path(), &AS_IT_IS, &Output::quiet()).unwrap();

        // The central directory's external attributes for bin/tool, its first entry: 0o100755 << 16.
        let directory = package.zip.windows(4).position(|window| window == [0x50, 0x4b, 0x01, 0x02]).unwrap();
        let attributes = u32::from_le_bytes(package.zip[directory + 38..directory + 42].try_into().unwrap());
        assert_eq!(attributes >> 16, 0o100755);
    }

    #[test]
    fn a_program_is_known_by_how_it_starts_where_the_system_keeps_no_mode() {
        assert!(starts_a_program(b"#!/bin/sh\n") && starts_a_program(b"\x7fELF\x02\x01"));
        assert!(!starts_a_program(b"exports.handler = 1;\n") && !starts_a_program(b"#") && !starts_a_program(b""));
    }

    #[test]
    fn ffignore_leaves_files_out_of_the_package_not_out_of_the_build() {
        let dir =
            folder(&[("index.js", "exports.handler = 1;\n"), ("src/app.ts", "export {}\n"), (".ffignore", "src/\n")]);
        let staging = Staging::new().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let copy = Copy { root: &root, rules: Ignore::always(), skip_node_modules: false, leave_out: None };

        copy.copy(&root, &staging.0, &mut LeftOut::default()).unwrap();

        assert!(staging.0.join("src/app.ts").is_file(), "the build reads it");
        assert_eq!(build(dir.path(), &AS_IT_IS, &Output::quiet()).unwrap().files, ["index.js"]);
    }

    #[test]
    fn compiles_only_a_project_with_its_own_typescript_and_tsconfig() {
        let refusal = |files: &[(&str, &str)]| {
            let dir = folder(files);
            let options = Options { compile: true, no_build: false, ..AS_IT_IS };
            build(dir.path(), &options, &Output::quiet()).map(|_| ()).unwrap_err().message
        };
        let no_typescript = "--compile runs the project's own TypeScript compiler: add typescript to its package.json's devDependencies";

        assert_eq!(refusal(&[("app.py", "")]), "--compile is for TypeScript, which runs on Node.js");
        assert_eq!(refusal(&[("index.ts", "")]), no_typescript);
        assert_eq!(refusal(&[("index.ts", ""), ("package.json", r#"{"devDependencies": {}}"#)]), no_typescript);
        let no_tsconfig =
            refusal(&[("index.ts", ""), ("package.json", r#"{"devDependencies": {"typescript": "6.0.3"}}"#)]);
        assert!(
            no_tsconfig.starts_with("--compile runs tsc on the project's tsconfig.json, which ")
                && no_tsconfig.ends_with(" hasn't"),
            "{no_tsconfig}"
        );
    }

    #[test]
    fn says_again_which_install_scripts_npm_didnt_run() {
        let npm = "npm warn deprecated inflight@1.0.6: This module is not supported\n\
            npm warn install-scripts 2 packages have install scripts not yet covered by allowScripts:\n\
            npm warn install-scripts   bcrypt@6.0.0 (install: node-gyp-build)\n\
            npm warn install-scripts   esbuild@0.25.0 (postinstall: node install.js)\n\
            npm warn install-scripts\n\
            npm warn install-scripts Run `npm install-scripts ls` to review, or `npm install-scripts approve <pkg>` to allow.\n";

        assert_eq!(
            skipped_scripts(npm).unwrap(),
            "npm didn't run the install scripts of bcrypt@6.0.0 (install: node-gyp-build), esbuild@0.25.0 (postinstall: node install.js), which the folder's package.json doesn't allow (allowScripts): a library that builds itself when installed may not work; `npm install-scripts approve <package>` in the folder allows one"
        );
        assert_eq!(skipped_scripts("npm warn deprecated inflight@1.0.6\nadded 3 packages in 229ms\n"), None);
        // Said another way by another npm: its lines as they are.
        assert_eq!(
            skipped_scripts("npm warn install-scripts some scripts were skipped\n").unwrap(),
            "npm: some scripts were skipped"
        );
    }

    /// A stand-in for this machine's Python, a shell script answering its version, `3.13` or another, and making
    /// a `.pyc` beside each module as compileall does, its bytes the module's name: the build runs it as it runs
    /// python3. With `fails`, it names that module as one compileall couldn't compile, and exits 1, as compileall does.
    #[cfg(unix)]
    fn python(dir: &Path, version: &str, fails: Option<&str>) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let failure =
            fails.map_or(String::new(), |module| format!("echo \"*** Error compiling './{module}'...\"; exit 1"));
        let script = format!(
            "#!/bin/sh\n\
             [ \"$3\" = compileall ] || {{ echo {version}; exit 0; }}\n\
             find . -name '*.py' | sort | while read -r module; do\n\
               cache=\"$(dirname \"$module\")/__pycache__\"; mkdir -p \"$cache\"\n\
               printf %s \"$module\" > \"$cache/$(basename \"$module\" .py).cpython-313.pyc\"\n\
             done\n\
             {failure}\n"
        );
        let path = dir.join(format!("python-{version}"));
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(unix)]
    #[test]
    fn compiles_a_python_packages_bytecode_when_the_builds_python_is_the_runtimes_and_says_so_when_it_isnt() {
        let dir = folder(&[
            ("handler.py", "from lib import util\ndef handler(event, context):\n    return util.greet()\n"),
            ("lib/util.py", "def greet():\n    return 'Hello'\n"),
            // The folder's own, from another Python: left out, as before.
            ("lib/__pycache__/util.cpython-312.pyc", "stale"),
        ]);
        let tools = tempfile::TempDir::new().unwrap();
        let built = |python: &Path, no_bytecode: bool| {
            let options = Options { no_build: false, no_bytecode, python: Some(python.to_owned()), ..AS_IT_IS };
            let (out, buffer) = Output::buffered();
            let package = build(dir.path(), &options, &out).unwrap();
            (package, buffer.warnings())
        };
        let runtimes = python(tools.path(), "3.13", None);

        let (compiled, said) = built(&runtimes, false);
        let (again, _) = built(&runtimes, false);
        let (other, other_said) = built(&python(tools.path(), "3.12", None), false);
        let (left_out, left_out_said) = built(&runtimes, true);

        assert_eq!(
            compiled.files,
            [
                "__pycache__/handler.cpython-313.pyc",
                "handler.py",
                "lib/__pycache__/util.cpython-313.pyc",
                "lib/util.py"
            ]
        );
        assert_eq!(compiled.bytecode, ("./handler.py".len() + "./lib/util.py".len()) as u64);
        assert!(said.is_empty(), "{said:?}");
        assert_eq!(compiled.zip, again.zip);
        assert_eq!(
            [other.files.clone(), left_out.files.clone()],
            [["handler.py", "lib/util.py"], ["handler.py", "lib/util.py"]]
        );
        assert_eq!([other.bytecode, left_out.bytecode], [0, 0]);
        assert_eq!(other_said.len(), 1);
        assert!(
            other_said[0].starts_with("no bytecode in the package: this machine's Python is 3.12"),
            "{other_said:?}"
        );
        assert!(left_out_said.is_empty(), "{left_out_said:?}");
    }

    #[cfg(unix)]
    #[test]
    fn leaves_a_module_that_doesnt_compile_to_python_saying_so_and_compiles_nothing_for_nodejs_or_a_folder_as_it_is() {
        let dir =
            folder(&[("handler.py", "def handler(event, context):\n    return 1\n"), ("bad.py", "def broken(:\n")]);
        let tools = tempfile::TempDir::new().unwrap();
        let (out, buffer) = Output::buffered();
        let options =
            Options { no_build: false, python: Some(python(tools.path(), "3.13", Some("bad.py"))), ..AS_IT_IS };

        let package = build(dir.path(), &options, &out).unwrap();

        assert!(package.files.contains(&"__pycache__/handler.cpython-313.pyc".to_owned()), "{:?}", package.files);
        assert_eq!(
            buffer.warnings(),
            [
                "no bytecode of bad.py, which didn't compile: Python compiles it as the function starts, and reports its error"
            ]
        );

        let runtimes = python(tools.path(), "3.13", None);
        let node = folder(&[("index.js", "exports.handler = async () => 1;\n"), ("tool.py", "print(1)\n")]);
        let as_node =
            Options { runtime: Some(Runtime::Nodejs), no_build: false, python: Some(runtimes.clone()), ..AS_IT_IS };
        assert_eq!(build(node.path(), &as_node, &Output::quiet()).unwrap().files, ["index.js", "tool.py"]);
        let as_it_is = Options { python: Some(runtimes), ..AS_IT_IS };
        assert_eq!(build(dir.path(), &as_it_is, &Output::quiet()).unwrap().files, ["bad.py", "handler.py"]);
    }

    #[test]
    fn says_so_when_there_is_nothing_to_package() {
        let dir = folder(&[(".env", "A=1\n")]);

        let error = build(dir.path(), &Options { runtime: Some(Runtime::Nodejs), ..AS_IT_IS }, &Output::quiet())
            .map(|_| ())
            .unwrap_err();
        assert!(error.message.ends_with("has no file to package"), "{}", error.message);
    }

    #[test]
    fn takes_a_zip_made_elsewhere_as_it_is_its_files_read_from_it() {
        let dir = folder(&[("app.py", "def handler(event, context):\n    return 1\n"), ("lib/util.py", "X = 1\n")]);
        let built = build(dir.path(), &AS_IT_IS, &Output::quiet()).unwrap();
        let zip = dir.path().join("app.zip");
        std::fs::write(&zip, &built.zip).unwrap();

        let taken = from_zip(&zip, Runtime::Python).unwrap();

        assert_eq!(
            (taken.files, taken.unpacked, taken.code_sha256, taken.zip),
            (built.files, built.unpacked, built.code_sha256, built.zip)
        );
        std::fs::write(&zip, "not a zip").unwrap();
        assert_eq!(
            from_zip(&zip, Runtime::Python).map(|_| ()).unwrap_err().message,
            format!("Can't deploy {}: it is too short to be a zip", zip.display())
        );
    }
}
