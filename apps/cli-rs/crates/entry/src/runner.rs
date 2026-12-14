#![forbid(unsafe_code)]

use crate::ipc::{DaemonRunMetadata, probe_live_daemon, send_unix_http};
use lody_app::{ClockPort, PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

const RUNNER_STATE_FILENAME: &str = "runner-state.json";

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
}

fn spawn_release_child(spec: &ReleaseSpec, cfg: &RunnerLaunchConfig) -> PortResult<Child> {
    let mut cmd = Command::new(&spec.executable_path);
    if cfg.extra_args.is_empty() {
        cmd.args(["daemon", "run"]);
    } else {
        cmd.args(&cfg.extra_args);
    }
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
    let timeout_ms = u64::try_from(health_timeout.as_millis()).unwrap_or(u64::MAX);
    let started = clock.now_monotonic_ms();
    while clock.now_monotonic_ms().elapsed_since(started) < timeout_ms {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return false;
        }
        if let Some(meta) = probe_live_daemon(data_dir)
            && meta.pid == expected_pid
            && meta.version == expected_version
        {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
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

pub fn run_daemon_runner_foreground(
    data_dir: &Path,
    current_exe: &Path,
    version: &str,
    clock: &dyn ClockPort,
) -> PortResult<()> {
    let sha256_hex = compute_file_sha256_hex(current_exe)?;
    let initial_release = ReleaseSpec {
        version: version.to_string(),
        executable_path: current_exe.to_path_buf(),
        sha256_hex,
    };
    let mut state = load_runner_state(data_dir)?.unwrap_or(RunnerStateRecord {
        current_release: initial_release.clone(),
        last_healthy_release: Some(initial_release),
        pending_upgrade: None,
        last_outcome: None,
    });
    save_runner_state(data_dir, &state)?;

    let cfg = RunnerLaunchConfig {
        data_dir: data_dir.to_path_buf(),
        extra_args: Vec::new(),
        extra_env: Vec::new(),
        drain_timeout: Duration::from_secs(10),
        health_timeout: Duration::from_secs(10),
    };

    lody_telemetry::tracing::info!(
        version = %state.current_release.version,
        pid = std::process::id(),
        "daemon runner watchdog started"
    );
    let mut active_child = Some(spawn_release_child(&state.current_release, &cfg)?);
    loop {
        if let Ok(Some(disk_state)) = load_runner_state(data_dir)
            && let Some(op) = disk_state.pending_upgrade
        {
            let outcome =
                execute_managed_upgrade_step(&cfg, &mut state, &mut active_child, op, clock)?;
            if outcome.outcome == UpgradeOutcomeKind::RollbackFailed {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    outcome
                        .reason
                        .unwrap_or_else(|| "daemon runner rollback failed".to_string()),
                ));
            }
            continue;
        }
        if let Some(child) = active_child.as_mut()
            && let Ok(Some(status)) = child.try_wait()
        {
            if status.success() {
                lody_telemetry::tracing::info!("supervised daemon exited cleanly");
                return Ok(());
            }
            lody_telemetry::tracing::error!(
                status = %status,
                "supervised daemon exited unexpectedly"
            );
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("supervised daemon exited with status {status}"),
            ));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}
