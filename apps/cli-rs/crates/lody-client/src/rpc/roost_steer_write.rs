//! Roost steer/guide 4-branch state machine (`REQ-WRITE-02`, `REQ-WRITE-03`, `REQ-WRITE-05`)
//! and native sealed `supersession` global retirement (`REQ-WRITE-07`).

use std::collections::BTreeMap;
use std::sync::Arc;

use lody_mobile_projection::{
    ControlTurnParams, ControlTurnResult, SendTurnResult, mq_item_matches_id, mq_item_turn_id,
};
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{RoomKey, RoomKind, RoostParentRef};
use loro_repo_client::{DocHandle, Namespace, ReadMode};
use serde_json::{Value, json};

use super::roost_access::{
    check_mid_call_local_write_block_reason, resolve_canonical_forbidden_reason,
};
use super::roost_ops::{
    ROOST_RECOVERY_PULL_TIMEOUT_MS, RoostUserTurnLookup, lookup_roost_user_turn,
    map_roost_read_error, meta_marks_missing_history, pull_room_strict_bounded,
};
use super::roost_write::{
    AtomicRoostWriteResult, InFlightUploadGuard, ROOST_UPLOAD_ACK_TIMEOUT_MS, RoostSendTurnContext,
    RoostUploadOutcome, RoostUserEntryInput, atomic_write_and_seal_roost_turn,
    atomic_write_and_seal_roost_turn_with_parents, build_lody_message_envelope,
    build_roost_user_entry, can_reuse_roost_e2ee_intent, clear_roost_unconfirmed_uploads,
    confirm_room_upload_bounded, evaluate_mq_caller_authorship, is_hex_bytes,
    load_roost_writer_identity, normalize_roost_input_config, persist_roost_control_receipt,
    publish_roost_latest_user_msg_cas, record_roost_unconfirmed_upload, resolve_roost_e2ee_intent,
    roost_binding_key_b64, session_roost_and_doc_rooms,
};
use super::steer::push_map_entry_set_op;
use super::turns_helpers::publish_send_meta_cas;
use super::{
    S3_S4_CAS_RETRIES, apply_doc_patch_cas, best_effort_feature_rpc,
    flush_catalog_after_mutation_best_effort, load_session_meta_fields_cas, now_epoch_ms, now_iso,
    read_session_doc_root, require_user_id, trimmed_str,
};
use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::rooms::{session_doc_id, session_roost_id};
use crate::roost_index_client::{BurnedPrimaryRecord, peek_burned_primary, take_burned_primary};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::util::random_uuid_v4;

/// Classification of a `session/steer` RPC error without substring matching (`I-6 = 0`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SteerRpcErrorClass {
    /// Provably failed before the request frame reached the machine's request stream.
    PreSend { reason: String },
    /// Terminal refusal from server, daemon, or E2EE authority — never promote.
    TerminalRefusal {
        reason: String,
        is_forbidden_err: bool,
    },
    /// Request may have reached the daemon (post-send timeout/transport/ambiguous) —
    /// fail closed to branch (c3) without promoting to prevent double execution.
    PostSendAmbiguous,
}

/// Classifies a `session/steer` RPC error strictly via `err.kind` and exact `err.message` match.
pub(crate) fn classify_steer_rpc_error(err: &PortError) -> SteerRpcErrorClass {
    if matches!(
        err.message.as_str(),
        "archived" | "session_archived" | "session_owner_changed" | "canceled" | "cancelled"
    ) {
        return SteerRpcErrorClass::TerminalRefusal {
            reason: err.message.clone(),
            is_forbidden_err: false,
        };
    }
    if err.kind == PortErrorKind::Forbidden {
        return SteerRpcErrorClass::TerminalRefusal {
            reason: err.message.clone(),
            is_forbidden_err: true,
        };
    }
    match err.message.as_str() {
        "workspace_read_only"
        | "forbidden"
        | "permission_denied"
        | "e2ee_rpc_denied"
        | "remote_rpc_authority_invalid" => SteerRpcErrorClass::TerminalRefusal {
            reason: err.message.clone(),
            is_forbidden_err: false,
        },
        "rpc_pre_send_timeout"
        | "rpc_unavailable"
        | "machine_unavailable"
        | "machine_offline"
        | "e2ee_peer_missing" => SteerRpcErrorClass::PreSend {
            reason: err.message.clone(),
        },
        "remote_machine_rpc" => SteerRpcErrorClass::PreSend {
            reason: "rpc_unavailable".to_string(),
        },
        _ if err.kind == PortErrorKind::CapabilityUnavailable => SteerRpcErrorClass::PreSend {
            reason: "rpc_unavailable".to_string(),
        },
        _ => SteerRpcErrorClass::PostSendAmbiguous,
    }
}

/// Writes and seals a canonical `lodyHistory.kind == "supersession"` turn retiring a burned
/// `CreateOnce` primary (`REQ-WRITE-07`).
///
/// - Uses `businessId = "retire:{old_turn_id}:{physical_lower}"` so repeated burns never collide.
/// - Sets `parents = [RoostParentRef { id: physical_lower, hash_hex: sealed_hash_lower }]`.
/// - Carries NO `e2eeIntent` (`supersession` is a structure turn verified via seal + hash).
/// - NEVER records `T_sup` in `lody_mc_supp_v1` (`UnconfirmedUpload`) so projection parses it
///   immediately and hides `T_old` globally once FIFO outbox sync drains `T_old` + `T_sup`.
pub(crate) async fn write_and_seal_roost_supersession(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    writer_seed_b64: &str,
    old_turn_id: &str,
    physical_turn_id: &str,
    sealed_hash: &str,
) -> PortResult<AtomicRoostWriteResult> {
    if !is_hex_bytes(physical_turn_id, 16) || !is_hex_bytes(sealed_hash, 32) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_supersession_target",
        ));
    }
    let physical_lower = physical_turn_id.to_ascii_lowercase();
    let hash_lower = sealed_hash.to_ascii_lowercase();
    let business_id = format!("retire:{old_turn_id}:{physical_lower}");
    let segment_id = "supersession";
    let envelope = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "supersession",
            "businessId": business_id,
            "segmentId": segment_id,
        },
        "content": {
            "version": "1",
            "supersedes": [physical_lower],
        },
        "attachments": [],
    });
    let key_b64 = roost_binding_key_b64("supersession", &business_id, segment_id);
    let parents = vec![RoostParentRef {
        id: physical_lower,
        hash_hex: hash_lower,
    }];
    atomic_write_and_seal_roost_turn_with_parents(
        ns,
        ws,
        sid,
        writer_seed_b64,
        &key_b64,
        &envelope,
        parents,
    )
    .await
}

/// Read-only lookup of a burned `CreateOnce` primary in `lody_mc_supp_v1` keyed by
/// `stable_mq_key` (`REQ-WRITE-07`, `REQ-GATE-10`). Performs zero Roost writes and leaves the
/// burned record intact so pre-commit validation, signing, Step A `[doc]`, or CAS failures can
/// safely retry with UUID rotation.
pub(crate) async fn peek_roost_burned_primary(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    stable_mq_key: &str,
) -> PortResult<Option<BurnedPrimaryRecord>> {
    let roost = ns.roost(session_roost_id(ws, sid));
    match peek_burned_primary(&roost, stable_mq_key).await {
        Ok(rec) => Ok(rec),
        Err(err) => Err(map_roost_read_error(runtime, ws, err).await),
    }
}

/// Writes and seals the idempotent `supersession` turn retiring `burned` (`REQ-WRITE-07`).
/// Must only be invoked at the commit boundary (after validation + signing for MQ mutations, or
/// after Step A `[doc]` upload confirms for Roost `send`/`steer`).
pub(crate) async fn retire_burned_primary_supersession(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    writer_seed_b64: &str,
    burned: &BurnedPrimaryRecord,
) -> PortResult<()> {
    write_and_seal_roost_supersession(
        ns,
        ws,
        sid,
        writer_seed_b64,
        &burned.logical_turn_id,
        &burned.physical_turn_id,
        &burned.sealed_hash,
    )
    .await
    .map(|_| ())
}

/// Removes the burned primary tracking record from `lody_mc_supp_v1` ONLY AFTER the supersession
/// has been written and ownership has transferred / `:s:<sid>` CAS commit succeeded (`REQ-GATE-10`).
pub(crate) async fn clear_roost_burned_primary(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    stable_mq_key: &str,
) -> PortResult<()> {
    let roost = ns.roost(session_roost_id(ws, sid));
    match take_burned_primary(&roost, stable_mq_key).await {
        Ok(_) => Ok(()),
        Err(err) => Err(map_roost_read_error(runtime, ws, err).await),
    }
}

/// Builds and atomically seals a same-owner Roost `state:` patch promoting a `pending_apply`
/// steer primary to `status: "pending"`, `read: false` (`REQ-WRITE-03` branch c2).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn write_roost_steer_promotion_state_patch(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    writer_seed_b64: &str,
    owner_hex: &str,
    business_id: &str,
    primary_turn_id: &str,
) -> PortResult<AtomicRoostWriteResult> {
    let primary_lower = primary_turn_id.to_ascii_lowercase();
    let owner_lower = owner_hex.to_ascii_lowercase();
    let segment_id = format!("state:{primary_lower}:{owner_lower}");
    let content = json!({
        "format": "lody-message-state",
        "version": 1,
        "primaryTurnId": primary_lower,
        "patches": [
            {
                "kind": "set",
                "path": [{ "key": "status" }],
                "contentJson": "\"pending\"",
            },
            {
                "kind": "set",
                "path": [{ "key": "read" }],
                "contentJson": "false",
            },
        ],
    });
    let envelope = build_lody_message_envelope(business_id, &segment_id, &content);
    let key_b64 = roost_binding_key_b64("message", business_id, &segment_id);
    atomic_write_and_seal_roost_turn(ns, ws, sid, writer_seed_b64, &key_b64, &envelope).await
}

/// Shared outcome of the `REQ-WRITE-03` 4-branch / 5-sub-branch state machine, consumed by both
/// `sendTurn(guide=true)` and non-interrupt Roost `controlTurn(action=steer)` Step D.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum RoostSteerFinish {
    Applied,
    DaemonRecoveryOwned {
        reason: Option<String>,
    },
    PromotedToPending {
        reason: Option<String>,
        dispatch_accepted: bool,
    },
    Unknown {
        reason: Option<String>,
    },
}

/// Inputs for finishing a Roost steer after `session/steer` RPC + upload confirmation.
pub(crate) struct RoostSteerFinishContext<'a> {
    pub runtime: &'a LodyClientRuntime,
    pub ws: &'a WorkspaceId,
    pub ns: &'a Namespace,
    pub sid: &'a SessionId,
    pub catalog_coord: &'a Arc<WorkspaceCatalogCoordinator>,
    pub session_coord: &'a Arc<WorkspaceSessionCoordinator>,
    pub writer_seed_b64: &'a str,
    pub owner_hex: &'a str,
    pub target_machine_id: &'a str,
    pub target_assistant_id: &'a str,
    pub turn_id: &'a str,
    pub primary_turn_id: Option<&'a str>,
    pub user_id: &'a str,
    pub iso: &'a str,
    pub now_ms: u64,
    pub normalized_input_config: &'a Value,
    pub remote_configured: bool,
    pub encrypted: bool,
    pub track_primary_unconfirmed: bool,
    pub doc: Option<&'a DocHandle>,
    pub require_target_inactive: bool,
    pub ensure_control_receipt_before_promote: bool,
}

