#![forbid(unsafe_code)]

use crate::task_scope::TaskSpawner;
use crate::{DaemonDependencies, DaemonRuntime};
use lody_app::{PortError, PortErrorKind, PortResult, SessionId, StorageLeaseMode, WorkspaceId};
use lody_kernel::{
    ManagedRunExitOutcome, ManagedRunSummaryInput, WaitCheckInput, WaitTransitionDecision,
    decide_wait_transition, evaluate_capacity_observation, format_managed_run_summary,
    parse_pull_request_url, pull_request_checkpoint_id, workflow_checkpoint_id,
};
use lody_ports::{
    AutomationEvidenceEntry, AutomationHostOps, AutomationMatchResult, AutomationProgramContext,
    AutomationReadObservation, AutomationRunExit, AutomationRunOutcome, AutomationWaitCompletion,
    AutomationWaitRecord, AutomationWorkspaceScope, SessionMetaSnapshot, SessionPullRequestLink,
    SessionRunStatus,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::{Notify, watch};

pub const MANAGED_RUN_LOG_LIMIT_BYTES: usize = 16 * 1024 * 1024;
pub const MANAGED_RUN_TAIL_BYTES: usize = 4 * 1024;
const MANAGED_RUN_LOG_RETENTION_MS: i64 = 7 * 24 * 60 * 60_000;
const TERMINAL_WAIT_RETENTION_MS: i64 = 48 * 60 * 60_000;
const POST_EXIT_PIPE_DRAIN_TIMEOUT: Duration = Duration::from_millis(250);
const WORKFLOW_OBSERVATION_FRESHNESS_MS: i64 = 120_000;
pub(crate) const SIGNING_RETRY_DELAY_MS: i64 = 15_000;
pub(crate) const DISPATCH_RECONCILE_DELAY_MS: i64 = 5_000;

fn pull_request_repo_key(url: &str) -> Option<String> {
    let (provider, base, repo, _) = parse_pull_request_url(url)?;
    Some(format!(
        "{provider}|{}|{}",
        base.to_ascii_lowercase(),
        repo.to_ascii_lowercase()
    ))
}

/// Keep only the last linked PR per repository, matching the TS reader selection.
fn current_pull_requests_by_repository(
    links: &[SessionPullRequestLink],
) -> Vec<&SessionPullRequestLink> {
    let mut last_idx_by_repo: HashMap<String, usize> = HashMap::new();
    for (idx, link) in links.iter().enumerate() {
        if let Some(key) = pull_request_repo_key(&link.url) {
            last_idx_by_repo.insert(key, idx);
        }
    }
    links
        .iter()
        .enumerate()
        .filter(|(idx, link)| {
            pull_request_repo_key(&link.url)
                .and_then(|key| last_idx_by_repo.get(&key).copied())
                .is_none_or(|last| last == *idx)
        })
        .map(|(_, link)| link)
        .collect()
}

/// Current per-repository PR links that can still supply workflow evidence.
pub(crate) fn current_workflow_pull_requests(
    links: &[SessionPullRequestLink],
) -> Vec<&SessionPullRequestLink> {
    current_pull_requests_by_repository(links)
        .into_iter()
        .filter(|link| matches!(link.status.as_str(), "open" | "draft"))
        .collect()
}

fn workflow_run_matches_pr(
    item: &Value,
    head_sha: &str,
    repository_lower: &str,
    pr_number: u64,
    pr_branch: Option<&str>,
) -> bool {
    let Some(obj) = item.as_object() else {
        return false;
    };
    if obj
        .get("headSha")
        .and_then(Value::as_str)
        .is_some_and(|sha| sha != head_sha)
    {
        return false;
    }
    if obj
        .get("repository")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .is_some_and(|repo| !repo.eq_ignore_ascii_case(repository_lower))
    {
        return false;
    }
    match obj.get("headRepository") {
        Some(Value::Null) => return false,
        Some(Value::String(hr)) if !hr.is_empty() && !hr.eq_ignore_ascii_case(repository_lower) => {
            return false;
        }
        _ => {}
    }
    if let Some(expected_branch) = pr_branch {
        let pr_numbers_arr = obj.get("prNumbers").and_then(Value::as_array);
        let run_branch = obj.get("branch").and_then(Value::as_str);
        let has_scoping_evidence = pr_numbers_arr.is_some_and(|arr| !arr.is_empty())
            || run_branch.is_some()
            || (matches!(obj.get("branch"), Some(Value::Null)) && pr_numbers_arr.is_some());
        if has_scoping_evidence {
            let matches_pr =
                pr_numbers_arr.is_some_and(|arr| arr.iter().any(|n| n.as_u64() == Some(pr_number)));
            let matches_branch = run_branch == Some(expected_branch);
            if !matches_pr && !matches_branch {
                return false;
            }
        }
    }
    true
}

fn project_workflow_run(
    item: &Value,
    fallback_run_id: Option<u64>,
    default_repository_lower: &str,
    head_sha: &str,
) -> Option<Value> {
    let obj = item.as_object()?;
    let mut out = obj.clone();

    if let Some(run_id) = obj
        .get("runId")
        .and_then(Value::as_u64)
        .or_else(|| obj.get("id").and_then(Value::as_u64))
        .or(fallback_run_id)
    {
        out.insert("runId".to_string(), Value::from(run_id));
    }

    if let Some(attempt) = obj
        .get("attempt")
        .and_then(Value::as_u64)
        .or_else(|| obj.get("runAttempt").and_then(Value::as_u64))
    {
        out.insert("attempt".to_string(), Value::from(attempt));
    }

    if let Some(workflow_id) = obj
        .get("workflowId")
        .or_else(|| obj.get("workflow_id"))
        .and_then(Value::as_u64)
    {
        out.insert("workflowId".to_string(), Value::from(workflow_id));
    }

    if obj
        .get("headSha")
        .and_then(Value::as_str)
        .is_none_or(str::is_empty)
    {
        out.insert("headSha".to_string(), Value::String(head_sha.to_string()));
    }

    let branch = obj
        .get("branch")
        .and_then(Value::as_str)
        .map(|s| Value::String(s.to_string()))
        .unwrap_or(Value::Null);
    out.insert("branch".to_string(), branch);

    let conclusion = obj
        .get("conclusion")
        .and_then(Value::as_str)
        .map(|s| Value::String(s.to_string()))
        .unwrap_or(Value::Null);
    out.insert("conclusion".to_string(), conclusion);

    if let Some(updated_at) = obj
        .get("updatedAt")
        .and_then(Value::as_i64)
        .or_else(|| obj.get("updatedAtMs").and_then(Value::as_i64))
    {
        out.insert("updatedAt".to_string(), Value::from(updated_at));
    }

    if let Some(url) = obj
        .get("url")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            obj.get("htmlUrl")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        })
    {
        out.insert("url".to_string(), Value::String(url.to_string()));
    }

    let repo_lower = obj
        .get("repository")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase)
        .unwrap_or_else(|| default_repository_lower.to_string());
    out.insert("repository".to_string(), Value::String(repo_lower));

    let head_repo = obj
        .get("headRepository")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(|s| Value::String(s.to_ascii_lowercase()))
        .unwrap_or(Value::Null);
    out.insert("headRepository".to_string(), head_repo);

    if !matches!(obj.get("prNumbers"), Some(Value::Array(_))) {
        out.insert("prNumbers".to_string(), Value::Array(Vec::new()));
    }

    Some(Value::Object(out))
}

struct ManagedRunEntry {
    gen_id: u64,
    cancel_tx: watch::Sender<bool>,
    done_tx: watch::Sender<bool>,
}

struct ManagedRunOutputState {
    tail: Vec<u8>,
    bytes_written: usize,
    truncated: bool,
    log_file: Option<File>,
}

#[derive(Default)]
pub struct ManagedRunRegistry {
    next_gen: AtomicU64,
    active: Mutex<HashMap<String, ManagedRunEntry>>,
}

pub struct ManagedRunLaunchSpec {
    pub scope: AutomationWorkspaceScope,
    pub wait_id: String,
    pub command: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
    pub log_path: PathBuf,
    pub tonbo_hold: Option<Arc<crate::tonbo_hold::TonboHoldManager>>,
}

#[cfg(unix)]
async fn terminate_process_group(pgid: Option<u32>) {
    let Some(pid) = pgid.filter(|p| *p > 0) else {
        return;
    };
    let neg = format!("-{pid}");
    // Pass `--` before the negative PGID so procps-ng >= 4 treats `-<pgid>` as a PGID, not flags.
    Command::new("/bin/kill")
        .args(["-TERM", "--", &neg])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await
        .log_trace_if_err("automation.kill_pgid_term");
    tokio::time::sleep(Duration::from_millis(50)).await;
    Command::new("/bin/kill")
        .args(["-KILL", "--", &neg])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await
        .log_trace_if_err("automation.kill_pgid_kill");
}

#[cfg(not(unix))]
async fn terminate_process_group(_pgid: Option<u32>) {}

impl ManagedRunRegistry {
    pub fn is_live(&self, wait_id: &str) -> bool {
        self.active.lock().contains_key(wait_id)
    }

    pub fn stop(&self, wait_id: &str) {
        if let Some(entry) = self.active.lock().remove(wait_id) {
            entry
                .cancel_tx
                .send(true)
                .log_trace_if_err("automation.stop_send");
        }
    }

    pub async fn stop_and_wait(&self, wait_id: &str) {
        let mut rx_opt = self.active.lock().remove(wait_id).map(|entry| {
            entry
                .cancel_tx
                .send(true)
                .log_trace_if_err("automation.stop_send");
            entry.done_tx.subscribe()
        });
        if let Some(ref mut rx) = rx_opt
            && !*rx.borrow_and_update()
        {
            tokio::time::timeout(Duration::from_millis(500), rx.changed())
                .await
                .log_trace_if_err("automation.stop_wait_timeout");
        }
    }

    pub fn stop_all(&self) {
        let handles: Vec<watch::Sender<bool>> = self
            .active
            .lock()
            .drain()
            .map(|(_, entry)| entry.cancel_tx)
            .collect();
        for cancel_tx in handles {
            cancel_tx
                .send(true)
                .log_trace_if_err("automation.stop_all_send");
        }
    }

    fn remove_if_gen(&self, wait_id: &str, gen_id: u64) {
        let mut guard = self.active.lock();
        if guard.get(wait_id).is_some_and(|e| e.gen_id == gen_id) {
            guard.remove(wait_id);
        }
    }

