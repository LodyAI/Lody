//! Fail-closed remote upload confirmation (`confirm_room_upload_bounded`) aligned with
//! Electron `native-roost-client.ts` (`REQ-WRITE-22`), with unified `ReceiveHalted`,
//! live E2EE custody, and `ReadOnlyRole` precedence across every sync outcome arm.

use std::collections::HashSet;
use std::time::Duration;

use lody_ports::{PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode};
use loro_repo_client::loro_repo_types::{
    ProtectFailureKind, RemoteHealthState, RepoError, RoomKey, RoomKind,
};
use loro_repo_client::{ClientError, Namespace, RoostHandle};
use serde_json::json;

use super::roost_ops::map_roost_read_error;
use super::roost_write::{AtomicRoostWriteResult, ROOST_UPLOAD_ACK_TIMEOUT_MS};
use crate::e2ee::E2eeStateV2;
use crate::error::{is_streams_http_403_client_err, map_client_err};
use crate::port::WorkspaceRolePolicy;
use crate::rooms::{DEFAULT_REMOTE_ID, session_roost_id};
use crate::roost_index_client::{
    UnconfirmedUploadRecord, clear_room_unconfirmed_uploads_matching, load_suppressed_turn_ids,
    roost_supersessions_sealed, upsert_unconfirmed_upload,
};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::session_sync_recovery::find_workspace_remote_status;
use crate::session_sync_roost::{
    ROOST_E2EE_CATCHUP_TIMEOUT_MS, RoostBlockedSyncDecision,
    classify_blocked_sync_decision_for_rooms,
};

/// RAII guard ensuring a physical Roost turn marked in-flight in `session_coord` is always
/// unmarked on exit or cancellation (`REQ-GATE-10`).
pub(crate) struct InFlightUploadGuard<'a> {
    session_coord: &'a WorkspaceSessionCoordinator,
    sid: &'a SessionId,
    physical_turn_id: Option<String>,
}

impl<'a> InFlightUploadGuard<'a> {
    pub(crate) fn new(
        session_coord: &'a WorkspaceSessionCoordinator,
        sid: &'a SessionId,
        physical_turn_id: Option<&str>,
    ) -> Self {
        let tid = physical_turn_id.map(str::to_ascii_lowercase);
        if let Some(ref t) = tid {
            session_coord.mark_roost_upload_in_flight(sid, t);
        }
        Self {
            session_coord,
            sid,
            physical_turn_id: tid,
        }
    }

    pub(crate) fn finish(mut self) {
        if let Some(tid) = self.physical_turn_id.take() {
            self.session_coord
                .unmark_roost_upload_in_flight(self.sid, &tid);
        }
    }
}

impl Drop for InFlightUploadGuard<'_> {
    fn drop(&mut self) {
        if let Some(tid) = self.physical_turn_id.take() {
            self.session_coord
                .unmark_roost_upload_in_flight(self.sid, &tid);
        }
    }
}

/// Coordinates `InFlightUploadGuard`, pre-sync `lody_mc_supp_v1` snapshots, durable
/// `UnconfirmedUploadRecord` persistence (`last_error_403`), and post-confirm clearing
/// for one sealed Roost turn (`REQ-GATE-10`, `REQ-WRITE-14`).
pub(crate) struct RoostPendingUploadTracker<'a> {
    roost: RoostHandle,
    session_coord: &'a WorkspaceSessionCoordinator,
    sid: &'a SessionId,
    guard: InFlightUploadGuard<'a>,
    record: Option<UnconfirmedUploadRecord>,
    pre_sync_suppressed: HashSet<String>,
    needs_remote_confirm: bool,
}

impl<'a> RoostPendingUploadTracker<'a> {
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn begin(
        runtime: &LodyClientRuntime,
        ns: &Namespace,
        ws: &WorkspaceId,
        sid: &'a SessionId,
        session_coord: &'a WorkspaceSessionCoordinator,
        write_res: &AtomicRoostWriteResult,
        kind: &str,
        business_id: &str,
        now_ms: u64,
        remote_configured: bool,
    ) -> PortResult<Self> {
        let track_suppression = remote_configured
            || runtime.remote_streams_configured()
            || !runtime.is_running()
            || runtime.read_only_offline()
            || is_workspace_receive_halted(runtime, ns, ws);
        let roost = ns.roost(session_roost_id(ws, sid));
        let guard = InFlightUploadGuard::new(session_coord, sid, write_res.turn_id_hex.as_deref());
        let mut pre_sync_suppressed = if track_suppression {
            match load_suppressed_turn_ids(&roost).await {
                Ok(set) => set,
                Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
            }
        } else {
            HashSet::new()
        };
        let mut record = None;
        if track_suppression && let Some(ref tid) = write_res.turn_id_hex {
            let tid_lower = tid.to_ascii_lowercase();
            let rec = UnconfirmedUploadRecord {
                physical_turn_id: tid_lower.clone(),
                kind: Some(kind.to_string()),
                business_id: Some(business_id.to_string()),
                item_index: None,
                request_id: None,
                outcome_hash: None,
                last_error_403: false,
                created_at_ms: i64::try_from(now_ms).unwrap_or(i64::MAX),
            };
            if !write_res.replayed {
                if let Err(err) = upsert_unconfirmed_upload(&roost, &rec).await {
                    return Err(map_roost_read_error(runtime, ws, err).await);
                }
                pre_sync_suppressed.insert(tid_lower);
                record = Some(rec);
            } else if pre_sync_suppressed.contains(&tid_lower) {
                record = Some(rec);
            }
        }
        Ok(Self {
            roost,
            session_coord,
            sid,
            guard,
            record,
            pre_sync_suppressed,
            needs_remote_confirm: track_suppression,
        })
    }

