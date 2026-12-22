//! Unified pre-send replay guard, Roost primary/state/supersession inspection, and `:meta`
//! terminal/settled precedence shared across `sendTurn`, `replay_existing_roost_direct_turn`,
//! and Guide Branch `(c2)` promotion (`REQ-WRITE-02`, `REQ-WRITE-03`, `REQ-WRITE-08`, `INV-6`, `INV-7`).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use lody_mobile_projection::{
    RoostProjectionOptions, SendTurnResult, mq_item_matches_id,
    reconstruct_roost_entries_detailed_with_options,
};
use lody_ports::{PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::RoomKey;
use loro_repo_client::{Namespace, ReadMode, RoostHandle};
use serde_json::{Value, json};

use super::roost_ops::{
    ROOST_RECOVERY_PULL_TIMEOUT_MS, map_roost_read_error, meta_marks_missing_history,
    pull_room_strict_bounded,
};
use super::roost_upload_confirm::{
    RoostPendingUploadTracker, RoostUploadOutcome, confirm_room_upload_bounded,
};
use super::roost_write::{
    AtomicRoostWriteResult, ROOST_UPLOAD_ACK_TIMEOUT_MS, session_roost_and_doc_rooms,
};
use super::turns_helpers::publish_send_meta_cas;
use super::{
    best_effort_feature_rpc, load_session_meta_fields_cas, read_session_doc_root, trimmed_str,
};
use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::rooms::{session_doc, session_doc_id, session_roost_id};
use crate::roost_index_client::{
    McTurnKind, ensure_client_roost_index_caught_up, load_suppressed_turn_ids,
    read_reply_turn_ids_for_users, read_state_turn_ids_for_primaries, read_turn_entries_batch,
    resolve_authoritative_primary_turn_ids,
};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::session_sync_roost::fetch_roost_turns_batch;

/// Pre-send replay decision for an incoming `sendTurn(id = turn_id)` across BOTH Roost and Loro
/// (`REQ-WRITE-02`, `REQ-WRITE-03`, `REQ-WRITE-08`, `INV-6`).
pub(super) enum ExistingSendTurnDecision {
    /// No pre-existing turn blocks normal routing (Guide / Direct / Queued).
    Proceed,
    /// Existing turn already resolved, terminal, superseded, or unconfirmed — return
    /// immediately without re-executing, duplicating into `mq`, or unblocking daemon admission.
    Return(SendTurnResult),
    /// Existing normal Roost `pending`/`seen` turn — replay upload confirm, post-sync Roost/`:meta`
    /// verification, monotonic `:meta`, and best-effort `dispatch-turn` WITHOUT re-sealing via
    /// owner-scoped `CreateOnce` (prevents cross-device / post-logout writer-seed primary duplication).
    ReplayExistingRoostDirect,
    /// Existing item already in `:s:<sid>` `mq` — replay through idempotent `mq` upload confirm
    /// (never also write a duplicate `pending_apply` or Roost `primary` turn).
    ReplayExistingMqOnly,
}

/// Effective status of an existing Roost primary user turn (including locally suppressed primary
/// or `state:` turns in `lody_mc_supp_v1`) inspected during replay defense.
struct RoostReplayTurnState {
    primary_turn_id: String,
    status: String,
    suppressed_turn_ids: Vec<String>,
}

/// Result of inspecting `{ws}:sh:{sid}` for a prior primary user turn with business id `turn_id`.
enum RoostReplayTurnLookup {
    /// No primary user turn exists for `turn_id`.
    Absent,
    /// An active (unsuperseded) primary user turn exists (possibly still suppressed in `lody_mc_supp_v1`).
    Active(RoostReplayTurnState),
    /// Every primary turn for `turn_id` was eliminated by a sealed `supersession` turn.
    Superseded,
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
}

/// Inspects whether `turn_id` already has a primary user turn in `{ws}:sh:{sid}` (including
/// locally suppressed `lody_mc_supp_v1` turns from prior 403/503 attempts and superseded turns)
/// and returns its authoritative lookup outcome.
#[allow(clippy::too_many_arguments)]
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
    // Resolve with empty `suppressed_turn_ids` so locally sealed unconfirmed `pending_apply`
    // and `pending` turns are ALWAYS visible to replay guards.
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
    /// Only explicit terminal / unknown `:meta` markers (`isArchived`, `lastCanceledTurn`,
    /// `lastFailedUserMsgId`, `missing_history`, and `steerTurnStatuses` in `delivery_unknown`
    /// or terminal != `pending`/`processing`/`handled`). Safe before checking history `U1.status`
    /// because coarse `lastHandledUserMsgId` is written by the real Rust daemon even for
    /// canceled/failed turns (`settlement.rs:208-215`, `session_history_sink.rs:764-767`).
    HardTerminalOrUnknownOnly,
    /// Full `:meta` check including `lastHandledUserMsgId`, `settledActivationUserMsgId`,
    /// `steerTurnStatuses == "processing" | "handled"`, and (when `include_pending == true`)
    /// `steerTurnStatuses == "pending"`. Evaluated ONLY after ruling out terminal/unknown
    /// `U1.status` in authoritative history.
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
    if meta_fields.get("isArchived").and_then(Value::as_bool) == Some(true) {
        session_coord.clear_steer_receipt(sid, turn_id);
        session_coord.clear_uncertain_input(sid, turn_id);
        return Some(SendTurnResult::Unknown {
            id: turn_id.to_string(),
            reason: Some("session_archived".to_string()),
        });
    }
    if trimmed_str(meta_fields.get("lastCanceledTurn")).as_deref() == Some(turn_id) {
        session_coord.clear_steer_receipt(sid, turn_id);
        session_coord.clear_uncertain_input(sid, turn_id);
        return Some(SendTurnResult::Unknown {
            id: turn_id.to_string(),
            reason: Some("canceled".to_string()),
        });
    }
    if trimmed_str(meta_fields.get("lastFailedUserMsgId")).as_deref() == Some(turn_id) {
        session_coord.clear_steer_receipt(sid, turn_id);
        session_coord.clear_uncertain_input(sid, turn_id);
        return Some(SendTurnResult::Unknown {
            id: turn_id.to_string(),
            reason: Some("failed".to_string()),
        });
    }
    if meta_marks_missing_history(meta_fields, turn_id) {
        session_coord.clear_steer_receipt(sid, turn_id);
        session_coord.clear_uncertain_input(sid, turn_id);
        return Some(SendTurnResult::Unknown {
            id: turn_id.to_string(),
            reason: Some("missing_history".to_string()),
        });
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
            other => {
                session_coord.clear_steer_receipt(sid, turn_id);
                session_coord.clear_uncertain_input(sid, turn_id);
                return Some(SendTurnResult::Unknown {
                    id: turn_id.to_string(),
                    reason: Some(other.to_string()),
                });
            }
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
///
/// Pulls `:meta` (when `remote_configured`), reloads `:meta` strictly, re-inspects `{ws}:sh:{sid}`,
/// and enforces `HardTerminalOrUnknownOnly` -> explicit Roost `U1.status` -> `Settled` ->
/// `has_authoritative_roost_assistant_reply` BEFORE allowing `:meta.latestUserMsgId` mutation or
/// `session/dispatch-turn`. Returns `Ok(Ok(fresh_primary_turn_id))` only when `U1` is still an
/// active, un-replied, un-settled `"pending" | "seen"` turn on a live unarchived session.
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

    match fresh.status.as_str() {
        "pending" | "seen" => {}
        "processing" | "handled" => {
            session_coord.clear_steer_receipt(sid, turn_id);
            session_coord.clear_uncertain_input(sid, turn_id);
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(Err(SendTurnResult::Accepted {
                id: turn_id.to_string(),
                rpc_accepted: Some(false),
            }));
        }
        "pending_apply" | "delivery_unknown" => {
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(Err(SendTurnResult::Unknown {
                id: turn_id.to_string(),
                reason: Some("steer_outcome_unknown".to_string()),
            }));
        }
        "canceled" | "cancelled" | "failed" => {
            session_coord.clear_steer_receipt(sid, turn_id);
            session_coord.clear_uncertain_input(sid, turn_id);
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(Err(SendTurnResult::Unknown {
                id: turn_id.to_string(),
                reason: Some(fresh.status),
            }));
        }
        other => {
            session_coord.mark_uncertain_input(sid, turn_id.to_string());
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(Err(SendTurnResult::Unknown {
                id: turn_id.to_string(),
                reason: Some(other.to_string()),
            }));
        }
    }

    if let Some(early) = classify_meta_for_send_replay_stage(
        &fresh_meta,
        session_coord,
        sid,
        turn_id,
        None,
        None,
        MetaReplayStage::Settled {
            include_pending: false,
        },
    ) {
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(Err(early));
    }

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
    if has_authoritative_roost_assistant_reply(
        runtime,
        ws,
        &roost,
        turn_id,
        encrypted,
        &owner_lower,
        &suppressed,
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

/// Unified pre-send replay guard (`REQ-WRITE-02`, `REQ-WRITE-03`, `REQ-WRITE-08`, `INV-6`, `INV-7`).
///
/// Enforces:
/// - Unconditional `confirm_room_upload_bounded(..., remote_configured)` for suppressed Roost turns
///   and existing `:s:<sid>` turns so `Degraded`/`Offline`/`Stopped`/`ReceiveHalted` fail closed;
/// - Post-sync refresh of Roost index, `:s:<sid>` doc, and `:meta` so pulled daemon promotions,
///   deletions, cancellations, or assistant replies are NEVER masked by stale pre-sync snapshots;
/// - Explicit user-row outcomes (`canceled`/`cancelled`/`failed`/`delivery_unknown`) ALWAYS beat
///   coarse `:meta.lastHandledUserMsgId` and finalized assistant `A1` rows (`settlement.rs:208-215`).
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
    // Durable replay signals that survive cross-stream SSE ordering races (e.g. `:s:<sid>`
    // deleting `mq[0]` arriving milliseconds before `{ws}:sh:{sid}` or `:meta` delivers the
    // daemon's promoted primary or `queuePromotionLedger` receipt). Always `false` for fresh UUIDs.
    let has_replay_signal = in_mq
        || doc_has_human_input_receipt(&live_doc, turn_id)
        || session_coord.is_uncertain_input(sid, turn_id)
        || meta_has_queue_promotion_entry(&live_meta, turn_id);
    let remote_configured = session_coord.is_remote_configured();

    if is_roost {
        let mut roost_existing = match inspect_roost_turn_status_for_replay(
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
            RoostReplayTurnLookup::Active(existing) => Some(existing),
            RoostReplayTurnLookup::Absent => None,
        };

        let pre_sync_had_roost = roost_existing.is_some();

        // Confirm any existing Roost primary/`state:` turn (suppressed OR unsuppressed, matching
        // Loro `pre_sync_existing_status.is_some() || has_replay_signal` symmetry under `INV-6`)
        // or replay-signaled `mq`/receipt item BEFORE consulting `:meta` short-circuits, passing
        // the workspace's true `remote_configured` (`INV-7`), and ALWAYS wrapping `[roost, doc]`
        // sync in `RoostPendingUploadTracker` so any FIFO-drained prior suppressed turn in
        // `lody_mc_supp_v1` is cleared on `Confirmed` (`REQ-WRITE-14`).
        let mut synced_rooms = false;
        let mut pre_sync_pending_apply_target: Option<&str> = None;
        if roost_existing.is_some() || has_replay_signal {
            let (replay_turn_id_hex, tracker_kind) = match roost_existing.as_ref() {
                Some(existing) if !existing.suppressed_turn_ids.is_empty() => {
                    if existing.status == "pending_apply" {
                        pre_sync_pending_apply_target = active_target;
                    }
                    let kind = if existing.status == "pending_apply" {
                        "guide_turn"
                    } else {
                        "user_turn"
                    };
                    (existing.suppressed_turn_ids.first().cloned(), kind)
                }
                Some(existing) => {
                    if existing.status == "pending_apply" {
                        pre_sync_pending_apply_target = active_target;
                    }
                    (None, "replay_drain")
                }
                None => (None, "replay_drain"),
            };
            let replay_marker = AtomicRoostWriteResult {
                turn_id_hex: replay_turn_id_hex,
                sealed_hash: None,
                replayed: true,
            };
            let tracker = RoostPendingUploadTracker::begin(
                runtime,
                ns,
                ws,
                sid,
                session_coord,
                &replay_marker,
                tracker_kind,
                turn_id,
                now_ms,
                remote_configured,
            )
            .await?;
            let rooms = session_roost_and_doc_rooms(ws, sid);
            let upload = confirm_room_upload_bounded(
                runtime,
                ns,
                ws,
                sid,
                &rooms,
                remote_configured,
                ROOST_UPLOAD_ACK_TIMEOUT_MS,
            )
            .await;
            tracker.finish(runtime, ws, &upload).await?;
            if upload != RoostUploadOutcome::Confirmed {
                let reason = match upload {
                    RoostUploadOutcome::Terminal { reason }
                    | RoostUploadOutcome::WriteBlocked { reason, .. } => Some(reason),
                    RoostUploadOutcome::OfflineOrTimeout { reason } => {
                        reason.or_else(|| Some("roost_upload_unconfirmed".to_string()))
                    }
                    RoostUploadOutcome::Confirmed => None,
                };
                if let Some(target) = pre_sync_pending_apply_target {
                    mark_steer_unknown(session_coord, sid, turn_id, target);
                }
                session_coord.mark_uncertain_input(sid, turn_id.to_string());
                drop(session_coord.refresh_session(sid, false, true).await);
                return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Unknown {
                    id: turn_id.to_string(),
                    reason,
                }));
            }
            synced_rooms = true;
        }

        // Pull `:meta` and re-read Roost index, `:s:<sid>`, and `:meta` after `sync_rooms` so
        // pulled remote promotions, cancellations, supersessions, `ConsumeStale`, remote archive,
        // soft-delete, or `mq` deletions are never masked by stale local snapshots.
        if synced_rooms {
            live_meta = match pull_and_reload_meta_for_replay(
                runtime,
                ns,
                ws,
                sid,
                session_coord,
                turn_id,
                encrypted,
                remote_configured,
                pre_sync_pending_apply_target,
            )
            .await?
            {
                Ok(fresh_meta) => fresh_meta,
                Err(early) => return Ok(ExistingSendTurnDecision::Return(early)),
            };
            roost_existing = match inspect_roost_turn_status_for_replay(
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
                RoostReplayTurnLookup::Active(existing) => Some(existing),
                RoostReplayTurnLookup::Absent => None,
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
        }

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

        if let Some(existing) = roost_existing {
            // Check explicit Roost user-row outcomes BEFORE `:meta.lastHandledUserMsgId` and
            // assistant `A1` replies (`settlement.rs:208-215`).
            match existing.status.as_str() {
                "canceled" | "cancelled" | "failed" => {
                    session_coord.clear_steer_receipt(sid, turn_id);
                    session_coord.clear_uncertain_input(sid, turn_id);
                    drop(session_coord.refresh_session(sid, false, true).await);
                    return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Unknown {
                        id: turn_id.to_string(),
                        reason: Some(existing.status),
                    }));
                }
                "delivery_unknown" => {
                    if let Some(target) = active_target {
                        mark_steer_unknown(session_coord, sid, turn_id, target);
                    }
                    session_coord.mark_uncertain_input(sid, turn_id.to_string());
                    drop(session_coord.refresh_session(sid, false, true).await);
                    return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Unknown {
                        id: turn_id.to_string(),
                        reason: Some("steer_outcome_unknown".to_string()),
                    }));
                }
                "processing" | "handled" => {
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
                    drop(session_coord.refresh_session(sid, false, true).await);
                    return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Accepted {
                        id: turn_id.to_string(),
                        rpc_accepted: Some(false),
                    }));
                }
                "pending_apply" => {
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
                    if has_authoritative_roost_assistant_reply(
                        runtime,
                        ws,
                        &roost,
                        turn_id,
                        encrypted,
                        &owner_lower,
                        &suppressed,
                    )
                    .await?
                    {
                        if let Some(target) = active_target {
                            session_coord.set_steer_receipt(
                                sid,
                                turn_id.to_string(),
                                target.to_string(),
                                "accepted",
                            );
                        }
                        session_coord.clear_uncertain_input(sid, turn_id);
                        drop(session_coord.refresh_session(sid, false, true).await);
                        return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Accepted {
                            id: turn_id.to_string(),
                            rpc_accepted: Some(false),
                        }));
                    }
                    if let Some(target) = active_target {
                        mark_steer_unknown(session_coord, sid, turn_id, target);
                    }
                    session_coord.mark_uncertain_input(sid, turn_id.to_string());
                    drop(session_coord.refresh_session(sid, false, true).await);
                    return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Unknown {
                        id: turn_id.to_string(),
                        reason: Some("steer_outcome_unknown".to_string()),
                    }));
                }
                "pending" | "seen" => {
                    if let Some(early) = classify_meta_for_send_replay_stage(
                        &live_meta,
                        session_coord,
                        sid,
                        turn_id,
                        active_target,
                        None,
                        MetaReplayStage::Settled {
                            include_pending: false,
                        },
                    ) {
                        drop(session_coord.refresh_session(sid, false, true).await);
                        return Ok(ExistingSendTurnDecision::Return(early));
                    }
                    if has_authoritative_roost_assistant_reply(
                        runtime,
                        ws,
                        &roost,
                        turn_id,
                        encrypted,
                        &owner_lower,
                        &suppressed,
                    )
                    .await?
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
                        drop(session_coord.refresh_session(sid, false, true).await);
                        return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Accepted {
                            id: turn_id.to_string(),
                            rpc_accepted: Some(false),
                        }));
                    }
                    return Ok(ExistingSendTurnDecision::ReplayExistingRoostDirect);
                }
                other => {
                    session_coord.mark_uncertain_input(sid, turn_id.to_string());
                    drop(session_coord.refresh_session(sid, false, true).await);
                    return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Unknown {
                        id: turn_id.to_string(),
                        reason: Some(other.to_string()),
                    }));
                }
            }
        }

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
        if has_authoritative_roost_assistant_reply(
            runtime,
            ws,
            &roost,
            turn_id,
            encrypted,
            &owner_lower,
            &suppressed,
        )
        .await?
        {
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
        // Never resurrect an explicitly removed `mq` item (pre-SSE `pre_sync_in_mq` OR post-SSE
        // `humanInputReceipts`, since Roost direct/guide/initial writes seal the Roost turn BEFORE
        // persisting `humanInputReceipts`).
        if pre_sync_had_roost || pre_sync_in_mq || doc_has_human_input_receipt(&live_doc, turn_id) {
            let reason = if pre_sync_had_roost {
                "roost_replay_target_missing"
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
        return Ok(ExistingSendTurnDecision::Proceed);
    }

    // Loro session symmetric replay guard (`INV-6`, `INV-7`).
    let pre_sync_existing_status = live_doc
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
        });

    // Always invoke `confirm_room_upload_bounded` with true `remote_configured` when the turn is
    // already in `:s:<sid>` (`history`, `mq`, `humanInputReceipts`), `uncertain_inputs`, or
    // `queuePromotionLedger`, then pull `:meta` and re-read `:s:<sid>` + `:meta`.
    if pre_sync_existing_status.is_some() || has_replay_signal {
        let steer_pending_target = if pre_sync_existing_status.as_deref() == Some("pending_apply") {
            active_target
        } else {
            None
        };
        let doc_room = RoomKey::doc(session_doc_id(sid));
        let doc_upload = confirm_room_upload_bounded(
            runtime,
            ns,
            ws,
            sid,
            std::slice::from_ref(&doc_room),
            remote_configured,
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        )
        .await;
        if doc_upload != RoostUploadOutcome::Confirmed {
            let reason = match doc_upload {
                RoostUploadOutcome::Terminal { reason }
                | RoostUploadOutcome::WriteBlocked { reason, .. } => Some(reason),
                RoostUploadOutcome::OfflineOrTimeout { reason } => {
                    reason.or_else(|| Some("roost_upload_unconfirmed".to_string()))
                }
                RoostUploadOutcome::Confirmed => None,
            };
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
    }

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

    let history = live_doc
        .get("history")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let existing_user = history.iter().rev().find(|row| {
        row.get("role").and_then(Value::as_str) == Some("user")
            && row.get("id").and_then(Value::as_str) == Some(turn_id)
    });
    let has_completed_assistant = history.iter().any(|row| {
        row.get("role").and_then(Value::as_str) == Some("assistant")
            && row.get("userTurnId").and_then(Value::as_str) == Some(turn_id)
            && (row.get("finished").and_then(Value::as_bool) == Some(true)
                || row.get("endedAt").is_some_and(Value::is_number))
    });

    if let Some(existing_user) = existing_user {
        let status = existing_user
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("pending");
        // Check explicit Loro user-row outcomes BEFORE `:meta.lastHandledUserMsgId` and finalized
        // assistant `A1` rows (`settlement.rs:208-215`).
        match status {
            "canceled" | "cancelled" | "failed" => {
                session_coord.clear_steer_receipt(sid, turn_id);
                session_coord.clear_uncertain_input(sid, turn_id);
                return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Unknown {
                    id: turn_id.to_string(),
                    reason: Some(status.to_string()),
                }));
            }
            "delivery_unknown" => {
                if let Some(target) = active_target {
                    mark_steer_unknown(session_coord, sid, turn_id, target);
                }
                session_coord.mark_uncertain_input(sid, turn_id.to_string());
                return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Unknown {
                    id: turn_id.to_string(),
                    reason: Some("steer_outcome_unknown".to_string()),
                }));
            }
            "processing" | "handled" => {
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
                return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Accepted {
                    id: turn_id.to_string(),
                    rpc_accepted: Some(false),
                }));
            }
            "pending_apply" => {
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
                if has_completed_assistant {
                    if let Some(target) = active_target {
                        session_coord.set_steer_receipt(
                            sid,
                            turn_id.to_string(),
                            target.to_string(),
                            "accepted",
                        );
                    }
                    session_coord.clear_uncertain_input(sid, turn_id);
                    return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Accepted {
                        id: turn_id.to_string(),
                        rpc_accepted: Some(false),
                    }));
                }
                if let Some(target) = active_target {
                    mark_steer_unknown(session_coord, sid, turn_id, target);
                }
                session_coord.mark_uncertain_input(sid, turn_id.to_string());
                return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Unknown {
                    id: turn_id.to_string(),
                    reason: Some("steer_outcome_unknown".to_string()),
                }));
            }
            "pending" | "seen" => {
                if let Some(early) = classify_meta_for_send_replay_stage(
                    &live_meta,
                    session_coord,
                    sid,
                    turn_id,
                    active_target,
                    None,
                    MetaReplayStage::Settled {
                        include_pending: false,
                    },
                ) {
                    drop(session_coord.refresh_session(sid, false, true).await);
                    return Ok(ExistingSendTurnDecision::Return(early));
                }
                if has_completed_assistant {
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
                    return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Accepted {
                        id: turn_id.to_string(),
                        rpc_accepted: Some(false),
                    }));
                }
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
                if meta_upload != RoostUploadOutcome::Confirmed {
                    let reason = match meta_upload {
                        RoostUploadOutcome::Terminal { reason }
                        | RoostUploadOutcome::WriteBlocked { reason, .. } => Some(reason),
                        RoostUploadOutcome::OfflineOrTimeout { reason } => reason,
                        RoostUploadOutcome::Confirmed => None,
                    };
                    drop(catalog_coord.flush_after_mutation().await);
                    drop(session_coord.refresh_session(sid, false, true).await);
                    return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Unknown {
                        id: turn_id.to_string(),
                        reason,
                    }));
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
                return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Accepted {
                    id: turn_id.to_string(),
                    rpc_accepted,
                }));
            }
            other => {
                session_coord.mark_uncertain_input(sid, turn_id.to_string());
                return Ok(ExistingSendTurnDecision::Return(SendTurnResult::Unknown {
                    id: turn_id.to_string(),
                    reason: Some(other.to_string()),
                }));
            }
        }
    }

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
    if has_completed_assistant {
        session_coord.clear_steer_receipt(sid, turn_id);
        session_coord.clear_uncertain_input(sid, turn_id);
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
    // Never resurrect a deleted `mq` item (`manageMessageQueue(remove)`) or truncated `history`
    // turn (`editSession`) — pre-SSE OR post-SSE — back into `:s:<sid>.mq` (`INV-6`).
    if pre_sync_existing_status.is_some()
        || pre_sync_in_mq
        || doc_has_human_input_receipt(&live_doc, turn_id)
    {
        let reason = if pre_sync_existing_status.is_some() {
            "turn_removed"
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

/// Returns `true` when `turn_id` is already durably present in local SQLite state
/// (`uncertain_inputs`, `:s:<sid>` `mq`/`history`/`humanInputReceipts`, or `{ws}:sh:{sid}`
/// including locally suppressed `lody_mc_supp_v1` turns).
///
/// Strictly local-only: NEVER triggers network I/O, `current_user_id()`, workspace remote
/// attachment, or disk `ROOST_WRITER_SEED` creation (`REQ-GATE-10`, `REQ-WRITE-24`).
#[allow(clippy::too_many_arguments)]
pub(super) async fn is_turn_already_sealed_locally(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    session_coord: Option<&WorkspaceSessionCoordinator>,
    is_roost: bool,
    encrypted: bool,
    turn_id: Option<&str>,
) -> bool {
    let Some(tid) = turn_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    if session_coord.is_some_and(|coord| coord.is_uncertain_input(sid, tid)) {
        return true;
    }
    let doc = session_doc(ns, sid);
    if let Ok((_, root)) = read_session_doc_root(&doc, ReadMode::LocalOnly).await {
        let in_mq = root.get("mq").and_then(Value::as_array).is_some_and(|mq| {
            mq.iter()
                .enumerate()
                .any(|(idx, item)| mq_item_matches_id(item, idx, tid))
        });
        let in_history = root
            .get("history")
            .and_then(Value::as_array)
            .is_some_and(|hist| {
                hist.iter().any(|row| {
                    row.get("role").and_then(Value::as_str) == Some("user")
                        && row.get("id").and_then(Value::as_str) == Some(tid)
                })
            });
        if in_mq || in_history || doc_has_human_input_receipt(&root, tid) {
            return true;
        }
    }
    if is_roost {
        let local_owner_hex =
            session_coord.and_then(|coord| coord.roost_projection_options_for(sid).local_owner_hex);
        if let Ok(RoostReplayTurnLookup::Active(_) | RoostReplayTurnLookup::Superseded) =
            Box::pin(inspect_roost_turn_status_for_replay(
                runtime,
                ns,
                ws,
                sid,
                tid,
                encrypted,
                local_owner_hex.as_deref(),
            ))
            .await
        {
            return true;
        }
        let roost = ns.roost(session_roost_id(ws, sid));
        if let Ok(records) = crate::roost_index_client::load_unconfirmed_uploads(&roost).await
            && records
                .iter()
                .any(|r| r.business_id.as_deref() == Some(tid))
        {
            return true;
        }
    }
    false
}

/// Maps a pre-write transient/remote-sync failure in `handle_send_turn` to `Unknown` when
/// `caller_id` is already locally sealed in SQLite outbox, or `NotSent` for unwritten turns.
#[allow(clippy::too_many_arguments)]
pub(super) async fn send_turn_preflight_failure_result(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    session_coord: &WorkspaceSessionCoordinator,
    is_roost: bool,
    encrypted: bool,
    caller_id: Option<&str>,
    not_sent_id: Option<String>,
    reason: String,
) -> SendTurnResult {
    if let Some(tid) = caller_id.map(str::trim).filter(|s| !s.is_empty())
        && Box::pin(is_turn_already_sealed_locally(
            runtime,
            ns,
            ws,
            sid,
            Some(session_coord),
            is_roost,
            encrypted,
            Some(tid),
        ))
        .await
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
/// - Unwritten turns return `NotSent` with ZERO network I/O, ZERO workspace attachment, ZERO
///   observer spawning, and ZERO disk writer-seed creation (`REQ-GATE-10`, `REQ-WRITE-24`).
/// - Already-sealed local SQLite turns (checked via zero-I/O in-memory `uncertain_inputs`, and when
///   `check_workspace_e2ee_read_pregate` permits local reads, via a strictly local-only zero-remote
///   guarded namespace handle) return `Unknown` instead of `NotSent` (`INV-4`, `REQ-WRITE-08`).
pub(super) async fn send_turn_pregate_failure_result(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
    caller_id: Option<&str>,
    reason: String,
) -> SendTurnResult {
    let Some(tid) = caller_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return SendTurnResult::NotSent { reason, id: None };
    };
    let existing_coord = runtime.get_s2_workspace(ws);
    if existing_coord
        .as_ref()
        .is_some_and(|coord| coord.is_uncertain_input(sid, tid))
    {
        return SendTurnResult::Unknown {
            id: tid.to_string(),
            reason: Some(reason),
        };
    }
    if super::roost_access::check_workspace_e2ee_read_pregate(runtime, ws)
        .await
        .is_ok()
    {
        let security_mode = runtime.e2ee_engine().workspace_security_mode(ws);
        let encrypted = matches!(
            security_mode,
            lody_ports::WorkspaceSecurityMode::Encrypted { .. }
        );
        if let Ok((_, meta_fields)) = load_session_meta_fields_cas(runtime, ws, sid).await
            && let Ok(ns) =
                crate::util::open_guarded_namespace(runtime.repo_client(), ws, &security_mode, None)
        {
            let is_roost = super::roost_access::is_roost_session(&meta_fields);
            if Box::pin(is_turn_already_sealed_locally(
                runtime,
                &ns,
                ws,
                sid,
                existing_coord.as_deref(),
                is_roost,
                encrypted,
                Some(tid),
            ))
            .await
            {
                return SendTurnResult::Unknown {
                    id: tid.to_string(),
                    reason: Some(reason),
                };
            }
        }
    }
    SendTurnResult::NotSent {
        reason,
        id: caller_id.map(ToOwned::to_owned),
    }
}
