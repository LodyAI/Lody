//! Roost `sendTurn(guide=true)` state machine aligned 1:1 with TS `session-send-delivery.ts:737-798`,
//! shipped iOS JS `lody-ios/session.ts:4839-4910`, and Rust Daemon `roost_steer.rs:194-431`
//! (`REQ-WRITE-01`, `REQ-WRITE-02`, `REQ-WRITE-03`).
//!
//! Roost steer state transitions are strictly daemon-owned: the client seals `status: "pending_apply"`
//! once and never writes Roost `state:` patches to auto-promote it.

use lody_mobile_projection::SendTurnResult;
use lody_ports::{PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::ReadMode;
use serde_json::{Value, json};

use super::roost_upload_confirm::{
    RoostPendingUploadTracker, RoostUploadOutcome, confirm_room_upload_bounded,
};
use super::roost_write::{
    ROOST_UPLOAD_ACK_TIMEOUT_MS, RoostSendTurnContext, RoostUserEntryInput,
    atomic_write_and_seal_roost_turn, build_lody_message_envelope, build_roost_user_entry,
    load_roost_writer_identity, normalize_roost_input_config, persist_roost_control_receipt,
    roost_binding_key_b64, session_roost_and_doc_rooms,
};
use super::send_replay::mark_steer_unknown;
pub(super) use super::send_replay::{
    ExistingSendTurnDecision, inspect_existing_roost_turn_for_send_turn,
};
use super::{best_effort_feature_rpc, trimmed_str};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;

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

/// Post-RPC/upload decision for Roost `sendTurn(guide=true)` (`REQ-WRITE-03`).
enum GuideRpcDecision {
    /// Live steer succeeded (`applied == true` or legacy `accepted == true`).
    Applied,
    /// Final `SendTurnResult` already classified (receipt & `uncertain_input` already updated).
    Resolved(SendTurnResult),
}

fn classify_guide_steer_outcome(
    session_coord: &WorkspaceSessionCoordinator,
    sid: &SessionId,
    turn_id: &str,
    target_assistant_id: &str,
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

            // Branch (b): Execution daemon owns recovery.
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

            // Branch (c): Roost non-`recoveryOwned`, ambiguous (`delivery-unknown` / `busy`), or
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
        rpc_res,
        &upload,
    ) {
        GuideRpcDecision::Applied => {
            ctx.session_coord
                .mark_rpc_delivered(ctx.sid, ctx.turn_id.clone());
            if upload == RoostUploadOutcome::Confirmed {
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
                    rpc_accepted: Some(true),
                }
            } else {
                // Upload is still unconfirmed (`supp:<T_phys>` remains in `lody_mc_supp_v1`).
                // Return `Unknown` so `OutboxDispatcher.swift` reconciles via `retryPendingInput`,
                // draining upload and clearing suppression so the applied guide turn stays visible.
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
                    reason: upload
                        .failure_reason(Some("roost_upload_unconfirmed"))
                        .flatten(),
                }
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
