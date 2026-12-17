use crate::DaemonRuntime;
use lody_app::{
    ApplicationService, PortError, PortErrorKind, PortResult, StorageLeaseMode, WorkspaceId,
};
use lody_ports::{
    WorkspaceRemoteSyncConfig, WorkspaceRemoteSyncHealth, WorkspaceRemoteSyncOutcome,
    WorkspaceSecurityMode, workspace_catalog::has_e2ee_catalog_evidence,
};
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::BTreeSet;
use std::io::ErrorKind;
use std::path::Path;
use std::sync::Arc;

pub const DEFAULT_CLOUD_REMOTE_ID: &str = "lody-cloud";
const TOKEN_REFRESH_LEAD_MS: i64 = 60_000;
const STEADY_SYNC_INTERVAL_MS: i64 = 30_000;
const MIN_NEXT_WAKE_DELAY_MS: i64 = 1_000;
const FAILURE_BACKOFF_BASE_MS: i64 = 5_000;
const FAILURE_BACKOFF_MAX_MS: i64 = 300_000;

/// Reason a workspace remote-sync tick was invoked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteSyncWakeReason {
    /// Periodic or deadline-driven timer wakeup.
    Timer,
    /// Ordinary supervisor `wake_notify` (local edit, schedule, automation, or PR poller).
    WakeNotify,
    /// Explicit recovery signal (e.g. cloud link reattached / explicit reconnect).
    ExplicitReconnect,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceRemoteSyncState {
    pub remote_id: String,
    pub configured_sync_url: Option<String>,
    pub token_expires_at_ms: Option<i64>,
    pub next_sync_at_ms: i64,
    /// Monotonic deadline until which ordinary wakes are coalesced into `pending_dirty`
    /// rather than retrying in a tight loop.
    pub backoff_until_mono_ms: Option<u64>,
    /// Records that local activity arrived while failure backoff was active so sync
    /// runs promptly once backoff expires.
    pub pending_dirty: bool,
    /// Explicit recovery flag set on reconnect to bypass an active failure backoff window.
    pub reconnect_requested: bool,
    pub consecutive_failures: u32,
    pub revoked: bool,
    pub last_health: Option<WorkspaceRemoteSyncHealth>,
    pub last_error: Option<String>,
}

impl Default for WorkspaceRemoteSyncState {
    fn default() -> Self {
        Self {
            remote_id: DEFAULT_CLOUD_REMOTE_ID.to_string(),
            configured_sync_url: None,
            token_expires_at_ms: None,
            next_sync_at_ms: 0,
            backoff_until_mono_ms: None,
            pending_dirty: false,
            reconnect_requested: false,
            consecutive_failures: 0,
            revoked: false,
            last_health: None,
            last_error: None,
        }
    }
}

impl WorkspaceRemoteSyncState {
    /// Records local dirty state that should be flushed once any active backoff expires.
    pub fn mark_dirty(&mut self) {
        self.pending_dirty = true;
    }

    /// Signals an explicit connectivity recovery so the next tick bypasses active failure backoff.
    pub fn request_reconnect(&mut self) {
        self.reconnect_requested = true;
        self.backoff_until_mono_ms = None;
    }

    /// Returns `true` while failure backoff is active at `now_mono_ms` and no explicit
    /// reconnect has been requested.
    pub fn is_in_backoff(&self, now_mono_ms: u64) -> bool {
        !self.reconnect_requested
            && self
                .backoff_until_mono_ms
                .is_some_and(|until| now_mono_ms < until)
    }
}

fn failure_backoff_ms(consecutive_failures: u32) -> i64 {
    let shift = consecutive_failures.saturating_sub(1).min(8);
    let factor = 1i64.checked_shl(shift).unwrap_or(i64::MAX);
    FAILURE_BACKOFF_BASE_MS
        .saturating_mul(factor)
        .min(FAILURE_BACKOFF_MAX_MS)
}