    pub fn spawn_managed_run(
        self: &Arc<Self>,
        spawner: &TaskSpawner,
        deps: Arc<DaemonDependencies>,
        wake_notify: Arc<Notify>,
        spec: ManagedRunLaunchSpec,
    ) {
        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        let (done_tx, _done_rx) = watch::channel(false);
        let run_gen = {
            let mut guard = self.active.lock();
            if guard.contains_key(&spec.wait_id) {
                return;
            }
            let gen_id = self.next_gen.fetch_add(1, Ordering::Relaxed) + 1;
            guard.insert(
                spec.wait_id.clone(),
                ManagedRunEntry {
                    gen_id,
                    cancel_tx,
                    done_tx: done_tx.clone(),
                },
            );
            gen_id
        };

        let registry = Arc::clone(self);
        let spawner_inner = spawner.clone();
        let hold_guard = spec.tonbo_hold.as_ref().map(|hold| {
            hold.enter_work(format!(
                "managed-run:{}:{}",
                spec.scope.workspace_id.0, spec.wait_id
            ))
        });
        drop(spawner.spawn_cooperative(move |scope_cancel| async move {
            let _hold_guard = hold_guard;
            let wait_id = spec.wait_id.clone();
            let scope = spec.scope.clone();
            let now_start = deps.clock.now_epoch_ms().as_i64();
            if let Some(parent) = spec.log_path.parent() {
                fs::create_dir_all(parent).log_debug_if_err("automation.create_log_dir");
                prune_old_logs(parent, now_start);
            }

            let log_file = open_private_log_file(&spec.log_path);

            if *cancel_rx.borrow_and_update() || scope_cancel.is_cancelled() {
                registry.remove_if_gen(&wait_id, run_gen);
                done_tx
                    .send(true)
                    .log_trace_if_err("automation.run_done_signal");
                return;
            }

            let mut cmd = Command::new(&spec.command);
            cmd.args(&spec.args)
                .current_dir(&spec.cwd)
                .env_clear()
                .envs(&spec.env)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            #[cfg(unix)]
            {
                cmd.process_group(0);
            }

            let mut child = match cmd.spawn() {
                Ok(c) => c,
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %scope.workspace_id.0,
                        wait_id = %wait_id,
                        command = %spec.command,
                        error = %err,
                        "automation managed run spawn failed"
                    );
                    registry.remove_if_gen(&wait_id, run_gen);
                    deps.automation_store
                        .record_run_exit(
                            &scope,
                            &wait_id,
                            &AutomationRunExit {
                                ended_at: deps.clock.now_epoch_ms().as_i64(),
                                outcome: AutomationRunOutcome::SpawnFailed,
                                exit_code: None,
                                signal: None,
                                error: Some(err.to_string().chars().take(2_000).collect()),
                                tail: String::new(),
                                log_truncated: false,
                            },
                            deps.clock.now_epoch_ms().as_i64(),
                        )
                        .log_warn_if_err("automation.record_spawn_failed");
                    wake_notify.notify_one();
                    done_tx
                        .send(true)
                        .log_trace_if_err("automation.run_done_signal");
                    return;
                }
            };

            let child_pid = child.id();
            if let Some(pid) = child_pid {
                deps.automation_store
                    .record_run_pid(&scope, &wait_id, pid, deps.clock.now_epoch_ms().as_i64())
                    .log_warn_if_err("automation.record_run_pid");
            }

            let mut stdout = child.stdout.take();
            let mut stderr = child.stderr.take();
            let shared_buf = Arc::new(Mutex::new(ManagedRunOutputState {
                tail: Vec::new(),
                bytes_written: 0,
                truncated: false,
                log_file,
            }));

            let out_buf = Arc::clone(&shared_buf);
            let mut stdout_task = spawner_inner.spawn_tracked(async move {
                if let Some(mut r) = stdout.take() {
                    let mut chunk = [0u8; 4096];
                    while let Ok(n) = r.read(&mut chunk).await {
                        if n == 0 {
                            break;
                        }
                        append_run_output(&out_buf, &chunk[..n]);
                    }
                }
            });

            let err_buf = Arc::clone(&shared_buf);
            let mut stderr_task = spawner_inner.spawn_tracked(async move {
                if let Some(mut r) = stderr.take() {
                    let mut chunk = [0u8; 4096];
                    while let Ok(n) = r.read(&mut chunk).await {
                        if n == 0 {
                            break;
                        }
                        append_run_output(&err_buf, &chunk[..n]);
                    }
                }
            });

            let wait_outcome = if *cancel_rx.borrow_and_update() || scope_cancel.is_cancelled() {
                None
            } else {
                tokio::select! {
                    biased;
                    _ = scope_cancel.cancelled() => None,
                    changed = cancel_rx.changed() => {
                        if changed.is_ok() && *cancel_rx.borrow_and_update() {
                            None
                        } else {
                            Some(child.wait().await)
                        }
                    }
                    status_res = child.wait() => Some(status_res),
                }
            };

            match wait_outcome {
                Some(status_res) => {
                    if tokio::time::timeout(POST_EXIT_PIPE_DRAIN_TIMEOUT, &mut stdout_task)
                        .await
                        .is_err()
                    {
                        stdout_task.abort();
                    }
                    if tokio::time::timeout(POST_EXIT_PIPE_DRAIN_TIMEOUT, &mut stderr_task)
                        .await
                        .is_err()
                    {
                        stderr_task.abort();
                    }
                    registry.remove_if_gen(&wait_id, run_gen);
                    let ended_at = deps.clock.now_epoch_ms().as_i64();
                    let (tail_bytes, truncated) = {
                        let mut guard = shared_buf.lock();
                        if let Some(ref mut f) = guard.log_file {
                            f.flush().log_trace_if_err("automation.log_flush");
                        }
                        (guard.tail.clone(), guard.truncated)
                    };
                    let tail = String::from_utf8_lossy(&tail_bytes)
                        .trim_start_matches('\u{fffd}')
                        .to_string();
                    let exit = match status_res {
                        Ok(st) => AutomationRunExit {
                            ended_at,
                            outcome: AutomationRunOutcome::Exited,
                            exit_code: st.code(),
                            signal: extract_unix_signal(&st),
                            error: None,
                            tail,
                            log_truncated: truncated,
                        },
                        Err(err) => AutomationRunExit {
                            ended_at,
                            outcome: AutomationRunOutcome::SpawnFailed,
                            exit_code: None,
                            signal: None,
                            error: Some(err.to_string()),
                            tail,
                            log_truncated: truncated,
                        },
                    };
                    deps.automation_store
                        .record_run_exit(&scope, &wait_id, &exit, ended_at)
                        .log_warn_if_err("automation.record_run_exit");
                    wake_notify.notify_one();
                }
                None => {
                    terminate_process_group(child_pid).await;
                    child
                        .kill()
                        .await
                        .log_trace_if_err("automation.cancel_kill");
                    child
                        .wait()
                        .await
                        .log_trace_if_err("automation.cancel_wait");
                    stdout_task.abort();
                    stderr_task.abort();
                    registry.remove_if_gen(&wait_id, run_gen);
                }
            }
            done_tx
                .send(true)
                .log_trace_if_err("automation.run_done_signal");
        }));
    }
}

#[cfg(unix)]
fn extract_unix_signal(status: &std::process::ExitStatus) -> Option<String> {
    use std::os::unix::process::ExitStatusExt;
    status.signal().map(|sig| format!("SIG{sig}"))
}

#[cfg(not(unix))]
fn extract_unix_signal(_status: &std::process::ExitStatus) -> Option<String> {
    None
}

fn open_private_log_file(log_path: &Path) -> Option<File> {
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(log_path).ok()
}

fn append_run_output(state: &Arc<Mutex<ManagedRunOutputState>>, chunk: &[u8]) {
    let mut guard = state.lock();
    guard.tail.extend_from_slice(chunk);
    if guard.tail.len() > MANAGED_RUN_TAIL_BYTES {
        let drop_len = guard.tail.len() - MANAGED_RUN_TAIL_BYTES;
        guard.tail.drain(0..drop_len);
    }
    if guard.truncated {
        return;
    }
    let next_len = guard.bytes_written.saturating_add(chunk.len());
    if next_len > MANAGED_RUN_LOG_LIMIT_BYTES {
        guard.truncated = true;
        if let Some(ref mut file) = guard.log_file {
            writeln!(
                file,
                "\n[Lody: log limit of {MANAGED_RUN_LOG_LIMIT_BYTES} bytes reached]"
            )
            .log_trace_if_err("automation.log_limit_write");
        }
    } else {
        guard.bytes_written = next_len;
        if let Some(ref mut file) = guard.log_file {
            file.write_all(chunk)
                .log_trace_if_err("automation.log_chunk_write");
        }
    }
}

fn prune_old_logs(dir: &Path, now_ms: i64) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("log") {
            continue;
        }
        if let Ok(meta) = entry.metadata()
            && let Ok(modified) = meta.modified()
            && let Ok(dur) = modified.duration_since(std::time::UNIX_EPOCH)
        {
            let mtime_ms = i64::try_from(dur.as_millis()).unwrap_or(now_ms);
            if now_ms.saturating_sub(mtime_ms) > MANAGED_RUN_LOG_RETENTION_MS {
                fs::remove_file(path).log_trace_if_err("automation.prune_old_log");
            }
        }
    }
}

pub fn resolve_contained_workdir(root: &Path, relative_cwd: Option<&str>) -> PortResult<PathBuf> {
    let rel = relative_cwd.unwrap_or(".");
    if Path::new(rel).is_absolute() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "AUTOMATION_EXEC_INVALID_CWD",
        ));
    }
    let canonical_root = root
        .canonicalize()
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "AUTOMATION_EXEC_INVALID_CWD"))?;
    let candidate = canonical_root
        .join(rel)
        .canonicalize()
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "AUTOMATION_EXEC_INVALID_CWD"))?;
    if !candidate.starts_with(&canonical_root) || !candidate.is_dir() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "AUTOMATION_EXEC_INVALID_CWD",
        ));
    }
    Ok(candidate)
}

struct ActiveCheckGuard {
    set: Arc<Mutex<HashSet<String>>>,
    wait_id: String,
}

impl Drop for ActiveCheckGuard {
    fn drop(&mut self) {
        self.set.lock().remove(&self.wait_id);
    }
}

struct RuntimeAutomationHostOps {
    deps: Arc<DaemonDependencies>,
    scope: AutomationWorkspaceScope,
    session_id: SessionId,
    now_ms: i64,
    workdir: Option<PathBuf>,
    command_env: BTreeMap<String, String>,
    session_meta: Option<SessionMetaSnapshot>,
    session_read_json: Value,
    session_group_json: Value,
}

fn ensure_empty_read_params(resource: &str, query: &Value) -> PortResult<()> {
    match query {
        Value::Null => Ok(()),
        Value::Object(map) if map.is_empty() => Ok(()),
        _ => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("AUTOMATION_INVALID_READ_PARAMETERS:{resource}"),
        )),
    }
}

fn parse_events_read_params(query: &Value) -> PortResult<(Option<i64>, usize)> {
    match query {
        Value::Null => Ok((None, 50)),
        Value::Object(map) => {
            let mut since = None;
            let mut limit = 50usize;
            for (k, v) in map {
                match k.as_str() {
                    "since" => {
                        if !v.is_null() {
                            let ts = v.as_i64().filter(|n| *n >= 0).ok_or_else(|| {
                                PortError::new(
                                    PortErrorKind::InvalidInput,
                                    "AUTOMATION_INVALID_READ_PARAMETERS:events",
                                )
                            })?;
                            since = Some(ts);
                        }
                    }
                    "limit" => {
                        if !v.is_null() {
                            let raw =
                                v.as_u64()
                                    .filter(|n| (1..=100).contains(n))
                                    .ok_or_else(|| {
                                        PortError::new(
                                            PortErrorKind::InvalidInput,
                                            "AUTOMATION_INVALID_READ_PARAMETERS:events",
                                        )
                                    })?;
                            limit = raw as usize;
                        }
                    }
                    _ => {
                        return Err(PortError::new(
                            PortErrorKind::InvalidInput,
                            "AUTOMATION_INVALID_READ_PARAMETERS:events",
                        ));
                    }
                }
            }
            Ok((since, limit))
        }
        _ => Err(PortError::new(
            PortErrorKind::InvalidInput,
            "AUTOMATION_INVALID_READ_PARAMETERS:events",
        )),
    }
}

pub(crate) struct UnwrappedCheckpoint<'a> {
    pub(crate) data: &'a serde_json::Map<String, Value>,
    pub(crate) observed_at: Option<i64>,
    pub(crate) revision: Option<&'a str>,
}

pub(crate) fn unwrap_source_checkpoint(cp: &Value) -> Option<UnwrappedCheckpoint<'_>> {
    let outer = cp.as_object()?;
    let data = outer
        .get("data")
        .and_then(Value::as_object)
        .unwrap_or(outer);
    let observed_at = outer
        .get("observedAt")
        .and_then(Value::as_i64)
        .or_else(|| data.get("updatedAt").and_then(Value::as_i64))
        .or_else(|| data.get("providerUpdatedAt").and_then(Value::as_i64));
    let revision = outer
        .get("revision")
        .and_then(Value::as_str)
        .or_else(|| data.get("revision").and_then(Value::as_str));
    Some(UnwrappedCheckpoint {
        data,
        observed_at,
        revision,
    })
}

