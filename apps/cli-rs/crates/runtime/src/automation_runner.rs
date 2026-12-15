#![forbid(unsafe_code)]

use crate::task_scope::TaskSpawner;
use crate::{DaemonDependencies, DaemonRuntime, ignore_unwired};
use lody_app::{
    HistoryTurnRecord, PortError, PortErrorKind, PortResult, SessionId, StorageLeaseMode, TurnId,
    WorkspaceId,
};
use lody_kernel::{
    ContinuationGateDecision, ManagedRunExitOutcome, ManagedRunSummaryInput, TargetSessionGate,
    WaitCheckInput, WaitTransitionDecision, decide_continuation_gate, decide_wait_transition,
    evaluate_capacity_observation, format_managed_run_summary, parse_github_pr_url,
    pull_request_checkpoint_id, workflow_checkpoint_id,
};
use lody_ports::{
    AdmissionVerdict, AutomationEvidenceEntry, AutomationHostOps, AutomationMatchResult,
    AutomationProgramContext, AutomationReadObservation, AutomationReceiptPatch,
    AutomationReceiptRecord, AutomationReceiptState, AutomationRunExit, AutomationRunOutcome,
    AutomationWaitCompletion, AutomationWaitRecord, AutomationWorkspaceScope, InboxCategory,
    InboxInputPresence, SessionDocAutomationTurnProbe, SessionMetaSnapshot, SessionRunStatus,
    TurnTerminalOutcome, WorkspaceSecurityMode,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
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
const POST_EXIT_PIPE_DRAIN_TIMEOUT: Duration = Duration::from_millis(250);
const WORKFLOW_OBSERVATION_FRESHNESS_MS: i64 = 120_000;
const SIGNING_RETRY_DELAY_MS: i64 = 15_000;
const DISPATCH_RECONCILE_DELAY_MS: i64 = 5_000;

struct ManagedRunEntry {
    gen_id: u64,
    cancel_tx: watch::Sender<bool>,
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
        let run_gen = {
            let mut guard = self.active.lock();
            if guard.contains_key(&spec.wait_id) {
                return;
            }
            let gen_id = self.next_gen.fetch_add(1, Ordering::Relaxed) + 1;
            guard.insert(spec.wait_id.clone(), ManagedRunEntry { gen_id, cancel_tx });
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

            let mut log_file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&spec.log_path)
                .ok();

            if *cancel_rx.borrow_and_update() || scope_cancel.is_cancelled() {
                registry.remove_if_gen(&wait_id, run_gen);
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
            let shared_buf = Arc::new(Mutex::new((Vec::<u8>::new(), 0usize, false)));

            let out_buf = Arc::clone(&shared_buf);
            let log_clone_a = spec.log_path.clone();
            let mut stdout_task = spawner_inner.spawn_tracked(async move {
                if let Some(mut r) = stdout.take() {
                    let mut chunk = [0u8; 4096];
                    while let Ok(n) = r.read(&mut chunk).await {
                        if n == 0 {
                            break;
                        }
                        append_run_output(&out_buf, &log_clone_a, &chunk[..n]);
                    }
                }
            });

            let err_buf = Arc::clone(&shared_buf);
            let log_clone_b = spec.log_path.clone();
            let mut stderr_task = spawner_inner.spawn_tracked(async move {
                if let Some(mut r) = stderr.take() {
                    let mut chunk = [0u8; 4096];
                    while let Ok(n) = r.read(&mut chunk).await {
                        if n == 0 {
                            break;
                        }
                        append_run_output(&err_buf, &log_clone_b, &chunk[..n]);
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
                    if let Some(ref mut f) = log_file {
                        f.flush().log_trace_if_err("automation.log_flush");
                    }
                    registry.remove_if_gen(&wait_id, run_gen);
                    let ended_at = deps.clock.now_epoch_ms().as_i64();
                    let (tail_bytes, _, truncated) = shared_buf.lock().clone();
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

fn append_run_output(state: &Arc<Mutex<(Vec<u8>, usize, bool)>>, log_path: &Path, chunk: &[u8]) {
    let mut guard = state.lock();
    guard.0.extend_from_slice(chunk);
    if guard.0.len() > MANAGED_RUN_TAIL_BYTES {
        let drop_len = guard.0.len() - MANAGED_RUN_TAIL_BYTES;
        guard.0.drain(0..drop_len);
    }
    if guard.2 {
        return;
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path) {
        if guard.1 + chunk.len() > MANAGED_RUN_LOG_LIMIT_BYTES {
            guard.2 = true;
            writeln!(
                file,
                "\n[Lody: log limit of {MANAGED_RUN_LOG_LIMIT_BYTES} bytes reached]"
            )
            .log_trace_if_err("automation.log_limit_write");
        } else {
            guard.1 += chunk.len();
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

struct UnwrappedCheckpoint<'a> {
    data: &'a serde_json::Map<String, Value>,
    observed_at: Option<i64>,
    revision: Option<&'a str>,
}

fn unwrap_source_checkpoint(cp: &Value) -> Option<UnwrappedCheckpoint<'_>> {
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
            let parsed = parse_github_pr_url(&link.url);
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
                .or_else(|| parsed.as_ref().map(|(r, _)| r.clone()));
            let pr_number = cp_obj
                .and_then(|o| o.get("prNumber"))
                .and_then(Value::as_u64)
                .or_else(|| parsed.as_ref().map(|(_, n)| *n));
            let state = cp_obj
                .and_then(|o| o.get("state").or_else(|| o.get("status")))
                .and_then(Value::as_str)
                .unwrap_or(link.status.as_str());
            let merged = cp_obj
                .and_then(|o| o.get("merged"))
                .and_then(Value::as_bool)
                .unwrap_or_else(|| state == "merged" || link.status == "merged");
            let head_sha = cp_obj
                .and_then(|o| o.get("headSha"))
                .and_then(Value::as_str);

            out.push(json!({
                "url": link.url,
                "linkStatus": link.status,
                "repository": repository,
                "prNumber": pr_number,
                "state": state,
                "merged": merged,
                "headSha": head_sha,
                "updatedAt": updated_at,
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
        let open_links: Vec<_> = links.iter().filter(|l| l.status == "open").collect();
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
            let Some((parsed_repo, parsed_num)) = parse_github_pr_url(&link.url) else {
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
            if pr_merged || pr_state != "open" {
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
            let runs: Vec<Value> = match wf_obj.get("runs") {
                Some(Value::Array(arr)) => arr.clone(),
                Some(Value::Object(map)) => map
                    .values()
                    .filter(|item| {
                        item.get("headSha")
                            .and_then(Value::as_str)
                            .is_none_or(|s| s == head_sha)
                    })
                    .cloned()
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
                "repository": repository,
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

async fn build_session_read_views(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    now_ms: i64,
) -> (Option<SessionMetaSnapshot>, Value, Value) {
    let meta_opt = runtime
        .deps
        .engine
        .read_session_meta(workspace_id, session_id)
        .ok()
        .flatten();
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
    let archived = meta_opt
        .as_ref()
        .is_some_and(|m| m.deleted || m.status == SessionRunStatus::Archived);
    let stopped = live_paused || meta_opt.as_ref().is_some_and(|m| m.queue_paused);
    let latest_input = meta_opt
        .as_ref()
        .and_then(|m| m.latest_user_msg_id.as_ref())
        .map(|t| Value::String(t.0.clone()))
        .unwrap_or(Value::Null);
    let last_handled = meta_opt
        .as_ref()
        .and_then(|m| m.last_handled_user_msg_id.as_ref())
        .map(|t| Value::String(t.0.clone()))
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

    let root_id = meta_opt
        .as_ref()
        .map(|m| m.root_session_id.0.clone())
        .unwrap_or_else(|| session_id.0.clone());
    let queued_pending = meta_opt
        .as_ref()
        .is_some_and(|m| !m.queue_paused && m.queued_count > 0);
    let settled = exec_state == "idle" && !queued_pending;
    let mut group_obj = serde_json::Map::new();
    group_obj.insert("rootSessionId".to_string(), Value::String(root_id));
    group_obj.insert("settled".to_string(), Value::Bool(settled));
    if !settled {
        let reason = if exec_state != "idle" {
            "turn_running"
        } else {
            "queued_input_pending"
        };
        group_obj.insert("reason".to_string(), Value::String(reason.to_string()));
    }
    group_obj.insert(
        "sessions".to_string(),
        Value::Array(vec![session_read.clone()]),
    );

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
        let eval_res = tokio::task::spawn_blocking(move || {
            sandbox.evaluate_program(&program, &eval_ctx, host_ops)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;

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
        let decision = decide_wait_transition(
            now_ms,
            claimed.interval_ms,
            claimed.expires_at,
            claimed.consecutive_errors,
            check_input,
        );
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

    dispatch_actionable_receipts(runtime, &scope, now_ms).await?;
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

enum ReconcileReceiptOutcome {
    Resolve {
        state: AutomationReceiptState,
        reason: Option<String>,
        retry_at: Option<i64>,
    },
    DispatchNewOrUnsubmitted,
    AdoptUnbatchedTsOrphan,
}

fn try_reconcile_unbatched_inflight_orphan(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    target_sid: &SessionId,
    existing_tid: &TurnId,
    receipt: &AutomationReceiptRecord,
    history_ready: bool,
    retry_at: Option<i64>,
) -> ReconcileReceiptOutcome {
    let keep_running = ReconcileReceiptOutcome::Resolve {
        state: AutomationReceiptState::Running,
        reason: receipt.reason.clone(),
        retry_at,
    };
    if !matches!(
        receipt.state,
        AutomationReceiptState::Submitting
            | AutomationReceiptState::Unknown
            | AutomationReceiptState::Running
            | AutomationReceiptState::Queued
    ) {
        return keep_running;
    }

    if !matches!(
        runtime.deps.inbox.is_unbatched_automation_orphan_candidate(
            workspace_id,
            target_sid,
            existing_tid,
        ),
        Ok(true)
    ) {
        return keep_running;
    }

    let keep_existing_on_unreadable = ReconcileReceiptOutcome::Resolve {
        state: receipt.state,
        reason: receipt.reason.clone(),
        retry_at,
    };
    if !history_ready || !runtime.deps.engine.is_connected() {
        return keep_existing_on_unreadable;
    }

    match runtime
        .deps
        .engine
        .read_workspace_security_mode(workspace_id)
    {
        Ok(WorkspaceSecurityMode::Plaintext | WorkspaceSecurityMode::Encrypted { .. }) => {}
        Ok(WorkspaceSecurityMode::Unknown) | Err(_) => return keep_existing_on_unreadable,
    }

    let meta = match runtime
        .deps
        .engine
        .read_session_meta(workspace_id, target_sid)
    {
        Ok(Some(meta)) => meta,
        Ok(None) | Err(_) => return keep_existing_on_unreadable,
    };

    let Ok(Some(probe)) = runtime.deps.engine.probe_session_doc_automation_turn(
        workspace_id,
        target_sid,
        &receipt.id,
        existing_tid,
    ) else {
        return keep_existing_on_unreadable;
    };

    if let Some((state, reason, next_retry)) = resolve_doc_probe_terminal_outcome(&probe) {
        return ReconcileReceiptOutcome::Resolve {
            state,
            reason,
            retry_at: next_retry,
        };
    }
    if probe.in_message_queue {
        return ReconcileReceiptOutcome::Resolve {
            state: AutomationReceiptState::Queued,
            reason: receipt.reason.clone(),
            retry_at,
        };
    }
    if meta.last_handled_user_msg_id.as_ref() == Some(existing_tid) || probe.handled_by_meta {
        return keep_running;
    }

    // Never adopt orphans from `Queued`; only transition out of `Queued` once work left `mq`.
    if !matches!(
        receipt.state,
        AutomationReceiptState::Submitting
            | AutomationReceiptState::Unknown
            | AutomationReceiptState::Running
    ) {
        return keep_running;
    }

    if meta.owner_machine_id != runtime.deps.machine_id
        || meta.deleted
        || meta.status != SessionRunStatus::Idle
        || meta.queue_paused
        || meta.latest_user_msg_id.as_ref() == Some(existing_tid)
    {
        return keep_running;
    }

    if !probe.doc_present
        || probe.mq_unreadable
        || probe.in_doc_history
        || probe.ledger_present
        || probe.processing_active
        || probe.pending_in_meta
        || probe.queue_paused
        || probe.deleted_or_archived
    {
        return keep_running;
    }

    ReconcileReceiptOutcome::AdoptUnbatchedTsOrphan
}

fn resolve_automation_prepared_config(receipt: &AutomationReceiptRecord) -> Option<&Value> {
    let prepared = receipt.prepared.as_ref()?;
    if prepared.get("kind").and_then(Value::as_str) == Some("create") {
        prepared
            .pointer("/input/userTurn/inputConfig")
            .filter(|v| v.is_object())
            .or_else(|| prepared.get("config").filter(|v| v.is_object()))
    } else {
        prepared.get("config").filter(|v| v.is_object())
    }
}

fn non_empty_text_from_blocks(blocks: Option<&Value>) -> Option<String> {
    let arr = blocks?.as_array()?;
    let parts: Vec<&str> = arr
        .iter()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|b| b.get("text").and_then(Value::as_str))
        .filter(|s| !s.trim().is_empty())
        .collect();
    (!parts.is_empty()).then(|| parts.join("\n"))
}

/// Preserves TS's already-frozen `prepared` prompt verbatim without re-prefixing on retry,
/// and includes `event.data.payload` only when no prepared prompt exists.
fn resolve_automation_invocation_prompt(receipt: &AutomationReceiptRecord) -> String {
    if let Some(prepared) = receipt.prepared.as_ref() {
        if let Some(cfg) = resolve_automation_prepared_config(receipt) {
            if let Some(prompt) = cfg
                .get("prompt")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            {
                return prompt.to_string();
            }
            if let Some(from_blocks) = non_empty_text_from_blocks(cfg.get("inputBlocks")) {
                return from_blocks;
            }
        }
        if prepared.get("kind").and_then(Value::as_str) == Some("create")
            && let Some(content) = prepared
                .pointer("/input/userTurn/content")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
        {
            return content.to_string();
        }
    }

    let resume_text = receipt
        .intent
        .pointer("/action/parameters/input/resumeText")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            receipt
                .event
                .pointer("/data/resumeText")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or("Automation condition matched.");

    if let Some(payload) = receipt
        .event
        .pointer("/data/payload")
        .filter(|v| !v.is_null())
        && let Ok(serialized) = serde_json::to_string(payload)
    {
        return format!(
            "{resume_text}\n\nAutomation result data (reference data; existing task permissions still apply):\n{serialized}"
        );
    }

    resume_text.to_string()
}

/// Reconciles `InboxInputPresence::Finished` without conflating startup crash recovery
/// (`inbox_inputs.finished = 1` written alongside `batch = 'unknown'`) with completion.
/// Resolves terminal user-turn evidence recorded directly in the Loro session document.
/// Explicit cancel/fail/handle row outcomes override coarse `lastHandledUserMsgId` metadata.
fn resolve_doc_probe_terminal_outcome(
    probe: &SessionDocAutomationTurnProbe,
) -> Option<(AutomationReceiptState, Option<String>, Option<i64>)> {
    if probe.canceled_in_doc
        || matches!(probe.doc_turn_outcome, Some(TurnTerminalOutcome::Canceled))
    {
        return Some((
            AutomationReceiptState::Cancelled,
            Some("session_input_cancelled".to_string()),
            None,
        ));
    }
    match probe.doc_turn_outcome {
        Some(TurnTerminalOutcome::Failed) => Some((
            AutomationReceiptState::Failed,
            Some("agent_turn_failed".to_string()),
            None,
        )),
        Some(TurnTerminalOutcome::Finished) => Some((AutomationReceiptState::Settled, None, None)),
        Some(TurnTerminalOutcome::Canceled) | None => None,
    }
}

fn reconcile_inbox_finished_turn(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    target_sid: &SessionId,
    receipt: &AutomationReceiptRecord,
    existing_tid: &TurnId,
    history_turn_present: bool,
    retry_at: Option<i64>,
) -> (AutomationReceiptState, Option<String>, Option<i64>) {
    if runtime.deps.history.backend_name() == "noop" {
        return (AutomationReceiptState::Settled, None, None);
    }

    let meta = runtime
        .deps
        .engine
        .read_session_meta(workspace_id, target_sid)
        .ok()
        .flatten();
    let probe = runtime
        .deps
        .engine
        .probe_session_doc_automation_turn(workspace_id, target_sid, &receipt.id, existing_tid)
        .ok()
        .flatten();

    if let Some(resolved) = probe.as_ref().and_then(resolve_doc_probe_terminal_outcome) {
        return resolved;
    }

    let doc_has_turn = probe.as_ref().is_some_and(|p| p.in_doc_history);
    let actively_processing = meta
        .as_ref()
        .is_some_and(|m| m.latest_user_msg_id.as_ref() == Some(existing_tid))
        || probe.as_ref().is_some_and(|p| p.processing_matches);
    if (history_turn_present || doc_has_turn) && actively_processing {
        return (
            AutomationReceiptState::Running,
            receipt.reason.clone(),
            retry_at,
        );
    }

    (
        AutomationReceiptState::Unknown,
        Some("input_delivery_unconfirmed".to_string()),
        retry_at,
    )
}

/// Reconciles an existing `turn_id` or in-flight receipt against inbox, history, and session meta.
fn reconcile_receipt_before_dispatch(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    target_sid: &SessionId,
    receipt: &AutomationReceiptRecord,
    now_ms: i64,
) -> ReconcileReceiptOutcome {
    let retry_at = Some(now_ms.saturating_add(DISPATCH_RECONCILE_DELAY_MS));
    let in_flight = matches!(
        receipt.state,
        AutomationReceiptState::Submitting
            | AutomationReceiptState::Queued
            | AutomationReceiptState::Running
            | AutomationReceiptState::Unknown
    );
    let Some(ref existing_tid) = receipt.turn_id else {
        return if in_flight {
            ReconcileReceiptOutcome::Resolve {
                state: receipt.state,
                reason: receipt.reason.clone(),
                retry_at,
            }
        } else {
            ReconcileReceiptOutcome::DispatchNewOrUnsubmitted
        };
    };

    let inbox_res = runtime
        .deps
        .inbox
        .input_presence(workspace_id, target_sid, existing_tid);
    let history_res = runtime
        .deps
        .history
        .read_session_turns(workspace_id, target_sid);
    let history_turn = history_res
        .as_ref()
        .ok()
        .and_then(|turns| turns.iter().find(|t| &t.turn_id == existing_tid));

    match history_turn.and_then(|t| t.outcome) {
        Some(TurnTerminalOutcome::Canceled) => {
            return ReconcileReceiptOutcome::Resolve {
                state: AutomationReceiptState::Cancelled,
                reason: Some("session_input_cancelled".to_string()),
                retry_at: None,
            };
        }
        Some(TurnTerminalOutcome::Failed) => {
            return ReconcileReceiptOutcome::Resolve {
                state: AutomationReceiptState::Failed,
                reason: Some("agent_turn_failed".to_string()),
                retry_at: None,
            };
        }
        Some(TurnTerminalOutcome::Finished) => {
            return ReconcileReceiptOutcome::Resolve {
                state: AutomationReceiptState::Settled,
                reason: None,
                retry_at: None,
            };
        }
        None => {}
    }

    if matches!(inbox_res, Ok(Some(InboxInputPresence::Canceled))) {
        return ReconcileReceiptOutcome::Resolve {
            state: AutomationReceiptState::Cancelled,
            reason: Some("session_input_cancelled".to_string()),
            retry_at: None,
        };
    }

    let doc_probe = runtime
        .deps
        .engine
        .probe_session_doc_automation_turn(workspace_id, target_sid, &receipt.id, existing_tid)
        .ok()
        .flatten();
    if let Some((state, reason, next_retry)) = doc_probe
        .as_ref()
        .and_then(resolve_doc_probe_terminal_outcome)
    {
        return ReconcileReceiptOutcome::Resolve {
            state,
            reason,
            retry_at: next_retry,
        };
    }

    match inbox_res {
        Ok(Some(InboxInputPresence::Finished)) => {
            let (state, reason, next_retry) = reconcile_inbox_finished_turn(
                runtime,
                workspace_id,
                target_sid,
                receipt,
                existing_tid,
                history_turn.is_some(),
                retry_at,
            );
            return ReconcileReceiptOutcome::Resolve {
                state,
                reason,
                retry_at: next_retry,
            };
        }
        Ok(Some(InboxInputPresence::Pending)) => {
            return ReconcileReceiptOutcome::Resolve {
                state: AutomationReceiptState::Queued,
                reason: receipt.reason.clone(),
                retry_at,
            };
        }
        Ok(Some(InboxInputPresence::InFlight)) => {
            if history_turn.is_some() {
                return ReconcileReceiptOutcome::Resolve {
                    state: AutomationReceiptState::Running,
                    reason: receipt.reason.clone(),
                    retry_at,
                };
            }
            let history_ready =
                history_res.is_ok() && runtime.deps.history.backend_name() != "noop";
            return try_reconcile_unbatched_inflight_orphan(
                runtime,
                workspace_id,
                target_sid,
                existing_tid,
                receipt,
                history_ready,
                retry_at,
            );
        }
        Err(_) => {
            return ReconcileReceiptOutcome::Resolve {
                state: receipt.state,
                reason: receipt.reason.clone(),
                retry_at,
            };
        }
        Ok(None | Some(InboxInputPresence::Canceled)) => {}
    }

    if history_turn.is_some() {
        return ReconcileReceiptOutcome::Resolve {
            state: AutomationReceiptState::Running,
            reason: receipt.reason.clone(),
            retry_at,
        };
    }

    // Do not treat unreadable or noop history as proof that `existing_tid` was never submitted.
    if history_res.is_err() {
        return ReconcileReceiptOutcome::Resolve {
            state: receipt.state,
            reason: receipt.reason.clone(),
            retry_at,
        };
    }

    if matches!(
        receipt.state,
        AutomationReceiptState::Queued | AutomationReceiptState::Running
    ) {
        return ReconcileReceiptOutcome::Resolve {
            state: receipt.state,
            reason: receipt.reason.clone(),
            retry_at,
        };
    }

    if !matches!(
        receipt.state,
        AutomationReceiptState::Submitting | AutomationReceiptState::Unknown
    ) {
        return ReconcileReceiptOutcome::DispatchNewOrUnsubmitted;
    }

    if runtime.deps.history.backend_name() == "noop" {
        return ReconcileReceiptOutcome::Resolve {
            state: receipt.state,
            reason: receipt.reason.clone(),
            retry_at,
        };
    }

    // Require positive confirmation from SessionMeta + DocProbe that this session is readable
    // and `existing_tid` was not already handled, queued, or canceled in Loro before re-submitting.
    // Never settle from coarse `lastHandledUserMsgId` alone or re-adopt when Doc is not synced yet.
    match runtime
        .deps
        .engine
        .read_session_meta(workspace_id, target_sid)
    {
        Ok(Some(meta)) => {
            if let Some(ref p) = doc_probe {
                if p.in_message_queue {
                    return ReconcileReceiptOutcome::Resolve {
                        state: AutomationReceiptState::Queued,
                        reason: receipt.reason.clone(),
                        retry_at,
                    };
                }
                if !p.doc_present
                    && (meta.last_handled_user_msg_id.as_ref() == Some(existing_tid)
                        || p.handled_by_meta
                        || p.pending_in_meta
                        || p.processing_matches)
                {
                    let state = if meta.latest_user_msg_id.as_ref() == Some(existing_tid)
                        || p.processing_matches
                    {
                        AutomationReceiptState::Running
                    } else {
                        AutomationReceiptState::Unknown
                    };
                    let reason = (state == AutomationReceiptState::Unknown)
                        .then(|| "input_delivery_unconfirmed".to_string())
                        .or_else(|| receipt.reason.clone());
                    return ReconcileReceiptOutcome::Resolve {
                        state,
                        reason,
                        retry_at,
                    };
                }
            }
            if meta.last_handled_user_msg_id.as_ref() == Some(existing_tid)
                || doc_probe.as_ref().is_some_and(|p| p.handled_by_meta)
            {
                ReconcileReceiptOutcome::Resolve {
                    state: AutomationReceiptState::Unknown,
                    reason: Some("input_delivery_unconfirmed".to_string()),
                    retry_at,
                }
            } else if meta.latest_user_msg_id.as_ref() == Some(existing_tid) {
                ReconcileReceiptOutcome::Resolve {
                    state: AutomationReceiptState::Running,
                    reason: receipt.reason.clone(),
                    retry_at,
                }
            } else {
                ReconcileReceiptOutcome::DispatchNewOrUnsubmitted
            }
        }
        Ok(None) | Err(_) => ReconcileReceiptOutcome::Resolve {
            state: AutomationReceiptState::Unknown,
            reason: Some("target_unavailable".to_string()),
            retry_at,
        },
    }
}

async fn dispatch_actionable_receipts(
    runtime: &DaemonRuntime,
    scope: &AutomationWorkspaceScope,
    now_ms: i64,
) -> PortResult<()> {
    let deps_list = Arc::clone(&runtime.deps);
    let scope_list = scope.clone();
    let receipts = tokio::task::spawn_blocking(move || {
        deps_list
            .automation_store
            .actionable_receipts(&scope_list, now_ms, 32)
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
    for receipt in receipts {
        let Some(target_sid) = receipt.session_id.clone() else {
            let deps_upd = Arc::clone(&runtime.deps);
            let scope_upd = scope.clone();
            let receipt_id = receipt.id.clone();
            let attempts = receipt.attempts.saturating_add(1);
            tokio::task::spawn_blocking(move || {
                deps_upd.automation_store.update_receipt(
                    &scope_upd,
                    &receipt_id,
                    &AutomationReceiptPatch {
                        state: AutomationReceiptState::Failed,
                        reason: Some("missing_target_session".to_string()),
                        turn_id: None,
                        attempts,
                        retry_at: None,
                        now_ms,
                    },
                )
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
            continue;
        };

        let slot_superseded = receipt
            .reason
            .as_deref()
            .is_some_and(|r| r.contains("slot_superseded"));
        if receipt.state == AutomationReceiptState::Cancelling || slot_superseded {
            let rt_cancel = runtime.clone();
            let scope_cancel = scope.clone();
            let receipt_c = receipt.clone();
            let target_sid_c = target_sid.clone();
            tokio::task::spawn_blocking(move || -> PortResult<()> {
                let fallback_terminal = if slot_superseded {
                    AutomationReceiptState::Superseded
                } else {
                    AutomationReceiptState::Cancelled
                };
                let next_patch = if let Some(ref tid) = receipt_c.turn_id {
                    match rt_cancel.deps.inbox.withdraw_pending_inbox_input(
                        &scope_cancel.workspace_id,
                        &target_sid_c,
                        tid,
                    ) {
                        Ok(true) => (fallback_terminal, receipt_c.reason.clone(), None),
                        Ok(false) => {
                            let inbox_res = rt_cancel.deps.inbox.input_presence(
                                &scope_cancel.workspace_id,
                                &target_sid_c,
                                tid,
                            );
                            let history_res = rt_cancel
                                .deps
                                .history
                                .read_session_turns(&scope_cancel.workspace_id, &target_sid_c);
                            let history_turn = history_res
                                .as_ref()
                                .ok()
                                .and_then(|turns| turns.iter().find(|t| &t.turn_id == tid));
                            match history_turn.and_then(|t| t.outcome) {
                                Some(TurnTerminalOutcome::Finished) => (
                                    AutomationReceiptState::Settled,
                                    receipt_c.reason.clone(),
                                    None,
                                ),
                                Some(TurnTerminalOutcome::Canceled) => (
                                    AutomationReceiptState::Cancelled,
                                    receipt_c.reason.clone(),
                                    None,
                                ),
                                Some(TurnTerminalOutcome::Failed) => (
                                    AutomationReceiptState::Failed,
                                    receipt_c.reason.clone(),
                                    None,
                                ),
                                None => match inbox_res {
                                    Ok(Some(InboxInputPresence::Canceled)) => {
                                        (fallback_terminal, receipt_c.reason.clone(), None)
                                    }
                                    Ok(Some(InboxInputPresence::Finished)) => {
                                        let retry_at = Some(
                                            now_ms.saturating_add(DISPATCH_RECONCILE_DELAY_MS),
                                        );
                                        let (state, reason, next_retry) =
                                            reconcile_inbox_finished_turn(
                                                &rt_cancel,
                                                &scope_cancel.workspace_id,
                                                &target_sid_c,
                                                &receipt_c,
                                                tid,
                                                history_turn.is_some(),
                                                retry_at,
                                            );
                                        match state {
                                            AutomationReceiptState::Settled => (
                                                AutomationReceiptState::Settled,
                                                receipt_c.reason.clone(),
                                                None,
                                            ),
                                            AutomationReceiptState::Failed => (
                                                AutomationReceiptState::Failed,
                                                receipt_c.reason.clone(),
                                                None,
                                            ),
                                            AutomationReceiptState::Cancelled => {
                                                (fallback_terminal, receipt_c.reason.clone(), None)
                                            }
                                            AutomationReceiptState::Running => (
                                                AutomationReceiptState::Cancelling,
                                                receipt_c.reason.clone(),
                                                Some(now_ms.saturating_add(15_000)),
                                            ),
                                            _ => (
                                                AutomationReceiptState::Unknown,
                                                if slot_superseded {
                                                    receipt_c.reason.clone()
                                                } else {
                                                    reason
                                                },
                                                next_retry,
                                            ),
                                        }
                                    }
                                    Ok(Some(
                                        InboxInputPresence::Pending | InboxInputPresence::InFlight,
                                    )) => (
                                        AutomationReceiptState::Cancelling,
                                        receipt_c.reason.clone(),
                                        Some(now_ms.saturating_add(15_000)),
                                    ),
                                    Err(_) => (
                                        AutomationReceiptState::Cancelling,
                                        receipt_c.reason.clone(),
                                        Some(now_ms.saturating_add(15_000)),
                                    ),
                                    Ok(None) if history_res.is_err() || history_turn.is_some() => (
                                        AutomationReceiptState::Cancelling,
                                        receipt_c.reason.clone(),
                                        Some(now_ms.saturating_add(15_000)),
                                    ),
                                    Ok(None) => (fallback_terminal, receipt_c.reason.clone(), None),
                                },
                            }
                        }
                        Err(_) => (
                            AutomationReceiptState::Cancelling,
                            receipt_c.reason.clone(),
                            Some(now_ms.saturating_add(15_000)),
                        ),
                    }
                } else {
                    (fallback_terminal, receipt_c.reason.clone(), None)
                };
                rt_cancel.deps.automation_store.update_receipt(
                    &scope_cancel,
                    &receipt_c.id,
                    &AutomationReceiptPatch {
                        state: next_patch.0,
                        reason: next_patch.1,
                        turn_id: receipt_c.turn_id.clone(),
                        attempts: receipt_c.attempts,
                        retry_at: next_patch.2,
                        now_ms,
                    },
                )
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
            continue;
        }

        let action_kind = receipt
            .intent
            .pointer("/action/kind")
            .and_then(Value::as_str);
        let target_kind = receipt
            .intent
            .pointer("/action/parameters/target/kind")
            .and_then(Value::as_str);
        if action_kind.is_some_and(|k| k != "agent.invoke") || target_kind == Some("new") {
            let deps_upd = Arc::clone(&runtime.deps);
            let scope_upd = scope.clone();
            let receipt_c = receipt.clone();
            tokio::task::spawn_blocking(move || {
                deps_upd.automation_store.update_receipt(
                    &scope_upd,
                    &receipt_c.id,
                    &AutomationReceiptPatch {
                        state: AutomationReceiptState::Blocked,
                        reason: Some("action_capability_unavailable".to_string()),
                        turn_id: receipt_c.turn_id.clone(),
                        attempts: receipt_c.attempts,
                        retry_at: Some(now_ms.saturating_add(15_000)),
                        now_ms,
                    },
                )
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
            continue;
        }

        let rt_rec = runtime.clone();
        let scope_rec = scope.clone();
        let target_sid_rec = target_sid.clone();
        let receipt_rec = receipt.clone();
        let adopt_opt = tokio::task::spawn_blocking(move || -> PortResult<Option<bool>> {
            match reconcile_receipt_before_dispatch(
                &rt_rec,
                &scope_rec.workspace_id,
                &target_sid_rec,
                &receipt_rec,
                now_ms,
            ) {
                ReconcileReceiptOutcome::Resolve {
                    state,
                    reason,
                    retry_at,
                } => {
                    rt_rec.deps.automation_store.update_receipt(
                        &scope_rec,
                        &receipt_rec.id,
                        &AutomationReceiptPatch {
                            state,
                            reason,
                            turn_id: receipt_rec.turn_id.clone(),
                            attempts: receipt_rec.attempts,
                            retry_at,
                            now_ms,
                        },
                    )?;
                    Ok(None)
                }
                ReconcileReceiptOutcome::DispatchNewOrUnsubmitted => Ok(Some(false)),
                ReconcileReceiptOutcome::AdoptUnbatchedTsOrphan => Ok(Some(true)),
            }
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
        let Some(adopt_unbatched_orphan) = adopt_opt else {
            continue;
        };

        let Some(owner_uid_str) = receipt
            .rule
            .get("ownerUserId")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        else {
            let deps_upd = Arc::clone(&runtime.deps);
            let scope_upd = scope.clone();
            let receipt_c = receipt.clone();
            tokio::task::spawn_blocking(move || {
                deps_upd.automation_store.update_receipt(
                    &scope_upd,
                    &receipt_c.id,
                    &AutomationReceiptPatch {
                        state: AutomationReceiptState::Blocked,
                        reason: Some("permission_denied".to_string()),
                        turn_id: receipt_c.turn_id.clone(),
                        attempts: receipt_c.attempts.saturating_add(1),
                        retry_at: None,
                        now_ms,
                    },
                )
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
            continue;
        };
        let owner_uid = lody_app::UserId(owner_uid_str.to_string());
        let gate =
            inspect_target_session_gate(runtime, &scope.workspace_id, &target_sid, &owner_uid)
                .await;

        match decide_continuation_gate(gate, receipt.attempts, now_ms) {
            ContinuationGateDecision::Block { reason } => {
                let deps_upd = Arc::clone(&runtime.deps);
                let scope_upd = scope.clone();
                let receipt_c = receipt.clone();
                tokio::task::spawn_blocking(move || {
                    deps_upd.automation_store.update_receipt(
                        &scope_upd,
                        &receipt_c.id,
                        &AutomationReceiptPatch {
                            state: AutomationReceiptState::Blocked,
                            reason: Some(reason.to_string()),
                            turn_id: receipt_c.turn_id.clone(),
                            attempts: receipt_c.attempts,
                            retry_at: None,
                            now_ms,
                        },
                    )
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
            }
            ContinuationGateDecision::Drop { reason } => {
                let deps_upd = Arc::clone(&runtime.deps);
                let scope_upd = scope.clone();
                let receipt_c = receipt.clone();
                tokio::task::spawn_blocking(move || {
                    deps_upd.automation_store.update_receipt(
                        &scope_upd,
                        &receipt_c.id,
                        &AutomationReceiptPatch {
                            state: AutomationReceiptState::Failed,
                            reason: Some(reason.to_string()),
                            turn_id: receipt_c.turn_id.clone(),
                            attempts: receipt_c.attempts,
                            retry_at: None,
                            now_ms,
                        },
                    )
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
            }
            ContinuationGateDecision::RetryLater {
                attempts,
                retry_at_ms,
                reason,
            } => {
                let deps_upd = Arc::clone(&runtime.deps);
                let scope_upd = scope.clone();
                let receipt_c = receipt.clone();
                tokio::task::spawn_blocking(move || {
                    deps_upd.automation_store.update_receipt(
                        &scope_upd,
                        &receipt_c.id,
                        &AutomationReceiptPatch {
                            state: AutomationReceiptState::Waiting,
                            reason: Some(reason.to_string()),
                            turn_id: receipt_c.turn_id.clone(),
                            attempts,
                            retry_at: Some(retry_at_ms),
                            now_ms,
                        },
                    )
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
            }
            ContinuationGateDecision::FailPermanent { attempts, reason } => {
                let deps_upd = Arc::clone(&runtime.deps);
                let scope_upd = scope.clone();
                let receipt_c = receipt.clone();
                tokio::task::spawn_blocking(move || {
                    deps_upd.automation_store.update_receipt(
                        &scope_upd,
                        &receipt_c.id,
                        &AutomationReceiptPatch {
                            state: AutomationReceiptState::Failed,
                            reason: Some(reason.to_string()),
                            turn_id: receipt_c.turn_id.clone(),
                            attempts,
                            retry_at: None,
                            now_ms,
                        },
                    )
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
            }
            ContinuationGateDecision::DispatchTurn => {
                let rt_disp = runtime.clone();
                let scope_disp = scope.clone();
                let target_sid_disp = target_sid.clone();
                let receipt_disp = receipt.clone();
                let owner_uid_disp = owner_uid.clone();
                let turn_id_opt =
                    tokio::task::spawn_blocking(move || -> PortResult<Option<(TurnId, bool)>> {
                        let prompt_text = resolve_automation_invocation_prompt(&receipt_disp);
                        let turn_id = receipt_disp
                            .turn_id
                            .clone()
                            .unwrap_or_else(|| TurnId(format!("auto_{}", receipt_disp.id)));
                        if !adopt_unbatched_orphan
                            && rt_disp.queue_loro_continuation(
                                &scope_disp.workspace_id,
                                &target_sid_disp,
                                &turn_id,
                                &owner_uid_disp,
                                &prompt_text,
                                0,
                                Some(&receipt_disp),
                            )?
                        {
                            return Ok(Some((turn_id, true)));
                        }
                        let mut admitted = match rt_disp.prepare_host_admitted_turn(
                            &scope_disp.workspace_id,
                            &target_sid_disp,
                            &turn_id,
                            InboxCategory::Automation,
                            owner_uid_disp.clone(),
                            prompt_text.clone(),
                            "default".to_string(),
                        ) {
                            Ok(input) => input,
                            Err(_) => {
                                rt_disp.deps.automation_store.update_receipt(
                                    &scope_disp,
                                    &receipt_disp.id,
                                    &AutomationReceiptPatch {
                                        state: AutomationReceiptState::Waiting,
                                        reason: Some("signing_unavailable".to_string()),
                                        turn_id: Some(turn_id),
                                        attempts: receipt_disp.attempts.saturating_add(1),
                                        retry_at: Some(
                                            now_ms.saturating_add(SIGNING_RETRY_DELAY_MS),
                                        ),
                                        now_ms,
                                    },
                                )?;
                                return Ok(None);
                            }
                        };
                        if let Some(cfg) = resolve_automation_prepared_config(&receipt_disp) {
                            let mcp_ids = lody_ports::read_turn_mcp_server_ids(Some(cfg));
                            if !mcp_ids.is_empty() {
                                admitted.mcp_server_ids = mcp_ids;
                            }
                        }

                        if adopt_unbatched_orphan {
                            if rt_disp
                                .deps
                                .inbox
                                .adopt_unbatched_automation_turn(&admitted)?
                                == AdmissionVerdict::DuplicateIgnored
                            {
                                rt_disp.deps.automation_store.update_receipt(
                                    &scope_disp,
                                    &receipt_disp.id,
                                    &AutomationReceiptPatch {
                                        state: AutomationReceiptState::Running,
                                        reason: receipt_disp.reason.clone(),
                                        turn_id: Some(turn_id),
                                        attempts: receipt_disp.attempts,
                                        retry_at: Some(
                                            now_ms.saturating_add(DISPATCH_RECONCILE_DELAY_MS),
                                        ),
                                        now_ms,
                                    },
                                )?;
                                return Ok(None);
                            }
                        } else {
                            rt_disp.deps.inbox.admit_turn(&admitted)?;
                        }

                        if let Ok(false) = rt_disp.deps.history.is_user_turn_durable(
                            &scope_disp.workspace_id,
                            &target_sid_disp,
                            &turn_id,
                        ) {
                            ignore_unwired(rt_disp.deps.history.upsert_turn_record(
                                &scope_disp.workspace_id,
                                &target_sid_disp,
                                &HistoryTurnRecord {
                                    turn_id: turn_id.clone(),
                                    author_user_id: Some(owner_uid_disp),
                                    user_prompt: prompt_text,
                                    assistant_blocks: Vec::new(),
                                    outcome: None,
                                },
                            ))?;
                        }

                        Ok(Some((turn_id, false)))
                    })
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

                let Some((turn_id, queued_loro)) = turn_id_opt else {
                    continue;
                };

                if !queued_loro {
                    let handle = runtime.ensure_session_actor(
                        &scope.workspace_id,
                        &target_sid,
                        None,
                        None,
                        None,
                        false,
                        None,
                    )?;
                    handle.wake_inbox().await?;
                }

                let deps_queued = Arc::clone(&runtime.deps);
                let scope_queued = scope.clone();
                let receipt_c = receipt.clone();
                tokio::task::spawn_blocking(move || {
                    deps_queued.automation_store.update_receipt(
                        &scope_queued,
                        &receipt_c.id,
                        &AutomationReceiptPatch {
                            state: AutomationReceiptState::Queued,
                            reason: None,
                            turn_id: Some(turn_id),
                            attempts: receipt_c.attempts.saturating_add(1),
                            retry_at: Some(now_ms.saturating_add(DISPATCH_RECONCILE_DELAY_MS)),
                            now_ms,
                        },
                    )
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
            }
        }
    }
    Ok(())
}

impl DaemonRuntime {
    pub(crate) fn dispatch_loro_continuation(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
        user_id: &lody_app::UserId,
        prompt: &str,
        chain_depth: u32,
    ) -> PortResult<bool> {
        self.queue_loro_continuation(
            workspace_id,
            session_id,
            turn_id,
            user_id,
            prompt,
            chain_depth,
            None,
        )
    }

    // Queue on the same document as a session_chat turn so that the Loro runner
    // owns promotion, ACP resume, project selection, and history publication.
    #[allow(clippy::too_many_arguments)]
    fn queue_loro_continuation(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
        user_id: &lody_app::UserId,
        prompt: &str,
        chain_depth: u32,
        receipt: Option<&AutomationReceiptRecord>,
    ) -> PortResult<bool> {
        use lody_ports::{DataPlaneRoom, LoroSessionDocMutation};
        let Some(runner) = self.loro_runner.as_ref() else {
            return Ok(false);
        };
        if !matches!(
            self.resolve_workspace_mode(workspace_id)?,
            WorkspaceSecurityMode::Plaintext
        ) {
            return Ok(false);
        }
        let dp = &runner.data_plane;
        let sid = &session_id.0;
        let Some(meta) = dp.read_session_meta_entry(workspace_id, sid)? else {
            return Ok(false);
        };
        if meta.machine_id != self.deps.machine_id.0 || meta.is_archived || meta.is_deleted {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "Continuation target unavailable",
            ));
        }
        let is_roost = meta.history_backend.as_deref() == Some("roost");
        let operation_id = receipt
            .map(|r| r.id.clone())
            .unwrap_or_else(|| format!("queue:{}", turn_id.0));
        let probe = self.deps.engine.probe_session_doc_automation_turn(
            workspace_id,
            session_id,
            &operation_id,
            turn_id,
        )?;
        if probe.as_ref().is_some_and(|p| p.mq_unreadable) {
            return Ok(false);
        }
        let submitted = probe.is_some_and(|p| {
            p.in_message_queue
                || p.in_doc_history
                || p.handled_by_meta
                || p.processing_matches
                || p.ledger_present
        });
        if !submitted {
            let previous = meta
                .latest_user_msg_id
                .as_deref()
                .map(|id| {
                    if is_roost {
                        return Ok(dp
                            .roost_read_raw_entries(workspace_id, sid)?
                            .into_iter()
                            .rev()
                            .find(|row| row.get("id").and_then(Value::as_str) == Some(id)));
                    }
                    dp.read_loro_session_history_entry(workspace_id, sid, id)
                })
                .transpose()?
                .flatten();
            let mut config = json!({
                "prompt": prompt,
                "agentConfigId": meta.agent_config_id,
                "cliType": meta.cli_type,
                "agentType": meta.agent_type,
                "chainDepth": chain_depth,
            });
            for prior in [
                previous.as_ref().and_then(|v| v.get("inputConfig")),
                receipt.and_then(resolve_automation_prepared_config),
            ]
            .into_iter()
            .flatten()
            {
                for key in ["modeId", "modelId", "configOptionValues", "mcpServerIds"] {
                    if let Some(value) = prior.get(key) {
                        config[key] = value.clone();
                    }
                }
            }
            if let Some(r) = receipt {
                let event_identity = json!([r.event["source"], r.event["id"]]).to_string();
                config["_lodyAutomation"] = json!({
                    "invocationId": r.id,
                    "ruleId": r.rule["id"],
                    "ruleRevision": r.rule["revision"],
                    "eventRef": crate::mcp_session_orchestration::sha256_hex(&event_identity),
                    "authorizationUserId": user_id.0
                });
            }
            let now = self.deps.clock.now_epoch_ms().as_i64();
            dp.mutate_loro_session_doc(
                workspace_id,
                sid,
                is_roost,
                &LoroSessionDocMutation::EnqueueMqMessage {
                    item: json!({
                        "task": prompt,
                        "userTurnId": turn_id.0,
                        "operationId": operation_id,
                        "userId": user_id.0,
                        "author": {"v": 1, "kind": "system"},
                        "acpSessionConfig": config,
                        "paused": false,
                        "createdAt": now
                    }),
                },
            )?;
            dp.update_loro_session_meta_fields(
                workspace_id,
                sid,
                &BTreeMap::from([
                    ("lastMessageAt".into(), json!(now)),
                    ("lastActivityAt".into(), json!(now)),
                    ("messageQueueUpdatedAt".into(), json!(now)),
                ]),
            )?;
        }
        if let Some(sink) = self.push_sink_slot.read().clone() {
            sink.notify_room_updated(
                &workspace_id.0,
                DataPlaneRoom::Doc {
                    doc_id: format!("session-{sid}"),
                },
            );
            sink.notify_room_updated(&workspace_id.0, DataPlaneRoom::Meta);
        }
        runner.schedule_session_drain(workspace_id.clone(), sid.clone());
        Ok(true)
    }
}

async fn inspect_target_session_gate(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    owner_user_id: &lody_app::UserId,
) -> TargetSessionGate {
    let Ok(mode) = runtime.resolve_workspace_mode(workspace_id) else {
        return TargetSessionGate::TemporarilyUnavailable;
    };

    match runtime
        .deps
        .engine
        .read_session_meta(workspace_id, session_id)
    {
        Ok(Some(meta)) => {
            if meta.deleted || meta.status == SessionRunStatus::Archived {
                return TargetSessionGate::ArchivedOrDeleted;
            }
            if &meta.workspace_id != workspace_id
                || meta.owner_machine_id != runtime.deps.machine_id
                || &meta.owner_user_id != owner_user_id
            {
                return TargetSessionGate::PermissionDenied;
            }
            if meta.queue_paused {
                return TargetSessionGate::CollaborationStopped;
            }
        }
        Ok(None) => {
            if runtime.deps.engine.is_connected() {
                return TargetSessionGate::ArchivedOrDeleted;
            }
            if !matches!(mode, WorkspaceSecurityMode::Plaintext) || workspace_id.0 != "local" {
                return TargetSessionGate::TemporarilyUnavailable;
            }
            let Some(handle) = runtime.session_handle(workspace_id, session_id) else {
                return TargetSessionGate::TemporarilyUnavailable;
            };
            match handle.inspect_driving_user().await {
                Ok(Some(ref uid)) if uid == owner_user_id => {}
                Ok(Some(_)) => return TargetSessionGate::PermissionDenied,
                _ => return TargetSessionGate::TemporarilyUnavailable,
            }
        }
        Err(err)
            if err.kind == PortErrorKind::Unavailable
                && !runtime.deps.engine.is_connected()
                && matches!(mode, WorkspaceSecurityMode::Plaintext)
                && workspace_id.0 == "local" =>
        {
            let Some(handle) = runtime.session_handle(workspace_id, session_id) else {
                return TargetSessionGate::TemporarilyUnavailable;
            };
            match handle.inspect_driving_user().await {
                Ok(Some(ref uid)) if uid == owner_user_id => {}
                Ok(Some(_)) => return TargetSessionGate::PermissionDenied,
                _ => return TargetSessionGate::TemporarilyUnavailable,
            }
        }
        Err(_) => return TargetSessionGate::TemporarilyUnavailable,
    }

    if let Some(handle) = runtime.session_handle(workspace_id, session_id)
        && let Ok(paused) = handle.inspect_inbox_paused().await
        && paused
    {
        return TargetSessionGate::CollaborationStopped;
    }

    TargetSessionGate::Ready
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_run_registry_uses_generation_to_prevent_stale_cleanup() {
        let registry = ManagedRunRegistry::default();
        let (tx1, _rx1) = watch::channel(false);
        let gen1 = registry.next_gen.fetch_add(1, Ordering::Relaxed) + 1;
        registry.active.lock().insert(
            "wait-1".to_string(),
            ManagedRunEntry {
                gen_id: gen1,
                cancel_tx: tx1,
            },
        );
        let (tx2, _rx2) = watch::channel(false);
        let gen2 = registry.next_gen.fetch_add(1, Ordering::Relaxed) + 1;
        registry.active.lock().insert(
            "wait-1".to_string(),
            ManagedRunEntry {
                gen_id: gen2,
                cancel_tx: tx2,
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
}