fn token_needs_refresh(expires_at_ms: Option<i64>, now_ms: i64) -> bool {
    match expires_at_ms {
        None => true,
        Some(exp) => now_ms.saturating_add(TOKEN_REFRESH_LEAD_MS) >= exp,
    }
}

fn record_failure(
    sync_state: &Arc<Mutex<WorkspaceRemoteSyncState>>,
    now_epoch_ms: i64,
    now_mono_ms: u64,
    had_dirty: bool,
    health: Option<WorkspaceRemoteSyncHealth>,
    message: String,
) -> i64 {
    let mut guard = sync_state.lock();
    guard.consecutive_failures = guard.consecutive_failures.saturating_add(1);
    let delay = failure_backoff_ms(guard.consecutive_failures);
    let retry_at = now_epoch_ms.saturating_add(delay);
    let retry_mono = now_mono_ms.saturating_add(u64::try_from(delay).unwrap_or(0));
    guard.next_sync_at_ms = retry_at;
    guard.backoff_until_mono_ms = Some(retry_mono);
    guard.pending_dirty = guard.pending_dirty || had_dirty;
    guard.reconnect_requested = false;
    if let Some(h) = health {
        guard.last_health = Some(h);
    }
    guard.last_error = Some(message);
    retry_at
}

async fn mint_and_configure_remote(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    remote_id: &str,
) -> PortResult<(String, i64)> {
    let mode = runtime.resolve_workspace_mode(workspace_id)?;
    let (encrypted, aad_domain) = match mode {
        WorkspaceSecurityMode::Plaintext => (false, None),
        WorkspaceSecurityMode::Encrypted { genesis_hash } => {
            (true, Some(format!("lody-e2ee:{genesis_hash}")))
        }
        WorkspaceSecurityMode::Unknown => {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "WORKSPACE_SECURITY_MODE_UNKNOWN",
            ));
        }
    };
    let Some(backend) = runtime.deps.backend.as_ref().map(Arc::clone) else {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "connected backend not configured",
        ));
    };
    let ws = workspace_id.clone();
    let token_res =
        tokio::task::spawn_blocking(move || backend.control_plane().mint_streams_sync_token(&ws))
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

    let sync_url = token_res.sync_url.trim().to_string();
    if sync_url.is_empty() || token_res.token.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "streams sync token response missing sync_url or token",
        ));
    }
    let expires_at_ms = i64::try_from(token_res.expires_at_epoch_ms).unwrap_or(i64::MAX);
    let cfg = WorkspaceRemoteSyncConfig {
        remote_id: remote_id.to_string(),
        sync_url: sync_url.clone(),
        auth_token: token_res.token,
        encrypted,
        aad_domain,
    };
    let engine = Arc::clone(&runtime.deps.engine);
    let ws2 = workspace_id.clone();
    tokio::task::spawn_blocking(move || engine.configure_workspace_remote(&ws2, &cfg))
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
    Ok((sync_url, expires_at_ms))
}

async fn run_sync_pass(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    remote_id: &str,
) -> PortResult<WorkspaceRemoteSyncOutcome> {
    let engine = Arc::clone(&runtime.deps.engine);
    let ws = workspace_id.clone();
    let rid = remote_id.to_string();
    tokio::task::spawn_blocking(move || engine.sync_workspace_remote(&ws, &rid))
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
}

pub async fn tick_workspace_remote_sync(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    sync_state: &Arc<Mutex<WorkspaceRemoteSyncState>>,
    now_ms: i64,
) -> Option<i64> {
    let mono_ms = u64::try_from(now_ms.max(0)).unwrap_or(0);
    tick_workspace_remote_sync_at(
        runtime,
        workspace_id,
        sync_state,
        now_ms,
        mono_ms,
        RemoteSyncWakeReason::Timer,
    )
    .await
}