    pub(crate) async fn finish(
        self,
        runtime: &LodyClientRuntime,
        ws: &WorkspaceId,
        outcome: &RoostUploadOutcome,
    ) -> PortResult<()> {
        match outcome {
            RoostUploadOutcome::Confirmed => {
                self.guard.finish();
                if self.needs_remote_confirm
                    && !self.pre_sync_suppressed.is_empty()
                    && let Err(err) = clear_room_unconfirmed_uploads_matching(
                        &self.roost,
                        &self.pre_sync_suppressed,
                        || self.session_coord.in_flight_uploads_for(self.sid),
                    )
                    .await
                {
                    return Err(map_roost_read_error(runtime, ws, err).await);
                }
            }
            RoostUploadOutcome::WriteBlocked { .. } | RoostUploadOutcome::Terminal { .. } => {
                if let Some(mut rec) = self.record {
                    rec.last_error_403 = true;
                    if let Err(err) = upsert_unconfirmed_upload(&self.roost, &rec).await {
                        lody_telemetry::tracing::debug!(
                            workspace_id = %ws.0,
                            session_id = %self.sid.0,
                            ?err,
                            "failed to persist last_error_403 on unconfirmed Roost upload"
                        );
                    }
                }
                self.guard.finish();
            }
            RoostUploadOutcome::OfflineOrTimeout { .. } => {
                self.guard.finish();
            }
        }
        Ok(())
    }
}

/// Decisions live only in the history room. Unrelated control document writes cannot
/// establish or prevent their acknowledgement.
pub(super) async fn confirm_decision_upload(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    session_coord: &WorkspaceSessionCoordinator,
    tracker: Option<RoostPendingUploadTracker<'_>>,
) -> PortResult<RoostUploadOutcome> {
    let pending = if tracker.is_none() {
        Some(super::roost_write::snapshot_pre_sync_suppressed_uploads(runtime, ns, ws, sid).await?)
    } else {
        None
    };
    let upload = confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        &[RoomKey::new(
            RoomKind::RoostStream,
            session_roost_id(ws, sid),
        )],
        session_coord.is_remote_configured(),
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    if let Some(tracker) = tracker {
        tracker.finish(runtime, ws, &upload).await?;
    } else if let Some(ids) = pending
        && upload == RoostUploadOutcome::Confirmed
    {
        super::roost_write::clear_pre_sync_roost_unconfirmed_uploads(
            runtime,
            ns,
            ws,
            sid,
            session_coord,
            &ids,
        )
        .await?;
    }
    Ok(upload)
}

/// Result of a bounded Roost cloud upload synchronization check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum RoostUploadOutcome {
    /// Remote confirmed upload (or no remote is configured in local-only mode).
    Confirmed,
    /// Local Roost write is durable in outbox, but remote upload timed out or is offline/transient.
    OfflineOrTimeout { reason: Option<String> },
    /// Remote explicitly refused writes (403/read-only/invalid-frame/sealing-held).
    WriteBlocked {
        reason: String,
        http_status: Option<u16>,
    },
    /// Terminal E2EE custody failure (`e2ee_upgrade_required`, `e2ee_device_revoked`,
    /// `e2ee_workspace_locked`).
    Terminal { reason: String },
}

impl RoostUploadOutcome {
    /// Returns `None` when upload is `Confirmed`, or `Some(reason)` for any unconfirmed outcome.
    pub(crate) fn failure_reason(&self, offline_fallback: Option<&str>) -> Option<Option<String>> {
        match self {
            Self::Confirmed => None,
            Self::Terminal { reason } | Self::WriteBlocked { reason, .. } => {
                Some(Some(reason.clone()))
            }
            Self::OfflineOrTimeout { reason } => Some(
                reason
                    .clone()
                    .or_else(|| offline_fallback.map(ToOwned::to_owned)),
            ),
        }
    }
}

