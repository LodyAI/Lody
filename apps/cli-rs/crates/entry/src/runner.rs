#![forbid(unsafe_code)]

use crate::host_lease::{HostEndpoint, HostLease, HostMode, HostRecord};
use crate::ipc::{DaemonRunMetadata, probe_live_daemon, send_unix_http};
use lody_app::{ClockPort, PortError, PortErrorKind, PortResult};
use lody_ports::MonotonicMs;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

const RUNNER_STATE_FILENAME: &str = "runner-state.json";
const RUNNER_LOCK_FILENAME: &str = "runner.lock";
const CLI_EXIT_CODE_AUTH_FAILURE: i32 = 2;
const CLI_EXIT_CODE_REMOTE_RESTART: i32 = 42;
const CLI_EXIT_CODE_RETRYABLE_STARTUP: i32 = 44;
const DEFAULT_MIN_RETRY_DELAY: Duration = Duration::from_secs(1);
const DEFAULT_MAX_RETRY_DELAY: Duration = Duration::from_secs(60);
const DEFAULT_HEALTHY_RUN_DURATION: Duration = Duration::from_secs(60);
const DEFAULT_HEALTH_TIMEOUT: Duration = Duration::from_secs(3 * 60);
const DEFAULT_CRASH_WINDOW: Duration = Duration::from_secs(5 * 60);
const DEFAULT_CRASH_THRESHOLD: usize = 10;
const DEFAULT_POLL_INTERVAL: Duration = Duration::from_millis(100);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseSpec {
    pub version: String,
    pub executable_path: PathBuf,
    pub sha256_hex: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SwitchPolicy {
    WhenIdle,
    Immediate,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingUpgradeOp {
    pub operation_id: String,
    pub candidate: ReleaseSpec,
    pub switch_policy: SwitchPolicy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpgradeOutcomeKind {
    Waiting,
    Applied,
    PreparationFailed,
    DrainFailed,
    RolledBack,
    RollbackFailed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpgradeOutcomeRecord {
    pub operation_id: String,
    pub outcome: UpgradeOutcomeKind,
    pub running_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub recorded_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerStateRecord {
    pub current_release: ReleaseSpec,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_healthy_release: Option<ReleaseSpec>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_upgrade: Option<PendingUpgradeOp>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_outcome: Option<UpgradeOutcomeRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supervisor_pid: Option<u32>,
    /// Only the OS autostart entry restores the previous runner selection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paired_workspace: Option<String>,
}

fn runner_lock_path(data_dir: &Path) -> PathBuf {
    data_dir.join("run").join(RUNNER_LOCK_FILENAME)
}

fn open_runner_lock_file(data_dir: &Path, create: bool) -> std::io::Result<File> {
    let path = runner_lock_path(data_dir);
    if create && let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut opts = fs::OpenOptions::new();
    opts.read(true).write(true).truncate(false);
    if create {
        opts.create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
    }
    opts.open(&path)
}

/// Returns whether a live runner currently holds the exclusive `runner.lock` for `data_dir`.
pub(crate) fn is_runner_lock_held(data_dir: &Path) -> bool {
    let Ok(file) = open_runner_lock_file(data_dir, false) else {
        return false;
    };
    let mut lock = fd_lock::RwLock::new(file);
    matches!(lock.try_write(), Err(err) if err.kind() == std::io::ErrorKind::WouldBlock)
}

/// Returns the PID recorded in `runner.lock` only while a live runner holds the exclusive lock.
/// A stale PID left in `runner-state.json` after a crash or reboot never qualifies.
pub fn live_runner_pid(data_dir: &Path) -> Option<u32> {
    let path = runner_lock_path(data_dir);
    let file = open_runner_lock_file(data_dir, false).ok()?;
    let mut lock = fd_lock::RwLock::new(file);
    match lock.try_write() {
        Ok(_guard) => None,
        Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
            let raw = fs::read_to_string(&path).ok()?;
            let pid = raw.trim().parse::<u32>().ok().filter(|&p| p > 0)?;
            crate::daemon_lifecycle::process_is_alive(pid).then_some(pid)
        }
        Err(_) => None,
    }
}

fn clear_runner_pid_if_owned(data_dir: &Path, pid: u32) {
    if let Ok(Some(mut state)) = load_runner_state(data_dir)
        && state.supervisor_pid == Some(pid)
    {
        state.supervisor_pid = None;
        lody_telemetry::ResultObserveExt::log_debug_if_err(
            save_runner_state(data_dir, &state),
            "runner.clear_supervisor_pid",
        );
    }
}

pub(crate) fn stop_runner_pid(
    data_dir: &Path,
    pid: u32,
    signal_immediately: bool,
    clock: &dyn ClockPort,
) -> Result<(), String> {
    let wait_for_exit = |budget_ms: u64| {
        let started = clock.now_monotonic_ms();
        while clock.now_monotonic_ms().elapsed_since(started) < budget_ms {
            if !crate::daemon_lifecycle::process_is_alive(pid) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        !crate::daemon_lifecycle::process_is_alive(pid)
    };
    let exited = if signal_immediately {
        false
    } else {
        wait_for_exit(5_000)
    };
    if !exited {
        #[cfg(unix)]
        if let Some(raw_pid) = i32::try_from(pid)
            .ok()
            .and_then(rustix::process::Pid::from_raw)
        {
            lody_telemetry::ResultObserveExt::log_debug_if_err(
                rustix::process::kill_process(raw_pid, rustix::process::Signal::TERM),
                "runner.term_runner",
            );
        }
        if !wait_for_exit(2_000) {
            return Err("timed out waiting for lody daemon runner to stop".to_string());
        }
    }
    clear_runner_pid_if_owned(data_dir, pid);
    Ok(())
}

pub fn runner_state_path(data_dir: &Path) -> PathBuf {
    data_dir.join("run").join(RUNNER_STATE_FILENAME)
}

pub fn compute_file_sha256_hex(path: &Path) -> PortResult<String> {
    let meta = fs::metadata(path)
        .map_err(|e| PortError::new(PortErrorKind::NotFound, format!("binary metadata: {e}")))?;
    if !meta.is_file() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "release executable path is not a regular file",
        ));
    }
    let mut file = File::open(path)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("open binary: {e}")))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 32 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("read binary: {e}")))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

pub fn verify_release_binary(spec: &ReleaseSpec) -> PortResult<()> {
    let expected = spec.sha256_hex.trim().to_ascii_lowercase();
    if expected.len() != 64 || !expected.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid release sha256 digest",
        ));
    }
    let actual = compute_file_sha256_hex(&spec.executable_path)?;
    if actual != expected {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            format!("release sha256 mismatch: expected {expected}, got {actual}"),
        ));
    }
    Ok(())
}

pub fn load_runner_state(data_dir: &Path) -> PortResult<Option<RunnerStateRecord>> {
    let path = runner_state_path(data_dir);
    if !path.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    let parsed: RunnerStateRecord = serde_json::from_str(&raw)
        .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
    Ok(Some(parsed))
}