/// Runs one workspace remote-sync step using an explicit monotonic timestamp and wake reason.
///
/// Ordinary `WakeNotify` events arriving before `backoff_until_mono_ms` are coalesced into
/// `pending_dirty` without bypassing backoff, whereas `ExplicitReconnect` (or a prior
/// [`WorkspaceRemoteSyncState::request_reconnect`]) immediately clears backoff and retries.
pub async fn tick_workspace_remote_sync_at(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    sync_state: &Arc<Mutex<WorkspaceRemoteSyncState>>,
    now_epoch_ms: i64,
    now_mono_ms: u64,
    trigger: RemoteSyncWakeReason,
) -> Option<i64> {
    if !is_cloud_workspace_id(workspace_id) {
        return None;
    }
    if should_detach_cloud_workspace(runtime, workspace_id) {
        sync_state.lock().revoked = true;
        spawn_detach_cloud_workspace(runtime, workspace_id);
        return None;
    }
    if runtime.remote_sync_handle.read().is_some() {
        return None;
    }
    if runtime.deps.backend.is_none()
        || runtime.deps.storage_lease_mode != StorageLeaseMode::OnlineHost
        || !runtime.deps.engine.is_connected()
    {
        return None;
    }

    let (remote_id, mut expires_at_ms, needs_proactive_refresh, had_dirty) = {
        let mut guard = sync_state.lock();
        if guard.revoked {
            return None;
        }
        let explicit =
            matches!(trigger, RemoteSyncWakeReason::ExplicitReconnect) || guard.reconnect_requested;
        if let Some(backoff_until) = guard.backoff_until_mono_ms {
            if !explicit && now_mono_ms < backoff_until {
                if matches!(trigger, RemoteSyncWakeReason::WakeNotify) {
                    guard.pending_dirty = true;
                }
                let remaining_ms = backoff_until.saturating_sub(now_mono_ms);
                let next_epoch =
                    now_epoch_ms.saturating_add(i64::try_from(remaining_ms).unwrap_or(i64::MAX));
                guard.next_sync_at_ms = next_epoch;
                return Some(next_epoch);
            }
            guard.backoff_until_mono_ms = None;
        }
        let proactive = token_needs_refresh(guard.token_expires_at_ms, now_epoch_ms)
            || guard.configured_sync_url.is_none()
            || guard.last_health == Some(WorkspaceRemoteSyncHealth::AuthRequired);
        let was_backoff_due = guard.consecutive_failures > 0;
        let has_dirty = guard.pending_dirty;
        if !explicit
            && !was_backoff_due
            && !proactive
            && !has_dirty
            && now_epoch_ms < guard.next_sync_at_ms
        {
            return Some(guard.next_sync_at_ms);
        }
        guard.pending_dirty = false;
        guard.reconnect_requested = false;
        (
            guard.remote_id.clone(),
            guard.token_expires_at_ms,
            proactive,
            has_dirty,
        )
    };

    let mut refreshed_in_tick = false;
    if needs_proactive_refresh {
        match mint_and_configure_remote(runtime, workspace_id, &remote_id).await {
            Ok((url, exp)) => {
                refreshed_in_tick = true;
                expires_at_ms = Some(exp);
                let mut guard = sync_state.lock();
                guard.configured_sync_url = Some(url);
                guard.token_expires_at_ms = Some(exp);
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    remote_id = %remote_id,
                    kind = ?err.kind,
                    error = %err.message,
                    "workspace remote sync token mint failed"
                );
                if err.disposition.is_auth_revoked() {
                    let mut guard = sync_state.lock();
                    guard.revoked = true;
                    guard.backoff_until_mono_ms = None;
                    guard.reconnect_requested = false;
                    guard.last_health = Some(WorkspaceRemoteSyncHealth::AuthRequired);
                    guard.last_error = Some(err.message);
                    drop(guard);
                    spawn_detach_cloud_workspace(runtime, workspace_id);
                    return None;
                }
                let health = if err.kind == PortErrorKind::Unauthorized {
                    Some(WorkspaceRemoteSyncHealth::AuthRequired)
                } else {
                    Some(WorkspaceRemoteSyncHealth::Retrying)
                };
                return Some(record_failure(
                    sync_state,
                    now_epoch_ms,
                    now_mono_ms,
                    had_dirty,
                    health,
                    err.message,
                ));
            }
        }
    }

    let mut outcome_res = run_sync_pass(runtime, workspace_id, &remote_id).await;
    let needs_reactive_refresh = match &outcome_res {
        Ok(outcome) => outcome.health == WorkspaceRemoteSyncHealth::AuthRequired,
        Err(err) => err.kind == PortErrorKind::Unauthorized,
    };

    if needs_reactive_refresh && !refreshed_in_tick {
        lody_telemetry::tracing::info!(
            workspace_id = %workspace_id.0,
            remote_id = %remote_id,
            "refreshing workspace remote sync token after auth error"
        );
        match mint_and_configure_remote(runtime, workspace_id, &remote_id).await {
            Ok((url, exp)) => {
                expires_at_ms = Some(exp);
                {
                    let mut guard = sync_state.lock();
                    guard.configured_sync_url = Some(url);
                    guard.token_expires_at_ms = Some(exp);
                }
                outcome_res = run_sync_pass(runtime, workspace_id, &remote_id).await;
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    remote_id = %remote_id,
                    error = %err.message,
                    "reactive workspace remote sync token refresh failed"
                );
                if err.disposition.is_auth_revoked() || err.kind == PortErrorKind::Unauthorized {
                    let mut guard = sync_state.lock();
                    guard.revoked = true;
                    guard.backoff_until_mono_ms = None;
                    guard.reconnect_requested = false;
                    guard.last_health = Some(WorkspaceRemoteSyncHealth::AuthRequired);
                    guard.last_error = Some(err.message);
                    return None;
                }
                return Some(record_failure(
                    sync_state,
                    now_epoch_ms,
                    now_mono_ms,
                    had_dirty,
                    Some(WorkspaceRemoteSyncHealth::AuthRequired),
                    err.message,
                ));
            }
        }
    }

    match outcome_res {
        Ok(outcome) => {
            if matches!(
                outcome.health,
                WorkspaceRemoteSyncHealth::AuthRequired
                    | WorkspaceRemoteSyncHealth::WriteDenied
                    | WorkspaceRemoteSyncHealth::Retrying
            ) {
                let msg = outcome
                    .last_error
                    .unwrap_or_else(|| format!("remote sync health {:?}", outcome.health));
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    remote_id = %remote_id,
                    health = ?outcome.health,
                    error = %msg,
                    "workspace remote sync degraded"
                );
                return Some(record_failure(
                    sync_state,
                    now_epoch_ms,
                    now_mono_ms,
                    had_dirty,
                    Some(outcome.health),
                    msg,
                ));
            }
            let steady_next = now_epoch_ms.saturating_add(STEADY_SYNC_INTERVAL_MS);
            let refresh_next = expires_at_ms
                .map(|exp| exp.saturating_sub(TOKEN_REFRESH_LEAD_MS))
                .unwrap_or(steady_next);
            let mut next_wake = steady_next
                .min(refresh_next)
                .max(now_epoch_ms.saturating_add(MIN_NEXT_WAKE_DELAY_MS));
            let mut guard = sync_state.lock();
            guard.consecutive_failures = 0;
            guard.backoff_until_mono_ms = None;
            guard.last_health = Some(outcome.health);
            guard.last_error = outcome.last_error;
            if guard.pending_dirty {
                next_wake = now_epoch_ms.saturating_add(MIN_NEXT_WAKE_DELAY_MS);
            }
            guard.next_sync_at_ms = next_wake;
            Some(next_wake)
        }
        Err(err) => {
            lody_telemetry::tracing::warn!(
                workspace_id = %workspace_id.0,
                remote_id = %remote_id,
                kind = ?err.kind,
                error = %err.message,
                "workspace remote sync pass failed"
            );
            let health = if err.kind == PortErrorKind::Unauthorized {
                Some(WorkspaceRemoteSyncHealth::AuthRequired)
            } else {
                Some(WorkspaceRemoteSyncHealth::Retrying)
            };
            Some(record_failure(
                sync_state,
                now_epoch_ms,
                now_mono_ms,
                had_dirty,
                health,
                err.message,
            ))
        }
    }
}