enum VerifyUploadStep {
    Done(RoostUploadOutcome),
    RetryAfterE2eeRefresh,
}

enum LiveCustodyRoleCheck {
    Writable(Option<E2eeStateV2>),
    RetryAfterE2eeRefresh,
    Blocked(RoostUploadOutcome),
}

fn is_workspace_receive_halted(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
) -> bool {
    ns.is_receive_halted() || runtime.is_workspace_receive_halted(ws)
}

async fn resolve_terminal_receive_halted_reason(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
) -> String {
    super::roost_access::resolve_terminal_receive_halted_reason(runtime, ws).await
}

/// Unified live `ReceiveHalted` -> E2EE custody -> `ReadOnlyRole` precedence gate shared across
/// offline, timeout, sync-error, and post-sync verification paths.
async fn evaluate_live_custody_and_role(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    allow_e2ee_refresh: bool,
) -> LiveCustodyRoleCheck {
    let verdict =
        super::roost_access::resolve_e2ee_custody_state(runtime.e2ee_engine().as_ref(), ws).await;
    if is_workspace_receive_halted(runtime, ns, ws) {
        let reason = match verdict {
            super::roost_access::CustodyVerdict::Terminal { reason, .. } => reason,
            _ => "e2ee_upgrade_required".to_string(),
        };
        return LiveCustodyRoleCheck::Blocked(RoostUploadOutcome::Terminal { reason });
    }
    let live_read_only_role = runtime.role_policy_for(ws) == WorkspaceRolePolicy::ReadOnlyRole;
    let offline = runtime.read_only_offline();
    match verdict {
        super::roost_access::CustodyVerdict::Terminal { reason, .. } => {
            LiveCustodyRoleCheck::Blocked(RoostUploadOutcome::Terminal { reason })
        }
        super::roost_access::CustodyVerdict::Active(E2eeStateV2::AwaitingKeys { .. }) => {
            if allow_e2ee_refresh && !offline && !live_read_only_role {
                LiveCustodyRoleCheck::RetryAfterE2eeRefresh
            } else {
                LiveCustodyRoleCheck::Blocked(RoostUploadOutcome::Terminal {
                    reason: "e2ee_workspace_locked".to_string(),
                })
            }
        }
        super::roost_access::CustodyVerdict::Active(E2eeStateV2::SealingHeld { .. }) => {
            if live_read_only_role {
                LiveCustodyRoleCheck::Blocked(RoostUploadOutcome::WriteBlocked {
                    reason: "workspace_read_only".to_string(),
                    http_status: Some(403),
                })
            } else if allow_e2ee_refresh && !offline {
                LiveCustodyRoleCheck::RetryAfterE2eeRefresh
            } else {
                LiveCustodyRoleCheck::Blocked(RoostUploadOutcome::WriteBlocked {
                    reason: "e2ee_sealing_held".to_string(),
                    http_status: None,
                })
            }
        }
        super::roost_access::CustodyVerdict::Active(E2eeStateV2::Unlocked {
            can_seal_writes: false,
            ..
        }) => {
            if live_read_only_role {
                LiveCustodyRoleCheck::Blocked(RoostUploadOutcome::WriteBlocked {
                    reason: "workspace_read_only".to_string(),
                    http_status: Some(403),
                })
            } else {
                LiveCustodyRoleCheck::Blocked(RoostUploadOutcome::Terminal {
                    reason: "e2ee_workspace_locked".to_string(),
                })
            }
        }
        super::roost_access::CustodyVerdict::Plaintext => {
            if live_read_only_role {
                LiveCustodyRoleCheck::Blocked(RoostUploadOutcome::WriteBlocked {
                    reason: "workspace_read_only".to_string(),
                    http_status: Some(403),
                })
            } else {
                LiveCustodyRoleCheck::Writable(None)
            }
        }
        super::roost_access::CustodyVerdict::Active(
            state @ E2eeStateV2::Unlocked {
                can_seal_writes: true,
                ..
            },
        ) => {
            if live_read_only_role {
                LiveCustodyRoleCheck::Blocked(RoostUploadOutcome::WriteBlocked {
                    reason: "workspace_read_only".to_string(),
                    http_status: Some(403),
                })
            } else {
                LiveCustodyRoleCheck::Writable(Some(state))
            }
        }
        super::roost_access::CustodyVerdict::Active(_) => {
            LiveCustodyRoleCheck::Blocked(RoostUploadOutcome::Terminal {
                reason: "e2ee_workspace_locked".to_string(),
            })
        }
    }
}

