//! Controlled local Git repository read and safe write operations (`nextRepository`).
//!
//! Every operation binds strictly to a verified local session's registered project
//! through the daemon's `ListWorkspaceProjects`, strips all absolute disk paths and
//! remote credentials from responses, bounds runtime/output/pagination for huge repos,
//! and forbids force/destructive flags or arbitrary command passthrough.

use super::{Host, port, wire};
use lody_app::{AppCommand, AppQuery, AppResponse};
use lody_app_protocol::next::{Error, SessionId};
use lody_ports::{BranchListQuery, DirectCheckoutTarget, GitBranchName, LocalProjectId};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use std::future::Future;
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

const GIT_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_STATUS_BYTES: usize = 256 * 1024;
const MAX_STATUS_SCAN: usize = 2_000;
const MAX_WORKTREES_BYTES: usize = 128 * 1024;
const MAX_WORKTREES_SCAN: usize = 200;
const MAX_LOG_BYTES: usize = 128 * 1024;
const MAX_SMALL_BYTES: usize = 16 * 1024;
const MAX_STDERR_BYTES: usize = 4 * 1024;
const MAX_COMMIT_OFFSET: usize = 10_000;
const MAX_PATHS_PER_WRITE: usize = 50;
const MAX_PATH_BYTES: usize = 512;
const MAX_REF_BYTES: usize = 256;
const MAX_QUERY_BYTES: usize = 128;
const MAX_COMMIT_MSG_BYTES: usize = 4_096;
const MAX_SUBJECT_BYTES: usize = 256;
const MAX_AUTHOR_BYTES: usize = 128;
const MAX_LABEL_BYTES: usize = 256;