pub(crate) fn is_cloud_workspace_id(workspace_id: &WorkspaceId) -> bool {
    let ws = workspace_id.0.trim();
    !ws.is_empty() && ws != "local" && !ws.starts_with("lw_") && ws != "*"
}

fn is_safe_workspace_segment(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CloudWorkspaceDiskStatus {
    Active {
        e2ee_evidence: bool,
        e2ee_wiped_or_removed: bool,
    },
    Removed {
        e2ee_active_binding: bool,
    },
    Absent,
}

fn read_json_doc(path: &Path) -> Option<Value> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn scan_e2ee_dir_for_workspace(data_dir: &Path, workspace_id: &str) -> (bool, bool) {
    if !is_safe_workspace_segment(workspace_id) {
        return (false, false);
    }
    let e2ee_dir = data_dir.join("e2ee");
    let Ok(accounts) = std::fs::read_dir(&e2ee_dir) else {
        return (false, false);
    };
    let mut active_binding = false;
    let mut wiped_or_removed = false;
    for acc in accounts.flatten() {
        // controller-index.json is a sibling of the account directories. Probing
        // through it would turn NotADirectory into binding evidence for every ID.
        if acc.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        let ws_dir = acc.path().join(workspace_id);
        let binding_meta = std::fs::symlink_metadata(ws_dir.join("binding.json"));
        let has_binding = match binding_meta {
            Ok(_) => true,
            Err(err) => err.kind() != ErrorKind::NotFound,
        };
        if has_binding {
            active_binding = true;
            continue;
        }
        let has_removal_marker = ws_dir.join("removed.json").try_exists().unwrap_or(false)
            || ws_dir
                .join("pending_wipe.json")
                .try_exists()
                .unwrap_or(false);
        if has_removal_marker {
            wiped_or_removed = true;
        }
    }
    (active_binding, wiped_or_removed)
}

fn catalog_e2ee_lists_workspace(data_dir: &Path, workspace_id: &str) -> bool {
    let invalid_path = data_dir.join("workspace-catalog.json.e2ee-invalid");
    if invalid_path.try_exists().unwrap_or(true) {
        return true;
    }
    let encrypted_path = data_dir.join("workspace-catalog.json.e2ee");
    match std::fs::read_to_string(&encrypted_path) {
        Ok(raw) => match serde_json::from_str::<Value>(&raw) {
            Ok(doc) => doc
                .get("workspaces")
                .and_then(Value::as_array)
                .is_none_or(|rows| {
                    rows.iter().any(|row| {
                        row.get("workspaceId").and_then(Value::as_str) == Some(workspace_id)
                    })
                }),
            Err(_) => true,
        },
        Err(err) if err.kind() == ErrorKind::NotFound => false,
        Err(_) => true,
    }
}

fn inspect_cloud_workspace_disk_status(
    data_dir: Option<&Path>,
    workspace_id: &WorkspaceId,
) -> CloudWorkspaceDiskStatus {
    let Some(dir) = data_dir else {
        return CloudWorkspaceDiskStatus::Absent;
    };
    let (e2ee_active_binding, e2ee_wiped_or_removed) =
        scan_e2ee_dir_for_workspace(dir, &workspace_id.0);
    let mut e2ee_evidence =
        e2ee_active_binding || catalog_e2ee_lists_workspace(dir, &workspace_id.0);

    if let Some(catalog) = read_json_doc(&dir.join("workspace-catalog.json"))
        && let Some(rows) = catalog.get("workspaces").and_then(Value::as_array)
        && let Some(row) = rows
            .iter()
            .find(|r| r.get("workspaceId").and_then(Value::as_str) == Some(&workspace_id.0))
    {
        if has_e2ee_catalog_evidence(row) {
            e2ee_evidence = true;
        }
        let state = row.get("state").and_then(Value::as_str).unwrap_or("active");
        if state != "active" {
            return CloudWorkspaceDiskStatus::Removed {
                e2ee_active_binding,
            };
        }
        return CloudWorkspaceDiskStatus::Active {
            e2ee_evidence,
            e2ee_wiped_or_removed: !e2ee_active_binding && e2ee_wiped_or_removed,
        };
    }

    if !e2ee_active_binding && e2ee_wiped_or_removed {
        return CloudWorkspaceDiskStatus::Removed {
            e2ee_active_binding: false,
        };
    }
    if e2ee_evidence {
        return CloudWorkspaceDiskStatus::Active {
            e2ee_evidence: true,
            e2ee_wiped_or_removed: false,
        };
    }
    CloudWorkspaceDiskStatus::Absent
}

fn is_removed_on_disk(disk: CloudWorkspaceDiskStatus) -> bool {
    matches!(
        disk,
        CloudWorkspaceDiskStatus::Removed {
            e2ee_active_binding: false
        } | CloudWorkspaceDiskStatus::Active {
            e2ee_wiped_or_removed: true,
            ..
        }
    )
}

fn should_detach_cloud_workspace(runtime: &DaemonRuntime, workspace_id: &WorkspaceId) -> bool {
    is_removed_on_disk(inspect_cloud_workspace_disk_status(
        runtime.project_catalog_data_dir.as_deref(),
        workspace_id,
    ))
}

fn spawn_detach_cloud_workspace(runtime: &DaemonRuntime, workspace_id: &WorkspaceId) {
    if runtime.root_cancel.is_cancelled() {
        return;
    }
    let Ok(rt) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let this = runtime.clone();
    let ws = workspace_id.clone();
    drop(rt.spawn(async move {
        if let Err(err) = this.detach_workspace(&ws, false).await {
            lody_telemetry::tracing::warn!(
                workspace_id = %ws.0,
                error = %err.message,
                "runtime.cloud_workspace_detach_failed"
            );
        }
    }));
}

fn is_cloud_sync_enabled(runtime: &DaemonRuntime) -> bool {
    runtime.deps.backend.is_some() || runtime.remote_sync_handle.read().is_some()
}

pub(crate) fn sync_cloud_workspace_mount_state(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
) {
    reconcile_cloud_mount(runtime, workspace_id, MountTrigger::RoomChange);
}

enum MountTrigger {
    RoomChange,
    CatalogScan,
}

fn reconcile_cloud_mount(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    trigger: MountTrigger,
) {
    if runtime.root_cancel.is_cancelled()
        || !is_cloud_sync_enabled(runtime)
        || !is_cloud_workspace_id(workspace_id)
    {
        return;
    }

    // A live prepare or remote claim precedes binding.json. Sealed prepared
    // files may outlive their session, so only the controller can attest to it.
    let controller_e2ee = runtime.is_workspace_encrypted(&workspace_id.0);
    let disk = inspect_cloud_workspace_disk_status(
        runtime.project_catalog_data_dir.as_deref(),
        workspace_id,
    );
    // A directory left by an interrupted prepare supplies an ID, not a reason
    // to open its namespace. A targeted room event can still discover a workspace.
    if matches!(trigger, MountTrigger::CatalogScan)
        && disk == CloudWorkspaceDiskStatus::Absent
        && !controller_e2ee
        && runtime.workspaces.read().get(workspace_id).is_none()
    {
        return;
    }
    if is_removed_on_disk(disk) {
        let mounted = {
            let guard = runtime.workspaces.read();
            guard.get(workspace_id).is_some() && !guard.is_detaching(workspace_id)
        };
        if mounted {
            spawn_detach_cloud_workspace(runtime, workspace_id);
        }
        return;
    }

    let disk_e2ee = matches!(
        disk,
        CloudWorkspaceDiskStatus::Active {
            e2ee_evidence: true,
            ..
        } | CloudWorkspaceDiskStatus::Removed {
            e2ee_active_binding: true,
        }
    );
    let target_mode = match runtime.resolve_workspace_mode(workspace_id) {
        Ok(WorkspaceSecurityMode::Encrypted { genesis_hash }) => {
            WorkspaceSecurityMode::Encrypted { genesis_hash }
        }
        Ok(WorkspaceSecurityMode::Plaintext) => {
            if controller_e2ee || disk_e2ee {
                // Keep fail-closed Unknown until the E2EE hub namespace is loaded and reports
                // the authoritative Encrypted genesis hash.
                WorkspaceSecurityMode::Unknown
            } else {
                WorkspaceSecurityMode::Plaintext
            }
        }
        Ok(WorkspaceSecurityMode::Unknown) => WorkspaceSecurityMode::Unknown,
        Err(err) if err.kind == PortErrorKind::Unavailable => WorkspaceSecurityMode::Unknown,
        Err(_) => return,
    };

    {
        let guard = runtime.workspaces.read();
        if guard.is_detaching(workspace_id) {
            return;
        }
        if let Some(existing) = guard.get(workspace_id) {
            let current = existing.security_mode();
            if current == &target_mode || current.validate_transition(&target_mode).is_err() {
                drop(guard);
                runtime.ensure_workspace_supervisor(workspace_id);
                return;
            }
        }
    }

    if let Err(err) = runtime.attach_workspace(workspace_id, Some(target_mode)) {
        lody_telemetry::tracing::debug!(
            workspace_id = %workspace_id.0,
            error = %err.message,
            "runtime.cloud_workspace_attach_skipped"
        );
    }
}

pub(crate) fn reconcile_cloud_catalog_mounts(runtime: &DaemonRuntime) {
    if runtime.root_cancel.is_cancelled() || !is_cloud_sync_enabled(runtime) {
        return;
    }
    let mut candidates = BTreeSet::new();
    for view in runtime.workspaces.read().list_views() {
        if is_cloud_workspace_id(&view.workspace_id) {
            candidates.insert(view.workspace_id.0);
        }
    }
    if let Some(dir) = runtime.project_catalog_data_dir.as_deref() {
        for name in ["workspace-catalog.json", "workspace-catalog.json.e2ee"] {
            if let Some(doc) = read_json_doc(&dir.join(name))
                && let Some(rows) = doc.get("workspaces").and_then(Value::as_array)
            {
                for row in rows {
                    if let Some(id) = row.get("workspaceId").and_then(Value::as_str) {
                        let ws = WorkspaceId(id.to_string());
                        if is_cloud_workspace_id(&ws) {
                            candidates.insert(ws.0);
                        }
                    }
                }
            }
        }
        if let Ok(accounts) = std::fs::read_dir(dir.join("e2ee")) {
            for acc in accounts.flatten() {
                let Ok(workspaces) = std::fs::read_dir(acc.path()) else {
                    continue;
                };
                for entry in workspaces.flatten() {
                    if entry.path().is_dir()
                        && let Some(name) = entry.file_name().to_str()
                    {
                        let ws = WorkspaceId(name.to_string());
                        if is_cloud_workspace_id(&ws) {
                            candidates.insert(ws.0);
                        }
                    }
                }
            }
        }
    }
    for id in candidates {
        reconcile_cloud_mount(runtime, &WorkspaceId(id), MountTrigger::CatalogScan);
    }
}
