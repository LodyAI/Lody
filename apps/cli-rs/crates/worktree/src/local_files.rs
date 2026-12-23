//! A conversation's own gitignored files (`.env`, attachments) while the worktree around them is
//! rebuilt. Same places and rules as `worktree-local-files.ts`, so either engine can finish what
//! the other started (`specs/session-worktree-lifecycle.md`):
//!
//! - `<repo>/reclaimed/<session>` holds the files owed to a worktree. It appears by one rename, so
//!   it is complete or absent.
//! - `<repo>/artifact-cleaned/<session>` marks a worktree whose build output was removed.
//! - Putting files back drops nothing: the version that loses goes to `.replaced-<ms>`.

use lody_ports::{PortError, PortErrorKind, PortResult};
use lody_telemetry::ResultObserveExt as _;
use std::collections::{BTreeSet, HashSet};
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::UNIX_EPOCH;

/// Local files held for one worktree may total at most this.
const LOCAL_FILES_BYTES_LIMIT: u64 = 20 * 1024 * 1024;
const SQLITE_SIDECAR_SUFFIXES: [&str; 3] = ["-wal", "-shm", "-journal"];

/// Build output that setup recreates (`DEFAULT_ARTIFACT_DIR_NAMES`).
const ARTIFACT_DIR_NAMES: &[&str] = &[
    "target",
    "dist",
    "build",
    "out",
    "obj",
    "Debug",
    "Release",
    "node_modules",
    "bower_components",
    "elm-stuff",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".astro",
    "storybook-static",
    "_site",
    ".turbo",
    ".parcel-cache",
    ".vite",
    ".angular",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".tox",
    ".nox",
    ".venv",
    "venv",
    "htmlcov",
    ".pyre",
    ".pytype",
    "dist-newstyle",
    ".stack-work",
    "CMakeFiles",
    "cmake-build-debug",
    "cmake-build-release",
    "cmake-build-relwithdebinfo",
    "cmake-build-minsizerel",
    "Pods",
    "Carthage",
    ".build",
    "DerivedData",
    ".dart_tool",
    "coverage",
];

fn failed(context: &str, err: impl std::fmt::Display) -> PortError {
    PortError::new(PortErrorKind::Unavailable, format!("{context}: {err}"))
}

fn beside(worktree: &Path, folder: &str) -> PortResult<PathBuf> {
    let (Some(repo), Some(session)) = (
        worktree.parent().and_then(Path::parent),
        worktree.file_name(),
    ) else {
        return Err(failed("Invalid worktree path", worktree.display()));
    };
    Ok(repo.join(folder).join(session))
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = OsString::from(path);
    name.push(suffix);
    name.into()
}

fn exists(path: &Path) -> bool {
    path.symlink_metadata().is_ok()
}

/// Setup must run before the next turn: build output was removed, or files are owed.
pub(crate) fn needs_setup_rerun(worktree: &Path) -> bool {
    ["artifact-cleaned", "reclaimed"]
        .iter()
        .any(|folder| beside(worktree, folder).is_ok_and(|path| exists(&path)))
}

/// Holds the conversation's files and takes symbolic links out, so the setup script can neither
/// replace the files for good nor write through a link. False when nothing is to be done.
pub(crate) fn begin_setup_rerun(worktree: &Path) -> PortResult<bool> {
    if !needs_setup_rerun(worktree) {
        return Ok(false);
    }
    let held = beside(worktree, "reclaimed")?;
    // Owed by a reclaim or an interrupted run; an edit made since then is set aside.
    let resumed = exists(&held);
    if resumed {
        put_back(worktree, &held)?;
    }
    let files = list_local_files(worktree, true)?.paths;
    if resumed {
        // Files created since that run count too, such as a `.env` the user filled in.
        for file in &files {
            let copy = held.join(file);
            if !exists(&copy) {
                place(
                    &worktree.join(file),
                    &copy,
                    &with_suffix(&held, ".incoming"),
                )?;
            }
        }
    } else {
        hold_files(worktree, &files)?;
    }
    for file in files {
        let path = worktree.join(file);
        if path.is_symlink() {
            fs::remove_file(&path)
                .map_err(|err| failed("Could not take a link out of the worktree", err))?;
        }
    }
    Ok(true)
}

/// Puts the held files back after the script; only a successful one settles the rerun.
pub(crate) fn finish_setup_rerun(worktree: &Path, succeeded: bool) -> PortResult<()> {
    let held = beside(worktree, "reclaimed")?;
    put_back(worktree, &held)?;
    fs::remove_dir_all(&held).map_err(|err| failed("Could not clear restored files", err))?;
    if succeeded {
        fs::remove_file(beside(worktree, "artifact-cleaned")?)
            .log_trace_if_err("worktree.clear_artifact_marker");
    }
    Ok(())
}