impl RuntimeAutomationHostOps {
    fn read_pull_requests(&self) -> PortResult<AutomationReadObservation> {
        let links = self
            .session_meta
            .as_ref()
            .map(|m| m.linked_pull_requests.as_slice())
            .unwrap_or(&[]);
        let mut out = Vec::with_capacity(links.len());
        let mut oldest_observed_at: Option<i64> = None;

        for link in links {
            let parsed = parse_pull_request_url(&link.url);
            let cp_id = pull_request_checkpoint_id(&self.session_id.0, &link.url);
            let cp = self
                .deps
                .automation_store
                .read_source_checkpoint(&self.scope, &cp_id)?;
            let unwrapped = cp.as_ref().and_then(unwrap_source_checkpoint);
            let cp_obj = unwrapped.as_ref().map(|u| u.data);
            let observed_ts = unwrapped.as_ref().and_then(|u| u.observed_at);
            let updated_at = cp_obj
                .and_then(|o| o.get("updatedAt").or_else(|| o.get("providerUpdatedAt")))
                .and_then(Value::as_i64)
                .or(observed_ts);
            if let Some(ts) = observed_ts.or(updated_at) {
                oldest_observed_at = Some(oldest_observed_at.map_or(ts, |cur| cur.min(ts)));
            }
            let repository = cp_obj
                .and_then(|o| o.get("repository").or_else(|| o.get("repoFullName")))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .or_else(|| parsed.as_ref().map(|(_, _, r, _)| r.clone()));
            let pr_number = cp_obj
                .and_then(|o| o.get("prNumber"))
                .and_then(Value::as_u64)
                .or_else(|| parsed.as_ref().map(|(_, _, _, n)| *n));
            let state = cp_obj
                .and_then(|o| o.get("state").or_else(|| o.get("status")))
                .and_then(Value::as_str)
                .unwrap_or(link.status.as_str());
            let draft = cp_obj
                .and_then(|o| o.get("draft"))
                .and_then(Value::as_bool)
                .unwrap_or_else(|| state == "draft" || link.status == "draft");
            let merged = cp_obj
                .and_then(|o| o.get("merged"))
                .and_then(Value::as_bool)
                .unwrap_or_else(|| state == "merged" || link.status == "merged");
            let head_sha = cp_obj
                .and_then(|o| o.get("headSha"))
                .and_then(Value::as_str);
            let branch = cp_obj.and_then(|o| o.get("branch")).and_then(Value::as_str);
            let head_repository = cp_obj
                .and_then(|o| o.get("headRepository"))
                .and_then(Value::as_str);

            out.push(json!({
                "url": link.url,
                "status": link.status,
                "observation": cp_obj.cloned().map(Value::Object),
                "linkStatus": link.status,
                "repository": repository,
                "prNumber": pr_number,
                "state": state,
                "draft": draft,
                "merged": merged,
                "headSha": head_sha,
                "branch": branch,
                "headRepository": head_repository,
                "updatedAt": updated_at,
                "observedAt": observed_ts,
            }));
        }

        Ok(AutomationReadObservation {
            value: Value::Array(out),
            observed_at: oldest_observed_at.unwrap_or(self.now_ms),
            evidence: Vec::new(),
        })
    }

    fn read_workflow_runs(&self) -> PortResult<AutomationReadObservation> {
        let links = self
            .session_meta
            .as_ref()
            .map(|m| m.linked_pull_requests.as_slice())
            .unwrap_or(&[]);
        let open_links = current_workflow_pull_requests(links);
        if open_links.is_empty() {
            return Ok(AutomationReadObservation {
                value: json!({
                    "status": "unknown",
                    "reason": "no_linked_pull_request",
                }),
                observed_at: self.now_ms,
                evidence: Vec::new(),
            });
        }

        let mut pull_requests = Vec::new();
        let mut evidence = Vec::new();
        let mut oldest_observed_at = self.now_ms;

        for link in open_links {
            let Some((_, _, parsed_repo, parsed_num)) = parse_pull_request_url(&link.url) else {
                return Ok(AutomationReadObservation {
                    value: json!({
                        "status": "unknown",
                        "reason": "current_ci_evidence_unavailable",
                    }),
                    observed_at: self.now_ms,
                    evidence: Vec::new(),
                });
            };
            let pr_cp_id = pull_request_checkpoint_id(&self.session_id.0, &link.url);
            let Some(pr_cp) = self
                .deps
                .automation_store
                .read_source_checkpoint(&self.scope, &pr_cp_id)?
            else {
                return Ok(AutomationReadObservation {
                    value: json!({
                        "status": "unknown",
                        "reason": "current_ci_evidence_unavailable",
                    }),
                    observed_at: self.now_ms,
                    evidence: Vec::new(),
                });
            };
            let Some(UnwrappedCheckpoint {
                data: pr_obj,
                observed_at: Some(pr_updated_at),
                ..
            }) = unwrap_source_checkpoint(&pr_cp)
            else {
                return Ok(AutomationReadObservation {
                    value: json!({
                        "status": "unknown",
                        "reason": "current_ci_evidence_unavailable",
                    }),
                    observed_at: self.now_ms,
                    evidence: Vec::new(),
                });
            };
            if self.now_ms.saturating_sub(pr_updated_at) > WORKFLOW_OBSERVATION_FRESHNESS_MS {
                return Ok(AutomationReadObservation {
                    value: json!({
                        "status": "unknown",
                        "reason": "current_ci_evidence_unavailable",
                    }),
                    observed_at: pr_updated_at,
                    evidence: Vec::new(),
                });
            }
            let pr_state = pr_obj
                .get("state")
                .or_else(|| pr_obj.get("status"))
                .and_then(Value::as_str)
                .unwrap_or(link.status.as_str());
            let pr_merged = pr_obj
                .get("merged")
                .and_then(Value::as_bool)
                .unwrap_or_else(|| pr_state == "merged");
            if pr_merged || !matches!(pr_state, "open" | "draft") {
                continue;
            }
            let Some(head_sha) = pr_obj
                .get("headSha")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                return Ok(AutomationReadObservation {
                    value: json!({
                        "status": "unknown",
                        "reason": "current_ci_evidence_unavailable",
                    }),
                    observed_at: pr_updated_at,
                    evidence: Vec::new(),
                });
            };
            let repository = pr_obj
                .get("repository")
                .or_else(|| pr_obj.get("repoFullName"))
                .and_then(Value::as_str)
                .unwrap_or(parsed_repo.as_str());
            if let Some(head_repo) = pr_obj.get("headRepository").and_then(Value::as_str)
                && !head_repo.eq_ignore_ascii_case(repository)
            {
                return Ok(AutomationReadObservation {
                    value: json!({
                        "status": "unknown",
                        "reason": "current_ci_evidence_unavailable",
                    }),
                    observed_at: pr_updated_at,
                    evidence: Vec::new(),
                });
            }
            let pr_number = pr_obj
                .get("prNumber")
                .and_then(Value::as_u64)
                .unwrap_or(parsed_num);

            let wf_source_id = workflow_checkpoint_id(&self.session_id.0, repository, head_sha);
            let Some(wf_cp) = self
                .deps
                .automation_store
                .read_source_checkpoint(&self.scope, &wf_source_id)?
            else {
                return Ok(AutomationReadObservation {
                    value: json!({
                        "status": "unknown",
                        "reason": "current_ci_evidence_unavailable",
                    }),
                    observed_at: pr_updated_at,
                    evidence: Vec::new(),
                });
            };
            let Some(UnwrappedCheckpoint {
                data: wf_obj,
                observed_at: Some(wf_updated_at),
                revision: wf_rev,
            }) = unwrap_source_checkpoint(&wf_cp)
            else {
                return Ok(AutomationReadObservation {
                    value: json!({
                        "status": "unknown",
                        "reason": "current_ci_evidence_unavailable",
                    }),
                    observed_at: pr_updated_at,
                    evidence: Vec::new(),
                });
            };
            if self.now_ms.saturating_sub(wf_updated_at) > WORKFLOW_OBSERVATION_FRESHNESS_MS {
                return Ok(AutomationReadObservation {
                    value: json!({
                        "status": "unknown",
                        "reason": "current_ci_evidence_unavailable",
                    }),
                    observed_at: wf_updated_at,
                    evidence: Vec::new(),
                });
            }
            if let Some(wf_sha) = wf_obj.get("headSha").and_then(Value::as_str)
                && wf_sha != head_sha
            {
                return Ok(AutomationReadObservation {
                    value: json!({
                        "status": "unknown",
                        "reason": "current_ci_evidence_unavailable",
                    }),
                    observed_at: wf_updated_at,
                    evidence: Vec::new(),
                });
            }
            if wf_obj
                .get("gap")
                .is_some_and(|g| !g.is_null() && g != &Value::Bool(false))
            {
                return Ok(AutomationReadObservation {
                    value: json!({
                        "status": "unknown",
                        "reason": "workflow_coverage_incomplete",
                    }),
                    observed_at: wf_updated_at,
                    evidence: Vec::new(),
                });
            }
            let repository_lower = repository.to_ascii_lowercase();
            let run_default_repository = wf_obj
                .get("repository")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_ascii_lowercase)
                .unwrap_or_else(|| repository_lower.clone());
            let pr_branch = pr_obj
                .get("branch")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            let raw_runs: Vec<(Option<u64>, &Value)> = match wf_obj.get("runs") {
                Some(Value::Array(arr)) => arr.iter().map(|item| (None, item)).collect(),
                Some(Value::Object(map)) => map
                    .iter()
                    .map(|(key, item)| (key.parse::<u64>().ok(), item))
                    .collect(),
                _ => {
                    return Ok(AutomationReadObservation {
                        value: json!({
                            "status": "unknown",
                            "reason": "current_ci_evidence_unavailable",
                        }),
                        observed_at: wf_updated_at,
                        evidence: Vec::new(),
                    });
                }
            };
            let mut runs: Vec<Value> = raw_runs
                .into_iter()
                .filter(|(_, item)| {
                    workflow_run_matches_pr(item, head_sha, &repository_lower, pr_number, pr_branch)
                })
                .filter_map(|(fallback_id, item)| {
                    project_workflow_run(item, fallback_id, &run_default_repository, head_sha)
                })
                .collect();
            runs.sort_by_key(|run| {
                (
                    run.get("runId")
                        .or_else(|| run.get("id"))
                        .and_then(Value::as_u64)
                        .unwrap_or(u64::MAX),
                    run.get("attempt")
                        .or_else(|| run.get("runAttempt"))
                        .and_then(Value::as_u64)
                        .unwrap_or(0),
                )
            });
            if runs.is_empty() {
                return Ok(AutomationReadObservation {
                    value: json!({
                        "status": "unknown",
                        "reason": "workflow_coverage_incomplete",
                    }),
                    observed_at: wf_updated_at,
                    evidence: Vec::new(),
                });
            }
            let revision = wf_rev
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("{head_sha}:{wf_updated_at}"));

            oldest_observed_at = oldest_observed_at.min(pr_updated_at).min(wf_updated_at);
            evidence.push(AutomationEvidenceEntry {
                source_id: wf_source_id,
                revision,
                session_id: self.session_id.0.clone(),
                pr_url: link.url.clone(),
                repository: repository.to_string(),
                head_sha: head_sha.to_string(),
            });
            pull_requests.push(json!({
                "url": link.url,
                "prUrl": link.url,
                "repository": repository_lower,
                "prNumber": pr_number,
                "headSha": head_sha,
                "runs": runs,
            }));
        }

        if pull_requests.is_empty() {
            return Ok(AutomationReadObservation {
                value: json!({
                    "status": "unknown",
                    "reason": "no_linked_pull_request",
                }),
                observed_at: self.now_ms,
                evidence: Vec::new(),
            });
        }

        Ok(AutomationReadObservation {
            value: json!({
                "status": "observed",
                "pullRequests": pull_requests,
            }),
            observed_at: oldest_observed_at,
            evidence,
        })
    }
}

