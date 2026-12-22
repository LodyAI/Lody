//! Unified pre-send replay guards, post-sync direct-replay verification, and zero-write local
//! SQLite outbox probes for `sendTurn` (`REQ-WRITE-02`, `REQ-WRITE-08`, `REQ-WRITE-24`, `INV-4`,
//! `INV-6`, `INV-7`).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_mobile_projection::{
    RoostProjectionOptions, SendTurnResult, mq_item_matches_id,
    reconstruct_roost_entries_detailed_with_options,
};
use lody_ports::{PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::{
    ClientRequest, RepoError, RoomKey, RoomKind, RoostIndexKey, RoostQuery, RpcResult, WirePath,
};
use loro_repo_client::{ClientError, Namespace, ReadMode, RoostHandle};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::roost_ops::{
    ROOST_RECOVERY_PULL_TIMEOUT_MS, map_roost_read_error, meta_marks_missing_history,
    pull_room_strict_bounded,
};
use super::roost_upload_confirm::{RoostPendingUploadTracker, confirm_room_upload_bounded};
use super::roost_write::{
    AtomicRoostWriteResult, CLIENT_ONCE_TURNS_TABLE, ROOST_UPLOAD_ACK_TIMEOUT_MS,
    roost_binding_key_b64, session_roost_and_doc_rooms,
};
use super::turns_helpers::publish_send_meta_cas;
use super::{
    best_effort_feature_rpc, load_session_meta_fields_cas, read_session_doc_root, trimmed_str,
};
use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::rooms::{json_from_wire_value, session_doc, session_doc_id, session_roost_id};
use crate::roost_index_client::{
    MC_IDX_BIZ_TABLE, MC_IDX_SUPP_TABLE, McTurnKind, UnconfirmedUploadRecord,
    ensure_client_roost_index_caught_up, load_suppressed_turn_ids, read_reply_turn_ids_for_users,
    read_state_turn_ids_for_primaries, read_turn_entries_batch,
    resolve_authoritative_primary_turn_ids,
};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::session_sync_roost::fetch_roost_turns_batch;

/// Outcome of the unified pre-send replay guard (`inspect_existing_turn_for_send_turn`).
pub(super) enum ExistingSendTurnDecision {
    /// Fresh `turn_id` not yet present in Roost, Loro `history`, or `mq`.
    Proceed,
    /// `turn_id` is already an active `pending`/`seen` Roost primary user turn: replay upload
    /// confirmation + monotonic `:meta` + best-effort `dispatch-turn` without re-sealing.
    ReplayExistingRoostDirect,
    /// `turn_id` is already queued in `:s:<sid>.mq`: keep it on the `mq` path.
    ReplayExistingMqOnly,
    /// Terminal, accepted, or uncertain outcome already resolved.
    Return(SendTurnResult),
}

struct RoostReplayTurnState {
    primary_turn_id: String,
    status: String,
    suppressed_turn_ids: Vec<String>,
}

enum RoostReplayTurnLookup {
    Absent,
    Superseded,
    Active(RoostReplayTurnState),
}

pub(super) fn mark_steer_unknown(
    session_coord: &WorkspaceSessionCoordinator,
    sid: &SessionId,
    turn_id: &str,
    target_assistant_id: &str,
) {
    session_coord.set_steer_receipt(
        sid,
        turn_id.to_string(),
        target_assistant_id.to_string(),
        "unknown",
    );
    session_coord.mark_uncertain_input(sid, turn_id.to_string());
}

async fn inspect_roost_turn_status_for_replay(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    turn_id: &str,
    encrypted: bool,
    local_owner_hex: Option<&str>,
) -> PortResult<RoostReplayTurnLookup> {
    let roost = ns.roost(session_roost_id(ws, sid));
    if let Err(err) = ensure_client_roost_index_caught_up(&roost, encrypted).await {
        return Err(map_roost_read_error(runtime, ws, err).await);
    }
    let suppressed = match load_suppressed_turn_ids(&roost).await {
        Ok(set) => set,
        Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
    };
    let owner_lower = local_owner_hex
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);
    let resolve_opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex: owner_lower,
        suppressed_turn_ids: HashSet::new(),
        authoritative_primary_by_business_id: None,
    };
    let empty_loaded = HashMap::new();
    let biz_set = HashSet::from([turn_id.to_string()]);
    let resolved = match resolve_authoritative_primary_turn_ids(
        &roost,
        &biz_set,
        &empty_loaded,
        &resolve_opts,
    )
    .await
    {
        Ok(r) => r,
        Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
    };
    if resolved.eliminated_business_ids.contains(turn_id) {
        return Ok(RoostReplayTurnLookup::Superseded);
    }
    let Some(primary_turn_id) = resolved.authoritative.get(turn_id).cloned() else {
        return Ok(RoostReplayTurnLookup::Absent);
    };
    let primary_lower = primary_turn_id.to_ascii_lowercase();
    let st_map =
        match read_state_turn_ids_for_primaries(&roost, std::slice::from_ref(&primary_turn_id))
            .await
        {
            Ok(m) => m,
            Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
        };
    let mut suppressed_turn_ids = Vec::new();
    if suppressed.contains(&primary_lower) {
        suppressed_turn_ids.push(primary_lower.clone());
    }
    let mut fetch_ids = vec![primary_lower.clone()];
    let mut seen_fetch = HashSet::from([primary_lower.clone()]);
    for st_id in st_map.get(&primary_turn_id).into_iter().flatten() {
        let lower = st_id.to_ascii_lowercase();
        if suppressed.contains(&lower) && !suppressed_turn_ids.contains(&lower) {
            suppressed_turn_ids.push(lower.clone());
        }
        if seen_fetch.insert(lower.clone()) {
            fetch_ids.push(lower);
        }
    }
    let fetched = match fetch_roost_turns_batch(&roost, fetch_ids, ReadMode::LocalOnly).await {
        Ok(m) => m,
        Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
    };
    let mut user_turns: Vec<_> = fetched.into_values().collect();
    user_turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
    let mut detailed_opts = resolve_opts;
    detailed_opts.authoritative_primary_by_business_id = Some(HashMap::from([(
        turn_id.to_string(),
        primary_lower.clone(),
    )]));
    let (projected, _) =
        reconstruct_roost_entries_detailed_with_options(&user_turns, &detailed_opts);
    let Some(matched) = projected.into_iter().find(|p| {
        p.entry.get("role").and_then(Value::as_str) == Some("user")
            && p.entry.get("id").and_then(Value::as_str) == Some(turn_id)
    }) else {
        return Ok(RoostReplayTurnLookup::Absent);
    };
    let status = matched
        .entry
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("pending")
        .to_string();
    Ok(RoostReplayTurnLookup::Active(RoostReplayTurnState {
        primary_turn_id: primary_lower,
        status,
        suppressed_turn_ids,
    }))
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum MetaReplayStage {
    /// Only explicit terminal / unknown `:meta` markers. Safe before checking history `U1.status`
    /// because real Rust daemon writes coarse `lastHandledUserMsgId` even for canceled/failed turns.
    HardTerminalOrUnknownOnly,
    /// Full `:meta` check including `lastHandledUserMsgId`, `settledActivationUserMsgId`,
    /// `steerTurnStatuses == "processing" | "handled"`, and optional `steerTurnStatuses == "pending"`.
    Settled { include_pending: bool },
}