fn outcome_from_blocked_decision_sync(
    decision: RoostBlockedSyncDecision,
    remote_paused: bool,
    last_error: Option<&str>,
    read_only_role: bool,
) -> RoostUploadOutcome {
    match decision {
        RoostBlockedSyncDecision::UnrelatedRoomsOnly => {
            if remote_paused {
                RoostUploadOutcome::OfflineOrTimeout {
                    reason: last_error
                        .map(ToOwned::to_owned)
                        .or_else(|| Some("sync_paused".to_string())),
                }
            } else {
                RoostUploadOutcome::Confirmed
            }
        }
        RoostBlockedSyncDecision::Terminal { reason, sync_state } => {
            let canonical = super::roost_access::canonicalize_forbidden_code(
                &reason,
                sync_state.http_status == Some(403) || read_only_role,
            );
            if matches!(
                canonical.as_str(),
                "e2ee_upgrade_required" | "e2ee_device_revoked" | "e2ee_workspace_locked"
            ) {
                RoostUploadOutcome::Terminal { reason: canonical }
            } else {
                RoostUploadOutcome::WriteBlocked {
                    reason: canonical,
                    http_status: sync_state.http_status,
                }
            }
        }
        RoostBlockedSyncDecision::TransientRetrying { reason, .. } => {
            RoostUploadOutcome::OfflineOrTimeout {
                reason: Some(reason),
            }
        }
        RoostBlockedSyncDecision::ReadAllowedWriteBlocked { reason, .. } => {
            let canonical = super::roost_access::canonicalize_forbidden_code(&reason, true);
            RoostUploadOutcome::WriteBlocked {
                reason: canonical,
                http_status: Some(403),
            }
        }
    }
}

async fn outcome_from_blocked_decision(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    decision: RoostBlockedSyncDecision,
    remote_paused: bool,
    last_error: Option<&str>,
    read_only_role: bool,
) -> RoostUploadOutcome {
    match decision {
        RoostBlockedSyncDecision::Terminal { reason, sync_state } => {
            let canonical = super::roost_access::resolve_canonical_forbidden_reason(
                runtime,
                ws,
                &reason,
                sync_state.http_status == Some(403),
            )
            .await;
            if matches!(
                canonical.as_str(),
                "e2ee_upgrade_required" | "e2ee_device_revoked" | "e2ee_workspace_locked"
            ) {
                RoostUploadOutcome::Terminal { reason: canonical }
            } else {
                RoostUploadOutcome::WriteBlocked {
                    reason: canonical,
                    http_status: sync_state.http_status,
                }
            }
        }
        other => {
            outcome_from_blocked_decision_sync(other, remote_paused, last_error, read_only_role)
        }
    }
}

fn upload_outcome_from_canonical_forbidden(reason: String) -> RoostUploadOutcome {
    if matches!(
        reason.as_str(),
        "e2ee_upgrade_required" | "e2ee_device_revoked" | "e2ee_workspace_locked"
    ) {
        RoostUploadOutcome::Terminal { reason }
    } else if reason == "e2ee_sealing_held" {
        RoostUploadOutcome::WriteBlocked {
            reason,
            http_status: None,
        }
    } else {
        RoostUploadOutcome::WriteBlocked {
            reason,
            http_status: Some(403),
        }
    }
}

async fn resolve_offline_upload_outcome(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
) -> RoostUploadOutcome {
    if is_workspace_receive_halted(runtime, ns, ws) {
        let reason = resolve_terminal_receive_halted_reason(runtime, ws).await;
        return RoostUploadOutcome::Terminal { reason };
    }
    match evaluate_live_custody_and_role(runtime, ns, ws, false).await {
        LiveCustodyRoleCheck::Blocked(outcome) => outcome,
        LiveCustodyRoleCheck::RetryAfterE2eeRefresh => RoostUploadOutcome::Terminal {
            reason: "e2ee_workspace_locked".to_string(),
        },
        LiveCustodyRoleCheck::Writable(_) => RoostUploadOutcome::OfflineOrTimeout {
            reason: Some(
                if runtime.is_running() {
                    "offline"
                } else {
                    "client_stopped"
                }
                .to_string(),
            ),
        },
    }
}

/// Runs a bounded `ns.sync_rooms(target_rooms, Some(DEFAULT_REMOTE_ID), false)` upload check
/// aligned with Electron `native-roost-client.ts` (`REQ-WRITE-22`), failing closed on
/// `remote_status` errors, missing remote status, paused remote, unattributed blocks,
/// `ReceiveHalted`, stopped/offline mode, live custody/`ReadOnlyRole` restrictions, or
/// target-room blocks while isolating unrelated blocked sibling rooms.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn confirm_room_upload_bounded(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    target_rooms: &[RoomKey],
    remote_configured: bool,
    timeout_ms: u64,
) -> RoostUploadOutcome {
    Box::pin(confirm_room_upload_bounded_inner(
        runtime,
        ns,
        ws,
        sid,
        target_rooms,
        remote_configured,
        timeout_ms,
    ))
    .await
}

