//! Loro `sendTurn(guide=true)` steer execution and proven-non-execution promotion helpers
//! (`REQ-WRITE-02`, `REQ-WRITE-06`), extracted from `rpc/steer.rs` to keep both modules well
//! below the architecture line ceiling.

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use lody_mobile_projection::{RoostProjectionOptions, SendTurnResult};
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::RoomKey;
use loro_repo_client::{DocHandle, Namespace, ReadMode};
use serde_json::{Value, json};

use super::roost_access::{
    RoostReadSync, check_mid_call_local_write_block_reason, find_roost_turn_by_id,
    read_roost_ui_window, resolve_canonical_forbidden_reason,
};
use super::roost_ops::{
    ROOST_RECOVERY_PULL_TIMEOUT_MS, map_roost_read_error, pull_room_strict_bounded,
};
use super::roost_steer_write::{
    BranchC2MetaDecision, BranchC2ReceiptAction, ClassifiedSteerRpc, RoostSteerFinish,
    RoostSteerFinishContext, apply_branch_c2_receipt_action, apply_daemon_recovery_receipt,
    classify_meta_before_branch_c2_promotion, classify_steer_rpc_outcome,
};
use super::roost_write::{
    ROOST_UPLOAD_ACK_TIMEOUT_MS, RoostUploadOutcome, confirm_room_upload_bounded,
};
use super::steer::{
    SteerUserRowInput, append_steer_turn_doc_cas, build_steer_user_row,
    commit_applied_steer_doc_cas,
};
use super::turns_helpers::{
    find_active_assistant_turn_id, history_entry_in_flight, loro_meta_latest_strictly_later,
    publish_send_meta_cas, should_dispatch_loro_turn,
};
use super::{
    S3_S4_CAS_RETRIES, apply_doc_patch_cas, best_effort_feature_rpc, load_session_meta_fields_cas,
    read_session_doc_root, trimmed_str,
};
use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::rooms::session_doc_id;
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;

pub(super) struct LoroGuideTurnContext<'a> {
    pub runtime: &'a LodyClientRuntime,
    pub ws: &'a WorkspaceId,
    pub ns: &'a Namespace,
    pub sid: &'a SessionId,
    pub doc: &'a DocHandle,
    pub catalog_coord: &'a Arc<WorkspaceCatalogCoordinator>,
    pub session_coord: &'a Arc<WorkspaceSessionCoordinator>,
    pub meta_fields: &'a BTreeMap<String, Value>,
    pub target_machine_id: &'a str,
    pub turn_id: String,
    pub user_id: &'a str,
    pub now_ms: u64,
    pub iso: &'a str,
    pub composed_text: &'a str,
    pub input_config: &'a Value,
    pub e2ee_intent: Option<&'a str>,
}

#[derive(Debug)]
pub(super) enum LoroSteerPromoteOutcome {
    Promoted(Value),
    AlreadyProgressed {
        status: Option<String>,
        has_reply: bool,
    },
    Missing,
}

pub(super) fn plan_promote_loro_steer_to_pending_ops(
    root_val: &Value,
    turn_id: &str,
) -> Result<Vec<Value>, Option<(Option<String>, bool)>> {
    let Some(history) = root_val.get("history").and_then(Value::as_array) else {
        return Err(None);
    };
    let has_reply = history.iter().any(|e| {
        e.get("role").and_then(Value::as_str) == Some("assistant")
            && e.get("userTurnId").and_then(Value::as_str) == Some(turn_id)
    });
    let Some(idx) = history.iter().rposition(|e| {
        e.get("role").and_then(Value::as_str) == Some("user")
            && e.get("id").and_then(Value::as_str) == Some(turn_id)
    }) else {
        return Err(None);
    };
    let entry = &history[idx];
    let cur_status = entry.get("status").and_then(Value::as_str);
    if has_reply || !matches!(cur_status, None | Some("" | "pending_apply")) {
        return Err(Some((cur_status.map(ToOwned::to_owned), has_reply)));
    }
    let mut ops = vec![
        json!({
            "op": "set",
            "path": ["history", idx, "status"],
            "value": "pending",
        }),
        json!({
            "op": "set",
            "path": ["history", idx, "read"],
            "value": false,
        }),
    ];
    if entry.pointer("/inputConfig/_lodyDeliveryKind").is_some() {
        ops.push(json!({
            "op": "unset",
            "path": ["history", idx, "inputConfig", "_lodyDeliveryKind"],
        }));
    }
    Ok(ops)
}

pub(super) async fn promote_loro_steer_to_pending_doc_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    doc: &DocHandle,
    mode: ReadMode,
    turn_id: &str,
) -> PortResult<LoroSteerPromoteOutcome> {
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fresh) = read_session_doc_root(doc, mode).await?;
        let ops = match plan_promote_loro_steer_to_pending_ops(&fresh, turn_id) {
            Ok(ops) => ops,
            Err(None) => return Ok(LoroSteerPromoteOutcome::Missing),
            Err(Some((status, has_reply))) => {
                return Ok(LoroSteerPromoteOutcome::AlreadyProgressed { status, has_reply });
            }
        };
        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
            return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
        }
        if (apply_doc_patch_cas(doc, ops, room_tx_id).await?).is_ok() {
            let (_, after) = read_session_doc_root(doc, mode).await?;
            return Ok(LoroSteerPromoteOutcome::Promoted(after));
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "loro steer promotion conflicted after CAS retries",
    ))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LoroSteerPromoteMode {
    /// Called immediately after `session/steer` RPC proved non-execution (`no-active-turn`,
    /// `stale-turn`, `unsupported`, `promotion-failed`, or provable pre-send failure).
    ProvenNonExecution,
    /// Called when replaying an existing `pending_apply` turn without `session/steer` RPC
    /// proof (`sendTurn(id, guide=false/None)` or stale-local `guide=true`); MUST fail closed
    /// while the steered target assistant is still active, canceled, or undecided in `:meta`.
    UnprovenPendingApplyReplay,
}