const DEFAULT_STATUS_LIMIT: usize = 50;
const MAX_STATUS_LIMIT: usize = 100;
const DEFAULT_BRANCH_LIMIT: usize = 30;
const MAX_BRANCH_LIMIT: usize = 100;
const DEFAULT_COMMIT_LIMIT: usize = 20;
const MAX_COMMIT_LIMIT: usize = 50;
const DEFAULT_WORKTREE_LIMIT: usize = 20;
const MAX_WORKTREE_LIMIT: usize = 50;

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum RepoRequest {
    #[serde(rename_all = "camelCase")]
    Summary { session_id: SessionId },
    #[serde(rename_all = "camelCase")]
    Status {
        session_id: SessionId,
        #[serde(default)]
        cursor: Option<String>,
        #[serde(default)]
        limit: Option<usize>,
    },
    #[serde(rename_all = "camelCase")]
    Branches {
        session_id: SessionId,
        #[serde(default)]
        query: Option<String>,
        #[serde(default)]
        cursor: Option<String>,
        #[serde(default)]
        limit: Option<usize>,
    },
    #[serde(rename_all = "camelCase")]
    Commits {
        session_id: SessionId,
        #[serde(rename = "ref", default)]
        git_ref: Option<String>,
        #[serde(default)]
        cursor: Option<String>,
        #[serde(default)]
        limit: Option<usize>,
    },
    #[serde(rename_all = "camelCase")]
    Worktrees {
        session_id: SessionId,
        #[serde(default)]
        cursor: Option<String>,
        #[serde(default)]
        limit: Option<usize>,
    },
    /// Read-only worktree query scoped to a registered project inside the
    /// caller's authorized workspace (no session required, no raw paths accepted).
    #[serde(rename_all = "camelCase")]
    ProjectWorktrees {
        project_id: String,
        #[serde(default)]
        cursor: Option<String>,
        #[serde(default)]
        limit: Option<usize>,
    },
    #[serde(rename_all = "camelCase")]
    CheckoutBranch {
        session_id: SessionId,
        branch: String,
        #[serde(default)]
        expected_head: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    CreateBranch {
        session_id: SessionId,
        name: String,
        #[serde(default)]
        base: Option<String>,
        #[serde(default)]
        expected_head: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Stage {
        session_id: SessionId,
        paths: Vec<String>,
        #[serde(default)]
        expected_head: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Unstage {
        session_id: SessionId,
        paths: Vec<String>,
        #[serde(default)]
        expected_head: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Commit {
        session_id: SessionId,
        message: String,
        // Explicit null means that the caller observed an unborn branch.
        #[serde(deserialize_with = "Option::deserialize")]
        expected_head: Option<String>,
    },
}

impl RepoRequest {
    fn session_id(&self) -> Option<&SessionId> {
        match self {
            Self::Summary { session_id }
            | Self::Status { session_id, .. }
            | Self::Branches { session_id, .. }
            | Self::Commits { session_id, .. }
            | Self::Worktrees { session_id, .. }
            | Self::CheckoutBranch { session_id, .. }
            | Self::CreateBranch { session_id, .. }
            | Self::Stage { session_id, .. }
            | Self::Unstage { session_id, .. }
            | Self::Commit { session_id, .. } => Some(session_id),
            Self::ProjectWorktrees { .. } => None,
        }
    }

    fn is_write(&self) -> bool {
        matches!(
            self,
            Self::CheckoutBranch { .. }
                | Self::CreateBranch { .. }
                | Self::Stage { .. }
                | Self::Unstage { .. }
                | Self::Commit { .. }
        )
    }

    /// Rejects all out-of-range, malformed, or unsafe fields before any host or git IO.
    fn validate(&self) -> Result<(), Error> {
        if let Some(session_id) = self.session_id() {
            validate_opaque_id(&session_id.0)?;
        }
        match self {
            Self::Summary { .. } => Ok(()),
            Self::Status { cursor, limit, .. } => {
                parse_cursor(cursor.as_deref(), MAX_STATUS_SCAN)?;
                bounded_limit(*limit, DEFAULT_STATUS_LIMIT, MAX_STATUS_LIMIT)?;
                Ok(())
            }
            Self::Branches {
                query,
                cursor,
                limit,
                ..
            } => {
                bounded_limit(*limit, DEFAULT_BRANCH_LIMIT, MAX_BRANCH_LIMIT)?;
                if query
                    .as_deref()
                    .is_some_and(|q| q.len() > MAX_QUERY_BYTES || has_ctl_chars(q))
                {
                    return Err(Error::InvalidRequest);
                }
                parse_cursor(cursor.as_deref(), MAX_COMMIT_OFFSET)?;
                Ok(())
            }
            Self::Commits {
                git_ref,
                cursor,
                limit,
                ..
            } => {
                parse_cursor(cursor.as_deref(), MAX_COMMIT_OFFSET)?;
                bounded_limit(*limit, DEFAULT_COMMIT_LIMIT, MAX_COMMIT_LIMIT)?;
                if let Some(raw) = git_ref.as_deref() {
                    validate_ref_name(raw)?;
                }
                Ok(())
            }
            Self::Worktrees { cursor, limit, .. } => {
                parse_cursor(cursor.as_deref(), MAX_WORKTREES_SCAN)?;
                bounded_limit(*limit, DEFAULT_WORKTREE_LIMIT, MAX_WORKTREE_LIMIT)?;
                Ok(())
            }
            Self::ProjectWorktrees {
                project_id,
                cursor,
                limit,
            } => {
                validate_opaque_id(project_id)?;
                parse_cursor(cursor.as_deref(), MAX_WORKTREES_SCAN)?;
                bounded_limit(*limit, DEFAULT_WORKTREE_LIMIT, MAX_WORKTREE_LIMIT)?;
                Ok(())
            }
            Self::CheckoutBranch {
                branch,
                expected_head,
                ..
            } => {
                validate_ref_name(branch)?;
                if let Some(exp) = expected_head.as_deref() {
                    validate_oid(exp)?;
                }
                Ok(())
            }
            Self::CreateBranch {
                name,
                base,
                expected_head,
                ..
            } => {
                GitBranchName::parse(name).map_err(|_| Error::InvalidRequest)?;
                if let Some(b) = base.as_deref()
                    && !b.trim().is_empty()
                {
                    validate_ref_name(b)?;
                }
                if let Some(exp) = expected_head.as_deref() {
                    validate_oid(exp)?;
                }
                Ok(())
            }
            Self::Stage {
                paths,
                expected_head,
                ..
            }
            | Self::Unstage {
                paths,
                expected_head,
                ..
            } => {
                validate_repo_paths(paths)?;
                if let Some(exp) = expected_head.as_deref() {
                    validate_oid(exp)?;
                }
                Ok(())
            }
            Self::Commit {
                message,
                expected_head,
                ..
            } => {
                validate_commit_message(message)?;
                if let Some(exp) = expected_head.as_deref() {
                    validate_oid(exp)?;
                }
                Ok(())
            }
        }
    }
}

fn parse_request(data: Value) -> Result<RepoRequest, Error> {
    let req: RepoRequest = super::parse(data)?;
    req.validate()?;
    Ok(req)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StatusEntry {
    path: String,
    orig_path: Option<String>,
    index_status: String,
    worktree_status: String,
    kind: &'static str,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct ParsedStatus {
    branch: Option<String>,
    head: Option<String>,
    detached: bool,
    ahead: u64,
    behind: u64,
    staged_count: usize,
    unstaged_count: usize,
    untracked_count: usize,
    conflict_count: usize,
    entries: Vec<StatusEntry>,
    truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct WorktreeItem {
    worktree_id: String,
    label: String,
    branch: Option<String>,
    head: Option<String>,
    status: &'static str,
    detached: bool,
    bare: bool,
    locked: bool,
    prunable: bool,
    is_main: bool,
    is_current: bool,
}

#[derive(Debug, Default)]
struct GitOutput {
    code: i32,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    truncated: bool,
}

#[derive(Debug, Clone, Copy)]
struct GitInvocation<'a> {
    args: &'a [&'a str],
    read_only: bool,
    stdin_bytes: Option<&'a [u8]>,
    max_stdout: usize,
}

type GitFuture<'a> = Pin<Box<dyn Future<Output = Result<GitOutput, Error>> + Send + 'a>>;

/// Narrow injectable boundary around git subprocess execution so callers and
/// tests can verify preconditions, pathspec arguments, budgets, and error recovery
/// without coupling business logic to `tokio::process::Command`.
trait GitRunner: Sync {
    fn run<'a>(&'a self, root: &'a Path, req: GitInvocation<'a>) -> GitFuture<'a>;
}

struct RealGitRunner;

impl GitRunner for RealGitRunner {
    fn run<'a>(&'a self, root: &'a Path, req: GitInvocation<'a>) -> GitFuture<'a> {
        Box::pin(run_git(
            root,
            req.args,
            req.read_only,
            req.stdin_bytes,
            req.max_stdout,
        ))
    }
}

fn classify_git_error(stderr: &[u8]) -> Error {
    let text = String::from_utf8_lossy(stderr).to_ascii_lowercase();
    if text.contains("index.lock")
        || text.contains("cannot lock ref")
        || text.contains("another git process")
    {
        return Error::Busy;
    }
    if text.contains("unmerged") || text.contains("merge conflict") {
        return Error::Stale;
    }
    Error::InvalidRequest
}

fn capabilities() -> Value {
    json!({
        "read": true,
        "checkoutBranch": true,
        "createBranch": true,
        "stage": true,
        "unstage": true,
        "commit": true,
        "worktreeWrite": false,
        "forcePush": false,
        "destructive": false,
    })
}

fn truncate_utf8(raw: &str, max_bytes: usize) -> String {
    if raw.len() <= max_bytes {
        return raw.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    raw.get(..end).unwrap_or_default().to_string()
}

fn has_ctl_chars(raw: &str) -> bool {
    raw.bytes().any(|b| b < 0x20 || b == 0x7f)
}

fn validate_opaque_id(raw: &str) -> Result<(), Error> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 || has_ctl_chars(trimmed) {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn is_zero_oid(raw: &str) -> bool {
    matches!(raw.len(), 40 | 64) && raw.bytes().all(|b| b == b'0')
}

fn classify_worktree_status(
    bare: bool,
    prunable: bool,
    locked: bool,
    detached: bool,
) -> &'static str {
    if bare {
        "bare"
    } else if prunable {
        "prunable"
    } else if locked {
        "locked"
    } else if detached {
        "detached"
    } else {
        "active"
    }
}

fn parse_cursor(raw: Option<&str>, max_offset: usize) -> Result<usize, Error> {
    match raw {
        None => Ok(0),
        Some(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
                return Err(Error::InvalidRequest);
            }
            let offset = trimmed
                .parse::<usize>()
                .map_err(|_| Error::InvalidRequest)?;
            if offset > max_offset {
                return Err(Error::InvalidRequest);
            }
            Ok(offset)
        }
    }
}

fn bounded_limit(raw: Option<usize>, default: usize, max: usize) -> Result<usize, Error> {
    let value = raw.unwrap_or(default);
    if value == 0 || value > max {
        return Err(Error::InvalidRequest);
    }
    Ok(value)
}

fn validate_ref_name(raw: &str) -> Result<String, Error> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_REF_BYTES
        || trimmed.starts_with('-')
        || trimmed.contains("..")
        || trimmed.contains("@{")
        || trimmed.chars().any(char::is_whitespace)
        || has_ctl_chars(trimmed)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(trimmed.to_string())
}

fn validate_oid(raw: &str) -> Result<String, Error> {
    let trimmed = raw.trim();
    if !matches!(trimmed.len(), 40 | 64) || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(Error::InvalidRequest);
    }
    Ok(trimmed.to_ascii_lowercase())
}