impl AutomationHostOps for RuntimeAutomationHostOps {
    fn read_resource(
        &self,
        resource: &str,
        query: &Value,
    ) -> PortResult<AutomationReadObservation> {
        match resource {
            "session" => {
                ensure_empty_read_params(resource, query)?;
                Ok(AutomationReadObservation {
                    value: self.session_read_json.clone(),
                    observed_at: self.now_ms,
                    evidence: Vec::new(),
                })
            }
            "session.group" => {
                ensure_empty_read_params(resource, query)?;
                Ok(AutomationReadObservation {
                    value: self.session_group_json.clone(),
                    observed_at: self.now_ms,
                    evidence: Vec::new(),
                })
            }
            "events" => {
                let (since, limit) = parse_events_read_params(query)?;
                let items = self.deps.automation_store.read_session_events(
                    &self.scope,
                    &self.session_id,
                    since.unwrap_or(0),
                    limit,
                )?;
                Ok(AutomationReadObservation {
                    value: Value::Array(items),
                    observed_at: self.now_ms,
                    evidence: Vec::new(),
                })
            }
            "provider.capacity" => {
                ensure_empty_read_params(resource, query)?;
                let binding_id = self
                    .session_meta
                    .as_ref()
                    .and_then(|m| m.agent_config_id.as_deref());
                let binding_fp = self
                    .session_meta
                    .as_ref()
                    .and_then(|m| m.agent_config_fingerprint.as_deref());
                let snap = match binding_id {
                    Some(bid) if !bid.is_empty() => self
                        .deps
                        .automation_store
                        .read_capacity_snapshot(&self.scope, bid)?,
                    _ => None,
                };
                let (val, observed_at) = evaluate_capacity_observation(
                    snap.as_ref(),
                    binding_id,
                    binding_fp,
                    self.now_ms,
                );
                Ok(AutomationReadObservation {
                    value: val,
                    observed_at,
                    evidence: Vec::new(),
                })
            }
            "github.pullRequests" => {
                ensure_empty_read_params(resource, query)?;
                self.read_pull_requests()
            }
            "github.workflowRuns" => {
                ensure_empty_read_params(resource, query)?;
                self.read_workflow_runs()
            }
            other => Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("AUTOMATION_UNKNOWN_READ_RESOURCE:{other}"),
            )),
        }
    }

    fn session_workdir(&self) -> Option<PathBuf> {
        self.workdir.clone()
    }

    fn command_env(&self) -> BTreeMap<String, String> {
        self.command_env.clone()
    }
}

pub fn build_sanitized_automation_env(
    deps: &DaemonDependencies,
    session_id: &SessionId,
    extra: Option<&BTreeMap<String, String>>,
) -> BTreeMap<String, String> {
    let base = (deps.terminal_env_builder)(&session_id.0);
    let mut env = BTreeMap::new();
    for key in [
        "PATH",
        "HOME",
        "USERPROFILE",
        "SystemRoot",
        "TMPDIR",
        "TEMP",
        "TMP",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
    ] {
        if let Some(val) = base.get(key) {
            env.insert(key.to_string(), val.clone());
        }
    }
    if let Some(overrides) = extra {
        for (k, v) in overrides {
            env.insert(k.clone(), v.clone());
        }
    }
    env
}

async fn build_single_session_read_entry(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    meta_opt: Option<&SessionMetaSnapshot>,
    now_ms: i64,
) -> (Value, bool, Option<&'static str>) {
    let status_json = runtime
        .build_automation_session_snapshot(workspace_id, session_id, now_ms)
        .await;
    let exec_state = status_json
        .get("executionState")
        .and_then(Value::as_str)
        .unwrap_or("idle");
    let phase_str = status_json
        .get("phase")
        .and_then(Value::as_str)
        .unwrap_or("idle");

    let live_paused = match runtime.session_handle(workspace_id, session_id) {
        Some(handle) => handle.inspect_inbox_paused().await.unwrap_or(false),
        None => false,
    };
    let dp_opt = runtime.data_plane_slot.read().clone();
    let dp_meta = dp_opt
        .as_ref()
        .and_then(|dp| dp.read_session_meta_entry(workspace_id, &session_id.0).ok())
        .flatten();
    let archived = dp_meta
        .as_ref()
        .is_some_and(|m| m.is_deleted || m.is_archived)
        || meta_opt.is_some_and(|m| m.deleted || m.status == SessionRunStatus::Archived);
    let stopped = live_paused || meta_opt.is_some_and(|m| m.queue_paused);
    let latest_input = dp_meta
        .as_ref()
        .and_then(|m| m.latest_user_msg_id.clone())
        .or_else(|| {
            meta_opt
                .and_then(|m| m.latest_user_msg_id.as_ref())
                .map(|t| t.0.clone())
        })
        .map(Value::String)
        .unwrap_or(Value::Null);
    let last_handled = dp_meta
        .as_ref()
        .and_then(|m| m.last_handled_user_msg_id.clone())
        .or_else(|| {
            meta_opt
                .and_then(|m| m.last_handled_user_msg_id.as_ref())
                .map(|t| t.0.clone())
        })
        .map(Value::String)
        .unwrap_or(Value::Null);

    let session_read = json!({
        "id": session_id.0,
        "latestInputId": latest_input,
        "lastHandledInputId": last_handled,
        "archived": archived,
        "stopped": stopped,
        "executionState": exec_state,
        "phase": phase_str,
    });

    if exec_state != "idle" {
        return (session_read, false, Some("session_work_active"));
    }
    if dp_meta.as_ref().is_some_and(|m| {
        !m.is_deleted
            && !m.is_archived
            && (m.processing_user_msg_id.is_some()
                || (m.latest_user_msg_id.is_some()
                    && m.latest_user_msg_id != m.last_handled_user_msg_id))
    }) {
        return (session_read, false, Some("input_pending"));
    }
    let mq_pending = !stopped
        && dp_opt.as_ref().is_some_and(|dp| {
            dp.read_loro_session_mq_entries(workspace_id, &session_id.0)
                .ok()
                .is_some_and(|entries| !entries.is_empty())
        });
    let queued_pending =
        mq_pending || meta_opt.is_some_and(|m| !m.queue_paused && m.queued_count > 0);
    if queued_pending {
        return (session_read, false, Some("queue_pending"));
    }
    (session_read, true, None)
}

async fn build_session_read_views(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    now_ms: i64,
) -> (Option<SessionMetaSnapshot>, Value, Value) {
    let mut meta_opt = runtime
        .deps
        .engine
        .read_session_meta(workspace_id, session_id)
        .ok()
        .flatten();
    if let Some(meta) = meta_opt.as_mut()
        && let Ok(Some(links)) = runtime
            .deps
            .engine
            .read_effective_linked_pull_requests(workspace_id, session_id)
    {
        meta.linked_pull_requests = links;
    }

    let root_id = meta_opt
        .as_ref()
        .map(|m| m.root_session_id.0.clone())
        .unwrap_or_else(|| session_id.0.clone());

    let (session_read, self_settled, self_reason) = build_single_session_read_entry(
        runtime,
        workspace_id,
        session_id,
        meta_opt.as_ref(),
        now_ms,
    )
    .await;

    // Collect all active owned sessions belonging to this session group/tree (root + descendant Tabs/sub-sessions).
    let mut group_member_ids: Vec<SessionId> = vec![session_id.clone()];
    let mut seen_ids: HashSet<String> = HashSet::from([session_id.0.clone()]);
    if seen_ids.insert(root_id.clone()) {
        group_member_ids.push(SessionId(root_id.clone()));
    }
    if let Some(dp) = runtime.data_plane_slot.read().clone()
        && let Ok(scan) =
            dp.scan_machine_session_lifecycle(workspace_id, &runtime.deps.machine_id.0)
    {
        let mut by_parent: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
        for info in &scan.active {
            if info.is_deleted || info.is_archived {
                continue;
            }
            if let Some(parent_id) = info
                .parent_session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                by_parent
                    .entry(parent_id)
                    .or_default()
                    .push(info.session_id.as_str());
            }
        }
        let mut queue = vec![root_id.as_str()];
        let mut visited = HashSet::from([root_id.as_str()]);
        while let Some(parent) = queue.pop() {
            if let Some(mut children) = by_parent.remove(parent) {
                children.sort_unstable();
                for child_id in children {
                    if visited.insert(child_id) {
                        if seen_ids.insert(child_id.to_string()) {
                            group_member_ids.push(SessionId(child_id.to_string()));
                        }
                        queue.push(child_id);
                    }
                }
            }
        }
    }
    if let Ok(all_metas) = runtime.deps.engine.list_session_metas(workspace_id) {
        for m in all_metas {
            if !m.deleted
                && m.status != SessionRunStatus::Archived
                && m.owner_machine_id == runtime.deps.machine_id
                && m.root_session_id.0 == root_id
                && seen_ids.insert(m.session_id.0.clone())
            {
                group_member_ids.push(m.session_id);
            }
        }
    }

    let mut sessions_json = vec![session_read.clone()];
    let mut settled = self_settled;
    let mut block_reason = self_reason;
    for member_sid in group_member_ids.into_iter().skip(1) {
        let member_meta = runtime
            .deps
            .engine
            .read_session_meta(workspace_id, &member_sid)
            .ok()
            .flatten();
        let (member_json, member_settled, member_reason) = build_single_session_read_entry(
            runtime,
            workspace_id,
            &member_sid,
            member_meta.as_ref(),
            now_ms,
        )
        .await;
        if !member_settled && settled {
            settled = false;
            block_reason = member_reason;
        }
        sessions_json.push(member_json);
    }

    let mut group_obj = serde_json::Map::new();
    group_obj.insert(
        "value".to_string(),
        Value::String(if settled { "yes" } else { "no" }.to_string()),
    );
    group_obj.insert(
        "reason".to_string(),
        Value::String(
            if settled {
                "group_settled"
            } else {
                block_reason.unwrap_or("session_work_active")
            }
            .to_string(),
        ),
    );
    group_obj.insert("rootSessionId".to_string(), Value::String(root_id));
    group_obj.insert("settled".to_string(), Value::Bool(settled));
    group_obj.insert("sessions".to_string(), Value::Array(sessions_json));

    (meta_opt, session_read, Value::Object(group_obj))
}

