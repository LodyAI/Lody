//! Fail-closed remote upload confirmation (`confirm_room_upload_bounded`) aligned with
//! Electron `native-roost-client.ts` (`REQ-WRITE-22`), with unified `ReceiveHalted`,
//! live E2EE custody, and `ReadOnlyRole` precedence across every sync outcome arm.

use std::time::Duration;

use lody_ports::{PortErrorKind, SessionId, WorkspaceId, WorkspaceSecurityMode};
use loro_repo_client::loro_repo_types::{
    ProtectFailureKind, RemoteHealthState, RepoError, RoomKey,
};
use loro_repo_client::{ClientError, Namespace};
use serde_json::json;

use crate::e2ee::E2eeStateV2;
use crate::error::{is_streams_http_403_client_err, map_client_err};
use crate::port::WorkspaceRolePolicy;
use crate::rooms::DEFAULT_REMOTE_ID;
use crate::runtime::LodyClientRuntime;
use crate::session_sync_recovery::find_workspace_remote_status;
use crate::session_sync_roost::{
    ROOST_E2EE_CATCHUP_TIMEOUT_MS, RoostBlockedSyncDecision,
    classify_blocked_sync_decision_for_rooms,
};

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

enum VerifyUploadStep {
    Done(RoostUploadOutcome),
    RetryAfterE2eeRefresh,
}

enum LiveCustodyRoleCheck {
    Writable(Option<E2eeStateV2>),
    RetryAfterE2eeRefresh,
    Blocked(RoostUploadOutcome),
}

use super::roost_access::resolve_terminal_receive_halted_reason;

fn is_workspace_receive_halted(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
) -> bool {
    if ns.is_receive_halted() {
        runtime.sync_workspace_receive_halted_from_ns(ws, ns);
        return true;
    }
    runtime.is_workspace_receive_halted(ws)
}

/// Unified live `ReceiveHalted` -> E2EE custody -> `ReadOnlyRole` precedence gate shared across
/// offline, timeout, sync-error, and post-sync verification paths.
///
/// Precedence:
/// 1. `ns.is_receive_halted()` -> `Terminal` (preserving higher `CustodyVerdict::Terminal` ahead
///    of `"e2ee_upgrade_required"`).
/// 2. `CustodyVerdict::Terminal` -> `Terminal`.
/// 3. `AwaitingKeys` -> `RetryAfterE2eeRefresh` when `allow_e2ee_refresh && !offline && !guest`,
///    otherwise `Terminal("e2ee_workspace_locked")`.
/// 4. `SealingHeld` -> `WriteBlocked("workspace_read_only", Some(403))` for `ReadOnlyRole`,
///    `RetryAfterE2eeRefresh` when `allow_e2ee_refresh && !offline`, otherwise
///    `WriteBlocked("e2ee_sealing_held", None)`.
/// 5. `Unlocked { can_seal_writes: false }` -> `WriteBlocked("workspace_read_only", Some(403))`
///    for `ReadOnlyRole`, otherwise `Terminal("e2ee_workspace_locked")`.
/// 6. `Plaintext` / `Unlocked { can_seal_writes: true }` -> `WriteBlocked("workspace_read_only",
///    Some(403))` for `ReadOnlyRole`, otherwise `Writable`.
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

pub(crate) fn outcome_from_blocked_decision_sync(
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
            reason: Some("offline".to_string()),
        },
    }
}

/// Runs a bounded `ns.sync_rooms(target_rooms, Some(DEFAULT_REMOTE_ID), false)` upload check
/// aligned with Electron `native-roost-client.ts` (`REQ-WRITE-22`), failing closed on
/// `remote_status` errors, missing remote status, paused remote, unattributed blocks,
/// `ReceiveHalted`, live custody/`ReadOnlyRole` restrictions, or target-room blocks while
/// isolating unrelated blocked sibling rooms.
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
    if !remote_configured {
        if !runtime.remote_streams_configured() {
            return RoostUploadOutcome::Confirmed;
        }
        // Cloud-synced workspace with unattached remote (offline or `WorkspaceRemoteState::Degraded`):
        // run the exact live `ReceiveHalted`, offline, custody, `ReadOnlyRole`, and `SealingHeld`
        // checks before returning `OfflineOrTimeout("workspace_remote_degraded")`.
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
                if runtime.read_only_offline() {
                    resolve_offline_upload_outcome(runtime, ns, ws).await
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
    if is_workspace_receive_halted(runtime, ns, ws) {
        let reason = resolve_terminal_receive_halted_reason(runtime, ws).await;
        return RoostUploadOutcome::Terminal { reason };
    }
    if runtime.read_only_offline() {
        return resolve_offline_upload_outcome(runtime, ns, ws).await;
    }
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
                runtime.mark_workspace_receive_halted(ws);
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
                if is_workspace_receive_halted(runtime, ns, ws) {
                    let reason = resolve_terminal_receive_halted_reason(runtime, ws).await;
                    return RoostUploadOutcome::Terminal { reason };
                }
                if runtime.read_only_offline() {
                    return resolve_offline_upload_outcome(runtime, ns, ws).await;
                }
                match evaluate_live_custody_and_role(runtime, ns, ws, false).await {
                    LiveCustodyRoleCheck::Blocked(outcome) => return outcome,
                    LiveCustodyRoleCheck::RetryAfterE2eeRefresh => {
                        return RoostUploadOutcome::Terminal {
                            reason: "e2ee_workspace_locked".to_string(),
                        };
                    }
                    LiveCustodyRoleCheck::Writable(next_state) => {
                        e2ee_state = next_state;
                    }
                }
                if is_workspace_receive_halted(runtime, ns, ws) {
                    let reason = resolve_terminal_receive_halted_reason(runtime, ws).await;
                    return RoostUploadOutcome::Terminal { reason };
                }
                if runtime.read_only_offline() {
                    return resolve_offline_upload_outcome(runtime, ns, ws).await;
                }
                if runtime.role_policy_for(ws) == WorkspaceRolePolicy::ReadOnlyRole {
                    return RoostUploadOutcome::WriteBlocked {
                        reason: "workspace_read_only".to_string(),
                        http_status: Some(403),
                    };
                }
            }
        }
    }

    RoostUploadOutcome::OfflineOrTimeout {
        reason: Some("roost_upload_unconfirmed".to_string()),
    }
}