async fn confirm_room_upload_bounded_inner(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    target_rooms: &[RoomKey],
    remote_configured: bool,
    timeout_ms: u64,
) -> RoostUploadOutcome {
    if !remote_configured {
        // Check `ReceiveHalted`, stopped/offline mode, and live E2EE custody/role strictly BEFORE
        // checking `!runtime.remote_streams_configured()`, because both `RuntimePhase::Stopped`
        // and `ConnectivityMode::OfflineLocalOnly` have no remote URL and MUST fail closed.
        if is_workspace_receive_halted(runtime, ns, ws) {
            let reason = resolve_terminal_receive_halted_reason(runtime, ws).await;
            return RoostUploadOutcome::Terminal { reason };
        }
        if runtime.read_only_offline() {
            return resolve_offline_upload_outcome(runtime, ns, ws).await;
        }
        return match evaluate_live_custody_and_role(runtime, ns, ws, false).await {
            LiveCustodyRoleCheck::Blocked(outcome) => outcome,
            LiveCustodyRoleCheck::RetryAfterE2eeRefresh => RoostUploadOutcome::Terminal {
                reason: "e2ee_workspace_locked".to_string(),
            },
            LiveCustodyRoleCheck::Writable(_) => {
                if is_workspace_receive_halted(runtime, ns, ws) {
                    let reason = resolve_terminal_receive_halted_reason(runtime, ws).await;
                    RoostUploadOutcome::Terminal { reason }
                } else if !runtime.is_running() {
                    RoostUploadOutcome::OfflineOrTimeout {
                        reason: Some("client_stopped".to_string()),
                    }
                } else if runtime.read_only_offline() {
                    resolve_offline_upload_outcome(runtime, ns, ws).await
                } else if !runtime.remote_streams_configured() {
                    RoostUploadOutcome::Confirmed
                } else {
                    RoostUploadOutcome::OfflineOrTimeout {
                        reason: Some("workspace_remote_degraded".to_string()),
                    }
                }
            }
        };
    }

    let encrypted = matches!(
        runtime.e2ee_engine().workspace_security_mode(ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );
    let mut e2ee_state =
        match super::roost_access::resolve_e2ee_custody_state(runtime.e2ee_engine().as_ref(), ws)
            .await
        {
            super::roost_access::CustodyVerdict::Plaintext => None,
            super::roost_access::CustodyVerdict::Active(state) => Some(state),
            super::roost_access::CustodyVerdict::Terminal { reason, .. } => {
                return RoostUploadOutcome::Terminal { reason };
            }
        };
    if is_workspace_receive_halted(runtime, ns, ws) {
        let reason = resolve_terminal_receive_halted_reason(runtime, ws).await;
        return RoostUploadOutcome::Terminal { reason };
    }
    if runtime.read_only_offline() {
        return resolve_offline_upload_outcome(runtime, ns, ws).await;
    }
    let live_read_only_role = runtime.role_policy_for(ws) == WorkspaceRolePolicy::ReadOnlyRole;
    match e2ee_state.as_ref() {
        Some(E2eeStateV2::AwaitingKeys { .. }) if live_read_only_role => {
            return RoostUploadOutcome::Terminal {
                reason: "e2ee_workspace_locked".to_string(),
            };
        }
        _ if live_read_only_role => {
            return RoostUploadOutcome::WriteBlocked {
                reason: "workspace_read_only".to_string(),
                http_status: Some(403),
            };
        }
        Some(E2eeStateV2::Unlocked {
            can_seal_writes: false,
            ..
        }) => {
            return RoostUploadOutcome::Terminal {
                reason: "e2ee_workspace_locked".to_string(),
            };
        }
        Some(
            E2eeStateV2::Unlocked {
                can_seal_writes: true,
                ..
            }
            | E2eeStateV2::AwaitingKeys { .. }
            | E2eeStateV2::SealingHeld { .. },
        )
        | None => {}
        Some(_) => {
            return RoostUploadOutcome::Terminal {
                reason: "e2ee_workspace_locked".to_string(),
            };
        }
    }

    for attempt in 0..2u8 {
        // A foreground write shares the outbox with rejected inputs, just like recovery.
        for room in target_rooms
            .iter()
            .filter(|room| room.kind == RoomKind::RoostStream)
        {
            if !matches!(
                tokio::time::timeout(
                    Duration::from_millis(timeout_ms.max(1)),
                    roost_supersessions_sealed(&ns.roost(room.id.clone())),
                )
                .await,
                Ok(Ok(true))
            ) {
                if is_workspace_receive_halted(runtime, ns, ws) {
                    let reason = resolve_terminal_receive_halted_reason(runtime, ws).await;
                    return RoostUploadOutcome::Terminal { reason };
                }
                return RoostUploadOutcome::OfflineOrTimeout { reason: None };
            }
        }
        let allow_e2ee_refresh = encrypted && attempt == 0;
        let sync_res = tokio::time::timeout(
            Duration::from_millis(timeout_ms.max(1)),
            ns.sync_rooms(target_rooms.to_vec(), Some(DEFAULT_REMOTE_ID), false),
        )
        .await;

        let step = match sync_res {
            Err(_elapsed) => {
                match evaluate_live_custody_and_role(runtime, ns, ws, allow_e2ee_refresh).await {
                    LiveCustodyRoleCheck::Blocked(outcome) => VerifyUploadStep::Done(outcome),
                    LiveCustodyRoleCheck::RetryAfterE2eeRefresh => {
                        VerifyUploadStep::RetryAfterE2eeRefresh
                    }
                    LiveCustodyRoleCheck::Writable(_) => {
                        if runtime.read_only_offline() {
                            VerifyUploadStep::Done(
                                resolve_offline_upload_outcome(runtime, ns, ws).await,
                            )
                        } else {
                            VerifyUploadStep::Done(RoostUploadOutcome::OfflineOrTimeout {
                                reason: Some("roost_upload_timeout".to_string()),
                            })
                        }
                    }
                }
            }
            Ok(Err(ClientError::Rpc(RepoError::ReceiveHalted { .. }))) => {
                ns.set_receive_halted(true);
                let reason = resolve_terminal_receive_halted_reason(runtime, ws).await;
                VerifyUploadStep::Done(RoostUploadOutcome::Terminal { reason })
            }
            Ok(Err(raw)) => {
                classify_sync_client_error(
                    runtime,
                    ns,
                    ws,
                    target_rooms,
                    e2ee_state.as_ref(),
                    allow_e2ee_refresh,
                    raw,
                )
                .await
            }
            Ok(Ok(report)) => {
                verify_remote_upload_confirmed(
                    runtime,
                    ns,
                    ws,
                    target_rooms,
                    e2ee_state.as_ref(),
                    report.blocked_rooms,
                    allow_e2ee_refresh,
                )
                .await
            }
        };

        match step {
            VerifyUploadStep::Done(outcome) => return outcome,
            VerifyUploadStep::RetryAfterE2eeRefresh => {
                match tokio::time::timeout(
                    Duration::from_millis(ROOST_E2EE_CATCHUP_TIMEOUT_MS),
                    runtime
                        .e2ee_engine()
                        .execute_s5_rpc("e2eeRefresh", json!({ "workspaceId": ws.0 })),
                )
                .await
                {
                    Ok(Ok(_)) => {}
                    Ok(Err(err)) => {
                        lody_telemetry::tracing::debug!(
                            workspace_id = %ws.0,
                            session_id = %sid.0,
                            error = %err.message,
                            "bounded e2eeRefresh during upload confirmation failed"
                        );
                    }
                    Err(_elapsed) => {
                        lody_telemetry::tracing::debug!(
                            workspace_id = %ws.0,
                            session_id = %sid.0,
                            "bounded e2eeRefresh during upload confirmation timed out"
                        );
                    }
                }
                e2ee_state = match super::roost_access::resolve_e2ee_custody_state(
                    runtime.e2ee_engine().as_ref(),
                    ws,
                )
                .await
                {
                    super::roost_access::CustodyVerdict::Plaintext => None,
                    super::roost_access::CustodyVerdict::Active(state) => Some(state),
                    super::roost_access::CustodyVerdict::Terminal { reason, .. } => {
                        return RoostUploadOutcome::Terminal { reason };
                    }
                };
            }
        }
    }

    RoostUploadOutcome::OfflineOrTimeout {
        reason: Some("roost_upload_unconfirmed".to_string()),
    }
}

#[allow(clippy::too_many_arguments)]
async fn classify_sync_client_error(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    target_rooms: &[RoomKey],
    e2ee_state: Option<&E2eeStateV2>,
    allow_e2ee_refresh: bool,
    raw: ClientError,
) -> VerifyUploadStep {
    if is_workspace_receive_halted(runtime, ns, ws) {
        let reason = resolve_terminal_receive_halted_reason(runtime, ws).await;
        return VerifyUploadStep::Done(RoostUploadOutcome::Terminal { reason });
    }
    if let ClientError::Rpc(RepoError::ProtectionBlocked {
        kind: ProtectFailureKind::UnknownKey | ProtectFailureKind::MissingProvider,
        message,
        ..
    }) = raw
    {
        return match evaluate_live_custody_and_role(runtime, ns, ws, allow_e2ee_refresh).await {
            LiveCustodyRoleCheck::Blocked(outcome) => VerifyUploadStep::Done(outcome),
            LiveCustodyRoleCheck::RetryAfterE2eeRefresh => VerifyUploadStep::RetryAfterE2eeRefresh,
            LiveCustodyRoleCheck::Writable(_) => {
                VerifyUploadStep::Done(RoostUploadOutcome::OfflineOrTimeout {
                    reason: Some(message),
                })
            }
        };
    }
    let is_http_403 = is_streams_http_403_client_err(&raw);
    let mapped = map_client_err(raw);
    if is_http_403 || mapped.kind == PortErrorKind::Forbidden {
        let reason = super::roost_access::resolve_canonical_forbidden_reason(
            runtime,
            ws,
            &mapped.message,
            is_http_403,
        )
        .await;
        return VerifyUploadStep::Done(upload_outcome_from_canonical_forbidden(reason));
    }

    let remote_status = ns
        .remote_status(Some(DEFAULT_REMOTE_ID))
        .await
        .ok()
        .and_then(|statuses| {
            let status = find_workspace_remote_status(ws, &statuses)?.clone();
            Some((statuses, status))
        });
    if is_workspace_receive_halted(runtime, ns, ws) {
        let reason = resolve_terminal_receive_halted_reason(runtime, ws).await;
        return VerifyUploadStep::Done(RoostUploadOutcome::Terminal { reason });
    }
    if let Some((_, ref status)) = remote_status
        && status.health == RemoteHealthState::WriteDenied
    {
        let reason = super::roost_access::resolve_canonical_forbidden_reason(
            runtime,
            ws,
            status.last_error.as_deref().unwrap_or(&mapped.message),
            true,
        )
        .await;
        return VerifyUploadStep::Done(upload_outcome_from_canonical_forbidden(reason));
    }

    let live_e2ee_state =
        match evaluate_live_custody_and_role(runtime, ns, ws, allow_e2ee_refresh).await {
            LiveCustodyRoleCheck::Blocked(outcome) => return VerifyUploadStep::Done(outcome),
            LiveCustodyRoleCheck::RetryAfterE2eeRefresh => {
                return VerifyUploadStep::RetryAfterE2eeRefresh;
            }
            LiveCustodyRoleCheck::Writable(state) => state,
        };
    let effective_e2ee_state = live_e2ee_state.as_ref().or(e2ee_state);

    if let Some((ref statuses, ref status)) = remote_status {
        let target_blocked = status
            .blocked_rooms
            .iter()
            .any(|b| target_rooms.contains(&b.room));
        if target_blocked {
            let decision = classify_blocked_sync_decision_for_rooms(
                ws,
                target_rooms,
                statuses,
                effective_e2ee_state,
                false,
                status.blocked_rooms.len().max(1),
                allow_e2ee_refresh,
            );
            if matches!(
                decision,
                RoostBlockedSyncDecision::TransientRetrying {
                    should_refresh_e2ee: true,
                    ..
                }
            ) && allow_e2ee_refresh
            {
                return VerifyUploadStep::RetryAfterE2eeRefresh;
            }
            return VerifyUploadStep::Done(
                outcome_from_blocked_decision(
                    runtime,
                    ws,
                    decision,
                    status.paused,
                    status.last_error.as_deref(),
                    false,
                )
                .await,
            );
        }
        if status.paused
            || matches!(
                status.health,
                RemoteHealthState::AuthRequired
                    | RemoteHealthState::Retrying
                    | RemoteHealthState::Paused
            )
        {
            return VerifyUploadStep::Done(RoostUploadOutcome::OfflineOrTimeout {
                reason: Some(
                    status
                        .last_error
                        .clone()
                        .unwrap_or_else(|| mapped.message.clone()),
                ),
            });
        }
    }
    VerifyUploadStep::Done(RoostUploadOutcome::OfflineOrTimeout {
        reason: Some(mapped.message),
    })
}

/// Fail-closed Electron-aligned verification (`native-roost-client.ts:1716-1757`) executed after
/// every `sync_rooms(..., false)` `Ok(report)` result regardless of `report.blocked_rooms`.
#[allow(clippy::too_many_arguments)]
async fn verify_remote_upload_confirmed(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    target_rooms: &[RoomKey],
    e2ee_state: Option<&E2eeStateV2>,
    report_blocked_rooms: usize,
    allow_e2ee_refresh: bool,
) -> VerifyUploadStep {
    if is_workspace_receive_halted(runtime, ns, ws) {
        let reason = resolve_terminal_receive_halted_reason(runtime, ws).await;
        return VerifyUploadStep::Done(RoostUploadOutcome::Terminal { reason });
    }
    let statuses_res = ns.remote_status(Some(DEFAULT_REMOTE_ID)).await;
    if is_workspace_receive_halted(runtime, ns, ws) {
        let reason = resolve_terminal_receive_halted_reason(runtime, ws).await;
        return VerifyUploadStep::Done(RoostUploadOutcome::Terminal { reason });
    }
    if let Ok(ref statuses) = statuses_res
        && let Some(status) = find_workspace_remote_status(ws, statuses)
        && status.health == RemoteHealthState::WriteDenied
    {
        let reason = super::roost_access::resolve_canonical_forbidden_reason(
            runtime,
            ws,
            status.last_error.as_deref().unwrap_or(""),
            true,
        )
        .await;
        return VerifyUploadStep::Done(upload_outcome_from_canonical_forbidden(reason));
    }

    let live_e2ee_state =
        match evaluate_live_custody_and_role(runtime, ns, ws, allow_e2ee_refresh).await {
            LiveCustodyRoleCheck::Blocked(outcome) => return VerifyUploadStep::Done(outcome),
            LiveCustodyRoleCheck::RetryAfterE2eeRefresh => {
                return VerifyUploadStep::RetryAfterE2eeRefresh;
            }
            LiveCustodyRoleCheck::Writable(state) => state,
        };
    let effective_e2ee_state = live_e2ee_state.as_ref().or(e2ee_state);

    let statuses = match statuses_res {
        Ok(statuses) => statuses,
        Err(err) => {
            return VerifyUploadStep::Done(RoostUploadOutcome::OfflineOrTimeout {
                reason: Some(map_client_err(err).message),
            });
        }
    };
    let Some(status) = find_workspace_remote_status(ws, &statuses) else {
        return VerifyUploadStep::Done(RoostUploadOutcome::OfflineOrTimeout {
            reason: Some("remote_status_missing".to_string()),
        });
    };
    if status.paused || status.health == RemoteHealthState::Paused {
        return VerifyUploadStep::Done(RoostUploadOutcome::OfflineOrTimeout {
            reason: status
                .last_error
                .clone()
                .or_else(|| Some("sync_paused".to_string())),
        });
    }
    let target_blocked = status
        .blocked_rooms
        .iter()
        .any(|b| target_rooms.contains(&b.room));
    if target_blocked {
        let allow_unauth_refresh =
            allow_e2ee_refresh && status.health != RemoteHealthState::WriteDenied;
        let decision = classify_blocked_sync_decision_for_rooms(
            ws,
            target_rooms,
            &statuses,
            effective_e2ee_state,
            false,
            report_blocked_rooms.max(status.blocked_rooms.len()).max(1),
            allow_unauth_refresh,
        );
        if matches!(
            decision,
            RoostBlockedSyncDecision::TransientRetrying {
                should_refresh_e2ee: true,
                ..
            }
        ) && allow_e2ee_refresh
        {
            return VerifyUploadStep::RetryAfterE2eeRefresh;
        }
        return VerifyUploadStep::Done(
            outcome_from_blocked_decision(
                runtime,
                ws,
                decision,
                status.paused,
                status.last_error.as_deref(),
                false,
            )
            .await,
        );
    }
    match status.health {
        RemoteHealthState::WriteDenied => {
            let reason = super::roost_access::resolve_canonical_forbidden_reason(
                runtime,
                ws,
                status.last_error.as_deref().unwrap_or(""),
                true,
            )
            .await;
            return VerifyUploadStep::Done(upload_outcome_from_canonical_forbidden(reason));
        }
        RemoteHealthState::AuthRequired => {
            return VerifyUploadStep::Done(RoostUploadOutcome::OfflineOrTimeout {
                reason: status
                    .last_error
                    .clone()
                    .or_else(|| Some("auth_required".to_string())),
            });
        }
        RemoteHealthState::Retrying => {
            return VerifyUploadStep::Done(RoostUploadOutcome::OfflineOrTimeout {
                reason: status
                    .last_error
                    .clone()
                    .or_else(|| Some("sync_retrying".to_string())),
            });
        }
        RemoteHealthState::Paused => {
            return VerifyUploadStep::Done(RoostUploadOutcome::OfflineOrTimeout {
                reason: status
                    .last_error
                    .clone()
                    .or_else(|| Some("sync_paused".to_string())),
            });
        }
        RemoteHealthState::ProtectionBlocked if status.blocked_rooms.is_empty() => {
            return VerifyUploadStep::Done(RoostUploadOutcome::OfflineOrTimeout {
                reason: status
                    .last_error
                    .clone()
                    .or_else(|| Some("e2ee_key_pending".to_string())),
            });
        }
        RemoteHealthState::Idle
        | RemoteHealthState::CatchingUp
        | RemoteHealthState::Current
        | RemoteHealthState::ProtectionBlocked => {}
    }
    if report_blocked_rooms > 0 && status.blocked_rooms.is_empty() {
        return VerifyUploadStep::Done(RoostUploadOutcome::OfflineOrTimeout {
            reason: Some("roost_upload_blocked_unattributed".to_string()),
        });
    }
    if is_workspace_receive_halted(runtime, ns, ws) {
        let reason = resolve_terminal_receive_halted_reason(runtime, ws).await;
        return VerifyUploadStep::Done(RoostUploadOutcome::Terminal { reason });
    }
    VerifyUploadStep::Done(RoostUploadOutcome::Confirmed)
}