pub(super) fn classify_meta_for_send_replay_stage(
    meta_fields: &BTreeMap<String, Value>,
    session_coord: &WorkspaceSessionCoordinator,
    sid: &SessionId,
    turn_id: &str,
    active_target: Option<&str>,
    orig_disposition: Option<&String>,
    stage: MetaReplayStage,
) -> Option<SendTurnResult> {
    let terminal_unknown = |reason: &str| {
        session_coord.clear_steer_receipt(sid, turn_id);
        session_coord.clear_uncertain_input(sid, turn_id);
        Some(SendTurnResult::Unknown {
            id: turn_id.to_string(),
            reason: Some(reason.to_string()),
        })
    };
    if meta_fields.get("isArchived").and_then(Value::as_bool) == Some(true) {
        return terminal_unknown("session_archived");
    }
    if trimmed_str(meta_fields.get("lastCanceledTurn")).as_deref() == Some(turn_id) {
        return terminal_unknown("canceled");
    }
    if trimmed_str(meta_fields.get("lastFailedUserMsgId")).as_deref() == Some(turn_id) {
        return terminal_unknown("failed");
    }
    if meta_marks_missing_history(meta_fields, turn_id) {
        return terminal_unknown("missing_history");
    }
    let meta_steer_status = meta_fields
        .get("steerTurnStatuses")
        .and_then(|m| m.get(turn_id))
        .and_then(Value::as_str);
    if let Some(status) = meta_steer_status {
        match status {
            "delivery_unknown" => {
                if let Some(target) = active_target {
                    mark_steer_unknown(session_coord, sid, turn_id, target);
                }
                session_coord.mark_uncertain_input(sid, turn_id.to_string());
                return Some(SendTurnResult::Unknown {
                    id: turn_id.to_string(),
                    reason: Some("steer_outcome_unknown".to_string()),
                });
            }
            "processing" | "handled" | "pending" => {}
            other => return terminal_unknown(other),
        }
    }

    let MetaReplayStage::Settled { include_pending } = stage else {
        return None;
    };

    if matches!(meta_steer_status, Some("processing" | "handled"))
        || trimmed_str(meta_fields.get("processingUserMsgId")).as_deref() == Some(turn_id)
        || trimmed_str(meta_fields.get("lastHandledUserMsgId")).as_deref() == Some(turn_id)
        || trimmed_str(meta_fields.get("settledActivationUserMsgId")).as_deref() == Some(turn_id)
    {
        if let Some(target) = active_target {
            session_coord.set_steer_receipt(
                sid,
                turn_id.to_string(),
                target.to_string(),
                "accepted",
            );
        } else {
            session_coord.clear_steer_receipt(sid, turn_id);
        }
        session_coord.clear_uncertain_input(sid, turn_id);
        return Some(SendTurnResult::Accepted {
            id: turn_id.to_string(),
            rpc_accepted: Some(false),
        });
    }
    if include_pending && meta_steer_status == Some("pending") {
        if let Some(target) = active_target {
            session_coord.set_steer_receipt(
                sid,
                turn_id.to_string(),
                target.to_string(),
                "waiting",
            );
        }
        session_coord.clear_uncertain_input(sid, turn_id);
        return Some(SendTurnResult::Uploaded {
            id: turn_id.to_string(),
            reason: orig_disposition.cloned(),
            awaiting_guide: Some(false),
        });
    }
    None
}

