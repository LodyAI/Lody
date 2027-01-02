//! Failure-contained background recovery, remote-status observation, sticky E2EE halt
//! types, and per-session refresh gating for `WorkspaceSessionCoordinator`
//! (`REQ-E2EE-27..28`, `REQ-SYNC-01..04`).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use lody_mobile_projection::roost_history::{
    RawRoostTurn, RoostProjectionOptions, reconstruct_roost_entries_with_options,
};
use lody_mobile_projection::{
    RoostHistorySyncState, SessionLiveStatusBanner, doc_fields_from_meta, session_present,
};
use lody_ports::{ClockPort, PortError, PortErrorKind, SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{
    RemoteHealthState, RemoteStatus, RepoError, RoomKey, RoomKind, RoostQuery, WritePrecondition,
};
use loro_repo_client::{ClientError, ConnectionState, Namespace, Observation, ReadMode};
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use tokio::sync::{Mutex as AsyncMutex, watch};
use tokio_util::sync::CancellationToken;

use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::commands::is_precondition_failed;
use crate::e2ee::{ClientE2eeEngine, E2eeStateV2};
use crate::error::{is_streams_http_403_client_err, map_client_err, push_rooms};
use crate::event_bus::ClientEventBus;
use crate::port::WorkspaceRolePolicy;
use crate::rooms::{
    DEFAULT_REMOTE_ID, session_doc, session_doc_id, session_roost_id, wire_value_from_json,
};
use crate::roost_index_client::{
    PendingRoostDispatchRecord, clear_room_unconfirmed_uploads_matching,
    ensure_client_roost_index_caught_up, load_pending_roost_dispatches, load_suppressed_turn_ids,
    load_unconfirmed_uploads, remove_pending_roost_dispatch,
    resolve_authoritative_primary_turn_ids, roost_supersessions_sealed, take_burned_primary,
};
use crate::rpc::roost_access::{
    CustodyVerdict, RoostReadSync, find_latest_roost_user_turn, is_doc_soft_deleted,
    resolve_e2ee_custody_state,
};
use crate::rpc::roost_write::{
    MonotonicLatestDecision, MonotonicLatestPullState,
    evaluate_monotonic_latest_user_msg_for_other_biz, meta_fields_mark_turn_retired,
    remove_mq_item_doc_cas, roost_turn_is_active_user_turn_raw,
};
use crate::rpc::{S3_S4_CAS_RETRIES, trimmed_str};
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::session_sync_roost::{
    ROOST_E2EE_CATCHUP_TIMEOUT_MS, RemoteSessionHealth, RoostBlockedSyncDecision, RoostReadError,
    classify_blocked_sync_decision, classify_remote_session_health, e2ee_sealing_is_held,
    healthy_roost_sync_state, retrying_roost_sync_state,
};

/// Maximum concurrent background session recovery/observer refreshes per workspace (`REQ-SYNC-01`).
/// Foreground `openSession` / `ensureSession` / `loadOlderSession` bypass this semaphore completely.
pub(crate) const MAX_BACKGROUND_RECOVERY_PERMITS: usize = 2;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct EmissionEdgeSignature {
    pub(crate) status: String,
    pub(crate) send_ready: Option<bool>,
    pub(crate) control_ready: Option<bool>,
    pub(crate) awaiting_user_since: Option<i64>,
    pub(crate) live_status: Option<SessionLiveStatusBanner>,
    pub(crate) is_working: bool,
    pub(crate) history_sync_phase: Option<String>,
    pub(crate) history_sync_write_blocked: Option<bool>,
}

const REMOTE_STATUS_RESUBSCRIBE_BASE_MS: u64 = 250;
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
    pub(crate) fn receive_halted_placeholder() -> Self {
        Self {
            reason: "e2ee_upgrade_required".to_string(),
            sync_state: RoostHistorySyncState {
                source: "streams".to_string(),
                phase: "refused".to_string(),
                http_status: None,
                write_blocked: Some(true),
            },
            purge_decrypted_cache: false,
            source: HaltSource::ReceiveHalted,
        }
    }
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RoomPushConfirm {
    Confirmed,
    BlockedOrRefused,
    Retryable,
}

async fn push_and_confirm_rooms_5point(
    ns: &Namespace,
    workspace_id: &WorkspaceId,
    rooms: &[RoomKey],
) -> RoomPushConfirm {
    if rooms.is_empty() {
        return RoomPushConfirm::Confirmed;
    }
    if ns.is_receive_halted() {
        return RoomPushConfirm::BlockedOrRefused;
    }
    // Sync pushes a whole stream. A sibling's retry must not publish a rejected
    // primary before its supersession has been sealed in the same outbox.
    for room in rooms.iter().filter(|r| r.kind == RoomKind::RoostStream) {
        match roost_supersessions_sealed(&ns.roost(room.id.clone())).await {
            Ok(true) => {}
            Ok(_) => return RoomPushConfirm::BlockedOrRefused,
            Err(_) => return RoomPushConfirm::Retryable,
        }
    }
    let report = match tokio::time::timeout(
        Duration::from_millis(SUPP_DRAIN_PUSH_TIMEOUT_MS),
        push_rooms(ns, rooms, Some(DEFAULT_REMOTE_ID)),
    )
    .await
    {
        Ok(Ok(report)) => report,
        Ok(Err(err)) => {
            if ns.is_receive_halted() || is_streams_http_403_client_err(&err) {
                return RoomPushConfirm::BlockedOrRefused;
            }
            return RoomPushConfirm::Retryable;
        }
        Err(_) => return RoomPushConfirm::Retryable,
    };
    if ns.is_receive_halted() {
        return RoomPushConfirm::BlockedOrRefused;
    }
    let Ok(statuses) = ns.remote_status(Some(DEFAULT_REMOTE_ID)).await else {
        return RoomPushConfirm::Retryable;
    };
    let Some(ws_status) = find_workspace_remote_status(workspace_id, &statuses) else {
        return RoomPushConfirm::Retryable;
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
    let target_blocked = ws_status
        .blocked_rooms
        .iter()
        .any(|b| rooms.contains(&b.room));
    let unexplained_report_block = report.blocked_rooms > 0 && ws_status.blocked_rooms.is_empty();
    if ws_status.paused || empty_protection_block || target_blocked || unexplained_report_block {
        return RoomPushConfirm::BlockedOrRefused;
    }
    if health_ok {
        RoomPushConfirm::Confirmed
    } else {
        RoomPushConfirm::Retryable
    }
}

/// Confirms via a bounded push + Electron's 5-point `remote_status` verification that
/// `{ws}:sh:{sid}` has drained its outbox, then clears non-in-flight `lody_mc_supp_v1`
/// `UnconfirmedUpload` records (`REQ-E2EE-19`, `REQ-WRITE-14`).
///
/// Returns `true` if at least one suppression record was cleared (caller should re-read
/// the Roost window so newly confirmed turns become visible immediately).
pub(crate) async fn try_drain_and_clear_unconfirmed_uploads<F>(
    ns: &Namespace,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    allowed_turn_ids: &HashSet<String>,
    sample_in_flight_turn_ids: F,
) -> bool
where
    F: FnOnce() -> HashSet<String>,
{
    if allowed_turn_ids.is_empty() || ns.is_receive_halted() {
        return false;
    }
    let roost_id = session_roost_id(workspace_id, session_id);
    let roost = ns.roost(roost_id.clone());
    let roost_room = RoomKey::new(RoomKind::RoostStream, roost_id);
    if push_and_confirm_rooms_5point(ns, workspace_id, &[roost_room]).await
        != RoomPushConfirm::Confirmed
    {
        return false;
    }
    matches!(
        clear_room_unconfirmed_uploads_matching(
            &roost,
            allowed_turn_ids,
            sample_in_flight_turn_ids,
        )
        .await,
        Ok(cleared) if cleared > 0
    )
}

/// Outcome of draining `lody_mc_supp_v1` `supp:` and `disp:` records on a healthy online refresh.
#[derive(Debug, Default)]
pub(crate) struct DrainRoostRecoveryOutcome {
    pub cleared_suppressed: bool,
    pub published_meta: bool,
    pub has_remaining_dispatches: bool,
    pub remote_recovered_to_ready: bool,
    pub cleared_turn_ids: Vec<String>,
}

pub(crate) enum PendingDispatchMetaAction {
    Done,
    NeedsMetaUpload,
    RetryLater,
    SkipWithoutRetry,
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn publish_pending_dispatch_meta_cas_with_client(
    ns: &Namespace,
    repo_client: &loro_repo_client::RepoClient,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    disp: &PendingRoostDispatchRecord,
    now_ms: u64,
    encrypted: bool,
    local_owner_hex: Option<&str>,
) -> PendingDispatchMetaAction {
    let roost_id = session_roost_id(workspace_id, session_id);
    let roost = ns.roost(roost_id.clone());
    let roost_room = RoomKey::new(RoomKind::RoostStream, roost_id);
    let doc_id = session_doc_id(session_id);
    let turn_id = disp.logical_turn_id.as_str();
    let owner_lower = local_owner_hex
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);
    let empty_loaded = HashMap::new();

    if ensure_client_roost_index_caught_up(&roost, encrypted)
        .await
        .is_err()
    {
        return PendingDispatchMetaAction::RetryLater;
    }
    let suppressed = match load_suppressed_turn_ids(&roost).await {
        Ok(set) => set,
        Err(_) => return PendingDispatchMetaAction::RetryLater,
    };
    let recorded_phys = match disp.physical_turn_id.as_deref() {
        Some(tid) if !tid.trim().is_empty() => Some(tid.trim().to_ascii_lowercase()),
        _ => {
            let key_b64 =
                crate::rpc::roost_write::roost_binding_key_b64("message", turn_id, "primary");
            crate::rpc::roost_write::read_recorded_once_turn_id(&roost, &key_b64)
                .await
                .ok()
                .flatten()
                .map(|tid| tid.to_ascii_lowercase())
        }
    };
    // Suppression is temporary. An in-flight retry or failed cleanup can
    // hide the only candidate without retiring it.
    if recorded_phys
        .as_ref()
        .is_some_and(|tid| suppressed.contains(tid))
    {
        return PendingDispatchMetaAction::RetryLater;
    }
    let roost_opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex: owner_lower.clone(),
        suppressed_turn_ids: suppressed,
        authoritative_primary_by_business_id: None,
    };
    let target_set = HashSet::from([turn_id.to_string()]);
    let target_resolved = match resolve_authoritative_primary_turn_ids(
        &roost,
        &target_set,
        &empty_loaded,
        &roost_opts,
    )
    .await
    {
        Ok(r) => r,
        Err(_) => return PendingDispatchMetaAction::RetryLater,
    };
    if target_resolved.eliminated_business_ids.contains(turn_id) {
        return PendingDispatchMetaAction::Done;
    }
    let target_primary_lower =
        recorded_phys.or_else(|| target_resolved.authoritative.get(turn_id).cloned());
    let Some(ref target_tid) = target_primary_lower else {
        return PendingDispatchMetaAction::RetryLater;
    };
    // Another primary has taken over this turn since the dispatch was recorded.
    if target_resolved
        .authoritative
        .get(turn_id)
        .is_some_and(|current| current != target_tid)
    {
        return PendingDispatchMetaAction::Done;
    }
    match roost_turn_is_active_user_turn_raw(&roost, target_tid, turn_id, &roost_opts).await {
        Ok(true) => {}
        Ok(false) => return PendingDispatchMetaAction::Done,
        Err(_) => return PendingDispatchMetaAction::RetryLater,
    }

    let mut pull_state = MonotonicLatestPullState::default();
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let Ok((room_tx_id, meta_rows)) =
            crate::rpc::load_meta_docs_cas_with_client(repo_client, workspace_id, &[&doc_id]).await
        else {
            return PendingDispatchMetaAction::RetryLater;
        };
        if !session_present(&meta_rows, &doc_id) {
            return if is_doc_soft_deleted(&meta_rows, &doc_id) {
                PendingDispatchMetaAction::Done
            } else {
                PendingDispatchMetaAction::RetryLater
            };
        }
        let fields: BTreeMap<String, Value> = doc_fields_from_meta(&meta_rows, &doc_id)
            .into_iter()
            .collect();
        if fields.get("isArchived").and_then(Value::as_bool) == Some(true)
            || fields.get("isDeleted").and_then(Value::as_bool) == Some(true)
        {
            return PendingDispatchMetaAction::Done;
        }
        if meta_fields_mark_turn_retired(&fields, turn_id) {
            return PendingDispatchMetaAction::Done;
        }

        let prev_updated = fields
            .get("messageQueueUpdatedAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let next_updated = if prev_updated > 0 {
            now_ms.max(prev_updated.saturating_add(1))
        } else {
            now_ms
        };
        let cur_activity = fields
            .get("lastUserActivityAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let next_activity = cur_activity.max(now_ms);
        let cur_latest = trimmed_str(fields.get("latestUserMsgId"));

        if cur_latest.as_deref() == Some(turn_id) {
            return PendingDispatchMetaAction::NeedsMetaUpload;
        }

        let decision = match cur_latest {
            None => MonotonicLatestDecision::SetLatest,
            Some(other_biz) => {
                let other_retired = meta_fields_mark_turn_retired(&fields, &other_biz);
                let pull_room = roost_room.clone();
                let eval = evaluate_monotonic_latest_user_msg_for_other_biz(
                    &roost,
                    &other_biz,
                    target_primary_lower.as_deref(),
                    cur_activity,
                    now_ms,
                    true,
                    false,
                    encrypted,
                    owner_lower.as_deref(),
                    &mut pull_state,
                    || async move {
                        let pulled = tokio::time::timeout(
                            Duration::from_millis(SUPP_DRAIN_PUSH_TIMEOUT_MS),
                            ns.sync_rooms(vec![pull_room], Some(DEFAULT_REMOTE_ID), true),
                        )
                        .await;
                        if ns.is_receive_halted() {
                            return Err(PortError::new(
                                PortErrorKind::Forbidden,
                                "e2ee_receive_halted",
                            ));
                        }
                        match pulled {
                            Ok(Ok(report)) if report.blocked_rooms == 0 => Ok(()),
                            Ok(Ok(_)) => Err(PortError::new(
                                PortErrorKind::Forbidden,
                                "roost_room_blocked",
                            )),
                            Ok(Err(err)) if is_streams_http_403_client_err(&err) => {
                                Err(PortError::new(PortErrorKind::Forbidden, "roost_forbidden"))
                            }
                            _ => Err(PortError::new(
                                PortErrorKind::Unavailable,
                                "roost_meta_cas_pull_timeout",
                            )),
                        }
                    },
                )
                .await;
                match eval {
                    Ok(MonotonicLatestDecision::SetLatest) if other_retired => {
                        // Even when `other_biz` is already retired (`lastHandledUserMsgId`), an
                        // older replayed turn (`target_primary_lower < other_tid`) MUST NOT regress
                        // `:meta.latestUserMsgId` back to the older turn; bumping
                        // `messageQueueUpdatedAt` below still wakes the daemon to execute `turn_id`.
                        let other_is_strictly_newer = if let Some(ref target_lower) =
                            target_primary_lower
                            && let Ok(suppressed) =
                                crate::roost_index_client::load_suppressed_turn_ids(&roost).await
                            && let Ok(resolved) =
                                crate::roost_index_client::resolve_authoritative_primary_turn_ids(
                                    &roost,
                                    &HashSet::from([other_biz.clone()]),
                                    &HashMap::new(),
                                    &lody_mobile_projection::RoostProjectionOptions {
                                        encrypted,
                                        local_owner_hex: owner_lower.clone(),
                                        suppressed_turn_ids: suppressed,
                                        authoritative_primary_by_business_id: None,
                                    },
                                )
                                .await
                            && let Some(other_tid) = resolved.authoritative.get(&other_biz)
                        {
                            other_tid.as_str() > target_lower.as_str()
                        } else {
                            false
                        };
                        if other_is_strictly_newer {
                            MonotonicLatestDecision::KeepNewer
                        } else {
                            MonotonicLatestDecision::SetLatest
                        }
                    }
                    Ok(decision) => decision,
                    Err(RoostReadError::ReceiveHalted) => {
                        return PendingDispatchMetaAction::SkipWithoutRetry;
                    }
                    Err(RoostReadError::Port(err)) if err.kind == PortErrorKind::Forbidden => {
                        return PendingDispatchMetaAction::SkipWithoutRetry;
                    }
                    Err(_) if other_retired => MonotonicLatestDecision::SetLatest,
                    Err(_) => return PendingDispatchMetaAction::RetryLater,
                }
            }
        };

        let set_latest = match decision {
            MonotonicLatestDecision::SetLatest => true,
            MonotonicLatestDecision::KeepNewer => {
                // Keep the strictly newer active `latestUserMsgId` intact, but still bump
                // monotonic `messageQueueUpdatedAt` / `lastUserActivityAt` so an idle daemon
                // wakes up, scans `{ws}:sh:{sid}`, and executes this older unexecuted turn.
                false
            }
            MonotonicLatestDecision::UnverifiedMissing => {
                return PendingDispatchMetaAction::RetryLater;
            }
        };

        let Ok(v_updated) = wire_value_from_json(&json!(next_updated)) else {
            return PendingDispatchMetaAction::RetryLater;
        };
        let Ok(v_activity) = wire_value_from_json(&json!(next_activity)) else {
            return PendingDispatchMetaAction::RetryLater;
        };
        let mut ops = vec![
            set_doc_meta_field(&doc_id, "messageQueueUpdatedAt", v_updated),
            set_doc_meta_field(&doc_id, "lastUserActivityAt", v_activity),
        ];
        if set_latest {
            let Ok(v_latest) = wire_value_from_json(&Value::String(turn_id.to_string())) else {
                return PendingDispatchMetaAction::RetryLater;
            };
            ops.push(set_doc_meta_field(&doc_id, "latestUserMsgId", v_latest));
        }
        let pre = WritePrecondition::Cas {
            expected_room_tx_id: room_tx_id,
        };
        match ns.meta().batch(ops, Some(pre)).await {
            Ok(_) => return PendingDispatchMetaAction::NeedsMetaUpload,
            Err(err) if is_precondition_failed(&err) => continue,
            Err(_) => return PendingDispatchMetaAction::RetryLater,
        }
    }
    PendingDispatchMetaAction::RetryLater
}

#[allow(clippy::too_many_arguments)]
async fn publish_pending_dispatch_meta_cas(
    ns: &Namespace,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    catalog_coord: Option<&Arc<WorkspaceCatalogCoordinator>>,
    disp: &PendingRoostDispatchRecord,
    now_ms: u64,
    encrypted: bool,
    local_owner_hex: Option<&str>,
) -> PendingDispatchMetaAction {
    let Some(cat) = catalog_coord else {
        return PendingDispatchMetaAction::SkipWithoutRetry;
    };
    publish_pending_dispatch_meta_cas_with_client(
        ns,
        cat.repo_client(),
        workspace_id,
        session_id,
        disp,
        now_ms,
        encrypted,
        local_owner_hex,
    )
    .await
}

/// Checks whether `{ws}:sh:{sid}` has any retryable (non-403, non-in-flight) durable pending
/// `:meta` dispatch records in `lody_mc_supp_v1` (local SQLite scan only, 0 network I/O).
pub(crate) async fn has_retryable_pending_roost_dispatches(
    ns: &Namespace,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    in_flight_turn_ids: &HashSet<String>,
) -> bool {
    let roost = ns.roost(session_roost_id(workspace_id, session_id));
    let Ok(dispatches) = load_pending_roost_dispatches(&roost).await else {
        return false;
    };
    if dispatches.is_empty() {
        return false;
    }
    let blocked_403: HashSet<String> = load_unconfirmed_uploads(&roost)
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|rec| rec.last_error_403)
        .map(|rec| rec.physical_turn_id.to_ascii_lowercase())
        .collect();
    dispatches.iter().any(|disp| {
        let phys = disp.physical_turn_id.as_deref();
        !phys.is_some_and(|tid| in_flight_turn_ids.contains(tid) || blocked_403.contains(tid))
    })
}

