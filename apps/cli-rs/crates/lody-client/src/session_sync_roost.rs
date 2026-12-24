//! Multi-page visible Roost history windowing and `blocked_rooms` 3-way classification
//! for `WorkspaceSessionCoordinator`.

use std::collections::{HashMap, HashSet};

use lody_mobile_projection::RoostHistorySyncState;
use lody_mobile_projection::roost_history::{
    RawRoostTurn, RoostProjectionOptions, RoostTurnClassification,
    classify_raw_roost_turn_with_options,
};
use lody_ports::{PortError, PortErrorKind, SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::{
    BlockedDirection, BlockedRoomStatus, ProtectFailureKind, RemoteHealthState, RemoteStatus,
    RepoError, RoomKey, RoomKind, RoostQuery, WireValue,
};
use loro_repo_client::{ClientError, Namespace, ReadMode};
use serde_json::Value;

use crate::e2ee::E2eeStateV2;
use crate::error::map_client_err;
use crate::rooms::{DEFAULT_REMOTE_ID, json_from_wire_value, session_doc_id, session_roost_id};
use crate::roost_index_client::{
    ensure_client_roost_index_caught_up, load_suppressed_turn_ids,
    read_perm_turn_ids_for_assistants, read_state_turn_ids_for_primaries,
    resolve_authoritative_primary_turn_ids,
};

/// Upper bound on raw `RoostQuery::Headers` pages fetched per visible page request so
/// streams dominated by auxiliary turns cannot loop unboundedly.
pub(crate) const MAX_ROOST_RAW_PAGES: usize = 32;

/// Bounded wait budget for a one-shot E2EE key catchup triggered by a transient
/// missing-key `blocked_rooms` report.
pub(crate) const ROOST_E2EE_CATCHUP_TIMEOUT_MS: u64 = 5_000;

/// Result of a multi-page visible Roost window read.
#[derive(Debug, Clone)]
pub(crate) struct RoostVisiblePage {
    /// Relevant raw turns (primaries + states + permission responses + supersessions),
    /// ordered oldest-to-newest for [`lody_mobile_projection::reconstruct_roost_entries_with_options`].
    pub turns: Vec<RawRoostTurn>,
    /// Whether older unconsumed turns exist before `oldest_cursor`.
    pub has_more: bool,
    /// Oldest raw `turn_id` consumed in this window (next `before` cursor for `load_older_session`).
    pub oldest_cursor: Option<String>,
    /// Whether the underlying Roost stream returned any raw headers at all.
    pub non_empty: bool,
    /// Physical Roost turn IDs suppressed via `lody_mc_supp_v1`.
    pub suppressed_turn_ids: HashSet<String>,
    /// Full-stream authoritative `business_id -> primary_turn_id` map resolved via
    /// `lody_mc_biz_v1` to prevent cross-page duplicate `businessId` hijacks (`REQ-E2EE-22`).
    pub authoritative_primary_by_business_id: HashMap<String, String>,
}

/// Classification of a `sync_rooms` `blocked_rooms > 0` outcome for one session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum RoostBlockedSyncDecision {
    /// Terminal refusal (`e2ee_upgrade_required`, `e2ee_device_revoked`, `e2ee_workspace_locked`,
    /// confirmed writer `workspace_read_only`, `InvalidFrame`, or unknown fail-closed block).
    Terminal {
        reason: String,
        sync_state: RoostHistorySyncState,
    },
    /// Transient auth, key-catchup, epoch-hold, paused remote, or transport-retrying block.
    /// Keeps cached local `roost_turns` readable and projects `historySync.phase = "retrying"`.
    TransientRetrying {
        reason: String,
        should_refresh_e2ee: bool,
        sync_state: RoostHistorySyncState,
    },
    /// Read-only role (`Guest`) hit write-side `Seal + Unauthorized` or `WriteDenied`, while
    /// inbound read/open succeeded (`REQ-SYNC-06`). Read paths stay online/readable with
    /// `write_blocked: Some(true)`; write upload confirmation MUST map this to `WriteBlocked(403)`.
    ReadAllowedWriteBlocked {
        reason: String,
        sync_state: RoostHistorySyncState,
    },
    /// Only unrelated rooms in the workspace were reported in `blocked_rooms`; this session's
    /// rooms are unaffected (cross-session failure containment).
    UnrelatedRoomsOnly,
}

/// Maximum raw `Headers` / `Turns` batch size accepted by `loro-repo-engine` (`roost_ops.rs`).
pub(crate) const MAX_ROOST_RAW_BATCH: usize = 256;

/// Preserves `RepoError::ReceiveHalted` distinctly from ordinary transport/port errors so
/// `PullOnce` reads never silently downgrade a halted workspace into `LocalOnly` fallback.
#[derive(Debug)]
pub(crate) enum RoostReadError {
    ReceiveHalted,
    Port(PortError),
}

impl From<PortError> for RoostReadError {
    fn from(err: PortError) -> Self {
        Self::Port(err)
    }
}

/// Coarse remote health classification for one session used to edge-trigger recovery
/// from `"retrying"` without looping on normal `Current -> CatchingUp -> Current` syncs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RemoteSessionHealth {
    Healthy,
    InProgress,
    Degraded,
}

/// Classifies remote health for `(workspace_id, session_id)` from a `RemoteStatus` snapshot.
pub(crate) fn classify_remote_session_health(
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    statuses: &[RemoteStatus],
) -> RemoteSessionHealth {
    let Some(status) = statuses
        .iter()
        .find(|s| s.namespace == workspace_id.0 && s.remote_id == DEFAULT_REMOTE_ID)
        .or_else(|| statuses.iter().find(|s| s.namespace == workspace_id.0))
    else {
        return RemoteSessionHealth::InProgress;
    };
    let roost_room = RoomKey::new(
        RoomKind::RoostStream,
        session_roost_id(workspace_id, session_id),
    );
    let doc_room = RoomKey::doc(session_doc_id(session_id));
    let session_blocked = status
        .blocked_rooms
        .iter()
        .any(|b| b.room == roost_room || b.room == doc_room);
    if session_blocked
        || status.paused
        || matches!(
            status.health,
            RemoteHealthState::Paused
                | RemoteHealthState::AuthRequired
                | RemoteHealthState::WriteDenied
                | RemoteHealthState::Retrying
        )
        || (status.health == RemoteHealthState::ProtectionBlocked
            && status.blocked_rooms.is_empty())
    {
        return RemoteSessionHealth::Degraded;
    }
    match status.health {
        RemoteHealthState::Current | RemoteHealthState::Idle => RemoteSessionHealth::Healthy,
        RemoteHealthState::ProtectionBlocked => RemoteSessionHealth::Healthy,
        RemoteHealthState::CatchingUp => RemoteSessionHealth::InProgress,
        RemoteHealthState::Paused
        | RemoteHealthState::AuthRequired
        | RemoteHealthState::WriteDenied
        | RemoteHealthState::Retrying => RemoteSessionHealth::Degraded,
    }
}

/// Collects sealed, body-verified supersession targets and already-loaded primary business IDs
/// from an existing set of raw turns so backward paging neither counts superseded primaries nor
/// double-counts cross-page duplicate business IDs.
pub(crate) fn collect_roost_paging_seeds(
    turns: &[RawRoostTurn],
    encrypted: bool,
) -> (HashSet<String>, HashSet<String>) {
    let opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex: None,
        ..Default::default()
    };
    let mut superseded = HashSet::new();
    let mut business_ids = HashSet::new();
    for turn in turns {
        match classify_raw_roost_turn_with_options(turn, &opts) {
            RoostTurnClassification::Supersession { supersedes } => {
                superseded.extend(supersedes);
            }
            RoostTurnClassification::Primary {
                business_id: Some(biz),
            } => {
                business_ids.insert(biz);
            }
            _ => {}
        }
    }
    (superseded, business_ids)
}