fn meta_has_queue_promotion_entry(meta_fields: &BTreeMap<String, Value>, turn_id: &str) -> bool {
    let Some(ledger) = meta_fields
        .get("queuePromotionLedger")
        .and_then(Value::as_object)
    else {
        return false;
    };
    let op_key = format!("queue:{turn_id}");
    ledger.iter().any(|(key, entry)| {
        key == &op_key || trimmed_str(entry.get("userTurnId")).as_deref() == Some(turn_id)
    })
}

fn meta_marks_queue_consumed(meta_fields: &BTreeMap<String, Value>, turn_id: &str) -> bool {
    let Some(ledger) = meta_fields
        .get("queuePromotionLedger")
        .and_then(Value::as_object)
    else {
        return false;
    };
    let op_key = format!("queue:{turn_id}");
    ledger.iter().any(|(key, entry)| {
        entry.get("state").and_then(Value::as_str) == Some("queue_consumed")
            && (key == &op_key || trimmed_str(entry.get("userTurnId")).as_deref() == Some(turn_id))
    })
}

#[allow(clippy::too_many_arguments)]
async fn pull_and_reload_meta_for_replay(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    turn_id: &str,
    encrypted: bool,
    remote_configured: bool,
    steer_pending_target: Option<&str>,
) -> PortResult<Result<BTreeMap<String, Value>, SendTurnResult>> {
    if remote_configured
        && let Err(err) = Box::pin(pull_room_strict_bounded(
            runtime,
            ns,
            ws,
            sid,
            RoomKey::meta(),
            encrypted,
            ROOST_RECOVERY_PULL_TIMEOUT_MS,
            "send_replay_meta_pull_timeout",
        ))
        .await
    {
        if let Some(target) = steer_pending_target {
            mark_steer_unknown(session_coord, sid, turn_id, target);
        }
        session_coord.mark_uncertain_input(sid, turn_id.to_string());
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(Err(SendTurnResult::Unknown {
            id: turn_id.to_string(),
            reason: Some(err.message),
        }));
    }
    match load_session_meta_fields_cas(runtime, ws, sid).await {
        Ok((_, fresh_meta)) => Ok(Ok(fresh_meta)),
        Err(err) if err.kind == PortErrorKind::NotFound => {
            session_coord.clear_steer_receipt(sid, turn_id);
            session_coord.clear_uncertain_input(sid, turn_id);
            drop(session_coord.refresh_session(sid, false, true).await);
            Ok(Err(SendTurnResult::Unknown {
                id: turn_id.to_string(),
                reason: Some("session_not_found".to_string()),
            }))
        }
        Err(err) => Err(err),
    }
}

/// Post-sync Roost direct-replay gate shared by `replay_existing_roost_direct_turn` and
/// `send_roost_direct_turn` (`if write_res.replayed`).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn evaluate_post_sync_roost_direct_replay(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    turn_id: &str,
    encrypted: bool,
    remote_configured: bool,
    local_owner_hex: Option<&str>,
) -> PortResult<Result<String, SendTurnResult>> {
    let fresh_meta = match pull_and_reload_meta_for_replay(
        runtime,
        ns,
        ws,
        sid,
        session_coord,
        turn_id,
        encrypted,
        remote_configured,
        None,
    )
    .await?
    {
        Ok(meta) => meta,
        Err(early) => return Ok(Err(early)),
    };
    if let Some(early) = classify_meta_for_send_replay_stage(
        &fresh_meta,
        session_coord,
        sid,
        turn_id,
        None,
        None,
        MetaReplayStage::HardTerminalOrUnknownOnly,
    ) {
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(Err(early));
    }

    let fresh = match inspect_roost_turn_status_for_replay(
        runtime,
        ns,
        ws,
        sid,
        turn_id,
        encrypted,
        local_owner_hex,
    )
    .await?
    {
        RoostReplayTurnLookup::Active(state) => state,
        RoostReplayTurnLookup::Superseded => {
            session_coord.clear_steer_receipt(sid, turn_id);
            session_coord.clear_uncertain_input(sid, turn_id);
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(Err(SendTurnResult::Unknown {
                id: turn_id.to_string(),
                reason: Some("superseded".to_string()),
            }));
        }
        RoostReplayTurnLookup::Absent => {
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(Err(SendTurnResult::Unknown {
                id: turn_id.to_string(),
                reason: Some("roost_replay_target_missing".to_string()),
            }));
        }
    };

    if let Some(early) = classify_existing_user_turn_status(
        session_coord,
        sid,
        turn_id,
        None,
        &fresh.status,
        &fresh_meta,
        false,
    ) {
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(Err(early));
    }
    if has_authoritative_roost_assistant_reply_for_ns(
        runtime,
        ns,
        ws,
        sid,
        turn_id,
        encrypted,
        local_owner_hex,
    )
    .await?
    {
        session_coord.clear_steer_receipt(sid, turn_id);
        session_coord.clear_uncertain_input(sid, turn_id);
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(Err(SendTurnResult::Accepted {
            id: turn_id.to_string(),
            rpc_accepted: Some(false),
        }));
    }
    Ok(Ok(fresh.primary_turn_id))
}

fn doc_has_mq_item(doc_root: &Value, turn_id: &str) -> bool {
    doc_root
        .get("mq")
        .and_then(Value::as_array)
        .is_some_and(|mq| {
            mq.iter()
                .enumerate()
                .any(|(i, item)| mq_item_matches_id(item, i, turn_id))
        })
}