pub(super) fn extract_steer_target_from_doc(doc: &Value, turn_id: &str) -> String {
    doc.get("lodySteerLinks")
        .and_then(|m| m.get(turn_id))
        .and_then(|l| l.get("targetId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("")
        .to_string()
}

fn assistant_entry_was_canceled(entry: &Value) -> bool {
    matches!(
        trimmed_str(entry.get("status")).as_deref(),
        Some("canceled" | "cancelled")
    ) || matches!(
        trimmed_str(entry.get("stopReason")).as_deref(),
        Some("canceled" | "cancelled")
    )
}

fn cancel_target_matches(
    cancel_turn_id: &str,
    turn_id: &str,
    target_assistant_id: &str,
    target_user_turn_id: Option<&str>,
) -> bool {
    cancel_turn_id == turn_id
        || (!target_assistant_id.is_empty() && cancel_turn_id == target_assistant_id)
        || target_user_turn_id.is_some_and(|uid| !uid.is_empty() && cancel_turn_id == uid)
}

/// Pure `:meta` + `:s:<sid>.cancelRequest` fail-closed gate for unproven `pending_apply` replay
/// (when no `session/steer` RPC proved non-execution). Evaluated AFTER
/// `classify_meta_before_branch_c2_promotion` and AFTER verifying the turn itself is still
/// `status ∈ {"pending_apply", ""}` with no assistant reply.
pub(super) fn classify_unproven_pending_apply_replay_meta(
    fresh_meta: &BTreeMap<String, Value>,
    fresh_doc: &Value,
    turn_id: &str,
    target_assistant_id: &str,
    target_user_turn_id: Option<&str>,
) -> Option<BranchC2MetaDecision> {
    if fresh_meta
        .get("steerTurnStatuses")
        .and_then(|statuses| statuses.get(turn_id))
        .and_then(|v| trimmed_str(Some(v)))
        .as_deref()
        == Some("pending_apply")
    {
        return Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("steer_outcome_unknown".to_string()),
            },
            receipt: BranchC2ReceiptAction::MarkUnknownAndUncertain,
        });
    }
    let op_id = format!("steer:{turn_id}");
    if let Some(entry) = fresh_meta
        .get("steerOperationLedger")
        .and_then(|ledger| ledger.get(&op_id))
    {
        let settled_not_applied = trimmed_str(entry.get("phase")).as_deref() == Some("settled")
            && trimmed_str(entry.get("delivery")).as_deref() == Some("not_applied");
        if !settled_not_applied {
            return Some(BranchC2MetaDecision {
                finish: RoostSteerFinish::Unknown {
                    reason: Some("steer_outcome_unknown".to_string()),
                },
                receipt: BranchC2ReceiptAction::MarkUnknownAndUncertain,
            });
        }
    }

    let cancel_req = fresh_doc.get("cancelRequest").filter(|v| v.is_object());
    let cancel_req_id = cancel_req.and_then(|c| trimmed_str(c.get("id")));
    let cancel_req_turn_id = cancel_req.and_then(|c| trimmed_str(c.get("turnId")));
    let cancel_req_pauses_inbox =
        cancel_req.is_some_and(|c| c.get("pauseInbox").and_then(Value::as_bool) != Some(false));
    let doc_queue_paused = fresh_doc
        .pointer("/meta/queuePaused")
        .and_then(Value::as_bool)
        == Some(true)
        || fresh_meta.get("queuePaused").and_then(Value::as_bool) == Some(true);

    if let Some(marker) = trimmed_str(fresh_meta.get("lastCanceledTurn")) {
        if let Some(req_id) = marker
            .strip_prefix("cancel-request:")
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if cancel_req_id.as_deref() != Some(req_id) || cancel_req_turn_id.is_none() {
                return Some(BranchC2MetaDecision {
                    finish: RoostSteerFinish::Unknown {
                        reason: Some("steer_outcome_unknown".to_string()),
                    },
                    receipt: BranchC2ReceiptAction::MarkUnknownAndUncertain,
                });
            }
            if cancel_req_pauses_inbox
                && let Some(ct) = cancel_req_turn_id.as_deref()
                && (ct == "cancel-active"
                    || cancel_target_matches(ct, turn_id, target_assistant_id, target_user_turn_id))
            {
                return Some(BranchC2MetaDecision {
                    finish: RoostSteerFinish::Unknown {
                        reason: Some("canceled".to_string()),
                    },
                    receipt: BranchC2ReceiptAction::ClearReceiptAndUncertain,
                });
            }
        } else if cancel_target_matches(&marker, turn_id, target_assistant_id, target_user_turn_id)
        {
            return Some(BranchC2MetaDecision {
                finish: RoostSteerFinish::Unknown {
                    reason: Some("canceled".to_string()),
                },
                receipt: BranchC2ReceiptAction::ClearReceiptAndUncertain,
            });
        }
    }

    // TS daemon clears `:meta.lastCanceledTurn` on Stop finalization while leaving
    // `:s:<sid>.cancelRequest` intact (`session-execution-service.ts`). Honor a Stop
    // `cancelRequest` (`pauseInbox != false`) naming our steered target or active-pause Stop.
    if cancel_req_pauses_inbox
        && let Some(ct) = cancel_req_turn_id.as_deref()
        && (cancel_target_matches(ct, turn_id, target_assistant_id, target_user_turn_id)
            || (ct == "cancel-active" && doc_queue_paused))
    {
        return Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("canceled".to_string()),
            },
            receipt: BranchC2ReceiptAction::ClearReceiptAndUncertain,
        });
    }
    None
}

fn find_loro_assistant_entry<'a>(doc: &'a Value, target_assistant_id: &str) -> Option<&'a Value> {
    doc.get("history")
        .and_then(Value::as_array)?
        .iter()
        .rev()
        .find(|entry| {
            entry.get("role").and_then(Value::as_str) == Some("assistant")
                && entry.get("id").and_then(Value::as_str) == Some(target_assistant_id)
        })
}

/// Fail-closed gate for unproven Loro `pending_apply` replay (`INV-6` symmetry with Roost).
/// Returns `(effective_target_assistant_id, Some(decision))` when promotion must be blocked.
pub(super) fn check_unproven_loro_pending_apply_replay_gate(
    fresh_meta: &BTreeMap<String, Value>,
    fresh_doc: &Value,
    turn_id: &str,
    fallback_target: &str,
) -> (String, Option<BranchC2MetaDecision>) {
    let doc_target = extract_steer_target_from_doc(fresh_doc, turn_id);
    let effective_target = if !doc_target.is_empty() {
        doc_target
    } else {
        fallback_target.trim().to_string()
    };
    let target_entry = if !effective_target.is_empty() {
        find_loro_assistant_entry(fresh_doc, &effective_target)
    } else {
        None
    };
    let target_user_turn_id = target_entry.and_then(|e| trimmed_str(e.get("userTurnId")));
    if let Some(decision) = classify_unproven_pending_apply_replay_meta(
        fresh_meta,
        fresh_doc,
        turn_id,
        &effective_target,
        target_user_turn_id.as_deref(),
    ) {
        return (effective_target, Some(decision));
    }
    if let Some(entry) = target_entry {
        if assistant_entry_was_canceled(entry) {
            return (
                effective_target,
                Some(BranchC2MetaDecision {
                    finish: RoostSteerFinish::Unknown {
                        reason: Some("canceled".to_string()),
                    },
                    receipt: BranchC2ReceiptAction::ClearReceiptAndUncertain,
                }),
            );
        }
        if history_entry_in_flight(entry) {
            return (
                effective_target,
                Some(BranchC2MetaDecision {
                    finish: RoostSteerFinish::Unknown {
                        reason: Some("steer_outcome_unknown".to_string()),
                    },
                    receipt: BranchC2ReceiptAction::MarkUnknownAndUncertain,
                }),
            );
        }
        return (effective_target, None);
    }
    if find_active_assistant_turn_id(Some(fresh_doc), &[], &RoostProjectionOptions::default())
        .is_some()
    {
        return (
            effective_target,
            Some(BranchC2MetaDecision {
                finish: RoostSteerFinish::Unknown {
                    reason: Some("steer_outcome_unknown".to_string()),
                },
                receipt: BranchC2ReceiptAction::MarkUnknownAndUncertain,
            }),
        );
    }
    (effective_target, None)
}

