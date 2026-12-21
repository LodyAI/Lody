//! `sendTurn(guide=true)` 4-branch state machine and Branch `(c2)` fallback promotion for both
//! Roost and Loro sessions (`REQ-WRITE-01`, `REQ-WRITE-02`, `REQ-WRITE-03`, `INV-6`).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use lody_mobile_projection::{
    RoostProjectionOptions, SendTurnResult, reconstruct_roost_entries_detailed_with_options,
};
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{RoomKey, RoomKind};
use loro_repo_client::{DocHandle, Namespace, ReadMode};
use serde_json::{Value, json};

use super::roost_ops::{
    ROOST_RECOVERY_PULL_TIMEOUT_MS, map_roost_read_error, pull_room_strict_bounded,
};
use super::roost_upload_confirm::{
    RoostPendingUploadTracker, RoostUploadOutcome, confirm_room_upload_bounded,
};
use super::roost_write::{
    ROOST_UPLOAD_ACK_TIMEOUT_MS, RoostSendTurnContext, RoostUserEntryInput,
    atomic_write_and_seal_roost_turn, build_lody_message_envelope, build_roost_user_entry,
    load_roost_writer_identity, normalize_roost_input_config, persist_roost_control_receipt,
    publish_roost_latest_user_msg_cas, roost_binding_key_b64, session_roost_and_doc_rooms,
};
pub(super) use super::send_replay::{
    ExistingSendTurnDecision, inspect_existing_turn_for_send_turn,
};
use super::send_replay::{
    MetaReplayStage, classify_meta_for_send_replay_stage, has_authoritative_roost_assistant_reply,
    mark_steer_unknown,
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
use crate::rooms::{session_doc_id, session_roost_id};
use crate::roost_index_client::{
    ensure_client_roost_index_caught_up, load_suppressed_turn_ids, read_biz_entries_batch,
    read_state_turn_ids_for_primaries, resolve_authoritative_primary_turn_ids,
};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::session_sync_roost::fetch_roost_turns_batch;

/// Parameters for Loro-backed `sendTurn(guide=true)` orchestration (`INV-6`).
pub(super) struct LoroGuideTurnContext<'a> {
    pub runtime: &'a LodyClientRuntime,
    pub ws: &'a WorkspaceId,
    pub ns: &'a Namespace,
    pub sid: &'a SessionId,
    pub doc: &'a DocHandle,
    pub mode: ReadMode,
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
/// machine request stream (`REQ-WRITE-03` branch `c2`). Post-send timeouts and terminal refusals
/// return `false`.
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

/// Returns `true` for non-`recoveryOwned` steer dispositions that provably did NOT execute the
/// steer (`REQ-WRITE-03` branch `c2`). Explicitly excludes `busy`, `delivery-unknown`, and
/// terminal refusals (`archived`, `session_owner_changed`, `workspace_read_only`, `forbidden`,
/// `canceled`).
pub(crate) fn is_promotable_steer_disposition(disposition: Option<&str>) -> bool {
    matches!(
        disposition,
        Some("no-active-turn" | "stale-turn" | "unsupported" | "promotion-failed")
    )
}

/// Returns `true` when a steer RPC rejection carries an explicit terminal refusal code that must
/// never trigger client-side promotion (`REQ-WRITE-03`).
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

/// Explicit allowlist of healthy daemon-owned recovery dispositions (`recoveryOwned: true`) that
/// legitimately return `SendTurnResult::Uploaded { awaiting_guide: Some(true) }` once upload is
/// confirmed. Ambiguous (`delivery-unknown`), failed daemon promotion (`promotion-failed`), and
/// terminal rejections (`canceled`/`failed`/`archived`/`forbidden`/`error`) MUST return `Unknown`
/// so Swift `OutboxDispatcher` reconciles via `retryPendingInput`.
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

fn choose_same_owner_state_segment_id(
    used_segments: &[String],
    primary_turn_id_lower: &str,
    owner_hex_lower: &str,
) -> String {
    let base = format!("state:{primary_turn_id_lower}:{owner_hex_lower}");
    if !used_segments.iter().any(|seg| seg == &base) {
        return base;
    }
    let mut attempt = 1usize;
    loop {
        let candidate = format!("{base}:{attempt}");
        if !used_segments.iter().any(|seg| seg == &candidate) {
            return candidate;
        }
        attempt = attempt.saturating_add(1);
    }
}

fn build_promote_pending_apply_state_envelope(
    business_id: &str,
    primary_turn_id_lower: &str,
    segment_id: &str,
) -> Value {
    let content = json!({
        "format": "lody-message-state",
        "version": 1,
        "primaryTurnId": primary_turn_id_lower,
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
    build_lody_message_envelope(business_id, segment_id, &content)
}

#[allow(clippy::too_many_arguments)]
async fn promote_roost_pending_apply_to_pending(
    ctx: &RoostSendTurnContext<'_>,
    target_assistant_id: &str,
    writer_seed_b64: &str,
    owner_hex: &str,
    normalized_cfg: &Value,
    remote_configured: bool,
    encrypted: bool,
    orig_disposition: Option<String>,
) -> PortResult<SendTurnResult> {
    let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(ctx.ws, ctx.sid));
    if remote_configured {
        for room in [roost_room.clone(), RoomKey::meta()] {
            if let Err(err) = pull_room_strict_bounded(
                ctx.runtime,
                ctx.ns,
                ctx.ws,
                ctx.sid,
                room,
                encrypted,
                ROOST_RECOVERY_PULL_TIMEOUT_MS,
                "roost_steer_promote_pull_timeout",
            )
            .await
            {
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
                    id: ctx.turn_id.clone(),
                    reason: Some(err.message),
                });
            }
        }
    }

    // Fail closed on `:meta` read failure (e.g. concurrent remote soft-delete -> `NotFound` or
    // `ReceiveHalted`/`Forbidden`): NEVER substitute stale `ctx.meta_fields` and write orphan
    // Roost `state:` patches into a deleted or halted session.
    let fresh_meta = match load_session_meta_fields_cas(ctx.runtime, ctx.ws, ctx.sid).await {
        Ok((_, fields)) => fields,
        Err(err) if err.kind == PortErrorKind::NotFound => {
            ctx.session_coord.clear_steer_receipt(ctx.sid, &ctx.turn_id);
            ctx.session_coord
                .clear_uncertain_input(ctx.sid, &ctx.turn_id);
            drop(
                ctx.session_coord
                    .refresh_session(ctx.sid, false, true)
                    .await,
            );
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
            drop(
                ctx.session_coord
                    .refresh_session(ctx.sid, false, true)
                    .await,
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
        drop(
            ctx.session_coord
                .refresh_session(ctx.sid, false, true)
                .await,
        );
        return Ok(early);
    }

    let roost = ctx.ns.roost(session_roost_id(ctx.ws, ctx.sid));
    if let Err(err) = ensure_client_roost_index_caught_up(&roost, encrypted).await {
        return Err(map_roost_read_error(ctx.runtime, ctx.ws, err).await);
    }
    let suppressed = match load_suppressed_turn_ids(&roost).await {
        Ok(set) => set,
        Err(err) => return Err(map_roost_read_error(ctx.runtime, ctx.ws, err).await),
    };
    let owner_lower = owner_hex.to_ascii_lowercase();

    let proj_opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex: Some(owner_lower.clone()),
        suppressed_turn_ids: suppressed.clone(),
        authoritative_primary_by_business_id: None,
    };
    let empty_loaded = HashMap::new();
    let biz_set = HashSet::from([ctx.turn_id.clone()]);
    let resolved =
        match resolve_authoritative_primary_turn_ids(&roost, &biz_set, &empty_loaded, &proj_opts)
            .await
        {
            Ok(r) => r,
            Err(err) => return Err(map_roost_read_error(ctx.runtime, ctx.ws, err).await),
        };
    if resolved.eliminated_business_ids.contains(&ctx.turn_id) {
        ctx.session_coord.clear_steer_receipt(ctx.sid, &ctx.turn_id);
        ctx.session_coord
            .clear_uncertain_input(ctx.sid, &ctx.turn_id);
        drop(
            ctx.session_coord
                .refresh_session(ctx.sid, false, true)
                .await,
        );
        return Ok(SendTurnResult::Unknown {
            id: ctx.turn_id.clone(),
            reason: Some("superseded".to_string()),
        });
    }
    let Some(primary_turn_id) = resolved.authoritative.get(&ctx.turn_id).cloned() else {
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
            id: ctx.turn_id.clone(),
            reason: Some("steer_outcome_unknown".to_string()),
        });
    };
    let biz_map = match read_biz_entries_batch(&roost, std::slice::from_ref(&ctx.turn_id)).await {
        Ok(m) => m,
        Err(err) => return Err(map_roost_read_error(ctx.runtime, ctx.ws, err).await),
    };
    let used_segments = biz_map
        .get(&ctx.turn_id)
        .map(|b| b.used_segments.clone())
        .unwrap_or_default();
    let st_map =
        match read_state_turn_ids_for_primaries(&roost, std::slice::from_ref(&primary_turn_id))
            .await
        {
            Ok(m) => m,
            Err(err) => return Err(map_roost_read_error(ctx.runtime, ctx.ws, err).await),
        };
    let mut fetch_ids = vec![primary_turn_id.clone()];
    let mut seen_fetch = HashSet::from([primary_turn_id.clone()]);
    for st_id in st_map.get(&primary_turn_id).into_iter().flatten() {
        let lower = st_id.to_ascii_lowercase();
        if !suppressed.contains(&lower) && seen_fetch.insert(lower.clone()) {
            fetch_ids.push(lower);
        }
    }
    let fetched = match fetch_roost_turns_batch(&roost, fetch_ids, ReadMode::LocalOnly).await {
        Ok(m) => m,
        Err(err) => return Err(map_roost_read_error(ctx.runtime, ctx.ws, err).await),
    };
    let mut user_turns: Vec<_> = fetched.into_values().collect();
    user_turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
    let mut detailed_opts = proj_opts;
    detailed_opts.authoritative_primary_by_business_id = Some(HashMap::from([(
        ctx.turn_id.clone(),
        primary_turn_id.clone(),
    )]));
    let (projected, _) =
        reconstruct_roost_entries_detailed_with_options(&user_turns, &detailed_opts);
    let Some(matched) = projected.into_iter().find(|p| {
        p.entry.get("role").and_then(Value::as_str) == Some("user")
            && p.entry.get("id").and_then(Value::as_str) == Some(ctx.turn_id.as_str())
    }) else {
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
            id: ctx.turn_id.clone(),
            reason: Some("steer_outcome_unknown".to_string()),
        });
    };

    let current_status = matched
        .entry
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("");
    match current_status {
        "processing" | "handled" => {
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.clone(),
                target_assistant_id.to_string(),
                "accepted",
            );
            ctx.session_coord
                .clear_uncertain_input(ctx.sid, &ctx.turn_id);
            drop(
                ctx.session_coord
                    .refresh_session(ctx.sid, false, true)
                    .await,
            );
            return Ok(SendTurnResult::Accepted {
                id: ctx.turn_id.clone(),
                rpc_accepted: Some(false),
            });
        }
        "canceled" | "cancelled" | "failed" => {
            ctx.session_coord.clear_steer_receipt(ctx.sid, &ctx.turn_id);
            ctx.session_coord
                .clear_uncertain_input(ctx.sid, &ctx.turn_id);
            drop(
                ctx.session_coord
                    .refresh_session(ctx.sid, false, true)
                    .await,
            );
            return Ok(SendTurnResult::Unknown {
                id: ctx.turn_id.clone(),
                reason: Some(current_status.to_string()),
            });
        }
        "delivery_unknown" => {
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
                id: ctx.turn_id.clone(),
                reason: Some("steer_outcome_unknown".to_string()),
            });
        }
        "pending" | "seen" => {
            if let Some(early) = classify_meta_for_send_replay_stage(
                &fresh_meta,
                ctx.session_coord,
                ctx.sid,
                &ctx.turn_id,
                Some(target_assistant_id),
                orig_disposition.as_ref(),
                MetaReplayStage::Settled {
                    include_pending: false,
                },
            ) {
                drop(
                    ctx.session_coord
                        .refresh_session(ctx.sid, false, true)
                        .await,
                );
                return Ok(early);
            }
            if has_authoritative_roost_assistant_reply(
                ctx.runtime,
                ctx.ws,
                &roost,
                &ctx.turn_id,
                encrypted,
                &owner_lower,
                &suppressed,
            )
            .await?
            {
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.clone(),
                    target_assistant_id.to_string(),
                    "accepted",
                );
                ctx.session_coord
                    .clear_uncertain_input(ctx.sid, &ctx.turn_id);
                drop(
                    ctx.session_coord
                        .refresh_session(ctx.sid, false, true)
                        .await,
                );
                return Ok(SendTurnResult::Accepted {
                    id: ctx.turn_id.clone(),
                    rpc_accepted: Some(false),
                });
            }
        }
        "pending_apply" => {
            // Only after confirming authoritative Roost history is STILL `pending_apply` (not
            // `canceled`/`failed`/`delivery_unknown`) may we obey `:meta` settled/`pending` or
            // an authoritative assistant reply.
            if let Some(early) = classify_meta_for_send_replay_stage(
                &fresh_meta,
                ctx.session_coord,
                ctx.sid,
                &ctx.turn_id,
                Some(target_assistant_id),
                orig_disposition.as_ref(),
                MetaReplayStage::Settled {
                    include_pending: true,
                },
            ) {
                drop(
                    ctx.session_coord
                        .refresh_session(ctx.sid, false, true)
                        .await,
                );
                return Ok(early);
            }
            if has_authoritative_roost_assistant_reply(
                ctx.runtime,
                ctx.ws,
                &roost,
                &ctx.turn_id,
                encrypted,
                &owner_lower,
                &suppressed,
            )
            .await?
            {
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.clone(),
                    target_assistant_id.to_string(),
                    "accepted",
                );
                ctx.session_coord
                    .clear_uncertain_input(ctx.sid, &ctx.turn_id);
                drop(
                    ctx.session_coord
                        .refresh_session(ctx.sid, false, true)
                        .await,
                );
                return Ok(SendTurnResult::Accepted {
                    id: ctx.turn_id.clone(),
                    rpc_accepted: Some(false),
                });
            }
            if !matched.primary_owner_hex.eq_ignore_ascii_case(&owner_lower) {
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
                    id: ctx.turn_id.clone(),
                    reason: Some("steer_outcome_unknown".to_string()),
                });
            }
            let primary_lower = primary_turn_id.to_ascii_lowercase();
            let seg_id =
                choose_same_owner_state_segment_id(&used_segments, &primary_lower, &owner_lower);
            let state_env =
                build_promote_pending_apply_state_envelope(&ctx.turn_id, &primary_lower, &seg_id);
            let state_key = roost_binding_key_b64("message", &ctx.turn_id, &seg_id);
            let state_write = atomic_write_and_seal_roost_turn(
                ctx.ns,
                ctx.ws,
                ctx.sid,
                writer_seed_b64,
                &state_key,
                &state_env,
            )
            .await?;
            let state_tracker = RoostPendingUploadTracker::begin(
                ctx.runtime,
                ctx.ns,
                ctx.ws,
                ctx.sid,
                ctx.session_coord,
                &state_write,
                "steer_promote_state",
                &ctx.turn_id,
                ctx.now_ms,
                remote_configured,
            )
            .await?;
            let state_upload = confirm_room_upload_bounded(
                ctx.runtime,
                ctx.ns,
                ctx.ws,
                ctx.sid,
                std::slice::from_ref(&roost_room),
                remote_configured,
                ROOST_UPLOAD_ACK_TIMEOUT_MS,
            )
            .await;
            state_tracker
                .finish(ctx.runtime, ctx.ws, &state_upload)
                .await?;
            match state_upload {
                RoostUploadOutcome::Confirmed => {}
                RoostUploadOutcome::Terminal { reason }
                | RoostUploadOutcome::WriteBlocked { reason, .. } => {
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
                        id: ctx.turn_id.clone(),
                        reason: Some(reason),
                    });
                }
                RoostUploadOutcome::OfflineOrTimeout { reason } => {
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
                        id: ctx.turn_id.clone(),
                        reason: reason.or_else(|| Some("roost_upload_unconfirmed".to_string())),
                    });
                }
            }
        }
        _ => {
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
                id: ctx.turn_id.clone(),
                reason: Some("steer_outcome_unknown".to_string()),
            });
        }
    }

    Box::pin(publish_roost_latest_user_msg_cas(
        ctx.runtime,
        ctx.ws,
        ctx.ns,
        ctx.sid,
        &ctx.turn_id,
        Some(&primary_turn_id),
        ctx.now_ms,
        remote_configured,
        encrypted,
        Some(owner_lower.as_str()),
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
    match meta_upload {
        RoostUploadOutcome::Confirmed => {}
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            mark_steer_unknown(
                ctx.session_coord,
                ctx.sid,
                &ctx.turn_id,
                target_assistant_id,
            );
            drop(ctx.catalog_coord.flush_after_mutation().await);
            drop(
                ctx.session_coord
                    .refresh_session(ctx.sid, false, true)
                    .await,
            );
            return Ok(SendTurnResult::Unknown {
                id: ctx.turn_id.clone(),
                reason: Some(reason),
            });
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            mark_steer_unknown(
                ctx.session_coord,
                ctx.sid,
                &ctx.turn_id,
                target_assistant_id,
            );
            drop(ctx.catalog_coord.flush_after_mutation().await);
            drop(
                ctx.session_coord
                    .refresh_session(ctx.sid, false, true)
                    .await,
            );
            return Ok(SendTurnResult::Unknown {
                id: ctx.turn_id.clone(),
                reason: reason.or_else(|| Some("roost_upload_unconfirmed".to_string())),
            });
        }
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
                "inputConfig": normalized_cfg,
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
    drop(ctx.catalog_coord.flush_after_mutation().await);
    drop(
        ctx.session_coord
            .refresh_session(ctx.sid, false, true)
            .await,
    );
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

#[allow(clippy::too_many_arguments)]
async fn promote_roost_or_mark_unknown(
    ctx: &RoostSendTurnContext<'_>,
    target_assistant_id: &str,
    writer_seed_b64: &str,
    owner_hex: &str,
    normalized_cfg: &Value,
    remote_configured: bool,
    encrypted: bool,
    orig_disposition: Option<String>,
) -> SendTurnResult {
    match Box::pin(promote_roost_pending_apply_to_pending(
        ctx,
        target_assistant_id,
        writer_seed_b64,
        owner_hex,
        normalized_cfg,
        remote_configured,
        encrypted,
        orig_disposition,
    ))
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
            drop(
                ctx.session_coord
                    .refresh_session(ctx.sid, false, true)
                    .await,
            );
            SendTurnResult::Unknown {
                id: ctx.turn_id.clone(),
                reason: Some(err.message),
            }
        }
    }
}