/// Evaluates post-pull `lody_mc_supp_v1` `supp:` / `disp:` drain or retryable-dispatch checks.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn reconcile_post_pull_roost_recovery<F>(
    ns: &Namespace,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    catalog_coord: Option<&Arc<WorkspaceCatalogCoordinator>>,
    allowed_suppressed_turn_ids: &HashSet<String>,
    now_ms: u64,
    encrypted: bool,
    local_owner_hex: Option<&str>,
    pull_once: bool,
    remote: bool,
    read_only_role: bool,
    sealing_held: bool,
    remote_sync_failed: bool,
    sync_had_zero_blocked_rooms: bool,
    sync_phase: &str,
    sample_in_flight_turn_ids: F,
) -> DrainRoostRecoveryOutcome
where
    F: Fn() -> HashSet<String>,
{
    if !pull_once || !remote || read_only_role || sealing_held {
        return DrainRoostRecoveryOutcome::default();
    }
    if !remote_sync_failed && sync_phase == "ready" {
        return try_drain_unconfirmed_and_pending_dispatches(
            ns,
            workspace_id,
            session_id,
            catalog_coord,
            allowed_suppressed_turn_ids,
            now_ms,
            encrypted,
            local_owner_hex,
            sample_in_flight_turn_ids,
        )
        .await;
    }
    if remote_sync_failed && sync_phase == "retrying" {
        // When `pull_only: true` succeeded with 0 blocked rooms, `sync_phase == "retrying"` may
        // be solely due to a prior failed push leaving `ws_status.health == Retrying` (which
        // `pull_only: true` never clears!). Attempt an active bounded push drain once so recovery
        // converges immediately as soon as transient 503 clears.
        let can_attempt_outbox_drain = if sync_had_zero_blocked_rooms {
            ns.remote_status(Some(DEFAULT_REMOTE_ID))
                .await
                .ok()
                .and_then(|statuses| {
                    find_workspace_remote_status(workspace_id, &statuses)
                        .map(|st| !st.paused && st.health == RemoteHealthState::Retrying)
                })
                .unwrap_or(false)
        } else {
            false
        };
        if can_attempt_outbox_drain {
            let mut outcome = try_drain_unconfirmed_and_pending_dispatches(
                ns,
                workspace_id,
                session_id,
                catalog_coord,
                allowed_suppressed_turn_ids,
                now_ms,
                encrypted,
                local_owner_hex,
                sample_in_flight_turn_ids,
            )
            .await;
            if !outcome.has_remaining_dispatches
                && let Ok(statuses) = ns.remote_status(Some(DEFAULT_REMOTE_ID)).await
                && let Some(ws_status) = find_workspace_remote_status(workspace_id, &statuses)
                && remote_status_prevents_ready(ws_status).is_none()
            {
                outcome.remote_recovered_to_ready = true;
            }
            return outcome;
        }
        let in_flight = sample_in_flight_turn_ids();
        let has_remaining_dispatches =
            has_retryable_pending_roost_dispatches(ns, workspace_id, session_id, &in_flight).await;
        return DrainRoostRecoveryOutcome {
            has_remaining_dispatches,
            ..DrainRoostRecoveryOutcome::default()
        };
    }
    DrainRoostRecoveryOutcome::default()
}

