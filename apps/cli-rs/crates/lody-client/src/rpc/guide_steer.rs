//! `sendTurn(guide=true)` state machine aligned 1:1 with TS `session-send-delivery.ts:737-798`,
//! shipped iOS JS `lody-ios/session.ts:4839-4910`, and Rust Daemon `roost_steer.rs:194-431`
//! (`REQ-WRITE-01`, `REQ-WRITE-02`, `REQ-WRITE-03`, `INV-6`).
//!
//! Roost steer state transitions are strictly daemon-owned (the client never writes Roost `state:`
//! patches to auto-promote `pending_apply`); Loro (`!is_roost`) retains lightweight client fallback
//! promotion when a steer RPC provably did not execute and the daemon did not claim recovery.

use std::collections::BTreeMap;
use std::sync::Arc;

use lody_mobile_projection::SendTurnResult;
use lody_ports::{PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::RoomKey;
use loro_repo_client::{DocHandle, Namespace, ReadMode};
use serde_json::{Value, json};

use super::roost_ops::{ROOST_RECOVERY_PULL_TIMEOUT_MS, pull_room_strict_bounded};
use super::roost_upload_confirm::{
    RoostPendingUploadTracker, RoostUploadOutcome, confirm_room_upload_bounded,
};
use super::roost_write::{
    ROOST_UPLOAD_ACK_TIMEOUT_MS, RoostSendTurnContext, RoostUserEntryInput,
    atomic_write_and_seal_roost_turn, build_lody_message_envelope, build_roost_user_entry,
    load_roost_writer_identity, normalize_roost_input_config, persist_roost_control_receipt,
    roost_binding_key_b64, session_roost_and_doc_rooms,
};
pub(super) use super::send_replay::{
    ExistingSendTurnDecision, inspect_existing_turn_for_send_turn,
};
use super::send_replay::{
    MetaReplayStage, classify_meta_for_send_replay_stage, mark_steer_unknown,
};
use super::steer::{SteerUserRowInput, append_steer_turn_doc_cas, build_steer_user_row};
use super::turns_helpers::{
    LatestUserMsgPolicy, LoroPromotePendingApplyOutcome, mark_loro_pending_apply_applied_doc_cas,
    promote_loro_pending_apply_doc_cas, publish_send_meta_cas_with_policy,
};
use super::{
    best_effort_feature_rpc, load_session_meta_fields_cas, read_session_doc_root, trimmed_str,
};
use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::rooms::session_doc_id;
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;

/// Parameters for Loro-backed `sendTurn(guide=true)` orchestration (`INV-6`).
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
    pub encrypted: bool,
}

/// Returns `true` only when `err` proves the `session/steer` request was never appended to the
/// machine request stream (`REQ-WRITE-03` Loro branch `c1`).
pub(crate) fn is_provably_pre_send_steer_rpc_error(err: &PortError) -> bool {
    if err.kind == PortErrorKind::Forbidden {
        return false;
    }
    if err.kind == PortErrorKind::CapabilityUnavailable {
        return true;
    }
    matches!(
        err.message.as_str(),
        "rpc_pre_send_timeout"
            | "machine_unavailable"
            | "machine_offline"
            | "e2ee_peer_missing"
            | "rpc_unavailable"
            | "remote_machine_rpc"
    )
}

/// Returns `true` for non-`recoveryOwned` Loro steer dispositions that provably did NOT execute.
/// Matches shipped TS `session-send-delivery.ts:531-533` and iOS JS `session.ts:4847-4855`:
/// explicitly excludes `stale-turn` (ambiguous after late provider acceptance or Stop `preserve`),
/// `busy`, `delivery-unknown`, and terminal refusals.
pub(crate) fn is_promotable_steer_disposition(disposition: Option<&str>) -> bool {
    matches!(
        disposition,
        Some("no-active-turn" | "unsupported" | "promotion-failed")
    )
}