/// Returns `true` when E2EE custody currently withholds write sealing (Red Line 2).
pub(crate) fn e2ee_sealing_is_held(e2ee_state: Option<&E2eeStateV2>) -> bool {
    matches!(
        e2ee_state,
        Some(
            E2eeStateV2::SealingHeld { .. }
                | E2eeStateV2::Unlocked {
                    can_seal_writes: false,
                    ..
                }
        )
    )
}

/// Returns a healthy `RoostHistorySyncState` (`ready` when synced, `syncing` otherwise).
pub(crate) fn healthy_roost_sync_state(synced: bool, write_blocked: bool) -> RoostHistorySyncState {
    RoostHistorySyncState {
        source: "streams".to_string(),
        phase: if synced {
            "ready".to_string()
        } else {
            "syncing".to_string()
        },
        http_status: None,
        write_blocked: write_blocked.then_some(true),
    }
}

/// Returns a transient retrying `RoostHistorySyncState`.
pub(crate) fn retrying_roost_sync_state(
    write_blocked: bool,
    http_status: Option<u16>,
) -> RoostHistorySyncState {
    RoostHistorySyncState {
        source: "streams".to_string(),
        phase: "retrying".to_string(),
        http_status,
        write_blocked: write_blocked.then_some(true),
    }
}

/// Maps terminal E2EE workspace custody states (`UpgradeRequired`, `PendingWipe`/`Wiped`,
/// `Locked`/`AwaitingApproval`/`LocalDataIncompatible`) to `(reason, sync_state, purge_cache)`.
pub(crate) fn terminal_e2ee_sync_state(
    e2ee_state: Option<&E2eeStateV2>,
) -> Option<(String, RoostHistorySyncState, bool)> {
    match e2ee_state? {
        E2eeStateV2::UpgradeRequired { .. } => Some((
            "e2ee_upgrade_required".to_string(),
            RoostHistorySyncState {
                source: "streams".to_string(),
                phase: "refused".to_string(),
                http_status: None,
                write_blocked: Some(true),
            },
            false,
        )),
        E2eeStateV2::PendingWipe { .. } | E2eeStateV2::Wiped { .. } => Some((
            "e2ee_device_revoked".to_string(),
            RoostHistorySyncState {
                source: "streams".to_string(),
                phase: "refused".to_string(),
                http_status: Some(403),
                write_blocked: Some(true),
            },
            true,
        )),
        E2eeStateV2::Locked { .. }
        | E2eeStateV2::AwaitingApproval { .. }
        | E2eeStateV2::LocalDataIncompatible { .. } => Some((
            "e2ee_workspace_locked".to_string(),
            RoostHistorySyncState {
                source: "streams".to_string(),
                phase: "refused".to_string(),
                http_status: None,
                write_blocked: Some(true),
            },
            true,
        )),
        E2eeStateV2::Plaintext { .. }
        | E2eeStateV2::Unlocked { .. }
        | E2eeStateV2::AwaitingKeys { .. }
        | E2eeStateV2::SealingHeld { .. } => None,
    }
}

fn is_transient_seal_hold_message(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("sealing_held")
        || lower.contains("sealing held")
        || lower.contains("sealing is held")
        || lower.contains("not admitted")
        || lower.contains("write_grace")
        || lower.contains("write grace")
        || lower.contains("awaiting_keys")
        || lower.contains("awaiting keys")
        || lower.contains("epoch")
}

fn is_upgrade_required_message(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("upgrade_required")
        || lower.contains("upgrade required")
        || lower.contains("unsupported version")
}

fn classify_single_blocked_room(
    blocked: &BlockedRoomStatus,
    e2ee_state: Option<&E2eeStateV2>,
    read_only_role: bool,
    allow_unauthorized_refresh: bool,
) -> RoostBlockedSyncDecision {
    let sealing_held = e2ee_sealing_is_held(e2ee_state);
    match blocked.kind {
        ProtectFailureKind::UnknownKey | ProtectFailureKind::MissingProvider => {
            let reason = if blocked.message.trim().is_empty() {
                "e2ee_key_pending".to_string()
            } else {
                format!("e2ee_key_pending: {}", blocked.message.trim())
            };
            RoostBlockedSyncDecision::TransientRetrying {
                reason,
                should_refresh_e2ee: true,
                sync_state: RoostHistorySyncState {
                    source: "streams".to_string(),
                    phase: "retrying".to_string(),
                    http_status: None,
                    write_blocked: if read_only_role
                        || sealing_held
                        || blocked.direction == BlockedDirection::Seal
                    {
                        Some(true)
                    } else {
                        None
                    },
                },
            }
        }
        ProtectFailureKind::Unauthorized => match blocked.direction {
            BlockedDirection::Seal => {
                if read_only_role {
                    RoostBlockedSyncDecision::ReadAllowedWriteBlocked {
                        reason: "workspace_read_only".to_string(),
                        sync_state: RoostHistorySyncState {
                            source: "streams".to_string(),
                            phase: "ready".to_string(),
                            http_status: None,
                            write_blocked: Some(true),
                        },
                    }
                } else if sealing_held
                    || matches!(e2ee_state, Some(E2eeStateV2::AwaitingKeys { .. }))
                    || is_transient_seal_hold_message(&blocked.message)
                    || allow_unauthorized_refresh
                {
                    let reason = if blocked.message.trim().is_empty() {
                        "sealing_held".to_string()
                    } else {
                        blocked.message.trim().to_string()
                    };
                    RoostBlockedSyncDecision::TransientRetrying {
                        reason,
                        should_refresh_e2ee: allow_unauthorized_refresh,
                        sync_state: RoostHistorySyncState {
                            source: "streams".to_string(),
                            phase: "retrying".to_string(),
                            http_status: None,
                            write_blocked: Some(true),
                        },
                    }
                } else {
                    RoostBlockedSyncDecision::Terminal {
                        reason: if blocked.message.trim().is_empty() {
                            "session room seal unauthorized".to_string()
                        } else {
                            blocked.message.trim().to_string()
                        },
                        sync_state: RoostHistorySyncState {
                            source: "streams".to_string(),
                            phase: "refused".to_string(),
                            http_status: Some(403),
                            write_blocked: Some(true),
                        },
                    }
                }
            }
            BlockedDirection::Open => RoostBlockedSyncDecision::TransientRetrying {
                reason: if blocked.message.trim().is_empty() {
                    "e2ee_ledger_refresh_pending".to_string()
                } else {
                    blocked.message.trim().to_string()
                },
                should_refresh_e2ee: allow_unauthorized_refresh,
                sync_state: retrying_roost_sync_state(read_only_role || sealing_held, None),
            },
        },
        ProtectFailureKind::InvalidFrame => {
            let reason = if is_upgrade_required_message(&blocked.message) {
                "e2ee_upgrade_required".to_string()
            } else if blocked.message.trim().is_empty() {
                "session room sync blocked: invalid frame".to_string()
            } else {
                format!("session room sync blocked: {}", blocked.message.trim())
            };
            RoostBlockedSyncDecision::Terminal {
                reason,
                sync_state: RoostHistorySyncState {
                    source: "streams".to_string(),
                    phase: "refused".to_string(),
                    http_status: None,
                    write_blocked: Some(true),
                },
            }
        }
    }
}

