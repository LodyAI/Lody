//! Failure-contained background recovery, remote-status observation, sticky E2EE halt
//! types, and per-session refresh gating for `WorkspaceSessionCoordinator`
//! (`REQ-E2EE-27..28`, `REQ-SYNC-01..04`).

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use lody_mobile_projection::roost_history::RawRoostTurn;
use lody_mobile_projection::{RoostHistorySyncState, SteerReceipt};
use lody_ports::{ClockPort, PortError, PortErrorKind, SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::{
    RemoteHealthState, RemoteStatus, RepoError, RoomKey, RoomKind, RoostQuery,
};
use loro_repo_client::{ClientError, Namespace, ReadMode};
use parking_lot::{Mutex, RwLock};
use serde_json::Value;
use tokio::sync::Mutex as AsyncMutex;
#[cfg(test)]
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::e2ee::{ClientE2eeEngine, E2eeStateV2};
use crate::error::{is_streams_http_403_client_err, map_client_err};
use crate::event_bus::ClientEventBus;
use crate::port::WorkspaceRolePolicy;
use crate::rooms::{DEFAULT_REMOTE_ID, session_doc, session_doc_id, session_roost_id};
use crate::roost_index_client::clear_room_unconfirmed_uploads;
use crate::rpc::roost_access::{CustodyVerdict, resolve_e2ee_custody_state};
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::session_sync_roost::{
    ROOST_E2EE_CATCHUP_TIMEOUT_MS, RemoteSessionHealth, RoostBlockedSyncDecision,
    classify_blocked_sync_decision, classify_remote_session_health, e2ee_sealing_is_held,
    healthy_roost_sync_state, retrying_roost_sync_state,
};

/// Maximum concurrent background session recovery/observer refreshes per workspace (`REQ-SYNC-01`).
/// Foreground `openSession` / `ensureSession` / `loadOlderSession` bypass this semaphore completely.
pub(crate) const MAX_BACKGROUND_RECOVERY_PERMITS: usize = 2;

const REMOTE_STATUS_RESUBSCRIBE_BASE_MS: u64 = 250;
const REMOTE_STATUS_RESUBSCRIBE_MAX_MS: u64 = 4_000;
const SESSION_RECOVERY_BACKOFF_BASE_MS: u64 = 250;
const SESSION_RECOVERY_BACKOFF_MAX_MS: u64 = 4_000;
const SUPP_DRAIN_PUSH_TIMEOUT_MS: u64 = 2_500;

/// Origin of a sticky workspace-level E2EE halt (`REQ-E2EE-27`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HaltSource {
    /// Halted due to E2EE custody state (`UpgradeRequired`, `PendingWipe`/`Wiped`, `Locked`,
    /// `Unknown`, `CorruptCustody`, `StoreError`, etc.).
    Custody,
    /// Halted due to `RepoError::ReceiveHalted` from `loro-repo-client`.
    ReceiveHalted,
}

/// Sticky workspace-wide E2EE halt latch preserved across offline refreshes and `replace_namespace`.
#[derive(Debug, Clone)]
pub(crate) struct WorkspaceE2eeHalt {
    pub reason: String,
    pub sync_state: RoostHistorySyncState,
    pub purge_decrypted_cache: bool,
    pub source: HaltSource,
}

impl WorkspaceE2eeHalt {
    pub(crate) fn receive_halted_sync_state() -> RoostHistorySyncState {
        RoostHistorySyncState {
            source: "streams".to_string(),
            phase: "refused".to_string(),
            http_status: None,
            write_blocked: Some(true),
        }
    }

    pub(crate) fn receive_halted_placeholder() -> Self {
        Self {
            reason: "e2ee_upgrade_required".to_string(),
            sync_state: Self::receive_halted_sync_state(),
            purge_decrypted_cache: false,
            source: HaltSource::ReceiveHalted,
        }
    }
}

/// Exact opening configuration of a [`Namespace`] stored atomically alongside
/// `WorkspaceSessionCoordinator::ns` so reuse checks match the actual `NamespaceConfig` used to
/// open the handle rather than live workspace state.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct NamespaceOpenMeta {
    pub encrypted: bool,
    pub remote_id: Option<String>,
}

/// Refresh priority distinguishing foreground UI requests from background observer/recovery work.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RefreshPriority {
    /// Foreground (`openSession`, `ensureSession`, `loadOlderSession`, explicit caller refresh).
    /// NEVER acquires `background_recovery_permits` and NEVER waits on sibling sessions' network IO.
    Foreground,
    /// Background (`remote_status_observer`, `replace_namespace` catchup, coalesced observer refresh).
    /// Bounded by `background_recovery_permits` (MAX = 2) and cancelled on `namespace_cancel`.
    Background,
}

/// Per-session refresh serialization gate + coalescing dirty flags (`REQ-SYNC-01`).
///
/// `waiting_token` tracks at most one queued async recovery waiter (`0` = none, non-zero = waiter
/// generation token) so `spawn_recovery_task` never relies on `try_lock()` bailouts and never
/// loses wakeups across lock release, coalesced passes, or `replace_namespace` task aborts.
pub(crate) struct SessionRefreshGate {
    pub lock: AsyncMutex<()>,
    pub dirty_pull: AtomicBool,
    pub dirty_local: AtomicBool,
    waiting_token: AtomicU64,
    next_waiting_token: AtomicU64,
}

impl SessionRefreshGate {
    pub(crate) fn new() -> Self {
        Self {
            lock: AsyncMutex::new(()),
            dirty_pull: AtomicBool::new(false),
            dirty_local: AtomicBool::new(false),
            waiting_token: AtomicU64::new(0),
            next_waiting_token: AtomicU64::new(1),
        }
    }

    pub(crate) fn mark_dirty(&self, pull_once: bool) {
        if pull_once {
            self.dirty_pull.store(true, Ordering::Release);
        } else {
            self.dirty_local.store(true, Ordering::Release);
        }
    }

    /// Atomically claims the single queued recovery-waiter slot, returning its generation token
    /// if no waiter is currently queued, or `None` if an existing waiter will drain our dirty flag.
    pub(crate) fn try_claim_waiter(&self) -> Option<u64> {
        let mut token = self.next_waiting_token.fetch_add(1, Ordering::Relaxed);
        if token == 0 {
            token = self
                .next_waiting_token
                .fetch_add(1, Ordering::Relaxed)
                .max(1);
        }
        self.waiting_token
            .compare_exchange(0, token, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| token)
    }

    /// Releases the queued waiter slot only if `token` is still the active waiter.
    pub(crate) fn release_waiter(&self, token: u64) {
        self.waiting_token
            .compare_exchange(token, 0, Ordering::AcqRel, Ordering::Relaxed)
            .ok();
    }

    /// Clears the queued waiter slot synchronously when all recovery tasks are aborted.
    pub(crate) fn clear_waiter(&self) {
        self.waiting_token.store(0, Ordering::Release);
    }

    /// Consumes coalesced pending dirty work scoped to `pull_once` (`INV-4`).
    ///
    /// - `pull_once == true` (online pull / recovery task): drains `dirty_pull` (subsuming
    ///   `dirty_local`), or falls back to `dirty_local`.
    /// - `pull_once == false` (local-only refresh): drains ONLY `dirty_local` and NEVER steals
    ///   `dirty_pull` owned by `spawn_recovery_task` or an online pull caller.
    pub(crate) fn take_pending_for(&self, pull_once: bool) -> Option<bool> {
        if pull_once {
            if self.dirty_pull.swap(false, Ordering::AcqRel) {
                self.dirty_local.store(false, Ordering::Release);
                Some(true)
            } else if self.dirty_local.swap(false, Ordering::AcqRel) {
                Some(false)
            } else {
                None
            }
        } else if self.dirty_local.swap(false, Ordering::AcqRel) {
            Some(false)
        } else {
            None
        }
    }
}

/// Drop guard ensuring an aborted or cancelled recovery waiter never leaves `waiting_token` stuck.
pub(crate) struct RecoveryWaiterGuard {
    gate: Arc<SessionRefreshGate>,
    token: u64,
    armed: bool,
}

impl RecoveryWaiterGuard {
    pub(crate) fn new(gate: Arc<SessionRefreshGate>, token: u64) -> Self {
        Self {
            gate,
            token,
            armed: true,
        }
    }

    pub(crate) fn release_now(&mut self) {
        if self.armed {
            self.armed = false;
            self.gate.release_waiter(self.token);
        }
    }
}

impl Drop for RecoveryWaiterGuard {
    fn drop(&mut self) {
        if self.armed {
            self.gate.release_waiter(self.token);
        }
    }
}

/// Returns the matching `RemoteStatus` for `(workspace_id, DEFAULT_REMOTE_ID)`.
pub(crate) fn find_workspace_remote_status<'a>(
    workspace_id: &WorkspaceId,
    statuses: &'a [RemoteStatus],
) -> Option<&'a RemoteStatus> {
    statuses
        .iter()
        .find(|s| s.namespace == workspace_id.0 && s.remote_id == DEFAULT_REMOTE_ID)
        .or_else(|| statuses.iter().find(|s| s.namespace == workspace_id.0))
}

/// Returns `true` ONLY for workspace-wide remote degradation (`REQ-SYNC-02`).
///
/// Crucially returns `false` when `health == ProtectionBlocked` with non-empty `blocked_rooms`
/// (sibling-session block) so sibling failures NEVER keep `workspace_armed` stuck `true`.
pub(crate) fn is_workspace_remote_degraded(ws_status: &RemoteStatus) -> bool {
    ws_status.paused
        || matches!(
            ws_status.health,
            RemoteHealthState::Paused
                | RemoteHealthState::AuthRequired
                | RemoteHealthState::WriteDenied
                | RemoteHealthState::Retrying
        )
        || (ws_status.health == RemoteHealthState::ProtectionBlocked
            && ws_status.blocked_rooms.is_empty())
}

/// Returns `true` when `ws_status` indicates remote sync is paused/retrying/auth-required so
/// `refresh_session` MUST NOT misclassify `blocked_rooms == 0` as `"ready"` (`REQ-SYNC-06`).
pub(crate) fn remote_status_prevents_ready(
    ws_status: &RemoteStatus,
) -> Option<(String, Option<u16>)> {
    if ws_status.paused || ws_status.health == RemoteHealthState::Paused {
        return Some((
            ws_status
                .last_error
                .clone()
                .unwrap_or_else(|| "sync_paused".to_string()),
            None,
        ));
    }
    match ws_status.health {
        RemoteHealthState::AuthRequired => Some((
            ws_status
                .last_error
                .clone()
                .unwrap_or_else(|| "auth_required".to_string()),
            Some(401),
        )),
        RemoteHealthState::Retrying => Some((
            ws_status
                .last_error
                .clone()
                .unwrap_or_else(|| "sync_retrying".to_string()),
            None,
        )),
        _ => None,
    }
}

/// Parses the monotonic Roost event cursor from a `RoostQuery::Changes` observation payload
/// (`REQ-SYNC-03`). Returns `None` on `Observed::Invalidated` or unparseable payloads (forcing
/// a refresh rather than dropping events).
pub(crate) fn parse_roost_obs_cursor_value(val: &Value) -> Option<u64> {
    val.get("cursor")
        .or_else(|| val.get("data").and_then(|d| d.get("cursor")))
        .and_then(|c| {
            c.as_u64()
                .or_else(|| c.as_str().and_then(|s| s.parse::<u64>().ok()))
        })
}

/// Extracts sanitized `inputConfig.mcpServerIds` from a projected user entry (`REQ-CONS-08`).
pub(crate) fn extract_mcp_server_ids_from_entry(entry: &Value) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    if let Some(arr) = entry
        .pointer("/inputConfig/mcpServerIds")
        .and_then(Value::as_array)
    {
        for item in arr {
            if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty())
                && seen.insert(s.to_string())
            {
                out.push(s.to_string());
            }
        }
    }
    out
}