/// Drains unconfirmed Roost uploads (`supp:`) AND durable pending `manageMessageQueue(send)` `:meta`
/// before publishing monotonic `:meta.latestUserMsgId` and confirming `[:meta]` (`P1-4`).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn try_drain_unconfirmed_and_pending_dispatches<F>(
    ns: &Namespace,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    catalog_coord: Option<&Arc<WorkspaceCatalogCoordinator>>,
    allowed_suppressed_turn_ids: &HashSet<String>,
    now_ms: u64,
    encrypted: bool,
    local_owner_hex: Option<&str>,
    sample_in_flight_turn_ids: F,
) -> DrainRoostRecoveryOutcome
where
    F: Fn() -> HashSet<String>,
{
    let mut outcome = DrainRoostRecoveryOutcome::default();
    if ns.is_receive_halted() {
        return outcome;
    }
    let roost_id = session_roost_id(workspace_id, session_id);
    let roost = ns.roost(roost_id.clone());

    let Ok(pre_unconfirmed) = load_unconfirmed_uploads(&roost).await else {
        outcome.has_remaining_dispatches = true;
        return outcome;
    };
    let blocked_403_phys: HashSet<String> = pre_unconfirmed
        .iter()
        .filter(|rec| rec.last_error_403)
        .map(|rec| rec.physical_turn_id.to_ascii_lowercase())
        .collect();

    if !allowed_suppressed_turn_ids.is_empty() {
        outcome.cleared_suppressed = try_drain_and_clear_unconfirmed_uploads(
            ns,
            workspace_id,
            session_id,
            allowed_suppressed_turn_ids,
            &sample_in_flight_turn_ids,
        )
        .await;
    }

    let Ok(dispatches) = load_pending_roost_dispatches(&roost).await else {
        return outcome;
    };
    if dispatches.is_empty() {
        return outcome;
    }

    let in_flight = sample_in_flight_turn_ids();
    let eligible: Vec<PendingRoostDispatchRecord> = dispatches
        .into_iter()
        .filter(|disp| {
            let phys = disp.physical_turn_id.as_deref();
            !phys.is_some_and(|tid| in_flight.contains(tid) || blocked_403_phys.contains(tid))
        })
        .collect();
    if eligible.is_empty() {
        return outcome;
    }

    // Check before changing queue ownership, as well as immediately before sync.
    match roost_supersessions_sealed(&roost).await {
        Ok(true) => {}
        Ok(_) => return outcome,
        Err(_) => {
            outcome.has_remaining_dispatches = true;
            return outcome;
        }
    }
    // Complete any deferred `mq` item removal (and post-removal `burn:` cleanup) BEFORE pushing
    // `[roost, doc]` and BEFORE publishing `:meta.latestUserMsgId` (`P1-4`).
    let doc = session_doc(ns, session_id);
    let mut ready_dispatches: Vec<PendingRoostDispatchRecord> = Vec::with_capacity(eligible.len());
    for disp in eligible {
        if let Some(ref mq_id) = disp.mq_item_id {
            match remove_mq_item_doc_cas(&doc, ReadMode::LocalOnly, mq_id, true).await {
                Ok(_) => {
                    if let Some(ref burn_key) = disp.burned_mq_key
                        && take_burned_primary(&roost, burn_key).await.is_err()
                    {
                        outcome.has_remaining_dispatches = true;
                        continue;
                    }
                }
                Err(err) if err.kind == PortErrorKind::Forbidden => continue,
                Err(_) => {
                    outcome.has_remaining_dispatches = true;
                    continue;
                }
            }
        } else if let Some(ref burn_key) = disp.burned_mq_key
            && take_burned_primary(&roost, burn_key).await.is_err()
        {
            outcome.has_remaining_dispatches = true;
            continue;
        }
        ready_dispatches.push(disp);
    }
    if ready_dispatches.is_empty() {
        return outcome;
    }

    let pre_meta_rooms = [
        RoomKey::new(RoomKind::RoostStream, roost_id),
        RoomKey::doc(session_doc_id(session_id)),
    ];
    match push_and_confirm_rooms_5point(ns, workspace_id, &pre_meta_rooms).await {
        RoomPushConfirm::Confirmed => {}
        RoomPushConfirm::BlockedOrRefused => return outcome,
        RoomPushConfirm::Retryable => {
            outcome.has_remaining_dispatches = true;
            return outcome;
        }
    }

    let eligible_phys: HashSet<String> = ready_dispatches
        .iter()
        .filter_map(|d| d.physical_turn_id.as_ref().map(|s| s.to_ascii_lowercase()))
        .collect();
    if !eligible_phys.is_empty()
        && matches!(
            clear_room_unconfirmed_uploads_matching(
                &roost,
                &eligible_phys,
                &sample_in_flight_turn_ids,
            )
            .await,
            Ok(cleared) if cleared > 0
        )
    {
        outcome.cleared_suppressed = true;
    }

    // Pull `:meta` once so monotonic CAS sees the latest remote `latestUserMsgId` / retirement state.
    let meta_pull = tokio::time::timeout(
        Duration::from_millis(SUPP_DRAIN_PUSH_TIMEOUT_MS),
        ns.sync_rooms(vec![RoomKey::meta()], Some(DEFAULT_REMOTE_ID), true),
    )
    .await;
    if ns.is_receive_halted() {
        return outcome;
    }
    match meta_pull {
        Ok(Ok(report)) if report.blocked_rooms == 0 => {}
        Ok(Ok(_)) => return outcome,
        Ok(Err(err)) if is_streams_http_403_client_err(&err) => return outcome,
        _ => {
            outcome.has_remaining_dispatches = true;
            return outcome;
        }
    }

    let mut needs_meta_upload: Vec<String> = Vec::new();
    for disp in &ready_dispatches {
        match publish_pending_dispatch_meta_cas(
            ns,
            workspace_id,
            session_id,
            catalog_coord,
            disp,
            now_ms,
            encrypted,
            local_owner_hex,
        )
        .await
        {
            PendingDispatchMetaAction::Done => {
                if remove_pending_roost_dispatch(&roost, &disp.logical_turn_id)
                    .await
                    .is_ok()
                {
                    outcome.cleared_turn_ids.push(disp.logical_turn_id.clone());
                } else {
                    outcome.has_remaining_dispatches = true;
                }
            }
            PendingDispatchMetaAction::NeedsMetaUpload => {
                needs_meta_upload.push(disp.logical_turn_id.clone());
            }
            PendingDispatchMetaAction::RetryLater => {
                outcome.has_remaining_dispatches = true;
            }
            PendingDispatchMetaAction::SkipWithoutRetry => {}
        }
    }

    if !needs_meta_upload.is_empty() {
        match push_and_confirm_rooms_5point(ns, workspace_id, &[RoomKey::meta()]).await {
            RoomPushConfirm::Confirmed => {
                outcome.published_meta = true;
                for tid in needs_meta_upload {
                    if remove_pending_roost_dispatch(&roost, &tid).await.is_ok() {
                        outcome.cleared_turn_ids.push(tid);
                    } else {
                        outcome.has_remaining_dispatches = true;
                    }
                }
            }
            RoomPushConfirm::BlockedOrRefused => {}
            RoomPushConfirm::Retryable => {
                outcome.has_remaining_dispatches = true;
            }
        }
    }
    outcome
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

/// Backfills off-window `last_known_user_mcp_server_ids` when >40 non-user tail turns push
/// the latest user turn out of the loaded window (`REQ-CONS-08`).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn resolve_fallback_user_mcp_ids(
    ns: &Namespace,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    latest_roost: &[RawRoostTurn],
    latest_has_more: bool,
    encrypted: bool,
    local_owner_hex: Option<String>,
    suppressed_turn_ids: HashSet<String>,
    authoritative_primary_by_business_id: &HashMap<String, String>,
) -> Result<Option<Option<Vec<String>>>, RoostReadError> {
    let proj_opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex: local_owner_hex.clone(),
        suppressed_turn_ids,
        authoritative_primary_by_business_id: (!authoritative_primary_by_business_id.is_empty())
            .then(|| authoritative_primary_by_business_id.clone()),
    };
    let window_entries = reconstruct_roost_entries_with_options(latest_roost, &proj_opts);
    if window_entries
        .iter()
        .any(|e| e.get("role").and_then(Value::as_str) == Some("user"))
    {
        return Ok(Some(None));
    }
    if !latest_has_more {
        return Ok(None);
    }
    match find_latest_roost_user_turn(
        ns,
        workspace_id,
        session_id,
        RoostReadSync::LocalOnly,
        encrypted,
        local_owner_hex,
    )
    .await
    {
        Ok(Some(user_entry)) => Ok(Some(Some(extract_mcp_server_ids_from_entry(&user_entry)))),
        Ok(None) => Ok(Some(None)),
        Err(RoostReadError::ReceiveHalted) => Err(RoostReadError::ReceiveHalted),
        Err(RoostReadError::Port(_)) => Ok(None),
    }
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