/// Classifies a `sync_rooms` `blocked_rooms > 0` outcome for an arbitrary set of `target_rooms`
/// using `RemoteStatus` and E2EE state.
#[allow(clippy::too_many_arguments)]
pub(crate) fn classify_blocked_sync_decision_for_rooms(
    workspace_id: &WorkspaceId,
    target_rooms: &[RoomKey],
    statuses: &[RemoteStatus],
    e2ee_state: Option<&E2eeStateV2>,
    read_only_role: bool,
    blocked_rooms: usize,
    allow_unauthorized_refresh: bool,
) -> RoostBlockedSyncDecision {
    if let Some((reason, sync_state, _purge)) = terminal_e2ee_sync_state(e2ee_state) {
        return RoostBlockedSyncDecision::Terminal { reason, sync_state };
    }

    let sealing_held = e2ee_sealing_is_held(e2ee_state);
    let write_blocked = read_only_role || sealing_held;

    let status = statuses
        .iter()
        .find(|s| s.namespace == workspace_id.0 && s.remote_id == DEFAULT_REMOTE_ID)
        .or_else(|| statuses.iter().find(|s| s.namespace == workspace_id.0));

    if let Some(remote_status) = status {
        let matching_rooms: Vec<&BlockedRoomStatus> = remote_status
            .blocked_rooms
            .iter()
            .filter(|b| target_rooms.contains(&b.room))
            .collect();

        let mut merged_transient: Option<(String, bool, RoostHistorySyncState)> = None;
        let mut first_read_only_write_blocked: Option<RoostBlockedSyncDecision> = None;
        for room_status in &matching_rooms {
            match classify_single_blocked_room(
                room_status,
                e2ee_state,
                read_only_role,
                allow_unauthorized_refresh,
            ) {
                terminal @ RoostBlockedSyncDecision::Terminal { .. } => return terminal,
                RoostBlockedSyncDecision::TransientRetrying {
                    reason,
                    should_refresh_e2ee,
                    sync_state,
                } => match &mut merged_transient {
                    None => {
                        merged_transient = Some((reason, should_refresh_e2ee, sync_state));
                    }
                    Some((_, cur_refresh, cur_sync)) => {
                        *cur_refresh |= should_refresh_e2ee;
                        if sync_state.write_blocked == Some(true) {
                            cur_sync.write_blocked = Some(true);
                        }
                        if cur_sync.http_status.is_none() {
                            cur_sync.http_status = sync_state.http_status;
                        }
                    }
                },
                read_only @ RoostBlockedSyncDecision::ReadAllowedWriteBlocked { .. } => {
                    if first_read_only_write_blocked.is_none() {
                        first_read_only_write_blocked = Some(read_only);
                    }
                }
                RoostBlockedSyncDecision::UnrelatedRoomsOnly => {}
            }
        }
        if let Some((reason, should_refresh_e2ee, mut sync_state)) = merged_transient {
            if first_read_only_write_blocked.is_some() {
                sync_state.write_blocked = Some(true);
            }
            return RoostBlockedSyncDecision::TransientRetrying {
                reason,
                should_refresh_e2ee,
                sync_state,
            };
        }

        // Workspace-wide Paused, AuthRequired (401), and Retrying MUST take precedence over
        // per-room Guest `ReadAllowedWriteBlocked` (`REQ-SYNC-06`), preserving `write_blocked`.
        let effective_write_blocked = write_blocked || first_read_only_write_blocked.is_some();
        if remote_status.paused || remote_status.health == RemoteHealthState::Paused {
            return RoostBlockedSyncDecision::TransientRetrying {
                reason: remote_status
                    .last_error
                    .clone()
                    .unwrap_or_else(|| "sync_paused".to_string()),
                should_refresh_e2ee: false,
                sync_state: retrying_roost_sync_state(effective_write_blocked, None),
            };
        }
        if remote_status.health == RemoteHealthState::AuthRequired {
            return RoostBlockedSyncDecision::TransientRetrying {
                reason: remote_status
                    .last_error
                    .clone()
                    .unwrap_or_else(|| "auth_required".to_string()),
                should_refresh_e2ee: false,
                sync_state: retrying_roost_sync_state(effective_write_blocked, Some(401)),
            };
        }
        if remote_status.health == RemoteHealthState::Retrying {
            return RoostBlockedSyncDecision::TransientRetrying {
                reason: remote_status
                    .last_error
                    .clone()
                    .unwrap_or_else(|| "sync_retrying".to_string()),
                should_refresh_e2ee: false,
                sync_state: retrying_roost_sync_state(effective_write_blocked, None),
            };
        }

        if let Some(read_only) = first_read_only_write_blocked {
            return read_only;
        }

        // Per-room status is present and every blocked room belongs to another session.
        // Only treat this as unrelated when remote health itself is NOT a workspace-wide
        // failure (AuthRequired / WriteDenied / Retrying / Paused).
        if !remote_status.blocked_rooms.is_empty()
            && matching_rooms.is_empty()
            && matches!(
                remote_status.health,
                RemoteHealthState::ProtectionBlocked
                    | RemoteHealthState::Current
                    | RemoteHealthState::Idle
                    | RemoteHealthState::CatchingUp
            )
        {
            return RoostBlockedSyncDecision::UnrelatedRoomsOnly;
        }

        match remote_status.health {
            RemoteHealthState::WriteDenied => {
                if read_only_role {
                    return RoostBlockedSyncDecision::ReadAllowedWriteBlocked {
                        reason: "workspace_read_only".to_string(),
                        sync_state: RoostHistorySyncState {
                            source: "streams".to_string(),
                            phase: "ready".to_string(),
                            http_status: None,
                            write_blocked: Some(true),
                        },
                    };
                }
                return RoostBlockedSyncDecision::Terminal {
                    reason: remote_status
                        .last_error
                        .clone()
                        .unwrap_or_else(|| "write_denied".to_string()),
                    sync_state: RoostHistorySyncState {
                        source: "streams".to_string(),
                        phase: "refused".to_string(),
                        http_status: Some(403),
                        write_blocked: Some(true),
                    },
                };
            }
            RemoteHealthState::ProtectionBlocked
                if matches!(
                    e2ee_state,
                    Some(E2eeStateV2::AwaitingKeys { .. } | E2eeStateV2::SealingHeld { .. })
                ) =>
            {
                return RoostBlockedSyncDecision::TransientRetrying {
                    reason: remote_status
                        .last_error
                        .clone()
                        .unwrap_or_else(|| "e2ee_key_pending".to_string()),
                    should_refresh_e2ee: true,
                    sync_state: retrying_roost_sync_state(effective_write_blocked, None),
                };
            }
            _ => {}
        }
    }

    RoostBlockedSyncDecision::Terminal {
        reason: format!("session room sync blocked ({blocked_rooms} blocked rooms)"),
        sync_state: RoostHistorySyncState {
            source: "streams".to_string(),
            phase: "refused".to_string(),
            http_status: Some(403),
            write_blocked: Some(true),
        },
    }
}

/// Classifies a `sync_rooms` `blocked_rooms > 0` outcome using `RemoteStatus` and E2EE state.
///
/// Precedence:
/// 1. Terminal E2EE custody states (`e2ee_upgrade_required` > `e2ee_device_revoked` > `e2ee_workspace_locked`).
/// 2. Matching `BlockedRoomStatus` entries for this session's rooms (`roost_room`, `doc_room`,
///    and `RoomKey::meta()` when `include_meta == true`). Terminal failures dominate transient ones.
/// 3. If `remote_status.blocked_rooms` is non-empty and NONE match this session's rooms:
///    - Workspace-wide `AuthRequired` still returns `TransientRetrying`.
///    - Otherwise returns `UnrelatedRoomsOnly` so one stuck session never fails healthy siblings.
/// 4. Remote health (`AuthRequired` / `Retrying` / `ProtectionBlocked` transient vs `WriteDenied` terminal)
///    when no per-room breakdown is present.
/// 5. Fail-closed `Terminal` when `remote_status` is unavailable or yields no transient cause.
#[allow(clippy::too_many_arguments)]
pub(crate) fn classify_blocked_sync_decision(
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    statuses: &[RemoteStatus],
    e2ee_state: Option<&E2eeStateV2>,
    read_only_role: bool,
    blocked_rooms: usize,
    allow_unauthorized_refresh: bool,
    include_meta: bool,
) -> RoostBlockedSyncDecision {
    let mut target_rooms = vec![
        RoomKey::new(
            RoomKind::RoostStream,
            session_roost_id(workspace_id, session_id),
        ),
        RoomKey::doc(session_doc_id(session_id)),
    ];
    if include_meta {
        target_rooms.push(RoomKey::meta());
    }
    classify_blocked_sync_decision_for_rooms(
        workspace_id,
        &target_rooms,
        statuses,
        e2ee_state,
        read_only_role,
        blocked_rooms,
        allow_unauthorized_refresh,
    )
}