/// Returns `true` when a steer RPC rejection carries an explicit terminal refusal code.
pub(crate) fn is_terminal_steer_rejection(disposition: Option<&str>) -> bool {
    matches!(
        disposition,
        Some(
            "archived"
                | "session_archived"
                | "session_owner_changed"
                | "workspace_read_only"
                | "forbidden"
                | "canceled"
                | "cancelled"
                | "failed"
        )
    )
}

fn is_healthy_daemon_recovery_disposition(disposition: Option<&str>) -> bool {
    matches!(
        disposition.map(str::trim),
        Some("no-active-turn" | "stale-turn" | "unsupported" | "busy")
    )
}

pub(crate) fn apply_daemon_recovery_steer_receipt(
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
            mark_steer_unknown(session_coord, sid, turn_id, target_assistant_id);
        }
    }
}

/// Unified post-RPC/upload decision for both Roost and Loro `sendTurn(guide=true)` (`REQ-WRITE-03`).
enum GuideRpcDecision {
    /// Live steer succeeded (`applied == true` or legacy `accepted == true`).
    Applied,
    /// Loro-only (`!is_roost`) provably unexecuted steer with confirmed upload -> promote locally.
    PromoteLoro { orig_disposition: Option<String> },
    /// Final `SendTurnResult` already classified (receipt & `uncertain_input` already updated).
    Resolved(SendTurnResult),
}