fn doc_has_human_input_receipt(doc_root: &Value, turn_id: &str) -> bool {
    doc_root
        .get("humanInputReceipts")
        .and_then(|m| m.get(turn_id))
        .is_some()
}

fn loro_user_turn_status(doc_root: &Value, turn_id: &str) -> Option<String> {
    doc_root
        .get("history")
        .and_then(Value::as_array)
        .and_then(|hist| {
            hist.iter().rev().find(|row| {
                row.get("role").and_then(Value::as_str) == Some("user")
                    && row.get("id").and_then(Value::as_str) == Some(turn_id)
            })
        })
        .map(|row| {
            row.get("status")
                .and_then(Value::as_str)
                .unwrap_or("pending")
                .to_string()
        })
}

fn loro_has_completed_assistant(doc_root: &Value, turn_id: &str) -> bool {
    doc_root
        .get("history")
        .and_then(Value::as_array)
        .is_some_and(|hist| {
            hist.iter().any(|row| {
                row.get("role").and_then(Value::as_str) == Some("assistant")
                    && row.get("userTurnId").and_then(Value::as_str) == Some(turn_id)
                    && (row.get("finished").and_then(Value::as_bool) == Some(true)
                        || row.get("endedAt").is_some_and(Value::is_number))
            })
        })
}