/// Fail-closed gate for unproven Roost `pending_apply` replay. Assumes `:meta`, `{ws}:sh:{sid}`,
/// and `:s:<sid>` were strictly pulled when online before invocation.
pub(super) async fn check_unproven_roost_pending_apply_replay_gate(
    ctx: &RoostSteerFinishContext<'_>,
    fresh_meta: &BTreeMap<String, Value>,
) -> PortResult<(String, Option<BranchC2MetaDecision>)> {
    let fresh_doc = if let Some(doc) = ctx.doc {
        read_session_doc_root(doc, ReadMode::LocalOnly).await?.1
    } else {
        Value::Null
    };
    let doc_target = extract_steer_target_from_doc(&fresh_doc, ctx.turn_id);
    let effective_target = if !doc_target.is_empty() {
        doc_target
    } else {
        ctx.target_assistant_id.trim().to_string()
    };
    let target_entry: Option<Value> = if !effective_target.is_empty() {
        let roost_target = match Box::pin(find_roost_turn_by_id(
            ctx.ns,
            ctx.ws,
            ctx.sid,
            &effective_target,
            RoostReadSync::LocalOnly,
            ctx.encrypted,
            Some(ctx.owner_hex.to_string()),
        ))
        .await
        {
            Ok(entry) => entry,
            Err(err) => return Err(map_roost_read_error(ctx.runtime, ctx.ws, err).await),
        };
        if let Some(proj) = roost_target {
            Some(proj.entry)
        } else {
            find_loro_assistant_entry(&fresh_doc, &effective_target).cloned()
        }
    } else {
        None
    };
    let target_user_turn_id = target_entry
        .as_ref()
        .and_then(|e| trimmed_str(e.get("userTurnId")));
    if let Some(decision) = classify_unproven_pending_apply_replay_meta(
        fresh_meta,
        &fresh_doc,
        ctx.turn_id,
        &effective_target,
        target_user_turn_id.as_deref(),
    ) {
        return Ok((effective_target, Some(decision)));
    }
    if let Some(entry) = target_entry.as_ref() {
        if assistant_entry_was_canceled(entry) {
            return Ok((
                effective_target,
                Some(BranchC2MetaDecision {
                    finish: RoostSteerFinish::Unknown {
                        reason: Some("canceled".to_string()),
                    },
                    receipt: BranchC2ReceiptAction::ClearReceiptAndUncertain,
                }),
            ));
        }
        let active = entry.get("role").and_then(Value::as_str) == Some("assistant")
            && history_entry_in_flight(entry);
        return Ok((
            effective_target,
            active.then_some(BranchC2MetaDecision {
                finish: RoostSteerFinish::Unknown {
                    reason: Some("steer_outcome_unknown".to_string()),
                },
                receipt: BranchC2ReceiptAction::MarkUnknownAndUncertain,
            }),
        ));
    }
    let page = match Box::pin(read_roost_ui_window(
        ctx.ns,
        ctx.ws,
        ctx.sid,
        None,
        64,
        ReadMode::LocalOnly,
        ctx.encrypted,
        Some(ctx.owner_hex.to_string()),
        &HashSet::new(),
        &HashSet::new(),
    ))
    .await
    {
        Ok(page) => page,
        Err(err) => return Err(map_roost_read_error(ctx.runtime, ctx.ws, err).await),
    };
    let proj_opts = RoostProjectionOptions {
        encrypted: ctx.encrypted,
        local_owner_hex: Some(ctx.owner_hex.to_string()),
        suppressed_turn_ids: page.suppressed_turn_ids,
        authoritative_primary_by_business_id: Some(page.authoritative_primary_by_business_id),
    };
    let active = find_active_assistant_turn_id(
        (!fresh_doc.is_null()).then_some(&fresh_doc),
        &page.turns,
        &proj_opts,
    )
    .is_some();
    Ok((
        effective_target,
        active.then_some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("steer_outcome_unknown".to_string()),
            },
            receipt: BranchC2ReceiptAction::MarkUnknownAndUncertain,
        }),
    ))
}

async fn promote_loro_guide_after_proven_non_execution(
    ctx: &LoroGuideTurnContext<'_>,
    target_assistant_id: &str,
    doc_room: &RoomKey,
    remote_configured: bool,
    promo_reason: Option<String>,
) -> PortResult<SendTurnResult> {
    promote_loro_guide_after_proven_non_execution_inner(
        ctx,
        target_assistant_id,
        doc_room,
        remote_configured,
        promo_reason,
        LoroSteerPromoteMode::ProvenNonExecution,
    )
    .await
}

/// Promotes an already-persisted Loro `pending_apply` history entry to `status: "pending"` +
/// monotonic `:meta` + `session/dispatch-turn` when replayed without `guide=true` or without an
/// active assistant target. Never appends a duplicate entry to `mq` and fails closed when the
/// steered target assistant is still active, canceled, or undecided in `:meta`.
pub(super) async fn promote_existing_loro_pending_apply_turn(
    ctx: LoroGuideTurnContext<'_>,
) -> PortResult<SendTurnResult> {
    let (_, existing_doc) = read_session_doc_root(ctx.doc, ReadMode::LocalOnly).await?;
    let existing_steer_target = extract_steer_target_from_doc(&existing_doc, &ctx.turn_id);
    let doc_room = RoomKey::doc(session_doc_id(ctx.sid));
    let remote_configured = ctx.session_coord.is_remote_configured();
    promote_loro_guide_after_proven_non_execution_inner(
        &ctx,
        &existing_steer_target,
        &doc_room,
        remote_configured,
        None,
        LoroSteerPromoteMode::UnprovenPendingApplyReplay,
    )
    .await
}