fn classify_guide_steer_outcome(
    session_coord: &WorkspaceSessionCoordinator,
    sid: &SessionId,
    turn_id: &str,
    target_assistant_id: &str,
    allow_client_promote: bool,
    rpc_res: Result<Value, PortError>,
    upload: &RoostUploadOutcome,
) -> GuideRpcDecision {
    let fail_unknown = |reason: Option<String>| {
        mark_steer_unknown(session_coord, sid, turn_id, target_assistant_id);
        GuideRpcDecision::Resolved(SendTurnResult::Unknown {
            id: turn_id.to_string(),
            reason,
        })
    };

    match rpc_res {
        Ok(reply) => {
            let applied = reply.get("applied").and_then(Value::as_bool) == Some(true)
                || reply.get("accepted").and_then(Value::as_bool) == Some(true);
            if applied {
                return GuideRpcDecision::Applied;
            }
            let recovery_owned = reply.get("recoveryOwned").and_then(Value::as_bool) == Some(true);
            let disposition =
                trimmed_str(reply.get("disposition")).or_else(|| trimmed_str(reply.get("error")));

            // Branch (b): Execution daemon owns recovery (Roost & Loro).
            if recovery_owned {
                if let Some(reason) = upload.failure_reason(Some("roost_upload_unconfirmed")) {
                    return fail_unknown(reason);
                }
                if is_healthy_daemon_recovery_disposition(disposition.as_deref()) {
                    apply_daemon_recovery_steer_receipt(
                        session_coord,
                        sid,
                        turn_id,
                        target_assistant_id,
                        disposition.as_deref(),
                    );
                    session_coord.clear_uncertain_input(sid, turn_id);
                    return GuideRpcDecision::Resolved(SendTurnResult::Uploaded {
                        id: turn_id.to_string(),
                        reason: disposition,
                        awaiting_guide: Some(true),
                    });
                }
                if is_terminal_steer_rejection(disposition.as_deref()) {
                    session_coord.clear_steer_receipt(sid, turn_id);
                    session_coord.clear_uncertain_input(sid, turn_id);
                    return GuideRpcDecision::Resolved(SendTurnResult::Unknown {
                        id: turn_id.to_string(),
                        reason: disposition.or_else(|| Some("steer_outcome_unknown".to_string())),
                    });
                }
                let reason = match disposition.as_deref().map(str::trim) {
                    Some("delivery-unknown" | "delivery_unknown") | None | Some("") => {
                        "steer_outcome_unknown".to_string()
                    }
                    Some(other) => other.to_string(),
                };
                return fail_unknown(Some(reason));
            }

            // Post-seal upload 403 / terminal refusal -> always `Unknown` (never `NotSent`).
            if matches!(
                upload,
                RoostUploadOutcome::Terminal { .. } | RoostUploadOutcome::WriteBlocked { .. }
            ) {
                return fail_unknown(upload.failure_reason(None).flatten());
            }

            // Branch (c1): Loro-only provably unexecuted non-`recoveryOwned` steer -> promote.
            if allow_client_promote
                && !is_terminal_steer_rejection(disposition.as_deref())
                && is_promotable_steer_disposition(disposition.as_deref())
            {
                if let Some(reason) = upload.failure_reason(Some("roost_upload_unconfirmed")) {
                    return fail_unknown(reason);
                }
                return GuideRpcDecision::PromoteLoro {
                    orig_disposition: disposition,
                };
            }

            // Branch (c2): Roost non-`recoveryOwned`, ambiguous (`delivery-unknown` / `busy`), or
            // terminal rejection -> leave `pending_apply` intact; `OutboxDispatcher` reconciles.
            if is_terminal_steer_rejection(disposition.as_deref()) {
                session_coord.clear_steer_receipt(sid, turn_id);
                session_coord.clear_uncertain_input(sid, turn_id);
                return GuideRpcDecision::Resolved(SendTurnResult::Unknown {
                    id: turn_id.to_string(),
                    reason: disposition.or_else(|| Some("steer_outcome_unknown".to_string())),
                });
            }
            fail_unknown(Some("steer_outcome_unknown".to_string()))
        }
        Err(rpc_err) => {
            if matches!(
                upload,
                RoostUploadOutcome::Terminal { .. } | RoostUploadOutcome::WriteBlocked { .. }
            ) {
                return fail_unknown(upload.failure_reason(None).flatten());
            }
            if allow_client_promote && is_provably_pre_send_steer_rpc_error(&rpc_err) {
                if let Some(reason) = upload.failure_reason(Some("roost_upload_unconfirmed")) {
                    return fail_unknown(reason);
                }
                return GuideRpcDecision::PromoteLoro {
                    orig_disposition: Some(rpc_err.message),
                };
            }
            let reason = if rpc_err.kind == PortErrorKind::Forbidden {
                rpc_err.message
            } else {
                "steer_outcome_unknown".to_string()
            };
            fail_unknown(Some(reason))
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn send_steer_rpc(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
    target_machine_id: &str,
    target_assistant_id: &str,
    turn_id: &str,
    user_id: &str,
    iso: &str,
    input_config: &Value,
) -> PortResult<Value> {
    if target_machine_id.is_empty() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "machine_unavailable",
        ));
    }
    best_effort_feature_rpc(
        runtime,
        ws,
        target_machine_id,
        "session/steer",
        json!({
            "sessionId": sid.0,
            "expectedTurnId": target_assistant_id,
            "userTurnId": turn_id,
            "userId": user_id,
            "timestamp": iso,
            "inputConfig": input_config,
        }),
    )
    .await
}