/// Confirms via a bounded push + Electron's 5-point `remote_status` verification that
/// `{ws}:sh:{sid}` has drained its outbox, then clears non-in-flight `lody_mc_supp_v1`
/// `UnconfirmedUpload` records (`REQ-E2EE-19`, `REQ-WRITE-14`).
///
/// Returns `Ok(true)` if at least one suppression record was cleared (caller should re-read
/// the Roost window so newly confirmed turns become visible immediately).
pub(crate) async fn try_drain_and_clear_unconfirmed_uploads(
    ns: &Namespace,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    in_flight_turn_ids: &HashSet<String>,
) -> bool {
    let roost_id = session_roost_id(workspace_id, session_id);
    let roost_room = RoomKey::new(RoomKind::RoostStream, roost_id.clone());
    let Ok(Ok(report)) = tokio::time::timeout(
        Duration::from_millis(SUPP_DRAIN_PUSH_TIMEOUT_MS),
        ns.sync_rooms(vec![roost_room.clone()], Some(DEFAULT_REMOTE_ID), false),
    )
    .await
    else {
        return false;
    };
    let Ok(statuses) = ns.remote_status(Some(DEFAULT_REMOTE_ID)).await else {
        return false;
    };
    let Some(ws_status) = find_workspace_remote_status(workspace_id, &statuses) else {
        return false;
    };
    // Electron 5-point confirmation (`native-roost-client.ts:1736-1757`).
    let health_ok = matches!(
        ws_status.health,
        RemoteHealthState::Idle
            | RemoteHealthState::CatchingUp
            | RemoteHealthState::Current
            | RemoteHealthState::ProtectionBlocked
    );
    let empty_protection_block = ws_status.health == RemoteHealthState::ProtectionBlocked
        && ws_status.blocked_rooms.is_empty();
    let target_blocked = ws_status.blocked_rooms.iter().any(|b| b.room == roost_room);
    let unexplained_report_block = report.blocked_rooms > 0 && ws_status.blocked_rooms.is_empty();
    let confirmed = !ws_status.paused
        && health_ok
        && !empty_protection_block
        && !target_blocked
        && !unexplained_report_block;
    if !confirmed {
        return false;
    }
    let roost = ns.roost(roost_id);
    matches!(
        clear_room_unconfirmed_uploads(&roost, in_flight_turn_ids).await,
        Ok(cleared) if cleared > 0
    )
}

/// Computes capped exponential backoff for repeated session recovery attempts.
pub(crate) fn session_recovery_backoff(step: u32) -> Duration {
    if step == 0 {
        return Duration::ZERO;
    }
    let shift = step.saturating_sub(1).min(4);
    let ms = SESSION_RECOVERY_BACKOFF_BASE_MS
        .saturating_mul(1u64 << shift)
        .min(SESSION_RECOVERY_BACKOFF_MAX_MS);
    Duration::from_millis(ms)
}

/// Race-free, spin-free remote-status observer loop (`REQ-SYNC-02`).
///
/// - Resubscribes with bounded exponential backoff on stream error or termination, exiting
///   immediately when `cancel` is triggered.
/// - Resets `workspace_armed = false` on ANY `!ws_degraded` transition (including sibling
///   `ProtectionBlocked` with non-empty `blocked_rooms`), eliminating busy-loop recovery storms.
/// - Increments `remote_recovery_epoch` on workspace `Degraded -> Healthy` transitions so
///   sessions that enter `"retrying"` right after recovery still receive one catch-up pass.
/// - Never consumes per-session `armed_sessions` while `phase != "retrying"`.
/// - Spawns every recovery attempt into `coord`'s `JoinSet` under `cancel` (zero detached tasks).
pub(crate) async fn run_remote_status_observer(
    coord: Arc<WorkspaceSessionCoordinator>,
    ns: Namespace,
    cancel: CancellationToken,
) {
    let mut resubscribe_backoff_ms = REMOTE_STATUS_RESUBSCRIBE_BASE_MS;
    let mut workspace_armed = false;
    let mut armed_sessions: HashSet<SessionId> = HashSet::new();

    loop {
        if cancel.is_cancelled() {
            return;
        }
        let obs_res = tokio::select! {
            () = cancel.cancelled() => return,
            res = ns.subscribe_remote_status(None) => res,
        };
        let mut obs = match obs_res {
            Ok(obs) => {
                resubscribe_backoff_ms = REMOTE_STATUS_RESUBSCRIBE_BASE_MS;
                obs
            }
            Err(_) => {
                tokio::select! {
                    () = cancel.cancelled() => return,
                    () = tokio::time::sleep(Duration::from_millis(resubscribe_backoff_ms)) => {}
                }
                resubscribe_backoff_ms = resubscribe_backoff_ms
                    .saturating_mul(2)
                    .min(REMOTE_STATUS_RESUBSCRIBE_MAX_MS);
                continue;
            }
        };

        loop {
            let next_statuses = tokio::select! {
                () = cancel.cancelled() => return,
                item = obs.next() => item,
            };
            let Some(statuses) = next_statuses else {
                break;
            };
            let Some(ws_status) = find_workspace_remote_status(coord.workspace_id(), &statuses)
            else {
                continue;
            };
            let ws_degraded = is_workspace_remote_degraded(ws_status);
            if ws_degraded {
                workspace_armed = true;
            } else if workspace_armed {
                // Workspace exited degradation (including into sibling-only ProtectionBlocked):
                // reset `workspace_armed` immediately and advance `remote_recovery_epoch` once.
                workspace_armed = false;
                coord.bump_remote_recovery_epoch();
            }

            let epoch = coord.current_remote_recovery_epoch();
            let to_recover = coord.collect_sessions_to_recover_on_remote_status(
                &statuses,
                &mut armed_sessions,
                epoch,
            );
            for (sid, delay) in to_recover {
                coord.spawn_recovery_task(sid, delay, cancel.clone());
            }
        }

        // Stream ended cleanly or unexpectedly: wait with bounded backoff before resubscribing.
        tokio::select! {
            () = cancel.cancelled() => return,
            () = tokio::time::sleep(Duration::from_millis(resubscribe_backoff_ms)) => {}
        }
        resubscribe_backoff_ms = resubscribe_backoff_ms
            .saturating_mul(2)
            .min(REMOTE_STATUS_RESUBSCRIBE_MAX_MS);
    }
}

/// Evaluates whether one session in `store` should be scheduled for background recovery on a
/// `RemoteStatus` tick (`REQ-SYNC-02`).
#[allow(clippy::too_many_arguments)]
pub(crate) fn evaluate_session_recovery_trigger(
    workspace_id: &WorkspaceId,
    sid: &SessionId,
    statuses: &[RemoteStatus],
    armed_sessions: &mut HashSet<SessionId>,
    e2ee_halted: bool,
    phase: &str,
    last_attempted_epoch: &mut u64,
    recovery_backoff_step: &mut u32,
    current_epoch: u64,
) -> Option<Duration> {
    match classify_remote_session_health(workspace_id, sid, statuses) {
        RemoteSessionHealth::Degraded => {
            armed_sessions.insert(sid.clone());
            None
        }
        RemoteSessionHealth::Healthy => {
            if e2ee_halted {
                armed_sessions.remove(sid);
                return None;
            }
            // Do NOT prematurely consume `armed_sessions` if `refresh_session` has not finished
            // transitioning the session into `"retrying"` yet; if it's already `"ready"`, disarm.
            if phase != "retrying" {
                if phase == "ready" {
                    armed_sessions.remove(sid);
                }
                return None;
            }
            let session_was_armed = armed_sessions.remove(sid);
            let epoch_advanced = current_epoch > *last_attempted_epoch;
            if !session_was_armed && !epoch_advanced {
                return None;
            }
            *last_attempted_epoch = current_epoch;
            let delay = session_recovery_backoff(*recovery_backoff_step);
            *recovery_backoff_step = recovery_backoff_step.saturating_add(1).min(5);
            Some(delay)
        }
        RemoteSessionHealth::InProgress => None,
    }
}

/// Outcome of the online `sync_rooms` + optional one-shot `e2eeRefresh` pull step in
/// `WorkspaceSessionCoordinator::refresh_session_once`.
pub(crate) enum SessionRoomPullOutcome {
    Continue {
        sealing_held: bool,
        write_blocked: bool,
        next_sync_state: RoostHistorySyncState,
        remote_sync_err: Option<PortError>,
        sync_had_zero_blocked_rooms: bool,
    },
    ReceiveHalted,
    TerminalE2ee {
        reason: String,
        sync_state: RoostHistorySyncState,
        purge_cache: bool,
    },
    TerminalHttp {
        err: PortError,
        sync_state: RoostHistorySyncState,
    },
}