async fn promote_loro_guide_after_proven_non_execution_inner(
    ctx: &LoroGuideTurnContext<'_>,
    target_assistant_id: &str,
    doc_room: &RoomKey,
    remote_configured: bool,
    promo_reason: Option<String>,
    mode: LoroSteerPromoteMode,
) -> PortResult<SendTurnResult> {
    let return_accepted_on_promote = mode == LoroSteerPromoteMode::UnprovenPendingApplyReplay;
    let require_target_inactive = mode == LoroSteerPromoteMode::UnprovenPendingApplyReplay;
    if let Some(reason) = check_mid_call_local_write_block_reason(ctx.runtime, ctx.ws).await {
        ctx.session_coord
            .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
        ctx.session_coord.set_steer_receipt(
            ctx.sid,
            ctx.turn_id.clone(),
            target_assistant_id.to_string(),
            "unknown",
        );
        drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
        return Ok(SendTurnResult::Unknown {
            id: ctx.turn_id.clone(),
            reason: Some(reason),
        });
    }
    let encrypted = matches!(
        ctx.runtime.e2ee_engine().workspace_security_mode(ctx.ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );
    let should_pull = match if remote_configured {
        Ok(true)
    } else {
        super::roost_access::require_attached_remote_if_cloud_online(ctx.runtime, ctx.ws)
    } {
        Ok(v) => v,
        Err(err) => {
            ctx.session_coord
                .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.clone(),
                target_assistant_id.to_string(),
                "unknown",
            );
            drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
            return Ok(SendTurnResult::Unknown {
                id: ctx.turn_id.clone(),
                reason: Some(err.message),
            });
        }
    };
    if should_pull {
        for (room, timeout_code) in [
            (RoomKey::meta(), "meta_sync_timeout"),
            (doc_room.clone(), "session_doc_sync_timeout"),
        ] {
            if let Err(err) = Box::pin(pull_room_strict_bounded(
                ctx.runtime,
                ctx.ns,
                ctx.ws,
                ctx.sid,
                room,
                encrypted,
                ROOST_RECOVERY_PULL_TIMEOUT_MS,
                timeout_code,
            ))
            .await
            {
                ctx.session_coord
                    .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.clone(),
                    target_assistant_id.to_string(),
                    "unknown",
                );
                drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                let reason = if err.kind == PortErrorKind::Forbidden {
                    resolve_canonical_forbidden_reason(ctx.runtime, ctx.ws, &err.message, false)
                        .await
                } else {
                    "upload_unconfirmed".to_string()
                };
                return Ok(SendTurnResult::Unknown {
                    id: ctx.turn_id.clone(),
                    reason: Some(reason),
                });
            }
        }
    }

    let (_, fresh_meta) = load_session_meta_fields_cas(ctx.runtime, ctx.ws, ctx.sid).await?;
    if let Some(decision) = classify_meta_before_branch_c2_promotion(
        &fresh_meta,
        ctx.target_machine_id,
        &ctx.turn_id,
        promo_reason.clone(),
    ) {
        apply_branch_c2_receipt_action(
            ctx.session_coord,
            ctx.sid,
            &ctx.turn_id,
            target_assistant_id,
            decision.receipt,
        );
        drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
        return Ok(match decision.finish {
            RoostSteerFinish::Applied => SendTurnResult::Accepted {
                id: ctx.turn_id.clone(),
                rpc_accepted: Some(true),
            },
            RoostSteerFinish::DaemonRecoveryOwned { reason } => SendTurnResult::Uploaded {
                id: ctx.turn_id.clone(),
                reason,
                awaiting_guide: Some(true),
            },
            RoostSteerFinish::PromotedToPending { reason, .. } => {
                if return_accepted_on_promote {
                    SendTurnResult::Accepted {
                        id: ctx.turn_id.clone(),
                        rpc_accepted: Some(false),
                    }
                } else {
                    SendTurnResult::Uploaded {
                        id: ctx.turn_id.clone(),
                        reason,
                        awaiting_guide: Some(false),
                    }
                }
            }
            RoostSteerFinish::Unknown { reason } => SendTurnResult::Unknown {
                id: ctx.turn_id.clone(),
                reason,
            },
        });
    }

    let mut effective_target_assistant_id = target_assistant_id.to_string();
    if require_target_inactive {
        let (_, fresh_doc) = read_session_doc_root(ctx.doc, ReadMode::LocalOnly).await?;
        let doc_target = extract_steer_target_from_doc(&fresh_doc, &ctx.turn_id);
        if !doc_target.is_empty() {
            effective_target_assistant_id = doc_target;
        }
        // Only apply the unproven-replay fail-closed gate when the remote doc entry is still
        // `pending_apply`/empty with no reply; already-settled remote statuses fall through to
        // `promote_loro_steer_to_pending_doc_cas` (which obeys remote without writing).
        if plan_promote_loro_steer_to_pending_ops(&fresh_doc, &ctx.turn_id).is_ok() {
            let (resolved_target, decision) = check_unproven_loro_pending_apply_replay_gate(
                &fresh_meta,
                &fresh_doc,
                &ctx.turn_id,
                &effective_target_assistant_id,
            );
            effective_target_assistant_id = resolved_target;
            if let Some(decision) = decision {
                apply_branch_c2_receipt_action(
                    ctx.session_coord,
                    ctx.sid,
                    &ctx.turn_id,
                    &effective_target_assistant_id,
                    decision.receipt,
                );
                drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                return Ok(match decision.finish {
                    RoostSteerFinish::Unknown { reason } => SendTurnResult::Unknown {
                        id: ctx.turn_id.clone(),
                        reason,
                    },
                    RoostSteerFinish::Applied => SendTurnResult::Accepted {
                        id: ctx.turn_id.clone(),
                        rpc_accepted: Some(true),
                    },
                    RoostSteerFinish::DaemonRecoveryOwned { reason } => SendTurnResult::Uploaded {
                        id: ctx.turn_id.clone(),
                        reason,
                        awaiting_guide: Some(true),
                    },
                    RoostSteerFinish::PromotedToPending { .. } => SendTurnResult::Accepted {
                        id: ctx.turn_id.clone(),
                        rpc_accepted: Some(false),
                    },
                });
            }
        }
    }
    let target_assistant_id = effective_target_assistant_id.as_str();

    if let Some(reason) = check_mid_call_local_write_block_reason(ctx.runtime, ctx.ws).await {
        ctx.session_coord
            .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
        ctx.session_coord.set_steer_receipt(
            ctx.sid,
            ctx.turn_id.clone(),
            target_assistant_id.to_string(),
            "unknown",
        );
        drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
        return Ok(SendTurnResult::Unknown {
            id: ctx.turn_id.clone(),
            reason: Some(reason),
        });
    }

    let promote_outcome = match promote_loro_steer_to_pending_doc_cas(
        ctx.runtime,
        ctx.ws,
        ctx.doc,
        ReadMode::LocalOnly,
        &ctx.turn_id,
    )
    .await
    {
        Ok(outcome) => outcome,
        Err(err) => {
            ctx.session_coord
                .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.clone(),
                target_assistant_id.to_string(),
                "unknown",
            );
            drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
            let reason = if err.kind == PortErrorKind::Forbidden {
                resolve_canonical_forbidden_reason(ctx.runtime, ctx.ws, &err.message, false).await
            } else {
                "steer_outcome_unknown".to_string()
            };
            return Ok(SendTurnResult::Unknown {
                id: ctx.turn_id.clone(),
                reason: Some(reason),
            });
        }
    };

    let needs_doc_upload = match promote_outcome {
        LoroSteerPromoteOutcome::Missing => {
            ctx.session_coord.clear_steer_receipt(ctx.sid, &ctx.turn_id);
            ctx.session_coord
                .clear_uncertain_input(ctx.sid, &ctx.turn_id);
            drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
            return Ok(SendTurnResult::Unknown {
                id: ctx.turn_id.clone(),
                reason: Some("canceled".to_string()),
            });
        }
        LoroSteerPromoteOutcome::AlreadyProgressed { status, has_reply } => {
            if has_reply || matches!(status.as_deref(), Some("processing" | "handled")) {
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.clone(),
                    target_assistant_id.to_string(),
                    "accepted",
                );
                ctx.session_coord
                    .mark_rpc_delivered(ctx.sid, ctx.turn_id.clone());
                drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                return Ok(SendTurnResult::Accepted {
                    id: ctx.turn_id.clone(),
                    rpc_accepted: Some(true),
                });
            }
            if status.as_deref() == Some("seen") {
                ctx.session_coord
                    .clear_uncertain_input(ctx.sid, &ctx.turn_id);
                drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                return Ok(SendTurnResult::Accepted {
                    id: ctx.turn_id.clone(),
                    rpc_accepted: Some(false),
                });
            }
            if status.as_deref() == Some("pending") {
                let latest_strictly_later = read_session_doc_root(ctx.doc, ReadMode::LocalOnly)
                    .await
                    .is_ok_and(|(_, root)| {
                        loro_meta_latest_strictly_later(&root, &fresh_meta, &ctx.turn_id)
                    });
                if !latest_strictly_later
                    && trimmed_str(fresh_meta.get("latestUserMsgId")).as_deref()
                        != Some(ctx.turn_id.as_str())
                {
                    true
                } else {
                    ctx.session_coord.set_steer_receipt(
                        ctx.sid,
                        ctx.turn_id.clone(),
                        target_assistant_id.to_string(),
                        "waiting",
                    );
                    ctx.session_coord
                        .clear_uncertain_input(ctx.sid, &ctx.turn_id);
                    drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                    return Ok(if return_accepted_on_promote {
                        SendTurnResult::Accepted {
                            id: ctx.turn_id.clone(),
                            rpc_accepted: Some(false),
                        }
                    } else {
                        SendTurnResult::Uploaded {
                            id: ctx.turn_id.clone(),
                            reason: promo_reason,
                            awaiting_guide: Some(false),
                        }
                    });
                }
            } else if status.as_deref() == Some("delivery_unknown") {
                ctx.session_coord
                    .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.clone(),
                    target_assistant_id.to_string(),
                    "unknown",
                );
                drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                return Ok(SendTurnResult::Unknown {
                    id: ctx.turn_id.clone(),
                    reason: Some("steer_outcome_unknown".to_string()),
                });
            } else {
                ctx.session_coord.clear_steer_receipt(ctx.sid, &ctx.turn_id);
                ctx.session_coord
                    .clear_uncertain_input(ctx.sid, &ctx.turn_id);
                drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                return Ok(SendTurnResult::Unknown {
                    id: ctx.turn_id.clone(),
                    reason: status,
                });
            }
        }
        LoroSteerPromoteOutcome::Promoted(promoted_doc) => {
            ctx.session_coord
                .set_doc_value_and_flush(ctx.sid, promoted_doc);
            true
        }
    };

    if needs_doc_upload {
        let doc_upload = Box::pin(confirm_room_upload_bounded(
            ctx.runtime,
            ctx.ns,
            ctx.ws,
            ctx.sid,
            std::slice::from_ref(doc_room),
            remote_configured,
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        ))
        .await;
        match doc_upload {
            RoostUploadOutcome::Confirmed => {}
            RoostUploadOutcome::Terminal { reason }
            | RoostUploadOutcome::WriteBlocked { reason, .. } => {
                ctx.session_coord
                    .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.clone(),
                    target_assistant_id.to_string(),
                    "unknown",
                );
                drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                return Ok(SendTurnResult::Unknown {
                    id: ctx.turn_id.clone(),
                    reason: Some(reason),
                });
            }
            RoostUploadOutcome::OfflineOrTimeout { reason } => {
                ctx.session_coord
                    .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.clone(),
                    target_assistant_id.to_string(),
                    "unknown",
                );
                drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                return Ok(SendTurnResult::Unknown {
                    id: ctx.turn_id.clone(),
                    reason,
                });
            }
        }
    }

    if let Some(reason) = check_mid_call_local_write_block_reason(ctx.runtime, ctx.ws).await {
        ctx.session_coord
            .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
        ctx.session_coord.set_steer_receipt(
            ctx.sid,
            ctx.turn_id.clone(),
            target_assistant_id.to_string(),
            "unknown",
        );
        drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
        return Ok(SendTurnResult::Unknown {
            id: ctx.turn_id.clone(),
            reason: Some(reason),
        });
    }

    let published_latest = match publish_send_meta_cas(
        ctx.runtime,
        ctx.ws,
        ctx.ns,
        ctx.sid,
        &ctx.turn_id,
        ctx.now_ms,
        true,
    )
    .await
    {
        Ok(published) => published,
        Err(err) => {
            ctx.session_coord
                .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.clone(),
                target_assistant_id.to_string(),
                "unknown",
            );
            drop(ctx.catalog_coord.flush_after_mutation().await);
            drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
            let fail_reason = if err.kind == PortErrorKind::Forbidden {
                resolve_canonical_forbidden_reason(ctx.runtime, ctx.ws, &err.message, false).await
            } else {
                err.message
            };
            return Ok(SendTurnResult::Unknown {
                id: ctx.turn_id.clone(),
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
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    ))
    .await;
    match meta_upload {
        RoostUploadOutcome::Confirmed => {}
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            ctx.session_coord
                .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.clone(),
                target_assistant_id.to_string(),
                "unknown",
            );
            drop(ctx.catalog_coord.flush_after_mutation().await);
            drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
            return Ok(SendTurnResult::Unknown {
                id: ctx.turn_id.clone(),
                reason: Some(reason),
            });
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            ctx.session_coord
                .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.clone(),
                target_assistant_id.to_string(),
                "unknown",
            );
            drop(ctx.catalog_coord.flush_after_mutation().await);
            drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
            return Ok(SendTurnResult::Unknown {
                id: ctx.turn_id.clone(),
                reason,
            });
        }
    }

    ctx.session_coord.set_steer_receipt(
        ctx.sid,
        ctx.turn_id.clone(),
        target_assistant_id.to_string(),
        "waiting",
    );
    ctx.session_coord
        .clear_uncertain_input(ctx.sid, &ctx.turn_id);

    let should_dispatch =
        should_dispatch_loro_turn(ctx.runtime, ctx.ws, ctx.sid, &ctx.turn_id, published_latest)
            .await;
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
                "inputConfig": ctx.input_config,
            }),
        )
        .await
        && reply.get("accepted").and_then(Value::as_bool) == Some(true)
    {
        ctx.session_coord
            .mark_rpc_delivered(ctx.sid, ctx.turn_id.clone());
        dispatch_accepted = true;
    }

    super::flush_catalog_after_mutation_best_effort(ctx.catalog_coord, "loro_steer.promote_guide")
        .await;
    drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
    if dispatch_accepted || return_accepted_on_promote {
        Ok(SendTurnResult::Accepted {
            id: ctx.turn_id.clone(),
            rpc_accepted: Some(dispatch_accepted),
        })
    } else {
        Ok(SendTurnResult::Uploaded {
            id: ctx.turn_id.clone(),
            reason: promo_reason,
            awaiting_guide: Some(false),
        })
    }
}