pub(crate) struct LocalFiles {
    /// Files and symlinks, relative to the worktree.
    pub paths: Vec<PathBuf>,
    /// Why other local content is not in `paths`.
    pub left_out: BTreeSet<&'static str>,
}

/// Lists the gitignored files of a worktree and its submodules. Nothing is written.
pub(crate) fn list_local_files(worktree: &Path, skip_artifacts: bool) -> PortResult<LocalFiles> {
    let mut files = LocalFiles {
        paths: Vec::new(),
        left_out: BTreeSet::new(),
    };
    let mut bytes = 0;
    for checkout in list_checkouts(worktree)? {
        let ignored = read_git(
            &worktree.join(&checkout),
            &[
                "ls-files",
                "-z",
                "--others",
                "--ignored",
                "--exclude-standard",
                "--directory",
            ],
        )?;
        for listed in split_nul(&ignored) {
            let relative: PathBuf = checkout.join(listed).components().collect();
            visit_local(worktree, relative, skip_artifacts, &mut bytes, &mut files)
                .map_err(|err| failed("Could not list the worktree's local files", err))?;
        }
    }
    Ok(files)
}

fn visit_local(
    worktree: &Path,
    relative: PathBuf,
    skip_artifacts: bool,
    bytes: &mut u64,
    files: &mut LocalFiles,
) -> io::Result<()> {
    let absolute = worktree.join(&relative);
    let stat = absolute.symlink_metadata()?;
    if stat.is_dir() {
        let artifact = relative
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| ARTIFACT_DIR_NAMES.contains(&name));
        if skip_artifacts && artifact {
            return Ok(());
        }
        let names = fs::read_dir(&absolute)?
            .map(|entry| entry.map(|entry| entry.file_name()))
            .collect::<io::Result<Vec<_>>>()?;
        if names.iter().any(|name| name == ".git") {
            files.left_out.insert("nested-repository");
            return Ok(());
        }
        for name in names {
            visit_local(worktree, relative.join(name), skip_artifacts, bytes, files)?;
        }
    } else if stat.is_file() || stat.is_symlink() {
        if is_database_in_use(&absolute) {
            files.left_out.insert("database-in-use");
        } else if *bytes + stat.len() > LOCAL_FILES_BYTES_LIMIT {
            files.left_out.insert("over-limit");
        } else {
            *bytes += stat.len();
            files.paths.push(relative);
        }
    }
    Ok(())
}

/// The worktree itself (empty path) and its initialized submodules, nested ones included.
fn list_checkouts(worktree: &Path) -> PortResult<Vec<PathBuf>> {
    let mut checkouts = vec![PathBuf::new()];
    let mut next = 0;
    while next < checkouts.len() {
        let checkout = checkouts[next].clone();
        next += 1;
        let staged = read_git(&worktree.join(&checkout), &["ls-files", "-z", "--stage"])?;
        for line in staged.split(|byte| *byte == 0) {
            let Some(tab) = line.iter().position(|byte| *byte == b'\t') else {
                continue;
            };
            if line.starts_with(b"160000 ") {
                let submodule = checkout.join(path_from(&line[tab + 1..]));
                if worktree.join(&submodule).join(".git").is_file() {
                    checkouts.push(submodule);
                }
            }
        }
    }
    Ok(checkouts)
}

/// Copies `files` aside; from then on they are owed to the worktree.
pub(crate) fn hold_files(worktree: &Path, files: &[PathBuf]) -> PortResult<()> {
    let held = beside(worktree, "reclaimed")?;
    let staging = with_suffix(&held, ".staging");
    let copied = (|| {
        remove_any(&staging)?;
        fs::create_dir_all(&staging)?;
        for file in files {
            copy_tree(&worktree.join(file), &staging.join(file))?;
        }
        fs::rename(&staging, &held)
    })();
    copied.map_err(|err| {
        remove_any(&staging).log_debug_if_err("worktree.remove_staging");
        failed("Could not set the worktree's local files aside", err)
    })
}

/// Merges the held copy into the worktree. The held version wins, except over a path the checkout
/// itself now occupies or a database in use.
fn put_back(worktree: &Path, held: &Path) -> PortResult<()> {
    let tracked: HashSet<PathBuf> = split_nul(&read_git(worktree, &["ls-files", "-z"])?).collect();
    let mut stamp = UNIX_EPOCH
        .elapsed()
        .map_or(0, |elapsed| elapsed.as_millis());
    while exists(&with_suffix(held, &format!(".replaced-{stamp}"))) {
        stamp += 1;
    }
    let merge = Merge {
        worktree,
        held,
        tracked,
        replaced: with_suffix(held, &format!(".replaced-{stamp}")),
        incoming: with_suffix(held, ".incoming"),
    };
    for_each_name(held, |name| merge.visit(PathBuf::from(name)))
        .map_err(|err| failed("Could not restore the worktree's local files", err))
}