pub(super) fn apply_daemon_recovery_receipt(
    session_coord: &WorkspaceSessionCoordinator,
    sid: &SessionId,
    turn_id: &str,
    target_assistant_id: &str,
    disposition: Option<&str>,
) {
    match disposition {
        Some("no-active-turn" | "stale-turn" | "unsupported" | "busy") => {
            session_coord.set_steer_receipt(
                sid,
                turn_id.to_string(),
                target_assistant_id.to_string(),
                "waiting",
            );
        }
        Some("canceled" | "cancelled") => {
            session_coord.clear_steer_receipt(sid, turn_id);
        }
        _ => {
            session_coord.set_steer_receipt(
                sid,
                turn_id.to_string(),
                target_assistant_id.to_string(),
                "unknown",
            );
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum ClassifiedSteerRpc {
    Applied,
    RecoveryOwned {
        disposition: Option<String>,
    },
    EligibleForPromotion {
        reason: Option<String>,
    },
    TerminalRefusal {
        reason: Option<String>,
        is_forbidden_err: bool,
    },
    Ambiguous,
}

pub(super) fn classify_steer_rpc_outcome(rpc_res: PortResult<Value>) -> ClassifiedSteerRpc {
    match rpc_res {
        Ok(reply) => {
            let applied = reply.get("applied").and_then(Value::as_bool) == Some(true)
                || reply.get("accepted").and_then(Value::as_bool) == Some(true);
            let recovery_owned = reply.get("recoveryOwned").and_then(Value::as_bool) == Some(true);
            let disposition =
                trimmed_str(reply.get("disposition")).or_else(|| trimmed_str(reply.get("error")));
            if applied {
                return ClassifiedSteerRpc::Applied;
            }
            match disposition.as_deref() {
                Some("delivery-unknown") => ClassifiedSteerRpc::Ambiguous,
                Some("promotion-failed") => ClassifiedSteerRpc::EligibleForPromotion {
                    reason: disposition,
                },
                Some(
                    "archived"
                    | "session_archived"
                    | "session_owner_changed"
                    | "workspace_read_only"
                    | "forbidden"
                    | "canceled"
                    | "cancelled",
                ) => ClassifiedSteerRpc::TerminalRefusal {
                    reason: disposition,
                    is_forbidden_err: false,
                },
                Some("no-active-turn" | "stale-turn" | "unsupported") => {
                    if recovery_owned {
                        ClassifiedSteerRpc::RecoveryOwned { disposition }
                    } else {
                        ClassifiedSteerRpc::EligibleForPromotion {
                            reason: disposition,
                        }
                    }
                }
                Some("busy") => {
                    if recovery_owned {
                        ClassifiedSteerRpc::RecoveryOwned { disposition }
                    } else {
                        ClassifiedSteerRpc::Ambiguous
                    }
                }
                _ => ClassifiedSteerRpc::Ambiguous,
            }
        }
        Err(err) => match classify_steer_rpc_error(&err) {
            SteerRpcErrorClass::PreSend { reason } => ClassifiedSteerRpc::EligibleForPromotion {
                reason: Some(reason),
            },
            SteerRpcErrorClass::TerminalRefusal {
                reason,
                is_forbidden_err,
            } => ClassifiedSteerRpc::TerminalRefusal {
                reason: Some(reason),
                is_forbidden_err,
            },
            SteerRpcErrorClass::PostSendAmbiguous => ClassifiedSteerRpc::Ambiguous,
        },
    }
}

/// Checks remote `:meta` and Roost state before Branch (c2) promotion so client obeys remote if
/// daemon already moved, canceled, archived, recorded `delivery_unknown`, settled, or changed
/// session ownership (`REQ-WRITE-03` Branch c2, `INV-5`).
enum RemoteSteerCheck {
    ReadyToPromote { primary_turn_id: String },
    AlreadyPendingNeedsMetaDispatch { primary_turn_id: String },
    Finished(RoostSteerFinish),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum BranchC2ReceiptAction {
    ClearReceiptAndUncertain,
    ClearReceiptOnly,
    MarkUnknownAndUncertain,
    SetReceiptUnknownOnly,
    MarkApplied,
    MarkWaitingAndClearUncertain,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct BranchC2MetaDecision {
    pub finish: RoostSteerFinish,
    pub receipt: BranchC2ReceiptAction,
}

pub(super) fn apply_branch_c2_receipt_action(
    session_coord: &WorkspaceSessionCoordinator,
    sid: &SessionId,
    turn_id: &str,
    target_assistant_id: &str,
    action: BranchC2ReceiptAction,
) {
    match action {
        BranchC2ReceiptAction::ClearReceiptOnly => {
            session_coord.clear_steer_receipt(sid, turn_id);
        }
        BranchC2ReceiptAction::ClearReceiptAndUncertain => {
            session_coord.clear_steer_receipt(sid, turn_id);
            session_coord.clear_uncertain_input(sid, turn_id);
        }
        BranchC2ReceiptAction::SetReceiptUnknownOnly => {
            session_coord.set_steer_receipt(
                sid,
                turn_id.to_string(),
                target_assistant_id.to_string(),
                "unknown",
            );
        }
        BranchC2ReceiptAction::MarkUnknownAndUncertain => {
            session_coord.mark_uncertain_input(sid, turn_id.to_string());
            session_coord.set_steer_receipt(
                sid,
                turn_id.to_string(),
                target_assistant_id.to_string(),
                "unknown",
            );
        }
        BranchC2ReceiptAction::MarkApplied => {
            session_coord.set_steer_receipt(
                sid,
                turn_id.to_string(),
                target_assistant_id.to_string(),
                "accepted",
            );
            session_coord.mark_rpc_delivered(sid, turn_id.to_string());
        }
        BranchC2ReceiptAction::MarkWaitingAndClearUncertain => {
            session_coord.set_steer_receipt(
                sid,
                turn_id.to_string(),
                target_assistant_id.to_string(),
                "waiting",
            );
            session_coord.clear_uncertain_input(sid, turn_id);
        }
    }
}

/// Pure `:meta` gate evaluated BEFORE Branch (c2) Roost/Loro `pending_apply -> pending` promotion
/// so daemon-recorded settlement, `delivery_unknown`, `preserve`, or `missing_history` decisions
/// are never overridden.
pub(super) fn classify_meta_before_branch_c2_promotion(
    fresh_meta: &BTreeMap<String, Value>,
    target_machine_id: &str,
    turn_id: &str,
    promotion_reason: Option<String>,
) -> Option<BranchC2MetaDecision> {
    if fresh_meta.get("isArchived").and_then(Value::as_bool) == Some(true)
        || fresh_meta.get("archivedAt").is_some_and(|v| !v.is_null())
    {
        return Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("session_archived".to_string()),
            },
            receipt: BranchC2ReceiptAction::ClearReceiptOnly,
        });
    }
    if !target_machine_id.is_empty()
        && let Some(fresh_mid) = trimmed_str(fresh_meta.get("machineId"))
        && fresh_mid != target_machine_id
    {
        return Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("session_owner_changed".to_string()),
            },
            receipt: BranchC2ReceiptAction::SetReceiptUnknownOnly,
        });
    }
    if trimmed_str(fresh_meta.get("lastCanceledTurn")).as_deref() == Some(turn_id) {
        return Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("canceled".to_string()),
            },
            receipt: BranchC2ReceiptAction::ClearReceiptAndUncertain,
        });
    }
    if meta_marks_missing_history(fresh_meta, turn_id) {
        return Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("missing_history".to_string()),
            },
            receipt: BranchC2ReceiptAction::ClearReceiptAndUncertain,
        });
    }
    if trimmed_str(fresh_meta.get("lastHandledUserMsgId")).as_deref() == Some(turn_id)
        || trimmed_str(fresh_meta.get("settledActivationUserMsgId")).as_deref() == Some(turn_id)
    {
        return Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Applied,
            receipt: BranchC2ReceiptAction::MarkApplied,
        });
    }
    let op_id = format!("steer:{turn_id}");
    if let Some(entry) = fresh_meta
        .get("steerOperationLedger")
        .and_then(|ledger| ledger.get(&op_id))
    {
        if trimmed_str(entry.get("cancellationPolicy")).as_deref() == Some("preserve") {
            return Some(BranchC2MetaDecision {
                finish: RoostSteerFinish::Unknown {
                    reason: Some("canceled".to_string()),
                },
                receipt: BranchC2ReceiptAction::ClearReceiptAndUncertain,
            });
        }
        match trimmed_str(entry.get("delivery")).as_deref() {
            Some("applied") => {
                return Some(BranchC2MetaDecision {
                    finish: RoostSteerFinish::Applied,
                    receipt: BranchC2ReceiptAction::MarkApplied,
                });
            }
            Some("unknown") => {
                return Some(BranchC2MetaDecision {
                    finish: RoostSteerFinish::Unknown {
                        reason: Some("steer_outcome_unknown".to_string()),
                    },
                    receipt: BranchC2ReceiptAction::MarkUnknownAndUncertain,
                });
            }
            _ => {}
        }
    }
    if let Some(status) = fresh_meta
        .get("steerTurnStatuses")
        .and_then(|statuses| statuses.get(turn_id))
        .and_then(|v| trimmed_str(Some(v)))
    {
        match status.as_str() {
            "delivery_unknown" => {
                return Some(BranchC2MetaDecision {
                    finish: RoostSteerFinish::Unknown {
                        reason: Some("steer_outcome_unknown".to_string()),
                    },
                    receipt: BranchC2ReceiptAction::MarkUnknownAndUncertain,
                });
            }
            "processing" | "handled" => {
                return Some(BranchC2MetaDecision {
                    finish: RoostSteerFinish::Applied,
                    receipt: BranchC2ReceiptAction::MarkApplied,
                });
            }
            "pending" | "seen" => {
                return Some(BranchC2MetaDecision {
                    finish: RoostSteerFinish::PromotedToPending {
                        reason: promotion_reason,
                        dispatch_accepted: false,
                    },
                    receipt: BranchC2ReceiptAction::MarkWaitingAndClearUncertain,
                });
            }
            "canceled" | "cancelled" | "failed" => {
                return Some(BranchC2MetaDecision {
                    finish: RoostSteerFinish::Unknown {
                        reason: Some(status),
                    },
                    receipt: BranchC2ReceiptAction::ClearReceiptAndUncertain,
                });
            }
            "pending_apply" => {}
            _ => {
                return Some(BranchC2MetaDecision {
                    finish: RoostSteerFinish::Unknown {
                        reason: Some(status),
                    },
                    receipt: BranchC2ReceiptAction::MarkUnknownAndUncertain,
                });
            }
        }
    }
    None
}