/// Executes a Roost `sendTurn(guide=true)` turn (`REQ-WRITE-02`, `REQ-WRITE-03`).
///
/// Seals the Roost primary first (`status: "pending_apply"`, no `_lodyDeliveryKind`), records
/// `UnconfirmedUpload` + `uncertain_input`, persists `:s:<sid>` receipt/link locally
/// (`ReadMode::LocalOnly`), then concurrently fires `session/steer` and confirms room upload.
pub(crate) async fn send_roost_guide_turn(
    ctx: RoostSendTurnContext<'_>,
    target_assistant_id: &str,
) -> PortResult<SendTurnResult> {
    let (writer_seed_b64, _owner_hex) = load_roost_writer_identity(ctx.runtime).await?;
    let normalized_cfg =
        normalize_roost_input_config(ctx.input_config, ctx.composed_text, ctx.meta_fields);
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
    let write_res = atomic_write_and_seal_roost_turn(
        ctx.ns,
        ctx.ws,
        ctx.sid,
        &writer_seed_b64,
        &key_b64,
        &envelope,
    )
    .await?;

    // Immediately fence the sealed turn as uncertain before any secondary write so a post-seal
    // failure can never leak `NotSent` on retry (`INV-4`, `REQ-WRITE-08`).
    ctx.session_coord
        .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
    let remote_configured = ctx.session_coord.is_remote_configured();
    let upload_tracker = RoostPendingUploadTracker::begin(
        ctx.runtime,
        ctx.ns,
        ctx.ws,
        ctx.sid,
        ctx.session_coord,
        &write_res,
        "guide_turn",
        &ctx.turn_id,
        ctx.now_ms,
        remote_configured,
    )
    .await?;
    // Persist `humanInputReceipts` + `lodySteerLinks` strictly against local SQLite after seal
    // (zero extra post-seal network pull). If receipt CAS fails, finalize tracker and return
    // `Unknown` cleanly instead of bypassing `upload_tracker.finish`.
    let receipt_doc = match persist_roost_control_receipt(
        ctx.doc,
        ReadMode::LocalOnly,
        &ctx.turn_id,
        ctx.user_id,
        Some(target_assistant_id),
    )
    .await
    {
        Ok(doc_val) => doc_val,
        Err(err) => {
            let outcome = RoostUploadOutcome::OfflineOrTimeout {
                reason: Some(err.message.clone()),
            };
            drop(upload_tracker.finish(ctx.runtime, ctx.ws, &outcome).await);
            mark_steer_unknown(
                ctx.session_coord,
                ctx.sid,
                &ctx.turn_id,
                target_assistant_id,
            );
            drop(
                ctx.session_coord
                    .refresh_session(ctx.sid, false, true)
                    .await,
            );
            return Ok(SendTurnResult::Unknown {
                id: ctx.turn_id,
                reason: Some(err.message),
            });
        }
    };

    // Defense-in-depth TOCTOU replay guard: if `CreateOnce` replayed an existing Roost primary,
    // NEVER re-fire `session/steer`; confirm room upload only and return `Unknown`.
    if write_res.replayed {
        ctx.session_coord
            .set_doc_value_and_flush(ctx.sid, receipt_doc);
        let target_rooms = session_roost_and_doc_rooms(ctx.ws, ctx.sid);
        let upload = confirm_room_upload_bounded(
            ctx.runtime,
            ctx.ns,
            ctx.ws,
            ctx.sid,
            &target_rooms,
            remote_configured,
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        )
        .await;
        upload_tracker.finish(ctx.runtime, ctx.ws, &upload).await?;
        mark_steer_unknown(
            ctx.session_coord,
            ctx.sid,
            &ctx.turn_id,
            target_assistant_id,
        );
        drop(
            ctx.session_coord
                .refresh_session(ctx.sid, false, true)
                .await,
        );
        return Ok(SendTurnResult::Unknown {
            id: ctx.turn_id,
            reason: Some("steer_outcome_unknown".to_string()),
        });
    }

    ctx.session_coord.set_steer_receipt(
        ctx.sid,
        ctx.turn_id.clone(),
        target_assistant_id.to_string(),
        "confirming",
    );
    ctx.session_coord
        .set_doc_value_and_flush(ctx.sid, receipt_doc);

    let target_rooms = session_roost_and_doc_rooms(ctx.ws, ctx.sid);
    let (rpc_res, upload) = tokio::join!(
        send_steer_rpc(
            ctx.runtime,
            ctx.ws,
            ctx.sid,
            ctx.target_machine_id,
            target_assistant_id,
            &ctx.turn_id,
            ctx.user_id,
            ctx.iso,
            &normalized_cfg,
        ),
        confirm_room_upload_bounded(
            ctx.runtime,
            ctx.ns,
            ctx.ws,
            ctx.sid,
            &target_rooms,
            remote_configured,
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        ),
    );
    if let Err(err) = upload_tracker.finish(ctx.runtime, ctx.ws, &upload).await {
        mark_steer_unknown(
            ctx.session_coord,
            ctx.sid,
            &ctx.turn_id,
            target_assistant_id,
        );
        drop(
            ctx.session_coord
                .refresh_session(ctx.sid, false, true)
                .await,
        );
        return Ok(SendTurnResult::Unknown {
            id: ctx.turn_id,
            reason: Some(err.message),
        });
    }

    let result = match classify_guide_steer_outcome(
        ctx.session_coord,
        ctx.sid,
        &ctx.turn_id,
        target_assistant_id,
        false,
        rpc_res,
        &upload,
    ) {
        GuideRpcDecision::Applied => {
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.clone(),
                target_assistant_id.to_string(),
                "accepted",
            );
            ctx.session_coord
                .mark_rpc_delivered(ctx.sid, ctx.turn_id.clone());
            if upload == RoostUploadOutcome::Confirmed {
                ctx.session_coord
                    .clear_uncertain_input(ctx.sid, &ctx.turn_id);
            } else {
                ctx.session_coord
                    .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
            }
            SendTurnResult::Accepted {
                id: ctx.turn_id,
                rpc_accepted: Some(true),
            }
        }
        GuideRpcDecision::PromoteLoro { .. } => {
            // Unreachable because `allow_client_promote == false` for Roost.
            mark_steer_unknown(
                ctx.session_coord,
                ctx.sid,
                &ctx.turn_id,
                target_assistant_id,
            );
            SendTurnResult::Unknown {
                id: ctx.turn_id,
                reason: Some("steer_outcome_unknown".to_string()),
            }
        }
        GuideRpcDecision::Resolved(res) => res,
    };

    drop(
        ctx.session_coord
            .refresh_session(ctx.sid, false, true)
            .await,
    );
    Ok(result)
}