pub(crate) const OBS_RETRY_BASE_MS: u64 = 100;
pub(crate) const OBS_RETRY_MAX_MS: u64 = 5_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ObsReadyOutcome {
    Ready,
    Retry,
    Stop,
}

pub(crate) fn is_conn_closed(conn_rx: Option<&watch::Receiver<ConnectionState>>) -> bool {
    conn_rx.is_some_and(|rx| *rx.borrow() == ConnectionState::Closed)
}

/// Waits for an [`Observation`] to settle its initial readiness, stopping immediately on
/// cancellation or `ConnectionState::Closed` / `ClientError::Closed` and requesting retry on
/// recoverable storage/protocol/engine errors.
pub(crate) async fn wait_obs_ready<T>(
    obs: &Observation<T>,
    cancel: &CancellationToken,
    mut conn_rx: Option<&mut watch::Receiver<ConnectionState>>,
) -> ObsReadyOutcome {
    if cancel.is_cancelled() || is_conn_closed(conn_rx.as_deref()) {
        return ObsReadyOutcome::Stop;
    }
    let ready_res = match conn_rx.as_mut() {
        Some(rx) => {
            let mut rx_ref = rx.clone();
            tokio::select! {
                biased;
                () = cancel.cancelled() => return ObsReadyOutcome::Stop,
                res = rx_ref.wait_for(|state| *state == ConnectionState::Closed) => {
                    drop(res);
                    return ObsReadyOutcome::Stop;
                }
                res = obs.ready() => res,
            }
        }
        None => {
            tokio::select! {
                biased;
                () = cancel.cancelled() => return ObsReadyOutcome::Stop,
                res = obs.ready() => res,
            }
        }
    };
    match ready_res {
        Ok(()) => ObsReadyOutcome::Ready,
        Err(ClientError::Closed) => ObsReadyOutcome::Stop,
        Err(err) => {
            lody_telemetry::tracing::debug!(
                error = %err,
                "observation failed to establish; scheduling capped backoff retry"
            );
            ObsReadyOutcome::Retry
        }
    }
}