async fn inspect_remote_before_branch_c2_promotion(
    ctx: &RoostSteerFinishContext<'_>,
    promotion_reason: Option<String>,
) -> PortResult<RemoteSteerCheck> {
    let should_pull = match if ctx.remote_configured {
        Ok(true)
    } else {
        super::roost_access::require_attached_remote_if_cloud_online(ctx.runtime, ctx.ws)
    } {
        Ok(v) => v,
        Err(err) => {
            ctx.session_coord
                .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.to_string(),
                ctx.target_assistant_id.to_string(),
                "unknown",
            );
            return Ok(RemoteSteerCheck::Finished(RoostSteerFinish::Unknown {
                reason: Some(err.message),
            }));
        }
    };
    if should_pull {
        let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(ctx.ws, ctx.sid));
        let mut rooms_to_pull = vec![
            (RoomKey::meta(), "meta_sync_timeout"),
            (roost_room, "roost_sync_timeout"),
        ];
        if ctx.require_target_inactive {
            rooms_to_pull.push((
                RoomKey::doc(session_doc_id(ctx.sid)),
                "session_doc_sync_timeout",
            ));
        }
        for (room, timeout_code) in rooms_to_pull {
            if let Err(err) = Box::pin(pull_room_strict_bounded(
                ctx.runtime,
                ctx.ns,
                ctx.ws,
                ctx.sid,
                room,
                ctx.encrypted,
                ROOST_RECOVERY_PULL_TIMEOUT_MS,
                timeout_code,
            ))
            .await
            {
                ctx.session_coord
                    .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.to_string(),
                    ctx.target_assistant_id.to_string(),
                    "unknown",
                );
                let reason = if err.kind == PortErrorKind::Forbidden {
                    resolve_canonical_forbidden_reason(ctx.runtime, ctx.ws, &err.message, false)
                        .await
                } else {
                    "roost_upload_unconfirmed".to_string()
                };
                return Ok(RemoteSteerCheck::Finished(RoostSteerFinish::Unknown {
                    reason: Some(reason),
                }));
            }
        }
    }

    let (_, fresh_meta) = load_session_meta_fields_cas(ctx.runtime, ctx.ws, ctx.sid).await?;
    if let Some(decision) = classify_meta_before_branch_c2_promotion(
        &fresh_meta,
        ctx.target_machine_id,
        ctx.turn_id,
        promotion_reason.clone(),
    ) {
        apply_branch_c2_receipt_action(
            ctx.session_coord,
            ctx.sid,
            ctx.turn_id,
            ctx.target_assistant_id,
            decision.receipt,
        );
        return Ok(RemoteSteerCheck::Finished(decision.finish));
    }

    let lookup = Box::pin(lookup_roost_user_turn(
        ctx.runtime,
        ctx.ns,
        ctx.ws,
        ctx.sid,
        ctx.turn_id,
        ctx.remote_configured,
        false,
        ctx.encrypted,
    ))
    .await?;

    let (entry, primary_turn_id) = match lookup {
        RoostUserTurnLookup::NotFound | RoostUserTurnLookup::Superseded => {
            ctx.session_coord.clear_steer_receipt(ctx.sid, ctx.turn_id);
            ctx.session_coord
                .clear_uncertain_input(ctx.sid, ctx.turn_id);
            return Ok(RemoteSteerCheck::Finished(RoostSteerFinish::Unknown {
                reason: Some("canceled".to_string()),
            }));
        }
        RoostUserTurnLookup::Confirmed {
            has_assistant_reply: true,
            ..
        } => {
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.to_string(),
                ctx.target_assistant_id.to_string(),
                "accepted",
            );
            ctx.session_coord
                .mark_rpc_delivered(ctx.sid, ctx.turn_id.to_string());
            return Ok(RemoteSteerCheck::Finished(RoostSteerFinish::Applied));
        }
        RoostUserTurnLookup::Confirmed {
            entry,
            primary_turn_id,
            has_assistant_reply: false,
        }
        | RoostUserTurnLookup::PendingUpload {
            entry,
            primary_turn_id,
        } => (entry, primary_turn_id),
    };

    let status = entry.get("status").and_then(Value::as_str).unwrap_or("");
    match status {
        "processing" | "handled" => {
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.to_string(),
                ctx.target_assistant_id.to_string(),
                "accepted",
            );
            ctx.session_coord
                .mark_rpc_delivered(ctx.sid, ctx.turn_id.to_string());
            Ok(RemoteSteerCheck::Finished(RoostSteerFinish::Applied))
        }
        "seen" => {
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.to_string(),
                ctx.target_assistant_id.to_string(),
                "waiting",
            );
            ctx.session_coord
                .clear_uncertain_input(ctx.sid, ctx.turn_id);
            Ok(RemoteSteerCheck::Finished(
                RoostSteerFinish::PromotedToPending {
                    reason: promotion_reason,
                    dispatch_accepted: false,
                },
            ))
        }
        "pending" => {
            if trimmed_str(fresh_meta.get("latestUserMsgId")).as_deref() != Some(ctx.turn_id) {
                return Ok(RemoteSteerCheck::AlreadyPendingNeedsMetaDispatch { primary_turn_id });
            }
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.to_string(),
                ctx.target_assistant_id.to_string(),
                "waiting",
            );
            ctx.session_coord
                .clear_uncertain_input(ctx.sid, ctx.turn_id);
            Ok(RemoteSteerCheck::Finished(
                RoostSteerFinish::PromotedToPending {
                    reason: promotion_reason,
                    dispatch_accepted: false,
                },
            ))
        }
        "delivery_unknown" => {
            ctx.session_coord
                .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.to_string(),
                ctx.target_assistant_id.to_string(),
                "unknown",
            );
            Ok(RemoteSteerCheck::Finished(RoostSteerFinish::Unknown {
                reason: Some("steer_outcome_unknown".to_string()),
            }))
        }
        "pending_apply" | "" => {
            if ctx.require_target_inactive {
                let (effective_target, decision) = Box::pin(
                    super::loro_steer_write::check_unproven_roost_pending_apply_replay_gate(
                        ctx,
                        &fresh_meta,
                    ),
                )
                .await?;
                if let Some(decision) = decision {
                    apply_branch_c2_receipt_action(
                        ctx.session_coord,
                        ctx.sid,
                        ctx.turn_id,
                        &effective_target,
                        decision.receipt,
                    );
                    return Ok(RemoteSteerCheck::Finished(decision.finish));
                }
            }
            Ok(RemoteSteerCheck::ReadyToPromote { primary_turn_id })
        }
        other => {
            ctx.session_coord.clear_steer_receipt(ctx.sid, ctx.turn_id);
            ctx.session_coord
                .clear_uncertain_input(ctx.sid, ctx.turn_id);
            Ok(RemoteSteerCheck::Finished(RoostSteerFinish::Unknown {
                reason: Some(other.to_string()),
            }))
        }
    }
}