/// Shared status classification for an existing user turn (Roost or Loro). Returns `None` ONLY
/// when `status ∈ {"pending", "seen"}` and neither `:meta` nor `has_assistant_reply` has settled it.
fn classify_existing_user_turn_status(
    session_coord: &WorkspaceSessionCoordinator,
    sid: &SessionId,
    turn_id: &str,
    active_target: Option<&str>,
    status: &str,
    live_meta: &BTreeMap<String, Value>,
    has_assistant_reply: bool,
) -> Option<SendTurnResult> {
    let accept_existing = || {
        if let Some(target) = active_target {
            session_coord.set_steer_receipt(
                sid,
                turn_id.to_string(),
                target.to_string(),
                "accepted",
            );
        } else {
            session_coord.clear_steer_receipt(sid, turn_id);
        }
        session_coord.clear_uncertain_input(sid, turn_id);
        SendTurnResult::Accepted {
            id: turn_id.to_string(),
            rpc_accepted: Some(false),
        }
    };
    match status {
        "canceled" | "cancelled" | "failed" => {
            session_coord.clear_steer_receipt(sid, turn_id);
            session_coord.clear_uncertain_input(sid, turn_id);
            Some(SendTurnResult::Unknown {
                id: turn_id.to_string(),
                reason: Some(status.to_string()),
            })
        }
        "delivery_unknown" => {
            if let Some(target) = active_target {
                mark_steer_unknown(session_coord, sid, turn_id, target);
            }
            session_coord.mark_uncertain_input(sid, turn_id.to_string());
            Some(SendTurnResult::Unknown {
                id: turn_id.to_string(),
                reason: Some("steer_outcome_unknown".to_string()),
            })
        }
        "processing" | "handled" => Some(accept_existing()),
        "pending_apply" => {
            if let Some(early) = classify_meta_for_send_replay_stage(
                live_meta,
                session_coord,
                sid,
                turn_id,
                active_target,
                None,
                MetaReplayStage::Settled {
                    include_pending: true,
                },
            ) {
                return Some(early);
            }
            if has_assistant_reply {
                return Some(accept_existing());
            }
            if let Some(target) = active_target {
                mark_steer_unknown(session_coord, sid, turn_id, target);
            }
            session_coord.mark_uncertain_input(sid, turn_id.to_string());
            Some(SendTurnResult::Unknown {
                id: turn_id.to_string(),
                reason: Some("steer_outcome_unknown".to_string()),
            })
        }
        "pending" | "seen" => {
            if let Some(early) = classify_meta_for_send_replay_stage(
                live_meta,
                session_coord,
                sid,
                turn_id,
                active_target,
                None,
                MetaReplayStage::Settled {
                    include_pending: false,
                },
            ) {
                return Some(early);
            }
            if has_assistant_reply {
                return Some(accept_existing());
            }
            None
        }
        other => {
            session_coord.mark_uncertain_input(sid, turn_id.to_string());
            Some(SendTurnResult::Unknown {
                id: turn_id.to_string(),
                reason: Some(other.to_string()),
            })
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn replay_existing_loro_direct_turn(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    catalog_coord: &Arc<WorkspaceCatalogCoordinator>,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    turn_id: &str,
    target_machine_id: &str,
    user_id: &str,
    now_ms: u64,
    iso: &str,
    input_config: &Value,
    remote_configured: bool,
) -> PortResult<SendTurnResult> {
    session_coord.mark_uncertain_input(sid, turn_id.to_string());
    Box::pin(publish_send_meta_cas(
        runtime, ws, ns, sid, turn_id, now_ms, true,
    ))
    .await?;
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
    if let Some(reason) = meta_upload.failure_reason(None) {
        drop(catalog_coord.flush_after_mutation().await);
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(SendTurnResult::Unknown {
            id: turn_id.to_string(),
            reason,
        });
    }
    session_coord.clear_steer_receipt(sid, turn_id);
    session_coord.clear_uncertain_input(sid, turn_id);
    let mut rpc_accepted = None;
    if !target_machine_id.is_empty()
        && let Ok(reply) = best_effort_feature_rpc(
            runtime,
            ws,
            target_machine_id,
            "session/dispatch-turn",
            json!({
                "sessionId": sid.0,
                "userTurnId": turn_id,
                "userId": user_id,
                "timestamp": iso,
                "inputConfig": input_config,
            }),
        )
        .await
    {
        let accepted = reply.get("accepted").and_then(Value::as_bool) == Some(true);
        if accepted {
            session_coord.mark_rpc_delivered(sid, turn_id.to_string());
        }
        rpc_accepted = Some(accepted);
    }
    catalog_coord.flush_after_mutation().await?;
    drop(session_coord.refresh_session(sid, false, true).await);
    Ok(SendTurnResult::Accepted {
        id: turn_id.to_string(),
        rpc_accepted,
    })
}

/// Unified pre-send replay guard shared symmetrically across Roost and Loro (`INV-6`, `INV-7`).
#[allow(clippy::too_many_arguments)]
pub(super) async fn inspect_existing_turn_for_send_turn(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    catalog_coord: &Arc<WorkspaceCatalogCoordinator>,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    meta_fields: &BTreeMap<String, Value>,
    session_root: &Value,
    is_roost: bool,
    encrypted: bool,
    local_owner_hex: Option<&str>,
    turn_id: &str,
    active_target: Option<&str>,
    target_machine_id: &str,
    user_id: &str,
    now_ms: u64,
    iso: &str,
    input_config: &Value,
) -> PortResult<ExistingSendTurnDecision> {
    let mut live_meta = meta_fields.clone();
    let mut live_doc = session_root.clone();
    let mut in_mq = doc_has_mq_item(&live_doc, turn_id);
    let pre_sync_in_mq = in_mq;
    let has_replay_signal = in_mq
        || doc_has_human_input_receipt(&live_doc, turn_id)
        || session_coord.is_uncertain_input(sid, turn_id)
        || meta_has_queue_promotion_entry(&live_meta, turn_id);
    let remote_configured = session_coord.is_remote_configured();

    // 1. Pre-sync lookup for existing user turn status.
    let mut existing_status: Option<String>;
    let mut pre_sync_suppressed: Option<String> = None;
    if is_roost {
        match inspect_roost_turn_status_for_replay(
            runtime,
            ns,
            ws,
            sid,
            turn_id,
            encrypted,
            local_owner_hex,
        )
        .await?
        {
            RoostReplayTurnLookup::Superseded => {
                session_coord.clear_steer_receipt(sid, turn_id);
                session_coord.clear_uncertain_input(sid, turn_id);
                drop(session_coord.refresh_session(sid, false, true).await);
                return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Unknown {
                    id: turn_id.to_string(),
                    reason: Some("superseded".to_string()),
                }));
            }
            RoostReplayTurnLookup::Active(state) => {
                pre_sync_suppressed = state.suppressed_turn_ids.first().cloned();
                existing_status = Some(state.status);
            }
            RoostReplayTurnLookup::Absent => existing_status = None,
        }
    } else {
        existing_status = loro_user_turn_status(&live_doc, turn_id);
    }
    let pre_sync_had_user = existing_status.is_some();

    // 2. When any local replay signal exists, confirm upload & re-read `:meta`, `:s:<sid>`, and
    //    (for Roost) `{ws}:sh:{sid}` before evaluating settled/removed/terminal outcomes.
    if pre_sync_had_user || has_replay_signal {
        let steer_pending_target = (existing_status.as_deref() == Some("pending_apply"))
            .then_some(active_target)
            .flatten();
        let upload = if is_roost {
            let tracker_kind = match (
                pre_sync_suppressed.is_some(),
                existing_status.as_deref() == Some("pending_apply"),
            ) {
                (true, true) => "guide_turn",
                (true, false) => "user_turn",
                (false, _) => "replay_drain",
            };
            let marker = AtomicRoostWriteResult {
                turn_id_hex: pre_sync_suppressed,
                sealed_hash: None,
                replayed: true,
            };
            let tracker = RoostPendingUploadTracker::begin(
                runtime,
                ns,
                ws,
                sid,
                session_coord,
                &marker,
                tracker_kind,
                turn_id,
                now_ms,
                remote_configured,
            )
            .await?;
            let rooms = session_roost_and_doc_rooms(ws, sid);
            let outcome = confirm_room_upload_bounded(
                runtime,
                ns,
                ws,
                sid,
                &rooms,
                remote_configured,
                ROOST_UPLOAD_ACK_TIMEOUT_MS,
            )
            .await;
            tracker.finish(runtime, ws, &outcome).await?;
            outcome
        } else {
            let doc_room = RoomKey::doc(session_doc_id(sid));
            confirm_room_upload_bounded(
                runtime,
                ns,
                ws,
                sid,
                std::slice::from_ref(&doc_room),
                remote_configured,
                ROOST_UPLOAD_ACK_TIMEOUT_MS,
            )
            .await
        };
        if let Some(reason) = upload.failure_reason(Some("roost_upload_unconfirmed")) {
            if let Some(target) = steer_pending_target {
                mark_steer_unknown(session_coord, sid, turn_id, target);
            }
            session_coord.mark_uncertain_input(sid, turn_id.to_string());
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Unknown {
                id: turn_id.to_string(),
                reason,
            }));
        }

        live_meta = match pull_and_reload_meta_for_replay(
            runtime,
            ns,
            ws,
            sid,
            session_coord,
            turn_id,
            encrypted,
            remote_configured,
            steer_pending_target,
        )
        .await?
        {
            Ok(fresh_meta) => fresh_meta,
            Err(early) => return Ok(ExistingSendTurnDecision::Return(early)),
        };
        let doc = session_doc(ns, sid);
        live_doc = match read_session_doc_root(&doc, ReadMode::LocalOnly).await {
            Ok((_, root)) => {
                session_coord.set_doc_value_and_flush(sid, root.clone());
                root
            }
            Err(err) if err.kind == PortErrorKind::NotFound => Value::Null,
            Err(err) => return Err(err),
        };
        in_mq = doc_has_mq_item(&live_doc, turn_id);
        existing_status = if is_roost {
            match inspect_roost_turn_status_for_replay(
                runtime,
                ns,
                ws,
                sid,
                turn_id,
                encrypted,
                local_owner_hex,
            )
            .await?
            {
                RoostReplayTurnLookup::Superseded => {
                    session_coord.clear_steer_receipt(sid, turn_id);
                    session_coord.clear_uncertain_input(sid, turn_id);
                    drop(session_coord.refresh_session(sid, false, true).await);
                    return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Unknown {
                        id: turn_id.to_string(),
                        reason: Some("superseded".to_string()),
                    }));
                }
                RoostReplayTurnLookup::Active(state) => Some(state.status),
                RoostReplayTurnLookup::Absent => None,
            }
        } else {
            loro_user_turn_status(&live_doc, turn_id)
        };
    }

    // 3. Hard `:meta` terminal markers before checking user status.
    if let Some(early) = classify_meta_for_send_replay_stage(
        &live_meta,
        session_coord,
        sid,
        turn_id,
        active_target,
        None,
        MetaReplayStage::HardTerminalOrUnknownOnly,
    ) {
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(ExistingSendTurnDecision::Return(early));
    }

    let has_assistant_reply = if is_roost {
        has_authoritative_roost_assistant_reply_for_ns(
            runtime,
            ns,
            ws,
            sid,
            turn_id,
            encrypted,
            local_owner_hex,
        )
        .await?
    } else {
        loro_has_completed_assistant(&live_doc, turn_id)
    };

    // 4. Existing user turn in history / Roost.
    if let Some(status) = existing_status {
        if let Some(early) = classify_existing_user_turn_status(
            session_coord,
            sid,
            turn_id,
            active_target,
            &status,
            &live_meta,
            has_assistant_reply,
        ) {
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(ExistingSendTurnDecision::Return(early));
        }
        if is_roost {
            return Ok(ExistingSendTurnDecision::ReplayExistingRoostDirect);
        }
        let replayed = replay_existing_loro_direct_turn(
            runtime,
            ws,
            ns,
            sid,
            catalog_coord,
            session_coord,
            turn_id,
            target_machine_id,
            user_id,
            now_ms,
            iso,
            input_config,
            remote_configured,
        )
        .await?;
        return Ok(ExistingSendTurnDecision::Return(replayed));
    }

    // 5. No user row in history / Roost: check settled `:meta`, assistant reply, `mq`, and
    //    non-resurrection guards.
    if let Some(early) = classify_meta_for_send_replay_stage(
        &live_meta,
        session_coord,
        sid,
        turn_id,
        active_target,
        None,
        MetaReplayStage::Settled {
            include_pending: true,
        },
    ) {
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(ExistingSendTurnDecision::Return(early));
    }
    if has_assistant_reply {
        session_coord.clear_steer_receipt(sid, turn_id);
        session_coord.clear_uncertain_input(sid, turn_id);
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Accepted {
            id: turn_id.to_string(),
            rpc_accepted: Some(false),
        }));
    }
    if meta_marks_queue_consumed(&live_meta, turn_id) {
        session_coord.clear_steer_receipt(sid, turn_id);
        session_coord.clear_uncertain_input(sid, turn_id);
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Unknown {
            id: turn_id.to_string(),
            reason: Some("queue_consumed".to_string()),
        }));
    }
    if in_mq {
        return Ok(ExistingSendTurnDecision::ReplayExistingMqOnly);
    }
    if pre_sync_had_user || pre_sync_in_mq || doc_has_human_input_receipt(&live_doc, turn_id) {
        let reason = if pre_sync_had_user {
            if is_roost {
                "roost_replay_target_missing"
            } else {
                "turn_removed"
            }
        } else {
            "queue_item_removed"
        };
        session_coord.clear_steer_receipt(sid, turn_id);
        session_coord.clear_uncertain_input(sid, turn_id);
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Unknown {
            id: turn_id.to_string(),
            reason: Some(reason.to_string()),
        }));
    }
    Ok(ExistingSendTurnDecision::Proceed)
}