/// Runs online `sync_rooms(..., pull_only: true)` for one session with optional one-shot
/// `e2eeRefresh` catchup and `REQ-SYNC-06` paused/read-only classification.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn pull_session_rooms_with_catchup(
    ns: &Namespace,
    e2ee_engine: &dyn ClientE2eeEngine,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    encrypted: bool,
    read_only_role: bool,
    mut e2ee_state: Option<E2eeStateV2>,
) -> SessionRoomPullOutcome {
    let sync_rooms_list = || {
        vec![
            RoomKey::doc(session_doc_id(session_id)),
            RoomKey::new(
                RoomKind::RoostStream,
                session_roost_id(workspace_id, session_id),
            ),
        ]
    };

    let mut sealing_held = e2ee_sealing_is_held(e2ee_state.as_ref());
    let mut write_blocked = read_only_role || sealing_held;
    let mut remote_sync_err: Option<PortError> = None;
    let mut next_sync_state = healthy_roost_sync_state(true, write_blocked);
    let mut sync_had_zero_blocked_rooms = false;

    let map_terminal_decision = |reason: String, sync_state: RoostHistorySyncState| {
        let is_e2ee_terminal = matches!(
            reason.as_str(),
            "e2ee_upgrade_required" | "e2ee_device_revoked" | "e2ee_workspace_locked"
        );
        if is_e2ee_terminal {
            let purge_cache = matches!(
                reason.as_str(),
                "e2ee_device_revoked" | "e2ee_workspace_locked"
            );
            SessionRoomPullOutcome::TerminalE2ee {
                reason,
                sync_state,
                purge_cache,
            }
        } else {
            let canonical = crate::rpc::roost_access::canonicalize_forbidden_code(
                &reason,
                sync_state.http_status == Some(403) || read_only_role,
            );
            SessionRoomPullOutcome::TerminalHttp {
                err: PortError::new(PortErrorKind::Forbidden, canonical),
                sync_state,
            }
        }
    };
    let map_terminal_http_err = |err_kind: PortErrorKind, raw_msg: &str, is_http_403: bool| {
        let (http_status, canonical_msg) = if err_kind == PortErrorKind::Unauthorized {
            (401, "unauthorized".to_string())
        } else {
            (
                403,
                crate::rpc::roost_access::canonicalize_forbidden_code(
                    raw_msg,
                    is_http_403 || read_only_role,
                ),
            )
        };
        SessionRoomPullOutcome::TerminalHttp {
            err: PortError::new(err_kind, canonical_msg),
            sync_state: RoostHistorySyncState {
                source: "streams".to_string(),
                phase: "refused".to_string(),
                http_status: Some(http_status),
                write_blocked: Some(true),
            },
        }
    };

    // Ensure both session rooms exist in local SQLite (`storage.room_meta`) BEFORE calling
    // `ns.sync_rooms(..., pull_only: true)` because `loro-repo-engine` skips rooms absent from
    // `storage.room_meta` and returns `Ok(SyncReport { pulled_frames: 0, blocked_rooms: 0 })`
    // without issuing any HTTP request (`INV-2`, `REQ-SYNC-06`).
    let doc_handle = session_doc(ns, session_id);
    match doc_handle.read(Vec::new(), ReadMode::LocalOnly).await {
        Ok(_) => {}
        Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
            return SessionRoomPullOutcome::ReceiveHalted;
        }
        Err(err) => {
            let mapped = map_client_err(err);
            if mapped.kind != PortErrorKind::NotFound {
                return SessionRoomPullOutcome::Continue {
                    sealing_held,
                    write_blocked,
                    next_sync_state: retrying_roost_sync_state(write_blocked, None),
                    remote_sync_err: Some(mapped),
                    sync_had_zero_blocked_rooms: false,
                };
            }
        }
    }
    let roost_handle = ns.roost(session_roost_id(workspace_id, session_id));
    match roost_handle
        .read(
            RoostQuery::Headers {
                before: None,
                after: None,
                limit: 1,
            },
            ReadMode::LocalOnly,
        )
        .await
    {
        Ok(_) => {}
        Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
            return SessionRoomPullOutcome::ReceiveHalted;
        }
        Err(err) => {
            let mapped = map_client_err(err);
            if mapped.kind != PortErrorKind::NotFound {
                return SessionRoomPullOutcome::Continue {
                    sealing_held,
                    write_blocked,
                    next_sync_state: retrying_roost_sync_state(write_blocked, None),
                    remote_sync_err: Some(mapped),
                    sync_had_zero_blocked_rooms: false,
                };
            }
        }
    }

    match ns
        .sync_rooms(sync_rooms_list(), Some(DEFAULT_REMOTE_ID), true)
        .await
    {
        Ok(report) if report.blocked_rooms > 0 => {
            let statuses = ns
                .remote_status(Some(DEFAULT_REMOTE_ID))
                .await
                .unwrap_or_default();
            match classify_blocked_sync_decision(
                workspace_id,
                session_id,
                &statuses,
                e2ee_state.as_ref(),
                read_only_role,
                report.blocked_rooms,
                encrypted,
                false,
            ) {
                RoostBlockedSyncDecision::UnrelatedRoomsOnly => {}
                RoostBlockedSyncDecision::ReadAllowedWriteBlocked { sync_state, .. } => {
                    next_sync_state = sync_state;
                }
                RoostBlockedSyncDecision::Terminal { reason, sync_state } => {
                    return map_terminal_decision(reason, sync_state);
                }
                RoostBlockedSyncDecision::TransientRetrying {
                    reason,
                    should_refresh_e2ee,
                    sync_state,
                } => {
                    let mut resolved_sync_state = sync_state;
                    let mut resolved_reason = Some(reason);
                    if should_refresh_e2ee && encrypted {
                        drop(
                            tokio::time::timeout(
                                Duration::from_millis(ROOST_E2EE_CATCHUP_TIMEOUT_MS),
                                e2ee_engine.execute_s5_rpc(
                                    "e2eeRefresh",
                                    serde_json::json!({ "workspaceId": workspace_id.0 }),
                                ),
                            )
                            .await,
                        );
                        e2ee_state =
                            match resolve_e2ee_custody_state(e2ee_engine, workspace_id).await {
                                CustodyVerdict::Plaintext => None,
                                CustodyVerdict::Active(state) => Some(state),
                                CustodyVerdict::Terminal {
                                    reason: term_reason,
                                    sync_state: term_sync,
                                    purge_cache,
                                } => {
                                    return SessionRoomPullOutcome::TerminalE2ee {
                                        reason: term_reason,
                                        sync_state: term_sync,
                                        purge_cache,
                                    };
                                }
                            };
                        sealing_held = e2ee_sealing_is_held(e2ee_state.as_ref());
                        write_blocked = read_only_role || sealing_held;
                        match ns
                            .sync_rooms(sync_rooms_list(), Some(DEFAULT_REMOTE_ID), true)
                            .await
                        {
                            Ok(retry_report) if retry_report.blocked_rooms == 0 => {
                                sync_had_zero_blocked_rooms = true;
                                if let Ok(retry_statuses) =
                                    ns.remote_status(Some(DEFAULT_REMOTE_ID)).await
                                    && let Some(ws_status) =
                                        find_workspace_remote_status(workspace_id, &retry_statuses)
                                    && let Some((reason_msg, http_status)) =
                                        remote_status_prevents_ready(ws_status)
                                {
                                    resolved_sync_state =
                                        retrying_roost_sync_state(write_blocked, http_status);
                                    resolved_reason = Some(reason_msg);
                                } else {
                                    resolved_sync_state =
                                        healthy_roost_sync_state(true, write_blocked);
                                    resolved_reason = None;
                                }
                            }
                            Ok(retry_report) => {
                                let retry_statuses = ns
                                    .remote_status(Some(DEFAULT_REMOTE_ID))
                                    .await
                                    .unwrap_or_default();
                                match classify_blocked_sync_decision(
                                    workspace_id,
                                    session_id,
                                    &retry_statuses,
                                    e2ee_state.as_ref(),
                                    read_only_role,
                                    retry_report.blocked_rooms,
                                    false,
                                    false,
                                ) {
                                    RoostBlockedSyncDecision::UnrelatedRoomsOnly => {
                                        resolved_sync_state =
                                            healthy_roost_sync_state(true, write_blocked);
                                        resolved_reason = None;
                                    }
                                    RoostBlockedSyncDecision::ReadAllowedWriteBlocked {
                                        sync_state: ro_sync,
                                        ..
                                    } => {
                                        resolved_sync_state = ro_sync;
                                        resolved_reason = None;
                                    }
                                    RoostBlockedSyncDecision::Terminal {
                                        reason: retry_reason,
                                        sync_state: retry_sync,
                                    } => {
                                        return map_terminal_decision(retry_reason, retry_sync);
                                    }
                                    RoostBlockedSyncDecision::TransientRetrying {
                                        reason: retry_reason,
                                        sync_state: retry_sync,
                                        ..
                                    } => {
                                        resolved_sync_state = retry_sync;
                                        resolved_reason = Some(retry_reason);
                                    }
                                }
                            }
                            Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
                                return SessionRoomPullOutcome::ReceiveHalted;
                            }
                            Err(raw_err) => {
                                let is_http_403 = is_streams_http_403_client_err(&raw_err);
                                let mut err = map_client_err(raw_err);
                                if is_http_403 {
                                    err.kind = PortErrorKind::Forbidden;
                                }
                                if matches!(
                                    err.kind,
                                    PortErrorKind::Forbidden | PortErrorKind::Unauthorized
                                ) {
                                    return map_terminal_http_err(
                                        err.kind,
                                        &err.message,
                                        is_http_403,
                                    );
                                }
                                resolved_sync_state =
                                    retrying_roost_sync_state(write_blocked, None);
                                resolved_reason = Some(err.message);
                            }
                        }
                    }
                    next_sync_state = resolved_sync_state;
                    if let Some(reason_msg) = resolved_reason {
                        remote_sync_err =
                            Some(PortError::new(PortErrorKind::Unavailable, reason_msg));
                    }
                }
            }
        }
        Ok(_) => {
            sync_had_zero_blocked_rooms = true;
            if let Ok(statuses) = ns.remote_status(Some(DEFAULT_REMOTE_ID)).await
                && let Some(ws_status) = find_workspace_remote_status(workspace_id, &statuses)
                && let Some((reason_msg, http_status)) = remote_status_prevents_ready(ws_status)
            {
                next_sync_state = retrying_roost_sync_state(write_blocked, http_status);
                remote_sync_err = Some(PortError::new(PortErrorKind::Unavailable, reason_msg));
            }
        }
        Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
            return SessionRoomPullOutcome::ReceiveHalted;
        }
        Err(raw_err) => {
            let is_http_403 = is_streams_http_403_client_err(&raw_err);
            let mut err = map_client_err(raw_err);
            if is_http_403 {
                err.kind = PortErrorKind::Forbidden;
            }
            if matches!(
                err.kind,
                PortErrorKind::Forbidden | PortErrorKind::Unauthorized
            ) {
                return map_terminal_http_err(err.kind, &err.message, is_http_403);
            }
            next_sync_state = retrying_roost_sync_state(write_blocked, None);
            let retry_kind = if err.kind == PortErrorKind::Timeout {
                PortErrorKind::Timeout
            } else {
                PortErrorKind::Unavailable
            };
            remote_sync_err = Some(PortError::new(retry_kind, err.message));
        }
    }

    SessionRoomPullOutcome::Continue {
        sealing_held,
        write_blocked,
        next_sync_state,
        remote_sync_err,
        sync_had_zero_blocked_rooms,
    }
}

impl WorkspaceSessionCoordinator {
    pub(crate) fn halt_for_e2ee(
        self: &Arc<Self>,
        reason: &str,
        sync_state: RoostHistorySyncState,
        purge_decrypted_cache: bool,
    ) {
        self.halt_for_e2ee_with_source(
            reason,
            sync_state,
            purge_decrypted_cache,
            HaltSource::Custody,
        );
    }

    pub(crate) fn halt_for_e2ee_with_source(
        self: &Arc<Self>,
        reason: &str,
        sync_state: RoostHistorySyncState,
        purge_decrypted_cache: bool,
        source: HaltSource,
    ) {
        let (sids, old_remote_task, mut old_recovery, handles) = {
            let mut store = self.store.lock();
            self.workspace_halt_gen.fetch_add(1, Ordering::AcqRel);
            drop(self.rotate_namespace_cancel());
            let old_remote_task = self.remote_status_task.lock().take();
            let old_recovery = std::mem::take(&mut *self.recovery_tasks.lock());
            store.workspace_e2ee_halt = Some(WorkspaceE2eeHalt {
                reason: reason.to_string(),
                sync_state: sync_state.clone(),
                purge_decrypted_cache,
                source,
            });
            let mut ids = Vec::with_capacity(store.sessions.len());
            let mut drained = Vec::new();
            for (sid, st) in &mut store.sessions {
                drained.extend(Self::apply_terminal_halt_to_session(
                    st,
                    reason,
                    sync_state.clone(),
                    purge_decrypted_cache,
                    source,
                ));
                ids.push(sid.clone());
            }
            (ids, old_remote_task, old_recovery, drained)
        };
        if purge_decrypted_cache {
            *self.local_owner_hex.write() = None;
        }
        if let Some(task) = old_remote_task {
            task.abort();
        }
        old_recovery.abort_all();
        drop(old_recovery);
        self.clear_session_refresh_waiters();
        for h in handles {
            h.abort();
        }
        for sid in sids {
            self.flush_session_now(&sid);
        }
    }

    /// Atomically unifies the `Namespace` receive-halted flag with `store.workspace_e2ee_halt`
    /// under a single `store.lock()` critical section (`REQ-E2EE-27`).
    ///
    /// - Clones `Namespace` + `ns_gen` before acquiring `store.lock()`, then sets
    ///   `current_ns.set_receive_halted(true)` inside `store.lock()` (preserving lock order
    ///   while preventing any split-brain window with `refresh_session_once` unhalt).
    /// - Re-syncs the latest `Namespace` if `replace_namespace` rotated `ns_gen` concurrently.
    /// - NEVER overwrites an existing `HaltSource::Custody` halt.
    /// - When an existing `HaltSource::ReceiveHalted` halt is already latched, bumps
    ///   `workspace_halt_gen` iff `bump_gen_on_existing_receive_halt` is `true` (fencing any
    ///   in-flight `refresh_session_once` unhalt on a fresh `ReceiveHalted` error).
    pub(crate) fn latch_receive_halted(self: &Arc<Self>, bump_gen_on_existing_receive_halt: bool) {
        self.latch_receive_halted_inner(false, None, bump_gen_on_existing_receive_halt);
    }

    fn resync_receive_halted_if_ns_rotated(&self, mut seen_gen: u64) {
        while self.ns_gen.load(Ordering::Acquire) != seen_gen {
            let (latest_ns, latest_gen) = self.namespace_with_gen();
            let store = self.store.lock();
            if self.ns_gen.load(Ordering::Acquire) != latest_gen {
                drop(store);
                continue;
            }
            if store.workspace_e2ee_halt.is_some() {
                latest_ns.set_receive_halted(true);
            }
            seen_gen = latest_gen;
        }
    }

    fn latch_receive_halted_inner(
        self: &Arc<Self>,
        require_existing_halt: bool,
        external_ns: Option<&Namespace>,
        bump_gen_on_existing_receive_halt: bool,
    ) -> bool {
        let (sids, old_remote_task, mut old_recovery, handles) = loop {
            let (current_ns, ns_gen_before) = self.namespace_with_gen();
            let mut store = self.store.lock();
            if self.ns_gen.load(Ordering::Acquire) != ns_gen_before {
                drop(store);
                continue;
            }
            if require_existing_halt {
                let ns_is_halted = current_ns.is_receive_halted()
                    || external_ns.is_some_and(Namespace::is_receive_halted);
                let store_is_receive_halted = store.workspace_e2ee_halt.as_ref().is_some_and(|h| {
                    h.source == HaltSource::ReceiveHalted || h.reason == "e2ee_upgrade_required"
                });
                if !ns_is_halted && !store_is_receive_halted {
                    return false;
                }
            }
            current_ns.set_receive_halted(true);
            if store.workspace_e2ee_halt.is_some() {
                if bump_gen_on_existing_receive_halt {
                    self.workspace_halt_gen.fetch_add(1, Ordering::AcqRel);
                }
                drop(store);
                self.resync_receive_halted_if_ns_rotated(ns_gen_before);
                return true;
            }
            self.workspace_halt_gen.fetch_add(1, Ordering::AcqRel);
            drop(self.rotate_namespace_cancel());
            let old_remote_task = self.remote_status_task.lock().take();
            let old_recovery = std::mem::take(&mut *self.recovery_tasks.lock());
            let sync_state = WorkspaceE2eeHalt::receive_halted_sync_state();
            store.workspace_e2ee_halt = Some(WorkspaceE2eeHalt {
                reason: "e2ee_upgrade_required".to_string(),
                sync_state: sync_state.clone(),
                purge_decrypted_cache: false,
                source: HaltSource::ReceiveHalted,
            });
            let mut ids = Vec::with_capacity(store.sessions.len());
            let mut drained = Vec::new();
            for (sid, st) in &mut store.sessions {
                drained.extend(Self::apply_terminal_halt_to_session(
                    st,
                    "e2ee_upgrade_required",
                    sync_state.clone(),
                    false,
                    HaltSource::ReceiveHalted,
                ));
                ids.push(sid.clone());
            }
            drop(store);
            self.resync_receive_halted_if_ns_rotated(ns_gen_before);
            break (ids, old_remote_task, old_recovery, drained);
        };
        if let Some(task) = old_remote_task {
            task.abort();
        }
        old_recovery.abort_all();
        drop(old_recovery);
        self.clear_session_refresh_waiters();
        for h in handles {
            h.abort();
        }
        for sid in sids {
            self.flush_session_now(&sid);
        }
        true
    }