/// Branch (c2): same-owner `state:` `pending_apply -> pending` patch, upload confirm,
/// monotonic `:meta` CAS, `:meta` upload confirm, and best-effort `session/dispatch-turn`.
async fn promote_roost_steer_branch_c2(
    ctx: &RoostSteerFinishContext<'_>,
    promotion_reason: Option<String>,
) -> PortResult<RoostSteerFinish> {
    if let Some(reason) = check_mid_call_local_write_block_reason(ctx.runtime, ctx.ws).await {
        ctx.session_coord
            .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
        ctx.session_coord.set_steer_receipt(
            ctx.sid,
            ctx.turn_id.to_string(),
            ctx.target_assistant_id.to_string(),
            "unknown",
        );
        return Ok(RoostSteerFinish::Unknown {
            reason: Some(reason),
        });
    }

    let (primary_to_promote, needs_state_patch) = match Box::pin(
        inspect_remote_before_branch_c2_promotion(ctx, promotion_reason.clone()),
    )
    .await?
    {
        RemoteSteerCheck::Finished(outcome) => return Ok(outcome),
        RemoteSteerCheck::ReadyToPromote { primary_turn_id } => (primary_turn_id, true),
        RemoteSteerCheck::AlreadyPendingNeedsMetaDispatch { primary_turn_id } => {
            (primary_turn_id, false)
        }
    };

    if let Some(reason) = check_mid_call_local_write_block_reason(ctx.runtime, ctx.ws).await {
        ctx.session_coord
            .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
        ctx.session_coord.set_steer_receipt(
            ctx.sid,
            ctx.turn_id.to_string(),
            ctx.target_assistant_id.to_string(),
            "unknown",
        );
        return Ok(RoostSteerFinish::Unknown {
            reason: Some(reason),
        });
    }

    if ctx.ensure_control_receipt_before_promote
        && let Some(doc) = ctx.doc
    {
        let (_, fresh_doc) = read_session_doc_root(doc, ReadMode::LocalOnly).await?;
        let has_any_receipt = fresh_doc
            .get("humanInputReceipts")
            .and_then(|m| m.get(ctx.turn_id))
            .is_some();
        if !has_any_receipt {
            let receipt_doc = match persist_roost_control_receipt(
                ctx.runtime,
                ctx.ws,
                doc,
                ctx.turn_id,
                ctx.user_id,
                None,
            )
            .await
            {
                Ok(doc) => doc,
                Err(err) => {
                    ctx.session_coord
                        .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
                    ctx.session_coord.set_steer_receipt(
                        ctx.sid,
                        ctx.turn_id.to_string(),
                        ctx.target_assistant_id.to_string(),
                        "unknown",
                    );
                    let reason = if err.kind == PortErrorKind::Forbidden {
                        resolve_canonical_forbidden_reason(ctx.runtime, ctx.ws, &err.message, false)
                            .await
                    } else {
                        err.message
                    };
                    return Ok(RoostSteerFinish::Unknown {
                        reason: Some(reason),
                    });
                }
            };
            ctx.session_coord
                .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
            ctx.session_coord
                .set_doc_value_and_flush(ctx.sid, receipt_doc);
            let doc_room = RoomKey::doc(session_doc_id(ctx.sid));
            let upload = Box::pin(confirm_room_upload_bounded(
                ctx.runtime,
                ctx.ns,
                ctx.ws,
                ctx.sid,
                std::slice::from_ref(&doc_room),
                ctx.remote_configured,
                ROOST_UPLOAD_ACK_TIMEOUT_MS,
            ))
            .await;
            match upload {
                RoostUploadOutcome::Confirmed => {}
                RoostUploadOutcome::Terminal { reason }
                | RoostUploadOutcome::WriteBlocked { reason, .. } => {
                    return Ok(RoostSteerFinish::Unknown {
                        reason: Some(reason),
                    });
                }
                RoostUploadOutcome::OfflineOrTimeout { reason } => {
                    return Ok(RoostSteerFinish::Unknown { reason });
                }
            }
        }
    }

    let cloud_synced = ctx.remote_configured || ctx.runtime.remote_streams_configured();
    if needs_state_patch {
        let state_write = match Box::pin(write_roost_steer_promotion_state_patch(
            ctx.ns,
            ctx.ws,
            ctx.sid,
            ctx.writer_seed_b64,
            ctx.owner_hex,
            ctx.turn_id,
            &primary_to_promote,
        ))
        .await
        {
            Ok(res) => res,
            Err(err) => {
                ctx.session_coord
                    .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.to_string(),
                    ctx.target_assistant_id.to_string(),
                    "unknown",
                );
                let reason = super::roost_access::resolve_post_commit_error_reason(
                    ctx.runtime,
                    ctx.ws,
                    &err,
                )
                .await;
                return Ok(RoostSteerFinish::Unknown {
                    reason: Some(reason),
                });
            }
        };
        let state_guard = cloud_synced.then(|| {
            InFlightUploadGuard::new(
                ctx.session_coord,
                ctx.sid,
                state_write.turn_id_hex.as_deref(),
            )
        });
        if cloud_synced
            && let Err(err) = record_roost_unconfirmed_upload(
                ctx.runtime,
                ctx.ns,
                ctx.ws,
                ctx.sid,
                state_write.turn_id_hex.as_deref(),
                "steer_promote_state",
                ctx.turn_id,
                ctx.now_ms,
                false,
            )
            .await
        {
            drop(state_guard);
            ctx.session_coord
                .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.to_string(),
                ctx.target_assistant_id.to_string(),
                "unknown",
            );
            let reason =
                super::roost_access::resolve_post_commit_error_reason(ctx.runtime, ctx.ws, &err)
                    .await;
            return Ok(RoostSteerFinish::Unknown {
                reason: Some(reason),
            });
        }
        let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(ctx.ws, ctx.sid));
        let state_upload = Box::pin(confirm_room_upload_bounded(
            ctx.runtime,
            ctx.ns,
            ctx.ws,
            ctx.sid,
            &[roost_room],
            ctx.remote_configured,
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        ))
        .await;
        if let Some(guard) = state_guard {
            guard.finish();
        }

        match state_upload {
            RoostUploadOutcome::Confirmed => {
                if cloud_synced
                    && let Err(err) = clear_roost_unconfirmed_uploads(
                        ctx.runtime,
                        ctx.ns,
                        ctx.ws,
                        ctx.sid,
                        ctx.session_coord,
                    )
                    .await
                {
                    ctx.session_coord
                        .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
                    ctx.session_coord.set_steer_receipt(
                        ctx.sid,
                        ctx.turn_id.to_string(),
                        ctx.target_assistant_id.to_string(),
                        "unknown",
                    );
                    let reason = super::roost_access::resolve_post_commit_error_reason(
                        ctx.runtime,
                        ctx.ws,
                        &err,
                    )
                    .await;
                    return Ok(RoostSteerFinish::Unknown {
                        reason: Some(reason),
                    });
                }
            }
            RoostUploadOutcome::WriteBlocked { reason, .. }
            | RoostUploadOutcome::Terminal { reason } => {
                if let Err(err) = record_roost_unconfirmed_upload(
                    ctx.runtime,
                    ctx.ns,
                    ctx.ws,
                    ctx.sid,
                    state_write.turn_id_hex.as_deref(),
                    "steer_promote_state",
                    ctx.turn_id,
                    ctx.now_ms,
                    true,
                )
                .await
                {
                    lody_telemetry::tracing::warn!(
                        session_id = %ctx.sid.0,
                        error = %err.message,
                        "record_roost_unconfirmed_upload(403) failed in promote_roost_steer_branch_c2"
                    );
                }
                ctx.session_coord
                    .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.to_string(),
                    ctx.target_assistant_id.to_string(),
                    "unknown",
                );
                return Ok(RoostSteerFinish::Unknown {
                    reason: Some(reason),
                });
            }
            RoostUploadOutcome::OfflineOrTimeout { reason } => {
                ctx.session_coord
                    .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.to_string(),
                    ctx.target_assistant_id.to_string(),
                    "unknown",
                );
                return Ok(RoostSteerFinish::Unknown { reason });
            }
        }
    }

    if let Some(reason) = check_mid_call_local_write_block_reason(ctx.runtime, ctx.ws).await {
        ctx.session_coord
            .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
        ctx.session_coord.set_steer_receipt(
            ctx.sid,
            ctx.turn_id.to_string(),
            ctx.target_assistant_id.to_string(),
            "unknown",
        );
        return Ok(RoostSteerFinish::Unknown {
            reason: Some(reason),
        });
    }

    let published_latest = match Box::pin(publish_roost_latest_user_msg_cas(
        ctx.runtime,
        ctx.ws,
        ctx.ns,
        ctx.sid,
        ctx.turn_id,
        Some(&primary_to_promote),
        ctx.now_ms,
        ctx.remote_configured,
        ctx.encrypted,
        Some(ctx.owner_hex),
    ))
    .await
    {
        Ok(published) => published,
        Err(err) => {
            ctx.session_coord
                .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.to_string(),
                ctx.target_assistant_id.to_string(),
                "unknown",
            );
            let fail_reason = if err.kind == PortErrorKind::Forbidden {
                resolve_canonical_forbidden_reason(ctx.runtime, ctx.ws, &err.message, false).await
            } else {
                err.message
            };
            return Ok(RoostSteerFinish::Unknown {
                reason: Some(fail_reason),
            });
        }
    };
    let meta_upload = Box::pin(confirm_room_upload_bounded(
        ctx.runtime,
        ctx.ns,
        ctx.ws,
        ctx.sid,
        &[RoomKey::meta()],
        ctx.remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    ))
    .await;
    match meta_upload {
        RoostUploadOutcome::Confirmed => {}
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            ctx.session_coord
                .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.to_string(),
                ctx.target_assistant_id.to_string(),
                "unknown",
            );
            drop(ctx.catalog_coord.flush_after_mutation().await);
            return Ok(RoostSteerFinish::Unknown {
                reason: Some(reason),
            });
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            ctx.session_coord
                .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.to_string(),
                ctx.target_assistant_id.to_string(),
                "unknown",
            );
            drop(ctx.catalog_coord.flush_after_mutation().await);
            return Ok(RoostSteerFinish::Unknown { reason });
        }
    }

    ctx.session_coord.set_steer_receipt(
        ctx.sid,
        ctx.turn_id.to_string(),
        ctx.target_assistant_id.to_string(),
        "waiting",
    );
    ctx.session_coord
        .clear_uncertain_input(ctx.sid, ctx.turn_id);

    let should_dispatch = if published_latest {
        true
    } else if let Ok((_, fresh_meta)) =
        load_session_meta_fields_cas(ctx.runtime, ctx.ws, ctx.sid).await
    {
        trimmed_str(fresh_meta.get("latestUserMsgId")).as_deref() == Some(ctx.turn_id)
            && !super::roost_write::meta_turn_settled_exact(&fresh_meta, ctx.turn_id)
    } else {
        false
    };
    let mut dispatch_accepted = false;
    if should_dispatch
        && !ctx.target_machine_id.is_empty()
        && let Ok(reply) = best_effort_feature_rpc(
            ctx.runtime,
            ctx.ws,
            ctx.target_machine_id,
            "session/dispatch-turn",
            json!({
                "sessionId": ctx.sid.0,
                "userTurnId": ctx.turn_id,
                "userId": ctx.user_id,
                "timestamp": ctx.iso,
                "inputConfig": ctx.normalized_input_config,
            }),
        )
        .await
        && reply.get("accepted").and_then(Value::as_bool) == Some(true)
    {
        ctx.session_coord
            .mark_rpc_delivered(ctx.sid, ctx.turn_id.to_string());
        dispatch_accepted = true;
    }

    super::flush_catalog_after_mutation_best_effort(
        ctx.catalog_coord,
        "roost_steer.promote_branch_c2",
    )
    .await;
    Ok(RoostSteerFinish::PromotedToPending {
        reason: promotion_reason,
        dispatch_accepted,
    })
}