fn upload_outcome_from_canonical_forbidden(reason: String) -> RoostUploadOutcome {
    if matches!(
        reason.as_str(),
        "e2ee_upgrade_required" | "e2ee_device_revoked" | "e2ee_workspace_locked"
    ) {
        RoostUploadOutcome::Terminal { reason }
    } else {
        RoostUploadOutcome::WriteBlocked {
            reason,
            http_status: Some(403),
        }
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
    // HTTP 401 / expired sync token and non-403 transport/retry errors are transient
    // (token refresh / backoff recovers them), matching Invariant 5 and `session_sync_roost.rs`.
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
    if runtime.role_policy_for(ws) == WorkspaceRolePolicy::ReadOnlyRole {
        return VerifyUploadStep::Done(RoostUploadOutcome::WriteBlocked {
            reason: "workspace_read_only".to_string(),
            http_status: Some(403),
        });
    }
    if runtime.read_only_offline() {
        return VerifyUploadStep::Done(resolve_offline_upload_outcome(runtime, ns, ws).await);
    }
    VerifyUploadStep::Done(RoostUploadOutcome::Confirmed)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    use async_trait::async_trait;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortResult, SessionId,
        StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
    };
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, ProtectFailureKind, RemoteHealthState, RemoteStatus,
        RepoError, RoomKey, RpcResult, ServerMessage, TxId, decode_json_body,
        encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use parking_lot::Mutex;
    use serde_json::{Value, json};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    use super::*;
    use crate::e2ee::{ClientE2eeEngine, E2eeStateV2};
    use crate::host_bridge::ClientHostBridge;
    use crate::port::{ClientStartConfig, LodyClientPort, WorkspaceRolePolicy};
    use crate::rooms::{DEFAULT_REMOTE_ID, session_doc_id};
    use crate::util::random_uuid_v4;

    struct DummyBackend {
        profile: ServerProfile,
    }
    #[async_trait]
    impl AuthAndAccessPort for DummyBackend {
        async fn verify_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        async fn verify_delegated_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        async fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
            Ok(())
        }
        async fn current_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(Some(UserId("user-1".to_string())))
        }
    }
    #[async_trait]
    impl StreamsTokenPort for DummyBackend {
        async fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
        async fn mint_streams_sync_token_with_host_auth(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
    }
    impl LodyControlBackend for DummyBackend {
        fn profile(&self) -> &ServerProfile {
            &self.profile
        }
        fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
            self
        }
        fn streams_tokens(&self) -> &dyn StreamsTokenPort {
            self
        }
    }
    struct DummyBridge;
    #[async_trait]
    impl ClientHostBridge for DummyBridge {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("tok-r9".to_string()))
        }
    }

    struct FlippingE2ee {
        mode: Mutex<WorkspaceSecurityMode>,
        state: Mutex<Option<E2eeStateV2>>,
        next_after_sync: Mutex<Option<E2eeStateV2>>,
        refresh_calls: AtomicUsize,
    }
    impl FlippingE2ee {
        fn new(mode: WorkspaceSecurityMode, state: Option<E2eeStateV2>) -> Self {
            Self {
                mode: Mutex::new(mode),
                state: Mutex::new(state),
                next_after_sync: Mutex::new(None),
                refresh_calls: AtomicUsize::new(0),
            }
        }
        fn apply_mid_sync_flip(&self) {
            if let Some(next) = self.next_after_sync.lock().take() {
                *self.state.lock() = Some(next);
            }
        }
    }
    #[async_trait]
    impl ClientE2eeEngine for FlippingE2ee {
        fn pinned_mode(&self, _: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
            Some(self.mode.lock().clone())
        }
        fn verify_and_pin_mode(
            &self,
            _: &WorkspaceId,
            m: &WorkspaceSecurityMode,
        ) -> PortResult<()> {
            *self.mode.lock() = m.clone();
            Ok(())
        }
        async fn state_v2(&self, _: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
            Ok(self.state.lock().clone())
        }
        async fn seal_outbound_bytes(&self, _: &WorkspaceId, b: &[u8]) -> PortResult<Vec<u8>> {
            Ok(b.to_vec())
        }
        async fn open_inbound_bytes(&self, _: &WorkspaceId, b: &[u8]) -> PortResult<Vec<u8>> {
            Ok(b.to_vec())
        }
        async fn execute_s5_rpc(&self, method: &str, _: Value) -> PortResult<Value> {
            if method == "e2eeRefresh" {
                self.refresh_calls.fetch_add(1, Ordering::SeqCst);
                return Ok(json!({ "ok": true }));
            }
            Err(PortError::capability_unavailable(method))
        }
    }

    #[derive(Clone, Copy)]
    enum SyncBehavior {
        Retrying503,
        Paused,
        AuthRequired401,
        ProtectionBlockedEmpty,
        Timeout,
        ClientTransportErr,
        ClientUnknownKeyErr,
    }

    fn test_profile() -> ServerProfile {
        ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-r9-upload".to_string(),
                control_api_url: "https://api.lody.ai/api".to_string(),
                auth_issuer_url: "https://api.lody.ai".to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: Some("https://streams.lody.ai".to_string()),
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        }
    }

    #[tokio::test]
    async fn r9_p1_3_offline_receive_halted_precedence_over_sealing_held_awaiting_keys_and_unlocked_readonly()
     {
        let ws = WorkspaceId("ws-r9-offline-halt".to_string());
        let sid = SessionId("91919191-9191-4919-8919-919191919101".to_string());
        let doc_room = RoomKey::doc(session_doc_id(&sid));
        let enc_mode = WorkspaceSecurityMode::Encrypted {
            genesis_hash: "bb".repeat(32),
        };

        for (label, state, role, expected_reason) in [
            (
                "sealing_held_guest",
                E2eeStateV2::SealingHeld {
                    workspace_id: ws.clone(),
                    epoch: Some(1),
                },
                WorkspaceRolePolicy::ReadOnlyRole,
                "e2ee_upgrade_required",
            ),
            (
                "sealing_held_writer",
                E2eeStateV2::SealingHeld {
                    workspace_id: ws.clone(),
                    epoch: Some(1),
                },
                WorkspaceRolePolicy::ReadWrite,
                "e2ee_upgrade_required",
            ),
            (
                "awaiting_keys",
                E2eeStateV2::AwaitingKeys {
                    workspace_id: ws.clone(),
                    epoch: Some(1),
                },
                WorkspaceRolePolicy::ReadWrite,
                "e2ee_upgrade_required",
            ),
            (
                "unlocked_cannot_seal_guest",
                E2eeStateV2::Unlocked {
                    workspace_id: ws.clone(),
                    genesis_hash: "bb".repeat(32),
                    epoch: Some(1),
                    can_seal_writes: false,
                    installed_epochs: vec![1],
                    write_grace_deadline_ms: None,
                },
                WorkspaceRolePolicy::ReadOnlyRole,
                "e2ee_upgrade_required",
            ),
            (
                "pending_wipe_wins_ahead_of_receive_halted",
                E2eeStateV2::PendingWipe {
                    workspace_id: ws.clone(),
                    wiped_reason: "revoked".to_string(),
                },
                WorkspaceRolePolicy::ReadOnlyRole,
                "e2ee_device_revoked",
            ),
        ] {
            let (client_io, server_io) = duplex(64 * 1024);
            let ws_name = ws.0.clone();
            let server = tokio::spawn(async move {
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
                    let reply = ServerMessage::Err {
                        req_id: env.req_id,
                        error: RepoError::ReceiveHalted {
                            namespace: ws_name.clone(),
                        },
                    };
                    if let Ok(frame) = encode_length_prefixed(&reply)
                        && (writer.write_all(&frame).await.is_err()
                            || writer.flush().await.is_err())
                    {
                        break;
                    }
                }
            });

            let repo_client = RepoClient::new(
                Box::new(FramedStreamTransport::new(client_io)),
                ClientOptions::default(),
            );
            let e2ee = Arc::new(FlippingE2ee::new(enc_mode.clone(), Some(state)));
            let profile = test_profile();
            let runtime = LodyClientRuntime::new(
                repo_client.clone(),
                Arc::new(DummyBackend {
                    profile: profile.clone(),
                }),
                Arc::new(DummyBridge),
                Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
                Arc::new(VirtualClock::new(1_760_000_000_000)),
            );
            let dir = std::env::temp_dir()
                .join(format!("lody-r9-halt-{}", random_uuid_v4().expect("uuid")));
            std::fs::create_dir_all(&dir).expect("mkdir");
            runtime
                .start(ClientStartConfig {
                    server_profile: profile,
                    base_data_dir: dir.clone(),
                    initial_workspace_id: None,
                    read_only_offline: true,
                })
                .await
                .expect("start");
            runtime.set_workspace_role_policy(&ws, role);
            let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
            // Latch `ns.is_receive_halted() == true` via real `RepoError::ReceiveHalted`.
            assert!(
                ns.sync_rooms(vec![doc_room.clone()], Some(DEFAULT_REMOTE_ID), true)
                    .await
                    .is_err(),
                "{label}: ReceiveHalted sync_rooms must return Err"
            );
            assert!(ns.is_receive_halted(), "{label}: ns must be receive_halted");

            let out = confirm_room_upload_bounded(
                &runtime,
                &ns,
                &ws,
                &sid,
                std::slice::from_ref(&doc_room),
                true,
                2_000,
            )
            .await;
            assert_eq!(
                out,
                RoostUploadOutcome::Terminal {
                    reason: expected_reason.to_string(),
                },
                "{label}: offline + receive_halted must return Terminal({expected_reason})"
            );
            assert_eq!(e2ee.refresh_calls.load(Ordering::SeqCst), 0);

            server.abort();
            drop(std::fs::remove_dir_all(&dir));
        }
    }

    #[tokio::test]
    async fn r9_p1_3_live_custody_and_readonly_precedence_across_retrying_paused_timeout_and_errors()
     {
        let ws = WorkspaceId("ws-r9-live-precedence".to_string());
        let sid = SessionId("91919191-9191-4919-8919-919191919102".to_string());
        let doc_room = RoomKey::doc(session_doc_id(&sid));
        let enc_mode = WorkspaceSecurityMode::Encrypted {
            genesis_hash: "cc".repeat(32),
        };
        let unlocked_rw = E2eeStateV2::Unlocked {
            workspace_id: ws.clone(),
            genesis_hash: "cc".repeat(32),
            epoch: Some(1),
            can_seal_writes: true,
            installed_epochs: vec![1],
            write_grace_deadline_ms: None,
        };

        let run_case = |behavior: SyncBehavior,
                        mid_sync_state: Option<E2eeStateV2>,
                        mid_sync_readonly: bool| {
            let ws = ws.clone();
            let sid = sid.clone();
            let doc_room = doc_room.clone();
            let enc_mode = enc_mode.clone();
            let unlocked_rw = unlocked_rw.clone();
            async move {
                let e2ee = Arc::new(FlippingE2ee::new(enc_mode, Some(unlocked_rw)));
                *e2ee.next_after_sync.lock() = mid_sync_state;
                let flip_ro = Arc::new(AtomicBool::new(mid_sync_readonly));

                let (client_io, server_io) = duplex(64 * 1024);
                let ws_name = ws.0.clone();
                let ws_srv = ws.clone();
                let e2ee_srv = Arc::clone(&e2ee);
                let ro_srv = Arc::clone(&flip_ro);
                let rt_slot: Arc<Mutex<Option<Arc<LodyClientRuntime>>>> =
                    Arc::new(Mutex::new(None));
                let rt_srv = Arc::clone(&rt_slot);

                let server = tokio::spawn(async move {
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
                        let req_id = env.req_id;
                        let reply = match env.request {
                            ClientRequest::SyncRooms { .. } => {
                                e2ee_srv.apply_mid_sync_flip();
                                if ro_srv.swap(false, Ordering::SeqCst)
                                    && let Some(rt) = rt_srv.lock().clone()
                                {
                                    rt.set_workspace_role_policy(
                                        &ws_srv,
                                        WorkspaceRolePolicy::ReadOnlyRole,
                                    );
                                }
                                match behavior {
                                    SyncBehavior::Timeout => continue,
                                    SyncBehavior::ClientTransportErr => ServerMessage::Err {
                                        req_id,
                                        error: RepoError::Storage("http 503 backend".to_string()),
                                    },
                                    SyncBehavior::ClientUnknownKeyErr => ServerMessage::Err {
                                        req_id,
                                        error: RepoError::ProtectionBlocked {
                                            kind: ProtectFailureKind::UnknownKey,
                                            message: "missing epoch key".to_string(),
                                        },
                                    },
                                    SyncBehavior::Retrying503
                                    | SyncBehavior::Paused
                                    | SyncBehavior::AuthRequired401
                                    | SyncBehavior::ProtectionBlockedEmpty => ServerMessage::Ok {
                                        req_id,
                                        data: RpcResult::SyncReport {
                                            tx_id: TxId(1),
                                            pushed_frames: 0,
                                            pulled_frames: 0,
                                            blocked_rooms: 0,
                                        },
                                    },
                                }
                            }
                            ClientRequest::GetRemoteStatus { .. } => {
                                let (paused, health, last_error) = match behavior {
                                    SyncBehavior::Retrying503
                                    | SyncBehavior::ClientTransportErr => (
                                        false,
                                        RemoteHealthState::Retrying,
                                        Some("HTTP 503 retrying".to_string()),
                                    ),
                                    SyncBehavior::Paused => (
                                        true,
                                        RemoteHealthState::Paused,
                                        Some("sync_paused".to_string()),
                                    ),
                                    SyncBehavior::AuthRequired401 => (
                                        false,
                                        RemoteHealthState::AuthRequired,
                                        Some("HTTP 401 unauthorized".to_string()),
                                    ),
                                    SyncBehavior::ProtectionBlockedEmpty => (
                                        false,
                                        RemoteHealthState::ProtectionBlocked,
                                        Some("protection blocked".to_string()),
                                    ),
                                    SyncBehavior::Timeout | SyncBehavior::ClientUnknownKeyErr => {
                                        (false, RemoteHealthState::Current, None)
                                    }
                                };
                                ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::RemoteStatusSnapshot {
                                        statuses: vec![RemoteStatus {
                                            namespace: ws_name.clone(),
                                            remote_id: DEFAULT_REMOTE_ID.to_string(),
                                            paused,
                                            pending_outbox: 1,
                                            unsealed_outbox: 0,
                                            sealed_outbox: 1,
                                            health,
                                            last_error,
                                            blocked_rooms: Vec::new(),
                                        }],
                                    },
                                }
                            }
                            _ => ServerMessage::Ok {
                                req_id,
                                data: RpcResult::Ack {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                },
                            },
                        };
                        if let Ok(frame) = encode_length_prefixed(&reply)
                            && (writer.write_all(&frame).await.is_err()
                                || writer.flush().await.is_err())
                        {
                            break;
                        }
                    }
                });

                let repo_client = RepoClient::new(
                    Box::new(FramedStreamTransport::new(client_io)),
                    ClientOptions::default(),
                );
                let profile = test_profile();
                let runtime = Arc::new(LodyClientRuntime::new(
                    repo_client.clone(),
                    Arc::new(DummyBackend {
                        profile: profile.clone(),
                    }),
                    Arc::new(DummyBridge),
                    Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
                    Arc::new(VirtualClock::new(1_760_000_000_000)),
                ));
                *rt_slot.lock() = Some(Arc::clone(&runtime));
                let dir = std::env::temp_dir()
                    .join(format!("lody-r9-prec-{}", random_uuid_v4().expect("uuid")));
                std::fs::create_dir_all(&dir).expect("mkdir");
                runtime
                    .start(ClientStartConfig {
                        server_profile: profile,
                        base_data_dir: dir.clone(),
                        initial_workspace_id: None,
                        read_only_offline: false,
                    })
                    .await
                    .expect("start");
                let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
                let timeout_ms = if matches!(behavior, SyncBehavior::Timeout) {
                    5
                } else {
                    2_000
                };
                let outcome = confirm_room_upload_bounded(
                    &runtime,
                    &ns,
                    &ws,
                    &sid,
                    std::slice::from_ref(&doc_room),
                    true,
                    timeout_ms,
                )
                .await;
                let refreshes = e2ee.refresh_calls.load(Ordering::SeqCst);
                server.abort();
                drop(std::fs::remove_dir_all(&dir));
                (outcome, refreshes)
            }
        };

        for (behavior_label, behavior) in [
            ("Retrying503", SyncBehavior::Retrying503),
            ("Paused", SyncBehavior::Paused),
            ("AuthRequired401", SyncBehavior::AuthRequired401),
            (
                "ProtectionBlockedEmpty",
                SyncBehavior::ProtectionBlockedEmpty,
            ),
            ("Timeout", SyncBehavior::Timeout),
            ("ClientTransportErr", SyncBehavior::ClientTransportErr),
            ("ClientUnknownKeyErr", SyncBehavior::ClientUnknownKeyErr),
        ] {
            // 1. Mid-sync ReadOnlyRole -> WriteBlocked("workspace_read_only", Some(403)), 0 refreshes.
            let (out_ro, ref_ro) = run_case(behavior, None, true).await;
            assert_eq!(
                out_ro,
                RoostUploadOutcome::WriteBlocked {
                    reason: "workspace_read_only".to_string(),
                    http_status: Some(403),
                },
                "{behavior_label}: ReadOnlyRole must never downgrade to OfflineOrTimeout"
            );
            assert_eq!(
                ref_ro, 0,
                "{behavior_label}: guest ReadOnlyRole must not refresh"
            );

            // 2. Mid-sync SealingHeld (non-guest) -> 1x e2eeRefresh then WriteBlocked("e2ee_sealing_held", None).
            let (out_sh, ref_sh) = run_case(
                behavior,
                Some(E2eeStateV2::SealingHeld {
                    workspace_id: ws.clone(),
                    epoch: Some(1),
                }),
                false,
            )
            .await;
            assert_eq!(
                out_sh,
                RoostUploadOutcome::WriteBlocked {
                    reason: "e2ee_sealing_held".to_string(),
                    http_status: None,
                },
                "{behavior_label}: SealingHeld must return WriteBlocked(e2ee_sealing_held)"
            );
            assert_eq!(
                ref_sh, 1,
                "{behavior_label}: online non-guest SealingHeld refreshes once"
            );

            // 3. Mid-sync Unlocked { can_seal_writes: false } (non-guest) -> Terminal("e2ee_workspace_locked"), 0 refreshes.
            let (out_uc, ref_uc) = run_case(
                behavior,
                Some(E2eeStateV2::Unlocked {
                    workspace_id: ws.clone(),
                    genesis_hash: "cc".repeat(32),
                    epoch: Some(1),
                    can_seal_writes: false,
                    installed_epochs: vec![1],
                    write_grace_deadline_ms: None,
                }),
                false,
            )
            .await;
            assert_eq!(
                out_uc,
                RoostUploadOutcome::Terminal {
                    reason: "e2ee_workspace_locked".to_string(),
                },
                "{behavior_label}: Unlocked(can_seal_writes=false) must return Terminal(e2ee_workspace_locked)"
            );
            assert_eq!(ref_uc, 0);

            // 4. Mid-sync AwaitingKeys (online non-guest) -> 1x e2eeRefresh then Terminal("e2ee_workspace_locked").
            let (out_ak, ref_ak) = run_case(
                behavior,
                Some(E2eeStateV2::AwaitingKeys {
                    workspace_id: ws.clone(),
                    epoch: Some(1),
                }),
                false,
            )
            .await;
            assert_eq!(
                out_ak,
                RoostUploadOutcome::Terminal {
                    reason: "e2ee_workspace_locked".to_string(),
                },
                "{behavior_label}: persistent AwaitingKeys must return Terminal(e2ee_workspace_locked)"
            );
            assert_eq!(
                ref_ak, 1,
                "{behavior_label}: online non-guest AwaitingKeys refreshes once"
            );
        }
    }

    #[tokio::test]
    async fn r10_p1_2_preloop_and_post_refresh_gates_and_canonical_forbidden_reason() {
        let ws = WorkspaceId("ws-r10-upload-gate".to_string());
        let sid = SessionId("91919191-9191-4919-8919-919191919110".to_string());
        let doc_room = RoomKey::doc(session_doc_id(&sid));
        let enc_mode = WorkspaceSecurityMode::Encrypted {
            genesis_hash: "ee".repeat(32),
        };
        let unlocked_rw = E2eeStateV2::Unlocked {
            workspace_id: ws.clone(),
            genesis_hash: "ee".repeat(32),
            epoch: Some(1),
            can_seal_writes: true,
            installed_epochs: vec![1],
            write_grace_deadline_ms: None,
        };
        let unlocked_no_seal = E2eeStateV2::Unlocked {
            workspace_id: ws.clone(),
            genesis_hash: "ee".repeat(32),
            epoch: Some(1),
            can_seal_writes: false,
            installed_epochs: vec![1],
            write_grace_deadline_ms: None,
        };
        let sealing_held = E2eeStateV2::SealingHeld {
            workspace_id: ws.clone(),
            epoch: Some(1),
        };

        let run_gate_case = |initial_state: E2eeStateV2,
                             initial_ro: bool,
                             flip_to_state_on_sync: Option<E2eeStateV2>,
                             flip_ro_on_refresh: bool| {
            let ws = ws.clone();
            let sid = sid.clone();
            let doc_room = doc_room.clone();
            let enc_mode = enc_mode.clone();
            async move {
                struct RefreshHookE2ee {
                    inner: FlippingE2ee,
                    flip_ro: AtomicBool,
                    ws: WorkspaceId,
                    rt_slot: Mutex<Option<Arc<LodyClientRuntime>>>,
                }
                #[async_trait]
                impl ClientE2eeEngine for RefreshHookE2ee {
                    fn pinned_mode(&self, w: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
                        self.inner.pinned_mode(w)
                    }
                    fn verify_and_pin_mode(
                        &self,
                        w: &WorkspaceId,
                        m: &WorkspaceSecurityMode,
                    ) -> PortResult<()> {
                        self.inner.verify_and_pin_mode(w, m)
                    }
                    async fn state_v2(&self, w: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
                        self.inner.state_v2(w).await
                    }
                    async fn seal_outbound_bytes(
                        &self,
                        w: &WorkspaceId,
                        b: &[u8],
                    ) -> PortResult<Vec<u8>> {
                        self.inner.seal_outbound_bytes(w, b).await
                    }
                    async fn open_inbound_bytes(
                        &self,
                        w: &WorkspaceId,
                        b: &[u8],
                    ) -> PortResult<Vec<u8>> {
                        self.inner.open_inbound_bytes(w, b).await
                    }
                    async fn execute_s5_rpc(
                        &self,
                        method: &str,
                        params: Value,
                    ) -> PortResult<Value> {
                        if method == "e2eeRefresh"
                            && self.flip_ro.swap(false, Ordering::SeqCst)
                            && let Some(rt) = self.rt_slot.lock().clone()
                        {
                            rt.set_workspace_role_policy(
                                &self.ws,
                                WorkspaceRolePolicy::ReadOnlyRole,
                            );
                        }
                        self.inner.execute_s5_rpc(method, params).await
                    }
                }

                let e2ee = Arc::new(RefreshHookE2ee {
                    inner: FlippingE2ee::new(enc_mode, Some(initial_state)),
                    flip_ro: AtomicBool::new(flip_ro_on_refresh),
                    ws: ws.clone(),
                    rt_slot: Mutex::new(None),
                });
                *e2ee.inner.next_after_sync.lock() = flip_to_state_on_sync;
                let sync_calls = Arc::new(AtomicUsize::new(0));
                let sync_srv = Arc::clone(&sync_calls);
                let e2ee_srv = Arc::clone(&e2ee);
                let ws_name = ws.0.clone();

                let (client_io, server_io) = duplex(64 * 1024);
                let server = tokio::spawn(async move {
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
                        let req_id = env.req_id;
                        let reply = match env.request {
                            ClientRequest::SyncRooms { .. } => {
                                sync_srv.fetch_add(1, Ordering::SeqCst);
                                e2ee_srv.inner.apply_mid_sync_flip();
                                ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::SyncReport {
                                        tx_id: TxId(1),
                                        pushed_frames: 0,
                                        pulled_frames: 0,
                                        blocked_rooms: 0,
                                    },
                                }
                            }
                            ClientRequest::GetRemoteStatus { .. } => ServerMessage::Ok {
                                req_id,
                                data: RpcResult::RemoteStatusSnapshot {
                                    statuses: vec![RemoteStatus {
                                        namespace: ws_name.clone(),
                                        remote_id: DEFAULT_REMOTE_ID.to_string(),
                                        paused: false,
                                        pending_outbox: 1,
                                        unsealed_outbox: 0,
                                        sealed_outbox: 1,
                                        health: RemoteHealthState::Retrying,
                                        last_error: Some("HTTP 503".to_string()),
                                        blocked_rooms: Vec::new(),
                                    }],
                                },
                            },
                            _ => ServerMessage::Ok {
                                req_id,
                                data: RpcResult::Ack {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                },
                            },
                        };
                        if let Ok(frame) = encode_length_prefixed(&reply)
                            && (writer.write_all(&frame).await.is_err()
                                || writer.flush().await.is_err())
                        {
                            break;
                        }
                    }
                });

                let repo_client = RepoClient::new(
                    Box::new(FramedStreamTransport::new(client_io)),
                    ClientOptions::default(),
                );
                let profile = test_profile();
                let runtime = Arc::new(LodyClientRuntime::new(
                    repo_client.clone(),
                    Arc::new(DummyBackend {
                        profile: profile.clone(),
                    }),
                    Arc::new(DummyBridge),
                    Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
                    Arc::new(VirtualClock::new(1_760_000_000_000)),
                ));
                *e2ee.rt_slot.lock() = Some(Arc::clone(&runtime));
                let dir = std::env::temp_dir()
                    .join(format!("lody-r10-gate-{}", random_uuid_v4().expect("uuid")));
                std::fs::create_dir_all(&dir).expect("mkdir");
                runtime
                    .start(ClientStartConfig {
                        server_profile: profile,
                        base_data_dir: dir.clone(),
                        initial_workspace_id: None,
                        read_only_offline: false,
                    })
                    .await
                    .expect("start");
                if initial_ro {
                    runtime.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
                }
                let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
                let outcome = confirm_room_upload_bounded(
                    &runtime,
                    &ns,
                    &ws,
                    &sid,
                    std::slice::from_ref(&doc_room),
                    true,
                    2_000,
                )
                .await;
                let syncs = sync_calls.load(Ordering::SeqCst);
                let refreshes = e2ee.inner.refresh_calls.load(Ordering::SeqCst);
                server.abort();
                drop(std::fs::remove_dir_all(&dir));
                (outcome, syncs, refreshes)
            }
        };

        // 1. Pre-loop ReadOnlyRole -> WriteBlocked("workspace_read_only", Some(403)), 0 syncs, 0 refreshes.
        let (out_ro, syncs_ro, refs_ro) =
            run_gate_case(unlocked_rw.clone(), true, None, false).await;
        assert_eq!(
            out_ro,
            RoostUploadOutcome::WriteBlocked {
                reason: "workspace_read_only".to_string(),
                http_status: Some(403),
            }
        );
        assert_eq!(syncs_ro, 0, "pre-loop ReadOnlyRole must issue 0 sync_rooms");
        assert_eq!(refs_ro, 0);

        // 2. Pre-loop non-guest Unlocked { can_seal_writes: false } -> Terminal("e2ee_workspace_locked"), 0 syncs.
        let (out_ns, syncs_ns, refs_ns) =
            run_gate_case(unlocked_no_seal.clone(), false, None, false).await;
        assert_eq!(
            out_ns,
            RoostUploadOutcome::Terminal {
                reason: "e2ee_workspace_locked".to_string(),
            }
        );
        assert_eq!(
            syncs_ns, 0,
            "pre-loop can_seal_writes=false must issue 0 sync_rooms"
        );
        assert_eq!(refs_ns, 0);

        // 3. Post-e2eeRefresh persistent SealingHeld -> WriteBlocked("e2ee_sealing_held", None) with ONLY 1 sync_rooms!
        let (out_sh, syncs_sh, refs_sh) = run_gate_case(
            unlocked_rw.clone(),
            false,
            Some(sealing_held.clone()),
            false,
        )
        .await;
        assert_eq!(
            out_sh,
            RoostUploadOutcome::WriteBlocked {
                reason: "e2ee_sealing_held".to_string(),
                http_status: None,
            }
        );
        assert_eq!(refs_sh, 1, "SealingHeld must run 1x e2eeRefresh");
        assert_eq!(
            syncs_sh, 1,
            "persistent SealingHeld post-e2eeRefresh must NOT issue a second sync_rooms"
        );

        // 4. Post-e2eeRefresh ReadOnlyRole flip -> WriteBlocked("workspace_read_only", Some(403)) with ONLY 1 sync_rooms!
        let (out_ref_ro, syncs_ref_ro, refs_ref_ro) =
            run_gate_case(unlocked_rw, false, Some(sealing_held), true).await;
        assert_eq!(
            out_ref_ro,
            RoostUploadOutcome::WriteBlocked {
                reason: "workspace_read_only".to_string(),
                http_status: Some(403),
            }
        );
        assert_eq!(refs_ref_ro, 1);
        assert_eq!(
            syncs_ref_ro, 1,
            "ReadOnlyRole post-e2eeRefresh must NOT issue a second sync_rooms"
        );

        // 5. `resolve_canonical_forbidden_reason` for Unlocked { can_seal_writes: false } & ReceiveHalted.
        let (client_io, _server_io) = duplex(16 * 1024);
        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let e2ee = Arc::new(FlippingE2ee::new(enc_mode, Some(unlocked_no_seal)));
        let profile = test_profile();
        let runtime = LodyClientRuntime::new(
            repo_client,
            Arc::new(DummyBackend {
                profile: profile.clone(),
            }),
            Arc::new(DummyBridge),
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        );
        let dir =
            std::env::temp_dir().join(format!("lody-r10-forb-{}", random_uuid_v4().expect("uuid")));
        std::fs::create_dir_all(&dir).expect("mkdir");
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start");
        assert_eq!(
            crate::rpc::roost_access::resolve_canonical_forbidden_reason(
                &runtime, &ws, "raw_err", false
            )
            .await,
            "e2ee_workspace_locked"
        );
        runtime.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
        assert_eq!(
            crate::rpc::roost_access::resolve_canonical_forbidden_reason(
                &runtime, &ws, "raw_err", false
            )
            .await,
            "workspace_read_only"
        );
        runtime.mark_workspace_receive_halted(&ws);
        assert_eq!(
            crate::rpc::roost_access::resolve_canonical_forbidden_reason(
                &runtime, &ws, "raw_err", true
            )
            .await,
            "e2ee_upgrade_required"
        );
        *e2ee.state.lock() = Some(E2eeStateV2::Wiped {
            workspace_id: ws.clone(),
            wiped_reason: "revoked".to_string(),
        });
        assert_eq!(
            crate::rpc::roost_access::resolve_canonical_forbidden_reason(
                &runtime, &ws, "raw_err", true
            )
            .await,
            "e2ee_device_revoked"
        );
        drop(std::fs::remove_dir_all(&dir));
    }

    /// Regression for `#543` P1-2: `evaluate_live_custody_and_role` MUST sample `ReadOnlyRole`,
    /// `read_only_offline`, and `is_workspace_receive_halted` strictly AFTER awaiting
    /// `resolve_e2ee_custody_state`, and post-`e2eeRefresh` `ReadOnlyRole` flips during
    /// `state_v2().await` MUST block `attempt == 1` with 0 extra `sync_rooms` pushes.
    #[tokio::test]
    async fn r14_p1_2_evaluate_live_custody_and_role_samples_post_await_role_and_receive_halted() {
        struct MidAwaitFlipE2ee {
            mode: WorkspaceSecurityMode,
            state: Mutex<Option<E2eeStateV2>>,
            ws: WorkspaceId,
            rt_slot: Mutex<Option<Arc<LodyClientRuntime>>>,
            ns_slot: Mutex<Option<Namespace>>,
            flip_ro_on_state_v2: AtomicBool,
            flip_halt_on_state_v2: AtomicBool,
            unlock_on_refresh: AtomicBool,
            unlocked_state: E2eeStateV2,
        }
        #[async_trait]
        impl ClientE2eeEngine for MidAwaitFlipE2ee {
            fn pinned_mode(&self, _w: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
                Some(self.mode.clone())
            }
            fn verify_and_pin_mode(
                &self,
                _w: &WorkspaceId,
                _m: &WorkspaceSecurityMode,
            ) -> PortResult<()> {
                Ok(())
            }
            async fn state_v2(&self, _w: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
                tokio::task::yield_now().await;
                let st = self.state.lock().clone();
                if matches!(
                    st,
                    Some(E2eeStateV2::Unlocked {
                        can_seal_writes: true,
                        ..
                    })
                ) {
                    if self.flip_ro_on_state_v2.swap(false, Ordering::SeqCst)
                        && let Some(rt) = self.rt_slot.lock().clone()
                    {
                        rt.set_workspace_role_policy(&self.ws, WorkspaceRolePolicy::ReadOnlyRole);
                    }
                    if self.flip_halt_on_state_v2.swap(false, Ordering::SeqCst)
                        && let Some(ns) = self.ns_slot.lock().clone()
                    {
                        ns.set_receive_halted(true);
                    }
                }
                Ok(st)
            }
            async fn seal_outbound_bytes(&self, _w: &WorkspaceId, b: &[u8]) -> PortResult<Vec<u8>> {
                Ok(b.to_vec())
            }
            async fn open_inbound_bytes(&self, _w: &WorkspaceId, b: &[u8]) -> PortResult<Vec<u8>> {
                Ok(b.to_vec())
            }
            async fn execute_s5_rpc(&self, method: &str, _params: Value) -> PortResult<Value> {
                if method == "e2eeRefresh" && self.unlock_on_refresh.swap(false, Ordering::SeqCst) {
                    *self.state.lock() = Some(self.unlocked_state.clone());
                }
                Ok(json!({ "ok": true }))
            }
        }

        let ws = WorkspaceId("ws-r14-p1-2".to_string());
        let sid = SessionId("94949494-9494-4949-8949-949494949401".to_string());
        let doc_room = RoomKey::doc(session_doc_id(&sid));
        let enc_mode = WorkspaceSecurityMode::Encrypted {
            genesis_hash: "dd".repeat(32),
        };
        let unlocked_rw = E2eeStateV2::Unlocked {
            workspace_id: ws.clone(),
            genesis_hash: "dd".repeat(32),
            epoch: Some(1),
            can_seal_writes: true,
            installed_epochs: vec![1],
            write_grace_deadline_ms: None,
        };
        let awaiting_keys = E2eeStateV2::AwaitingKeys {
            workspace_id: ws.clone(),
            epoch: Some(1),
        };

        let sync_calls = Arc::new(AtomicUsize::new(0));
        let sync_srv = Arc::clone(&sync_calls);
        let ws_name = ws.0.clone();
        let (client_io, server_io) = duplex(64 * 1024);
        let server = tokio::spawn(async move {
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
                let reply = match env.request {
                    ClientRequest::SyncRooms { .. } => {
                        sync_srv.fetch_add(1, Ordering::SeqCst);
                        ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::ProtectionBlocked {
                                kind: ProtectFailureKind::UnknownKey,
                                message: "unknown_key".to_string(),
                            },
                        }
                    }
                    ClientRequest::GetRemoteStatus { .. } => ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::RemoteStatusSnapshot {
                            statuses: vec![RemoteStatus {
                                namespace: ws_name.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                paused: false,
                                pending_outbox: 1,
                                unsealed_outbox: 0,
                                sealed_outbox: 1,
                                health: RemoteHealthState::Retrying,
                                last_error: None,
                                blocked_rooms: Vec::new(),
                            }],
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
                if let Ok(frame) = encode_length_prefixed(&reply)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
                {
                    break;
                }
            }
        });

        let e2ee = Arc::new(MidAwaitFlipE2ee {
            mode: enc_mode,
            state: Mutex::new(Some(awaiting_keys)),
            ws: ws.clone(),
            rt_slot: Mutex::new(None),
            ns_slot: Mutex::new(None),
            flip_ro_on_state_v2: AtomicBool::new(true),
            flip_halt_on_state_v2: AtomicBool::new(false),
            unlock_on_refresh: AtomicBool::new(true),
            unlocked_state: unlocked_rw.clone(),
        });
        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let profile = test_profile();
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client.clone(),
            Arc::new(DummyBackend {
                profile: profile.clone(),
            }),
            Arc::new(DummyBridge),
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));
        let dir =
            std::env::temp_dir().join(format!("lody-r14-p1-2-{}", random_uuid_v4().expect("uuid")));
        std::fs::create_dir_all(&dir).expect("mkdir");
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start");
        let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
        *e2ee.rt_slot.lock() = Some(Arc::clone(&runtime));
        *e2ee.ns_slot.lock() = Some(ns.clone());

        // 1. Post-e2eeRefresh `ReadOnlyRole` flip DURING `state_v2().await` blocks attempt == 1!
        let outcome = confirm_room_upload_bounded(
            &runtime,
            &ns,
            &ws,
            &sid,
            std::slice::from_ref(&doc_room),
            true,
            2_000,
        )
        .await;
        assert_eq!(
            outcome,
            RoostUploadOutcome::WriteBlocked {
                reason: "workspace_read_only".to_string(),
                http_status: Some(403),
            }
        );
        assert_eq!(
            sync_calls.load(Ordering::SeqCst),
            1,
            "mid-await ReadOnlyRole flip after e2eeRefresh must prevent attempt == 1 sync_rooms push"
        );

        // 2. Mid-await `ns.set_receive_halted(true)` flip DURING `state_v2().await` -> Terminal.
        runtime.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadWrite);
        *e2ee.state.lock() = Some(unlocked_rw);
        e2ee.flip_halt_on_state_v2.store(true, Ordering::SeqCst);
        match evaluate_live_custody_and_role(&runtime, &ns, &ws, false).await {
            LiveCustodyRoleCheck::Blocked(RoostUploadOutcome::Terminal { reason }) => {
                assert_eq!(reason, "e2ee_upgrade_required");
            }
            _ => panic!("mid-await ReceiveHalted flip must return Blocked(Terminal)"),
        }

        drop(runtime.stop().await);
        server.abort();
        drop(std::fs::remove_dir_all(&dir));
    }
}