async fn has_authoritative_roost_assistant_reply_for_ns(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    user_turn_id: &str,
    encrypted: bool,
    local_owner_hex: Option<&str>,
) -> PortResult<bool> {
    let roost = ns.roost(session_roost_id(ws, sid));
    let suppressed = match load_suppressed_turn_ids(&roost).await {
        Ok(set) => set,
        Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
    };
    let owner_lower = local_owner_hex
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    has_authoritative_roost_assistant_reply(
        runtime,
        ws,
        &roost,
        user_turn_id,
        encrypted,
        &owner_lower,
        &suppressed,
    )
    .await
}

pub(super) async fn has_authoritative_roost_assistant_reply(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    roost: &RoostHandle,
    user_turn_id: &str,
    encrypted: bool,
    owner_hex_lower: &str,
    suppressed: &HashSet<String>,
) -> PortResult<bool> {
    let reply_map = match read_reply_turn_ids_for_users(roost, &[user_turn_id.to_string()]).await {
        Ok(m) => m,
        Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
    };
    let candidate_ids: Vec<String> = reply_map
        .get(user_turn_id)
        .into_iter()
        .flatten()
        .map(|s| s.to_ascii_lowercase())
        .filter(|tid| !suppressed.contains(tid))
        .collect();
    if candidate_ids.is_empty() {
        return Ok(false);
    }
    let reply_entries = match read_turn_entries_batch(roost, &candidate_ids).await {
        Ok(m) => m,
        Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
    };
    let mut reply_candidates: Vec<(String, Option<String>)> = Vec::new();
    let mut reply_biz_set: HashSet<String> = HashSet::new();
    for tid in candidate_ids {
        if let Some(info) = reply_entries.get(&tid)
            && info.kind == McTurnKind::Primary
            && !info.superseded
            && info.role.as_deref() == Some("assistant")
            && info.user_turn_id.as_deref() == Some(user_turn_id)
        {
            if let Some(ref biz) = info.business_id {
                reply_biz_set.insert(biz.clone());
            }
            reply_candidates.push((tid, info.business_id.clone()));
        }
    }
    if reply_candidates.is_empty() {
        return Ok(false);
    }
    let reply_opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex: Some(owner_hex_lower.to_string()),
        suppressed_turn_ids: suppressed.clone(),
        authoritative_primary_by_business_id: None,
    };
    let empty_loaded = HashMap::new();
    let resolved = match resolve_authoritative_primary_turn_ids(
        roost,
        &reply_biz_set,
        &empty_loaded,
        &reply_opts,
    )
    .await
    {
        Ok(r) => r,
        Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
    };
    Ok(reply_candidates.into_iter().any(|(tid, biz_opt)| {
        if resolved.superseded_turn_ids.contains(&tid) {
            return false;
        }
        match biz_opt {
            Some(ref biz) => {
                !resolved.eliminated_business_ids.contains(biz)
                    && resolved
                        .authoritative
                        .get(biz)
                        .is_some_and(|auth| auth.eq_ignore_ascii_case(&tid))
            }
            None => true,
        }
    }))
}

