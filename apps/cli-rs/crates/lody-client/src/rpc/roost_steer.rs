//! Ownership and retirement of sealed Roost queue entries.

use std::collections::BTreeMap;

use lody_mobile_projection::mq_item_turn_id;
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::Namespace;
use loro_repo_client::loro_repo_types::RoostParentRef;
use serde_json::{Value, json};

use super::roost_access::{RoostReadSync, find_roost_turn_by_id};
use super::roost_ops::map_roost_read_error;
use super::roost_write::{
    AtomicRoostWriteResult, atomic_write_and_seal_roost_turn_with_parents, is_hex_bytes,
    roost_binding_key_b64,
};
use super::trimmed_str;
use crate::rooms::session_roost_id;
use crate::roost_index_client::{
    BurnedPrimaryRecord, mark_burned_primary, peek_burned_primary, take_burned_primary,
};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;

/// Explicit (non-positional) queued item matcher preventing positional drift under concurrent edits.
pub(crate) fn mq_item_matches_explicit_id(item: &Value, target_id: &str) -> bool {
    let target = target_id.trim();
    if target.is_empty() {
        return false;
    }
    mq_item_turn_id(item) == Some(target)
        || item.get("id").and_then(Value::as_str).map(str::trim) == Some(target)
        || item.get("$cid").and_then(Value::as_str).map(str::trim) == Some(target)
        || item
            .get("operationId")
            .and_then(Value::as_str)
            .and_then(|s| s.trim().strip_prefix("queue:"))
            == Some(target)
}