/// Executes a Roost `sendTurn(guide=true)` steer turn without touching Loro `history` or `mq`,
/// enforcing the 4-branch state machine (`REQ-WRITE-02`, `REQ-WRITE-03`).
pub(crate) async fn send_roost_guide_turn(
    ctx: RoostSendTurnContext<'_>,
    target_assistant_id: &str,
) -> PortResult<SendTurnResult> {
    let (writer_seed_b64, owner_hex) = load_roost_writer_identity(ctx.runtime).await?;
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

    let remote_configured = ctx.session_coord.is_remote_configured();
    let encrypted = matches!(
        ctx.runtime.e2ee_engine().workspace_security_mode(ctx.ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );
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
    // Persist `humanInputReceipts` + `lodySteerLinks` ONLY after sealing the Roost turn so an
    // interrupted pre-seal write can never leave an orphan receipt blocking retry.
    let receipt_doc = persist_roost_control_receipt(
        ctx.doc,
        ctx.mode,
        &ctx.turn_id,
        ctx.user_id,
        Some(target_assistant_id),
    )
    .await?;

    // Defense-in-depth TOCTOU replay guard: if `CreateOnce` replayed an existing Roost primary
    // turn, NEVER re-fire `session/steer` or promote it here; confirm room upload only and return
    // `Unknown("steer_outcome_unknown")` so `retryPendingInput` reconciles safely.
    if write_res.replayed {
        ctx.session_coord
            .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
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

    // Never write daemon-owned `:meta` `steerTurnStatuses` from the client: `steerTurnStatuses`
    // is an LWW map where `"pending"` authorizes daemon fallback re-dispatch and would violate
    // Stop containment or clobber daemon updates (`admission.rs:132-137`).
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
    let upload_fut = confirm_room_upload_bounded(
        ctx.runtime,
        ctx.ns,
        ctx.ws,
        ctx.sid,
        &target_rooms,
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    );
    let (rpc_res, upload) = tokio::join!(rpc_fut, upload_fut);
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

    match rpc_res {
        Ok(reply) => {
            let applied = reply.get("applied").and_then(Value::as_bool) == Some(true)
                || reply.get("accepted").and_then(Value::as_bool) == Some(true);
            let recovery_owned = reply.get("recoveryOwned").and_then(Value::as_bool) == Some(true);
            let disposition =
                trimmed_str(reply.get("disposition")).or_else(|| trimmed_str(reply.get("error")));

            // Branch (a): Live steer succeeded.
            if applied {
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.clone(),
                    target_assistant_id.to_string(),
                    "accepted",
                );
                ctx.session_coord
                    .mark_rpc_delivered(ctx.sid, ctx.turn_id.clone());
                if upload != RoostUploadOutcome::Confirmed {
                    ctx.session_coord
                        .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
                }
                drop(
                    ctx.session_coord
                        .refresh_session(ctx.sid, false, true)
                        .await,
                );
                return Ok(SendTurnResult::Accepted {
                    id: ctx.turn_id,
                    rpc_accepted: Some(true),
                });
            }

            // Branch (b): Daemon owns recovery — never write Roost `state:` or `:meta`.
            // Strictly require upload confirmation FIRST, then allowlist healthy daemon recovery
            // dispositions (`no-active-turn`, `stale-turn`, `unsupported`, `busy`); `delivery-unknown`,
            // `promotion-failed`, and terminal rejections MUST return `Unknown` so Swift
            // `OutboxDispatcher` reconciles via `retryPendingInput`.
            if recovery_owned {
                match upload {
                    RoostUploadOutcome::Confirmed => {}
                    RoostUploadOutcome::Terminal { reason }
                    | RoostUploadOutcome::WriteBlocked { reason, .. } => {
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
                            reason: Some(reason),
                        });
                    }
                    RoostUploadOutcome::OfflineOrTimeout { reason } => {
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
                            reason: reason.or_else(|| Some("roost_upload_unconfirmed".to_string())),
                        });
                    }
                }
                if is_healthy_daemon_recovery_disposition(disposition.as_deref()) {
                    apply_daemon_recovery_steer_receipt(
                        ctx.session_coord,
                        ctx.sid,
                        &ctx.turn_id,
                        target_assistant_id,
                        disposition.as_deref(),
                    );
                    ctx.session_coord
                        .clear_uncertain_input(ctx.sid, &ctx.turn_id);
                    drop(
                        ctx.session_coord
                            .refresh_session(ctx.sid, false, true)
                            .await,
                    );
                    return Ok(SendTurnResult::Uploaded {
                        id: ctx.turn_id,
                        reason: disposition,
                        awaiting_guide: Some(true),
                    });
                }
                if is_terminal_steer_rejection(disposition.as_deref()) {
                    ctx.session_coord.clear_steer_receipt(ctx.sid, &ctx.turn_id);
                    ctx.session_coord
                        .clear_uncertain_input(ctx.sid, &ctx.turn_id);
                    drop(
                        ctx.session_coord
                            .refresh_session(ctx.sid, false, true)
                            .await,
                    );
                    return Ok(SendTurnResult::Unknown {
                        id: ctx.turn_id,
                        reason: disposition.or_else(|| Some("steer_outcome_unknown".to_string())),
                    });
                }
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
                let reason = match disposition.as_deref().map(str::trim) {
                    Some("delivery-unknown" | "delivery_unknown") | None | Some("") => {
                        "steer_outcome_unknown".to_string()
                    }
                    Some(other) => other.to_string(),
                };
                return Ok(SendTurnResult::Unknown {
                    id: ctx.turn_id,
                    reason: Some(reason),
                });
            }

            // Branch (c1): Post-seal upload 403 / terminal refusal — never return `NotSent`.
            if let RoostUploadOutcome::Terminal { reason }
            | RoostUploadOutcome::WriteBlocked { reason, .. } = upload
            {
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
                    reason: Some(reason),
                });
            }

            // Branch (c2): Provably unexecuted non-`recoveryOwned` disposition (excluding `busy`
            // and terminal refusals) -> promote `pending_apply -> pending` once upload is confirmed.
            if !is_terminal_steer_rejection(disposition.as_deref())
                && is_promotable_steer_disposition(disposition.as_deref())
            {
                if let RoostUploadOutcome::OfflineOrTimeout { reason } = upload {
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
                        reason: reason.or_else(|| Some("roost_upload_unconfirmed".to_string())),
                    });
                }
                return Ok(promote_roost_or_mark_unknown(
                    &ctx,
                    target_assistant_id,
                    &writer_seed_b64,
                    &owner_hex,
                    &normalized_cfg,
                    remote_configured,
                    encrypted,
                    disposition,
                )
                .await);
            }

            // Branch (c3): Ambiguous (`delivery-unknown`, non-`recoveryOwned` `busy`) or terminal
            // refusal -> NEVER promote, keep `uncertain_input`, drive Outbox reconcile via `Unknown`.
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
            let reason = if is_terminal_steer_rejection(disposition.as_deref()) {
                disposition.unwrap_or_else(|| "steer_outcome_unknown".to_string())
            } else {
                "steer_outcome_unknown".to_string()
            };
            Ok(SendTurnResult::Unknown {
                id: ctx.turn_id,
                reason: Some(reason),
            })
        }
        Err(rpc_err) => {
            // Branch (c1): Post-seal upload 403 / terminal refusal — never return `NotSent`.
            if let RoostUploadOutcome::Terminal { reason }
            | RoostUploadOutcome::WriteBlocked { reason, .. } = upload
            {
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
                    reason: Some(reason),
                });
            }

            // Branch (c2): Provably pre-send RPC failure -> promote once upload is confirmed.
            if is_provably_pre_send_steer_rpc_error(&rpc_err) {
                if let RoostUploadOutcome::OfflineOrTimeout { reason } = upload {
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
                        reason: reason.or_else(|| Some("roost_upload_unconfirmed".to_string())),
                    });
                }
                return Ok(promote_roost_or_mark_unknown(
                    &ctx,
                    target_assistant_id,
                    &writer_seed_b64,
                    &owner_hex,
                    &normalized_cfg,
                    remote_configured,
                    encrypted,
                    Some(rpc_err.message),
                )
                .await);
            }

            // Branch (c3): Ambiguous post-send timeout / transport error or terminal refusal.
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
            let reason = if rpc_err.kind == PortErrorKind::Forbidden {
                rpc_err.message
            } else {
                "steer_outcome_unknown".to_string()
            };
            Ok(SendTurnResult::Unknown {
                id: ctx.turn_id,
                reason: Some(reason),
            })
        }
    }
}