/// Executes a Loro-backed `sendTurn(guide=true)` turn (`REQ-WRITE-03`, `INV-6`).
pub(super) async fn send_loro_guide_turn(
    ctx: LoroGuideTurnContext<'_>,
    target_assistant_id: &str,
) -> PortResult<SendTurnResult> {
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
    let pre_write = append_steer_turn_doc_cas(
        ctx.doc,
        ReadMode::LocalOnly,
        &ctx.turn_id,
        target_assistant_id,
        ctx.user_id,
        &user_row,
    )
    .await?;

    if !pre_write.inserted_history {
        let existing_status = pre_write
            .doc_val
            .get("history")
            .and_then(Value::as_array)
            .and_then(|hist| {
                hist.iter().rev().find(|row| {
                    row.get("role").and_then(Value::as_str) == Some("user")
                        && row.get("id").and_then(Value::as_str) == Some(ctx.turn_id.as_str())
                })
            })
            .and_then(|row| row.get("status"))
            .and_then(Value::as_str)
            .unwrap_or("pending_apply")
            .to_string();
        ctx.session_coord
            .set_doc_value_and_flush(ctx.sid, pre_write.doc_val);
        return Ok(match existing_status.as_str() {
            "processing" | "handled" => {
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.clone(),
                    target_assistant_id.to_string(),
                    "accepted",
                );
                ctx.session_coord
                    .clear_uncertain_input(ctx.sid, &ctx.turn_id);
                SendTurnResult::Accepted {
                    id: ctx.turn_id,
                    rpc_accepted: Some(false),
                }
            }
            "canceled" | "cancelled" | "failed" => {
                ctx.session_coord.clear_steer_receipt(ctx.sid, &ctx.turn_id);
                ctx.session_coord
                    .clear_uncertain_input(ctx.sid, &ctx.turn_id);
                SendTurnResult::Unknown {
                    id: ctx.turn_id,
                    reason: Some(existing_status),
                }
            }
            _ => {
                mark_steer_unknown(
                    ctx.session_coord,
                    ctx.sid,
                    &ctx.turn_id,
                    target_assistant_id,
                );
                ctx.session_coord
                    .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
                SendTurnResult::Unknown {
                    id: ctx.turn_id,
                    reason: Some("steer_outcome_unknown".to_string()),
                }
            }
        });
    }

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
    let (rpc_res, upload) = tokio::join!(
        send_steer_rpc(
            ctx.runtime,
            ctx.ws,
            ctx.sid,
            ctx.target_machine_id,
            target_assistant_id,
            &ctx.turn_id,
            ctx.user_id,
            ctx.iso,
            ctx.input_config,
        ),
        confirm_room_upload_bounded(
            ctx.runtime,
            ctx.ns,
            ctx.ws,
            ctx.sid,
            std::slice::from_ref(&doc_room),
            remote_configured,
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        ),
    );

    let result = match classify_guide_steer_outcome(
        ctx.session_coord,
        ctx.sid,
        &ctx.turn_id,
        target_assistant_id,
        true,
        rpc_res,
        &upload,
    ) {
        GuideRpcDecision::Applied => {
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.clone(),
                target_assistant_id.to_string(),
                "accepted",
            );
            ctx.session_coord
                .mark_rpc_delivered(ctx.sid, ctx.turn_id.clone());
            // Mirror TS `session-send-delivery.ts:756-766`: on Loro (`!is_roost`), real Rust
            // daemon does not mutate `:s:<sid>.history` on applied steers, so transition locally.
            let mut transitioned_ok = true;
            let mut doc_needs_upload = upload != RoostUploadOutcome::Confirmed;
            match mark_loro_pending_apply_applied_doc_cas(
                ctx.doc,
                ReadMode::LocalOnly,
                &ctx.turn_id,
            )
            .await
            {
                Ok((mutated, updated_doc)) => {
                    ctx.session_coord
                        .set_doc_value_and_flush(ctx.sid, updated_doc);
                    if mutated {
                        doc_needs_upload = true;
                    }
                }
                Err(_) => {
                    transitioned_ok = false;
                    doc_needs_upload = true;
                }
            }
            let final_upload = if doc_needs_upload {
                confirm_room_upload_bounded(
                    ctx.runtime,
                    ctx.ns,
                    ctx.ws,
                    ctx.sid,
                    std::slice::from_ref(&doc_room),
                    remote_configured,
                    ROOST_UPLOAD_ACK_TIMEOUT_MS,
                )
                .await
            } else {
                upload
            };
            if transitioned_ok && final_upload == RoostUploadOutcome::Confirmed {
                ctx.session_coord
                    .clear_uncertain_input(ctx.sid, &ctx.turn_id);
            } else {
                ctx.session_coord
                    .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
            }
            SendTurnResult::Accepted {
                id: ctx.turn_id,
                rpc_accepted: Some(true),
            }
        }
        GuideRpcDecision::PromoteLoro { orig_disposition } => {
            match promote_loro_guide_to_follow_up(
                &ctx,
                target_assistant_id,
                remote_configured,
                orig_disposition,
            )
            .await
            {
                Ok(res) => res,
                Err(err) => {
                    mark_steer_unknown(
                        ctx.session_coord,
                        ctx.sid,
                        &ctx.turn_id,
                        target_assistant_id,
                    );
                    SendTurnResult::Unknown {
                        id: ctx.turn_id,
                        reason: Some(err.message),
                    }
                }
            }
        }
        GuideRpcDecision::Resolved(res) => res,
    };

    drop(ctx.catalog_coord.flush_after_mutation().await);
    drop(
        ctx.session_coord
            .refresh_session(ctx.sid, false, true)
            .await,
    );
    Ok(result)
}