/// Stable `burn:<sha256(key)>` anchor for a queued `mq` item across `steer`, `send`, `save`,
/// `remove`, and `interrupt` (`REQ-WRITE-07`).
pub(crate) fn stable_mq_item_key(item: &Value, fallback_id: &str) -> String {
    mq_item_turn_id(item)
        .or_else(|| {
            item.get("$cid")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or(fallback_id)
        .to_string()
}

/// Writes and seals a canonical `lodyHistory.kind == "supersession"` turn retiring a burned
/// `CreateOnce` primary (`REQ-WRITE-07`).
///
/// - Uses `businessId = "retire:{physical_lower}"` (39 bytes, always `<= MAX_IDENTITY_TEXT_BYTES`)
///   so repeated burns of the same `mq` item never collide and retries for the same physical turn
///   are strictly idempotent.
/// - Declares `parents = [RoostParentRef { id: physical_lower, hash_hex: hash_lower }]` matching
///   daemon `engine/src/session_loro/roost.rs:468-527` validation.
/// - Carries NO `e2eeIntent` (structure turn verified via Ed25519 seal + blake3 hash).
/// - NEVER records `T_sup` in `lody_mc_supp_v1` (`UnconfirmedUpload`) so projection parses it
///   immediately and hides `T_old` globally once FIFO outbox sync drains `T_old` then `T_sup`.
pub(crate) async fn write_and_seal_roost_supersession(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    writer_seed_b64: &str,
    _old_turn_id: &str,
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
    let business_id = format!("retire:{physical_lower}");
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
/// `stable_mq_key` (`REQ-WRITE-07`). Performs zero Roost writes.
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

/// Persists a burned `CreateOnce` primary record in `lody_mc_supp_v1` AND immediately seals the
/// compensating `supersession` turn into local SQLite Roost when Roost-only 403 / terminal
/// rejection forces keeping `mq` intact (`REQ-WRITE-07`, `P0-1`).
///
/// Sealing `T_sup` immediately ensures that `loro-repo`'s workspace-wide FIFO outbox push never
/// leaks an unretired `T_old` to cloud Roost if 403 clears before the user next interacts with `mq`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn record_roost_burned_primary(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    writer_seed_b64: &str,
    stable_mq_key: &str,
    write_res: &AtomicRoostWriteResult,
    now_ms: u64,
) -> PortResult<()> {
    let (Some(physical_turn_id), Some(sealed_hash)) = (
        write_res.turn_id_hex.as_deref(),
        write_res.sealed_hash.as_deref(),
    ) else {
        return Ok(());
    };
    let roost = ns.roost(session_roost_id(ws, sid));
    let mut record = BurnedPrimaryRecord {
        logical_turn_id: stable_mq_key.to_string(),
        physical_turn_id: physical_turn_id.to_ascii_lowercase(),
        sealed_hash: sealed_hash.to_ascii_lowercase(),
        burned_at_ms: i64::try_from(now_ms).unwrap_or(i64::MAX),
        supersession_sealed: false,
    };
    // Persist the unretired burn record first (crash-safe: blocks proactive upload drain even if
    // sealing `T_sup` fails or crashes).
    if let Err(err) = mark_burned_primary(&roost, &record).await {
        return Err(map_roost_read_error(runtime, ws, err).await);
    }
    match write_and_seal_roost_supersession(
        ns,
        ws,
        sid,
        writer_seed_b64,
        stable_mq_key,
        &record.physical_turn_id,
        &record.sealed_hash,
    )
    .await
    {
        Ok(_) => {
            record.supersession_sealed = true;
            if let Err(err) = mark_burned_primary(&roost, &record).await {
                return Err(map_roost_read_error(runtime, ws, err).await);
            }
        }
        Err(err) => {
            lody_telemetry::tracing::warn!(
                session_id = %sid.0,
                turn_id = %record.physical_turn_id,
                error = %err.message,
                "immediate supersession seal on burned primary deferred to next action"
            );
        }
    }
    Ok(())
}

/// Writes and seals the idempotent `supersession` turn retiring `burned` (`REQ-WRITE-07`).
pub(crate) async fn retire_burned_primary_supersession(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    writer_seed_b64: &str,
    burned: &BurnedPrimaryRecord,
) -> PortResult<()> {
    if burned.supersession_sealed {
        return Ok(());
    }
    write_and_seal_roost_supersession(
        ns,
        ws,
        sid,
        writer_seed_b64,
        &burned.logical_turn_id,
        &burned.physical_turn_id,
        &burned.sealed_hash,
    )
    .await?;
    let mut sealed = burned.clone();
    sealed.supersession_sealed = true;
    mark_burned_primary(&ns.roost(session_roost_id(ws, sid)), &sealed)
        .await
        .map_err(|err| match err {
            crate::session_sync_roost::RoostReadError::Port(port) => port,
            crate::session_sync_roost::RoostReadError::ReceiveHalted => {
                PortError::new(PortErrorKind::Forbidden, "e2ee_upgrade_required")
            }
        })
}

/// Removes the burned primary tracking record from `lody_mc_supp_v1` ONLY AFTER the supersession
/// has been written and ownership has transferred / `:s:<sid>` CAS commit succeeded.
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

/// Ownership status of an existing authoritative Roost primary for `target_id`.
pub(crate) enum ExistingPrimaryOwnership {
    Absent,
    SameOwner { primary_turn_id: String },
    ForeignOwner,
}

/// Checks whether `target_id` already exists as an authoritative Roost primary turn and classifies
/// whether it was authored by `local_owner_hex` or a different writer.
///
/// - `SameOwner`: allows Step B to replay cleanly without invoking `CreateOnce` again (avoiding
///   `RoostErrorKind::Conflict` if a paused retry changed `now_iso` or predated receipt indexing),
///   so Step C removes any stuck `mq` row and Step D skips duplicate RPCs (`replayed == true`).
/// - `ForeignOwner`: rejected before any writes to prevent cross-device duplicate primaries.
pub(crate) async fn inspect_roost_existing_primary_ownership(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    session_coord: &WorkspaceSessionCoordinator,
    target_id: &str,
    local_owner_hex: &str,
) -> PortResult<ExistingPrimaryOwnership> {
    let encrypted = matches!(
        runtime.e2ee_engine().workspace_security_mode(ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );
    session_coord.ensure_local_owner_hex().await;
    let proj_owner_hex = session_coord.roost_projection_options().local_owner_hex;
    match find_roost_turn_by_id(
        ns,
        ws,
        sid,
        target_id,
        RoostReadSync::LocalOnly,
        encrypted,
        proj_owner_hex,
    )
    .await
    {
        Ok(Some(found)) => {
            if found
                .primary_owner_hex
                .eq_ignore_ascii_case(local_owner_hex)
            {
                Ok(ExistingPrimaryOwnership::SameOwner {
                    primary_turn_id: found.primary_turn_id,
                })
            } else {
                Ok(ExistingPrimaryOwnership::ForeignOwner)
            }
        }
        Ok(None) => Ok(ExistingPrimaryOwnership::Absent),
        Err(err) => Err(map_roost_read_error(runtime, ws, err).await),
    }
}

/// Resolves the authoritative `:meta.machineId` for Roost machine-targeted operations
/// (`controlTurn(steer)` and `manageMessageQueue(send)`), rejecting stale caller `machineId`
/// with `"session_owner_changed"` (matching TS `session.ts:4213-4217` and `6476-6481`).
pub(crate) fn resolve_authoritative_roost_machine_id(
    meta_fields: &BTreeMap<String, Value>,
    caller_machine_id: &str,
    require_caller: bool,
) -> Result<String, &'static str> {
    let Some(meta_mid) = trimmed_str(meta_fields.get("machineId")) else {
        return Err("machine_unavailable");
    };
    let caller_mid = caller_machine_id.trim();
    if caller_mid.is_empty() {
        if require_caller {
            return Err("machine_unavailable");
        }
    } else if caller_mid != meta_mid {
        return Err("session_owner_changed");
    }
    Ok(meta_mid)
}