pub(crate) async fn fetch_roost_turns_batch(
    roost: &loro_repo_client::RoostHandle,
    turn_ids: Vec<String>,
    read_mode: ReadMode,
) -> Result<HashMap<String, RawRoostTurn>, RoostReadError> {
    let mut decoded_by_id: HashMap<String, RawRoostTurn> = HashMap::with_capacity(turn_ids.len());
    let mut stack: Vec<Vec<String>> = turn_ids
        .chunks(MAX_ROOST_RAW_BATCH)
        .map(|chunk| chunk.to_vec())
        .rev()
        .collect();

    while let Some(batch) = stack.pop() {
        if batch.is_empty() {
            continue;
        }
        match roost
            .read(
                RoostQuery::Turns {
                    turn_ids: batch.clone(),
                },
                read_mode,
            )
            .await
        {
            Ok(turns_wire) => {
                let turns_json = json_from_wire_value(WireValue(turns_wire))?;
                let turns_root = turns_json.get("data").unwrap_or(&turns_json);
                let raw_items = turns_root
                    .get("turns")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                for item in &raw_items {
                    if let Some(turn) = RawRoostTurn::from_roost_turns_item(item) {
                        decoded_by_id.insert(turn.turn_id.clone(), turn);
                    }
                }
            }
            Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
                return Err(RoostReadError::ReceiveHalted);
            }
            Err(err) => {
                let mapped = map_client_err(err);
                if batch.len() > 1
                    && matches!(
                        mapped.kind,
                        PortErrorKind::InvalidInput | PortErrorKind::Conflict
                    )
                {
                    let mid = batch.len() / 2;
                    let right = batch[mid..].to_vec();
                    let left = batch[..mid].to_vec();
                    stack.push(right);
                    stack.push(left);
                    continue;
                }
                return Err(RoostReadError::Port(mapped));
            }
        }
    }
    Ok(decoded_by_id)
}