#[allow(clippy::too_many_arguments)]
pub async fn tick_workspace_automations(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    spawner: &TaskSpawner,
    managed_runs: &Arc<ManagedRunRegistry>,
    active_checks: &Arc<Mutex<HashSet<String>>>,
    wake_notify: &Arc<Notify>,
    startup_reconciled: &mut bool,
    now_ms: i64,
) -> PortResult<Option<i64>> {
    if runtime.deps.storage_lease_mode != StorageLeaseMode::OnlineHost {
        return Ok(None);
    }
    let scope = AutomationWorkspaceScope {
        machine_id: runtime.deps.machine_id.clone(),
        workspace_id: workspace_id.clone(),
    };
    let deps_init = Arc::clone(&runtime.deps);
    let scope_init = scope.clone();
    let already_reconciled = *startup_reconciled;
    let (now_reconciled, due_opt) = tokio::task::spawn_blocking(move || -> PortResult<_> {
        let mut reconciled = already_reconciled;
        if !reconciled {
            match deps_init
                .automation_store
                .orphan_started_runs(&scope_init, now_ms)
            {
                Ok(_) => reconciled = true,
                Err(err) if err.kind == PortErrorKind::Unavailable => {
                    return Ok((reconciled, None));
                }
                Err(err) => return Err(err),
            }
            deps_init
                .automation_store
                .prune_terminal_waits(
                    &scope_init,
                    now_ms.saturating_sub(TERMINAL_WAIT_RETENTION_MS),
                )
                .log_warn_if_err("automation.prune_terminal_waits");
        }
        let due = match deps_init
            .automation_store
            .due_waits(&scope_init, now_ms, 32)
        {
            Ok(rows) => rows,
            Err(err) if err.kind == PortErrorKind::Unavailable => return Ok((reconciled, None)),
            Err(err) => return Err(err),
        };
        Ok((reconciled, Some(due)))
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

    *startup_reconciled = now_reconciled;
    let Some(due) = due_opt else {
        return Ok(None);
    };

    for candidate in due {
        {
            let mut guard = active_checks.lock();
            if !guard.insert(candidate.id.clone()) {
                continue;
            }
        }
        let _active_guard = ActiveCheckGuard {
            set: Arc::clone(active_checks),
            wait_id: candidate.id.clone(),
        };

        let deps_claim = Arc::clone(&runtime.deps);
        let scope_claim = scope.clone();
        let cand_id = candidate.id.clone();
        let claimed_opt = tokio::task::spawn_blocking(move || -> PortResult<_> {
            let Some(claimed) =
                deps_claim
                    .automation_store
                    .claim_wait(&scope_claim, &cand_id, now_ms)?
            else {
                return Ok(None);
            };
            if claimed.expires_at.is_some_and(|exp| exp <= now_ms) {
                deps_claim
                    .automation_store
                    .expire_wait(&scope_claim, &claimed.id, now_ms)?;
                return Ok(None);
            }
            if claimed.run.is_none() && claimed.program.is_none() {
                deps_claim
                    .automation_store
                    .expire_wait(&scope_claim, &claimed.id, now_ms)?;
                return Ok(None);
            }
            Ok(Some(claimed))
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

        let Some(claimed) = claimed_opt else {
            continue;
        };

        if claimed.run.is_some() {
            evaluate_claimed_managed_run(
                runtime,
                &scope,
                &claimed,
                spawner,
                managed_runs,
                wake_notify,
                now_ms,
            )
            .await?;
            continue;
        }

        let Some(program) = claimed.program.clone() else {
            continue;
        };

        let workdir = runtime
            .resolve_automation_session_workdir(workspace_id, &claimed.session_id)
            .await;
        let (session_meta, session_read_json, session_group_json) =
            build_session_read_views(runtime, workspace_id, &claimed.session_id, now_ms).await;
        let command_env = build_sanitized_automation_env(&runtime.deps, &claimed.session_id, None);
        let host_ops: Arc<dyn AutomationHostOps> = Arc::new(RuntimeAutomationHostOps {
            deps: Arc::clone(&runtime.deps),
            scope: scope.clone(),
            session_id: claimed.session_id.clone(),
            now_ms,
            workdir,
            command_env,
            session_meta,
            session_read_json,
            session_group_json,
        });
        let eval_ctx = AutomationProgramContext {
            session_id: claimed.session_id.clone(),
            workspace_id: workspace_id.clone(),
            now_ms,
        };
        let sandbox = Arc::clone(&runtime.deps.automation_sandbox);
        let eval_future = tokio::task::spawn_blocking(move || {
            sandbox.evaluate_program(&program, &eval_ctx, host_ops)
        });
        let eval_res = match claimed.expires_at {
            Some(exp) => {
                let remaining_ms = exp.saturating_sub(now_ms).max(1) as u64;
                match tokio::time::timeout(Duration::from_millis(remaining_ms), eval_future).await {
                    Ok(joined) => joined
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
                    Err(_) => Err(PortError::new(
                        PortErrorKind::Timeout,
                        "AUTOMATION_CHECK_TIMEOUT",
                    )),
                }
            }
            None => eval_future
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
        };

        let (check_input, reads, evidence) = match eval_res {
            Ok(eval) => match eval.matched {
                Some(m) => (
                    WaitCheckInput::Matched {
                        resume_text: m.resume_text,
                        payload: m.payload,
                    },
                    eval.reads,
                    eval.evidence,
                ),
                None => (WaitCheckInput::NotReady, eval.reads, eval.evidence),
            },
            Err(err) => (
                WaitCheckInput::CheckFailed {
                    error_message: err.message,
                },
                Vec::new(),
                Vec::new(),
            ),
        };

        let completion = AutomationWaitCompletion {
            wait_id: claimed.id.clone(),
            reads,
            evidence,
            now_ms,
        };
        let cancel_immediately = match &check_input {
            WaitCheckInput::CheckFailed { error_message } => {
                error_message.contains("AUTOMATION_SESSION_ARCHIVED")
                    || error_message.contains("AUTOMATION_SESSION_UNAVAILABLE")
            }
            _ => false,
        };
        if cancel_immediately {
            let deps_cancel = Arc::clone(&runtime.deps);
            let scope_cancel = scope.clone();
            let wait_id = claimed.id.clone();
            tokio::task::spawn_blocking(move || -> PortResult<()> {
                drop(
                    deps_cancel
                        .automation_store
                        .cancel_item(&scope_cancel, &wait_id, now_ms)?,
                );
                Ok(())
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
            continue;
        }
        let immediate_terminal_err = match &check_input {
            WaitCheckInput::CheckFailed { error_message } => {
                error_message.contains("AUTOMATION_RESULT_WITHOUT_OBSERVATION")
                    || error_message.contains("AUTOMATION_CHECK_INPUT_INVALID")
                    || error_message.contains("AUTOMATION_PROGRAM_INVALID")
            }
            _ => false,
        };
        let decision = if immediate_terminal_err {
            if claimed.expires_at.is_some_and(|exp| exp <= now_ms) {
                WaitTransitionDecision::Expire
            } else {
                let last_error = match check_input {
                    WaitCheckInput::CheckFailed { error_message } => {
                        error_message.chars().take(2_000).collect()
                    }
                    _ => String::new(),
                };
                WaitTransitionDecision::FinalizeFailed {
                    consecutive_errors: claimed.consecutive_errors.saturating_add(1),
                    last_error,
                }
            }
        } else {
            decide_wait_transition(
                now_ms,
                claimed.interval_ms,
                claimed.expires_at,
                claimed.consecutive_errors,
                check_input,
            )
        };
        let deps_done = Arc::clone(&runtime.deps);
        let scope_done = scope.clone();
        let wait_id = claimed.id.clone();
        tokio::task::spawn_blocking(move || -> PortResult<()> {
            match decision {
                WaitTransitionDecision::Expire => {
                    deps_done
                        .automation_store
                        .expire_wait(&scope_done, &wait_id, now_ms)?;
                }
                WaitTransitionDecision::RescheduleWaiting {
                    next_check_at_ms,
                    last_error: None,
                    ..
                } => {
                    deps_done.automation_store.finish_wait_not_ready(
                        &scope_done,
                        &completion,
                        next_check_at_ms,
                    )?;
                }
                WaitTransitionDecision::RescheduleWaiting {
                    next_check_at_ms,
                    last_error: Some(err_msg),
                    ..
                } => {
                    deps_done.automation_store.finish_wait_error(
                        &scope_done,
                        &wait_id,
                        &err_msg,
                        false,
                        next_check_at_ms,
                        now_ms,
                    )?;
                }
                WaitTransitionDecision::FinalizeFailed { last_error, .. } => {
                    deps_done.automation_store.finish_wait_error(
                        &scope_done,
                        &wait_id,
                        &last_error,
                        true,
                        now_ms,
                        now_ms,
                    )?;
                }
                WaitTransitionDecision::FinalizeMatched {
                    resume_text,
                    payload,
                } => {
                    drop(deps_done.automation_store.finish_wait_matched(
                        &scope_done,
                        &completion,
                        &AutomationMatchResult {
                            resume_text,
                            payload,
                        },
                    )?);
                }
            }
            Ok(())
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
    }

    crate::automation_dispatch::dispatch_actionable_receipts(runtime, &scope, now_ms).await?;
    let deps_due = Arc::clone(&runtime.deps);
    tokio::task::spawn_blocking(move || deps_due.automation_store.next_due_at(&scope))
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
}

async fn evaluate_claimed_managed_run(
    runtime: &DaemonRuntime,
    scope: &AutomationWorkspaceScope,
    claimed: &AutomationWaitRecord,
    spawner: &TaskSpawner,
    managed_runs: &Arc<ManagedRunRegistry>,
    wake_notify: &Arc<Notify>,
    now_ms: i64,
) -> PortResult<()> {
    let deps_pre = Arc::clone(&runtime.deps);
    let scope_pre = scope.clone();
    let claimed_pre = claimed.clone();
    let runs_pre = Arc::clone(managed_runs);
    let run_to_launch = tokio::task::spawn_blocking(move || -> PortResult<Option<_>> {
        let latest = deps_pre
            .automation_store
            .get_wait(&scope_pre, &claimed_pre.id)?
            .unwrap_or_else(|| claimed_pre.clone());
        let Some(run) = latest.run.clone() else {
            return Ok(None);
        };

        if let Some(exit) = &run.exit {
            let summary = format_managed_run_summary(&ManagedRunSummaryInput {
                command: run.command.clone(),
                args: run.args.clone(),
                cwd: run.cwd.clone(),
                log_path: run.log_path.clone(),
                started_at_ms: run.started_at,
                pid: run.pid,
                ended_at_ms: exit.ended_at,
                outcome: match exit.outcome {
                    AutomationRunOutcome::Exited => ManagedRunExitOutcome::Exited,
                    AutomationRunOutcome::SpawnFailed => ManagedRunExitOutcome::SpawnFailed,
                    AutomationRunOutcome::Interrupted => ManagedRunExitOutcome::Interrupted,
                },
                exit_code: exit.exit_code,
                signal: exit.signal.clone(),
                error: exit.error.clone(),
                tail: exit.tail.clone(),
                log_truncated: exit.log_truncated,
            });
            drop(deps_pre.automation_store.finish_wait_matched(
                &scope_pre,
                &AutomationWaitCompletion {
                    wait_id: claimed_pre.id.clone(),
                    reads: Vec::new(),
                    evidence: Vec::new(),
                    now_ms,
                },
                &AutomationMatchResult {
                    resume_text: summary.resume_text,
                    payload: Some(summary.payload),
                },
            )?);
            return Ok(None);
        }

        if runs_pre.is_live(&claimed_pre.id) {
            deps_pre.automation_store.finish_wait_not_ready(
                &scope_pre,
                &AutomationWaitCompletion {
                    wait_id: claimed_pre.id.clone(),
                    reads: Vec::new(),
                    evidence: Vec::new(),
                    now_ms,
                },
                now_ms.saturating_add(60_000),
            )?;
            return Ok(None);
        }

        if run.started_at.is_some() {
            let interrupted_exit = AutomationRunExit {
                ended_at: now_ms,
                outcome: AutomationRunOutcome::Interrupted,
                exit_code: None,
                signal: None,
                error: None,
                tail: String::new(),
                log_truncated: false,
            };
            drop(deps_pre.automation_store.record_run_exit(
                &scope_pre,
                &claimed_pre.id,
                &interrupted_exit,
                now_ms,
            )?);
            let summary = format_managed_run_summary(&ManagedRunSummaryInput {
                command: run.command.clone(),
                args: run.args.clone(),
                cwd: run.cwd.clone(),
                log_path: run.log_path.clone(),
                started_at_ms: run.started_at,
                pid: run.pid,
                ended_at_ms: now_ms,
                outcome: ManagedRunExitOutcome::Interrupted,
                exit_code: None,
                signal: None,
                error: None,
                tail: String::new(),
                log_truncated: false,
            });
            drop(deps_pre.automation_store.finish_wait_matched(
                &scope_pre,
                &AutomationWaitCompletion {
                    wait_id: claimed_pre.id.clone(),
                    reads: Vec::new(),
                    evidence: Vec::new(),
                    now_ms,
                },
                &AutomationMatchResult {
                    resume_text: summary.resume_text,
                    payload: Some(summary.payload),
                },
            )?);
            return Ok(None);
        }

        if !deps_pre
            .automation_store
            .claim_run_start(&scope_pre, &claimed_pre.id, now_ms)?
        {
            deps_pre.automation_store.finish_wait_not_ready(
                &scope_pre,
                &AutomationWaitCompletion {
                    wait_id: claimed_pre.id.clone(),
                    reads: Vec::new(),
                    evidence: Vec::new(),
                    now_ms,
                },
                now_ms.saturating_add(60_000),
            )?;
            return Ok(None);
        }

        Ok(Some(run))
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

    let Some(run) = run_to_launch else {
        return Ok(());
    };

    let root_opt = runtime
        .resolve_automation_session_workdir(&scope.workspace_id, &claimed.session_id)
        .await;
    let resolved_cwd = match root_opt {
        Some(root) => resolve_contained_workdir(&root, run.cwd.as_deref()),
        None => Err(PortError::new(
            PortErrorKind::Unavailable,
            "AUTOMATION_EXEC_WORKSPACE_UNAVAILABLE",
        )),
    };

    match resolved_cwd {
        Ok(cwd) => {
            let env = build_sanitized_automation_env(
                &runtime.deps,
                &claimed.session_id,
                run.env.as_ref(),
            );
            managed_runs.spawn_managed_run(
                spawner,
                Arc::clone(&runtime.deps),
                Arc::clone(wake_notify),
                ManagedRunLaunchSpec {
                    scope: scope.clone(),
                    wait_id: claimed.id.clone(),
                    command: run.command.clone(),
                    args: run.args.clone(),
                    cwd,
                    env,
                    log_path: PathBuf::from(&run.log_path),
                    tonbo_hold: Some(Arc::clone(&runtime.tonbo_hold)),
                },
            );
            let deps_post = Arc::clone(&runtime.deps);
            let scope_post = scope.clone();
            let wait_id = claimed.id.clone();
            tokio::task::spawn_blocking(move || {
                deps_post.automation_store.finish_wait_not_ready(
                    &scope_post,
                    &AutomationWaitCompletion {
                        wait_id,
                        reads: Vec::new(),
                        evidence: Vec::new(),
                        now_ms,
                    },
                    now_ms.saturating_add(60_000),
                )
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
        }
        Err(err) => {
            lody_telemetry::tracing::warn!(
                workspace_id = %scope.workspace_id.0,
                wait_id = %claimed.id,
                command = %run.command,
                error = %err.message,
                "automation managed run preparation failed"
            );
            let deps_fail = Arc::clone(&runtime.deps);
            let scope_fail = scope.clone();
            let wait_id = claimed.id.clone();
            tokio::task::spawn_blocking(move || -> PortResult<()> {
                let failed_exit = AutomationRunExit {
                    ended_at: now_ms,
                    outcome: AutomationRunOutcome::SpawnFailed,
                    exit_code: None,
                    signal: None,
                    error: Some(err.message.clone()),
                    tail: String::new(),
                    log_truncated: false,
                };
                drop(deps_fail.automation_store.record_run_exit(
                    &scope_fail,
                    &wait_id,
                    &failed_exit,
                    now_ms,
                )?);
                let summary = format_managed_run_summary(&ManagedRunSummaryInput {
                    command: run.command,
                    args: run.args,
                    cwd: run.cwd,
                    log_path: run.log_path,
                    started_at_ms: Some(now_ms),
                    pid: None,
                    ended_at_ms: now_ms,
                    outcome: ManagedRunExitOutcome::SpawnFailed,
                    exit_code: None,
                    signal: None,
                    error: Some(err.message),
                    tail: String::new(),
                    log_truncated: false,
                });
                drop(deps_fail.automation_store.finish_wait_matched(
                    &scope_fail,
                    &AutomationWaitCompletion {
                        wait_id,
                        reads: Vec::new(),
                        evidence: Vec::new(),
                        now_ms,
                    },
                    &AutomationMatchResult {
                        resume_text: summary.resume_text,
                        payload: Some(summary.payload),
                    },
                )?);
                Ok(())
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
        }
    }
    Ok(())
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;

    #[test]
    fn managed_run_registry_uses_generation_to_prevent_stale_cleanup() {
        let registry = ManagedRunRegistry::default();
        let (tx1, _rx1) = watch::channel(false);
        let (done1, _drx1) = watch::channel(false);
        let gen1 = registry.next_gen.fetch_add(1, Ordering::Relaxed) + 1;
        registry.active.lock().insert(
            "wait-1".to_string(),
            ManagedRunEntry {
                gen_id: gen1,
                cancel_tx: tx1,
                done_tx: done1,
            },
        );
        let (tx2, _rx2) = watch::channel(false);
        let (done2, _drx2) = watch::channel(false);
        let gen2 = registry.next_gen.fetch_add(1, Ordering::Relaxed) + 1;
        registry.active.lock().insert(
            "wait-1".to_string(),
            ManagedRunEntry {
                gen_id: gen2,
                cancel_tx: tx2,
                done_tx: done2,
            },
        );
        assert_ne!(gen1, gen2);
        registry.remove_if_gen("wait-1", gen1);
        assert!(
            registry.is_live("wait-1"),
            "stale generation cleanup must not evict replacement run"
        );
        registry.remove_if_gen("wait-1", gen2);
        assert!(
            !registry.is_live("wait-1"),
            "matching generation cleanup must remove finished run"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn session_group_read_returns_condition_observation_and_tracks_busy_child_tab() {
        use lody_engine::{LoroEngineHub, RepoEngineClient};
        use lody_ports::{
            DataPlaneSyncPort, EnginePort, MachineId, SessionMetaSnapshot, SessionRunStatus,
            TurnId, UserId,
        };
        use std::collections::BTreeMap;

        let temp = tempfile::tempdir().expect("tempdir");
        let mid = MachineId("m-auto-group".to_string());
        let ws = WorkspaceId("ws-auto-group".to_string());
        let uid = UserId("u-auto-group".to_string());
        let parent = SessionId("s-parent".to_string());
        let child = SessionId("s-child-tab".to_string());

        let hub = LoroEngineHub::in_memory(mid.clone());
        let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));

        // Seed parent (idle) and child Tab (processing a turn -> busy).
        for (sid, root, latest, handled) in [
            (&parent, &parent, Some("t-p1"), Some("t-p1")),
            (&child, &parent, Some("t-c1"), None),
        ] {
            engine
                .upsert_session_meta(&SessionMetaSnapshot {
                    workspace_id: ws.clone(),
                    session_id: sid.clone(),
                    root_session_id: root.clone(),
                    owner_user_id: uid.clone(),
                    owner_machine_id: mid.clone(),
                    deleted: false,
                    local_project_id: None,
                    base_branch: None,
                    title: None,
                    status: SessionRunStatus::Idle,
                    queue_paused: false,
                    queued_count: 0,
                    agent_config_id: None,
                    agent_config_fingerprint: None,
                    latest_user_msg_id: latest.map(|s| TurnId(s.to_string())),
                    last_handled_user_msg_id: handled.map(|s| TurnId(s.to_string())),
                    linked_pull_requests: Vec::new(),
                })
                .unwrap();
        }
        let mut child_fields = BTreeMap::new();
        child_fields.insert("parentId".to_string(), json!(parent.0));
        child_fields.insert("processingUserMsgId".to_string(), json!("t-c1"));
        hub.update_loro_session_meta_fields(&ws, &child.0, &child_fields)
            .unwrap();

        let runtime = DaemonRuntime::with_settling_timeout(
            DaemonDependencies {
                default_cwd: temp.path().to_path_buf(),
                engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
                ..crate::test_support::noop_deps(mid.clone())
            },
            Duration::from_millis(50),
        );
        *runtime.data_plane_slot.write() = Some(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);

        // 1. While child tab is processing t-c1, parent's session.group MUST report value="no".
        let (_, _, group_busy) = build_session_read_views(&runtime, &ws, &parent, 1_000).await;
        assert_eq!(
            group_busy.get("value").and_then(Value::as_str),
            Some("no"),
            "session.group must return ConditionObservation value='no' while child tab is busy: {group_busy}"
        );
        assert_eq!(
            group_busy.get("settled").and_then(Value::as_bool),
            Some(false)
        );

        // Direct snapshot of child must also report executionState="busy" without a legacy actor handle.
        let child_snap = runtime
            .build_automation_session_snapshot(&ws, &child, 1_000)
            .await;
        assert_eq!(
            child_snap.get("executionState").and_then(Value::as_str),
            Some("busy"),
            "child session with active processingUserMsgId must report busy: {child_snap}"
        );

        // 2. Once child tab completes t-c1, session.group MUST report value="yes" & settled=true.
        let mut child_done = BTreeMap::new();
        child_done.insert("processingUserMsgId".to_string(), Value::Null);
        child_done.insert("lastHandledUserMsgId".to_string(), json!("t-c1"));
        hub.update_loro_session_meta_fields(&ws, &child.0, &child_done)
            .unwrap();

        let (_, _, group_settled) = build_session_read_views(&runtime, &ws, &parent, 2_000).await;
        assert_eq!(
            group_settled.get("value").and_then(Value::as_str),
            Some("yes"),
            "session.group must return ConditionObservation value='yes' once all members settle: {group_settled}"
        );
        assert_eq!(
            group_settled.get("settled").and_then(Value::as_bool),
            Some(true)
        );
        runtime.shutdown().await;
    }

    #[test]
    fn read_pull_requests_exposes_stable_status_and_observation_fields() {
        use lody_ports::{MachineId, UserId};
        let tmp = tempfile::tempdir().expect("tempdir");
        let auto_store = Arc::new(lody_sqlite::SqliteAutomationStore::new(
            lody_sqlite::SqliteDataLayout::new(tmp.path().join("auto")),
        ));
        let deps = Arc::new(DaemonDependencies {
            automation_store: Arc::clone(&auto_store) as Arc<dyn lody_ports::AutomationStorePort>,
            ..crate::test_support::noop_deps(MachineId("m-auto".to_string()))
        });
        let ws = WorkspaceId("ws-auto".to_string());
        let sid = SessionId("s-auto".to_string());
        let scope = AutomationWorkspaceScope {
            machine_id: deps.machine_id.clone(),
            workspace_id: ws.clone(),
        };
        let url = "https://github.com/acme/private-repo/pull/42";
        let cp_id = pull_request_checkpoint_id(&sid.0, url);
        deps.automation_store
            .write_source_checkpoint(
                &scope,
                &cp_id,
                &json!({
                    "revision": "rev-1",
                    "observedAt": 1_700_000_020_000i64,
                    "data": {
                        "repository": "acme/private-repo",
                        "prNumber": 42,
                        "state": "open",
                        "status": "open",
                        "checks": "failed",
                        "headSha": "sha_42",
                    }
                }),
            )
            .expect("write pr checkpoint");
        let meta = SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            root_session_id: sid.clone(),
            owner_user_id: UserId("u-1".to_string()),
            owner_machine_id: deps.machine_id.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: None,
            status: lody_ports::SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: vec![lody_ports::SessionPullRequestLink {
                url: url.to_string(),
                status: "open".to_string(),
            }],
        };
        let ops = RuntimeAutomationHostOps {
            deps,
            scope,
            session_id: sid,
            now_ms: 1_700_000_025_000,
            workdir: None,
            command_env: BTreeMap::new(),
            session_meta: Some(meta),
            session_read_json: json!({}),
            session_group_json: json!({}),
        };
        let obs = ops
            .read_resource("github.pullRequests", &json!({}))
            .expect("read github.pullRequests");
        let items = obs.value.as_array().expect("array");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["url"], url);
        assert_eq!(items[0]["status"], "open");
        assert_eq!(items[0]["observation"]["checks"], "failed");
        assert_eq!(items[0]["observation"]["headSha"], "sha_42");
        assert_eq!(items[0]["observedAt"], 1_700_000_020_000i64);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn read_workflow_runs_projects_github_md_fields_and_preserves_legacy_from_real_github_response()
     {
        use crate::github_poller::HttpGithubPollerClient;
        use crate::pr_poller_runner::build_github_pr_checkpoint;
        use lody_ports::{
            GithubPollerClientPort as _, GithubPullRequestSnapshot, MachineId, UserId, VirtualClock,
        };

        const HEAD_SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        const PR_URL: &str = "https://github.com/LodyAI/Lody/pull/4499";
        const NOW_MS: i64 = 1_797_342_700_000;

        let github_runs_response = json!({
            "total_count": 5,
            "workflow_runs": [
                {
                    "id": 10002,
                    "name": "Lint",
                    "run_attempt": 1,
                    "workflow_id": 88,
                    "head_sha": HEAD_SHA,
                    "head_branch": "feat/ci-parity",
                    "status": "in_progress",
                    "conclusion": null,
                    "updated_at": "2026-12-15T13:50:30Z",
                    "html_url": "https://github.com/LodyAI/Lody/actions/runs/10002",
                    "repository": { "full_name": "LodyAI/Lody" },
                    "head_repository": { "full_name": "LodyAI/Lody" },
                    "pull_requests": []
                },
                {
                    "id": 9001,
                    "name": "CI",
                    "run_attempt": 2,
                    "workflow_id": 42,
                    "head_sha": HEAD_SHA,
                    "head_branch": "feat/ci-parity",
                    "status": "completed",
                    "conclusion": "failure",
                    "updated_at": "2026-12-15T13:49:00Z",
                    "html_url": "https://github.com/LodyAI/Lody/actions/runs/9001",
                    "repository": { "full_name": "LodyAI/Lody" },
                    "head_repository": { "full_name": "LodyAI/Lody" },
                    "pull_requests": [{ "number": 4499 }]
                },
                {
                    "id": 9500,
                    "name": "Release Check",
                    "run_attempt": 1,
                    "workflow_id": 99,
                    "head_sha": HEAD_SHA,
                    "head_branch": null,
                    "status": "completed",
                    "conclusion": "cancelled",
                    "updated_at": "2026-12-15T13:49:30Z",
                    "html_url": "https://github.com/LodyAI/Lody/actions/runs/9500",
                    "repository": { "full_name": "LodyAI/Lody" },
                    "head_repository": { "full_name": "LodyAI/Lody" },
                    "pull_requests": [{ "number": 4499 }]
                },
                {
                    "id": 9600,
                    "name": "Fork CI",
                    "run_attempt": 1,
                    "workflow_id": 101,
                    "head_sha": HEAD_SHA,
                    "head_branch": "feat/ci-parity",
                    "status": "completed",
                    "conclusion": "success",
                    "updated_at": "2026-12-15T13:48:00Z",
                    "html_url": "https://github.com/LodyAI/Lody/actions/runs/9600",
                    "repository": { "full_name": "LodyAI/Lody" },
                    "head_repository": { "full_name": "ForkUser/Lody" },
                    "pull_requests": []
                },
                {
                    "id": 9700,
                    "name": "Other Branch CI",
                    "run_attempt": 1,
                    "workflow_id": 102,
                    "head_sha": HEAD_SHA,
                    "head_branch": "other-branch",
                    "status": "completed",
                    "conclusion": "success",
                    "updated_at": "2026-12-15T13:48:30Z",
                    "html_url": "https://github.com/LodyAI/Lody/actions/runs/9700",
                    "repository": { "full_name": "LodyAI/Lody" },
                    "head_repository": { "full_name": "LodyAI/Lody" },
                    "pull_requests": []
                }
            ]
        });

        let payload = Arc::new(github_runs_response);
        let app = axum::Router::new().route(
            "/repos/{owner}/{repo}/actions/runs",
            axum::routing::get({
                let payload = Arc::clone(&payload);
                move || {
                    let payload = Arc::clone(&payload);
                    async move { axum::Json((*payload).clone()) }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock github");
        let addr = listener.local_addr().expect("local addr");
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let wf_snap = tokio::task::spawn_blocking(move || {
            HttpGithubPollerClient::new(format!("http://{addr}"))
                .with_clock(Arc::new(VirtualClock::new((NOW_MS - 1_000) as u64)))
                .fetch_workflow_runs("LodyAI/Lody", HEAD_SHA, None)
        })
        .await
        .expect("join")
        .expect("fetch_workflow_runs");
        server.abort();

        let tmp = tempfile::tempdir().expect("tempdir");
        let auto_store = Arc::new(lody_sqlite::SqliteAutomationStore::new(
            lody_sqlite::SqliteDataLayout::new(tmp.path().join("auto")),
        ));
        let deps = Arc::new(DaemonDependencies {
            automation_store: Arc::clone(&auto_store) as Arc<dyn lody_ports::AutomationStorePort>,
            ..crate::test_support::noop_deps(MachineId("m-wf-next".to_string()))
        });
        let ws = WorkspaceId("ws-wf-next".to_string());
        let sid = SessionId("s-wf-next".to_string());
        let scope = AutomationWorkspaceScope {
            machine_id: deps.machine_id.clone(),
            workspace_id: ws.clone(),
        };

        let pr_cp = build_github_pr_checkpoint(
            &GithubPullRequestSnapshot {
                url: PR_URL.to_string(),
                repository: "LodyAI/Lody".to_string(),
                pr_number: 4499,
                state: "open".to_string(),
                draft: false,
                merged: false,
                head_sha: HEAD_SHA.to_string(),
                branch: Some("feat/ci-parity".to_string()),
                head_repository: Some("LodyAI/Lody".to_string()),
                updated_at_ms: 1_797_342_500_000,
                ..Default::default()
            },
            NOW_MS - 2_000,
        );
        deps.automation_store
            .write_source_checkpoint(&scope, &pull_request_checkpoint_id(&sid.0, PR_URL), &pr_cp)
            .expect("write pr checkpoint");

        let wf_cp_id = workflow_checkpoint_id(&sid.0, &wf_snap.repository, &wf_snap.head_sha);
        let wf_cp = json!({
            "revision": wf_snap.revision,
            "observedAt": wf_snap.observed_at_ms,
            "data": {
                "repository": wf_snap.repository,
                "headSha": wf_snap.head_sha,
                "gap": wf_snap.gap,
                "runs": wf_snap.runs,
            }
        });
        deps.automation_store
            .write_source_checkpoint(&scope, &wf_cp_id, &wf_cp)
            .expect("write wf checkpoint");

        let ops = RuntimeAutomationHostOps {
            deps: Arc::clone(&deps),
            scope: scope.clone(),
            session_id: sid.clone(),
            now_ms: NOW_MS,
            workdir: None,
            command_env: BTreeMap::new(),
            session_meta: Some(SessionMetaSnapshot {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                root_session_id: sid.clone(),
                owner_user_id: UserId("u-1".to_string()),
                owner_machine_id: deps.machine_id.clone(),
                deleted: false,
                local_project_id: None,
                base_branch: None,
                title: None,
                status: lody_ports::SessionRunStatus::Idle,
                queue_paused: false,
                queued_count: 0,
                agent_config_id: None,
                agent_config_fingerprint: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                linked_pull_requests: vec![lody_ports::SessionPullRequestLink {
                    url: PR_URL.to_string(),
                    status: "open".to_string(),
                }],
            }),
            session_read_json: json!({}),
            session_group_json: json!({}),
        };

        let obs = ops
            .read_resource("github.workflowRuns", &json!({}))
            .expect("read github.workflowRuns");
        assert_eq!(obs.value["status"], "observed");
        assert_eq!(obs.observed_at, NOW_MS - 2_000);
        assert_eq!(obs.evidence.len(), 1);
        assert_eq!(obs.evidence[0].revision, wf_snap.revision);

        let prs = obs.value["pullRequests"].as_array().expect("pullRequests");
        assert_eq!(prs.len(), 1);
        assert_eq!(prs[0]["prUrl"], PR_URL);
        assert_eq!(prs[0]["url"], PR_URL);
        assert_eq!(prs[0]["headSha"], HEAD_SHA);
        assert_eq!(prs[0]["repository"], "lodyai/lody");
        assert_eq!(prs[0]["prNumber"], 4499);

        let runs = prs[0]["runs"].as_array().expect("runs");
        let run_ids: Vec<Option<u64>> = runs
            .iter()
            .map(|r| r.get("runId").and_then(Value::as_u64))
            .collect();
        assert_eq!(
            run_ids,
            vec![Some(9001), Some(9500), Some(10002)],
            "must exclude fork/other-branch runs and sort numerically by runId: {runs:?}"
        );

        // Run 9001: completed failure with PR number + attempt 2 + preserved legacy fields
        assert_eq!(runs[0]["runId"], 9001);
        assert_eq!(runs[0]["id"], 9001);
        assert_eq!(runs[0]["name"], "CI");
        assert_eq!(runs[0]["attempt"], 2);
        assert_eq!(runs[0]["runAttempt"], 2);
        assert_eq!(runs[0]["headSha"], HEAD_SHA);
        assert_eq!(runs[0]["branch"], "feat/ci-parity");
        assert_eq!(runs[0]["status"], "completed");
        assert_eq!(runs[0]["conclusion"], "failure");
        assert_eq!(runs[0]["updatedAt"], 1_797_342_540_000i64);
        assert_eq!(runs[0]["updatedAtMs"], 1_797_342_540_000i64);
        assert_eq!(
            runs[0]["url"],
            "https://github.com/LodyAI/Lody/actions/runs/9001"
        );
        assert_eq!(
            runs[0]["htmlUrl"],
            "https://github.com/LodyAI/Lody/actions/runs/9001"
        );
        assert_eq!(runs[0]["repository"], "lodyai/lody");
        assert_eq!(runs[0]["headRepository"], "lodyai/lody");
        assert_eq!(runs[0]["prNumbers"], json!([4499]));
        assert!(
            runs[0].get("workflowId").is_none(),
            "must not fabricate workflowId when absent from Next checkpoint storage: {}",
            runs[0]
        );

        // Run 9500: branch is null, prNumbers includes 4499
        assert_eq!(runs[1]["runId"], 9500);
        assert_eq!(runs[1]["attempt"], 1);
        assert_eq!(runs[1]["branch"], Value::Null);
        assert_eq!(runs[1]["status"], "completed");
        assert_eq!(runs[1]["conclusion"], "cancelled");
        assert_eq!(runs[1]["updatedAt"], 1_797_342_570_000i64);
        assert_eq!(
            runs[1]["url"],
            "https://github.com/LodyAI/Lody/actions/runs/9500"
        );
        assert_eq!(runs[1]["repository"], "lodyai/lody");
        assert_eq!(runs[1]["headRepository"], "lodyai/lody");
        assert_eq!(runs[1]["prNumbers"], json!([4499]));
        assert!(runs[1].get("workflowId").is_none());

        // Run 10002: in_progress with conclusion: null and empty prNumbers: []
        assert_eq!(runs[2]["runId"], 10002);
        assert_eq!(runs[2]["attempt"], 1);
        assert_eq!(runs[2]["branch"], "feat/ci-parity");
        assert_eq!(runs[2]["status"], "in_progress");
        assert_eq!(runs[2]["conclusion"], Value::Null);
        assert_eq!(runs[2]["updatedAt"], 1_797_342_630_000i64);
        assert_eq!(
            runs[2]["url"],
            "https://github.com/LodyAI/Lody/actions/runs/10002"
        );
        assert_eq!(runs[2]["repository"], "lodyai/lody");
        assert_eq!(runs[2]["headRepository"], "lodyai/lody");
        assert_eq!(runs[2]["prNumbers"], json!([]));
        assert!(runs[2].get("workflowId").is_none());

        // Verify stored checkpoint format & revision remain untouched.
        let stored_wf = deps
            .automation_store
            .read_source_checkpoint(&scope, &wf_cp_id)
            .expect("read stored")
            .expect("exists");
        assert_eq!(stored_wf["revision"], wf_snap.revision);
        assert!(stored_wf["data"]["runs"].is_array());
        assert!(stored_wf["data"]["runs"][0].get("runId").is_none());
    }

    #[test]
    fn read_workflow_runs_aligns_stable_object_and_next_array_forms_without_fabricating_missing_fields()
     {
        use lody_ports::{MachineId, UserId};

        const HEAD_SHA: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        const PR_URL: &str = "https://github.com/LodyAI/Lody/pull/4499";
        const NOW_MS: i64 = 1_797_342_700_000;

        let tmp = tempfile::tempdir().expect("tempdir");
        let auto_store = Arc::new(lody_sqlite::SqliteAutomationStore::new(
            lody_sqlite::SqliteDataLayout::new(tmp.path().join("auto")),
        ));
        let deps = Arc::new(DaemonDependencies {
            automation_store: Arc::clone(&auto_store) as Arc<dyn lody_ports::AutomationStorePort>,
            ..crate::test_support::noop_deps(MachineId("m-wf-parity".to_string()))
        });
        let ws = WorkspaceId("ws-wf-parity".to_string());
        let scope = AutomationWorkspaceScope {
            machine_id: deps.machine_id.clone(),
            workspace_id: ws.clone(),
        };

        let make_ops = |sid: &SessionId| RuntimeAutomationHostOps {
            deps: Arc::clone(&deps),
            scope: scope.clone(),
            session_id: sid.clone(),
            now_ms: NOW_MS,
            workdir: None,
            command_env: BTreeMap::new(),
            session_meta: Some(SessionMetaSnapshot {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                root_session_id: sid.clone(),
                owner_user_id: UserId("u-1".to_string()),
                owner_machine_id: deps.machine_id.clone(),
                deleted: false,
                local_project_id: None,
                base_branch: None,
                title: None,
                status: lody_ports::SessionRunStatus::Idle,
                queue_paused: false,
                queued_count: 0,
                agent_config_id: None,
                agent_config_fingerprint: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                linked_pull_requests: vec![lody_ports::SessionPullRequestLink {
                    url: PR_URL.to_string(),
                    status: "open".to_string(),
                }],
            }),
            session_read_json: json!({}),
            session_group_json: json!({}),
        };

        // Session A: Stable object-map checkpoint (matching observeWorkflows() in sources/workflows.ts)
        let sid_stable = SessionId("s-stable-obj".to_string());
        deps.automation_store
            .write_source_checkpoint(
                &scope,
                &pull_request_checkpoint_id(&sid_stable.0, PR_URL),
                &json!({
                    "revision": "rev-pr-stable",
                    "observedAt": NOW_MS - 2_000,
                    "data": {
                        "provider": "github",
                        "status": "open",
                        "repoFullName": "LodyAI/Lody",
                        "prUrl": PR_URL,
                        "prNumber": 4499,
                        "headSha": HEAD_SHA,
                        "branch": "feat/ci-parity",
                        "headRepository": "LodyAI/Lody"
                    }
                }),
            )
            .expect("write stable pr cp");
        let stable_run = |id: u64,
                          attempt: u64,
                          wf_id: u64,
                          sha: &str,
                          branch: Option<&str>,
                          status: &str,
                          conclusion: Option<&str>,
                          updated_at: i64,
                          repo: &str,
                          head_repo: Option<&str>,
                          prs: &[u64]| {
            json!({
                "runId": id, "attempt": attempt, "workflowId": wf_id, "headSha": sha,
                "branch": branch, "status": status, "conclusion": conclusion,
                "updatedAt": updated_at,
                "url": format!("https://github.com/LodyAI/Lody/actions/runs/{id}"),
                "repository": repo, "headRepository": head_repo, "prNumbers": prs,
            })
        };
        deps.automation_store
            .write_source_checkpoint(
                &scope,
                &workflow_checkpoint_id(&sid_stable.0, "lodyai/lody", HEAD_SHA),
                &json!({
                    "revision": "rev-wf-stable",
                    "observedAt": NOW_MS - 1_000,
                    "data": {
                        "repository": "LodyAI/Lody",
                        "gap": false,
                        "runs": {
                            "10002": stable_run(10002, 1, 88, HEAD_SHA, Some("feat/ci-parity"), "in_progress", None, 1_797_342_630_000, "LodyAI/Lody", Some("LodyAI/Lody"), &[]),
                            "9001": stable_run(9001, 2, 42, HEAD_SHA, Some("feat/ci-parity"), "completed", Some("failure"), 1_797_342_540_000, "LodyAI/Lody", Some("LodyAI/Lody"), &[4499]),
                            "9500": stable_run(9500, 1, 99, HEAD_SHA, None, "completed", Some("cancelled"), 1_797_342_570_000, "LodyAI/Lody", Some("LodyAI/Lody"), &[4499]),
                            "9600": stable_run(9600, 1, 101, HEAD_SHA, Some("feat/ci-parity"), "completed", Some("success"), 1_797_342_480_000, "lodyai/lody", Some("forkuser/lody"), &[]),
                            "9700": stable_run(9700, 1, 102, HEAD_SHA, Some("other-branch"), "completed", Some("success"), 1_797_342_510_000, "lodyai/lody", Some("lodyai/lody"), &[]),
                            "9800": stable_run(9800, 1, 103, HEAD_SHA, Some("feat/ci-parity"), "completed", Some("success"), 1_797_342_520_000, "lodyai/lody", None, &[]),
                            "9900": stable_run(9900, 1, 104, "cccccccccccccccccccccccccccccccccccccccc", Some("feat/ci-parity"), "completed", Some("success"), 1_797_342_530_000, "lodyai/lody", Some("lodyai/lody"), &[4499]),
                        }
                    }
                }),
            )
            .expect("write stable wf cp");

        // Session B: Next array checkpoint for the same runs
        let sid_next = SessionId("s-next-arr".to_string());
        deps.automation_store
            .write_source_checkpoint(
                &scope,
                &pull_request_checkpoint_id(&sid_next.0, PR_URL),
                &json!({
                    "revision": "rev-pr-next",
                    "observedAt": NOW_MS - 2_000,
                    "data": {
                        "url": PR_URL,
                        "repository": "LodyAI/Lody",
                        "prNumber": 4499,
                        "state": "open",
                        "merged": false,
                        "headSha": HEAD_SHA,
                        "branch": "feat/ci-parity",
                        "headRepository": "LodyAI/Lody"
                    }
                }),
            )
            .expect("write next pr cp");
        deps.automation_store
            .write_source_checkpoint(
                &scope,
                &workflow_checkpoint_id(&sid_next.0, "LodyAI/Lody", HEAD_SHA),
                &json!({
                    "revision": "rev-wf-next",
                    "observedAt": NOW_MS - 1_000,
                    "data": {
                        "repository": "LodyAI/Lody",
                        "headSha": HEAD_SHA,
                        "gap": null,
                        "runs": [
                            {
                                "id": 9001,
                                "name": "CI",
                                "status": "completed",
                                "conclusion": "failure",
                                "headSha": HEAD_SHA,
                                "htmlUrl": "https://github.com/LodyAI/Lody/actions/runs/9001",
                                "runAttempt": 2,
                                "updatedAtMs": 1_797_342_540_000i64,
                                "headRepository": "LodyAI/Lody",
                                "branch": "feat/ci-parity",
                                "prNumbers": [4499]
                            },
                            {
                                "id": 9500,
                                "name": "Release Check",
                                "status": "completed",
                                "conclusion": "cancelled",
                                "headSha": HEAD_SHA,
                                "htmlUrl": "https://github.com/LodyAI/Lody/actions/runs/9500",
                                "runAttempt": 1,
                                "updatedAtMs": 1_797_342_570_000i64,
                                "headRepository": "LodyAI/Lody",
                                "prNumbers": [4499]
                            },
                            {
                                "id": 10002,
                                "name": "Lint",
                                "status": "in_progress",
                                "headSha": HEAD_SHA,
                                "htmlUrl": "https://github.com/LodyAI/Lody/actions/runs/10002",
                                "runAttempt": 1,
                                "updatedAtMs": 1_797_342_630_000i64,
                                "headRepository": "LodyAI/Lody",
                                "branch": "feat/ci-parity"
                            }
                        ]
                    }
                }),
            )
            .expect("write next wf cp");

        let obs_stable = make_ops(&sid_stable)
            .read_resource("github.workflowRuns", &json!({}))
            .expect("read stable");
        let obs_next = make_ops(&sid_next)
            .read_resource("github.workflowRuns", &json!({}))
            .expect("read next");

        let runs_stable = obs_stable.value["pullRequests"][0]["runs"]
            .as_array()
            .expect("stable runs");
        let runs_next = obs_next.value["pullRequests"][0]["runs"]
            .as_array()
            .expect("next runs");
        assert_eq!(runs_stable.len(), 3);
        assert_eq!(runs_next.len(), 3);

        // Stable object form preserves workflowId when stored.
        assert_eq!(runs_stable[0]["workflowId"], 42);
        assert_eq!(runs_stable[1]["workflowId"], 99);
        assert_eq!(runs_stable[2]["workflowId"], 88);

        // All 11 documented fields stored by both forms match identically in value, type, and order.
        const SHARED_DOC_FIELDS: [&str; 11] = [
            "runId",
            "attempt",
            "headSha",
            "branch",
            "status",
            "conclusion",
            "updatedAt",
            "url",
            "repository",
            "headRepository",
            "prNumbers",
        ];
        for (idx, (rs, rn)) in runs_stable.iter().zip(runs_next.iter()).enumerate() {
            for field in SHARED_DOC_FIELDS {
                assert_eq!(
                    rs.get(field),
                    rn.get(field),
                    "field '{field}' mismatch at run index {idx}: stable={rs} next={rn}"
                );
            }
        }

        // Session C: Sparse object entry must not fabricate missing attempt/workflowId/url/updatedAt.
        let sid_sparse = SessionId("s-sparse".to_string());
        deps.automation_store
            .write_source_checkpoint(
                &scope,
                &pull_request_checkpoint_id(&sid_sparse.0, PR_URL),
                &json!({
                    "revision": "rev-pr-sparse",
                    "observedAt": NOW_MS - 2_000,
                    "data": {
                        "repoFullName": "LodyAI/Lody",
                        "status": "open",
                        "headSha": HEAD_SHA,
                        "headRepository": "LodyAI/Lody"
                    }
                }),
            )
            .expect("write sparse pr cp");
        deps.automation_store
            .write_source_checkpoint(
                &scope,
                &workflow_checkpoint_id(&sid_sparse.0, "lodyai/lody", HEAD_SHA),
                &json!({
                    "revision": "rev-wf-sparse",
                    "observedAt": NOW_MS - 1_000,
                    "data": {
                        "repository": "LodyAI/Lody",
                        "gap": false,
                        "runs": {
                            "7777": {
                                "status": "completed",
                                "conclusion": "success",
                                "headSha": HEAD_SHA
                            }
                        }
                    }
                }),
            )
            .expect("write sparse wf cp");
        let obs_sparse = make_ops(&sid_sparse)
            .read_resource("github.workflowRuns", &json!({}))
            .expect("read sparse");
        let sparse_run = &obs_sparse.value["pullRequests"][0]["runs"][0];
        assert_eq!(sparse_run["runId"], 7777);
        assert_eq!(sparse_run["repository"], "lodyai/lody");
        assert_eq!(sparse_run["branch"], Value::Null);
        assert_eq!(sparse_run["headRepository"], Value::Null);
        assert_eq!(sparse_run["prNumbers"], json!([]));
        assert!(sparse_run.get("attempt").is_none());
        assert!(sparse_run.get("workflowId").is_none());
        assert!(sparse_run.get("url").is_none());
        assert!(sparse_run.get("updatedAt").is_none());
    }
}