fn roost_index_read_has_any_value(json_val: &Value) -> bool {
    let root = json_val.get("data").unwrap_or(json_val);
    let Some(arr) = root
        .get("values_b64")
        .or_else(|| root.get("values"))
        .and_then(Value::as_array)
    else {
        return false;
    };
    arr.iter().any(|item| {
        item.as_str().is_some_and(|s| !s.is_empty())
            || item
                .get("value_b64")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
    })
}

fn roost_supp_scan_matches_turn(json_val: &Value, tid: &str) -> bool {
    let root = json_val.get("data").unwrap_or(json_val);
    let Some(rows) = root.get("rows").and_then(Value::as_array) else {
        return false;
    };
    rows.iter().any(|row| {
        row.get("value_b64")
            .and_then(Value::as_str)
            .and_then(|b64| STANDARD.decode(b64).ok())
            .and_then(|bytes| serde_json::from_slice::<UnconfirmedUploadRecord>(&bytes).ok())
            .is_some_and(|rec| rec.business_id.as_deref() == Some(tid))
    })
}

/// Custody-first, zero-write local SQLite outbox probe (`INV-4`, `INV-7`, `REQ-WRITE-08`,
/// `REQ-WRITE-24`).
///
/// Single entry point for pre-gate, preflight, and quota rejection paths:
/// 1. Evaluates `resolve_e2ee_custody_state` FIRST — any `purge_cache: true` state (`Revoked`,
///    `PendingWipe`, `Wiped`, `Locked`, `AwaitingApproval`, `LocalDataIncompatible`, `Unknown`,
///    `CorruptCustody`) immediately returns `false` without touching memory caches or SQLite.
/// 2. Requires `runtime.is_workspace_attached_for_local_probe(ws)` (`!read_only_offline` and
///    namespace already attached in `runtime`) — never cold-opens unattached/evicted/offline
///    namespaces, preventing SQLite DB file creation, post-wipe resurrection, or
///    `RepoEngine::namespace_inner(wake=true)` background pushes.
/// 3. Uses `RepoClient::raw_call(DocRead | RoostRead)` on the already-attached namespace (zero
///    `CreateRoom`, zero index mutations, `:meta`-independent) and fails safe (`true`) if an
///    unreadable `RepoError::AtRest` error is ever surfaced.
pub(super) async fn is_turn_already_sealed_locally(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
    session_coord: Option<&WorkspaceSessionCoordinator>,
    turn_id: Option<&str>,
) -> bool {
    let Some(tid) = turn_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };

    let custody =
        super::roost_access::resolve_e2ee_custody_state(runtime.e2ee_engine().as_ref(), ws).await;
    let custody_allows_probe = matches!(
        custody,
        super::roost_access::CustodyVerdict::Plaintext
            | super::roost_access::CustodyVerdict::Active(_)
            | super::roost_access::CustodyVerdict::Terminal {
                purge_cache: false,
                ..
            }
    );
    if !custody_allows_probe || !runtime.is_workspace_attached_for_local_probe(ws) {
        return false;
    }

    let coord_owned = if session_coord.is_none() {
        runtime.get_s2_workspace(ws)
    } else {
        None
    };
    let effective_coord = session_coord.or(coord_owned.as_deref());
    if effective_coord.is_some_and(|coord| coord.is_uncertain_input(sid, tid)) {
        return true;
    }

    // 1. Probe `:s:<sid>` via zero-room-create `DocRead` (`mq`, `history`, `humanInputReceipts`).
    match runtime
        .repo_client()
        .raw_call(ClientRequest::DocRead {
            namespace: ws.0.clone(),
            room: RoomKey::doc(session_doc_id(sid)),
            path: WirePath(Vec::new()),
        })
        .await
    {
        Ok(RpcResult::DocSnapshot { value, .. }) => {
            if let Ok(root) = json_from_wire_value(value) {
                let in_history =
                    root.get("history")
                        .and_then(Value::as_array)
                        .is_some_and(|hist| {
                            hist.iter().any(|row| {
                                row.get("role").and_then(Value::as_str) == Some("user")
                                    && row.get("id").and_then(Value::as_str) == Some(tid)
                            })
                        });
                if doc_has_mq_item(&root, tid)
                    || in_history
                    || doc_has_human_input_receipt(&root, tid)
                {
                    return true;
                }
            }
        }
        Err(ClientError::Rpc(RepoError::AtRest { .. })) => return true,
        Err(_) | Ok(_) => {}
    }

    // 2. Probe `{ws}:sh:{sid}` via zero-room-create `RoostRead` (`CLIENT_ONCE_TURNS_TABLE` written
    //    atomically on seal, `MC_IDX_BIZ_TABLE` for indexed turns, and `MC_IDX_SUPP_TABLE`).
    let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid));
    let once_key = roost_binding_key_b64("message", tid, "primary");
    let biz_sha_b64 = STANDARD.encode(Sha256::digest(tid.as_bytes()));
    let index_read = runtime
        .repo_client()
        .raw_call(ClientRequest::RoostRead {
            namespace: ws.0.clone(),
            room: roost_room.clone(),
            query: RoostQuery::IndexRead {
                keys: vec![
                    RoostIndexKey {
                        table: CLIENT_ONCE_TURNS_TABLE.to_string(),
                        key_b64: once_key,
                    },
                    RoostIndexKey {
                        table: MC_IDX_BIZ_TABLE.to_string(),
                        key_b64: biz_sha_b64,
                    },
                ],
            },
        })
        .await;
    match index_read {
        Ok(RpcResult::DocSnapshot { value, .. }) => {
            if let Ok(json_val) = json_from_wire_value(value)
                && roost_index_read_has_any_value(&json_val)
            {
                return true;
            }
        }
        Err(ClientError::Rpc(RepoError::AtRest { .. })) => return true,
        Err(_) | Ok(_) => return false,
    }

    match runtime
        .repo_client()
        .raw_call(ClientRequest::RoostRead {
            namespace: ws.0.clone(),
            room: roost_room,
            query: RoostQuery::IndexScan {
                table: MC_IDX_SUPP_TABLE.to_string(),
                start_b64: Some(STANDARD.encode(b"supp:")),
                end_b64: Some(STANDARD.encode(b"supp;")),
                reverse: false,
                limit: 500,
            },
        })
        .await
    {
        Ok(RpcResult::DocSnapshot { value, .. }) => json_from_wire_value(value)
            .is_ok_and(|json_val| roost_supp_scan_matches_turn(&json_val, tid)),
        Err(ClientError::Rpc(RepoError::AtRest { .. })) => true,
        Err(_) | Ok(_) => false,
    }
}