pub fn save_runner_state(data_dir: &Path, state: &RunnerStateRecord) -> PortResult<()> {
    let path = runner_state_path(data_dir);
    let encoded = serde_json::to_string_pretty(state)
        .map_err(|e| PortError::from_source(PortErrorKind::Internal, "encode runner state", e))?;
    #[cfg(unix)]
    {
        crate::ipc::write_private_file_atomic(&path, encoded.as_bytes()).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Unavailable,
                format!("write private runner state {}", path.display()),
                e,
            )
        })?;
    }
    #[cfg(not(unix))]
    {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                PortError::from_source(PortErrorKind::Unavailable, "create runner state dir", e)
            })?;
        }
        let tmp = path.with_extension(format!("json.tmp.{}", std::process::id()));
        fs::write(&tmp, encoded).map_err(|e| {
            PortError::from_source(PortErrorKind::Unavailable, "write runner state tmp", e)
        })?;
        fs::rename(&tmp, &path).map_err(|e| {
            PortError::from_source(PortErrorKind::Unavailable, "rename runner state", e)
        })?;
    }
    Ok(())
}

pub struct RunnerLaunchConfig {
    pub data_dir: PathBuf,
    pub extra_args: Vec<String>,
    pub extra_env: Vec<(String, String)>,
    pub drain_timeout: Duration,
    pub health_timeout: Duration,
    /// Stable entrypoint binary (`<data_dir>/rust/bin/lody`) atomically replaced only after an
    /// upgrade passes its health check. Left untouched on rollback or failure.
    pub stable_bin_path: Option<PathBuf>,
    /// Directory containing staged release subdirectories (`<data_dir>/rust/releases/<sha>/lody`).
    /// After an upgrade finishes, subdirectories belonging to neither `current_release` nor
    /// `last_healthy_release` are deleted.
    pub releases_dir: Option<PathBuf>,
}

/// Persists a verified `pending_upgrade` into `run/runner-state.json` so the live runner executes
/// it via `execute_managed_upgrade_step` on its next poll tick.
pub fn queue_pending_upgrade(data_dir: &Path, op: PendingUpgradeOp) -> PortResult<()> {
    let mut state = load_runner_state(data_dir)?.ok_or_else(|| {
        PortError::new(
            PortErrorKind::Unavailable,
            "runner state missing; daemon is not managed by lody daemon runner",
        )
    })?;
    if state.pending_upgrade.is_some() {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "another daemon upgrade is already pending",
        ));
    }
    state.pending_upgrade = Some(op);
    save_runner_state(data_dir, &state)
}

/// Records `waiting` or `failed` phase for an upgrade that has not yet been queued to the runner
/// (e.g. while waiting for active sessions on `when-idle`, or after expiry/cancellation).
pub fn record_upgrade_wait_outcome(
    data_dir: &Path,
    operation_id: &str,
    outcome: UpgradeOutcomeKind,
    target_version: &str,
    reason: Option<String>,
    recorded_at_ms: i64,
) -> PortResult<()> {
    let mut state = load_runner_state(data_dir)?.ok_or_else(|| {
        PortError::new(
            PortErrorKind::Unavailable,
            "runner state missing; daemon is not managed by lody daemon runner",
        )
    })?;
    state.last_outcome = Some(UpgradeOutcomeRecord {
        operation_id: operation_id.to_string(),
        outcome,
        running_version: target_version.to_string(),
        reason,
        recorded_at_ms,
    });
    save_runner_state(data_dir, &state)
}

/// Marks a leftover `waiting` upgrade outcome as `failed` after a daemon restart when no
/// `pending_upgrade` was queued, since the in-memory idle wait is not resumed.
pub fn clear_stale_waiting_upgrade_outcome(
    data_dir: &Path,
    recorded_at_ms: i64,
) -> PortResult<bool> {
    let Some(mut state) = load_runner_state(data_dir)? else {
        return Ok(false);
    };
    if state.pending_upgrade.is_some() {
        return Ok(false);
    }
    let Some(last) = state.last_outcome.as_mut() else {
        return Ok(false);
    };
    if last.outcome != UpgradeOutcomeKind::Waiting {
        return Ok(false);
    }
    last.outcome = UpgradeOutcomeKind::PreparationFailed;
    last.reason = Some("Daemon restarted before the update could switch.".to_string());
    last.recorded_at_ms = recorded_at_ms;
    save_runner_state(data_dir, &state)?;
    Ok(true)
}

fn atomically_replace_file(src: &Path, dst: &Path) -> std::io::Result<()> {
    let parent = dst.parent().ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "stable binary path has no parent directory",
        )
    })?;
    fs::create_dir_all(parent)?;
    let tmp = parent.join(format!(".lody-upgrade-{}.tmp", std::process::id()));
    let copy_res = (|| -> std::io::Result<()> {
        let mut reader = File::open(src)?;
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o755);
        }
        let mut writer = opts.open(&tmp)?;
        std::io::copy(&mut reader, &mut writer)?;
        writer.sync_all()?;
        drop(writer);
        fs::rename(&tmp, dst)?;
        Ok(())
    })();
    if copy_res.is_err() {
        lody_telemetry::ResultObserveExt::log_debug_if_err(
            fs::remove_file(&tmp),
            "runner.cleanup_stable_bin_tmp",
        );
    }
    copy_res
}

fn release_parent_if_inside(releases_dir: &Path, exe: &Path) -> Option<PathBuf> {
    let parent = exe.parent()?;
    (parent.parent() == Some(releases_dir)).then(|| parent.to_path_buf())
}

fn prune_old_releases(releases_dir: &Path, state: &RunnerStateRecord) {
    let keep_current =
        release_parent_if_inside(releases_dir, &state.current_release.executable_path);
    let keep_healthy = state
        .last_healthy_release
        .as_ref()
        .and_then(|r| release_parent_if_inside(releases_dir, &r.executable_path));
    let Ok(entries) = fs::read_dir(releases_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        if keep_current.as_deref() == Some(path.as_path())
            || keep_healthy.as_deref() == Some(path.as_path())
        {
            continue;
        }
        lody_telemetry::ResultObserveExt::log_debug_if_err(
            fs::remove_dir_all(&path),
            "runner.prune_old_release",
        );
    }
}

fn spawn_release_child(spec: &ReleaseSpec, cfg: &RunnerLaunchConfig) -> PortResult<Child> {
    let mut cmd = Command::new(&spec.executable_path);
    if cfg.extra_args.is_empty() {
        cmd.args(["daemon", "run"]);
    } else {
        cmd.args(&cfg.extra_args);
    }
    cmd.env_remove("LODY_ELECTRON_BOOTSTRAP");
    for (k, v) in &cfg.extra_env {
        cmd.env(k, v);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd.spawn()
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("spawn release: {e}")))
}