/// Reads enough raw Roost `Headers` pages backward from `before` to gather `target_visible`
/// authoritative non-superseded, non-suppressed logical primary turns (or reach stream start /
/// `MAX_ROOST_RAW_PAGES`), hydrating cross-page `lody_mc_st_v1` & `lody_mc_perm_v1` turns and
/// filtering out cross-page duplicate `businessId` hijacks via `roost_index_client` (`REQ-E2EE-22`).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn read_visible_roost_page(
    ns: &Namespace,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    before: Option<String>,
    target_visible: usize,
    read_mode: ReadMode,
    encrypted: bool,
    local_owner_hex: Option<String>,
    seed_superseded: &HashSet<String>,
    seed_business_ids: &HashSet<String>,
) -> Result<RoostVisiblePage, RoostReadError> {
    let target_visible = target_visible.max(1);
    let raw_batch = target_visible
        .saturating_mul(2)
        .clamp(64, MAX_ROOST_RAW_BATCH);
    let roost = ns.roost(session_roost_id(workspace_id, session_id));
    let classify_opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex: local_owner_hex.clone(),
        ..Default::default()
    };

    let mut cursor = before;
    let mut collected: Vec<RawRoostTurn> = Vec::new();
    let mut seen_turn_ids: HashSet<String> = HashSet::new();
    let mut superseded: HashSet<String> = seed_superseded.clone();
    let mut visible_business_ids: HashSet<String> = seed_business_ids.clone();
    let mut authoritative_by_biz: HashMap<String, String> = HashMap::new();
    let mut eliminated_biz: HashSet<String> = HashSet::new();
    let mut kept_primary_turn_ids: Vec<String> = Vec::new();
    let mut kept_assistant_biz_ids: Vec<String> = Vec::new();
    let mut suppressed_turn_ids: HashSet<String> = HashSet::new();
    let mut index_ready = false;
    let mut resolve_opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex,
        suppressed_turn_ids: HashSet::new(),
        authoritative_primary_by_business_id: None,
    };
    let mut visible_count = 0usize;
    let mut oldest_consumed_cursor: Option<String> = None;
    let mut final_has_more = false;
    let mut non_empty = false;

    for page_idx in 0..MAX_ROOST_RAW_PAGES {
        let headers_mode = if page_idx == 0 {
            read_mode
        } else {
            ReadMode::LocalOnly
        };
        let headers_wire = match roost
            .read(
                RoostQuery::Headers {
                    before: cursor.clone(),
                    after: None,
                    limit: raw_batch,
                },
                headers_mode,
            )
            .await
        {
            Ok(val) => val,
            Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
                return Err(RoostReadError::ReceiveHalted);
            }
            Err(err) => {
                let mapped = map_client_err(err);
                if mapped.kind == PortErrorKind::NotFound {
                    if page_idx == 0 {
                        return Ok(RoostVisiblePage {
                            turns: Vec::new(),
                            has_more: false,
                            oldest_cursor: None,
                            non_empty: false,
                            suppressed_turn_ids: HashSet::new(),
                            authoritative_primary_by_business_id: HashMap::new(),
                        });
                    }
                    final_has_more = false;
                    break;
                }
                return Err(RoostReadError::Port(mapped));
            }
        };

        let headers_json = json_from_wire_value(WireValue(headers_wire))?;
        let root = headers_json.get("data").unwrap_or(&headers_json);
        let headers = root
            .get("headers")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if headers.is_empty() {
            final_has_more = false;
            break;
        }
        non_empty = true;

        if !index_ready {
            let _meta = ensure_client_roost_index_caught_up(&roost, encrypted).await?;
            suppressed_turn_ids = load_suppressed_turn_ids(&roost).await?;
            resolve_opts.suppressed_turn_ids = suppressed_turn_ids.clone();
            index_ready = true;
        }

        let mut header_turn_ids: Vec<String> = Vec::with_capacity(headers.len());
        for h in &headers {
            if let Some(tid) = h
                .pointer("/header/turn_id")
                .or_else(|| h.get("turn_id"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                header_turn_ids.push(tid.to_ascii_lowercase());
            }
        }
        let raw_has_more = root
            .get("has_more")
            .and_then(Value::as_bool)
            .unwrap_or(headers.len() >= raw_batch);
        let page_oldest_header_id = header_turn_ids.last().cloned();

        if header_turn_ids.is_empty() {
            final_has_more = false;
            break;
        }

        let fetch_ids: Vec<String> = header_turn_ids
            .iter()
            .filter(|tid| !seen_turn_ids.contains(*tid))
            .cloned()
            .collect();

        let mut decoded_by_id = if fetch_ids.is_empty() {
            HashMap::new()
        } else {
            fetch_roost_turns_batch(&roost, fetch_ids, ReadMode::LocalOnly).await?
        };

        // Pre-resolve authoritative full-stream primary for every `business_id` appearing in
        // this batch so cross-page duplicate `businessId` hijacks are dropped before counting.
        let mut page_biz_ids: HashSet<String> = HashSet::new();
        for tid in &header_turn_ids {
            if let Some(turn) = decoded_by_id.get(tid)
                && let RoostTurnClassification::Primary {
                    business_id: Some(biz),
                } = classify_raw_roost_turn_with_options(turn, &classify_opts)
                && !authoritative_by_biz.contains_key(&biz)
                && !eliminated_biz.contains(&biz)
            {
                page_biz_ids.insert(biz);
            }
        }
        if !page_biz_ids.is_empty() {
            let resolved = resolve_authoritative_primary_turn_ids(
                &roost,
                &page_biz_ids,
                &decoded_by_id,
                &resolve_opts,
            )
            .await?;
            authoritative_by_biz.extend(resolved.authoritative);
            superseded.extend(resolved.superseded_turn_ids);
            eliminated_biz.extend(resolved.eliminated_business_ids);
        }

        let mut reached_target = false;
        for (idx, tid) in header_turn_ids.iter().enumerate() {
            oldest_consumed_cursor = Some(tid.clone());
            if !seen_turn_ids.insert(tid.clone()) {
                continue;
            }
            if suppressed_turn_ids.contains(tid) {
                continue;
            }
            let Some(turn) = decoded_by_id.remove(tid) else {
                continue;
            };
            match classify_raw_roost_turn_with_options(&turn, &classify_opts) {
                RoostTurnClassification::Supersession { supersedes } => {
                    superseded.extend(supersedes);
                    collected.push(turn);
                }
                RoostTurnClassification::State { .. }
                | RoostTurnClassification::PermissionResponse { .. } => {
                    collected.push(turn);
                }
                RoostTurnClassification::Primary { business_id } => {
                    let is_superseded = superseded.contains(tid);
                    if is_superseded {
                        continue;
                    }
                    if let Some(ref biz) = business_id {
                        if eliminated_biz.contains(biz) {
                            continue;
                        }
                        if let Some(auth_tid) = authoritative_by_biz.get(biz)
                            && !auth_tid.eq_ignore_ascii_case(tid)
                        {
                            // Drop non-authoritative cross-page duplicate primary without
                            // consuming a visible slot (`REQ-E2EE-22`).
                            continue;
                        }
                    }
                    let is_assistant = turn
                        .content
                        .pointer("/content/role")
                        .or_else(|| turn.content.get("role"))
                        .and_then(Value::as_str)
                        == Some("assistant");
                    kept_primary_turn_ids.push(tid.clone());
                    if is_assistant && let Some(ref biz) = business_id {
                        kept_assistant_biz_ids.push(biz.clone());
                    }
                    collected.push(turn);
                    let newly_counted = match business_id {
                        Some(biz) => visible_business_ids.insert(biz),
                        None => true,
                    };
                    if newly_counted {
                        visible_count = visible_count.saturating_add(1);
                        if visible_count >= target_visible {
                            let unconsumed_in_page = idx.saturating_add(1) < header_turn_ids.len();
                            final_has_more = unconsumed_in_page || raw_has_more;
                            reached_target = true;
                            break;
                        }
                    }
                }
                RoostTurnClassification::Invalid => {}
            }
        }

        if reached_target {
            break;
        }
        if !raw_has_more {
            final_has_more = false;
            break;
        }
        if page_oldest_header_id.is_none() || page_oldest_header_id == cursor {
            final_has_more = false;
            break;
        }
        final_has_more = raw_has_more;
        cursor = page_oldest_header_id;
    }

    // Hydrate cross-page `state:*` (`lody_mc_st_v1`) and `permission_response` (`lody_mc_perm_v1`)
    // turns referenced by kept primaries so state patches and permission decisions written on
    // newer/older pages are never lost across page boundaries (`REQ-E2EE-22`).
    if index_ready && (!kept_primary_turn_ids.is_empty() || !kept_assistant_biz_ids.is_empty()) {
        let mut missing_aux: Vec<String> = Vec::new();
        let mut missing_aux_seen: HashSet<String> = HashSet::new();

        if !kept_primary_turn_ids.is_empty() {
            let state_map =
                read_state_turn_ids_for_primaries(&roost, &kept_primary_turn_ids).await?;
            for state_ids in state_map.into_values() {
                for st_id in state_ids {
                    let lower = st_id.to_ascii_lowercase();
                    if !seen_turn_ids.contains(&lower)
                        && !suppressed_turn_ids.contains(&lower)
                        && missing_aux_seen.insert(lower.clone())
                    {
                        missing_aux.push(lower);
                    }
                }
            }
        }
        if !kept_assistant_biz_ids.is_empty() {
            let perm_map =
                read_perm_turn_ids_for_assistants(&roost, &kept_assistant_biz_ids).await?;
            for perm_ids in perm_map.into_values() {
                for pm_id in perm_ids {
                    let lower = pm_id.to_ascii_lowercase();
                    if !seen_turn_ids.contains(&lower)
                        && !suppressed_turn_ids.contains(&lower)
                        && missing_aux_seen.insert(lower.clone())
                    {
                        missing_aux.push(lower);
                    }
                }
            }
        }
        if !missing_aux.is_empty() {
            let hydrated =
                fetch_roost_turns_batch(&roost, missing_aux, ReadMode::LocalOnly).await?;
            for (tid, turn) in hydrated {
                if seen_turn_ids.insert(tid) {
                    collected.push(turn);
                }
            }
        }
    }

    // Order strictly by Roost 16-byte TurnId chronological order (ascending lowercase hex)
    // so hydrated cross-page `state:*` and `permission_response` turns project deterministically.
    collected.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
    Ok(RoostVisiblePage {
        turns: collected,
        has_more: final_has_more,
        oldest_cursor: oldest_consumed_cursor,
        non_empty,
        suppressed_turn_ids,
        authoritative_primary_by_business_id: authoritative_by_biz,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_mobile_projection::reconstruct_roost_entries;
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, RpcResult, ServerMessage, TxId, decode_json_body,
        encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    fn hex_turn_id(n: usize) -> String {
        format!("{n:032x}")
    }

    #[test]
    fn classify_blocked_sync_decision_separates_terminal_transient_and_fail_closed() {
        let ws = WorkspaceId("ws-cls".to_string());
        let sid = SessionId("s-1".to_string());
        let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid));

        // 1. E2EE UpgradeRequired always dominates ReadOnlyRole and RemoteStatus
        let status_unknown_key = RemoteStatus {
            namespace: ws.0.clone(),
            remote_id: DEFAULT_REMOTE_ID.to_string(),
            health: RemoteHealthState::ProtectionBlocked,
            paused: false,
            pending_outbox: 0,
            unsealed_outbox: 0,
            sealed_outbox: 0,
            blocked_rooms: vec![BlockedRoomStatus {
                room: roost_room.clone(),
                direction: BlockedDirection::Open,
                writer: None,
                kind: ProtectFailureKind::UnknownKey,
                message: "missing epoch 2".to_string(),
                open_failures: 1,
            }],
            last_error: None,
            upload_failures: Vec::new(),
        };
        let dec = classify_blocked_sync_decision(
            &ws,
            &sid,
            std::slice::from_ref(&status_unknown_key),
            Some(&E2eeStateV2::UpgradeRequired {
                workspace_id: ws.clone(),
                upgrade_required: "v99".to_string(),
            }),
            true,
            1,
            true,
            false,
        );
        assert!(matches!(
            dec,
            RoostBlockedSyncDecision::Terminal { ref reason, ref sync_state }
                if reason == "e2ee_upgrade_required" && sync_state.phase == "refused"
        ));

        // 2. UnknownKey while unlocked/rotating -> TransientRetrying with should_refresh_e2ee=true
        let dec = classify_blocked_sync_decision(
            &ws,
            &sid,
            &[status_unknown_key],
            None,
            false,
            1,
            true,
            false,
        );
        assert!(matches!(
            dec,
            RoostBlockedSyncDecision::TransientRetrying {
                should_refresh_e2ee: true,
                ref sync_state,
                ..
            } if sync_state.phase == "retrying"
        ));

        // 3. Open + Unauthorized (newly paired peer device not yet in local VerifiedLedger) -> TransientRetrying
        let status_open_unauth = RemoteStatus {
            namespace: ws.0.clone(),
            remote_id: DEFAULT_REMOTE_ID.to_string(),
            health: RemoteHealthState::ProtectionBlocked,
            paused: false,
            pending_outbox: 0,
            unsealed_outbox: 0,
            sealed_outbox: 0,
            blocked_rooms: vec![BlockedRoomStatus {
                room: roost_room.clone(),
                direction: BlockedDirection::Open,
                writer: None,
                kind: ProtectFailureKind::Unauthorized,
                message: "writer device id not yet in VerifiedLedger".to_string(),
                open_failures: 1,
            }],
            last_error: None,
            upload_failures: Vec::new(),
        };
        let dec = classify_blocked_sync_decision(
            &ws,
            &sid,
            &[status_open_unauth],
            Some(&E2eeStateV2::Unlocked {
                workspace_id: ws.clone(),
                genesis_hash: "a".repeat(64),
                epoch: Some(1),
                can_seal_writes: true,
                installed_epochs: vec![0, 1],
                write_grace_deadline_ms: None,
            }),
            false,
            1,
            true,
            false,
        );
        assert!(matches!(
            dec,
            RoostBlockedSyncDecision::TransientRetrying {
                should_refresh_e2ee: true,
                ref sync_state,
                ..
            } if sync_state.phase == "retrying"
        ));

        // 4. Seal Unauthorized with real loro-e2ee-core message ("sealing is held for this writer") -> TransientRetrying
        let status_seal_hold = RemoteStatus {
            namespace: ws.0.clone(),
            remote_id: DEFAULT_REMOTE_ID.to_string(),
            health: RemoteHealthState::ProtectionBlocked,
            paused: false,
            pending_outbox: 1,
            unsealed_outbox: 1,
            sealed_outbox: 0,
            blocked_rooms: vec![BlockedRoomStatus {
                room: roost_room.clone(),
                direction: BlockedDirection::Seal,
                writer: Some("default".to_string()),
                kind: ProtectFailureKind::Unauthorized,
                message: "sealing is held for this writer".to_string(),
                open_failures: 0,
            }],
            last_error: None,
            upload_failures: Vec::new(),
        };
        let dec = classify_blocked_sync_decision(
            &ws,
            &sid,
            std::slice::from_ref(&status_seal_hold),
            None,
            false,
            1,
            false,
            false,
        );
        assert!(matches!(
            dec,
            RoostBlockedSyncDecision::TransientRetrying {
                ref sync_state,
                ..
            } if sync_state.phase == "retrying" && sync_state.write_blocked == Some(true)
        ));

        // 5. Same Seal Unauthorized under ReadOnlyRole -> ReadAllowedWriteBlocked (REQ-SYNC-06)
        let dec = classify_blocked_sync_decision(
            &ws,
            &sid,
            &[status_seal_hold],
            None,
            true,
            1,
            true,
            false,
        );
        assert!(matches!(
            dec,
            RoostBlockedSyncDecision::ReadAllowedWriteBlocked { ref reason, ref sync_state }
                if reason == "workspace_read_only"
                    && sync_state.phase == "ready"
                    && sync_state.write_blocked == Some(true)
        ));

        // 6. AuthRequired health -> TransientRetrying (401, no E2EE refresh needed)
        let status_auth = RemoteStatus {
            namespace: ws.0.clone(),
            remote_id: DEFAULT_REMOTE_ID.to_string(),
            health: RemoteHealthState::AuthRequired,
            paused: false,
            pending_outbox: 0,
            unsealed_outbox: 0,
            sealed_outbox: 0,
            blocked_rooms: Vec::new(),
            last_error: Some("token expired".to_string()),
            upload_failures: Vec::new(),
        };
        let dec =
            classify_blocked_sync_decision(&ws, &sid, &[status_auth], None, false, 1, true, false);
        assert!(matches!(
            dec,
            RoostBlockedSyncDecision::TransientRetrying {
                should_refresh_e2ee: false,
                ref sync_state,
                ..
            } if sync_state.phase == "retrying" && sync_state.http_status == Some(401)
        ));

        // 7. Empty RemoteStatus (unavailable / unsupported) -> fail-closed Terminal
        let dec = classify_blocked_sync_decision(&ws, &sid, &[], None, false, 1, true, false);
        assert!(matches!(
            dec,
            RoostBlockedSyncDecision::Terminal { ref sync_state, .. }
                if sync_state.phase == "refused"
        ));

        // 8. Unrelated session room ProtectionBlocked -> UnrelatedRoomsOnly (cross-session containment),
        //    while workspace-wide WriteDenied is NEVER masked by an unrelated blocked room.
        let status_other_prot = RemoteStatus {
            namespace: ws.0.clone(),
            remote_id: DEFAULT_REMOTE_ID.to_string(),
            health: RemoteHealthState::ProtectionBlocked,
            paused: false,
            pending_outbox: 1,
            unsealed_outbox: 1,
            sealed_outbox: 0,
            blocked_rooms: vec![BlockedRoomStatus {
                room: RoomKey::new(RoomKind::RoostStream, format!("{}:sh:other-session", ws.0)),
                direction: BlockedDirection::Seal,
                writer: None,
                kind: ProtectFailureKind::Unauthorized,
                message: "other session blocked".to_string(),
                open_failures: 0,
            }],
            last_error: Some("other session blocked".to_string()),
            upload_failures: Vec::new(),
        };
        assert_eq!(
            classify_blocked_sync_decision(
                &ws,
                &sid,
                &[status_other_prot],
                None,
                false,
                1,
                false,
                false
            ),
            RoostBlockedSyncDecision::UnrelatedRoomsOnly
        );

        let status_other_plus_403 = RemoteStatus {
            namespace: ws.0.clone(),
            remote_id: DEFAULT_REMOTE_ID.to_string(),
            health: RemoteHealthState::WriteDenied,
            paused: false,
            pending_outbox: 1,
            unsealed_outbox: 0,
            sealed_outbox: 1,
            blocked_rooms: vec![BlockedRoomStatus {
                room: RoomKey::new(RoomKind::RoostStream, format!("{}:sh:other-session", ws.0)),
                direction: BlockedDirection::Open,
                writer: None,
                kind: ProtectFailureKind::UnknownKey,
                message: "other session missing key".to_string(),
                open_failures: 1,
            }],
            last_error: Some("HTTP 403 workspace write denied".to_string()),
            upload_failures: Vec::new(),
        };
        assert!(matches!(
            classify_blocked_sync_decision(
                &ws,
                &sid,
                &[status_other_plus_403],
                None,
                false,
                1,
                false,
                false
            ),
            RoostBlockedSyncDecision::Terminal {
                ref sync_state,
                ..
            } if sync_state.http_status == Some(403)
        ));

        // 9. Paused remote (`health == Paused`, e.g. key-rotation drain) with unrelated blocked
        //    room must classify as TransientRetrying (never Terminal HTTP 403 refused).
        let status_paused_with_other = RemoteStatus {
            namespace: ws.0.clone(),
            remote_id: DEFAULT_REMOTE_ID.to_string(),
            health: RemoteHealthState::Paused,
            paused: true,
            pending_outbox: 1,
            unsealed_outbox: 0,
            sealed_outbox: 1,
            blocked_rooms: vec![BlockedRoomStatus {
                room: RoomKey::new(RoomKind::RoostStream, format!("{}:sh:other-session", ws.0)),
                direction: BlockedDirection::Seal,
                writer: None,
                kind: ProtectFailureKind::UnknownKey,
                message: "other session key pending".to_string(),
                open_failures: 0,
            }],
            last_error: Some("key rotation drain".to_string()),
            upload_failures: Vec::new(),
        };
        assert!(matches!(
            classify_blocked_sync_decision(
                &ws,
                &sid,
                &[status_paused_with_other],
                None,
                false,
                1,
                false,
                false
            ),
            RoostBlockedSyncDecision::TransientRetrying {
                should_refresh_e2ee: false,
                ref sync_state,
                ..
            } if sync_state.phase == "retrying" && sync_state.http_status.is_none()
        ));
    }

    #[tokio::test]
    async fn read_visible_roost_page_loops_across_raw_pages_filtering_aux_and_superseded_turns() {
        let owner = "a".repeat(64);
        let mut all_turns_oldest_first: Vec<Value> = Vec::new();
        let mut seq = 1usize;

        // Build 55 logical visible primaries interleaved with 40 state patches and 5 superseded primaries.
        let mut superseded_ids: Vec<String> = Vec::new();
        for idx in 1..=60usize {
            let tid = hex_turn_id(seq);
            seq += 1;
            let biz = format!("msg-{idx:02}");
            let is_superseded = idx <= 5;
            if is_superseded {
                superseded_ids.push(tid.clone());
            }
            all_turns_oldest_first.push(json!({
                "turn_id": tid,
                "owner": owner,
                "parents": [],
                "next_seq": 1,
                "sealed": true,
                "body_verified": true,
                "hash_verified": true,
                "content": {
                    "lodyHistory": {
                        "version": "1",
                        "kind": "message",
                        "businessId": biz,
                        "segmentId": "primary"
                    },
                    "content": {
                        "id": biz,
                        "role": "user",
                        "status": "pending",
                        "timestamp": "2026-12-18T00:00:00Z",
                        "items": [{ "type": "text", "text": format!("message {idx}") }]
                    }
                }
            }));

            // Attach auxiliary state patch on 40 of the turns to dilute raw header pages.
            if idx > 20 {
                let st_tid = hex_turn_id(seq);
                seq += 1;
                all_turns_oldest_first.push(json!({
                    "turn_id": st_tid,
                    "owner": owner,
                    "parents": [],
                    "next_seq": 1,
                    "sealed": true,
                    "body_verified": true,
                    "hash_verified": true,
                    "content": {
                        "lodyHistory": {
                            "version": "1",
                            "kind": "message",
                            "businessId": biz,
                            "segmentId": format!("state:{tid}:{owner}:1")
                        },
                        "content": {
                            "format": "lody-message-state",
                            "version": 1,
                            "primaryTurnId": tid,
                            "patches": [{
                                "kind": "set",
                                "path": [{ "key": "status" }],
                                "contentJson": "\"handled\""
                            }]
                        }
                    }
                }));
            }
        }

        // Append a sealed supersession turn at the tail superseding the first 5 primaries (msg-01..msg-05).
        superseded_ids.sort();
        let sup_tid = hex_turn_id(seq);
        let sup_parents: Vec<Value> = superseded_ids
            .iter()
            .map(|id| json!({ "id": id, "hash": "f".repeat(64) }))
            .collect();
        all_turns_oldest_first.push(json!({
            "turn_id": sup_tid,
            "owner": owner,
            "parents": sup_parents,
            "next_seq": 1,
            "sealed": true,
            "body_verified": true,
            "hash_verified": true,
            "content": {
                "lodyHistory": {
                    "version": "1",
                    "kind": "supersession",
                    "businessId": "sup-tail",
                    "segmentId": "supersession"
                },
                "content": {
                    "version": "1",
                    "supersedes": superseded_ids
                }
            }
        }));

        // Newest-first ordering for `RoostQuery::Headers`.
        let mut newest_first = all_turns_oldest_first.clone();
        newest_first.reverse();
        let by_id: HashMap<String, Value> = all_turns_oldest_first
            .iter()
            .map(|t| (t["turn_id"].as_str().unwrap().to_string(), t.clone()))
            .collect();

        let (client_io, server_io) = duplex(512 * 1024);
        let events_oldest_first: Vec<String> = all_turns_oldest_first
            .iter()
            .map(|t| t["turn_id"].as_str().unwrap().to_string())
            .collect();
        let srv_task = tokio::spawn(async move {
            use base64::Engine as _;
            use base64::engine::general_purpose::STANDARD;
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let mut idx_store: std::collections::BTreeMap<(String, Vec<u8>), Vec<u8>> =
                std::collections::BTreeMap::new();
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut payload = vec![0u8; len];
                if reader.read_exact(&mut payload).await.is_err() {
                    break;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&payload) else {
                    continue;
                };
                let data = match env.request {
                    ClientRequest::RoostCompareAndWriteIndex {
                        expected, changes, ..
                    } => {
                        let matched = expected.iter().all(|e| {
                            let k = STANDARD.decode(&e.key_b64).unwrap_or_default();
                            let exp_v = e
                                .value_b64
                                .as_deref()
                                .map(|b| STANDARD.decode(b).unwrap_or_default());
                            idx_store.get(&(e.table.clone(), k)) == exp_v.as_ref()
                        });
                        if matched {
                            for ch in changes {
                                let k = STANDARD.decode(&ch.key_b64).unwrap_or_default();
                                match ch.value_b64 {
                                    Some(b) => {
                                        let v = STANDARD.decode(b).unwrap_or_default();
                                        idx_store.insert((ch.table, k), v);
                                    }
                                    None => {
                                        idx_store.remove(&(ch.table, k));
                                    }
                                }
                            }
                        }
                        RpcResult::RoostIndexCas {
                            tx_id: TxId(1),
                            committed: matched,
                        }
                    }
                    ClientRequest::RoostRead { query, .. } => match query {
                        RoostQuery::Headers { before, limit, .. } => {
                            let start_idx = match before {
                                Some(ref cursor_id) => newest_first
                                    .iter()
                                    .position(|t| t["turn_id"].as_str() == Some(cursor_id.as_str()))
                                    .map(|p| p + 1)
                                    .unwrap_or(newest_first.len()),
                                None => 0,
                            };
                            let end_idx = (start_idx + limit).min(newest_first.len());
                            let headers: Vec<Value> = newest_first[start_idx..end_idx]
                                .iter()
                                .map(|t| json!({ "header": { "turn_id": t["turn_id"] } }))
                                .collect();
                            let has_more = end_idx < newest_first.len();
                            RpcResult::DocSnapshot {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                value: serde_json::from_value(json!({
                                    "data": { "headers": headers, "has_more": has_more }
                                }))
                                .expect("wire headers"),
                            }
                        }
                        RoostQuery::Turns { turn_ids } => {
                            let turns: Vec<Value> = turn_ids
                                .iter()
                                .filter_map(|id| {
                                    by_id
                                        .get(id)
                                        .map(|t| json!({ "status": "found", "turn": t }))
                                })
                                .collect();
                            RpcResult::DocSnapshot {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                value: serde_json::from_value(json!({
                                    "data": { "turns": turns }
                                }))
                                .expect("wire turns"),
                            }
                        }
                        RoostQuery::Events { after, limit } => {
                            let after_u = after.parse::<usize>().unwrap_or(0);
                            let end = (after_u + limit).min(events_oldest_first.len());
                            let events: Vec<Value> = events_oldest_first[after_u..end]
                                .iter()
                                .enumerate()
                                .map(|(i, tid)| {
                                    json!({
                                        "cursor": (after_u + i + 1).to_string(),
                                        "change": { "kind": "changed", "turn_id": tid }
                                    })
                                })
                                .collect();
                            RpcResult::DocSnapshot {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                value: serde_json::from_value(json!({
                                    "data": {
                                        "events": events,
                                        "next_cursor": end.to_string(),
                                        "has_more": end < events_oldest_first.len()
                                    }
                                }))
                                .expect("wire events"),
                            }
                        }
                        RoostQuery::IndexRead { keys } => {
                            let values_b64: Vec<Value> = keys
                                .iter()
                                .map(|k| {
                                    let raw_k = STANDARD.decode(&k.key_b64).unwrap_or_default();
                                    match idx_store.get(&(k.table.clone(), raw_k)) {
                                        Some(v) => Value::String(STANDARD.encode(v)),
                                        None => Value::Null,
                                    }
                                })
                                .collect();
                            RpcResult::DocSnapshot {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                value: serde_json::from_value(json!({
                                    "data": { "values_b64": values_b64 }
                                }))
                                .expect("wire index_read"),
                            }
                        }
                        RoostQuery::IndexScan {
                            table,
                            start_b64,
                            end_b64,
                            reverse,
                            limit,
                        } => {
                            let start = start_b64.map(|b| STANDARD.decode(b).unwrap_or_default());
                            let end = end_b64.map(|b| STANDARD.decode(b).unwrap_or_default());
                            let mut rows: Vec<(Vec<u8>, Vec<u8>)> = idx_store
                                .iter()
                                .filter(|((t, k), _)| {
                                    t == &table
                                        && start.as_ref().is_none_or(|s| k >= s)
                                        && end.as_ref().is_none_or(|e| k < e)
                                })
                                .map(|((_, k), v)| (k.clone(), v.clone()))
                                .collect();
                            if reverse {
                                rows.reverse();
                            }
                            rows.truncate(limit);
                            let json_rows: Vec<Value> = rows
                                .into_iter()
                                .map(|(k, v)| {
                                    json!({
                                        "key_b64": STANDARD.encode(k),
                                        "value_b64": STANDARD.encode(v)
                                    })
                                })
                                .collect();
                            RpcResult::DocSnapshot {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                value: serde_json::from_value(json!({
                                    "data": { "rows": json_rows }
                                }))
                                .expect("wire index_scan"),
                            }
                        }
                        _ => RpcResult::Ack {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            receiving_held: false,
                        },
                    },
                    _ => RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        receiving_held: false,
                    },
                };
                let msg = ServerMessage::Ok {
                    req_id: env.req_id,
                    data,
                };
                if let Ok(frame) = encode_length_prefixed(&msg) {
                    drop(writer.write_all(&frame).await);
                }
            }
        });

        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let ws = WorkspaceId("ws-page".to_string());
        let sid = SessionId("s-page".to_string());
        let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());

        // Page 1: must loop across 2 raw pages to collect EXACTLY 40 visible primaries (msg-21..msg-60).
        let page1 = read_visible_roost_page(
            &ns,
            &ws,
            &sid,
            None,
            40,
            ReadMode::LocalOnly,
            true,
            None,
            &HashSet::new(),
            &HashSet::new(),
        )
        .await
        .expect("page 1 succeeds");
        assert!(page1.non_empty);
        assert!(page1.has_more, "15 older visible primaries remain");
        assert!(page1.oldest_cursor.is_some());
        let entries1 = reconstruct_roost_entries(&page1.turns);
        assert_eq!(entries1.len(), 40);
        assert_eq!(entries1[0]["id"], "msg-21");
        assert_eq!(entries1[0]["status"], "handled");
        assert_eq!(entries1[39]["id"], "msg-60");
        assert_eq!(entries1[39]["status"], "handled");

        // Page 2 (`load_older_session` with seeded supersession + business IDs from page 1):
        // Must skip superseded msg-01..msg-05, return remaining 15 visible primaries (msg-06..msg-20),
        // and report `has_more == false`.
        let (seeded_superseded, seeded_business_ids) =
            collect_roost_paging_seeds(&page1.turns, true);
        assert_eq!(seeded_superseded.len(), 5);
        assert_eq!(seeded_business_ids.len(), 40);
        let page2 = read_visible_roost_page(
            &ns,
            &ws,
            &sid,
            page1.oldest_cursor.clone(),
            40,
            ReadMode::LocalOnly,
            true,
            None,
            &seeded_superseded,
            &seeded_business_ids,
        )
        .await
        .expect("page 2 succeeds");
        assert!(page2.non_empty);
        assert!(!page2.has_more, "reached stream start with no older turns");

        let mut combined = page2.turns;
        combined.extend(page1.turns);
        let all_entries = reconstruct_roost_entries(&combined);
        assert_eq!(all_entries.len(), 55);
        assert_eq!(all_entries[0]["id"], "msg-06");
        assert_eq!(all_entries[14]["id"], "msg-20");
        assert_eq!(all_entries[15]["id"], "msg-21");
        assert_eq!(all_entries[54]["id"], "msg-60");

        srv_task.abort();
    }

    #[test]
    fn guest_read_allowed_write_blocked_does_not_mask_auth_required_or_retrying() {
        let ws = WorkspaceId("ws-guest-prec".to_string());
        let sid = SessionId("s-guest-prec".to_string());
        let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid));
        let blocked_entry = BlockedRoomStatus {
            room: roost_room,
            direction: BlockedDirection::Seal,
            writer: Some("default".to_string()),
            kind: ProtectFailureKind::Unauthorized,
            message: "guest cannot seal".to_string(),
            open_failures: 0,
        };

        // 1. Guest with AuthRequired (401) MUST surface TransientRetrying(401, write_blocked=true).
        let auth_status = vec![RemoteStatus {
            namespace: ws.0.clone(),
            remote_id: crate::rooms::DEFAULT_REMOTE_ID.to_string(),
            health: RemoteHealthState::AuthRequired,
            paused: false,
            pending_outbox: 0,
            unsealed_outbox: 0,
            sealed_outbox: 0,
            blocked_rooms: vec![blocked_entry.clone()],
            last_error: Some("token_expired".to_string()),
            upload_failures: Vec::new(),
        }];
        match classify_blocked_sync_decision(&ws, &sid, &auth_status, None, true, 1, false, false) {
            RoostBlockedSyncDecision::TransientRetrying {
                reason, sync_state, ..
            } => {
                assert_eq!(reason, "token_expired");
                assert_eq!(sync_state.phase, "retrying");
                assert_eq!(sync_state.http_status, Some(401));
                assert_eq!(sync_state.write_blocked, Some(true));
            }
            other => {
                panic!("expected TransientRetrying(401) for Guest AuthRequired, got {other:?}")
            }
        }

        // 2. Guest with Retrying MUST surface TransientRetrying(write_blocked=true), NOT ready.
        let retrying_status = vec![RemoteStatus {
            namespace: ws.0.clone(),
            remote_id: crate::rooms::DEFAULT_REMOTE_ID.to_string(),
            health: RemoteHealthState::Retrying,
            paused: false,
            pending_outbox: 0,
            unsealed_outbox: 0,
            sealed_outbox: 0,
            blocked_rooms: vec![blocked_entry.clone()],
            last_error: Some("upstream_503".to_string()),
            upload_failures: Vec::new(),
        }];
        match classify_blocked_sync_decision(
            &ws,
            &sid,
            &retrying_status,
            None,
            true,
            1,
            false,
            false,
        ) {
            RoostBlockedSyncDecision::TransientRetrying {
                reason, sync_state, ..
            } => {
                assert_eq!(reason, "upstream_503");
                assert_eq!(sync_state.phase, "retrying");
                assert_eq!(sync_state.http_status, None);
                assert_eq!(sync_state.write_blocked, Some(true));
            }
            other => panic!("expected TransientRetrying for Guest Retrying, got {other:?}"),
        }

        // 3. Guest with healthy/ProtectionBlocked remote still gets ReadAllowedWriteBlocked(ready).
        let healthy_guest = vec![RemoteStatus {
            namespace: ws.0.clone(),
            remote_id: crate::rooms::DEFAULT_REMOTE_ID.to_string(),
            health: RemoteHealthState::ProtectionBlocked,
            paused: false,
            pending_outbox: 0,
            unsealed_outbox: 0,
            sealed_outbox: 0,
            blocked_rooms: vec![blocked_entry],
            last_error: None,
            upload_failures: Vec::new(),
        }];
        match classify_blocked_sync_decision(&ws, &sid, &healthy_guest, None, true, 1, false, false)
        {
            RoostBlockedSyncDecision::ReadAllowedWriteBlocked { sync_state, .. } => {
                assert_eq!(sync_state.phase, "ready");
                assert_eq!(sync_state.write_blocked, Some(true));
            }
            other => panic!("expected ReadAllowedWriteBlocked for healthy Guest, got {other:?}"),
        }
    }
}