    /// Idempotently synchronizes an externally set `Namespace::is_receive_halted()` flag into
    /// `store.workspace_e2ee_halt` without bumping `workspace_halt_gen` if already latched, and
    /// without re-halting a workspace whose `ns` + `store` concurrently recovered online.
    pub(crate) fn sync_receive_halted_from_ns(self: &Arc<Self>) -> bool {
        if self.is_ns_receive_halted() {
            self.latch_receive_halted_inner(true, None, false)
        } else {
            false
        }
    }

    pub(crate) fn sync_receive_halted_state(self: &Arc<Self>, external_ns: Option<&Namespace>) {
        self.latch_receive_halted_inner(true, external_ns, false);
    }

    pub(crate) async fn handle_receive_halted(
        self: &Arc<Self>,
        _session_id: &SessionId,
        _immediate: bool,
    ) -> PortError {
        self.latch_receive_halted(true);
        match resolve_e2ee_custody_state(self.e2ee_engine.as_ref(), &self.workspace_id).await {
            CustodyVerdict::Terminal {
                reason,
                sync_state,
                purge_cache,
            } => {
                let err = PortError::new(PortErrorKind::Forbidden, reason.clone());
                self.halt_for_e2ee_with_source(
                    &reason,
                    sync_state,
                    purge_cache,
                    HaltSource::Custody,
                );
                err
            }
            _ => {
                let reason = self
                    .workspace_e2ee_halt_snapshot()
                    .map(|h| h.reason)
                    .unwrap_or_else(|| "e2ee_upgrade_required".to_string());
                PortError::new(PortErrorKind::Forbidden, reason)
            }
        }
    }

    pub(crate) fn update_catalog_coord(
        &self,
        catalog_coord: Option<Arc<WorkspaceCatalogCoordinator>>,
    ) {
        if catalog_coord.is_some() {
            *self.catalog_coord.write() = catalog_coord;
        }
    }

    pub(crate) fn set_steer_receipt(
        &self,
        session_id: &SessionId,
        turn_id: String,
        target_id: String,
        state: &str,
    ) {
        if target_id.trim().is_empty() {
            return;
        }
        let mut store = self.store.lock();
        if let Some(st) = store.sessions.get_mut(session_id) {
            st.steer_receipts.insert(
                turn_id,
                SteerReceipt {
                    target_id,
                    state: state.to_string(),
                },
            );
        }
    }

    pub(crate) fn clear_steer_receipt(&self, session_id: &SessionId, turn_id: &str) {
        let mut store = self.store.lock();
        if let Some(st) = store.sessions.get_mut(session_id) {
            st.steer_receipts.remove(turn_id);
        }
    }

    pub(crate) fn mark_rpc_delivered(&self, session_id: &SessionId, turn_id: String) {
        let mut store = self.store.lock();
        if let Some(st) = store.sessions.get_mut(session_id) {
            st.rpc_delivered_turns.insert(turn_id.clone());
            st.uncertain_inputs.remove(&turn_id);
        }
    }

    pub(crate) fn mark_uncertain_input(&self, session_id: &SessionId, input_id: String) {
        let mut store = self.store.lock();
        if let Some(st) = store.sessions.get_mut(session_id) {
            st.uncertain_inputs.insert(input_id);
        }
    }

    pub(crate) fn clear_uncertain_input(&self, session_id: &SessionId, input_id: &str) {
        let mut store = self.store.lock();
        if let Some(st) = store.sessions.get_mut(session_id) {
            st.uncertain_inputs.remove(input_id);
        }
    }

    pub(crate) fn billable_turn_count(&self, session_id: &SessionId) -> Option<usize> {
        let remote = self.remote_configured.load(Ordering::Acquire);
        self.store
            .lock()
            .sessions
            .get(session_id)
            .filter(|st| {
                !st.e2ee_halted
                    && (!remote || st.roost_sync_state.phase == "ready")
                    && (st.synced || st.doc_value.is_some() || !st.roost_turns.is_empty())
            })
            .and_then(|st| st.billable_turn_count)
    }

    #[cfg(test)]
    pub(crate) fn session_doc_and_roost_snapshot(
        &self,
        session_id: &SessionId,
    ) -> Option<(bool, Option<Value>, Vec<RawRoostTurn>)> {
        self.store
            .lock()
            .sessions
            .get(session_id)
            .map(|st| (st.synced, st.doc_value.clone(), st.roost_turns.clone()))
    }

    #[cfg(test)]
    pub(crate) fn session_steer_tracking_snapshot(
        &self,
        session_id: &SessionId,
    ) -> Option<SessionSteerTrackingSnapshot> {
        self.store.lock().sessions.get(session_id).map(|st| {
            let receipts = st
                .steer_receipts
                .iter()
                .map(|(k, v)| (k.clone(), v.state.clone()))
                .collect();
            (
                receipts,
                st.rpc_delivered_turns.clone(),
                st.uncertain_inputs.clone(),
            )
        })
    }

    /// Returns `(remote_synced, doc_value, roost_turns)` for authoritative RPC consumers (`INV-2`).
    ///
    /// Unlike `st.synced` (which tracks local UI hydration), `remote_synced` is `false` whenever
    /// an online workspace session is still in `"retrying"`, `"refused"`, or `"loading"` (or
    /// `e2ee_halted`), ensuring `sendTurn`, `controlTurn`, and `inspectProposal` run a strict
    /// remote pull instead of trusting stale local cache.
    pub(crate) fn session_remote_synced_snapshot(
        &self,
        session_id: &SessionId,
    ) -> Option<(bool, Option<Value>, Vec<RawRoostTurn>)> {
        let remote = self.remote_configured.load(Ordering::Acquire);
        self.store.lock().sessions.get(session_id).map(|st| {
            let remote_synced =
                st.synced && !st.e2ee_halted && (!remote || st.roost_sync_state.phase == "ready");
            (remote_synced, st.doc_value.clone(), st.roost_turns.clone())
        })
    }

    pub(crate) fn set_doc_value_and_flush(
        self: &Arc<Self>,
        session_id: &SessionId,
        doc_value: Value,
    ) {
        let present = {
            let mut store = self.store.lock();
            if let Some(st) = store.sessions.get_mut(session_id) {
                st.doc_value = Some(doc_value);
                st.dirty = true;
                true
            } else {
                false
            }
        };
        if present {
            self.flush_session_now(session_id);
        }
    }
}

#[cfg(test)]
pub(crate) type SessionSteerTrackingSnapshot =
    (BTreeMap<String, String>, HashSet<String>, HashSet<String>);

/// Shared coordinator registry for S2 session sync, projection, and live streaming.
pub(crate) struct SessionSyncHub {
    clock: Arc<dyn ClockPort>,
    event_bus: Arc<ClientEventBus>,
    e2ee_engine: Arc<dyn ClientE2eeEngine>,
    role_policies: Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceRolePolicy>>>,
    default_role_policy: Arc<RwLock<WorkspaceRolePolicy>>,
    runtime_gen: Arc<Mutex<u64>>,
    workspaces: Mutex<BTreeMap<WorkspaceId, Arc<WorkspaceSessionCoordinator>>>,
    stopped_receive_halted: Arc<Mutex<HashSet<WorkspaceId>>>,
}