/// Runs the canonical 5-sub-branch Roost steer state machine `(a)`, `(b)`, `(c1)`, `(c2)`, `(c3)`
/// (`REQ-WRITE-03`, `REQ-WRITE-05` Step D) and refreshes the session once on exit.
pub(crate) async fn finish_roost_steer_after_rpc(
    ctx: &RoostSteerFinishContext<'_>,
    rpc_res: PortResult<Value>,
    upload: RoostUploadOutcome,
) -> PortResult<RoostSteerFinish> {
    let outcome = match classify_steer_rpc_outcome(rpc_res) {
        // Branch (a): Live steer succeeded.
        ClassifiedSteerRpc::Applied => {
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.to_string(),
                ctx.target_assistant_id.to_string(),
                "accepted",
            );
            ctx.session_coord
                .mark_rpc_delivered(ctx.sid, ctx.turn_id.to_string());
            match upload {
                RoostUploadOutcome::Confirmed => {}
                RoostUploadOutcome::WriteBlocked { .. } | RoostUploadOutcome::Terminal { .. } => {
                    if ctx.track_primary_unconfirmed
                        && let Err(err) = record_roost_unconfirmed_upload(
                            ctx.runtime,
                            ctx.ns,
                            ctx.ws,
                            ctx.sid,
                            ctx.primary_turn_id,
                            "user_turn",
                            ctx.turn_id,
                            ctx.now_ms,
                            true,
                        )
                        .await
                    {
                        lody_telemetry::tracing::warn!(
                            session_id = %ctx.sid.0,
                            error = %err.message,
                            "record_roost_unconfirmed_upload(403) failed after Applied steer"
                        );
                    }
                    ctx.session_coord
                        .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
                }
                RoostUploadOutcome::OfflineOrTimeout { .. } => {
                    ctx.session_coord
                        .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
                }
            }
            RoostSteerFinish::Applied
        }
        // Branch (b): Daemon owns recovery (`applied == false && recoveryOwned == true`).
        ClassifiedSteerRpc::RecoveryOwned { disposition } => {
            apply_daemon_recovery_receipt(
                ctx.session_coord,
                ctx.sid,
                ctx.turn_id,
                ctx.target_assistant_id,
                disposition.as_deref(),
            );
            match upload {
                RoostUploadOutcome::Confirmed => {
                    ctx.session_coord
                        .clear_uncertain_input(ctx.sid, ctx.turn_id);
                    RoostSteerFinish::DaemonRecoveryOwned {
                        reason: disposition,
                    }
                }
                RoostUploadOutcome::WriteBlocked { reason, .. }
                | RoostUploadOutcome::Terminal { reason } => {
                    if ctx.track_primary_unconfirmed
                        && let Err(err) = record_roost_unconfirmed_upload(
                            ctx.runtime,
                            ctx.ns,
                            ctx.ws,
                            ctx.sid,
                            ctx.primary_turn_id,
                            "user_turn",
                            ctx.turn_id,
                            ctx.now_ms,
                            true,
                        )
                        .await
                    {
                        lody_telemetry::tracing::warn!(
                            session_id = %ctx.sid.0,
                            error = %err.message,
                            "record_roost_unconfirmed_upload(403) failed in RecoveryOwned steer"
                        );
                    }
                    ctx.session_coord
                        .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
                    RoostSteerFinish::Unknown {
                        reason: Some(reason),
                    }
                }
                RoostUploadOutcome::OfflineOrTimeout { .. } => {
                    ctx.session_coord
                        .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
                    RoostSteerFinish::Unknown {
                        reason: Some("roost_upload_unconfirmed".to_string()),
                    }
                }
            }
        }
        // Branch (c1) takes precedence over (c2)/(c3)/terminal whenever post-write upload hit 403/Terminal.
        _ if matches!(
            upload,
            RoostUploadOutcome::WriteBlocked { .. } | RoostUploadOutcome::Terminal { .. }
        ) =>
        {
            let reason = match upload {
                RoostUploadOutcome::WriteBlocked { reason, .. }
                | RoostUploadOutcome::Terminal { reason } => reason,
                _ => "workspace_read_only".to_string(),
            };
            if ctx.track_primary_unconfirmed
                && let Err(err) = record_roost_unconfirmed_upload(
                    ctx.runtime,
                    ctx.ns,
                    ctx.ws,
                    ctx.sid,
                    ctx.primary_turn_id,
                    "user_turn",
                    ctx.turn_id,
                    ctx.now_ms,
                    true,
                )
                .await
            {
                lody_telemetry::tracing::warn!(
                    session_id = %ctx.sid.0,
                    error = %err.message,
                    "record_roost_unconfirmed_upload(403) failed in Branch c1 steer"
                );
            }
            ctx.session_coord
                .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.to_string(),
                ctx.target_assistant_id.to_string(),
                "unknown",
            );
            RoostSteerFinish::Unknown {
                reason: Some(reason),
            }
        }
        // Terminal RPC refusal: never promote.
        ClassifiedSteerRpc::TerminalRefusal {
            reason,
            is_forbidden_err,
        } => {
            let resolved_reason = if is_forbidden_err {
                let raw_reason = reason.as_deref().unwrap_or("");
                Some(
                    resolve_canonical_forbidden_reason(
                        ctx.runtime,
                        ctx.ws,
                        raw_reason,
                        raw_reason == "rpc_stream_http_403",
                    )
                    .await,
                )
            } else {
                reason
            };
            if matches!(
                resolved_reason.as_deref(),
                Some("canceled" | "cancelled" | "archived" | "session_archived")
            ) {
                ctx.session_coord.clear_steer_receipt(ctx.sid, ctx.turn_id);
            } else {
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.to_string(),
                    ctx.target_assistant_id.to_string(),
                    "unknown",
                );
            }
            RoostSteerFinish::Unknown {
                reason: resolved_reason,
            }
        }
        // Branch (c3): Post-send timeout / `delivery-unknown` / ambiguous — NEVER promote.
        ClassifiedSteerRpc::Ambiguous => {
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.to_string(),
                ctx.target_assistant_id.to_string(),
                "unknown",
            );
            ctx.session_coord
                .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
            RoostSteerFinish::Unknown {
                reason: Some("steer_outcome_unknown".to_string()),
            }
        }
        // Branch (c2): Deterministic non-execution or provably pre-send failure.
        ClassifiedSteerRpc::EligibleForPromotion { reason } => match upload {
            RoostUploadOutcome::OfflineOrTimeout { reason: up_reason } => {
                let block_reason =
                    check_mid_call_local_write_block_reason(ctx.runtime, ctx.ws).await;
                ctx.session_coord
                    .mark_uncertain_input(ctx.sid, ctx.turn_id.to_string());
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.to_string(),
                    ctx.target_assistant_id.to_string(),
                    "unknown",
                );
                RoostSteerFinish::Unknown {
                    reason: block_reason
                        .or(up_reason)
                        .or_else(|| Some("roost_upload_unconfirmed".to_string())),
                }
            }
            RoostUploadOutcome::Confirmed => {
                Box::pin(promote_roost_steer_branch_c2(ctx, reason)).await?
            }
            RoostUploadOutcome::WriteBlocked { reason, .. }
            | RoostUploadOutcome::Terminal { reason } => RoostSteerFinish::Unknown {
                reason: Some(reason),
            },
        },
    };

    drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
    Ok(outcome)
}

/// Executes a Roost `sendTurn(guide=true)` steer turn without touching Loro `history` or `mq`
/// (`REQ-WRITE-02`, `REQ-WRITE-03`).
pub(crate) async fn send_roost_guide_turn(
    ctx: RoostSendTurnContext<'_>,
    target_assistant_id: &str,
) -> PortResult<SendTurnResult> {
    let (writer_seed_b64, owner_hex) = match load_roost_writer_identity(ctx.runtime).await {
        Ok(id) => id,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason =
                resolve_canonical_forbidden_reason(ctx.runtime, ctx.ws, &err.message, false).await;
            return Ok(SendTurnResult::NotSent {
                reason,
                id: Some(ctx.turn_id),
            });
        }
        Err(err) => return Err(err),
    };
    if let Some(reason) = check_mid_call_local_write_block_reason(ctx.runtime, ctx.ws).await {
        return Ok(SendTurnResult::NotSent {
            reason,
            id: Some(ctx.turn_id),
        });
    }
    let already_confirmed_primary = ctx.existing_confirmed_primary.is_some();
    let receipt_doc = {
        let receipt_user = if already_confirmed_primary {
            let (_, existing_doc) = read_session_doc_root(ctx.doc, ReadMode::LocalOnly).await?;
            existing_doc
                .get("humanInputReceipts")
                .and_then(|m| m.get(&ctx.turn_id))
                .and_then(|r| r.get("userId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
        } else {
            None
        };
        let effective_user = receipt_user.as_deref().unwrap_or(ctx.user_id);
        match persist_roost_control_receipt(
            ctx.runtime,
            ctx.ws,
            ctx.doc,
            &ctx.turn_id,
            effective_user,
            Some(target_assistant_id),
        )
        .await
        {
            Ok(doc) => doc,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(ctx.runtime, ctx.ws, &err.message, false)
                        .await;
                return Ok(SendTurnResult::NotSent {
                    reason,
                    id: Some(ctx.turn_id),
                });
            }
            Err(err) => return Err(err),
        }
    };
    let normalized_cfg =
        normalize_roost_input_config(ctx.input_config, ctx.composed_text, ctx.meta_fields);
    let write_res = if let Some(confirmed_tid) = ctx.existing_confirmed_primary {
        AtomicRoostWriteResult {
            turn_id_hex: Some(confirmed_tid),
            sealed_hash: None,
            replayed: true,
        }
    } else {
        let roost_entry = build_roost_user_entry(RoostUserEntryInput {
            turn_id: &ctx.turn_id,
            user_id: ctx.user_id,
            timestamp: ctx.iso,
            input_config: &normalized_cfg,
            fallback_prompt: ctx.composed_text,
            author: None,
            user_name: None,
            e2ee_intent: ctx.e2ee_intent,
            derived_from: None,
            background_task_id: ctx.background_task_id,
            is_steer: true,
            meta_fields: ctx.meta_fields,
        });
        let envelope = build_lody_message_envelope(&ctx.turn_id, "primary", &roost_entry);
        let key_b64 = roost_binding_key_b64("message", &ctx.turn_id, "primary");
        if let Some(reason) = check_mid_call_local_write_block_reason(ctx.runtime, ctx.ws).await {
            return Ok(SendTurnResult::NotSent {
                reason,
                id: Some(ctx.turn_id),
            });
        }
        match atomic_write_and_seal_roost_turn(
            ctx.ns,
            ctx.ws,
            ctx.sid,
            &writer_seed_b64,
            &key_b64,
            &envelope,
        )
        .await
        {
            Ok(res) => res,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(ctx.runtime, ctx.ws, &err.message, false)
                        .await;
                return Ok(SendTurnResult::NotSent {
                    reason,
                    id: Some(ctx.turn_id),
                });
            }
            Err(err) => return Err(err),
        }
    };

    let remote_configured = ctx.session_coord.is_remote_configured();
    let cloud_synced = remote_configured || ctx.runtime.remote_streams_configured();
    let should_track_unconfirmed = if !cloud_synced || already_confirmed_primary {
        false
    } else if !write_res.replayed {
        true
    } else {
        let already_suppressed = match write_res.turn_id_hex.as_deref() {
            Some(tid) => {
                let roost = ctx.ns.roost(session_roost_id(ctx.ws, ctx.sid));
                crate::roost_index_client::load_suppressed_turn_ids(&roost)
                    .await
                    .map(|set| set.contains(&tid.to_ascii_lowercase()))
                    .unwrap_or(false)
            }
            None => false,
        };
        already_suppressed
            || super::roost_ops::roost_stream_has_pending_outbox_or_block(ctx.ns, ctx.ws, ctx.sid)
                .await
    };
    let in_flight_guard = should_track_unconfirmed.then(|| {
        InFlightUploadGuard::new(ctx.session_coord, ctx.sid, write_res.turn_id_hex.as_deref())
    });
    if should_track_unconfirmed
        && let Err(err) = record_roost_unconfirmed_upload(
            ctx.runtime,
            ctx.ns,
            ctx.ws,
            ctx.sid,
            write_res.turn_id_hex.as_deref(),
            "user_turn",
            &ctx.turn_id,
            ctx.now_ms,
            false,
        )
        .await
    {
        drop(in_flight_guard);
        ctx.session_coord
            .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
        ctx.session_coord.set_steer_receipt(
            ctx.sid,
            ctx.turn_id.clone(),
            target_assistant_id.to_string(),
            "unknown",
        );
        ctx.session_coord
            .set_doc_value_and_flush(ctx.sid, receipt_doc);
        let reason =
            super::roost_access::resolve_post_commit_error_reason(ctx.runtime, ctx.ws, &err).await;
        drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
        return Ok(SendTurnResult::Unknown {
            id: ctx.turn_id,
            reason: Some(reason),
        });
    }

    // Never write daemon-owned `:meta` `steerTurnStatuses` from the client.
    ctx.session_coord.set_steer_receipt(
        ctx.sid,
        ctx.turn_id.clone(),
        target_assistant_id.to_string(),
        "confirming",
    );
    ctx.session_coord
        .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
    ctx.session_coord
        .set_doc_value_and_flush(ctx.sid, receipt_doc);
    drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);

    let encrypted = matches!(
        ctx.runtime.e2ee_engine().workspace_security_mode(ctx.ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );
    let rpc_fut = async {
        if ctx.target_machine_id.is_empty() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "machine_unavailable",
            ));
        }
        best_effort_feature_rpc(
            ctx.runtime,
            ctx.ws,
            ctx.target_machine_id,
            "session/steer",
            json!({
                "sessionId": ctx.sid.0,
                "expectedTurnId": target_assistant_id,
                "userTurnId": ctx.turn_id,
                "userId": ctx.user_id,
                "timestamp": ctx.iso,
                "inputConfig": normalized_cfg,
            }),
        )
        .await
    };
    let target_rooms = session_roost_and_doc_rooms(ctx.ws, ctx.sid);
    let upload_fut = async {
        let upload = Box::pin(confirm_room_upload_bounded(
            ctx.runtime,
            ctx.ns,
            ctx.ws,
            ctx.sid,
            &target_rooms,
            remote_configured,
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        ))
        .await;
        if let Some(guard) = in_flight_guard {
            guard.finish();
        }
        if upload == RoostUploadOutcome::Confirmed
            && cloud_synced
            && let Err(err) = clear_roost_unconfirmed_uploads(
                ctx.runtime,
                ctx.ns,
                ctx.ws,
                ctx.sid,
                ctx.session_coord,
            )
            .await
        {
            let reason =
                super::roost_access::resolve_post_commit_error_reason(ctx.runtime, ctx.ws, &err)
                    .await;
            return RoostUploadOutcome::OfflineOrTimeout {
                reason: Some(reason),
            };
        }
        upload
    };
    let (rpc_res, upload) = tokio::join!(rpc_fut, upload_fut);

    let finish_ctx = RoostSteerFinishContext {
        runtime: ctx.runtime,
        ws: ctx.ws,
        ns: ctx.ns,
        sid: ctx.sid,
        catalog_coord: ctx.catalog_coord,
        session_coord: ctx.session_coord,
        writer_seed_b64: &writer_seed_b64,
        owner_hex: &owner_hex,
        target_machine_id: ctx.target_machine_id,
        target_assistant_id,
        turn_id: &ctx.turn_id,
        primary_turn_id: write_res.turn_id_hex.as_deref(),
        user_id: ctx.user_id,
        iso: ctx.iso,
        now_ms: ctx.now_ms,
        normalized_input_config: &normalized_cfg,
        remote_configured,
        encrypted,
        track_primary_unconfirmed: should_track_unconfirmed,
        doc: Some(ctx.doc),
        require_target_inactive: false,
        ensure_control_receipt_before_promote: false,
    };
    let finish = Box::pin(finish_roost_steer_after_rpc(&finish_ctx, rpc_res, upload)).await?;
    Ok(match finish {
        RoostSteerFinish::Applied => SendTurnResult::Accepted {
            id: ctx.turn_id,
            rpc_accepted: Some(true),
        },
        RoostSteerFinish::DaemonRecoveryOwned { reason } => SendTurnResult::Uploaded {
            id: ctx.turn_id,
            reason,
            awaiting_guide: Some(true),
        },
        RoostSteerFinish::PromotedToPending {
            reason,
            dispatch_accepted,
        } => {
            if dispatch_accepted {
                SendTurnResult::Accepted {
                    id: ctx.turn_id,
                    rpc_accepted: Some(true),
                }
            } else {
                SendTurnResult::Uploaded {
                    id: ctx.turn_id,
                    reason,
                    awaiting_guide: Some(false),
                }
            }
        }
        RoostSteerFinish::Unknown { reason } => SendTurnResult::Unknown {
            id: ctx.turn_id,
            reason,
        },
    })
}