/// Executes Loro `sendTurn(guide=true)` without ever writing daemon-owned `:meta.steerTurnStatuses`:
/// persists `history(pending_apply)` in `:s:<sid>`, confirms ONLY `[doc]` alongside `session/steer`,
/// promotes `pending_apply -> processing` + `_lodyDeliveryKind: "steer"` on `Applied`, promotes
/// `pending_apply -> pending` + `:meta.latestUserMsgId` only on proven non-execution, and fails
/// closed to `SendTurnResult::Unknown` on ambiguous or terminal RPC outcomes.
pub(super) async fn send_loro_guide_turn(
    ctx: LoroGuideTurnContext<'_>,
    target_assistant_id: &str,
) -> PortResult<SendTurnResult> {
    if let Some(reason) = check_mid_call_local_write_block_reason(ctx.runtime, ctx.ws).await {
        return Ok(SendTurnResult::NotSent {
            reason,
            id: Some(ctx.turn_id),
        });
    }
    let user_row = build_steer_user_row(SteerUserRowInput {
        turn_id: &ctx.turn_id,
        user_id: ctx.user_id,
        timestamp: ctx.iso,
        input_config: ctx.input_config,
        fallback_prompt: ctx.composed_text,
        author: None,
        user_name: None,
        e2ee_intent: ctx.e2ee_intent,
        derived_from: None,
        meta_fields: ctx.meta_fields,
    });
    let pre_write = match append_steer_turn_doc_cas(
        ctx.runtime,
        ctx.ws,
        ctx.doc,
        ReadMode::LocalOnly,
        &ctx.turn_id,
        target_assistant_id,
        ctx.user_id,
        &user_row,
    )
    .await
    {
        Ok(pre) => pre,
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

    // Never write daemon-owned `:meta.steerTurnStatuses` from the client.
    ctx.session_coord.set_steer_receipt(
        ctx.sid,
        ctx.turn_id.clone(),
        target_assistant_id.to_string(),
        "confirming",
    );
    ctx.session_coord
        .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
    ctx.session_coord
        .set_doc_value_and_flush(ctx.sid, pre_write.doc_val);

    let remote_configured = ctx.session_coord.is_remote_configured();
    let doc_room = RoomKey::doc(session_doc_id(ctx.sid));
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
                "inputConfig": ctx.input_config,
            }),
        )
        .await
    };
    let upload_fut = Box::pin(confirm_room_upload_bounded(
        ctx.runtime,
        ctx.ns,
        ctx.ws,
        ctx.sid,
        std::slice::from_ref(&doc_room),
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    ));
    let (rpc_res, upload) = tokio::join!(rpc_fut, upload_fut);

    match classify_steer_rpc_outcome(rpc_res) {
        ClassifiedSteerRpc::Applied => {
            let commit_upload_confirmed =
                if check_mid_call_local_write_block_reason(ctx.runtime, ctx.ws)
                    .await
                    .is_none()
                {
                    match commit_applied_steer_doc_cas(
                        ctx.runtime,
                        ctx.ws,
                        ctx.doc,
                        ReadMode::LocalOnly,
                        &ctx.turn_id,
                        &ctx.turn_id,
                        target_assistant_id,
                        ctx.user_id,
                        &user_row,
                        true,
                    )
                    .await
                    {
                        Ok(committed_doc) => {
                            ctx.session_coord
                                .set_doc_value_and_flush(ctx.sid, committed_doc);
                            Box::pin(confirm_room_upload_bounded(
                                ctx.runtime,
                                ctx.ns,
                                ctx.ws,
                                ctx.sid,
                                std::slice::from_ref(&doc_room),
                                remote_configured,
                                ROOST_UPLOAD_ACK_TIMEOUT_MS,
                            ))
                            .await
                                == RoostUploadOutcome::Confirmed
                        }
                        Err(_) => false,
                    }
                } else {
                    false
                };
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.clone(),
                target_assistant_id.to_string(),
                "accepted",
            );
            ctx.session_coord
                .mark_rpc_delivered(ctx.sid, ctx.turn_id.clone());
            if upload != RoostUploadOutcome::Confirmed || !commit_upload_confirmed {
                ctx.session_coord
                    .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
            }
            drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
            Ok(SendTurnResult::Accepted {
                id: ctx.turn_id,
                rpc_accepted: Some(true),
            })
        }
        ClassifiedSteerRpc::RecoveryOwned { disposition } => {
            apply_daemon_recovery_receipt(
                ctx.session_coord,
                ctx.sid,
                &ctx.turn_id,
                target_assistant_id,
                disposition.as_deref(),
            );
            match upload {
                RoostUploadOutcome::Confirmed => {
                    ctx.session_coord
                        .clear_uncertain_input(ctx.sid, &ctx.turn_id);
                    drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                    Ok(SendTurnResult::Uploaded {
                        id: ctx.turn_id,
                        reason: disposition,
                        awaiting_guide: Some(true),
                    })
                }
                RoostUploadOutcome::Terminal { reason }
                | RoostUploadOutcome::WriteBlocked { reason, .. } => {
                    ctx.session_coord
                        .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
                    drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                    Ok(SendTurnResult::Unknown {
                        id: ctx.turn_id,
                        reason: Some(reason),
                    })
                }
                RoostUploadOutcome::OfflineOrTimeout { reason } => {
                    ctx.session_coord
                        .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
                    drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                    Ok(SendTurnResult::Unknown {
                        id: ctx.turn_id,
                        reason,
                    })
                }
            }
        }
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
            ctx.session_coord
                .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.clone(),
                target_assistant_id.to_string(),
                "unknown",
            );
            drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
            Ok(SendTurnResult::Unknown {
                id: ctx.turn_id,
                reason: Some(reason),
            })
        }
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
            ctx.session_coord
                .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.clone(),
                target_assistant_id.to_string(),
                "unknown",
            );
            drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
            Ok(SendTurnResult::Unknown {
                id: ctx.turn_id,
                reason: resolved_reason,
            })
        }
        ClassifiedSteerRpc::Ambiguous => {
            ctx.session_coord
                .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.clone(),
                target_assistant_id.to_string(),
                "unknown",
            );
            drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
            Ok(SendTurnResult::Unknown {
                id: ctx.turn_id,
                reason: Some("steer_outcome_unknown".to_string()),
            })
        }
        ClassifiedSteerRpc::EligibleForPromotion { reason } => match upload {
            RoostUploadOutcome::Confirmed => {
                Box::pin(promote_loro_guide_after_proven_non_execution(
                    &ctx,
                    target_assistant_id,
                    &doc_room,
                    remote_configured,
                    reason,
                ))
                .await
            }
            RoostUploadOutcome::OfflineOrTimeout { reason: up_reason } => {
                let block_reason =
                    check_mid_call_local_write_block_reason(ctx.runtime, ctx.ws).await;
                ctx.session_coord
                    .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.clone(),
                    target_assistant_id.to_string(),
                    "unknown",
                );
                drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                Ok(SendTurnResult::Unknown {
                    id: ctx.turn_id,
                    reason: block_reason
                        .or(up_reason)
                        .or_else(|| Some("upload_unconfirmed".to_string())),
                })
            }
            RoostUploadOutcome::WriteBlocked { reason, .. }
            | RoostUploadOutcome::Terminal { reason } => {
                ctx.session_coord
                    .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.clone(),
                    target_assistant_id.to_string(),
                    "unknown",
                );
                drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                Ok(SendTurnResult::Unknown {
                    id: ctx.turn_id,
                    reason: Some(reason),
                })
            }
        },
    }
}