/// Maps a pre-write transient/remote-sync failure in `handle_send_turn` to `Unknown` when
/// `caller_id` is already locally sealed in SQLite outbox, or `NotSent` for unwritten turns.
#[allow(clippy::too_many_arguments)]
pub(super) async fn send_turn_preflight_failure_result(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
    session_coord: &WorkspaceSessionCoordinator,
    caller_id: Option<&str>,
    not_sent_id: Option<String>,
    reason: String,
) -> SendTurnResult {
    if let Some(tid) = caller_id.map(str::trim).filter(|s| !s.is_empty())
        && is_turn_already_sealed_locally(runtime, ws, sid, Some(session_coord), Some(tid)).await
    {
        return SendTurnResult::Unknown {
            id: tid.to_string(),
            reason: Some(reason),
        };
    }
    SendTurnResult::NotSent {
        reason,
        id: not_sent_id,
    }
}

/// Maps a workspace-level `pregate_workspace_write` failure in `handle_send_turn`:
/// - Unattached, offline, revoked/locked (`purge_cache: true`), or unwritten turns return
///   `NotSent` with ZERO SQLite opens, ZERO network I/O, and ZERO writer-seed creation
///   (`REQ-GATE-10`, `REQ-WRITE-24`, `INV-7`).
/// - Already-sealed local turns on an attached online workspace with non-purge custody return
///   `Unknown` (`INV-4`).
pub(super) async fn send_turn_pregate_failure_result(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
    caller_id: Option<&str>,
    reason: String,
) -> SendTurnResult {
    if let Some(tid) = caller_id.map(str::trim).filter(|s| !s.is_empty())
        && is_turn_already_sealed_locally(runtime, ws, sid, None, Some(tid)).await
    {
        return SendTurnResult::Unknown {
            id: tid.to_string(),
            reason: Some(reason),
        };
    }
    SendTurnResult::NotSent {
        reason,
        id: caller_id.map(ToOwned::to_owned),
    }
}