fn validate_repo_paths(paths: &[String]) -> Result<Vec<String>, Error> {
    if paths.is_empty() || paths.len() > MAX_PATHS_PER_WRITE {
        return Err(Error::InvalidRequest);
    }
    let mut out = Vec::with_capacity(paths.len());
    for raw in paths {
        if raw.is_empty()
            || raw.len() > MAX_PATH_BYTES
            || raw.starts_with('-')
            || raw.contains('\0')
            || has_ctl_chars(raw)
        {
            return Err(Error::InvalidRequest);
        }
        let path = Path::new(raw);
        if path.is_absolute() {
            return Err(Error::InvalidRequest);
        }
        let mut saw_normal = false;
        for comp in path.components() {
            match comp {
                Component::Normal(seg) => {
                    let s = seg.to_str().ok_or(Error::InvalidRequest)?;
                    if s == ".git" {
                        return Err(Error::InvalidRequest);
                    }
                    saw_normal = true;
                }
                Component::CurDir => {}
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(Error::InvalidRequest);
                }
            }
        }
        if !saw_normal {
            return Err(Error::InvalidRequest);
        }
        out.push(raw.to_string());
    }
    Ok(out)
}

fn validate_commit_message(raw: &str) -> Result<String, Error> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_COMMIT_MSG_BYTES || trimmed.contains('\0') {
        return Err(Error::InvalidRequest);
    }
    Ok(trimmed.to_string())
}

fn project_id_from_meta(meta: &serde_json::Map<String, Value>) -> Result<LocalProjectId, Error> {
    let Some(obj) = meta.get("project").and_then(Value::as_object) else {
        return Err(Error::InvalidRequest);
    };
    if obj.get("kind").and_then(Value::as_str) != Some("local") {
        return Err(Error::InvalidRequest);
    }
    let Some(pid) = obj
        .get("localProjectId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128 && !has_ctl_chars(s))
    else {
        return Err(Error::InvalidRequest);
    };
    Ok(LocalProjectId(pid.to_string()))
}

fn sanitize_error_text(raw: &str) -> String {
    let line = raw
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("git operation failed");
    truncate_utf8(line, 240)
}

fn normalize_path_str(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if raw == "/" {
        return "/".to_string();
    }
    if cfg!(windows) && raw.len() == 3 && raw.ends_with(":\\") {
        return raw.into_owned();
    }
    raw.trim_end_matches(['/', '\\']).to_string()
}

fn worktree_digest(path: &Path) -> String {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let norm = normalize_path_str(&canonical);
    let digest = Sha256::digest(norm.as_bytes());
    hex::encode(digest).chars().take(16).collect()
}

fn path_label(path: &Path) -> String {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.chars().filter(|c| !c.is_control()).collect::<String>())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "worktree".to_string());
    truncate_utf8(&name, MAX_LABEL_BYTES)
}

fn strip_url_userinfo(raw: &str) -> String {
    let Some(scheme_pos) = raw.find("://") else {
        return truncate_utf8(raw, MAX_LABEL_BYTES);
    };
    let rest_start = scheme_pos + 3;
    let rest = raw.get(rest_start..).unwrap_or_default();
    let authority_end = rest.find('/').unwrap_or(rest.len());
    let authority = rest.get(..authority_end).unwrap_or_default();
    if let Some(at_pos) = authority.rfind('@') {
        let host = authority.get(at_pos + 1..).unwrap_or_default();
        let scheme = raw.get(..rest_start).unwrap_or_default();
        let tail = rest.get(authority_end..).unwrap_or_default();
        return truncate_utf8(&format!("{scheme}{host}{tail}"), MAX_LABEL_BYTES);
    }
    truncate_utf8(raw, MAX_LABEL_BYTES)
}