/// Sleeps for capped exponential backoff before resubscribing an [`Observation`].
/// Returns `false` if cancelled or if the underlying [`loro_repo_client::RepoClient`] closed.
pub(crate) async fn wait_obs_retry_backoff(
    cancel: &CancellationToken,
    mut conn_rx: Option<&mut watch::Receiver<ConnectionState>>,
    backoff_ms: &mut u64,
) -> bool {
    if cancel.is_cancelled() || is_conn_closed(conn_rx.as_deref()) {
        return false;
    }
    let delay = Duration::from_millis(*backoff_ms);
    *backoff_ms = backoff_ms.saturating_mul(2).min(OBS_RETRY_MAX_MS);
    match conn_rx.as_mut() {
        Some(rx) => {
            let mut rx_ref = rx.clone();
            tokio::select! {
                biased;
                () = cancel.cancelled() => false,
                res = rx_ref.wait_for(|state| *state == ConnectionState::Closed) => {
                    drop(res);
                    false
                }
                () = tokio::time::sleep(delay) => {
                    !cancel.is_cancelled() && !is_conn_closed(Some(*rx))
                }
            }
        }
        None => {
            tokio::select! {
                biased;
                () = cancel.cancelled() => false,
                () = tokio::time::sleep(delay) => !cancel.is_cancelled(),
            }
        }
    }
}