impl SessionSyncHub {
    pub(crate) fn new(
        clock: Arc<dyn ClockPort>,
        event_bus: Arc<ClientEventBus>,
        e2ee_engine: Arc<dyn ClientE2eeEngine>,
        role_policies: Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceRolePolicy>>>,
        default_role_policy: Arc<RwLock<WorkspaceRolePolicy>>,
    ) -> Self {
        Self {
            clock,
            event_bus,
            e2ee_engine,
            role_policies,
            default_role_policy,
            runtime_gen: Arc::new(Mutex::new(1)),
            workspaces: Mutex::new(BTreeMap::new()),
            stopped_receive_halted: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    pub(crate) fn set_generation(&self, generation: u64) {
        *self.runtime_gen.lock() = generation.max(1);
    }

    pub(crate) fn ensure_workspace_with_meta(
        &self,
        workspace_id: &WorkspaceId,
        ns: Namespace,
        ns_meta: NamespaceOpenMeta,
        catalog_coord: Option<Arc<WorkspaceCatalogCoordinator>>,
        remote_configured: bool,
    ) -> Arc<WorkspaceSessionCoordinator> {
        self.ensure_or_rebind_workspace_with_meta(
            workspace_id,
            ns,
            ns_meta,
            catalog_coord,
            remote_configured,
            false,
        )
    }

    pub(crate) fn rebind_workspace_with_meta(
        &self,
        workspace_id: &WorkspaceId,
        ns: Namespace,
        ns_meta: NamespaceOpenMeta,
        catalog_coord: Option<Arc<WorkspaceCatalogCoordinator>>,
        remote_configured: bool,
    ) -> Arc<WorkspaceSessionCoordinator> {
        self.ensure_or_rebind_workspace_with_meta(
            workspace_id,
            ns,
            ns_meta,
            catalog_coord,
            remote_configured,
            true,
        )
    }

    fn ensure_or_rebind_workspace_with_meta(
        &self,
        workspace_id: &WorkspaceId,
        ns: Namespace,
        ns_meta: NamespaceOpenMeta,
        catalog_coord: Option<Arc<WorkspaceCatalogCoordinator>>,
        remote_configured: bool,
        force_rebind: bool,
    ) -> Arc<WorkspaceSessionCoordinator> {
        let mut guard = self.workspaces.lock();
        let was_halted = self.stopped_receive_halted.lock().remove(workspace_id);
        if was_halted {
            ns.set_receive_halted(true);
        }
        if let Some(existing) = guard.get(workspace_id).cloned() {
            drop(guard);
            let same_binding = !force_rebind
                && existing.namespace_if_matches(&ns_meta).is_some()
                && existing.is_remote_configured() == remote_configured;
            if same_binding {
                existing.update_catalog_coord(catalog_coord);
                if was_halted {
                    existing.latch_receive_halted(true);
                } else {
                    existing.sync_receive_halted_state(Some(&ns));
                }
            } else {
                if was_halted {
                    existing.latch_receive_halted(true);
                } else {
                    existing.sync_receive_halted_state(Some(&ns));
                }
                existing.replace_namespace(ns, ns_meta, catalog_coord, remote_configured);
            }
            return existing;
        }
        let coord = WorkspaceSessionCoordinator::new(
            workspace_id.clone(),
            ns,
            ns_meta,
            Arc::clone(&self.clock),
            Arc::clone(&self.event_bus),
            Arc::clone(&self.e2ee_engine),
            Arc::clone(&self.role_policies),
            Arc::clone(&self.default_role_policy),
            Arc::clone(&self.runtime_gen),
            catalog_coord,
            remote_configured,
            Arc::clone(&self.stopped_receive_halted),
        );
        guard.insert(workspace_id.clone(), Arc::clone(&coord));
        coord
    }

    #[cfg(test)]
    pub(crate) fn ensure_workspace(
        &self,
        workspace_id: &WorkspaceId,
        ns: Namespace,
        catalog_coord: Option<Arc<WorkspaceCatalogCoordinator>>,
        remote_configured: bool,
    ) -> Arc<WorkspaceSessionCoordinator> {
        let ns_meta = NamespaceOpenMeta {
            encrypted: false,
            remote_id: remote_configured.then(|| DEFAULT_REMOTE_ID.to_string()),
        };
        self.ensure_workspace_with_meta(workspace_id, ns, ns_meta, catalog_coord, remote_configured)
    }

    pub(crate) fn get_workspace(
        &self,
        workspace_id: &WorkspaceId,
    ) -> Option<Arc<WorkspaceSessionCoordinator>> {
        self.workspaces.lock().get(workspace_id).cloned()
    }

    pub(crate) fn halt_workspace_for_e2ee(
        &self,
        workspace_id: &WorkspaceId,
        reason: &str,
        sync_state: RoostHistorySyncState,
        purge_decrypted_cache: bool,
    ) {
        if let Some(coord) = self.get_workspace(workspace_id) {
            coord.halt_for_e2ee(reason, sync_state, purge_decrypted_cache);
        }
    }

    /// Pre-logout hook: halts all workspace session coordinators, aborting observers and
    /// purging decrypted caches + `local_owner_hex` strictly before `E2eeState::Locked` fires.
    pub(crate) fn halt_all_for_logout(&self) {
        let coords: Vec<Arc<WorkspaceSessionCoordinator>> =
            self.workspaces.lock().values().cloned().collect();
        for coord in coords {
            coord.halt_for_logout();
        }
    }

    pub(crate) fn set_read_only_for(&self, workspace_id: &WorkspaceId, read_only: bool) {
        if let Some(coord) = self.get_workspace(workspace_id) {
            coord.set_read_only(read_only);
        }
    }

    pub(crate) fn set_read_only_all(&self, read_only: bool) {
        let coords: Vec<Arc<WorkspaceSessionCoordinator>> =
            self.workspaces.lock().values().cloned().collect();
        for coord in coords {
            coord.set_read_only(read_only);
        }
    }

    pub(crate) fn detach_workspace(&self, workspace_id: &WorkspaceId) {
        let removed = {
            let mut workspaces = self.workspaces.lock();
            self.stopped_receive_halted.lock().remove(workspace_id);
            workspaces.remove(workspace_id)
        };
        if let Some(coord) = removed {
            coord.abort_all();
        }
    }

    pub(crate) fn stop_all(&self) {
        let removed = {
            let mut workspaces = self.workspaces.lock();
            let mut halted = self.stopped_receive_halted.lock();
            for (ws, coord) in workspaces.iter() {
                if coord.is_workspace_receive_halted() {
                    halted.insert(ws.clone());
                }
            }
            std::mem::take(&mut *workspaces)
        };
        for (_ws, coord) in removed {
            coord.abort_all();
        }
    }

    pub(crate) fn clear_stopped_receive_halted(&self) {
        self.stopped_receive_halted.lock().clear();
    }

    pub(crate) fn mark_workspace_receive_halted(&self, workspace_id: &WorkspaceId) {
        let coord = {
            let workspaces = self.workspaces.lock();
            if let Some(coord) = workspaces.get(workspace_id) {
                Some(Arc::clone(coord))
            } else {
                self.stopped_receive_halted
                    .lock()
                    .insert(workspace_id.clone());
                None
            }
        };
        if let Some(coord) = coord {
            coord.latch_receive_halted(true);
        }
    }

    /// Idempotent pre-gate synchronization for an already-observed receive-halted workspace
    /// (`#542` P1-1): unifies `ns` + `store.workspace_e2ee_halt` without bumping
    /// `workspace_halt_gen` when already latched, so concurrent pre-gates never livelock
    /// an in-flight online `refresh_session_once` recovery.
    pub(crate) fn sync_workspace_receive_halted(&self, workspace_id: &WorkspaceId) {
        self.sync_workspace_receive_halted_with_ns(workspace_id, None);
    }

    pub(crate) fn sync_workspace_receive_halted_from_ns(
        &self,
        workspace_id: &WorkspaceId,
        ns: &Namespace,
    ) {
        self.sync_workspace_receive_halted_with_ns(workspace_id, Some(ns));
    }

    fn sync_workspace_receive_halted_with_ns(
        &self,
        workspace_id: &WorkspaceId,
        external_ns: Option<&Namespace>,
    ) {
        let coord = {
            let workspaces = self.workspaces.lock();
            if let Some(coord) = workspaces.get(workspace_id) {
                Some(Arc::clone(coord))
            } else {
                if external_ns.is_some_and(Namespace::is_receive_halted) {
                    self.stopped_receive_halted
                        .lock()
                        .insert(workspace_id.clone());
                }
                None
            }
        };
        if let Some(coord) = coord {
            coord.sync_receive_halted_state(external_ns);
        }
    }

    pub(crate) fn is_workspace_receive_halted(&self, workspace_id: &WorkspaceId) -> bool {
        let workspaces = self.workspaces.lock();
        if let Some(coord) = workspaces.get(workspace_id) {
            coord.is_workspace_receive_halted()
        } else {
            self.stopped_receive_halted.lock().contains(workspace_id)
        }
    }

    pub(crate) fn is_ns_or_stopped_receive_halted(&self, workspace_id: &WorkspaceId) -> bool {
        let workspaces = self.workspaces.lock();
        if let Some(coord) = workspaces.get(workspace_id) {
            coord.is_ns_receive_halted()
        } else {
            self.stopped_receive_halted.lock().contains(workspace_id)
        }
    }
}

pub(crate) fn extract_context_window_usage(raw: Option<&Value>) -> Option<(u64, u64)> {
    let map = raw?.as_object()?;
    let to_u64 = |v: &Value| {
        v.as_u64().or_else(|| {
            v.as_f64()
                .filter(|f| f.is_finite() && *f >= 0.0)
                .map(|f| f as u64)
        })
    };
    let used = to_u64(map.get("used")?)?;
    let size = to_u64(map.get("size")?)?;
    (size > 0).then_some((used, size))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RoostWindowMergeOutcome {
    /// Existing turns included older turns outside `latest_page`; `latest_page` merged onto the tail.
    Extended,
    /// `latest_page` completely covered `existing` (contiguous); `oldest_cursor` only shifted if moved.
    Subsumed,
    /// Existing turns were empty or disjoint from `latest_page`; replaced with contiguous tail window.
    DiscontinuousReset,
}

pub(crate) fn merge_latest_roost_turns_into(
    existing: &mut Vec<RawRoostTurn>,
    latest_page: Vec<RawRoostTurn>,
) -> RoostWindowMergeOutcome {
    if existing.is_empty() {
        *existing = latest_page;
        existing.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
        return RoostWindowMergeOutcome::DiscontinuousReset;
    }
    if latest_page.is_empty() {
        return RoostWindowMergeOutcome::Extended;
    }
    let existing_ids: HashSet<&str> = existing.iter().map(|t| t.turn_id.as_str()).collect();
    let latest_ids: HashSet<String> = latest_page.iter().map(|t| t.turn_id.clone()).collect();
    let has_overlap = existing
        .iter()
        .any(|t| latest_ids.contains(t.turn_id.as_str()));
    let directly_chains = latest_page.first().is_some_and(|first| {
        first
            .parents
            .iter()
            .any(|(pid, _)| existing_ids.contains(pid.as_str()))
    });
    if !has_overlap && !directly_chains {
        *existing = latest_page;
        existing.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
        return RoostWindowMergeOutcome::DiscontinuousReset;
    }
    existing.retain(|t| !latest_ids.contains(&t.turn_id));
    let subsumed = existing.is_empty();
    existing.extend(latest_page);
    // Keep canonical ascending lowercase `turn_id` order so cross-page hydrated `state:*` patches
    // never get overwritten by older in-window patches (`REQ-E2EE-22`).
    existing.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
    if subsumed {
        RoostWindowMergeOutcome::Subsumed
    } else {
        RoostWindowMergeOutcome::Extended
    }
}

pub(crate) fn prepend_older_roost_turns_into(
    existing: &mut Vec<RawRoostTurn>,
    older_page: Vec<RawRoostTurn>,
) {
    if older_page.is_empty() {
        return;
    }
    let existing_ids: HashSet<String> = existing.iter().map(|t| t.turn_id.clone()).collect();
    let mut combined = Vec::with_capacity(older_page.len().saturating_add(existing.len()));
    for turn in older_page {
        if !existing_ids.contains(&turn.turn_id) {
            combined.push(turn);
        }
    }
    combined.append(existing);
    // Keep canonical ascending lowercase `turn_id` order so cross-page hydrated `state:*` patches
    // (whose `turn_id` is newer than existing in-window patches) apply in chronological order.
    combined.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
    *existing = combined;
}

/// Maps `Forbidden` / `Unauthorized` refresh errors to a `"refused"` `RoostHistorySyncState`
/// so previously synced sessions do not stay stuck at `"ready"` / `"live"`.
pub(crate) fn refused_sync_state_for_auth_error(err: &PortError) -> Option<RoostHistorySyncState> {
    if matches!(
        err.kind,
        PortErrorKind::Forbidden | PortErrorKind::Unauthorized
    ) {
        Some(RoostHistorySyncState {
            source: "streams".to_string(),
            phase: "refused".to_string(),
            http_status: Some(if err.kind == PortErrorKind::Unauthorized {
                401
            } else {
                403
            }),
            write_blocked: Some(true),
        })
    } else {
        None
    }
}

/// Snapshot of sticky workspace/session E2EE halt state at the start of `refresh_session_once`
/// (`REQ-E2EE-27`), enforcing uniform entry, post-pull, and pre-commit unhalt gates across
/// workspace halts and halted sibling sessions.
#[derive(Debug, Clone)]
pub(crate) struct HaltGateSnapshot {
    pub(crate) ws_halt: Option<WorkspaceE2eeHalt>,
    pub(crate) ns_halted: bool,
    pub(crate) session_halt_gen: Option<u64>,
    pub(crate) session_halted: bool,
    pub(crate) session_halt_source: Option<HaltSource>,
    pub(crate) session_reason: Option<String>,
}

impl HaltGateSnapshot {
    pub(crate) fn is_halted(&self) -> bool {
        self.ws_halt.is_some() || self.session_halted || self.ns_halted
    }

    pub(crate) fn requires_zero_blocked_rooms(&self) -> bool {
        self.effective_source() == Some(HaltSource::ReceiveHalted) || self.ns_halted
    }

    fn effective_source(&self) -> Option<HaltSource> {
        self.ws_halt
            .as_ref()
            .map(|h| h.source)
            .or(self.session_halt_source)
    }

    fn halt_reason(&self, fallback: &str) -> String {
        self.ws_halt
            .as_ref()
            .map(|h| h.reason.clone())
            .or_else(|| self.session_reason.clone())
            .unwrap_or_else(|| fallback.to_string())
    }

    pub(crate) fn entry_block_reason(
        &self,
        pull_once: bool,
        remote: bool,
        e2ee_state: Option<&E2eeStateV2>,
    ) -> Option<String> {
        if !self.is_halted() {
            return None;
        }
        if !pull_once || !remote {
            return Some(self.halt_reason("e2ee_workspace_locked"));
        }
        if self.effective_source() != Some(HaltSource::ReceiveHalted)
            && matches!(e2ee_state, Some(E2eeStateV2::AwaitingKeys { .. }))
        {
            return Some(self.halt_reason("e2ee_workspace_locked"));
        }
        None
    }

    pub(crate) fn post_pull_block_reason(
        &self,
        has_remote_sync_err: bool,
        sync_had_zero_blocked_rooms: bool,
    ) -> Option<String> {
        if self.is_halted()
            && self.requires_zero_blocked_rooms()
            && (has_remote_sync_err || !sync_had_zero_blocked_rooms)
        {
            Some(self.halt_reason("e2ee_upgrade_required"))
        } else {
            None
        }
    }

    pub(crate) fn commit_block_reason(
        &self,
        has_remote_sync_err: bool,
        sync_had_zero_blocked_rooms: bool,
        latest_e2ee_state: Option<&E2eeStateV2>,
    ) -> Option<String> {
        if !self.is_halted() {
            return None;
        }
        if has_remote_sync_err
            || (self.requires_zero_blocked_rooms() && !sync_had_zero_blocked_rooms)
            || (self.effective_source() != Some(HaltSource::ReceiveHalted)
                && matches!(latest_e2ee_state, Some(E2eeStateV2::AwaitingKeys { .. })))
        {
            Some(self.halt_reason("e2ee_workspace_locked"))
        } else {
            None
        }
    }
}

/// Returns `true` only when a `:s:<sid>` snapshot contains at least one non-empty value or
/// container, ignoring empty schema-initialized root maps/lists created by cold `ensure_room`.
pub(crate) fn doc_has_meaningful_data(val: &Value) -> bool {
    let Some(map) = val.as_object() else {
        return !val.is_null();
    };
    map.values().any(|v| match v {
        Value::Null => false,
        Value::Array(arr) => !arr.is_empty(),
        Value::Object(obj) => !obj.is_empty(),
        _ => true,
    })
}

pub(crate) fn doc_or_roost_is_working_quick(
    doc_value: Option<&Value>,
    roost_turns: &[RawRoostTurn],
    roost_options: &lody_mobile_projection::roost_history::RoostProjectionOptions,
) -> bool {
    let empty_doc = Value::Object(serde_json::Map::new());
    let doc = doc_value.unwrap_or(&empty_doc);
    let mq = doc
        .get("mq")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let loro_history = doc
        .get("history")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if roost_turns.is_empty() {
        return lody_mobile_projection::session_is_working(&loro_history, mq);
    }
    let roost_entries =
        lody_mobile_projection::roost_history::reconstruct_roost_entries_with_options(
            roost_turns,
            roost_options,
        );
    let merged = lody_mobile_projection::roost_history::merge_loro_and_roost_entries(
        &loro_history,
        &roost_entries,
    );
    lody_mobile_projection::session_is_working(&merged, mq)
}

#[cfg(test)]
mod receive_halted_latch_tests {
    use super::*;
    use crate::e2ee::PlaintextStubE2eeEngine;
    use lody_ports::VirtualClock;
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use tokio::io::duplex;

    #[tokio::test]
    async fn r10_p1_1_hub_preserves_receive_halted_across_replace_stop_ensure_and_clears_on_detach()
    {
        let (client_io, _server_io) = duplex(16 * 1024);
        let client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
        let hub = SessionSyncHub::new(
            Arc::clone(&clock),
            Arc::new(ClientEventBus::new(clock, 16)),
            Arc::new(PlaintextStubE2eeEngine::new()),
            Arc::new(RwLock::new(BTreeMap::new())),
            Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
        );
        let ws = WorkspaceId("ws-latch-unit".to_string());

        // 1. Pre-attach `mark_workspace_receive_halted` -> `ensure_workspace` carries onto fresh ns.
        hub.mark_workspace_receive_halted(&ws);
        assert!(hub.is_workspace_receive_halted(&ws));
        let ns1 = client.namespace(&ws.0, NamespaceConfig::default());
        assert!(!ns1.is_receive_halted());
        let coord = hub.ensure_workspace(&ws, ns1.clone(), None, false);
        assert!(ns1.is_receive_halted());
        assert!(coord.is_workspace_receive_halted());

        // 2. `replace_namespace` with a brand-new `ns2` carries `old_ns.is_receive_halted()`.
        let ns2 = client.namespace(&ws.0, NamespaceConfig::default());
        assert!(!ns2.is_receive_halted());
        coord.replace_namespace(
            ns2.clone(),
            NamespaceOpenMeta {
                encrypted: false,
                remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
            },
            None,
            true,
        );
        assert!(ns2.is_receive_halted());
        assert!(hub.is_workspace_receive_halted(&ws));

        // 3. `stop_all()` -> `ensure_workspace` with brand-new `ns3` carries `stopped_receive_halted`.
        hub.stop_all();
        assert!(hub.is_workspace_receive_halted(&ws));
        let ns3 = client.namespace(&ws.0, NamespaceConfig::default());
        assert!(!ns3.is_receive_halted());
        let coord3 = hub.ensure_workspace(&ws, ns3.clone(), None, true);
        assert!(ns3.is_receive_halted());
        assert!(coord3.is_workspace_receive_halted());

        // 4. `detach_workspace` clears both `workspaces` and `stopped_receive_halted`.
        hub.detach_workspace(&ws);
        assert!(!hub.is_workspace_receive_halted(&ws));

        // 5. Detached `mark_workspace_receive_halted` + `detach_workspace` clears cleanly.
        hub.mark_workspace_receive_halted(&ws);
        assert!(hub.is_workspace_receive_halted(&ws));
        hub.detach_workspace(&ws);
        assert!(!hub.is_workspace_receive_halted(&ws));

        // 6. `#531` P1-2: `mark_workspace_receive_halted` unifies `store.workspace_e2ee_halt`,
        //    `WorkspaceSessionCoordinator::new` initializes it from a receive-halted `ns`, and
        //    an existing `HaltSource::Custody` halt is never downgraded by `mark_receive_halted`.
        let ws2 = WorkspaceId("ws-latch-unified".to_string());
        let ns4 = client.namespace(&ws2.0, NamespaceConfig::default());
        let coord4 = hub.ensure_workspace(&ws2, ns4.clone(), None, true);
        assert!(coord4.workspace_e2ee_halt_snapshot().is_none());
        hub.mark_workspace_receive_halted(&ws2);
        assert!(ns4.is_receive_halted());
        let latched = coord4
            .workspace_e2ee_halt_snapshot()
            .expect("mark_workspace_receive_halted must latch store.workspace_e2ee_halt");
        assert_eq!(latched.source, HaltSource::ReceiveHalted);
        assert_eq!(latched.reason, "e2ee_upgrade_required");

        // Custody halt takes precedence and MUST NOT be overwritten by `mark_receive_halted`.
        coord4.halt_for_e2ee(
            "e2ee_device_revoked",
            WorkspaceE2eeHalt::receive_halted_sync_state(),
            true,
        );
        hub.mark_workspace_receive_halted(&ws2);
        let kept = coord4
            .workspace_e2ee_halt_snapshot()
            .expect("custody halt preserved");
        assert_eq!(kept.source, HaltSource::Custody);
        assert_eq!(kept.reason, "e2ee_device_revoked");
        assert!(kept.purge_decrypted_cache);

        // Fresh coordinator constructed from a halted `ns` starts with `workspace_e2ee_halt` latched.
        let ws3 = WorkspaceId("ws-latch-from-ns".to_string());
        let ns5 = client.namespace(&ws3.0, NamespaceConfig::default());
        ns5.set_receive_halted(true);
        let coord5 = hub.ensure_workspace(&ws3, ns5, None, false);
        let from_ns = coord5
            .workspace_e2ee_halt_snapshot()
            .expect("new coordinator must latch workspace_e2ee_halt when ns is receive-halted");
        assert_eq!(from_ns.source, HaltSource::ReceiveHalted);
        assert_eq!(from_ns.reason, "e2ee_upgrade_required");
    }

    fn spawn_mock_repo_server(
        fail_sync_503: Arc<AtomicBool>,
        roost_page_gate: Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>,
    ) -> (Arc<RepoClient>, JoinHandle<()>) {
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, RemoteHealthState, RemoteStatus, RpcResult,
            ServerMessage, TxId, decode_json_body, encode_length_prefixed,
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let (client_io, server_io) = duplex(256 * 1024);
        let srv = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len];
                if reader.read_exact(&mut body).await.is_err() {
                    break;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                    continue;
                };
                let msg = match env.request {
                    ClientRequest::SyncRooms { .. } => {
                        if fail_sync_503.load(Ordering::Acquire) {
                            ServerMessage::Err {
                                req_id: env.req_id,
                                error: RepoError::Storage(
                                    "http 503 service unavailable".to_string(),
                                ),
                            }
                        } else {
                            ServerMessage::Ok {
                                req_id: env.req_id,
                                data: RpcResult::SyncReport {
                                    tx_id: TxId(1),
                                    pushed_frames: 0,
                                    pulled_frames: 0,
                                    blocked_rooms: 0,
                                },
                            }
                        }
                    }
                    ClientRequest::GetRemoteStatus { .. } => ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::RemoteStatusSnapshot {
                            statuses: vec![RemoteStatus {
                                namespace: "ws".to_string(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                health: RemoteHealthState::Current,
                                paused: false,
                                pending_outbox: 0,
                                unsealed_outbox: 0,
                                sealed_outbox: 0,
                                blocked_rooms: Vec::new(),
                                last_error: None,
                            }],
                        },
                    },
                    ClientRequest::DocRead { .. } => ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::DocSnapshot {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            value: serde_json::from_value(serde_json::json!({
                                "history": []
                            }))
                            .expect("doc value"),
                        },
                    },
                    ClientRequest::RoostRead { query, .. } => {
                        let val = match query {
                            RoostQuery::Headers { limit, .. } => {
                                if limit > 1
                                    && let Some((ref entered, ref release)) = roost_page_gate
                                {
                                    entered.notify_one();
                                    release.notified().await;
                                }
                                serde_json::json!({ "data": { "headers": [], "has_more": false } })
                            }
                            RoostQuery::IndexScan { .. } => {
                                serde_json::json!({ "data": { "rows": [] } })
                            }
                            RoostQuery::Events { .. } => {
                                serde_json::json!({ "data": { "events": [], "has_more": false } })
                            }
                            _ => serde_json::json!({ "data": {} }),
                        };
                        ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::DocSnapshot {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                value: serde_json::from_value(val).expect("roost"),
                            },
                        }
                    }
                    ClientRequest::EphemeralRead { .. } => ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::EphemeralSnapshot {
                            entries: Vec::new(),
                        },
                    },
                    _ => ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                        },
                    },
                };
                if let Ok(frame) = encode_length_prefixed(&msg)
                    && writer.write_all(&frame).await.is_err()
                {
                    break;
                }
            }
        });
        let client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        (client, srv)
    }

    #[tokio::test]
    async fn r13_p1_1_shared_namespace_receive_halted_latch_observers_custody_and_gen_fence() {
        use crate::port::ClientEventKind;
        use lody_mobile_projection::OpenSessionParams;
        use lody_ports::{PortErrorKind, WorkspaceSecurityMode};
        use tokio::sync::Notify;

        // 1. Shared-Namespace `ns.set_receive_halted(true)` (without `mark_workspace_receive_halted`):
        //    `open_session` on offline/503 latches `store.workspace_e2ee_halt`, spawns 0 observers,
        //    and broadcasts `"offline"` / `"refused"` / `"e2ee_upgrade_required"`.
        {
            let fail_503 = Arc::new(AtomicBool::new(true));
            let (client, srv) = spawn_mock_repo_server(Arc::clone(&fail_503), None);
            let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
            let event_bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 32));
            let mut rx = event_bus.subscribe();
            let ws = WorkspaceId("ws-r13-open".to_string());
            let sid = SessionId("s-r13-open".to_string());
            let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
            e2ee.seed_pin(ws.clone(), WorkspaceSecurityMode::Plaintext)
                .expect("pin plaintext");
            let hub = SessionSyncHub::new(
                clock,
                event_bus,
                e2ee,
                Arc::new(RwLock::new(BTreeMap::new())),
                Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
            );
            let ns = client.namespace(&ws.0, NamespaceConfig::default());
            let coord = hub.ensure_workspace(&ws, ns.clone(), None, true);
            assert!(coord.workspace_e2ee_halt_snapshot().is_none());

            // Simulate S1/catalog/today setting `ns.set_receive_halted(true)` directly.
            ns.set_receive_halted(true);
            let err = coord
                .open_session(
                    OpenSessionParams {
                        session_id: sid.0.clone(),
                        history_start: None,
                        history_anchor_id: None,
                    },
                    true,
                )
                .await
                .expect_err("open_session under shared-ns ReceiveHalted + 503 must fail closed");
            assert_eq!(err.kind, PortErrorKind::Forbidden);
            assert_eq!(err.message, "e2ee_upgrade_required");

            let latched = coord
                .workspace_e2ee_halt_snapshot()
                .expect("open_session must atomically latch store.workspace_e2ee_halt");
            assert_eq!(latched.source, HaltSource::ReceiveHalted);
            assert!(
                coord.remote_status_task.lock().is_none(),
                "remote_status_observer must not run after receive-halted latch"
            );
            {
                let store = coord.store.lock();
                let st = store.sessions.get(&sid).expect("tracked session");
                assert!(st.e2ee_halted);
                assert!(st.tasks.is_empty(), "open_session must spawn 0 observers");
            }
            let mut saw_halted_event = false;
            while let Ok(ev) = rx.try_recv() {
                if let ClientEventKind::Runtime { event_json } = ev.kind {
                    let parsed: Value = serde_json::from_str(&event_json).expect("event json");
                    if parsed["method"] == "session"
                        && parsed["payload"]["sessionId"].as_str() == Some(sid.0.as_str())
                        && let Some(raw) = parsed["payload"]["session"].as_str()
                    {
                        let sess: Value = serde_json::from_str(raw).expect("session json");
                        assert_ne!(sess["status"].as_str(), Some("live"));
                        assert_ne!(sess["status"].as_str(), Some("loading"));
                        if sess["status"].as_str() == Some("offline")
                            && sess["reason"].as_str() == Some("e2ee_upgrade_required")
                            && sess["historySync"]["phase"].as_str() == Some("refused")
                        {
                            saw_halted_event = true;
                        }
                    }
                }
            }
            assert!(
                saw_halted_event,
                "open_session under shared-ns ReceiveHalted must emit offline/refused/e2ee_upgrade_required"
            );
            hub.stop_all();
            srv.abort();
        }

        // 2. Shared-Namespace `ns.set_receive_halted(true)` before `ensure_session` and
        //    `replace_namespace`: halts existing sibling session, spawns 0 observers, and
        //    `replace_namespace` propagates `is_receive_halted()` without respawning observers.
        {
            let fail_503 = Arc::new(AtomicBool::new(false));
            let (client, srv) = spawn_mock_repo_server(Arc::clone(&fail_503), None);
            let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
            let ws = WorkspaceId("ws-r13-ensure-replace".to_string());
            let ws_rep = WorkspaceId("ws-r13-replace".to_string());
            let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
            e2ee.seed_pin(ws.clone(), WorkspaceSecurityMode::Plaintext)
                .expect("pin plaintext");
            e2ee.seed_pin(ws_rep.clone(), WorkspaceSecurityMode::Plaintext)
                .expect("pin plaintext");
            let hub = SessionSyncHub::new(
                Arc::clone(&clock),
                Arc::new(ClientEventBus::new(clock, 32)),
                e2ee,
                Arc::new(RwLock::new(BTreeMap::new())),
                Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
            );
            let sid_live = SessionId("s-r13-live".to_string());
            let sid_ensure = SessionId("s-r13-ensure".to_string());
            let ns1 = client.namespace(&ws.0, NamespaceConfig::default());
            let coord = hub.ensure_workspace(&ws, ns1.clone(), None, true);
            coord
                .open_session(
                    OpenSessionParams {
                        session_id: sid_live.0.clone(),
                        history_start: None,
                        history_anchor_id: None,
                    },
                    true,
                )
                .await
                .expect("initial live open_session");
            assert!(coord.workspace_e2ee_halt_snapshot().is_none());

            // Flip shared `ns1` directly + 503 -> `ensure_session` must latch + halt sibling + spawn 0.
            fail_503.store(true, Ordering::Release);
            ns1.set_receive_halted(true);
            let err = coord
                .ensure_session(sid_ensure.0.clone())
                .await
                .expect_err("ensure_session under shared-ns ReceiveHalted + 503 must fail closed");
            assert_eq!(err.kind, PortErrorKind::Forbidden);
            assert_eq!(err.message, "e2ee_upgrade_required");
            assert_eq!(
                coord.workspace_e2ee_halt_snapshot().map(|h| h.source),
                Some(HaltSource::ReceiveHalted)
            );
            {
                let store = coord.store.lock();
                for sid in [&sid_live, &sid_ensure] {
                    let st = store.sessions.get(sid).expect("tracked");
                    assert!(st.e2ee_halted, "session {} must be halted", sid.0);
                    assert!(
                        st.tasks.is_empty(),
                        "session {} must have 0 observers",
                        sid.0
                    );
                }
            }
            assert!(coord.remote_status_task.lock().is_none());

            // Fresh workspace for `replace_namespace` where ONLY `ns_old.is_receive_halted()` is set.
            let sid_rep = SessionId("s-r13-rep".to_string());
            fail_503.store(false, Ordering::Release);
            let ns_old = client.namespace(&ws_rep.0, NamespaceConfig::default());
            let coord_rep = hub.ensure_workspace(&ws_rep, ns_old.clone(), None, true);
            coord_rep
                .open_session(
                    OpenSessionParams {
                        session_id: sid_rep.0.clone(),
                        history_start: None,
                        history_anchor_id: None,
                    },
                    true,
                )
                .await
                .expect("open before replace");
            assert!(coord_rep.workspace_e2ee_halt_snapshot().is_none());
            ns_old.set_receive_halted(true);
            let ns_new = client.namespace(&ws_rep.0, NamespaceConfig::default());
            coord_rep.replace_namespace(
                ns_new.clone(),
                NamespaceOpenMeta {
                    encrypted: false,
                    remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
                },
                None,
                true,
            );
            assert!(ns_new.is_receive_halted());
            assert_eq!(
                coord_rep.workspace_e2ee_halt_snapshot().map(|h| h.source),
                Some(HaltSource::ReceiveHalted)
            );
            assert!(coord_rep.remote_status_task.lock().is_none());
            assert!(
                coord_rep.store.lock().sessions[&sid_rep].tasks.is_empty(),
                "replace_namespace on halted ns must respawn 0 session observers"
            );
            hub.stop_all();
            srv.abort();
        }

        // 3. `handle_receive_halted` sets `ns.set_receive_halted(true)`, `latch_receive_halted`
        //    never downgrades `HaltSource::Custody`, and `latch_receive_halted(true)` bumps
        //    `workspace_halt_gen` fencing an in-flight `refresh_session_once` unhalt!
        {
            let fail_503 = Arc::new(AtomicBool::new(false));
            let doc_entered = Arc::new(Notify::new());
            let doc_release = Arc::new(Notify::new());
            let (client, srv) = spawn_mock_repo_server(
                Arc::clone(&fail_503),
                Some((Arc::clone(&doc_entered), Arc::clone(&doc_release))),
            );
            let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
            let ws = WorkspaceId("ws-r13-fence".to_string());
            let sid = SessionId("s-r13-fence".to_string());
            let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
            e2ee.seed_pin(ws.clone(), WorkspaceSecurityMode::Plaintext)
                .expect("pin plaintext");
            let hub = SessionSyncHub::new(
                Arc::clone(&clock),
                Arc::new(ClientEventBus::new(clock, 32)),
                e2ee,
                Arc::new(RwLock::new(BTreeMap::new())),
                Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
            );
            let ns = client.namespace(&ws.0, NamespaceConfig::default());
            let coord = hub.ensure_workspace(&ws, ns.clone(), None, true);

            // Seed tracked session without running DocRead yet.
            {
                let mut store = coord.store.lock();
                store.sessions.insert(
                    sid.clone(),
                    crate::session_sync::TrackedSession::new(1, None, None, false),
                );
            }
            assert!(!ns.is_receive_halted());
            let halt_err = coord.handle_receive_halted(&sid, true).await;
            assert_eq!(halt_err.kind, PortErrorKind::Forbidden);
            assert!(
                ns.is_receive_halted(),
                "handle_receive_halted must set ns.set_receive_halted(true)"
            );
            let gen_after_first = coord.workspace_halt_gen.load(Ordering::Acquire);
            // Idempotent sync (`bump=false`) MUST NOT bump `workspace_halt_gen`.
            coord.latch_receive_halted(false);
            assert_eq!(
                coord.workspace_halt_gen.load(Ordering::Acquire),
                gen_after_first
            );

            // Start an online recovery refresh that passes `SyncRooms` and pauses at `DocRead`.
            let coord_ref = Arc::clone(&coord);
            let sid_ref = sid.clone();
            let refresh_task =
                tokio::spawn(async move { coord_ref.refresh_session(&sid_ref, true, true).await });
            tokio::time::timeout(Duration::from_secs(5), doc_entered.notified())
                .await
                .expect("refresh_session must reach roost page read after SyncRooms");

            // Fresh `ReceiveHalted` arrives mid-flight -> `latch_receive_halted(true)` bumps gen.
            hub.mark_workspace_receive_halted(&ws);
            assert!(
                coord.workspace_halt_gen.load(Ordering::Acquire) > gen_after_first,
                "fresh ReceiveHalted must bump workspace_halt_gen"
            );
            doc_release.notify_one();

            let res = refresh_task.await.expect("refresh task join");
            assert!(
                res.is_err(),
                "stale refresh_session_once must be fenced and NOT unhalt over fresh ReceiveHalted"
            );
            assert_eq!(
                coord.workspace_e2ee_halt_snapshot().map(|h| h.source),
                Some(HaltSource::ReceiveHalted)
            );
            assert!(
                ns.is_receive_halted(),
                "fenced refresh must NOT clear ns.is_receive_halted()"
            );

            // Custody halt MUST NEVER be downgraded by `latch_receive_halted(true)` or `(false)`,
            // while fresh wire `latch_receive_halted(true)` still bumps `workspace_halt_gen` to
            // fence concurrent `refresh_session_once` unhalt (and `(false)` does not).
            coord.halt_for_e2ee(
                "e2ee_device_revoked",
                WorkspaceE2eeHalt::receive_halted_sync_state(),
                true,
            );
            let custody_gen = coord.workspace_halt_gen.load(Ordering::Acquire);
            coord.latch_receive_halted(false);
            assert_eq!(
                coord.workspace_halt_gen.load(Ordering::Acquire),
                custody_gen,
                "latch_receive_halted(false) must not bump Custody halt gen"
            );
            coord.latch_receive_halted(true);
            let kept = coord
                .workspace_e2ee_halt_snapshot()
                .expect("custody preserved");
            assert_eq!(kept.source, HaltSource::Custody);
            assert_eq!(kept.reason, "e2ee_device_revoked");
            assert!(kept.purge_decrypted_cache);
            assert_eq!(
                coord.workspace_halt_gen.load(Ordering::Acquire),
                custody_gen + 1,
                "fresh wire latch_receive_halted(true) must preserve Custody halt AND bump workspace_halt_gen"
            );

            hub.stop_all();
            srv.abort();
        }
    }

    /// Regression for `#542` P1-1, P1-2, P1-3:
    /// 1. Concurrent `sync_workspace_receive_halted` / `sync_workspace_receive_halted_from_ns`
    ///    during online `refresh_session_once` does NOT bump `workspace_halt_gen`, allowing
    ///    online recovery to succeed cleanly without livelock.
    /// 2. `HaltGateSnapshot` with `HaltSource::Custody` + `ns_halted == true` +
    ///    `sync_had_zero_blocked_rooms == false` blocks BOTH `post_pull_block_reason` and
    ///    `commit_block_reason` (zero split-brain unhalt!).
    /// 3. Atomic `ns.set_receive_halted(false)` inside `store.lock()` is fenced by `ns_gen`
    ///    (concurrent `replace_namespace` during recovery keeps new `ns` and `store` halted)
    ///    and eliminates self-re-halt on post-recovery `sync_receive_halted_from_ns()`.
    #[tokio::test]
    async fn r14_p1_1_2_3_sync_pregate_no_livelock_custody_ns_halted_and_atomic_ns_gen_fence() {
        use lody_ports::WorkspaceSecurityMode;
        use tokio::sync::Notify;

        // 1. `#542` P1-2: `HaltGateSnapshot` with Custody + `ns_halted == true`.
        let custody_plus_ns_halt = HaltGateSnapshot {
            ws_halt: Some(WorkspaceE2eeHalt {
                reason: "e2ee_workspace_locked".to_string(),
                sync_state: WorkspaceE2eeHalt::receive_halted_sync_state(),
                purge_decrypted_cache: true,
                source: HaltSource::Custody,
            }),
            ns_halted: true,
            session_halt_gen: Some(1),
            session_halted: true,
            session_halt_source: Some(HaltSource::Custody),
            session_reason: Some("e2ee_workspace_locked".to_string()),
        };
        assert!(custody_plus_ns_halt.requires_zero_blocked_rooms());
        assert!(
            custody_plus_ns_halt
                .post_pull_block_reason(false, false)
                .is_some(),
            "Custody + ns_halted with blocked_rooms > 0 must block post_pull unhalt"
        );
        assert!(
            custody_plus_ns_halt
                .commit_block_reason(false, false, None)
                .is_some(),
            "Custody + ns_halted with blocked_rooms > 0 must block commit unhalt"
        );
        assert_eq!(
            custody_plus_ns_halt.post_pull_block_reason(false, true),
            None
        );
        assert_eq!(
            custody_plus_ns_halt.commit_block_reason(false, true, None),
            None
        );

        let pure_custody_halt = HaltGateSnapshot {
            ns_halted: false,
            ..custody_plus_ns_halt
        };
        assert!(!pure_custody_halt.requires_zero_blocked_rooms());
        assert_eq!(pure_custody_halt.post_pull_block_reason(false, false), None);
        assert_eq!(
            pure_custody_halt.commit_block_reason(false, false, None),
            None
        );

        // 2. `#542` P1-1 & P1-3: concurrent pre-gate `sync_workspace_receive_halted` does NOT
        //    bump `workspace_halt_gen` and online recovery atomically clears both `store` & `ns`.
        {
            let fail_503 = Arc::new(AtomicBool::new(false));
            let doc_entered = Arc::new(Notify::new());
            let doc_release = Arc::new(Notify::new());
            let (client, srv) = spawn_mock_repo_server(
                Arc::clone(&fail_503),
                Some((Arc::clone(&doc_entered), Arc::clone(&doc_release))),
            );
            let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
            let ws = WorkspaceId("ws-r14-pregate-ok".to_string());
            let sid = SessionId("s-r14-pregate-ok".to_string());
            let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
            e2ee.seed_pin(ws.clone(), WorkspaceSecurityMode::Plaintext)
                .expect("pin plaintext");
            let hub = SessionSyncHub::new(
                Arc::clone(&clock),
                Arc::new(ClientEventBus::new(clock, 32)),
                e2ee,
                Arc::new(RwLock::new(BTreeMap::new())),
                Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
            );
            let ns = client.namespace(&ws.0, NamespaceConfig::default());
            let coord = hub.ensure_workspace(&ws, ns.clone(), None, true);
            {
                let mut store = coord.store.lock();
                store.sessions.insert(
                    sid.clone(),
                    crate::session_sync::TrackedSession::new(1, None, None, false),
                );
            }
            hub.mark_workspace_receive_halted(&ws);
            let gen_before = coord.workspace_halt_gen.load(Ordering::Acquire);
            assert!(ns.is_receive_halted());

            let coord_ref = Arc::clone(&coord);
            let sid_ref = sid.clone();
            let refresh_task =
                tokio::spawn(async move { coord_ref.refresh_session(&sid_ref, true, true).await });
            tokio::time::timeout(Duration::from_secs(5), doc_entered.notified())
                .await
                .expect("refresh_session must reach roost page read after SyncRooms");

            // Concurrent read/write pre-gates call `sync_workspace_receive_halted` (NOT `mark`).
            hub.sync_workspace_receive_halted(&ws);
            hub.sync_workspace_receive_halted_from_ns(&ws, &ns);
            assert_eq!(
                coord.workspace_halt_gen.load(Ordering::Acquire),
                gen_before,
                "idempotent pre-gate sync must NOT bump workspace_halt_gen"
            );
            doc_release.notify_one();

            refresh_task
                .await
                .expect("refresh join")
                .expect("online recovery must succeed without livelock");
            assert!(coord.workspace_e2ee_halt_snapshot().is_none());
            assert!(
                !ns.is_receive_halted(),
                "ns.is_receive_halted must clear atomically with workspace_e2ee_halt"
            );
            assert!(
                !coord.sync_receive_halted_from_ns(),
                "post-recovery sync_receive_halted_from_ns must NOT self-re-halt"
            );

            // 3. `#542` P1-3: concurrent `replace_namespace` bumps `ns_gen` and fences commit!
            hub.mark_workspace_receive_halted(&ws);
            let ns_gen_before = coord.ns_gen.load(Ordering::Acquire);
            let coord_ref2 = Arc::clone(&coord);
            let sid_ref2 = sid.clone();
            let refresh_task2 =
                tokio::spawn(
                    async move { coord_ref2.refresh_session(&sid_ref2, true, true).await },
                );
            tokio::time::timeout(Duration::from_secs(5), doc_entered.notified())
                .await
                .expect("second refresh_session must pause at roost page read");

            let ns_replacement = client.namespace(&ws.0, NamespaceConfig::default());
            coord.replace_namespace(
                ns_replacement.clone(),
                NamespaceOpenMeta {
                    encrypted: false,
                    remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
                },
                None,
                true,
            );
            assert!(
                coord.ns_gen.load(Ordering::Acquire) > ns_gen_before,
                "replace_namespace must atomically bump ns_gen"
            );
            assert!(ns_replacement.is_receive_halted());
            doc_release.notify_one();

            let fenced = refresh_task2.await.expect("second refresh join");
            assert!(
                fenced.is_err(),
                "stale refresh_session_once across replace_namespace must be fenced by ns_gen"
            );
            assert!(
                ns_replacement.is_receive_halted(),
                "fenced refresh must NOT clear replacement ns receive_halted"
            );
            assert_eq!(
                coord.workspace_e2ee_halt_snapshot().map(|h| h.source),
                Some(HaltSource::ReceiveHalted)
            );

            hub.stop_all();
            srv.abort();
        }
    }

    /// Regression for `#548` P1-1 & P1-2:
    /// 1. When `store.workspace_e2ee_halt == Some(HaltSource::Custody)` AND `ns.is_receive_halted()`,
    ///    a fresh wire `ReceiveHalted` (`mark_workspace_receive_halted` -> `latch_receive_halted(true)`)
    ///    preserves the Custody payload AND bumps `workspace_halt_gen` so an in-flight online
    ///    `refresh_session_once` commit is fenced and CANNOT clobber the fresh halt.
    /// 2. After online recovery clears `store.workspace_e2ee_halt` + `ns.is_receive_halted()`,
    ///    `ensure_workspace_with_meta` (same binding) and `rebind_workspace_with_meta`
    ///    (`replace_namespace`) do NOT unconditionally re-halt via stale outside-lock reads.
    #[tokio::test]
    async fn r15_p1_1_2_custody_ns_fresh_receive_halted_fence_and_no_toctou_rehalt() {
        use lody_ports::WorkspaceSecurityMode;
        use tokio::sync::Notify;

        let fail_503 = Arc::new(AtomicBool::new(false));
        let doc_entered = Arc::new(Notify::new());
        let doc_release = Arc::new(Notify::new());
        let (client, srv) = spawn_mock_repo_server(
            Arc::clone(&fail_503),
            Some((Arc::clone(&doc_entered), Arc::clone(&doc_release))),
        );
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
        let ws = WorkspaceId("ws-r15-custody-fence".to_string());
        let sid = SessionId("s-r15-custody-fence".to_string());
        let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
        e2ee.seed_pin(ws.clone(), WorkspaceSecurityMode::Plaintext)
            .expect("pin plaintext");
        let hub = SessionSyncHub::new(
            Arc::clone(&clock),
            Arc::new(ClientEventBus::new(clock, 32)),
            e2ee,
            Arc::new(RwLock::new(BTreeMap::new())),
            Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
        );
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        let ns_meta = NamespaceOpenMeta {
            encrypted: false,
            remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
        };
        let coord = hub.ensure_workspace_with_meta(&ws, ns.clone(), ns_meta.clone(), None, true);
        {
            let mut store = coord.store.lock();
            store.sessions.insert(
                sid.clone(),
                crate::session_sync::TrackedSession::new(1, None, None, false),
            );
        }

        // 1. `#548` P1-1: Custody halt + `ns.is_receive_halted() == true`.
        coord.halt_for_e2ee(
            "e2ee_device_revoked",
            WorkspaceE2eeHalt::receive_halted_sync_state(),
            true,
        );
        coord.latch_receive_halted(false);
        assert!(ns.is_receive_halted());
        let gen_before = coord.workspace_halt_gen.load(Ordering::Acquire);

        let coord_ref = Arc::clone(&coord);
        let sid_ref = sid.clone();
        let refresh_task =
            tokio::spawn(async move { coord_ref.refresh_session(&sid_ref, true, true).await });
        tokio::time::timeout(Duration::from_secs(5), doc_entered.notified())
            .await
            .expect("refresh_session must reach roost page read");

        // Fresh wire ReceiveHalted arrives mid-flight while Custody halt is active.
        hub.mark_workspace_receive_halted(&ws);
        assert_eq!(
            coord.workspace_halt_gen.load(Ordering::Acquire),
            gen_before + 1,
            "fresh ReceiveHalted over Custody halt must bump workspace_halt_gen"
        );
        let kept = coord
            .workspace_e2ee_halt_snapshot()
            .expect("custody preserved");
        assert_eq!(kept.source, HaltSource::Custody);
        assert_eq!(kept.reason, "e2ee_device_revoked");
        assert!(kept.purge_decrypted_cache);
        doc_release.notify_one();

        let fenced = refresh_task.await.expect("refresh join");
        assert!(
            fenced.is_err(),
            "stale refresh_session_once must be fenced over fresh ReceiveHalted during Custody+ns_halted"
        );
        assert!(
            ns.is_receive_halted(),
            "fenced refresh must NOT clear ns.is_receive_halted()"
        );
        assert_eq!(
            coord.workspace_e2ee_halt_snapshot().map(|h| h.source),
            Some(HaltSource::Custody)
        );

        // 2. `#548` P1-2: Clean online recovery clears halt, and subsequent
        //    `ensure_workspace_with_meta` / `rebind_workspace_with_meta` never re-halt.
        let coord_ref2 = Arc::clone(&coord);
        let sid_ref2 = sid.clone();
        let recover_task =
            tokio::spawn(async move { coord_ref2.refresh_session(&sid_ref2, true, true).await });
        tokio::time::timeout(Duration::from_secs(5), doc_entered.notified())
            .await
            .expect("recovery refresh must pause at roost page read");
        doc_release.notify_one();
        recover_task
            .await
            .expect("recover join")
            .expect("clean online recovery must succeed");
        assert!(coord.workspace_e2ee_halt_snapshot().is_none());
        assert!(!ns.is_receive_halted());

        let _same = hub.ensure_workspace_with_meta(&ws, ns.clone(), ns_meta.clone(), None, true);
        assert!(coord.workspace_e2ee_halt_snapshot().is_none());
        assert!(!ns.is_receive_halted());

        let ns2 = client.namespace(&ws.0, NamespaceConfig::default());
        let _rebound = hub.rebind_workspace_with_meta(&ws, ns2.clone(), ns_meta, None, true);
        assert!(coord.workspace_e2ee_halt_snapshot().is_none());
        assert!(!ns2.is_receive_halted());
        assert!(!hub.is_workspace_receive_halted(&ws));

        hub.stop_all();
        srv.abort();
    }

    /// Regression for `#555` P1-3: `refresh_session_once` acquires `self.ns.read()` inside
    /// `self.store.lock()` (strict `store -> ns` order) BEFORE mutating `store` and calls
    /// `ns_guard.0.set_receive_halted(false)` while holding `ns_guard`, preventing a TOCTOU
    /// split-brain with concurrent `replace_namespace`'s `self.ns.write()`.
    #[tokio::test]
    async fn r16_p1_3_replace_namespace_concurrent_with_refresh_unhalt_is_atomic() {
        use lody_ports::WorkspaceSecurityMode;
        use tokio::sync::Notify;

        let fail_503 = Arc::new(AtomicBool::new(false));
        let doc_entered = Arc::new(Notify::new());
        let doc_release = Arc::new(Notify::new());
        let (client, srv) = spawn_mock_repo_server(
            Arc::clone(&fail_503),
            Some((Arc::clone(&doc_entered), Arc::clone(&doc_release))),
        );
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
        let ws = WorkspaceId("ws-r16-unhalt-atomic".to_string());
        let sid = SessionId("s-r16-unhalt-atomic".to_string());
        let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
        e2ee.seed_pin(ws.clone(), WorkspaceSecurityMode::Plaintext)
            .expect("pin plaintext");
        let hub = SessionSyncHub::new(
            Arc::clone(&clock),
            Arc::new(ClientEventBus::new(clock, 32)),
            e2ee,
            Arc::new(RwLock::new(BTreeMap::new())),
            Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
        );
        let ns1 = client.namespace(&ws.0, NamespaceConfig::default());
        let ns_meta = NamespaceOpenMeta {
            encrypted: false,
            remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
        };
        let coord = hub.ensure_workspace_with_meta(&ws, ns1.clone(), ns_meta.clone(), None, true);
        {
            let mut store = coord.store.lock();
            store.sessions.insert(
                sid.clone(),
                crate::session_sync::TrackedSession::new(1, None, None, false),
            );
        }

        // Case A: `replace_namespace` rotates `ns` while `refresh_session` is in-flight
        // recovering from `ReceiveHalted`. The stale refresh MUST fail closed with `Forbidden`
        // BEFORE mutating `store`, preserving both `store.workspace_e2ee_halt` and `ns2.is_receive_halted()`.
        coord.latch_receive_halted(true);
        assert!(ns1.is_receive_halted());
        assert!(coord.workspace_e2ee_halt_snapshot().is_some());

        let coord_a = Arc::clone(&coord);
        let sid_a = sid.clone();
        let refresh_a =
            tokio::spawn(async move { coord_a.refresh_session(&sid_a, true, true).await });
        tokio::time::timeout(Duration::from_secs(5), doc_entered.notified())
            .await
            .expect("refresh A must reach doc/roost read");

        let ns2 = client.namespace(&ws.0, NamespaceConfig::default());
        coord.replace_namespace(ns2.clone(), ns_meta.clone(), None, true);
        assert!(
            ns2.is_receive_halted(),
            "replace_namespace must carry ReceiveHalted onto ns2"
        );
        doc_release.notify_one();

        let res_a = refresh_a.await.expect("refresh A join");
        assert!(
            res_a.is_err(),
            "refresh A with rotated ns_gen must fail closed"
        );
        assert!(
            coord.workspace_e2ee_halt_snapshot().is_some(),
            "fenced refresh A must NOT clear store.workspace_e2ee_halt"
        );
        assert!(
            coord.is_ns_receive_halted() && ns2.is_receive_halted(),
            "fenced refresh A must leave active ns2 halted"
        );
        assert!(
            coord
                .store
                .lock()
                .sessions
                .get(&sid)
                .is_some_and(|st| st.e2ee_halted),
            "fenced refresh A must NOT clear st.e2ee_halted"
        );

        // Case B: `replace_namespace` contends concurrently with `refresh_session`'s
        // `store -> ns` unhalt critical section across repeated rounds; the active namespace
        // halt flag and `store.workspace_e2ee_halt` MUST remain strictly consistent (zero
        // split-brain where `store` is unhalted while `new_ns` stays `ReceiveHalted`).
        for round in 0..8u8 {
            coord.latch_receive_halted(true);
            assert!(coord.is_ns_receive_halted());
            let coord_r = Arc::clone(&coord);
            let sid_r = sid.clone();
            let refresh_b =
                tokio::spawn(async move { coord_r.refresh_session(&sid_r, true, true).await });
            tokio::time::timeout(Duration::from_secs(5), doc_entered.notified())
                .await
                .expect("refresh B must reach barrier");

            let ns_next = client.namespace(&ws.0, NamespaceConfig::default());
            let coord_swap = Arc::clone(&coord);
            let meta_swap = ns_meta.clone();
            let swap_task = tokio::task::spawn_blocking(move || {
                coord_swap.replace_namespace(ns_next, meta_swap, None, true);
            });
            doc_release.notify_one();

            let (ref_res, swap_res) = tokio::join!(refresh_b, swap_task);
            swap_res.expect("swap join");
            let ref_outcome = ref_res.expect("refresh B join");
            let store_halted = coord.workspace_e2ee_halt_snapshot().is_some();
            let ns_halted = coord.is_ns_receive_halted();
            assert_eq!(
                store_halted, ns_halted,
                "round {round}: split-brain detected (store_halted={store_halted}, ns_halted={ns_halted}, res={ref_outcome:?})"
            );
            if ref_outcome.is_ok() {
                assert!(
                    !ns_halted && !store_halted,
                    "round {round}: Ok refresh must leave both store and active ns unhalted"
                );
            }
        }

        hub.stop_all();
        srv.abort();
    }
}