#[cfg(test)]
mod r10_doc_cas_tests {
    use std::collections::BTreeMap;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use async_trait::async_trait;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind, PortResult,
        SessionId, StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
    };
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, RepoError, RpcResult, ServerMessage, TxId, decode_json_body,
        encode_length_prefixed,
    };
    use loro_repo_client::{
        ClientOptions, FramedStreamTransport, NamespaceConfig, ReadMode, RepoClient,
    };
    use parking_lot::{Mutex, RwLock};
    use serde_json::{Value, json};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    use super::promote_loro_steer_to_pending_doc_cas;
    use crate::e2ee::{ClientE2eeEngine, E2eeStateV2};
    use crate::event_bus::ClientEventBus;
    use crate::host_bridge::ClientHostBridge;
    use crate::port::{ClientStartConfig, LodyClientPort, WorkspaceRolePolicy};
    use crate::rooms::{session_doc, wire_value_from_json};
    use crate::rpc::roost_write::remove_mq_item_doc_cas;
    use crate::rpc::steer::{
        SteerDocPreWrite, append_steer_turn_doc_cas, commit_applied_steer_doc_cas,
        rollback_steer_turn_doc_cas,
    };
    use crate::runtime::LodyClientRuntime;
    use crate::session_sync::WorkspaceSessionCoordinator;

    struct CasBackend(ServerProfile);
    #[async_trait]
    impl AuthAndAccessPort for CasBackend {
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
    impl StreamsTokenPort for CasBackend {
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
    impl LodyControlBackend for CasBackend {
        fn profile(&self) -> &ServerProfile {
            &self.0
        }
        fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
            self
        }
        fn streams_tokens(&self) -> &dyn StreamsTokenPort {
            self
        }
    }
    struct CasBridge;
    #[async_trait]
    impl ClientHostBridge for CasBridge {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("tok-cas".to_string()))
        }
    }
    struct FlipE2ee {
        mode: WorkspaceSecurityMode,
        state: Mutex<E2eeStateV2>,
    }
    #[async_trait]
    impl ClientE2eeEngine for FlipE2ee {
        fn pinned_mode(&self, _: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
            Some(self.mode.clone())
        }
        fn verify_and_pin_mode(
            &self,
            _: &WorkspaceId,
            _: &WorkspaceSecurityMode,
        ) -> PortResult<()> {
            Ok(())
        }
        async fn state_v2(&self, _: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
            Ok(Some(self.state.lock().clone()))
        }
        async fn seal_outbound_bytes(&self, _: &WorkspaceId, b: &[u8]) -> PortResult<Vec<u8>> {
            Ok(b.to_vec())
        }
        async fn open_inbound_bytes(&self, _: &WorkspaceId, b: &[u8]) -> PortResult<Vec<u8>> {
            Ok(b.to_vec())
        }
    }

    #[tokio::test]
    async fn r10_p1_1_all_five_doc_cas_helpers_fence_mid_call_readonly_and_lock_on_retry() {
        #[derive(Clone, Copy)]
        enum BlockKind {
            ReadOnly,
            Locked,
        }
        #[derive(Clone, Copy)]
        enum HelperKind {
            RemoveMq,
            AppendSteer,
            CommitApplied,
            RollbackSteer,
            PromotePending,
        }

        let ws = WorkspaceId("ws-r10-doc-cas".to_string());
        let sid = SessionId("95959595-9595-4959-8959-959595959501".to_string());
        let enc_mode = WorkspaceSecurityMode::Encrypted {
            genesis_hash: "dd".repeat(32),
        };

        for (block_kind, expected_reason) in [
            (BlockKind::ReadOnly, "workspace_read_only"),
            (BlockKind::Locked, "e2ee_workspace_locked"),
        ] {
            for (label, helper, pre_blocked) in [
                ("remove_mq_retry", HelperKind::RemoveMq, false),
                ("append_steer_retry", HelperKind::AppendSteer, false),
                ("commit_applied_retry", HelperKind::CommitApplied, false),
                ("rollback_steer_retry", HelperKind::RollbackSteer, false),
                ("promote_pending_retry", HelperKind::PromotePending, false),
                ("remove_mq_preblocked", HelperKind::RemoveMq, true),
            ] {
                let e2ee = Arc::new(FlipE2ee {
                    mode: enc_mode.clone(),
                    state: Mutex::new(E2eeStateV2::Unlocked {
                        workspace_id: ws.clone(),
                        genesis_hash: "dd".repeat(32),
                        epoch: Some(1),
                        can_seal_writes: true,
                        installed_epochs: vec![1],
                        write_grace_deadline_ms: None,
                    }),
                });
                let doc_val = json!({
                    "meta": { "sessionId": sid.0, "queuePaused": true },
                    "mq": [{ "userTurnId": "mq-1", "userId": "user-1", "task": "queued" }],
                    "history": [{ "id": "t-existing", "role": "user", "status": "pending_apply" }],
                    "lodySteerLinks": { "t-existing": { "targetId": "asst-1", "mode": "native" } },
                    "humanInputReceipts": { "t-existing": { "userId": "user-1" } }
                });
                let patch_calls = Arc::new(AtomicUsize::new(0));
                let rt_slot: Arc<Mutex<Option<Arc<LodyClientRuntime>>>> =
                    Arc::new(Mutex::new(None));
                let (client_io, server_io) = duplex(64 * 1024);
                let patch_srv = Arc::clone(&patch_calls);
                let rt_srv = Arc::clone(&rt_slot);
                let e2ee_srv = Arc::clone(&e2ee);
                let ws_srv = ws.clone();
                let server = tokio::spawn(async move {
                    let (mut reader, mut writer) = tokio::io::split(server_io);
                    let mut tx = 1u64;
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
                            ClientRequest::DocRead { .. } => ServerMessage::Ok {
                                req_id,
                                data: RpcResult::DocSnapshot {
                                    tx_id: TxId(tx),
                                    room_tx_id: TxId(tx),
                                    value: wire_value_from_json(&doc_val).expect("wv"),
                                },
                            },
                            ClientRequest::DocApplyPatch { .. } => {
                                patch_srv.fetch_add(1, Ordering::SeqCst);
                                tx += 1;
                                match block_kind {
                                    BlockKind::ReadOnly => {
                                        if let Some(rt) = rt_srv.lock().clone() {
                                            rt.set_workspace_role_policy(
                                                &ws_srv,
                                                WorkspaceRolePolicy::ReadOnlyRole,
                                            );
                                        }
                                    }
                                    BlockKind::Locked => {
                                        *e2ee_srv.state.lock() = E2eeStateV2::Locked {
                                            workspace_id: ws_srv.clone(),
                                            genesis_hash: Some("dd".repeat(32)),
                                        };
                                    }
                                }
                                ServerMessage::Err {
                                    req_id,
                                    error: RepoError::PreconditionFailed {
                                        expected: TxId(tx - 1),
                                        actual: TxId(tx),
                                    },
                                }
                            }
                            _ => ServerMessage::Ok {
                                req_id,
                                data: RpcResult::Ack {
                                    tx_id: TxId(tx),
                                    room_tx_id: TxId(tx),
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
                let profile = ServerProfile {
                    server_id: ServerId::official_cloud(),
                    server_origin: "https://api.lody.ai".to_string(),
                    discovery: WellKnownDiscoveryDoc {
                        schema_version: 1,
                        instance_id: format!("inst-r10-{label}"),
                        control_api_url: "https://api.lody.ai/api".to_string(),
                        auth_issuer_url: "https://api.lody.ai".to_string(),
                        site_origin: None,
                        auth_methods: Vec::new(),
                        streams_sync_url: None,
                        blob_service_url: None,
                        artifact_mirror_url: None,
                        preview_tunnel_url: None,
                        iroh_relays: None,
                        capabilities: BackendCapabilities::local_only(),
                    },
                    network: BackendNetworkPolicy::default(),
                };
                let clock: Arc<dyn lody_ports::ClockPort> =
                    Arc::new(VirtualClock::new(1_760_000_000_000));
                let runtime = Arc::new(LodyClientRuntime::new(
                    repo_client.clone(),
                    Arc::new(CasBackend(profile.clone())),
                    Arc::new(CasBridge),
                    Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
                    Arc::clone(&clock),
                ));
                *rt_slot.lock() = Some(Arc::clone(&runtime));
                let dir = std::env::temp_dir().join(format!(
                    "lody-r10-cas-{label}-{}",
                    crate::util::random_uuid_v4().expect("uuid")
                ));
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
                if pre_blocked {
                    match block_kind {
                        BlockKind::ReadOnly => runtime
                            .set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole),
                        BlockKind::Locked => {
                            *e2ee.state.lock() = E2eeStateV2::Locked {
                                workspace_id: ws.clone(),
                                genesis_hash: Some("dd".repeat(32)),
                            };
                        }
                    }
                }
                let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
                let doc = session_doc(&ns, &sid);
                let session_coord = Arc::new(WorkspaceSessionCoordinator::new(
                    ws.clone(),
                    ns,
                    crate::session_sync_recovery::NamespaceOpenMeta::default(),
                    Arc::clone(&clock),
                    Arc::new(ClientEventBus::new(clock, 16)),
                    Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
                    Arc::new(RwLock::new(BTreeMap::new())),
                    Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
                    Arc::new(Mutex::new(1)),
                    None,
                    false,
                    Arc::new(Mutex::new(std::collections::HashSet::new())),
                ));
                let new_row = json!({ "id": "t-new", "role": "user", "status": "pending_apply" });
                let pre_write = SteerDocPreWrite {
                    doc_val: Value::Null,
                    inserted_history: true,
                    inserted_steer_link: true,
                    inserted_receipt: true,
                };

                let err = match helper {
                    HelperKind::RemoveMq => remove_mq_item_doc_cas(
                        &runtime,
                        &ws,
                        &doc,
                        ReadMode::LocalOnly,
                        "mq-1",
                        true,
                    )
                    .await
                    .expect_err("remove_mq_item_doc_cas must fence"),
                    HelperKind::AppendSteer => append_steer_turn_doc_cas(
                        &runtime,
                        &ws,
                        &doc,
                        ReadMode::LocalOnly,
                        "t-new",
                        "asst-1",
                        "user-1",
                        &new_row,
                    )
                    .await
                    .expect_err("append_steer_turn_doc_cas must fence"),
                    HelperKind::CommitApplied => commit_applied_steer_doc_cas(
                        &runtime,
                        &ws,
                        &doc,
                        ReadMode::LocalOnly,
                        "mq-1",
                        "t-new",
                        "asst-1",
                        "user-1",
                        &new_row,
                        true,
                    )
                    .await
                    .expect_err("commit_applied_steer_doc_cas must fence"),
                    HelperKind::RollbackSteer => rollback_steer_turn_doc_cas(
                        &runtime,
                        &ws,
                        &doc,
                        ReadMode::LocalOnly,
                        &sid,
                        "t-existing",
                        &pre_write,
                        &session_coord,
                    )
                    .await
                    .expect_err("rollback_steer_turn_doc_cas must fence"),
                    HelperKind::PromotePending => promote_loro_steer_to_pending_doc_cas(
                        &runtime,
                        &ws,
                        &doc,
                        ReadMode::LocalOnly,
                        "t-existing",
                    )
                    .await
                    .expect_err("promote_loro_steer_to_pending_doc_cas must fence"),
                };

                assert_eq!(
                    err.kind,
                    PortErrorKind::Forbidden,
                    "{label}/{expected_reason}"
                );
                assert_eq!(err.message, expected_reason, "{label}/{expected_reason}");
                let expected_attempts = usize::from(!pre_blocked);
                assert_eq!(
                    patch_calls.load(Ordering::SeqCst),
                    expected_attempts,
                    "{label}/{expected_reason}: blocked attempt must issue 0 DocApplyPatch writes"
                );
                server.abort();
                drop(std::fs::remove_dir_all(&dir));
            }
        }
    }
}