/// Race-free, spin-free remote-status observer loop (`REQ-SYNC-02`).
///
/// - Resubscribes with bounded exponential backoff on stream error or termination, exiting
///   immediately when `cancel` is triggered or the client closes.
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
    let mut conn_rx = coord.subscribe_connection_state();

    loop {
        if cancel.is_cancelled() || is_conn_closed(conn_rx.as_ref()) {
            return;
        }
        let obs_res = tokio::select! {
            biased;
            () = cancel.cancelled() => return,
            res = ns.subscribe_remote_status(None) => res,
        };
        let mut obs = match obs_res {
            Ok(obs) => {
                resubscribe_backoff_ms = REMOTE_STATUS_RESUBSCRIBE_BASE_MS;
                obs
            }
            Err(ClientError::Closed) => return,
            Err(_) => {
                if !wait_obs_retry_backoff(&cancel, conn_rx.as_mut(), &mut resubscribe_backoff_ms)
                    .await
                {
                    return;
                }
                continue;
            }
        };

        loop {
            let next_statuses = tokio::select! {
                biased;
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
        if !wait_obs_retry_backoff(&cancel, conn_rx.as_mut(), &mut resubscribe_backoff_ms).await {
            return;
        }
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
            SessionRoomPullOutcome::TerminalHttp {
                err: PortError::new(PortErrorKind::Forbidden, reason),
                sync_state,
            }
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
                                    let sync_state = RoostHistorySyncState {
                                        source: "streams".to_string(),
                                        phase: "refused".to_string(),
                                        http_status: Some(
                                            if err.kind == PortErrorKind::Unauthorized {
                                                401
                                            } else {
                                                403
                                            },
                                        ),
                                        write_blocked: Some(true),
                                    };
                                    return SessionRoomPullOutcome::TerminalHttp {
                                        err,
                                        sync_state,
                                    };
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
            if ns.is_receive_halted() {
                return SessionRoomPullOutcome::ReceiveHalted;
            }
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
                let sync_state = RoostHistorySyncState {
                    source: "streams".to_string(),
                    phase: "refused".to_string(),
                    http_status: Some(if err.kind == PortErrorKind::Unauthorized {
                        401
                    } else {
                        403
                    }),
                    write_blocked: Some(true),
                };
                return SessionRoomPullOutcome::TerminalHttp { err, sync_state };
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

/// Shared coordinator registry for S2 session sync, projection, and live streaming.
pub(crate) struct SessionSyncHub {
    clock: Arc<dyn ClockPort>,
    event_bus: Arc<ClientEventBus>,
    e2ee_engine: Arc<dyn ClientE2eeEngine>,
    role_policies: Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceRolePolicy>>>,
    default_role_policy: Arc<RwLock<WorkspaceRolePolicy>>,
    runtime_gen: Arc<Mutex<u64>>,
    conn_state: Option<watch::Receiver<ConnectionState>>,
    workspaces: Mutex<BTreeMap<WorkspaceId, Arc<WorkspaceSessionCoordinator>>>,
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
            conn_state: None,
            workspaces: Mutex::new(BTreeMap::new()),
        }
    }

    pub(crate) fn with_connection_state(
        mut self,
        conn_state: watch::Receiver<ConnectionState>,
    ) -> Self {
        self.conn_state = Some(conn_state);
        self
    }

    pub(crate) fn set_generation(&self, generation: u64) {
        *self.runtime_gen.lock() = generation.max(1);
    }

    pub(crate) fn ensure_workspace(
        &self,
        workspace_id: &WorkspaceId,
        ns: Namespace,
        catalog_coord: Option<Arc<WorkspaceCatalogCoordinator>>,
        remote_configured: bool,
    ) -> Arc<WorkspaceSessionCoordinator> {
        let mut guard = self.workspaces.lock();
        if let Some(existing) = guard.get(workspace_id).cloned() {
            drop(guard);
            if let Some(ref cat) = catalog_coord {
                cat.set_session_coordinator(Arc::downgrade(&existing));
            }
            existing.replace_namespace(ns, catalog_coord, remote_configured);
            return existing;
        }
        let cat_for_bind = catalog_coord.clone();
        let coord = WorkspaceSessionCoordinator::new(
            workspace_id.clone(),
            ns,
            Arc::clone(&self.clock),
            Arc::clone(&self.event_bus),
            Arc::clone(&self.e2ee_engine),
            Arc::clone(&self.role_policies),
            Arc::clone(&self.default_role_policy),
            Arc::clone(&self.runtime_gen),
            catalog_coord,
            remote_configured,
        );
        if let Some(ref conn_state) = self.conn_state {
            coord.set_connection_state(conn_state.clone());
        }
        if let Some(cat) = cat_for_bind {
            cat.set_session_coordinator(Arc::downgrade(&coord));
        }
        guard.insert(workspace_id.clone(), Arc::clone(&coord));
        coord
    }

    pub(crate) fn get_workspace(
        &self,
        workspace_id: &WorkspaceId,
    ) -> Option<Arc<WorkspaceSessionCoordinator>> {
        self.workspaces.lock().get(workspace_id).cloned()
    }

    pub(crate) fn is_workspace_receive_halted(&self, workspace_id: &WorkspaceId) -> bool {
        self.get_workspace(workspace_id)
            .is_some_and(|coord| coord.is_workspace_receive_halted())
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

    pub(crate) fn reconnect_all(&self) {
        let coords: Vec<Arc<WorkspaceSessionCoordinator>> =
            self.workspaces.lock().values().cloned().collect();
        for coord in coords {
            coord.reconnect_workspace();
        }
    }

    pub(crate) fn detach_workspace(&self, workspace_id: &WorkspaceId) {
        let removed = self.workspaces.lock().remove(workspace_id);
        if let Some(coord) = removed {
            coord.abort_all();
        }
    }

    pub(crate) fn stop_all(&self) {
        let removed = std::mem::take(&mut *self.workspaces.lock());
        for (_ws, coord) in removed {
            coord.abort_all();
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
    pub(crate) session_halt_gen: Option<u64>,
    pub(crate) session_halted: bool,
    pub(crate) session_halt_source: Option<HaltSource>,
    pub(crate) session_reason: Option<String>,
}

impl HaltGateSnapshot {
    pub(crate) fn is_halted(&self) -> bool {
        self.ws_halt.is_some() || self.session_halted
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
            && self.effective_source() == Some(HaltSource::ReceiveHalted)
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
            || (self.effective_source() == Some(HaltSource::ReceiveHalted)
                && !sync_had_zero_blocked_rooms)
            || (self.effective_source() != Some(HaltSource::ReceiveHalted)
                && matches!(latest_e2ee_state, Some(E2eeStateV2::AwaitingKeys { .. })))
        {
            Some(self.halt_reason("e2ee_workspace_locked"))
        } else {
            None
        }
    }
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
        .map(Vec::as_slice)
        .unwrap_or_default();
    if roost_turns.is_empty() {
        return lody_mobile_projection::session_is_working(loro_history, mq);
    }
    let roost_entries =
        lody_mobile_projection::roost_history::reconstruct_roost_entries_with_options(
            roost_turns,
            roost_options,
        );
    let merged = lody_mobile_projection::roost_history::merge_loro_and_roost_entries(
        loro_history,
        &roost_entries,
    );
    lody_mobile_projection::session_is_working(&merged, mq)
}