async fn promote_loro_guide_to_follow_up(
    ctx: &LoroGuideTurnContext<'_>,
    target_assistant_id: &str,
    remote_configured: bool,
    orig_disposition: Option<String>,
) -> PortResult<SendTurnResult> {
    let doc_room = RoomKey::doc(session_doc_id(ctx.sid));
    if remote_configured {
        for room in [doc_room.clone(), RoomKey::meta()] {
            if let Err(err) = pull_room_strict_bounded(
                ctx.runtime,
                ctx.ns,
                ctx.ws,
                ctx.sid,
                room,
                ctx.encrypted,
                ROOST_RECOVERY_PULL_TIMEOUT_MS,
                "loro_steer_promote_pull_timeout",
            )
            .await
            {
                mark_steer_unknown(
                    ctx.session_coord,
                    ctx.sid,
                    &ctx.turn_id,
                    target_assistant_id,
                );
                return Ok(SendTurnResult::Unknown {
                    id: ctx.turn_id.clone(),
                    reason: Some(err.message),
                });
            }
        }
    }
    let fresh_meta = match load_session_meta_fields_cas(ctx.runtime, ctx.ws, ctx.sid).await {
        Ok((_, fields)) => fields,
        Err(err) if err.kind == PortErrorKind::NotFound => {
            ctx.session_coord.clear_steer_receipt(ctx.sid, &ctx.turn_id);
            ctx.session_coord
                .clear_uncertain_input(ctx.sid, &ctx.turn_id);
            return Ok(SendTurnResult::Unknown {
                id: ctx.turn_id.clone(),
                reason: Some("session_not_found".to_string()),
            });
        }
        Err(err) => {
            mark_steer_unknown(
                ctx.session_coord,
                ctx.sid,
                &ctx.turn_id,
                target_assistant_id,
            );
            return Ok(SendTurnResult::Unknown {
                id: ctx.turn_id.clone(),
                reason: Some(err.message),
            });
        }
    };
    if let Some(early) = classify_meta_for_send_replay_stage(
        &fresh_meta,
        ctx.session_coord,
        ctx.sid,
        &ctx.turn_id,
        Some(target_assistant_id),
        orig_disposition.as_ref(),
        MetaReplayStage::HardTerminalOrUnknownOnly,
    ) {
        return Ok(early);
    }

    let (_, pre_doc_root) = read_session_doc_root(ctx.doc, ReadMode::LocalOnly).await?;
    let pre_history = pre_doc_root
        .get("history")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    if let Some(user_row) = pre_history.iter().rev().find(|entry| {
        entry.get("role").and_then(Value::as_str) == Some("user")
            && entry.get("id").and_then(Value::as_str) == Some(ctx.turn_id.as_str())
    }) {
        match user_row.get("status").and_then(Value::as_str).unwrap_or("") {
            st @ ("canceled" | "cancelled" | "failed") => {
                ctx.session_coord.clear_steer_receipt(ctx.sid, &ctx.turn_id);
                ctx.session_coord
                    .clear_uncertain_input(ctx.sid, &ctx.turn_id);
                return Ok(SendTurnResult::Unknown {
                    id: ctx.turn_id.clone(),
                    reason: Some(st.to_string()),
                });
            }
            "delivery_unknown" => {
                mark_steer_unknown(
                    ctx.session_coord,
                    ctx.sid,
                    &ctx.turn_id,
                    target_assistant_id,
                );
                return Ok(SendTurnResult::Unknown {
                    id: ctx.turn_id.clone(),
                    reason: Some("steer_outcome_unknown".to_string()),
                });
            }
            "processing" | "handled" => {
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.clone(),
                    target_assistant_id.to_string(),
                    "accepted",
                );
                ctx.session_coord
                    .clear_uncertain_input(ctx.sid, &ctx.turn_id);
                return Ok(SendTurnResult::Accepted {
                    id: ctx.turn_id.clone(),
                    rpc_accepted: Some(false),
                });
            }
            st @ ("pending_apply" | "pending" | "seen") => {
                if let Some(early) = classify_meta_for_send_replay_stage(
                    &fresh_meta,
                    ctx.session_coord,
                    ctx.sid,
                    &ctx.turn_id,
                    Some(target_assistant_id),
                    orig_disposition.as_ref(),
                    MetaReplayStage::Settled {
                        include_pending: st == "pending_apply",
                    },
                ) {
                    return Ok(early);
                }
            }
            _ => {}
        }
    }

    let (promote_outcome, fresh_doc) =
        promote_loro_pending_apply_doc_cas(ctx.doc, ReadMode::LocalOnly, &ctx.turn_id).await?;
    ctx.session_coord
        .set_doc_value_and_flush(ctx.sid, fresh_doc);
    match promote_outcome {
        LoroPromotePendingApplyOutcome::AlreadyProgressed(st) => {
            if matches!(st.as_str(), "processing" | "handled") {
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.clone(),
                    target_assistant_id.to_string(),
                    "accepted",
                );
                ctx.session_coord
                    .clear_uncertain_input(ctx.sid, &ctx.turn_id);
                return Ok(SendTurnResult::Accepted {
                    id: ctx.turn_id.clone(),
                    rpc_accepted: Some(false),
                });
            }
            ctx.session_coord.clear_steer_receipt(ctx.sid, &ctx.turn_id);
            ctx.session_coord
                .clear_uncertain_input(ctx.sid, &ctx.turn_id);
            return Ok(SendTurnResult::Unknown {
                id: ctx.turn_id.clone(),
                reason: Some(st),
            });
        }
        LoroPromotePendingApplyOutcome::DeliveryUnknown
        | LoroPromotePendingApplyOutcome::NotFound => {
            mark_steer_unknown(
                ctx.session_coord,
                ctx.sid,
                &ctx.turn_id,
                target_assistant_id,
            );
            return Ok(SendTurnResult::Unknown {
                id: ctx.turn_id.clone(),
                reason: Some("steer_outcome_unknown".to_string()),
            });
        }
        LoroPromotePendingApplyOutcome::Promoted => {
            let doc_upload = confirm_room_upload_bounded(
                ctx.runtime,
                ctx.ns,
                ctx.ws,
                ctx.sid,
                std::slice::from_ref(&doc_room),
                remote_configured,
                ROOST_UPLOAD_ACK_TIMEOUT_MS,
            )
            .await;
            if let Some(reason) = doc_upload.failure_reason(Some("roost_upload_unconfirmed")) {
                mark_steer_unknown(
                    ctx.session_coord,
                    ctx.sid,
                    &ctx.turn_id,
                    target_assistant_id,
                );
                return Ok(SendTurnResult::Unknown {
                    id: ctx.turn_id.clone(),
                    reason,
                });
            }
        }
        LoroPromotePendingApplyOutcome::AlreadyPending => {}
    }

    Box::pin(publish_send_meta_cas_with_policy(
        ctx.runtime,
        ctx.ws,
        ctx.ns,
        ctx.sid,
        &ctx.turn_id,
        ctx.now_ms,
        LatestUserMsgPolicy::MonotonicGuidePromote,
    ))
    .await?;
    let meta_upload = confirm_room_upload_bounded(
        ctx.runtime,
        ctx.ns,
        ctx.ws,
        ctx.sid,
        &[RoomKey::meta()],
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    if let Some(reason) = meta_upload.failure_reason(Some("roost_upload_unconfirmed")) {
        mark_steer_unknown(
            ctx.session_coord,
            ctx.sid,
            &ctx.turn_id,
            target_assistant_id,
        );
        drop(ctx.catalog_coord.flush_after_mutation().await);
        return Ok(SendTurnResult::Unknown {
            id: ctx.turn_id.clone(),
            reason,
        });
    }

    let mut dispatch_accepted = false;
    if !ctx.target_machine_id.is_empty()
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
        dispatch_accepted = true;
        ctx.session_coord
            .mark_rpc_delivered(ctx.sid, ctx.turn_id.clone());
    }
    ctx.session_coord.set_steer_receipt(
        ctx.sid,
        ctx.turn_id.clone(),
        target_assistant_id.to_string(),
        "waiting",
    );
    ctx.session_coord
        .clear_uncertain_input(ctx.sid, &ctx.turn_id);
    if dispatch_accepted {
        Ok(SendTurnResult::Accepted {
            id: ctx.turn_id.clone(),
            rpc_accepted: Some(true),
        })
    } else {
        Ok(SendTurnResult::Uploaded {
            id: ctx.turn_id.clone(),
            reason: orig_disposition,
            awaiting_guide: Some(false),
        })
    }
}