fn request_graceful_stop_and_confirm(
    data_dir: &Path,
    child: &mut Child,
    drain_timeout: Duration,
    clock: &dyn ClockPort,
) -> bool {
    if let Some(meta) = DaemonRunMetadata::read(data_dir)
        && let Some(token) = meta.token.as_deref()
    {
        lody_telemetry::ResultObserveExt::log_debug_if_err(
            send_unix_http(
                Path::new(&meta.control_socket_path),
                "POST",
                "/daemon-shutdown",
                Some(token),
                Some(&serde_json::json!({})),
            ),
            "runner.shutdown_request",
        );
    }
    let drain_ms = u64::try_from(drain_timeout.as_millis()).unwrap_or(u64::MAX);
    let started = clock.now_monotonic_ms();
    while clock.now_monotonic_ms().elapsed_since(started) < drain_ms {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    lody_telemetry::ResultObserveExt::log_debug_if_err(child.kill(), "runner.kill_child");
    let kill_started = clock.now_monotonic_ms();
    while clock.now_monotonic_ms().elapsed_since(kill_started) < 2_000 {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    false
}

fn wait_for_healthy_release(
    data_dir: &Path,
    child: &mut Child,
    expected_version: &str,
    health_timeout: Duration,
    clock: &dyn ClockPort,
) -> bool {
    let expected_pid = child.id();
    wait_for_healthy_with(
        expected_version,
        health_timeout,
        clock,
        || matches!(child.try_wait(), Ok(Some(_))),
        || probe_live_daemon(data_dir).map(|m| (m.pid, m.version)),
        expected_pid,
        || std::thread::sleep(Duration::from_millis(20)),
    )
}

fn wait_for_healthy_with<ExitedFn, ProbeFn, SleepFn>(
    expected_version: &str,
    health_timeout: Duration,
    clock: &dyn ClockPort,
    mut child_exited: ExitedFn,
    mut probe: ProbeFn,
    expected_pid: u32,
    mut sleep: SleepFn,
) -> bool
where
    ExitedFn: FnMut() -> bool,
    ProbeFn: FnMut() -> Option<(u32, String)>,
    SleepFn: FnMut(),
{
    let timeout_ms = u64::try_from(health_timeout.as_millis()).unwrap_or(u64::MAX);
    let started = clock.now_monotonic_ms();
    while clock.now_monotonic_ms().elapsed_since(started) < timeout_ms {
        if child_exited() {
            return false;
        }
        if let Some((pid, version)) = probe()
            && pid == expected_pid
            && version == expected_version
        {
            return true;
        }
        sleep();
    }
    false
}

pub fn execute_managed_upgrade_step(
    cfg: &RunnerLaunchConfig,
    state: &mut RunnerStateRecord,
    active_child: &mut Option<Child>,
    op: PendingUpgradeOp,
    clock: &dyn ClockPort,
) -> PortResult<UpgradeOutcomeRecord> {
    if let Err(err) = verify_release_binary(&op.candidate) {
        lody_telemetry::tracing::warn!(
            operation_id = %op.operation_id,
            candidate_version = %op.candidate.version,
            error = %err.message,
            "daemon upgrade candidate verification failed"
        );
        let outcome = UpgradeOutcomeRecord {
            operation_id: op.operation_id,
            outcome: UpgradeOutcomeKind::PreparationFailed,
            running_version: state.current_release.version.clone(),
            reason: Some(err.message),
            recorded_at_ms: clock.now_epoch_ms().as_i64(),
        };
        state.pending_upgrade = None;
        state.last_outcome = Some(outcome.clone());
        save_runner_state(&cfg.data_dir, state)?;
        return Ok(outcome);
    }

    let previous_healthy = state
        .last_healthy_release
        .clone()
        .unwrap_or_else(|| state.current_release.clone());
    state.last_healthy_release = Some(previous_healthy.clone());
    state.pending_upgrade = Some(op.clone());
    save_runner_state(&cfg.data_dir, state)?;

    if let Some(child) = active_child.as_mut()
        && !request_graceful_stop_and_confirm(&cfg.data_dir, child, cfg.drain_timeout, clock)
    {
        lody_telemetry::tracing::warn!(
            operation_id = %op.operation_id,
            running_version = %state.current_release.version,
            "daemon upgrade drain failed: previous daemon termination unconfirmed"
        );
        let outcome = UpgradeOutcomeRecord {
            operation_id: op.operation_id,
            outcome: UpgradeOutcomeKind::DrainFailed,
            running_version: state.current_release.version.clone(),
            reason: Some("previous daemon termination unconfirmed".to_string()),
            recorded_at_ms: clock.now_epoch_ms().as_i64(),
        };
        state.pending_upgrade = None;
        state.last_outcome = Some(outcome.clone());
        save_runner_state(&cfg.data_dir, state)?;
        return Ok(outcome);
    }
    *active_child = None;

    let candidate_started = spawn_release_child(&op.candidate, cfg);
    let mut candidate_healthy = false;
    let mut candidate_failure_reason = String::new();
    match candidate_started {
        Ok(mut cand_child) => {
            if wait_for_healthy_release(
                &cfg.data_dir,
                &mut cand_child,
                &op.candidate.version,
                cfg.health_timeout,
                clock,
            ) {
                candidate_healthy = true;
                *active_child = Some(cand_child);
            } else {
                request_graceful_stop_and_confirm(
                    &cfg.data_dir,
                    &mut cand_child,
                    cfg.drain_timeout.min(Duration::from_secs(2)),
                    clock,
                );
                candidate_failure_reason = "candidate failed local health probe".to_string();
            }
        }
        Err(err) => {
            candidate_failure_reason = err.message;
        }
    }

    if candidate_healthy {
        lody_telemetry::tracing::info!(
            operation_id = %op.operation_id,
            version = %op.candidate.version,
            "daemon upgrade applied"
        );
        state.current_release = op.candidate.clone();
        state.last_healthy_release = Some(op.candidate.clone());
        state.pending_upgrade = None;
        let outcome = UpgradeOutcomeRecord {
            operation_id: op.operation_id,
            outcome: UpgradeOutcomeKind::Applied,
            running_version: op.candidate.version,
            reason: None,
            recorded_at_ms: clock.now_epoch_ms().as_i64(),
        };
        state.last_outcome = Some(outcome.clone());
        save_runner_state(&cfg.data_dir, state)?;
        if let Some(ref stable_bin) = cfg.stable_bin_path
            && stable_bin.as_path() != op.candidate.executable_path.as_path()
            && let Err(err) = atomically_replace_file(&op.candidate.executable_path, stable_bin)
        {
            lody_telemetry::tracing::warn!(
                operation_id = %outcome.operation_id,
                error = %err,
                "failed to replace stable lody binary after healthy upgrade; keeping running release"
            );
        }
        if let Some(ref releases_dir) = cfg.releases_dir {
            prune_old_releases(releases_dir, state);
        }
        return Ok(outcome);
    }

    match spawn_release_child(&previous_healthy, cfg) {
        Ok(mut rollback_child) => {
            if wait_for_healthy_release(
                &cfg.data_dir,
                &mut rollback_child,
                &previous_healthy.version,
                cfg.health_timeout,
                clock,
            ) {
                *active_child = Some(rollback_child);
                state.current_release = previous_healthy.clone();
                state.pending_upgrade = None;
                lody_telemetry::tracing::warn!(
                    operation_id = %op.operation_id,
                    rolled_back_to = %previous_healthy.version,
                    reason = %candidate_failure_reason,
                    "daemon upgrade rolled back to previous healthy release"
                );
                let outcome = UpgradeOutcomeRecord {
                    operation_id: op.operation_id,
                    outcome: UpgradeOutcomeKind::RolledBack,
                    running_version: previous_healthy.version,
                    reason: Some(candidate_failure_reason),
                    recorded_at_ms: clock.now_epoch_ms().as_i64(),
                };
                state.last_outcome = Some(outcome.clone());
                save_runner_state(&cfg.data_dir, state)?;
                if let Some(ref releases_dir) = cfg.releases_dir {
                    prune_old_releases(releases_dir, state);
                }
                Ok(outcome)
            } else {
                request_graceful_stop_and_confirm(
                    &cfg.data_dir,
                    &mut rollback_child,
                    cfg.drain_timeout.min(Duration::from_secs(2)),
                    clock,
                );
                lody_telemetry::tracing::error!(
                    operation_id = %op.operation_id,
                    reason = %candidate_failure_reason,
                    "daemon upgrade rollback failed health check"
                );
                state.pending_upgrade = None;
                let outcome = UpgradeOutcomeRecord {
                    operation_id: op.operation_id,
                    outcome: UpgradeOutcomeKind::RollbackFailed,
                    running_version: String::new(),
                    reason: Some(format!(
                        "{candidate_failure_reason}; rollback release failed health check"
                    )),
                    recorded_at_ms: clock.now_epoch_ms().as_i64(),
                };
                state.last_outcome = Some(outcome.clone());
                save_runner_state(&cfg.data_dir, state)?;
                Ok(outcome)
            }
        }
        Err(err) => {
            lody_telemetry::tracing::error!(
                operation_id = %op.operation_id,
                reason = %candidate_failure_reason,
                rollback_error = %err.message,
                "daemon upgrade rollback spawn failed"
            );
            state.pending_upgrade = None;
            let outcome = UpgradeOutcomeRecord {
                operation_id: op.operation_id,
                outcome: UpgradeOutcomeKind::RollbackFailed,
                running_version: String::new(),
                reason: Some(format!(
                    "{candidate_failure_reason}; rollback spawn: {}",
                    err.message
                )),
                recorded_at_ms: clock.now_epoch_ms().as_i64(),
            };
            state.last_outcome = Some(outcome.clone());
            save_runner_state(&cfg.data_dir, state)?;
            Ok(outcome)
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct CrashRestartPolicy {
    min_retry_delay: Duration,
    max_retry_delay: Duration,
    healthy_run_duration: Duration,
    crash_window: Duration,
    crash_threshold: usize,
    poll_interval: Duration,
}

impl Default for CrashRestartPolicy {
    fn default() -> Self {
        Self {
            min_retry_delay: DEFAULT_MIN_RETRY_DELAY,
            max_retry_delay: DEFAULT_MAX_RETRY_DELAY,
            healthy_run_duration: DEFAULT_HEALTHY_RUN_DURATION,
            crash_window: DEFAULT_CRASH_WINDOW,
            crash_threshold: DEFAULT_CRASH_THRESHOLD,
            poll_interval: DEFAULT_POLL_INTERVAL,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum CrashRestartDecision {
    RestartAfter {
        delay: Duration,
        attempt: u32,
    },
    CircuitBreakerTripped {
        recent_crashes: usize,
        window_secs: u64,
    },
}

struct CrashRestartTracker {
    policy: CrashRestartPolicy,
    attempt: u32,
    recent_crash_ms: VecDeque<u64>,
}

impl CrashRestartTracker {
    fn new(policy: CrashRestartPolicy) -> Self {
        Self {
            policy,
            attempt: 0,
            recent_crash_ms: VecDeque::new(),
        }
    }

    fn reset(&mut self) {
        self.attempt = 0;
        self.recent_crash_ms.clear();
    }

    fn record_failure(&mut self, now_ms: u64, uptime_ms: u64) -> CrashRestartDecision {
        let healthy_ms =
            u64::try_from(self.policy.healthy_run_duration.as_millis()).unwrap_or(u64::MAX);
        if uptime_ms >= healthy_ms {
            self.reset();
        }
        let window_ms = u64::try_from(self.policy.crash_window.as_millis()).unwrap_or(u64::MAX);
        let cutoff = now_ms.saturating_sub(window_ms);
        while self.recent_crash_ms.front().is_some_and(|&ts| ts < cutoff) {
            self.recent_crash_ms.pop_front();
        }
        self.recent_crash_ms.push_back(now_ms);
        if self.recent_crash_ms.len() >= self.policy.crash_threshold {
            return CrashRestartDecision::CircuitBreakerTripped {
                recent_crashes: self.recent_crash_ms.len(),
                window_secs: self.policy.crash_window.as_secs(),
            };
        }
        let min_ms = u64::try_from(self.policy.min_retry_delay.as_millis()).unwrap_or(1_000);
        let max_ms = u64::try_from(self.policy.max_retry_delay.as_millis())
            .unwrap_or(u64::MAX)
            .max(min_ms);
        let shift = self.attempt.min(16);
        let delay_ms = min_ms.saturating_mul(1u64 << shift).min(max_ms);
        self.attempt = self.attempt.saturating_add(1);
        CrashRestartDecision::RestartAfter {
            delay: Duration::from_millis(delay_ms),
            attempt: self.attempt,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ChildPoll {
    Running,
    CleanExit,
    RemoteRestart,
    RetryableStartup,
    AuthFailure,
    UnexpectedExit(String),
}

trait SupervisedChild {
    fn poll_exit(&mut self) -> std::io::Result<ChildPoll>;
}

impl SupervisedChild for Child {
    fn poll_exit(&mut self) -> std::io::Result<ChildPoll> {
        match self.try_wait()? {
            None => Ok(ChildPoll::Running),
            Some(status) if status.success() => Ok(ChildPoll::CleanExit),
            Some(status) if status.code() == Some(CLI_EXIT_CODE_REMOTE_RESTART) => {
                Ok(ChildPoll::RemoteRestart)
            }
            Some(status) if status.code() == Some(CLI_EXIT_CODE_RETRYABLE_STARTUP) => {
                Ok(ChildPoll::RetryableStartup)
            }
            Some(status) if status.code() == Some(CLI_EXIT_CODE_AUTH_FAILURE) => {
                Ok(ChildPoll::AuthFailure)
            }
            Some(status) => Ok(ChildPoll::UnexpectedExit(status.to_string())),
        }
    }
}

fn duration_ms_u64(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

#[allow(clippy::too_many_arguments)]
fn supervise_daemon_loop<C, SpawnFn, UpgradeFn, SleepFn>(
    data_dir: &Path,
    state: &mut RunnerStateRecord,
    initial_child: C,
    policy: CrashRestartPolicy,
    clock: &dyn ClockPort,
    mut spawn_child: SpawnFn,
    mut handle_upgrade: UpgradeFn,
    mut sleep: SleepFn,
) -> PortResult<()>
where
    C: SupervisedChild,
    SpawnFn: FnMut(&ReleaseSpec) -> PortResult<C>,
    UpgradeFn: FnMut(
        &mut RunnerStateRecord,
        &mut Option<C>,
        PendingUpgradeOp,
    ) -> PortResult<UpgradeOutcomeRecord>,
    SleepFn: FnMut(Duration),
{
    let mut tracker = CrashRestartTracker::new(policy);
    let mut active_child: Option<(C, MonotonicMs)> =
        Some((initial_child, clock.now_monotonic_ms()));
    let mut pending_restart_at: Option<MonotonicMs> = None;

    loop {
        if let Ok(Some(disk_state)) = load_runner_state(data_dir)
            && let Some(op) = disk_state.pending_upgrade
        {
            let mut child_opt = active_child.take().map(|(child, _)| child);
            let outcome = handle_upgrade(state, &mut child_opt, op)?;
            if outcome.outcome == UpgradeOutcomeKind::RollbackFailed {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    outcome
                        .reason
                        .unwrap_or_else(|| "daemon runner rollback failed".to_string()),
                ));
            }
            active_child = child_opt.map(|child| (child, clock.now_monotonic_ms()));
            // If an upgrade aborted before launching a replacement (e.g.
            // PreparationFailed while already in crash backoff), resume
            // respawning the current release instead of idling with no child.
            pending_restart_at = active_child.is_none().then(|| clock.now_monotonic_ms());
            tracker.reset();
            continue;
        }

        if let Some((child, started_at)) = active_child.as_mut() {
            match child.poll_exit() {
                Ok(ChildPoll::Running) => {}
                Ok(ChildPoll::CleanExit) => {
                    lody_telemetry::tracing::info!("supervised daemon exited cleanly");
                    return Ok(());
                }
                Ok(ChildPoll::RemoteRestart) => {
                    lody_telemetry::tracing::info!(
                        "supervised daemon exited with remote restart code ({CLI_EXIT_CODE_REMOTE_RESTART}); respawning immediately"
                    );
                    active_child = None;
                    tracker.reset();
                    pending_restart_at = Some(clock.now_monotonic_ms());
                }
                Ok(ChildPoll::RetryableStartup) => {
                    let delay_ms = duration_ms_u64(policy.min_retry_delay);
                    lody_telemetry::tracing::warn!(
                        delay_ms,
                        "supervised daemon requested retryable startup ({CLI_EXIT_CODE_RETRYABLE_STARTUP}); retrying without crash accounting"
                    );
                    active_child = None;
                    tracker.reset();
                    pending_restart_at = Some(clock.now_monotonic_ms().add_ms(delay_ms));
                }
                Ok(ChildPoll::AuthFailure) => {
                    lody_telemetry::tracing::error!(
                        "supervised daemon stopped with auth/non-retryable startup failure ({CLI_EXIT_CODE_AUTH_FAILURE})"
                    );
                    return Err(PortError::new(
                        PortErrorKind::Unauthorized,
                        "supervised daemon stopped after non-retryable startup failure (exit code 2)",
                    ));
                }
                Ok(ChildPoll::UnexpectedExit(status)) => {
                    let now = clock.now_monotonic_ms();
                    let uptime_ms = now.elapsed_since(*started_at);
                    active_child = None;
                    match tracker.record_failure(now.as_u64(), uptime_ms) {
                        CrashRestartDecision::RestartAfter { delay, attempt } => {
                            let delay_ms = duration_ms_u64(delay);
                            lody_telemetry::tracing::warn!(
                                status = %status,
                                attempt,
                                delay_ms,
                                uptime_ms,
                                "supervised daemon exited unexpectedly; scheduling restart"
                            );
                            pending_restart_at = Some(now.add_ms(delay_ms));
                        }
                        CrashRestartDecision::CircuitBreakerTripped {
                            recent_crashes,
                            window_secs,
                        } => {
                            lody_telemetry::tracing::error!(
                                status = %status,
                                recent_crashes,
                                window_secs,
                                "supervised daemon crashed repeatedly; tripping circuit breaker"
                            );
                            return Err(PortError::new(
                                PortErrorKind::Unavailable,
                                format!(
                                    "supervised daemon crashed {recent_crashes} times within {window_secs}s (last status {status})"
                                ),
                            ));
                        }
                    }
                }
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        error = %err,
                        "failed to poll supervised daemon status"
                    );
                }
            }
        } else if let Some(restart_at) = pending_restart_at
            && clock.now_monotonic_ms().as_u64() >= restart_at.as_u64()
        {
            pending_restart_at = None;
            match spawn_child(&state.current_release) {
                Ok(child) => {
                    let now = clock.now_monotonic_ms();
                    lody_telemetry::tracing::info!(
                        version = %state.current_release.version,
                        "restarted supervised daemon"
                    );
                    active_child = Some((child, now));
                }
                Err(err) => {
                    let now = clock.now_monotonic_ms();
                    match tracker.record_failure(now.as_u64(), 0) {
                        CrashRestartDecision::RestartAfter { delay, attempt } => {
                            let delay_ms = duration_ms_u64(delay);
                            lody_telemetry::tracing::warn!(
                                error = %err.message,
                                attempt,
                                delay_ms,
                                "failed to respawn supervised daemon; retrying"
                            );
                            pending_restart_at = Some(now.add_ms(delay_ms));
                        }
                        CrashRestartDecision::CircuitBreakerTripped {
                            recent_crashes,
                            window_secs,
                        } => {
                            lody_telemetry::tracing::error!(
                                error = %err.message,
                                recent_crashes,
                                window_secs,
                                "supervised daemon respawn failed repeatedly; tripping circuit breaker"
                            );
                            return Err(PortError::new(
                                PortErrorKind::Unavailable,
                                format!(
                                    "supervised daemon failed {recent_crashes} times within {window_secs}s (last error: {})",
                                    err.message
                                ),
                            ));
                        }
                    }
                }
            }
        }

        sleep(policy.poll_interval);
    }
}

pub fn run_daemon_runner_foreground(
    data_dir: &Path,
    current_exe: &Path,
    version: &str,
    clock: &dyn ClockPort,
    paired_workspace: Option<&str>,
    host_endpoint: Option<&HostEndpoint>,
) -> PortResult<()> {
    // Hold an exclusive OS file lock for the runner's entire lifetime (never unlinked; Rust opens
    // files with O_CLOEXEC so the daemon child and its agents do not inherit the lock).
    let lock_file = open_runner_lock_file(data_dir, true)
        .map_err(|e| PortError::from_source(PortErrorKind::Unavailable, "open runner lock", e))?;
    let mut runner_lock = fd_lock::RwLock::new(lock_file);
    let mut lock_guard = match runner_lock.try_write() {
        Ok(guard) => guard,
        Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
            lody_telemetry::tracing::info!(
                "another lody daemon runner already holds runner.lock; exiting"
            );
            return Ok(());
        }
        Err(err) => {
            return Err(PortError::from_source(
                PortErrorKind::Unavailable,
                "acquire runner lock",
                err,
            ));
        }
    };
    let supervisor_pid = std::process::id();
    {
        use std::io::{Seek, SeekFrom, Write};
        lock_guard
            .set_len(0)
            .and_then(|()| lock_guard.seek(SeekFrom::Start(0)))
            .and_then(|_| lock_guard.write_all(supervisor_pid.to_string().as_bytes()))
            .and_then(|()| lock_guard.flush())
            .map_err(|e| {
                PortError::from_source(PortErrorKind::Unavailable, "write runner lock pid", e)
            })?;
    }

    let instance_id = format!("runner-{supervisor_pid}-{}", clock.now_epoch_ms().as_u64());
    // Held across every child restart and upgrade; children verify it through `LODY_SUPERVISOR_*`.
    let _host_lease = host_endpoint
        .map(|endpoint| {
            let record = HostRecord::current(
                instance_id.clone(),
                HostMode::Daemon,
                clock.now_epoch_ms().as_i64(),
            );
            HostLease::acquire(endpoint, record, None)
        })
        .transpose()?;

    let sha256_hex = compute_file_sha256_hex(current_exe)?;
    let initial_release = ReleaseSpec {
        version: version.to_string(),
        executable_path: current_exe.to_path_buf(),
        sha256_hex,
    };
    let mut state = match load_runner_state(data_dir)? {
        Some(mut existing) => {
            // With no upgrade pending, always run the binary the user started (e.g. after a
            // manual `install.sh` rerun replaced `rust/bin/lody` even when a previous remote
            // upgrade had switched `current_release` to `rust/releases/<sha>/lody`).
            if existing.pending_upgrade.is_none()
                && (existing.current_release.executable_path != initial_release.executable_path
                    || existing.current_release.sha256_hex != initial_release.sha256_hex
                    || existing.current_release.version != initial_release.version)
            {
                existing.current_release = initial_release.clone();
                existing.last_healthy_release = Some(initial_release.clone());
            }
            existing
        }
        None => RunnerStateRecord {
            current_release: initial_release.clone(),
            last_healthy_release: Some(initial_release),
            pending_upgrade: None,
            last_outcome: None,
            supervisor_pid: None,
            paired_workspace: None,
        },
    };
    state.paired_workspace = paired_workspace.map(str::to_owned);
    state.supervisor_pid = Some(supervisor_pid);
    save_runner_state(data_dir, &state)?;
    let token = hex::encode(Sha256::digest(
        format!("{instance_id}:{}", data_dir.display()).as_bytes(),
    ));
    let rust_root = data_dir.join("rust");
    let expected_bin = rust_root.join("bin").join("lody");
    let (stable_bin_path, releases_dir) = if current_exe == expected_bin {
        (Some(expected_bin), Some(rust_root.join("releases")))
    } else {
        (None, None)
    };
    let cfg = RunnerLaunchConfig {
        data_dir: data_dir.to_path_buf(),
        extra_args: paired_workspace
            .map(|reference| {
                vec![
                    "start".into(),
                    "--paired-workspace".into(),
                    reference.to_owned(),
                ]
            })
            .unwrap_or_default(),
        extra_env: vec![
            ("LODY_DAEMON_SUPERVISED".to_string(), "1".to_string()),
            ("LODY_SUPERVISOR_CONTRACT".to_string(), "3".to_string()),
            ("LODY_SUPERVISOR_INSTANCE_ID".to_string(), instance_id),
            (
                "LODY_SUPERVISOR_PID".to_string(),
                supervisor_pid.to_string(),
            ),
            ("LODY_SUPERVISOR_TOKEN".to_string(), token),
        ],
        drain_timeout: Duration::from_secs(10),
        health_timeout: DEFAULT_HEALTH_TIMEOUT,
        stable_bin_path,
        releases_dir,
    };

    lody_telemetry::tracing::info!(
        version = %state.current_release.version,
        pid = std::process::id(),
        "daemon runner watchdog started"
    );
    let initial_child = match spawn_release_child(&state.current_release, &cfg) {
        Ok(child) => child,
        Err(err) => {
            clear_runner_pid_if_owned(data_dir, supervisor_pid);
            return Err(err);
        }
    };
    let result = supervise_daemon_loop(
        data_dir,
        &mut state,
        initial_child,
        CrashRestartPolicy::default(),
        clock,
        |spec| spawn_release_child(spec, &cfg),
        |runner_state, active_child, op| {
            execute_managed_upgrade_step(&cfg, runner_state, active_child, op, clock)
        },
        std::thread::sleep,
    );
    clear_runner_pid_if_owned(data_dir, supervisor_pid);
    drop(lock_guard);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_app::VirtualClock;
    use std::cell::RefCell;
    use std::rc::Rc;

    struct ScriptedChild {
        polls: VecDeque<ChildPoll>,
    }

    impl ScriptedChild {
        fn new(polls: impl IntoIterator<Item = ChildPoll>) -> Self {
            Self {
                polls: polls.into_iter().collect(),
            }
        }
    }

    impl SupervisedChild for ScriptedChild {
        fn poll_exit(&mut self) -> std::io::Result<ChildPoll> {
            Ok(self.polls.pop_front().unwrap_or(ChildPoll::Running))
        }
    }

    fn dummy_state() -> RunnerStateRecord {
        let release = ReleaseSpec {
            version: "0.124.0".to_string(),
            executable_path: PathBuf::from("/synthetic/lody"),
            sha256_hex: "0".repeat(64),
        };
        RunnerStateRecord {
            current_release: release.clone(),
            last_healthy_release: Some(release),
            pending_upgrade: None,
            last_outcome: None,
            supervisor_pid: None,
            paired_workspace: None,
        }
    }

    #[test]
    fn restarts_crashed_child_with_backoff_and_resets_budget_after_healthy_run() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let clock = VirtualClock::new(1_760_000_000_000);
        let mut state = dummy_state();
        let policy = CrashRestartPolicy {
            min_retry_delay: Duration::from_secs(1),
            max_retry_delay: Duration::from_secs(8),
            healthy_run_duration: Duration::from_secs(60),
            crash_window: Duration::from_secs(300),
            crash_threshold: 4,
            poll_interval: Duration::from_millis(500),
        };

        // Child 1 crashes immediately (1s backoff); Child 2 crashes immediately (2s backoff);
        // Child 3 runs for > 60s healthy window then crashes -> backoff must reset to 1s (not 4s);
        // Child 4 exits cleanly.
        let mut spawn_times = Vec::new();
        let mut next_children: VecDeque<ScriptedChild> = VecDeque::from([
            ScriptedChild::new([ChildPoll::UnexpectedExit("exit status: 1".to_string())]),
            ScriptedChild::new(std::iter::repeat_n(ChildPoll::Running, 250).chain(
                std::iter::once(ChildPoll::UnexpectedExit("exit status: 1".to_string())),
            )),
            ScriptedChild::new([ChildPoll::CleanExit]),
        ]);
        let initial = ScriptedChild::new([ChildPoll::UnexpectedExit("exit status: 1".to_string())]);

        let result = supervise_daemon_loop(
            tmp.path(),
            &mut state,
            initial,
            policy,
            &clock,
            |_spec| {
                spawn_times.push(clock.now_monotonic_ms().as_u64());
                Ok(next_children.pop_front().expect("scripted child"))
            },
            |_state, _child, _op| unreachable!("no pending upgrade"),
            |d| clock.advance_ms(duration_ms_u64(d)),
        );

        assert!(result.is_ok(), "clean exit after recovery should return Ok");
        assert_eq!(spawn_times.len(), 3);
        // First crash at t=0 -> 1000ms backoff -> respawned at t=1_000.
        assert_eq!(spawn_times[0], 1_000);
        // Child 2 polled after one 500ms tick at t=1_500 -> 2000ms backoff -> respawned at t=3_500.
        assert_eq!(spawn_times[1], 3_500);
        // Child 3 polled 250 Running ticks + 1 initial tick = 125_500ms uptime (> 60s healthy
        // window), crashed at t=129_000 -> reset backoff back to 1000ms -> respawned at t=130_000
        // (not 133_000).
        assert_eq!(spawn_times[2], 130_000);
    }

    #[test]
    fn trips_circuit_breaker_on_repeated_crashes_and_spawn_failures() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let clock = VirtualClock::new(1_760_000_000_000);
        let mut state = dummy_state();
        let policy = CrashRestartPolicy {
            min_retry_delay: Duration::from_secs(1),
            max_retry_delay: Duration::from_secs(4),
            healthy_run_duration: Duration::from_secs(60),
            crash_window: Duration::from_secs(300),
            crash_threshold: 3,
            poll_interval: Duration::from_secs(1),
        };

        let mut spawn_attempts = 0usize;
        let initial = ScriptedChild::new([ChildPoll::UnexpectedExit("exit status: 1".to_string())]);
        let result = supervise_daemon_loop(
            tmp.path(),
            &mut state,
            initial,
            policy,
            &clock,
            |_spec| {
                spawn_attempts += 1;
                if spawn_attempts == 1 {
                    Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "transient spawn error",
                    ))
                } else {
                    Ok(ScriptedChild::new([ChildPoll::UnexpectedExit(
                        "exit status: 1".to_string(),
                    )]))
                }
            },
            |_state, _child, _op| unreachable!("no pending upgrade"),
            |d| clock.advance_ms(duration_ms_u64(d)),
        );

        let err = result.expect_err("crash loop must trip circuit breaker");
        assert_eq!(err.kind, PortErrorKind::Unavailable);
        assert!(
            err.message.contains("crashed 3 times within 300s"),
            "unexpected error message: {}",
            err.message
        );
        assert_eq!(spawn_attempts, 2);
    }

    #[test]
    fn applies_pending_upgrade_immediately_during_crash_backoff() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let clock = VirtualClock::new(1_760_000_000_000);
        let mut state = dummy_state();
        let policy = CrashRestartPolicy {
            min_retry_delay: Duration::from_secs(30),
            max_retry_delay: Duration::from_secs(60),
            healthy_run_duration: Duration::from_secs(60),
            crash_window: Duration::from_secs(300),
            crash_threshold: 5,
            poll_interval: Duration::from_secs(1),
        };

        let upgrade_posted = Rc::new(RefCell::new(false));
        let upgrade_applied = Rc::new(RefCell::new(false));
        let upgrade_posted_sleep = Rc::clone(&upgrade_posted);
        let upgrade_applied_cb = Rc::clone(&upgrade_applied);
        let data_dir = tmp.path().to_path_buf();
        let state_template = state.clone();

        let initial = ScriptedChild::new([ChildPoll::UnexpectedExit("exit status: 1".to_string())]);
        let result = supervise_daemon_loop(
            tmp.path(),
            &mut state,
            initial,
            policy,
            &clock,
            |_spec| unreachable!("upgrade should replace child before 30s backoff expires"),
            |runner_state, active_child, op| {
                *upgrade_applied_cb.borrow_mut() = true;
                assert!(
                    active_child.is_none(),
                    "crashed child should be cleared during backoff"
                );
                runner_state.pending_upgrade = None;
                save_runner_state(&data_dir, runner_state)?;
                *active_child = Some(ScriptedChild::new([ChildPoll::CleanExit]));
                Ok(UpgradeOutcomeRecord {
                    operation_id: op.operation_id,
                    outcome: UpgradeOutcomeKind::Applied,
                    running_version: op.candidate.version,
                    reason: None,
                    recorded_at_ms: 0,
                })
            },
            |d| {
                clock.advance_ms(duration_ms_u64(d));
                if !*upgrade_posted_sleep.borrow() {
                    *upgrade_posted_sleep.borrow_mut() = true;
                    let mut on_disk = state_template.clone();
                    on_disk.pending_upgrade = Some(PendingUpgradeOp {
                        operation_id: "op-fix-crash".to_string(),
                        candidate: ReleaseSpec {
                            version: "0.125.0".to_string(),
                            executable_path: PathBuf::from("/synthetic/lody-next"),
                            sha256_hex: "1".repeat(64),
                        },
                        switch_policy: SwitchPolicy::Immediate,
                    });
                    save_runner_state(&data_dir, &on_disk).expect("write pending upgrade");
                }
            },
        );

        assert!(result.is_ok());
        assert!(*upgrade_applied.borrow());
        assert!(
            clock.now_monotonic_ms().as_u64() < 30_000,
            "upgrade should not wait out the 30s crash backoff"
        );
    }

    #[test]
    fn respawns_current_release_if_upgrade_fails_preparation_during_backoff() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let clock = VirtualClock::new(1_760_000_000_000);
        let mut state = dummy_state();
        let policy = CrashRestartPolicy {
            min_retry_delay: Duration::from_secs(30),
            max_retry_delay: Duration::from_secs(60),
            healthy_run_duration: Duration::from_secs(60),
            crash_window: Duration::from_secs(300),
            crash_threshold: 5,
            poll_interval: Duration::from_secs(1),
        };

        let upgrade_posted = Rc::new(RefCell::new(false));
        let upgrade_posted_sleep = Rc::clone(&upgrade_posted);
        let data_dir = tmp.path().to_path_buf();
        let state_template = state.clone();
        let mut respawned = false;

        let initial = ScriptedChild::new([ChildPoll::UnexpectedExit("exit status: 1".to_string())]);
        let result = supervise_daemon_loop(
            tmp.path(),
            &mut state,
            initial,
            policy,
            &clock,
            |_spec| {
                respawned = true;
                Ok(ScriptedChild::new([ChildPoll::CleanExit]))
            },
            |runner_state, active_child, op| {
                assert!(active_child.is_none());
                runner_state.pending_upgrade = None;
                save_runner_state(&data_dir, runner_state)?;
                Ok(UpgradeOutcomeRecord {
                    operation_id: op.operation_id,
                    outcome: UpgradeOutcomeKind::PreparationFailed,
                    running_version: runner_state.current_release.version.clone(),
                    reason: Some("bad checksum".to_string()),
                    recorded_at_ms: 0,
                })
            },
            |d| {
                clock.advance_ms(duration_ms_u64(d));
                if !*upgrade_posted_sleep.borrow() {
                    *upgrade_posted_sleep.borrow_mut() = true;
                    let mut on_disk = state_template.clone();
                    on_disk.pending_upgrade = Some(PendingUpgradeOp {
                        operation_id: "op-bad".to_string(),
                        candidate: ReleaseSpec {
                            version: "0.125.0".to_string(),
                            executable_path: PathBuf::from("/synthetic/bad"),
                            sha256_hex: "2".repeat(64),
                        },
                        switch_policy: SwitchPolicy::Immediate,
                    });
                    save_runner_state(&data_dir, &on_disk).expect("write pending upgrade");
                }
            },
        );

        assert!(result.is_ok());
        assert!(
            respawned,
            "runner must respawn current release when upgrade preparation fails during backoff"
        );
    }

    #[test]
    fn restarts_immediately_without_backoff_on_remote_restart_exit_42() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let clock = VirtualClock::new(1_760_000_000_000);
        let mut state = dummy_state();
        let policy = CrashRestartPolicy {
            min_retry_delay: Duration::from_secs(10),
            max_retry_delay: Duration::from_secs(60),
            healthy_run_duration: Duration::from_secs(60),
            crash_window: Duration::from_secs(300),
            crash_threshold: 2,
            poll_interval: Duration::from_millis(100),
        };
        let mut spawn_times = Vec::new();
        let mut next_children: VecDeque<ScriptedChild> = VecDeque::from([
            ScriptedChild::new([ChildPoll::RemoteRestart]),
            ScriptedChild::new([ChildPoll::RemoteRestart]),
            ScriptedChild::new([ChildPoll::CleanExit]),
        ]);
        let initial = ScriptedChild::new([ChildPoll::RemoteRestart]);

        let result = supervise_daemon_loop(
            tmp.path(),
            &mut state,
            initial,
            policy,
            &clock,
            |_spec| {
                spawn_times.push(clock.now_monotonic_ms().as_u64());
                Ok(next_children.pop_front().expect("scripted child"))
            },
            |_state, _child, _op| unreachable!("no pending upgrade"),
            |d| clock.advance_ms(duration_ms_u64(d)),
        );

        assert!(
            result.is_ok(),
            "repeated exit 42 must never trip circuit breaker"
        );
        // Each RemoteRestart respawns on the very next poll tick (100ms), never waiting 10s backoff.
        assert_eq!(spawn_times, vec![100, 300, 500]);
    }

    #[test]
    fn health_timeout_allows_slow_candidate_past_10s_and_fails_fast_on_exit() {
        assert_eq!(DEFAULT_HEALTH_TIMEOUT, Duration::from_secs(180));
        let clock = VirtualClock::new(1_760_000_000_000);
        // Candidate takes 45 seconds (> 10s old timeout, < 3m new timeout) to become healthy.
        let healthy = wait_for_healthy_with(
            "0.125.0-nightly.1",
            DEFAULT_HEALTH_TIMEOUT,
            &clock,
            || false,
            || {
                (clock.now_monotonic_ms().as_u64() >= 45_000)
                    .then(|| (4242, "0.125.0-nightly.1".to_string()))
            },
            4242,
            || clock.advance_ms(5_000),
        );
        assert!(healthy, "slow candidate healthy at 45s must not roll back");
        assert_eq!(clock.now_monotonic_ms().as_u64(), 45_000);

        // Child exiting early fails immediately without waiting out 3 minutes.
        let clock2 = VirtualClock::new(1_760_000_000_000);
        let exited = wait_for_healthy_with(
            "0.125.0-nightly.1",
            DEFAULT_HEALTH_TIMEOUT,
            &clock2,
            || true,
            || None,
            4242,
            || clock2.advance_ms(5_000),
        );
        assert!(!exited, "early child exit must fail immediately");
        assert_eq!(clock2.now_monotonic_ms().as_u64(), 0);
    }

    #[test]
    fn retries_without_crash_accounting_on_44_and_stops_on_2() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let clock = VirtualClock::new(1_760_000_000_000);
        let mut state = dummy_state();
        let policy = CrashRestartPolicy {
            min_retry_delay: Duration::from_secs(1),
            max_retry_delay: Duration::from_secs(60),
            healthy_run_duration: Duration::from_secs(60),
            crash_window: Duration::from_secs(300),
            crash_threshold: 1,
            poll_interval: Duration::from_millis(100),
        };
        let mut spawns = 0usize;
        let mut next_children: VecDeque<ScriptedChild> = VecDeque::from([
            ScriptedChild::new([ChildPoll::RetryableStartup]),
            ScriptedChild::new([ChildPoll::RetryableStartup]),
            ScriptedChild::new([ChildPoll::AuthFailure]),
        ]);
        let initial = next_children.pop_front().expect("initial");
        let err = supervise_daemon_loop(
            tmp.path(),
            &mut state,
            initial,
            policy,
            &clock,
            |_spec| {
                spawns += 1;
                Ok(next_children.pop_front().expect("scripted child"))
            },
            |_state, _child, _op| unreachable!("no pending upgrade"),
            |d| clock.advance_ms(duration_ms_u64(d)),
        )
        .expect_err("exit code 2 must stop runner");
        assert_eq!(err.kind, PortErrorKind::Unauthorized);
        assert_eq!(
            spawns, 2,
            "two exit-44 retries must not trip crash_threshold=1"
        );
    }

    #[test]
    fn stale_waiting_outcome_without_pending_upgrade_becomes_failed() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let mut state = dummy_state();
        state.last_outcome = Some(UpgradeOutcomeRecord {
            operation_id: "u_wait".to_string(),
            outcome: UpgradeOutcomeKind::Waiting,
            running_version: "0.125.0-nightly.1".to_string(),
            reason: None,
            recorded_at_ms: 1_000,
        });
        save_runner_state(tmp.path(), &state).expect("save waiting state");

        let cleared = clear_stale_waiting_upgrade_outcome(tmp.path(), 2_000).expect("clear");
        assert!(
            cleared,
            "leftover Waiting with no pending_upgrade must flip"
        );
        let updated = load_runner_state(tmp.path()).expect("load").expect("state");
        let last = updated.last_outcome.as_ref().expect("last_outcome");
        assert_eq!(last.outcome, UpgradeOutcomeKind::PreparationFailed);
        assert_eq!(last.operation_id, "u_wait");
        assert_eq!(last.recorded_at_ms, 2_000);
        assert!(last.reason.is_some());

        // Pending upgrade in flight must not be clobbered.
        let mut with_pending = updated.clone();
        with_pending.last_outcome = Some(UpgradeOutcomeRecord {
            operation_id: "u_queued".to_string(),
            outcome: UpgradeOutcomeKind::Waiting,
            running_version: "0.125.0-nightly.1".to_string(),
            reason: None,
            recorded_at_ms: 3_000,
        });
        with_pending.pending_upgrade = Some(PendingUpgradeOp {
            operation_id: "u_queued".to_string(),
            candidate: state.current_release.clone(),
            switch_policy: SwitchPolicy::WhenIdle,
        });
        save_runner_state(tmp.path(), &with_pending).expect("save pending state");
        assert!(!clear_stale_waiting_upgrade_outcome(tmp.path(), 4_000).expect("skip pending"));
        let still_waiting = load_runner_state(tmp.path()).expect("load").expect("state");
        assert_eq!(
            still_waiting.last_outcome.expect("outcome").outcome,
            UpgradeOutcomeKind::Waiting
        );
    }
}