/// Promotes an already-sealed Roost `pending_apply` primary (`Confirmed` or `PendingUpload`) to
/// `status: "pending"` via a same-owner `state:` patch + monotonic `:meta` + `session/dispatch-turn`
/// when replayed without `guide=true` or without an active assistant target. Never appends to `mq`.
pub(crate) async fn promote_existing_roost_pending_apply_turn(
    ctx: RoostSendTurnContext<'_>,
    pending_upload_primary_id: Option<&str>,
) -> PortResult<SendTurnResult> {
    let (writer_seed_b64, owner_hex) = match load_roost_writer_identity(ctx.runtime).await {
        Ok(id) => id,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason =
                resolve_canonical_forbidden_reason(ctx.runtime, ctx.ws, &err.message, false).await;
            return Ok(SendTurnResult::NotSent {
                reason,
                id: Some(ctx.turn_id),
            });
        }
        Err(err) => return Err(err),
    };
    if let Some(reason) = check_mid_call_local_write_block_reason(ctx.runtime, ctx.ws).await {
        return Ok(SendTurnResult::NotSent {
            reason,
            id: Some(ctx.turn_id),
        });
    }
    let (_, existing_doc) = read_session_doc_root(ctx.doc, ReadMode::LocalOnly).await?;
    let existing_steer_target =
        super::loro_steer_write::extract_steer_target_from_doc(&existing_doc, &ctx.turn_id);
    let normalized_cfg =
        normalize_roost_input_config(ctx.input_config, ctx.composed_text, ctx.meta_fields);
    let remote_configured = ctx.session_coord.is_remote_configured();
    let cloud_synced = remote_configured || ctx.runtime.remote_streams_configured();
    let encrypted = matches!(
        ctx.runtime.e2ee_engine().workspace_security_mode(ctx.ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );

    if ctx.existing_confirmed_primary.is_none() {
        let has_any_receipt = existing_doc
            .get("humanInputReceipts")
            .and_then(|m| m.get(&ctx.turn_id))
            .is_some();
        let receipt_doc = if has_any_receipt {
            existing_doc
        } else {
            match persist_roost_control_receipt(
                ctx.runtime,
                ctx.ws,
                ctx.doc,
                &ctx.turn_id,
                ctx.user_id,
                None,
            )
            .await
            {
                Ok(doc) => doc,
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    let reason = resolve_canonical_forbidden_reason(
                        ctx.runtime,
                        ctx.ws,
                        &err.message,
                        false,
                    )
                    .await;
                    return Ok(SendTurnResult::NotSent {
                        reason,
                        id: Some(ctx.turn_id),
                    });
                }
                Err(err) => return Err(err),
            }
        };
        let in_flight_guard = cloud_synced.then(|| {
            InFlightUploadGuard::new(ctx.session_coord, ctx.sid, pending_upload_primary_id)
        });
        ctx.session_coord
            .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
        ctx.session_coord
            .set_doc_value_and_flush(ctx.sid, receipt_doc);
        let target_rooms = session_roost_and_doc_rooms(ctx.ws, ctx.sid);
        let upload = Box::pin(confirm_room_upload_bounded(
            ctx.runtime,
            ctx.ns,
            ctx.ws,
            ctx.sid,
            &target_rooms,
            remote_configured,
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        ))
        .await;
        if let Some(guard) = in_flight_guard {
            guard.finish();
        }
        match upload {
            RoostUploadOutcome::Confirmed => {
                if cloud_synced
                    && let Err(err) = clear_roost_unconfirmed_uploads(
                        ctx.runtime,
                        ctx.ns,
                        ctx.ws,
                        ctx.sid,
                        ctx.session_coord,
                    )
                    .await
                {
                    let reason = super::roost_access::resolve_post_commit_error_reason(
                        ctx.runtime,
                        ctx.ws,
                        &err,
                    )
                    .await;
                    drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                    return Ok(SendTurnResult::Unknown {
                        id: ctx.turn_id,
                        reason: Some(reason),
                    });
                }
            }
            RoostUploadOutcome::Terminal { reason }
            | RoostUploadOutcome::WriteBlocked { reason, .. } => {
                if cloud_synced
                    && let Err(err) = record_roost_unconfirmed_upload(
                        ctx.runtime,
                        ctx.ns,
                        ctx.ws,
                        ctx.sid,
                        pending_upload_primary_id,
                        "user_turn",
                        &ctx.turn_id,
                        ctx.now_ms,
                        true,
                    )
                    .await
                {
                    lody_telemetry::tracing::warn!(
                        session_id = %ctx.sid.0,
                        error = %err.message,
                        "record_roost_unconfirmed_upload(403) failed in promote_existing_roost_pending_apply_turn"
                    );
                }
                drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                return Ok(SendTurnResult::Unknown {
                    id: ctx.turn_id,
                    reason: Some(reason),
                });
            }
            RoostUploadOutcome::OfflineOrTimeout { reason } => {
                drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                return Ok(SendTurnResult::Unknown {
                    id: ctx.turn_id,
                    reason,
                });
            }
        }
    }

    let primary_ref = ctx
        .existing_confirmed_primary
        .as_deref()
        .or(pending_upload_primary_id);
    let finish_ctx = RoostSteerFinishContext {
        runtime: ctx.runtime,
        ws: ctx.ws,
        ns: ctx.ns,
        sid: ctx.sid,
        catalog_coord: ctx.catalog_coord,
        session_coord: ctx.session_coord,
        writer_seed_b64: &writer_seed_b64,
        owner_hex: &owner_hex,
        target_machine_id: ctx.target_machine_id,
        target_assistant_id: &existing_steer_target,
        turn_id: &ctx.turn_id,
        primary_turn_id: primary_ref,
        user_id: ctx.user_id,
        iso: ctx.iso,
        now_ms: ctx.now_ms,
        normalized_input_config: &normalized_cfg,
        remote_configured,
        encrypted,
        track_primary_unconfirmed: false,
        doc: Some(ctx.doc),
        require_target_inactive: true,
        ensure_control_receipt_before_promote: ctx.existing_confirmed_primary.is_some(),
    };
    let finish = Box::pin(promote_roost_steer_branch_c2(&finish_ctx, None)).await?;
    drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
    Ok(match finish {
        RoostSteerFinish::Applied => SendTurnResult::Accepted {
            id: ctx.turn_id,
            rpc_accepted: Some(true),
        },
        RoostSteerFinish::PromotedToPending {
            dispatch_accepted, ..
        } => SendTurnResult::Accepted {
            id: ctx.turn_id,
            rpc_accepted: Some(dispatch_accepted),
        },
        RoostSteerFinish::DaemonRecoveryOwned { reason } => SendTurnResult::Uploaded {
            id: ctx.turn_id,
            reason,
            awaiting_guide: Some(true),
        },
        RoostSteerFinish::Unknown { reason } => SendTurnResult::Unknown {
            id: ctx.turn_id,
            reason,
        },
    })
}