async fn promote_loro_or_mark_unknown(
    ctx: &LoroGuideTurnContext<'_>,
    target_assistant_id: &str,
    remote_configured: bool,
    orig_disposition: Option<String>,
) -> SendTurnResult {
    match Box::pin(promote_loro_guide_to_follow_up(
        ctx,
        target_assistant_id,
        remote_configured,
        orig_disposition,
    ))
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
                id: ctx.turn_id.clone(),
                reason: Some(err.message),
            }
        }
    }
}

/// Executes a Loro `sendTurn(guide=true)` steer turn with symmetric 4-branch state machine
/// semantics (`REQ-WRITE-03`, `INV-6`).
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
        ctx.mode,
        &ctx.turn_id,
        target_assistant_id,
        ctx.user_id,
        &user_row,
    )
    .await?;

    // Defense-in-depth TOCTOU replay guard: if `turn_id` already existed in `:s:<sid>.history`,
    // NEVER re-fire `session/steer` onto a successor assistant (`roost_steer.rs:206-227`) or
    // promote it here.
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
        if matches!(existing_status.as_str(), "processing" | "handled") {
            ctx.session_coord.set_steer_receipt(
                ctx.sid,
                ctx.turn_id.clone(),
                target_assistant_id.to_string(),
                "accepted",
            );
            ctx.session_coord
                .clear_uncertain_input(ctx.sid, &ctx.turn_id);
            return Ok(SendTurnResult::Accepted {
                id: ctx.turn_id,
                rpc_accepted: Some(false),
            });
        }
        if matches!(
            existing_status.as_str(),
            "canceled" | "cancelled" | "failed"
        ) {
            ctx.session_coord.clear_steer_receipt(ctx.sid, &ctx.turn_id);
            ctx.session_coord
                .clear_uncertain_input(ctx.sid, &ctx.turn_id);
            return Ok(SendTurnResult::Unknown {
                id: ctx.turn_id,
                reason: Some(existing_status),
            });
        }
        mark_steer_unknown(
            ctx.session_coord,
            ctx.sid,
            &ctx.turn_id,
            target_assistant_id,
        );
        ctx.session_coord
            .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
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
    let upload_fut = confirm_room_upload_bounded(
        ctx.runtime,
        ctx.ns,
        ctx.ws,
        ctx.sid,
        std::slice::from_ref(&doc_room),
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    );
    let (rpc_res, upload) = tokio::join!(rpc_fut, upload_fut);

    let result = match rpc_res {
        Ok(reply) => {
            let applied = reply.get("applied").and_then(Value::as_bool) == Some(true)
                || reply.get("accepted").and_then(Value::as_bool) == Some(true);
            let recovery_owned = reply.get("recoveryOwned").and_then(Value::as_bool) == Some(true);
            let disposition =
                trimmed_str(reply.get("disposition")).or_else(|| trimmed_str(reply.get("error")));

            if applied {
                ctx.session_coord.set_steer_receipt(
                    ctx.sid,
                    ctx.turn_id.clone(),
                    target_assistant_id.to_string(),
                    "accepted",
                );
                ctx.session_coord
                    .mark_rpc_delivered(ctx.sid, ctx.turn_id.clone());
                // Mirror TS `session-send-delivery.ts:756-766`: on Loro sessions (`!isRoost`),
                // the real Rust daemon does not write `:s:<sid>.history` or `:meta.steerTurnStatuses`
                // on applied steers (`roost_steer.rs:206-228`), so the client MUST transition
                // `pending_apply` -> `processing` (`read: true`, `_lodyDeliveryKind: "steer"`)
                // and confirm upload so reload, peers, replay, and `retryPendingInput` never see
                // stale `pending_apply` or re-admit the steer.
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
            } else if recovery_owned {
                match upload {
                    RoostUploadOutcome::Confirmed => {
                        if is_healthy_daemon_recovery_disposition(disposition.as_deref()) {
                            apply_daemon_recovery_steer_receipt(
                                ctx.session_coord,
                                ctx.sid,
                                &ctx.turn_id,
                                target_assistant_id,
                                disposition.as_deref(),
                            );
                            ctx.session_coord
                                .clear_uncertain_input(ctx.sid, &ctx.turn_id);
                            SendTurnResult::Uploaded {
                                id: ctx.turn_id,
                                reason: disposition,
                                awaiting_guide: Some(true),
                            }
                        } else if is_terminal_steer_rejection(disposition.as_deref()) {
                            ctx.session_coord.clear_steer_receipt(ctx.sid, &ctx.turn_id);
                            ctx.session_coord
                                .clear_uncertain_input(ctx.sid, &ctx.turn_id);
                            SendTurnResult::Unknown {
                                id: ctx.turn_id,
                                reason: disposition
                                    .or_else(|| Some("steer_outcome_unknown".to_string())),
                            }
                        } else {
                            mark_steer_unknown(
                                ctx.session_coord,
                                ctx.sid,
                                &ctx.turn_id,
                                target_assistant_id,
                            );
                            let reason = match disposition.as_deref().map(str::trim) {
                                Some("delivery-unknown" | "delivery_unknown") | None | Some("") => {
                                    "steer_outcome_unknown".to_string()
                                }
                                Some(other) => other.to_string(),
                            };
                            SendTurnResult::Unknown {
                                id: ctx.turn_id,
                                reason: Some(reason),
                            }
                        }
                    }
                    RoostUploadOutcome::Terminal { reason }
                    | RoostUploadOutcome::WriteBlocked { reason, .. } => {
                        mark_steer_unknown(
                            ctx.session_coord,
                            ctx.sid,
                            &ctx.turn_id,
                            target_assistant_id,
                        );
                        SendTurnResult::Unknown {
                            id: ctx.turn_id,
                            reason: Some(reason),
                        }
                    }
                    RoostUploadOutcome::OfflineOrTimeout { reason } => {
                        mark_steer_unknown(
                            ctx.session_coord,
                            ctx.sid,
                            &ctx.turn_id,
                            target_assistant_id,
                        );
                        SendTurnResult::Unknown {
                            id: ctx.turn_id,
                            reason: reason.or_else(|| Some("roost_upload_unconfirmed".to_string())),
                        }
                    }
                }
            } else if let RoostUploadOutcome::Terminal { reason }
            | RoostUploadOutcome::WriteBlocked { reason, .. } = upload
            {
                mark_steer_unknown(
                    ctx.session_coord,
                    ctx.sid,
                    &ctx.turn_id,
                    target_assistant_id,
                );
                SendTurnResult::Unknown {
                    id: ctx.turn_id,
                    reason: Some(reason),
                }
            } else if !is_terminal_steer_rejection(disposition.as_deref())
                && is_promotable_steer_disposition(disposition.as_deref())
            {
                if let RoostUploadOutcome::OfflineOrTimeout { reason } = upload {
                    mark_steer_unknown(
                        ctx.session_coord,
                        ctx.sid,
                        &ctx.turn_id,
                        target_assistant_id,
                    );
                    SendTurnResult::Unknown {
                        id: ctx.turn_id,
                        reason: reason.or_else(|| Some("roost_upload_unconfirmed".to_string())),
                    }
                } else {
                    promote_loro_or_mark_unknown(
                        &ctx,
                        target_assistant_id,
                        remote_configured,
                        disposition,
                    )
                    .await
                }
            } else {
                mark_steer_unknown(
                    ctx.session_coord,
                    ctx.sid,
                    &ctx.turn_id,
                    target_assistant_id,
                );
                let reason = if is_terminal_steer_rejection(disposition.as_deref()) {
                    disposition.unwrap_or_else(|| "steer_outcome_unknown".to_string())
                } else {
                    "steer_outcome_unknown".to_string()
                };
                SendTurnResult::Unknown {
                    id: ctx.turn_id,
                    reason: Some(reason),
                }
            }
        }
        Err(rpc_err) => {
            if let RoostUploadOutcome::Terminal { reason }
            | RoostUploadOutcome::WriteBlocked { reason, .. } = upload
            {
                mark_steer_unknown(
                    ctx.session_coord,
                    ctx.sid,
                    &ctx.turn_id,
                    target_assistant_id,
                );
                SendTurnResult::Unknown {
                    id: ctx.turn_id,
                    reason: Some(reason),
                }
            } else if is_provably_pre_send_steer_rpc_error(&rpc_err) {
                if let RoostUploadOutcome::OfflineOrTimeout { reason } = upload {
                    mark_steer_unknown(
                        ctx.session_coord,
                        ctx.sid,
                        &ctx.turn_id,
                        target_assistant_id,
                    );
                    SendTurnResult::Unknown {
                        id: ctx.turn_id,
                        reason: reason.or_else(|| Some("roost_upload_unconfirmed".to_string())),
                    }
                } else {
                    promote_loro_or_mark_unknown(
                        &ctx,
                        target_assistant_id,
                        remote_configured,
                        Some(rpc_err.message),
                    )
                    .await
                }
            } else {
                mark_steer_unknown(
                    ctx.session_coord,
                    ctx.sid,
                    &ctx.turn_id,
                    target_assistant_id,
                );
                let reason = if rpc_err.kind == PortErrorKind::Forbidden {
                    rpc_err.message
                } else {
                    "steer_outcome_unknown".to_string()
                };
                SendTurnResult::Unknown {
                    id: ctx.turn_id,
                    reason: Some(reason),
                }
            }
        }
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
    // Fail closed on `:meta` read error (concurrent soft-delete -> `NotFound` or `ReceiveHalted`):
    // NEVER mutate `:s:<sid>.history` to `pending` on a deleted/halted session.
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

    // Inspect authoritative `:s:<sid>.history` user-row status BEFORE checking `:meta` settled /
    // `pending` markers so daemon `U1.status == "canceled" | "failed"` is never overridden by
    // coarse `:meta.lastHandledUserMsgId` or finalized assistant `A1` rows (`settlement.rs:208`).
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
            "pending_apply" => {
                if let Some(early) = classify_meta_for_send_replay_stage(
                    &fresh_meta,
                    ctx.session_coord,
                    ctx.sid,
                    &ctx.turn_id,
                    Some(target_assistant_id),
                    orig_disposition.as_ref(),
                    MetaReplayStage::Settled {
                        include_pending: true,
                    },
                ) {
                    return Ok(early);
                }
            }
            "pending" | "seen" => {
                if let Some(early) = classify_meta_for_send_replay_stage(
                    &fresh_meta,
                    ctx.session_coord,
                    ctx.sid,
                    &ctx.turn_id,
                    Some(target_assistant_id),
                    orig_disposition.as_ref(),
                    MetaReplayStage::Settled {
                        include_pending: false,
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
            match doc_upload {
                RoostUploadOutcome::Confirmed => {}
                RoostUploadOutcome::Terminal { reason }
                | RoostUploadOutcome::WriteBlocked { reason, .. } => {
                    mark_steer_unknown(
                        ctx.session_coord,
                        ctx.sid,
                        &ctx.turn_id,
                        target_assistant_id,
                    );
                    return Ok(SendTurnResult::Unknown {
                        id: ctx.turn_id.clone(),
                        reason: Some(reason),
                    });
                }
                RoostUploadOutcome::OfflineOrTimeout { reason } => {
                    mark_steer_unknown(
                        ctx.session_coord,
                        ctx.sid,
                        &ctx.turn_id,
                        target_assistant_id,
                    );
                    return Ok(SendTurnResult::Unknown {
                        id: ctx.turn_id.clone(),
                        reason: reason.or_else(|| Some("roost_upload_unconfirmed".to_string())),
                    });
                }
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
    match meta_upload {
        RoostUploadOutcome::Confirmed => {}
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            mark_steer_unknown(
                ctx.session_coord,
                ctx.sid,
                &ctx.turn_id,
                target_assistant_id,
            );
            drop(ctx.catalog_coord.flush_after_mutation().await);
            return Ok(SendTurnResult::Unknown {
                id: ctx.turn_id.clone(),
                reason: Some(reason),
            });
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            mark_steer_unknown(
                ctx.session_coord,
                ctx.sid,
                &ctx.turn_id,
                target_assistant_id,
            );
            drop(ctx.catalog_coord.flush_after_mutation().await);
            return Ok(SendTurnResult::Unknown {
                id: ctx.turn_id.clone(),
                reason: reason.or_else(|| Some("roost_upload_unconfirmed".to_string())),
            });
        }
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