struct Merge<'a> {
    worktree: &'a Path,
    held: &'a Path,
    tracked: HashSet<PathBuf>,
    replaced: PathBuf,
    incoming: PathBuf,
}

impl Merge<'_> {
    fn visit(&self, relative: PathBuf) -> io::Result<()> {
        let source = self.held.join(&relative);
        let target = self.worktree.join(&relative);
        let Ok(current) = target.symlink_metadata() else {
            return place_io(&source, &target, &self.incoming);
        };
        if source.symlink_metadata()?.is_dir() && current.is_dir() {
            return for_each_name(&source, |name| self.visit(relative.join(name)));
        }
        if is_same_file(&source, &target)? {
            return Ok(());
        }
        let set_aside = self.replaced.join(&relative);
        if current.is_dir() || self.tracked.contains(&relative) || is_database_in_use(&target) {
            return copy_tree(&source, &set_aside);
        }
        create_parent(&set_aside)?;
        fs::rename(&target, &set_aside)?;
        place_io(&source, &target, &self.incoming)
    }
}

fn for_each_name(dir: &Path, mut run: impl FnMut(OsString) -> io::Result<()>) -> io::Result<()> {
    for entry in fs::read_dir(dir)? {
        run(entry?.file_name())?;
    }
    Ok(())
}

fn place(source: &Path, target: &Path, incoming: &Path) -> PortResult<()> {
    place_io(source, target, incoming).map_err(|err| failed("Could not copy a local file", err))
}

/// Copies by way of `incoming` and a rename, so a failure never leaves a partial target.
fn place_io(source: &Path, target: &Path, incoming: &Path) -> io::Result<()> {
    remove_any(incoming)?;
    copy_tree(source, incoming)?;
    create_parent(target)?;
    fs::rename(incoming, target)
}

fn create_parent(path: &Path) -> io::Result<()> {
    path.parent().map_or(Ok(()), fs::create_dir_all)
}

fn copy_tree(source: &Path, target: &Path) -> io::Result<()> {
    create_parent(target)?;
    let stat = source.symlink_metadata()?;
    if stat.is_dir() {
        fs::create_dir_all(target)?;
        return for_each_name(source, |name| {
            copy_tree(&source.join(&name), &target.join(&name))
        });
    }
    if !stat.is_symlink() {
        return fs::copy(source, target).map(|_| ());
    }
    let link = fs::read_link(source)?;
    #[cfg(unix)]
    return std::os::unix::fs::symlink(link, target);
    #[cfg(windows)]
    return if source.is_dir() {
        std::os::windows::fs::symlink_dir(link, target)
    } else {
        std::os::windows::fs::symlink_file(link, target)
    };
}

fn remove_any(path: &Path) -> io::Result<()> {
    match path.symlink_metadata() {
        Ok(stat) if stat.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

fn is_same_file(a: &Path, b: &Path) -> io::Result<bool> {
    let (first, second) = (a.symlink_metadata()?, b.symlink_metadata()?);
    if first.is_symlink() && second.is_symlink() {
        return Ok(fs::read_link(a)? == fs::read_link(b)?);
    }
    Ok(first.is_file()
        && second.is_file()
        && first.len() == second.len()
        && fs::read(a)? == fs::read(b)?)
}

/// SQLite keeps these beside a database that is open; copying or replacing it then loses writes.
fn is_database_in_use(file: &Path) -> bool {
    let name = file.to_string_lossy();
    SQLITE_SIDECAR_SUFFIXES
        .iter()
        .any(|suffix| name.ends_with(suffix) || exists(&with_suffix(file, suffix)))
}

pub(crate) fn read_git(dir: &Path, args: &[&str]) -> PortResult<Vec<u8>> {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .output()
        .map_err(|err| failed("git could not start", err))?;
    if out.status.success() {
        return Ok(out.stdout);
    }
    Err(failed(
        &format!("git {} failed", args.join(" ")),
        String::from_utf8_lossy(&out.stderr).trim(),
    ))
}

fn split_nul(output: &[u8]) -> impl Iterator<Item = PathBuf> + '_ {
    output
        .split(|byte| *byte == 0)
        .filter(|name| !name.is_empty())
        .map(path_from)
}

#[cfg(unix)]
fn path_from(bytes: &[u8]) -> PathBuf {
    use std::os::unix::ffi::OsStrExt as _;
    std::ffi::OsStr::from_bytes(bytes).into()
}

#[cfg(not(unix))]
fn path_from(bytes: &[u8]) -> PathBuf {
    String::from_utf8_lossy(bytes).into_owned().into()
}