pub(super) fn interrupt_target<'a>(
    root: &'a Value,
    parsed: &ControlTurnParams,
    current: Option<&str>,
    machine: &str,
) -> Result<(usize, &'a Value), &'static str> {
    if parsed.turn_id.trim().is_empty() || current != Some(parsed.turn_id.trim()) {
        return Err("stale_turn");
    }
    if machine.is_empty() || parsed.machine_id.trim() != machine {
        return Err("machine_unavailable");
    }
    let id = parsed.message_id.as_deref().unwrap_or_default().trim();
    let (index, item) = root["mq"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
        // A positional fallback can name a different row after reordering.
        .find(|(_, item)| {
            !id.is_empty()
                && (lody_mobile_projection::mq_item_turn_id(item) == Some(id)
                    || item.get("$cid").and_then(Value::as_str) == Some(id))
        })
        .ok_or("message_not_queued")?;
    if item["isEditing"] == true || (index != 0 && item["paused"] != true) {
        return Err("message_not_first");
    }
    if !item["acpSessionConfig"].is_object()
        || lody_mobile_projection::mq_item_turn_id(item).is_none()
    {
        return Err("invalid_queue");
    }
    Ok((index, item))
}

fn is_interrupt_duplicate_target(root: &Value, self_idx: usize, candidate_id: &str) -> bool {
    root["history"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|row| row["id"] == candidate_id)
        || root["mq"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .any(|(i, row)| i != self_idx && mq_item_matches_id(row, i, candidate_id))
}

/// Executes `controlTurn(action=steer, interrupt=true)` for both Roost and Loro sessions
/// (`REQ-WRITE-04`, `REQ-WRITE-07`, `REQ-GATE-10`, `#4770`). A forced follow-up stays in the
/// queue: only the daemon that owns the exact active assistant may release it and promote the row.
/// For unpaused, unburned, non-derived head items that already carry a `userId`, leaves `mq`
/// untouched (writing only missing human receipt / `queuePaused` when needed). For paused, burned,
/// derived, or unattributed items, re-authors and re-signs atomically via CAS (retiring burned
/// Roost primaries via idempotent `supersession` and clearing `burn` post-CAS), confirms `[doc]`
/// (or `[doc, roost]`) and `[:meta]` before calling `session/cancel { pauseInbox: false }`.
#[allow(clippy::too_many_arguments)]
pub(super) async fn steer_interrupt_queued_input(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    doc: &DocHandle,
    root_val: &Value,
    meta_fields: &BTreeMap<String, Value>,
    catalog_coord: &Arc<WorkspaceCatalogCoordinator>,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    is_roost: bool,
    parsed: &ControlTurnParams,
    current: Option<&str>,
) -> PortResult<ControlTurnResult> {
    let not_applied = |reason: &str| ControlTurnResult::NotApplied {
        reason: Some(reason.to_string()),
    };
    let machine_id = trimmed_str(meta_fields.get("machineId")).unwrap_or_default();
    let (item_idx, item) = match interrupt_target(root_val, parsed, current, &machine_id) {
        Ok(target) => target,
        Err(reason) => return Ok(not_applied(reason)),
    };
    let message_id = parsed.message_id.as_deref().unwrap_or_default().trim();
    let expected_turn_id = parsed.turn_id.trim();
    let is_paused = item.get("paused").and_then(Value::as_bool) == Some(true);
    let base_id = mq_item_turn_id(item).unwrap_or(message_id);

    let stable_mq_key = base_id.to_string();
    let burned_primary = if is_roost {
        match peek_roost_burned_primary(runtime, ns, ws, sid, &stable_mq_key).await {
            Ok(burned) => burned,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                return Ok(not_applied(&reason));
            }
            Err(err) => return Err(err),
        }
    } else {
        None
    };
    let has_burned_primary = burned_primary.is_some();

    let raw_cfg = item
        .get("acpSessionConfig")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let fallback_prompt = item.get("task").and_then(Value::as_str).unwrap_or("");
    let normalized_cfg = normalize_roost_input_config(&raw_cfg, fallback_prompt, meta_fields);
    let authorship = match evaluate_mq_caller_authorship(
        runtime,
        ws,
        root_val,
        item,
        base_id,
        has_burned_primary,
        &raw_cfg,
        &normalized_cfg,
    ) {
        Ok(plan) => plan,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(not_applied(&reason));
        }
        Err(err) => return Err(err),
    };
    let has_derived_from = authorship.has_derived_from;
    let has_derived_from_key = item.get("derivedFrom").is_some();
    let initial_item_user_id = authorship.item_user_id;
    let takes_caller_authorship = authorship.takes_caller_authorship;
    let has_dirty_steer_keys = raw_cfg.as_object().is_some_and(|fields| {
        [
            "_lodyDeliveryKind",
            "_lodySteerTarget",
            "_lodySteerMode",
            "e2eeIntent",
        ]
        .iter()
        .any(|key| fields.contains_key(*key))
    });

    let steer_msg_id = if has_burned_primary {
        random_uuid_v4()?
    } else if is_paused {
        // An earlier resend can itself have been paused by a later Stop. Derive
        // this attempt from the currently retired ID, as the native JS client does.
        format!("queue-resend:{base_id}")
    } else {
        base_id.to_string()
    };
    if is_interrupt_duplicate_target(root_val, item_idx, &steer_msg_id) {
        return Ok(not_applied("message_not_queued"));
    }
    if is_roost
        && !has_burned_primary
        && let Some(early) = super::steer::check_roost_steer_target_not_in_history(
            runtime,
            ns,
            ws,
            sid,
            session_coord,
            &steer_msg_id,
        )
        .await?
    {
        return Ok(early);
    }

    let now_ms = now_epoch_ms(runtime);
    let now_timestamp = now_iso(now_ms);
    let caller_user_id = if takes_caller_authorship
        || initial_item_user_id.is_none()
        || root_val["humanInputReceipts"].get(&steer_msg_id).is_none()
    {
        match require_user_id(runtime, None).await {
            Ok(id) => Some(id),
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                return Ok(not_applied(&reason));
            }
            Err(err) => return Err(err),
        }
    } else {
        None
    };
    let is_encrypted = matches!(
        runtime.e2ee_engine().workspace_security_mode(ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );
    let caller_already_owns_unmodified_head = !is_paused
        && !has_burned_primary
        && !has_derived_from
        && !has_derived_from_key
        && !has_dirty_steer_keys
        && raw_cfg == normalized_cfg
        && (!is_encrypted
            || can_reuse_roost_e2ee_intent(
                &raw_cfg,
                &normalized_cfg,
                trimmed_str(item.get("e2eeIntent")).as_deref(),
            ))
        && root_val["humanInputReceipts"].get(&steer_msg_id).is_none()
        && item["author"]
            .get("kind")
            .is_none_or(|kind| kind == "human")
        && initial_item_user_id.is_some()
        && initial_item_user_id.as_deref() == caller_user_id.as_deref();
    let needs_row_prep = if caller_already_owns_unmodified_head {
        false
    } else {
        takes_caller_authorship || raw_cfg != normalized_cfg || has_derived_from_key
    };

    let mut burned_retired = false;
    if needs_row_prep {
        let user_id = if takes_caller_authorship {
            match caller_user_id.clone() {
                Some(id) => id,
                None => match require_user_id(runtime, None).await {
                    Ok(id) => id,
                    Err(err) if err.kind == PortErrorKind::Forbidden => {
                        let reason =
                            resolve_canonical_forbidden_reason(runtime, ws, &err.message, false)
                                .await;
                        return Ok(not_applied(&reason));
                    }
                    Err(err) => return Err(err),
                },
            }
        } else {
            match initial_item_user_id.clone() {
                Some(id) => id,
                None => match caller_user_id.clone() {
                    Some(id) => id,
                    None => match require_user_id(runtime, None).await {
                        Ok(id) => id,
                        Err(err) if err.kind == PortErrorKind::Forbidden => {
                            let reason = resolve_canonical_forbidden_reason(
                                runtime,
                                ws,
                                &err.message,
                                false,
                            )
                            .await;
                            return Ok(not_applied(&reason));
                        }
                        Err(err) => return Err(err),
                    },
                },
            }
        };
        let existing_intent = if takes_caller_authorship {
            None
        } else {
            trimmed_str(item.get("e2eeIntent"))
        };
        let e2ee_intent = match resolve_roost_e2ee_intent(
            runtime,
            ws,
            &machine_id,
            sid,
            &steer_msg_id,
            &raw_cfg,
            &normalized_cfg,
            existing_intent,
        )
        .await
        {
            Ok(intent) => intent,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                return Ok(not_applied(&reason));
            }
            Err(err) => return Err(err),
        };

        let burned_writer_seed_b64 = if burned_primary.is_some() {
            match load_roost_writer_identity(runtime).await {
                Ok((seed, _)) => Some(seed),
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    let reason =
                        resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                    return Ok(not_applied(&reason));
                }
                Err(err) => return Err(err),
            }
        } else {
            None
        };

        let mut updated_doc = None;
        let mut committed = false;
        let mut supersession_written = false;
        let mut prep_abort_reason: Option<String> = None;
        for _attempt in 0..S3_S4_CAS_RETRIES {
            let (room_tx_id, fresh) = match read_session_doc_root(doc, ReadMode::LocalOnly).await {
                Ok(pair) => pair,
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    prep_abort_reason = Some(
                        resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await,
                    );
                    break;
                }
                Err(err) => {
                    if supersession_written {
                        drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                    }
                    return Err(err);
                }
            };
            let fresh_mq = fresh
                .get("mq")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let Some((cur_idx, cur_item)) = fresh_mq.iter().enumerate().find(|(_, entry)| {
                mq_item_turn_id(entry) == Some(message_id)
                    || entry.get("$cid").and_then(Value::as_str) == Some(message_id)
            }) else {
                prep_abort_reason = Some("message_not_queued".to_string());
                break;
            };
            let cur_paused = cur_item.get("paused").and_then(Value::as_bool) == Some(true);
            if cur_item["isEditing"] == true || (cur_idx != 0 && !cur_paused) {
                prep_abort_reason = Some("message_not_first".to_string());
                break;
            }
            if !cur_item["acpSessionConfig"].is_object() || mq_item_turn_id(cur_item).is_none() {
                prep_abort_reason = Some("invalid_queue".to_string());
                break;
            }
            if mq_item_turn_id(cur_item) != Some(base_id) {
                prep_abort_reason = Some("steer_unconfirmed".to_string());
                break;
            }
            if cur_paused != is_paused && !has_burned_primary {
                prep_abort_reason = Some("steer_unconfirmed".to_string());
                break;
            }
            if is_interrupt_duplicate_target(&fresh, cur_idx, &steer_msg_id) {
                prep_abort_reason = Some("message_not_queued".to_string());
                break;
            }
            let cur_has_derived_from = cur_item.get("derivedFrom").is_some_and(|v| !v.is_null());
            if cur_has_derived_from != has_derived_from {
                prep_abort_reason = Some("steer_unconfirmed".to_string());
                break;
            }
            let cur_user_id = trimmed_str(cur_item.get("userId"));
            if cur_user_id != initial_item_user_id {
                prep_abort_reason = Some("steer_unconfirmed".to_string());
                break;
            }
            let cur_cfg = cur_item
                .get("acpSessionConfig")
                .cloned()
                .unwrap_or_else(|| json!({}));
            if cur_cfg != raw_cfg {
                prep_abort_reason = Some("steer_unconfirmed".to_string());
                break;
            }
            if !takes_caller_authorship {
                let cur_receipt_matches = initial_item_user_id.as_deref().is_some_and(|uid| {
                    fresh
                        .get("humanInputReceipts")
                        .and_then(|m| m.get(base_id))
                        .and_then(|r| r.get("userId"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        == Some(uid)
                });
                if !cur_receipt_matches {
                    prep_abort_reason = Some("steer_unconfirmed".to_string());
                    break;
                }
            }
            let has_cur_derived_from_key = cur_item.get("derivedFrom").is_some();
            let mut ops = Vec::new();
            let target_idx = if cur_idx > 0 && cur_paused {
                ops.push(json!({
                    "op": "move",
                    "from": ["mq", cur_idx],
                    "to": ["mq", 0],
                }));
                0
            } else {
                cur_idx
            };
            if cur_paused {
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", target_idx, "paused"],
                    "value": false,
                }));
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", target_idx, "timestamp"],
                    "value": now_timestamp.clone(),
                }));
            }
            if cur_paused || has_burned_primary {
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", target_idx, "userTurnId"],
                    "value": steer_msg_id,
                }));
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", target_idx, "operationId"],
                    "value": format!("queue:{steer_msg_id}"),
                }));
            }
            if takes_caller_authorship {
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", target_idx, "userId"],
                    "value": user_id,
                }));
                if cur_item.get("author").is_some() {
                    ops.push(json!({
                        "op": "unset",
                        "path": ["mq", target_idx, "author"],
                    }));
                }
                if cur_item.get("userName").is_some() {
                    ops.push(json!({
                        "op": "unset",
                        "path": ["mq", target_idx, "userName"],
                    }));
                }
            }
            if has_cur_derived_from_key {
                ops.push(json!({
                    "op": "unset",
                    "path": ["mq", target_idx, "derivedFrom"],
                }));
            }
            ops.push(json!({
                "op": "set",
                "path": ["mq", target_idx, "acpSessionConfig"],
                "value": normalized_cfg.clone(),
            }));
            if let Some(ref intent) = e2ee_intent {
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", target_idx, "e2eeIntent"],
                    "value": intent,
                }));
            }
            push_map_entry_set_op(
                &mut ops,
                &fresh,
                "humanInputReceipts",
                &steer_msg_id,
                json!({ "userId": user_id }),
            );
            if fresh["meta"]["queuePaused"] == true {
                ops.push(json!({
                    "op": "set",
                    "path": ["meta", "queuePaused"],
                    "value": false,
                }));
            }

            if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
                prep_abort_reason = Some(block_reason);
                break;
            }

            if let Some(ref burned) = burned_primary
                && !supersession_written
            {
                let writer_seed_b64 = burned_writer_seed_b64.as_deref().ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Internal,
                        "missing preloaded roost writer seed for burned primary",
                    )
                })?;
                if let Err(err) =
                    retire_burned_primary_supersession(ns, ws, sid, writer_seed_b64, burned).await
                {
                    if err.kind == PortErrorKind::Forbidden {
                        prep_abort_reason = Some(
                            resolve_canonical_forbidden_reason(runtime, ws, &err.message, false)
                                .await,
                        );
                        break;
                    }
                    return Err(err);
                }
                supersession_written = true;
                if let Some(block_reason) =
                    check_mid_call_local_write_block_reason(runtime, ws).await
                {
                    prep_abort_reason = Some(block_reason);
                    break;
                }
            }

            let cas_res = match apply_doc_patch_cas(doc, ops, room_tx_id).await {
                Ok(res) => res,
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    prep_abort_reason = Some(
                        resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await,
                    );
                    break;
                }
                Err(err) => {
                    if supersession_written {
                        drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                    }
                    return Err(err);
                }
            };
            if cas_res.is_ok() {
                if burned_primary.is_some() {
                    if let Err(err) =
                        clear_roost_burned_primary(runtime, ns, ws, sid, &stable_mq_key).await
                    {
                        let reason = super::roost_access::resolve_post_commit_error_reason(
                            runtime, ws, &err,
                        )
                        .await;
                        drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                        return Ok(not_applied(&reason));
                    }
                    burned_retired = true;
                }
                if let Ok((_, after)) = read_session_doc_root(doc, ReadMode::LocalOnly).await {
                    updated_doc = Some(after);
                }
                committed = true;
                break;
            }
        }
        if let Some(reason) = prep_abort_reason {
            if supersession_written {
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            }
            return Ok(not_applied(&reason));
        }
        if !committed {
            if supersession_written {
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            }
            return Ok(not_applied("queue_changed"));
        }
        if let Some(after) = updated_doc {
            session_coord.set_doc_value_and_flush(sid, after);
        }
    } else {
        // Leave an unpaused, unburned head item's `mq` row intact; only attach a missing
        // caller-owned human receipt or clear `meta.queuePaused` when needed (`#4770`).
        let mut updated_doc = None;
        let mut committed = false;
        for _attempt in 0..S3_S4_CAS_RETRIES {
            let (room_tx_id, fresh) = match read_session_doc_root(doc, ReadMode::LocalOnly).await {
                Ok(pair) => pair,
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    let reason =
                        resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                    return Ok(not_applied(&reason));
                }
                Err(err) => return Err(err),
            };
            let fresh_mq = fresh
                .get("mq")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let Some((cur_idx, cur_item)) = fresh_mq.iter().enumerate().find(|(_, entry)| {
                mq_item_turn_id(entry) == Some(message_id)
                    || entry.get("$cid").and_then(Value::as_str) == Some(message_id)
            }) else {
                return Ok(not_applied("message_not_queued"));
            };
            if cur_item["isEditing"] == true || cur_idx != 0 {
                return Ok(not_applied("message_not_first"));
            }
            if cur_item.get("paused").and_then(Value::as_bool) == Some(true) {
                return Ok(not_applied("steer_unconfirmed"));
            }
            if mq_item_turn_id(cur_item) != Some(base_id) {
                return Ok(not_applied("steer_unconfirmed"));
            }
            if is_interrupt_duplicate_target(&fresh, cur_idx, &steer_msg_id) {
                return Ok(not_applied("message_not_queued"));
            }
            let cur_has_derived_from = cur_item.get("derivedFrom").is_some_and(|v| !v.is_null());
            if cur_has_derived_from != has_derived_from {
                return Ok(not_applied("steer_unconfirmed"));
            }
            let cur_user_id = trimmed_str(cur_item.get("userId"));
            if cur_user_id != initial_item_user_id {
                return Ok(not_applied("steer_unconfirmed"));
            }
            let cur_cfg = cur_item
                .get("acpSessionConfig")
                .cloned()
                .unwrap_or_else(|| json!({}));
            if cur_cfg != raw_cfg {
                return Ok(not_applied("steer_unconfirmed"));
            }
            if is_encrypted
                && !can_reuse_roost_e2ee_intent(
                    &cur_cfg,
                    &normalized_cfg,
                    trimmed_str(cur_item.get("e2eeIntent")).as_deref(),
                )
            {
                return Ok(not_applied("steer_unconfirmed"));
            }
            let mut ops = Vec::new();
            match fresh
                .get("humanInputReceipts")
                .and_then(|m| m.get(&steer_msg_id))
            {
                Some(existing_receipt) => {
                    let receipt_matches = cur_user_id.as_deref().is_some_and(|uid| {
                        existing_receipt
                            .get("userId")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            == Some(uid)
                    });
                    if !receipt_matches {
                        return Ok(not_applied("steer_unconfirmed"));
                    }
                }
                None => {
                    if cur_item["derivedFrom"].is_null()
                        && cur_item["author"]
                            .get("kind")
                            .is_none_or(|kind| kind == "human")
                        && let Some(ref uid) = cur_user_id
                        && caller_user_id.as_deref() == Some(uid.as_str())
                    {
                        push_map_entry_set_op(
                            &mut ops,
                            &fresh,
                            "humanInputReceipts",
                            &steer_msg_id,
                            json!({ "userId": uid }),
                        );
                    } else {
                        return Ok(not_applied("steer_unconfirmed"));
                    }
                }
            }
            if fresh["meta"]["queuePaused"] == true {
                ops.push(json!({
                    "op": "set",
                    "path": ["meta", "queuePaused"],
                    "value": false,
                }));
            }
            if ops.is_empty() {
                committed = true;
                break;
            }
            if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
                return Ok(not_applied(&block_reason));
            }
            let cas_res = match apply_doc_patch_cas(doc, ops, room_tx_id).await {
                Ok(res) => res,
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    let reason =
                        resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                    return Ok(not_applied(&reason));
                }
                Err(err) => return Err(err),
            };
            if cas_res.is_ok() {
                if let Ok((_, after)) = read_session_doc_root(doc, ReadMode::LocalOnly).await {
                    updated_doc = Some(after);
                }
                committed = true;
                break;
            }
        }
        if !committed {
            return Ok(not_applied("queue_changed"));
        }
        if let Some(after) = updated_doc {
            session_coord.set_doc_value_and_flush(sid, after);
        }
    }

    // Always confirm `[doc]` (and `[roost]` when retiring a burned primary) before updating
    // `:meta` or firing `session/cancel { pauseInbox: false }`, even when `needs_row_prep == false`
    // (e.g. retrying after a failed `[doc]`/`[doc, roost]` upload or prior unconfirmed `mq` write).
    let mut confirm_rooms = vec![RoomKey::doc(session_doc_id(sid))];
    if burned_retired {
        confirm_rooms.push(RoomKey::new(
            RoomKind::RoostStream,
            session_roost_id(ws, sid),
        ));
    }
    let remote_configured = session_coord.is_remote_configured();
    let cloud_synced = remote_configured || runtime.remote_streams_configured();
    let doc_upload = confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        &confirm_rooms,
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    match doc_upload {
        RoostUploadOutcome::Confirmed => {
            if burned_retired
                && cloud_synced
                && let Err(err) =
                    clear_roost_unconfirmed_uploads(runtime, ns, ws, sid, session_coord).await
            {
                let reason =
                    super::roost_access::resolve_post_commit_error_reason(runtime, ws, &err).await;
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(not_applied(&reason));
            }
            if burned_retired {
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            }
        }
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            if burned_retired {
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            }
            return Ok(not_applied(&reason));
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            if burned_retired {
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            }
            return Ok(not_applied(
                reason.as_deref().unwrap_or("steer_unconfirmed"),
            ));
        }
    }

    if let Err(err) =
        publish_send_meta_cas(runtime, ws, ns, sid, &steer_msg_id, now_ms, false).await
    {
        if err.kind == PortErrorKind::Forbidden {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(not_applied(&reason));
        }
        return Err(err);
    }
    let meta_upload = confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        &[RoomKey::meta()],
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    match meta_upload {
        RoostUploadOutcome::Confirmed => {
            flush_catalog_after_mutation_best_effort(catalog_coord, "controlTurn(steer,interrupt)")
                .await;
        }
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            return Ok(not_applied(&reason));
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            return Ok(not_applied(
                reason.as_deref().unwrap_or("steer_unconfirmed"),
            ));
        }
    }

    let cancel = best_effort_feature_rpc(
        runtime,
        ws,
        &machine_id,
        "session/cancel",
        json!({
            "sessionId": sid.0,
            "turnId": expected_turn_id,
            "pauseInbox": false,
        }),
    );
    match tokio::time::timeout(std::time::Duration::from_secs(5), cancel).await {
        Ok(Ok(reply))
            if reply["success"] == true && reply.get("sessionId").is_none_or(|v| v == &sid.0) =>
        {
            Ok(ControlTurnResult::Applied)
        }
        _ => Ok(not_applied("steer_unconfirmed")),
    }
}
