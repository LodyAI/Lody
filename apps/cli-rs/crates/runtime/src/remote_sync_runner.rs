use crate::DaemonRuntime;
use lody_app::{PortError, PortErrorKind, PortResult, StorageLeaseMode, WorkspaceId};
use lody_ports::{
    WorkspaceRemoteSyncConfig, WorkspaceRemoteSyncHealth, WorkspaceRemoteSyncOutcome,
    WorkspaceSecurityMode,
};
use parking_lot::Mutex;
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
    if runtime.deps.backend.is_none()
        || runtime.deps.storage_lease_mode != StorageLeaseMode::OnlineHost
        || !runtime.deps.engine.is_connected()
        || workspace_id.0 == "local"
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