async fn run_git(
    root: &Path,
    args: &[&str],
    read_only: bool,
    stdin_bytes: Option<&[u8]>,
    max_stdout: usize,
) -> Result<GitOutput, Error> {
    let mut cmd = Command::new("git");
    cmd.current_dir(root)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_PAGER", "cat")
        .env("LC_ALL", "C")
        .stdin(if stdin_bytes.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if read_only {
        cmd.env("GIT_OPTIONAL_LOCKS", "0");
    }
    let mut child = cmd.spawn().map_err(|_| Error::Busy)?;
    let Some(stdout_pipe) = child.stdout.take() else {
        return Err(Error::Unconfirmed);
    };
    let Some(stderr_pipe) = child.stderr.take() else {
        return Err(Error::Unconfirmed);
    };
    let stdin_pipe = child.stdin.take();

    let run = async {
        let write_fut = async {
            if let (Some(mut writer), Some(data)) = (stdin_pipe, stdin_bytes) {
                match writer.write_all(data).await {
                    Ok(()) => {}
                    // If git exited early (e.g. lock error or hook rejection), allow
                    // reading stdout/stderr and child.wait() to classify the real exit code.
                    Err(err) if err.kind() == std::io::ErrorKind::BrokenPipe => return Ok(()),
                    Err(_) => return Err(Error::Unconfirmed),
                }
                match writer.shutdown().await {
                    Ok(()) => {}
                    Err(err) if err.kind() == std::io::ErrorKind::BrokenPipe => return Ok(()),
                    Err(_) => return Err(Error::Unconfirmed),
                }
            }
            Ok::<(), Error>(())
        };
        let out_fut = async {
            let mut buf = Vec::new();
            let limit = u64::try_from(max_stdout)
                .unwrap_or(u64::MAX)
                .saturating_add(1);
            stdout_pipe
                .take(limit)
                .read_to_end(&mut buf)
                .await
                .map_err(|_| Error::Unconfirmed)?;
            let truncated = buf.len() > max_stdout;
            if truncated {
                buf.truncate(max_stdout);
            }
            Ok::<(Vec<u8>, bool), Error>((buf, truncated))
        };
        let err_fut = async {
            let mut buf = Vec::new();
            let limit = u64::try_from(MAX_STDERR_BYTES)
                .unwrap_or(u64::MAX)
                .saturating_add(1);
            stderr_pipe
                .take(limit)
                .read_to_end(&mut buf)
                .await
                .map_err(|_| Error::Unconfirmed)?;
            if buf.len() > MAX_STDERR_BYTES {
                buf.truncate(MAX_STDERR_BYTES);
            }
            Ok::<Vec<u8>, Error>(buf)
        };
        let ((), (stdout, truncated), stderr) = tokio::try_join!(write_fut, out_fut, err_fut)?;
        if truncated {
            drop(tokio::time::timeout(Duration::from_secs(1), child.kill()).await);
            return Ok(GitOutput {
                code: 0,
                stdout,
                stderr,
                truncated: true,
            });
        }
        let status = child.wait().await.map_err(|_| Error::Unconfirmed)?;
        Ok(GitOutput {
            code: status.code().unwrap_or(-1),
            stdout,
            stderr,
            truncated: false,
        })
    };

    match tokio::time::timeout(GIT_TIMEOUT, run).await {
        Ok(Ok(out)) => Ok(out),
        Ok(Err(err)) => {
            drop(tokio::time::timeout(Duration::from_secs(1), child.kill()).await);
            Err(err)
        }
        Err(_) => {
            drop(tokio::time::timeout(Duration::from_secs(1), child.kill()).await);
            Err(Error::Busy)
        }
    }
}

async fn verify_git_root_with(
    root: &Path,
    runner: &dyn GitRunner,
) -> Result<Option<PathBuf>, Error> {
    let out = runner
        .run(
            root,
            GitInvocation {
                args: &["rev-parse", "--show-toplevel"],
                read_only: true,
                stdin_bytes: None,
                max_stdout: MAX_SMALL_BYTES,
            },
        )
        .await?;
    if out.code != 0 || out.truncated {
        return Ok(None);
    }
    let top = String::from_utf8_lossy(&out.stdout);
    let top_trimmed = top.trim();
    if top_trimmed.is_empty() {
        return Ok(None);
    }
    let canonical_top = std::fs::canonicalize(top_trimmed).map_err(|_| Error::InvalidRequest)?;
    let canonical_root = std::fs::canonicalize(root).map_err(|_| Error::InvalidRequest)?;
    if normalize_path_str(&canonical_top) != normalize_path_str(&canonical_root) {
        return Err(Error::Unauthorized);
    }
    Ok(Some(canonical_top))
}

async fn verify_git_root(root: &Path) -> Result<Option<PathBuf>, Error> {
    verify_git_root_with(root, &RealGitRunner).await
}

async fn current_head_oid_with(
    root: &Path,
    runner: &dyn GitRunner,
) -> Result<Option<String>, Error> {
    let out = runner
        .run(
            root,
            GitInvocation {
                args: &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
                read_only: true,
                stdin_bytes: None,
                max_stdout: MAX_SMALL_BYTES,
            },
        )
        .await?;
    if out.code != 0 {
        return Ok(None);
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    Ok(Some(validate_oid(trimmed)?))
}

async fn current_head_oid(root: &Path) -> Result<Option<String>, Error> {
    current_head_oid_with(root, &RealGitRunner).await
}

fn check_expected_head(actual: Option<&str>, expected: Option<&str>) -> Result<(), Error> {
    let Some(exp_raw) = expected else {
        return Ok(());
    };
    let exp = validate_oid(exp_raw)?;
    match actual {
        Some(act) if act.eq_ignore_ascii_case(&exp) => Ok(()),
        _ => Err(Error::Stale),
    }
}

fn classify_xy(ix: char, wt: char) -> &'static str {
    let staged = ix != '.' && ix != ' ' && ix != '?';
    let unstaged = wt != '.' && wt != ' ' && wt != '?';
    match (staged, unstaged) {
        (true, true) => "mixed",
        (true, false) => "staged",
        (false, true) => "unstaged",
        (false, false) => "unstaged",
    }
}

fn trim_incomplete_tail(bytes: &[u8], delim: u8, output_truncated: bool) -> &[u8] {
    if !output_truncated || bytes.ends_with(&[delim]) {
        return bytes;
    }
    match bytes.iter().rposition(|b| *b == delim) {
        Some(pos) => bytes.get(..=pos).unwrap_or(&[]),
        None => &[],
    }
}

fn parse_status_v2_z(bytes: &[u8], output_truncated: bool) -> ParsedStatus {
    let mut parsed = ParsedStatus {
        truncated: output_truncated,
        ..ParsedStatus::default()
    };
    let safe_bytes = trim_incomplete_tail(bytes, 0, output_truncated);
    // Strip the single trailing NUL record terminator so `split` never turns
    // a missing rename `orig_path` into `Some(b"")`.
    let trimmed = safe_bytes.strip_suffix(&[0]).unwrap_or(safe_bytes);
    let mut parts = trimmed.split(|b| *b == 0);
    while let Some(raw) = parts.next() {
        if raw.is_empty() {
            continue;
        }
        let line = String::from_utf8_lossy(raw);
        if let Some(rest) = line.strip_prefix("# branch.oid ") {
            if rest != "(initial)" && !rest.is_empty() {
                parsed.head = Some(truncate_utf8(rest, 64));
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("# branch.head ") {
            if rest == "(detached)" {
                parsed.detached = true;
                parsed.branch = None;
            } else if !rest.is_empty() {
                parsed.branch = Some(truncate_utf8(rest, MAX_REF_BYTES));
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("# branch.ab ") {
            for tok in rest.split_whitespace() {
                if let Some(n) = tok.strip_prefix('+') {
                    parsed.ahead = n.parse::<u64>().unwrap_or(0);
                } else if let Some(n) = tok.strip_prefix('-') {
                    parsed.behind = n.parse::<u64>().unwrap_or(0);
                }
            }
            continue;
        }
        if line.starts_with("# ") {
            continue;
        }
        if parsed.entries.len() >= MAX_STATUS_SCAN {
            parsed.truncated = true;
            break;
        }
        if let Some(path) = line.strip_prefix("? ") {
            parsed.untracked_count += 1;
            parsed.entries.push(StatusEntry {
                path: truncate_utf8(path, MAX_PATH_BYTES),
                orig_path: None,
                index_status: "?".to_string(),
                worktree_status: "?".to_string(),
                kind: "untracked",
            });
            continue;
        }
        if line.starts_with("u ") {
            let mut fields = line.splitn(11, ' ');
            let _tag = fields.next();
            let xy = fields.next().unwrap_or("UU");
            let path = fields.nth(8).unwrap_or_default();
            if path.is_empty() {
                continue;
            }
            parsed.conflict_count += 1;
            let mut chars = xy.chars();
            let ix = chars.next().unwrap_or('U');
            let wt = chars.next().unwrap_or('U');
            parsed.entries.push(StatusEntry {
                path: truncate_utf8(path, MAX_PATH_BYTES),
                orig_path: None,
                index_status: ix.to_string(),
                worktree_status: wt.to_string(),
                kind: "conflict",
            });
            continue;
        }
        if line.starts_with("1 ") {
            let mut fields = line.splitn(9, ' ');
            let _tag = fields.next();
            let xy = fields.next().unwrap_or("..");
            let path = fields.nth(6).unwrap_or_default();
            if path.is_empty() {
                continue;
            }
            let mut chars = xy.chars();
            let ix = chars.next().unwrap_or('.');
            let wt = chars.next().unwrap_or('.');
            let kind = classify_xy(ix, wt);
            if matches!(kind, "staged" | "mixed") {
                parsed.staged_count += 1;
            }
            if matches!(kind, "unstaged" | "mixed") {
                parsed.unstaged_count += 1;
            }
            parsed.entries.push(StatusEntry {
                path: truncate_utf8(path, MAX_PATH_BYTES),
                orig_path: None,
                index_status: ix.to_string(),
                worktree_status: wt.to_string(),
                kind,
            });
            continue;
        }
        if line.starts_with("2 ") {
            let mut fields = line.splitn(10, ' ');
            let _tag = fields.next();
            let xy = fields.next().unwrap_or("R.");
            let path = fields.nth(7).unwrap_or_default();
            let orig = parts
                .next()
                .map(|b| String::from_utf8_lossy(b).into_owned())
                .filter(|s| !s.is_empty());
            if path.is_empty() || orig.is_none() {
                if output_truncated {
                    parsed.truncated = true;
                }
                continue;
            }
            let mut chars = xy.chars();
            let ix = chars.next().unwrap_or('.');
            let wt = chars.next().unwrap_or('.');
            let kind = classify_xy(ix, wt);
            if matches!(kind, "staged" | "mixed") {
                parsed.staged_count += 1;
            }
            if matches!(kind, "unstaged" | "mixed") {
                parsed.unstaged_count += 1;
            }
            parsed.entries.push(StatusEntry {
                path: truncate_utf8(path, MAX_PATH_BYTES),
                orig_path: orig.map(|s| truncate_utf8(&s, MAX_PATH_BYTES)),
                index_status: ix.to_string(),
                worktree_status: wt.to_string(),
                kind,
            });
        }
    }
    parsed
}

fn parse_worktrees_z(
    bytes: &[u8],
    current_root: &Path,
    output_truncated: bool,
) -> (Vec<WorktreeItem>, bool) {
    let mut items = Vec::new();
    let mut truncated = output_truncated;
    let current_norm = normalize_path_str(
        &std::fs::canonicalize(current_root).unwrap_or_else(|_| current_root.to_path_buf()),
    );
    let mut cur_path: Option<PathBuf> = None;
    let mut cur_head: Option<String> = None;
    let mut cur_branch: Option<String> = None;
    let mut cur_detached = false;
    let mut cur_bare = false;
    let mut cur_locked = false;
    let mut cur_prunable = false;

    let flush = |items: &mut Vec<WorktreeItem>,
                 truncated: &mut bool,
                 path: Option<PathBuf>,
                 head: Option<String>,
                 branch: Option<String>,
                 detached: bool,
                 bare: bool,
                 locked: bool,
                 prunable: bool| {
        let Some(p) = path else { return };
        if items.len() >= MAX_WORKTREES_SCAN {
            *truncated = true;
            return;
        }
        let canon = std::fs::canonicalize(&p).unwrap_or_else(|_| p.clone());
        let is_current = normalize_path_str(&canon) == current_norm;
        let is_main = items.is_empty();
        items.push(WorktreeItem {
            worktree_id: worktree_digest(&canon),
            label: path_label(&canon),
            branch: if bare { None } else { branch },
            head: if bare { None } else { head },
            status: classify_worktree_status(bare, prunable, locked, detached),
            detached,
            bare,
            locked,
            prunable,
            is_main,
            is_current,
        });
    };

    let safe_bytes = trim_incomplete_tail(bytes, 0, output_truncated);
    // Strip one trailing NUL so a truncated stanza ending in `HEAD ...\0`
    // (without the blank-line `\0\0` terminator) is not flushed as complete.
    let trimmed = safe_bytes.strip_suffix(&[0]).unwrap_or(safe_bytes);
    for raw in trimmed.split(|b| *b == 0) {
        if raw.is_empty() {
            flush(
                &mut items,
                &mut truncated,
                cur_path.take(),
                cur_head.take(),
                cur_branch.take(),
                cur_detached,
                cur_bare,
                cur_locked,
                cur_prunable,
            );
            cur_detached = false;
            cur_bare = false;
            cur_locked = false;
            cur_prunable = false;
            continue;
        }
        let line = String::from_utf8_lossy(raw);
        if let Some(p) = line.strip_prefix("worktree ") {
            cur_path = Some(PathBuf::from(p));
        } else if let Some(h) = line.strip_prefix("HEAD ") {
            cur_head = (!is_zero_oid(h)).then(|| truncate_utf8(h, 64));
        } else if let Some(b) = line.strip_prefix("branch ") {
            let short = b.strip_prefix("refs/heads/").unwrap_or(b);
            cur_branch = Some(truncate_utf8(short, MAX_REF_BYTES));
        } else if line == "detached" {
            cur_detached = true;
        } else if line == "bare" {
            cur_bare = true;
        } else if line == "locked" || line.starts_with("locked ") {
            cur_locked = true;
        } else if line == "prunable" || line.starts_with("prunable ") {
            cur_prunable = true;
        }
    }
    if !output_truncated || bytes.ends_with(b"\0\0") {
        flush(
            &mut items,
            &mut truncated,
            cur_path.take(),
            cur_head.take(),
            cur_branch.take(),
            cur_detached,
            cur_bare,
            cur_locked,
            cur_prunable,
        );
    }
    (items, truncated)
}

fn parse_commits(bytes: &[u8], output_truncated: bool) -> Vec<Value> {
    let text = String::from_utf8_lossy(trim_incomplete_tail(bytes, 0x1e, output_truncated));
    let mut out = Vec::new();
    for rec in text.split('\x1e') {
        let rec = rec.trim_matches(['\r', '\n']);
        if rec.is_empty() {
            continue;
        }
        let mut fields = rec.splitn(6, '\x1f');
        let Some(oid) = fields.next().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let short_oid = fields.next().unwrap_or_default().trim();
        let parents_raw = fields.next().unwrap_or_default();
        let author = truncate_utf8(fields.next().unwrap_or_default().trim(), MAX_AUTHOR_BYTES);
        let timestamp_sec = fields
            .next()
            .and_then(|s| s.trim().parse::<i64>().ok())
            .unwrap_or(0);
        let subject = truncate_utf8(fields.next().unwrap_or_default().trim(), MAX_SUBJECT_BYTES);
        let parents: Vec<String> = parents_raw
            .split_whitespace()
            .take(16)
            .map(|p| truncate_utf8(p, 64))
            .collect();
        out.push(json!({
            "oid": truncate_utf8(oid, 64),
            "shortOid": truncate_utf8(short_oid, 16),
            "parents": parents,
            "author": author,
            "timestampSec": timestamp_sec,
            "subject": subject,
        }));
    }
    out
}

async fn run_status_with(root: &Path, runner: &dyn GitRunner) -> Result<ParsedStatus, Error> {
    let out = runner
        .run(
            root,
            GitInvocation {
                args: &[
                    "-c",
                    "core.quotepath=false",
                    "status",
                    "--porcelain=v2",
                    "--branch",
                    "-z",
                    "-unormal",
                ],
                read_only: true,
                stdin_bytes: None,
                max_stdout: MAX_STATUS_BYTES,
            },
        )
        .await?;
    if out.code != 0 && !out.truncated {
        return Err(Error::Unconfirmed);
    }
    Ok(parse_status_v2_z(&out.stdout, out.truncated))
}

async fn run_status(root: &Path) -> Result<ParsedStatus, Error> {
    run_status_with(root, &RealGitRunner).await
}

async fn execute_repo_op(root: &Path, req: &RepoRequest) -> Result<Value, Error> {
    execute_repo_op_with(root, req, &RealGitRunner).await
}

async fn execute_worktrees_with(
    root: &Path,
    cursor: Option<&str>,
    limit: Option<usize>,
    runner: &dyn GitRunner,
) -> Result<Value, Error> {
    let offset = parse_cursor(cursor, MAX_WORKTREES_SCAN)?;
    let page_size = bounded_limit(limit, DEFAULT_WORKTREE_LIMIT, MAX_WORKTREE_LIMIT)?;
    let out = runner
        .run(
            root,
            GitInvocation {
                args: &["worktree", "list", "--porcelain", "-z"],
                read_only: true,
                stdin_bytes: None,
                max_stdout: MAX_WORKTREES_BYTES,
            },
        )
        .await?;
    if out.code != 0 && !out.truncated {
        return Err(Error::Unconfirmed);
    }
    let (all, truncated) = parse_worktrees_z(&out.stdout, root, out.truncated);
    let total_scanned = all.len();
    let current_entry = all.iter().find(|w| w.is_current);
    let current_worktree_id = current_entry.map(|w| w.worktree_id.clone());
    let current_status = if current_entry.is_some_and(|w| !w.bare) {
        run_status_with(root, runner).await.ok().map(|s| {
            let dirty = s.staged_count > 0
                || s.unstaged_count > 0
                || s.untracked_count > 0
                || s.conflict_count > 0;
            json!({
                "branch": s.branch,
                "head": s.head,
                "detached": s.detached,
                "ahead": s.ahead,
                "behind": s.behind,
                "dirty": dirty,
                "stagedCount": s.staged_count,
                "unstagedCount": s.unstaged_count,
                "untrackedCount": s.untracked_count,
                "conflictCount": s.conflict_count,
                "truncated": s.truncated,
            })
        })
    } else {
        None
    };
    let items: Vec<Value> = all
        .into_iter()
        .skip(offset)
        .take(page_size)
        .map(|w| {
            json!({
                "worktreeId": w.worktree_id,
                "label": w.label,
                "branch": w.branch,
                "head": w.head,
                "status": w.status,
                "detached": w.detached,
                "bare": w.bare,
                "locked": w.locked,
                "prunable": w.prunable,
                "isMain": w.is_main,
                "isCurrent": w.is_current,
            })
        })
        .collect();
    let next_offset = offset + items.len();
    let next_cursor = (next_offset < total_scanned).then(|| next_offset.to_string());
    Ok(json!({
        "git": true,
        "items": items,
        "nextCursor": next_cursor,
        "truncated": truncated,
        "totalScanned": total_scanned,
        "currentWorktreeId": current_worktree_id,
        "currentStatus": current_status,
        "capabilities": capabilities(),
    }))
}

async fn execute_repo_op_with(
    root: &Path,
    req: &RepoRequest,
    runner: &dyn GitRunner,
) -> Result<Value, Error> {
    match req {
        RepoRequest::Status { cursor, limit, .. } => {
            let offset = parse_cursor(cursor.as_deref(), MAX_STATUS_SCAN)?;
            let page_size = bounded_limit(*limit, DEFAULT_STATUS_LIMIT, MAX_STATUS_LIMIT)?;
            let parsed = run_status_with(root, runner).await?;
            let total_scanned = parsed.entries.len();
            let items: Vec<Value> = parsed
                .entries
                .into_iter()
                .skip(offset)
                .take(page_size)
                .map(|e| {
                    let mut obj = json!({
                        "path": e.path,
                        "indexStatus": e.index_status,
                        "worktreeStatus": e.worktree_status,
                        "kind": e.kind,
                    });
                    if let (Some(orig), Some(map)) = (e.orig_path, obj.as_object_mut()) {
                        map.insert("origPath".to_string(), Value::String(orig));
                    }
                    obj
                })
                .collect();
            let next_offset = offset + items.len();
            let next_cursor = (next_offset < total_scanned).then(|| next_offset.to_string());
            Ok(json!({
                "git": true,
                "branch": parsed.branch,
                "head": parsed.head,
                "detached": parsed.detached,
                "ahead": parsed.ahead,
                "behind": parsed.behind,
                "items": items,
                "nextCursor": next_cursor,
                "truncated": parsed.truncated,
                "totalScanned": total_scanned,
                "capabilities": capabilities(),
            }))
        }
        RepoRequest::Commits {
            git_ref,
            cursor,
            limit,
            ..
        } => {
            let offset = parse_cursor(cursor.as_deref(), MAX_COMMIT_OFFSET)?;
            let page_size = bounded_limit(*limit, DEFAULT_COMMIT_LIMIT, MAX_COMMIT_LIMIT)?;
            let head = current_head_oid_with(root, runner).await?;
            let target_oid = match git_ref.as_deref() {
                None => head.clone(),
                Some(raw) => {
                    let validated = validate_ref_name(raw)?;
                    let rev_arg = format!("{validated}^{{commit}}");
                    let out = runner
                        .run(
                            root,
                            GitInvocation {
                                args: &["rev-parse", "--verify", "--end-of-options", &rev_arg],
                                read_only: true,
                                stdin_bytes: None,
                                max_stdout: MAX_SMALL_BYTES,
                            },
                        )
                        .await?;
                    if out.code != 0 {
                        return Err(Error::InvalidRequest);
                    }
                    let oid_text = String::from_utf8_lossy(&out.stdout);
                    Some(validate_oid(oid_text.trim())?)
                }
            };
            let Some(oid) = target_oid else {
                return Ok(json!({
                    "git": true,
                    "head": head,
                    "items": [],
                    "nextCursor": null,
                    "truncated": false,
                }));
            };
            let skip_arg = format!("--skip={offset}");
            let count_arg = format!("-n{}", page_size + 1);
            let out = runner
                .run(
                    root,
                    GitInvocation {
                        args: &[
                            "log",
                            "--no-decorate",
                            &skip_arg,
                            &count_arg,
                            "--format=%H%x1f%h%x1f%P%x1f%an%x1f%ct%x1f%s%x1e",
                            "--end-of-options",
                            &oid,
                            "--",
                        ],
                        read_only: true,
                        stdin_bytes: None,
                        max_stdout: MAX_LOG_BYTES,
                    },
                )
                .await?;
            if out.code != 0 && !out.truncated {
                return Err(Error::Unconfirmed);
            }
            let mut items = parse_commits(&out.stdout, out.truncated);
            let has_more = items.len() > page_size;
            items.truncate(page_size);
            let next_offset = offset + items.len();
            let next_cursor =
                (has_more && next_offset <= MAX_COMMIT_OFFSET).then(|| next_offset.to_string());
            Ok(json!({
                "git": true,
                "head": head,
                "items": items,
                "nextCursor": next_cursor,
                "truncated": out.truncated,
            }))
        }
        RepoRequest::Worktrees { cursor, limit, .. }
        | RepoRequest::ProjectWorktrees { cursor, limit, .. } => {
            execute_worktrees_with(root, cursor.as_deref(), *limit, runner).await
        }
        RepoRequest::CreateBranch {
            name,
            base,
            expected_head,
            ..
        } => {
            let parsed_name = GitBranchName::parse(name).map_err(|_| Error::InvalidRequest)?;
            let validated_base = match base.as_deref() {
                None => None,
                Some(b) if !b.trim().is_empty() => Some(validate_ref_name(b)?),
                Some(_) => None,
            };
            let head = current_head_oid_with(root, runner).await?;
            check_expected_head(head.as_deref(), expected_head.as_deref())?;
            let root_buf = root.to_path_buf();
            let outcome = tokio::task::spawn_blocking(move || {
                lody_worktree::checkout_local_branch(
                    &root_buf,
                    DirectCheckoutTarget::NewBranch {
                        name: &parsed_name,
                        base: validated_base.as_deref(),
                    },
                )
            })
            .await
            .map_err(|_| Error::Unconfirmed)?;
            let new_head = if outcome.success {
                current_head_oid_with(root, runner).await.ok().flatten()
            } else {
                head
            };
            Ok(json!({
                "ok": outcome.success,
                "currentBranch": outcome.current_branch,
                "head": new_head,
                "error": outcome.error.map(|e| sanitize_error_text(&e)),
            }))
        }
        RepoRequest::Stage {
            paths,
            expected_head,
            ..
        } => {
            let valid_paths = validate_repo_paths(paths)?;
            let head = current_head_oid_with(root, runner).await?;
            check_expected_head(head.as_deref(), expected_head.as_deref())?;
            // Force literal pathspec matching so filenames like `foo[1].rs` or
            // `:!exclude` never trigger git glob/pathspec magic.
            let mut args: Vec<&str> = Vec::with_capacity(valid_paths.len() + 3);
            args.extend(["--literal-pathspecs", "add", "--"]);
            for p in &valid_paths {
                args.push(p.as_str());
            }
            let out = runner
                .run(
                    root,
                    GitInvocation {
                        args: &args,
                        read_only: false,
                        stdin_bytes: None,
                        max_stdout: MAX_SMALL_BYTES,
                    },
                )
                .await?;
            if out.code != 0 {
                return Err(classify_git_error(&out.stderr));
            }
            Ok(json!({
                "ok": true,
                "head": head,
                "stagedPaths": valid_paths,
            }))
        }
        RepoRequest::Unstage {
            paths,
            expected_head,
            ..
        } => {
            let valid_paths = validate_repo_paths(paths)?;
            let head = current_head_oid_with(root, runner).await?;
            check_expected_head(head.as_deref(), expected_head.as_deref())?;
            let mut args: Vec<&str> = Vec::with_capacity(valid_paths.len() + 5);
            if head.is_some() {
                args.extend(["--literal-pathspecs", "reset", "-q", "HEAD", "--"]);
            } else {
                args.extend(["--literal-pathspecs", "rm", "--cached", "-q", "--"]);
            }
            for p in &valid_paths {
                args.push(p.as_str());
            }
            let out = runner
                .run(
                    root,
                    GitInvocation {
                        args: &args,
                        read_only: false,
                        stdin_bytes: None,
                        max_stdout: MAX_SMALL_BYTES,
                    },
                )
                .await?;
            if out.code != 0 {
                return Err(classify_git_error(&out.stderr));
            }
            Ok(json!({
                "ok": true,
                "head": head,
                "unstagedPaths": valid_paths,
            }))
        }
        RepoRequest::Commit {
            message,
            expected_head,
            ..
        } => {
            let valid_msg = validate_commit_message(message)?;
            let actual_head = current_head_oid_with(root, runner).await?;
            match (actual_head.as_deref(), expected_head.as_deref()) {
                (None, None) => {}
                (Some(act), Some(exp)) => {
                    let norm = validate_oid(exp)?;
                    if !act.eq_ignore_ascii_case(&norm) {
                        return Err(Error::Stale);
                    }
                }
                _ => return Err(Error::Stale),
            }
            // Fail closed when the index still contains unmerged conflict entries.
            let unmerged = runner
                .run(
                    root,
                    GitInvocation {
                        args: &["ls-files", "-u"],
                        read_only: true,
                        stdin_bytes: None,
                        max_stdout: MAX_SMALL_BYTES,
                    },
                )
                .await?;
            if unmerged.code != 0 {
                return Err(Error::Unconfirmed);
            }
            if !unmerged.stdout.is_empty() || unmerged.truncated {
                return Err(Error::Stale);
            }
            // Refuse empty commits without ever passing --allow-empty.
            let staged_check = runner
                .run(
                    root,
                    GitInvocation {
                        args: &["diff", "--cached", "--quiet"],
                        read_only: true,
                        stdin_bytes: None,
                        max_stdout: MAX_SMALL_BYTES,
                    },
                )
                .await?;
            if staged_check.code == 0 {
                return Err(Error::InvalidRequest);
            }
            if staged_check.code != 1 {
                return Err(Error::Unconfirmed);
            }
            let out = runner
                .run(
                    root,
                    GitInvocation {
                        args: &["commit", "--no-edit", "--file=-"],
                        read_only: false,
                        stdin_bytes: Some(valid_msg.as_bytes()),
                        max_stdout: MAX_SMALL_BYTES,
                    },
                )
                .await?;
            if out.code != 0 {
                return Err(classify_git_error(&out.stderr));
            }
            let oid = current_head_oid_with(root, runner)
                .await?
                .ok_or(Error::Unconfirmed)?;
            let short_oid = truncate_utf8(&oid, 7);
            let subject = truncate_utf8(
                valid_msg.lines().next().unwrap_or_default().trim(),
                MAX_SUBJECT_BYTES,
            );
            Ok(json!({
                "ok": true,
                "oid": oid,
                "shortOid": short_oid,
                "subject": subject,
            }))
        }
        RepoRequest::Summary { .. }
        | RepoRequest::Branches { .. }
        | RepoRequest::CheckoutBranch { .. } => Err(Error::InvalidRequest),
    }
}

impl Host {
    /// Handles `nextRepository` for an authorized session's or workspace project's local Git repo.
    pub(super) async fn repository(&self, data: Value) -> Result<Value, Error> {
        let req = parse_request(data)?;
        self.verify().await?;
        let project_id = match req.session_id() {
            Some(session_id) => {
                let meta = self.session(session_id)?;
                if req.is_write() && lody_app::local_roost::archived(&meta) {
                    return Err(Error::InvalidRequest);
                }
                project_id_from_meta(&meta)?
            }
            None => match &req {
                RepoRequest::ProjectWorktrees { project_id, .. } => {
                    LocalProjectId(project_id.trim().to_string())
                }
                _ => return Err(Error::InvalidRequest),
            },
        };
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        let caller = self.caller();

        // Bind strictly to the registered project record from the daemon store.
        let listed = runtime
            .query_async(
                &caller,
                AppQuery::ListWorkspaceProjects {
                    workspace_id: self.owner.ws.clone(),
                },
            )
            .await
            .map_err(port)?;
        let AppResponse::ProjectsListed { projects } = listed else {
            return Err(Error::Unconfirmed);
        };
        let record = projects
            .into_iter()
            .find(|p| p.project_id == project_id)
            .ok_or(Error::Unauthorized)?;
        let canonical_root = std::fs::canonicalize(&record.root_path).map_err(|_| Error::Stale)?;
        if !canonical_root.is_dir() {
            return Err(Error::Stale);
        }

        match req {
            RepoRequest::Summary { .. } => {
                let summary_res = runtime
                    .query_async(
                        &caller,
                        AppQuery::InspectProjectGitSummary {
                            workspace_id: self.owner.ws.clone(),
                            local_project_id: Some(project_id.clone()),
                            root_path: None,
                        },
                    )
                    .await
                    .map_err(port)?;
                let AppResponse::ProjectGitSummary(summary) = summary_res else {
                    return Err(Error::Unconfirmed);
                };
                let remote_repo = summary.remote_repo.map(|r| {
                    json!({
                        "provider": truncate_utf8(&r.provider, 64),
                        "baseUrl": strip_url_userinfo(&r.base_url),
                        "repoPath": truncate_utf8(&r.repo_path, MAX_LABEL_BYTES),
                    })
                });
                let Some(git_root) = verify_git_root(&canonical_root).await? else {
                    self.verify().await?;
                    return wire(json!({
                        "projectId": project_id.0,
                        "git": false,
                        "branch": Value::Null,
                        "defaultBranch": Value::Null,
                        "head": Value::Null,
                        "detached": false,
                        "githubRepoFullName": Value::Null,
                        "remoteRepo": Value::Null,
                        "unmatchedRemoteHost": Value::Null,
                        "ahead": 0,
                        "behind": 0,
                        "dirty": false,
                        "stagedCount": 0,
                        "unstagedCount": 0,
                        "untrackedCount": 0,
                        "conflictCount": 0,
                        "truncated": false,
                        "capabilities": capabilities(),
                    }));
                };
                let status = run_status(&git_root).await?;
                let dirty = status.staged_count > 0
                    || status.unstaged_count > 0
                    || status.untracked_count > 0
                    || status.conflict_count > 0;
                self.verify().await?;
                wire(json!({
                    "projectId": project_id.0,
                    "git": summary.git,
                    "branch": status.branch.or(summary.current_branch),
                    "defaultBranch": summary.default_branch.map(|s| truncate_utf8(&s, MAX_REF_BYTES)),
                    "head": status.head,
                    "detached": status.detached,
                    "githubRepoFullName": summary.github_repo_full_name.map(|s| truncate_utf8(&s, MAX_LABEL_BYTES)),
                    "remoteRepo": remote_repo,
                    "unmatchedRemoteHost": summary.unmatched_remote_host.map(|s| truncate_utf8(&s, MAX_LABEL_BYTES)),
                    "ahead": status.ahead,
                    "behind": status.behind,
                    "dirty": dirty,
                    "stagedCount": status.staged_count,
                    "unstagedCount": status.unstaged_count,
                    "untrackedCount": status.untracked_count,
                    "conflictCount": status.conflict_count,
                    "truncated": status.truncated,
                    "capabilities": capabilities(),
                }))
            }
            RepoRequest::Branches {
                query,
                cursor,
                limit,
                ..
            } => {
                let page_size = bounded_limit(limit, DEFAULT_BRANCH_LIMIT, MAX_BRANCH_LIMIT)?;
                if query
                    .as_deref()
                    .is_some_and(|q| q.len() > MAX_QUERY_BYTES || has_ctl_chars(q))
                {
                    return Err(Error::InvalidRequest);
                }
                let res = runtime
                    .query_async(
                        &caller,
                        AppQuery::ListProjectBranches {
                            workspace_id: self.owner.ws.clone(),
                            local_project_id: Some(project_id),
                            root_path: None,
                            branch_query: BranchListQuery {
                                query,
                                limit: page_size,
                                cursor,
                            },
                        },
                    )
                    .await
                    .map_err(port)?;
                let AppResponse::ProjectBranchesListed(page) = res else {
                    return Err(Error::Unconfirmed);
                };
                self.verify().await?;
                wire(json!({
                    "git": page.git,
                    "currentBranch": page.current_branch.map(|s| truncate_utf8(&s, MAX_REF_BYTES)),
                    "defaultBranch": page.default_branch.map(|s| truncate_utf8(&s, MAX_REF_BYTES)),
                    "pinnedBranches": page.pinned_branches.into_iter().take(16).map(|s| truncate_utf8(&s, MAX_REF_BYTES)).collect::<Vec<_>>(),
                    "branches": page.branches.into_iter().take(MAX_BRANCH_LIMIT).map(|s| truncate_utf8(&s, MAX_REF_BYTES)).collect::<Vec<_>>(),
                    "truncated": page.truncated,
                    "nextCursor": page.next_cursor,
                    "totalCount": page.total_count,
                    "capabilities": capabilities(),
                }))
            }
            RepoRequest::CheckoutBranch {
                branch,
                expected_head,
                ..
            } => {
                let validated_branch = validate_ref_name(&branch)?;
                let Some(git_root) = verify_git_root(&canonical_root).await? else {
                    return Err(Error::InvalidRequest);
                };
                let head = current_head_oid(&git_root).await?;
                check_expected_head(head.as_deref(), expected_head.as_deref())?;
                self.verify().await?;
                let res = runtime
                    .execute_async(
                        &caller,
                        AppCommand::CheckoutProjectBranch {
                            workspace_id: self.owner.ws.clone(),
                            local_project_id: Some(project_id),
                            root_path: None,
                            branch_name: validated_branch,
                        },
                    )
                    .await
                    .map_err(port)?;
                let AppResponse::ProjectBranchCheckedOut(outcome) = res else {
                    return Err(Error::Unconfirmed);
                };
                let new_head = if outcome.success {
                    current_head_oid(&git_root).await.ok().flatten()
                } else {
                    head
                };
                self.verify().await?;
                wire(json!({
                    "ok": outcome.success,
                    "currentBranch": outcome.current_branch.map(|s| truncate_utf8(&s, MAX_REF_BYTES)),
                    "head": new_head,
                    "error": outcome.error.map(|e| sanitize_error_text(&e)),
                }))
            }
            other => {
                let Some(git_root) = verify_git_root(&canonical_root).await? else {
                    return if other.is_write() {
                        Err(Error::InvalidRequest)
                    } else {
                        wire(json!({
                            "git": false,
                            "items": [],
                            "nextCursor": Value::Null,
                            "truncated": false,
                            "capabilities": capabilities(),
                        }))
                    };
                };
                if other.is_write() {
                    self.verify().await?;
                }
                let result = execute_repo_op(&git_root, &other).await?;
                self.verify().await?;
                wire(result)
            }
        }
    }
}

#[cfg(test)]
#[path = "repository_tests.rs"]
mod tests;
