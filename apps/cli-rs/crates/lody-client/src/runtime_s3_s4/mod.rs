//! Wave S3 + S4-A runtime JSON-RPC handlers (send, queue, session creation,
//! turn control, permissions, fork, edit, title generation, collaboration stop,
//! parent conversation, owner, and tab close).

mod create_control;
mod lifecycle_ops;
mod send_queue;

pub(crate) use lifecycle_ops::load_merged_history;

use std::collections::BTreeMap;
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ed25519_dalek::SigningKey;
use lody_mobile_projection::{doc_fields_from_meta, session_present};
use lody_ports::{
    MachineId, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, format_iso_millis,
};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{FlockOp, RoomKey, TxId, WireValue, WritePrecondition};
use loro_repo_client::{DocHandle, Namespace, ReadMode};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::catalog_sync::{WorkspaceCatalogCoordinator, map_to_flock_rows, scan_flock_room_all};
use crate::commands::is_precondition_failed;
use crate::error::map_client_err;
use crate::port::{ConnectivityMode, WorkspaceRolePolicy};
use crate::rooms::{
    json_from_wire_value, machine_flock_id, session_doc_id, wire_patch_from_ops,
    wire_path_from_segments, wire_value_from_json,
};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;

pub(super) const S3_S4_CAS_RETRIES: usize = 8;

/// Dispatches all Wave S3 + S4-A runtime JSON-RPC methods. Unimplemented Wave S5+
/// methods strictly fail closed with `unsupported_method: <method>`.
pub(crate) async fn handle_runtime_call(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    method: &str,
    params: Value,
) -> PortResult<Value> {
    match method {
        "checkTurnQuota" => {
            send_queue::handle_check_turn_quota(runtime, effective_workspace, params).await
        }
        "sendTurn" => send_queue::handle_send_turn(runtime, effective_workspace, params).await,
        "manageMessageQueue" => {
            send_queue::handle_manage_message_queue(runtime, effective_workspace, params).await
        }
        "retryPendingInput" => {
            send_queue::handle_retry_pending_input(runtime, effective_workspace, params).await
        }
        "forgetPendingInput" => {
            send_queue::handle_forget_pending_input(runtime, effective_workspace, params).await
        }
        "createSession" => {
            create_control::handle_create_session(runtime, effective_workspace, params).await
        }
        "createTab" => {
            create_control::handle_create_tab(runtime, effective_workspace, params).await
        }
        "controlTurn" => {
            create_control::handle_control_turn(runtime, effective_workspace, params).await
        }
        "respondPermission" => {
            create_control::handle_respond_permission(runtime, effective_workspace, params).await
        }
        "setCollaborationStopped" => {
            lifecycle_ops::handle_set_collaboration_stopped(runtime, effective_workspace, params)
                .await
        }
        "forkSession" => {
            lifecycle_ops::handle_fork_session(runtime, effective_workspace, params).await
        }
        "editSession" => {
            lifecycle_ops::handle_edit_session(runtime, effective_workspace, params).await
        }
        "generateSessionTitle" => {
            lifecycle_ops::handle_generate_session_title(runtime, effective_workspace, params).await
        }
        "setParentConversation" => {
            lifecycle_ops::handle_set_parent_conversation(runtime, effective_workspace, params)
                .await
        }
        "setSessionOwner" => {
            lifecycle_ops::handle_set_session_owner(runtime, effective_workspace, params).await
        }
        "setTabClosed" => {
            lifecycle_ops::handle_set_tab_closed(runtime, effective_workspace, params).await
        }
        other => {
            crate::runtime_s5::handle_runtime_call(runtime, effective_workspace, other, params)
                .await
        }
    }
}

pub(crate) fn decode_params<T: DeserializeOwned>(method: &str, params: Value) -> PortResult<T> {
    serde_json::from_value(params).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid_params: {method}: {err}"),
        )
    })
}

pub(super) fn encode_result<T: Serialize>(method: &str, value: T) -> PortResult<Value> {
    serde_json::to_value(value).map_err(|err| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!("serialize runtime {method} result: {err}"),
            err,
        )
    })
}

pub(super) fn require_writable(runtime: &LodyClientRuntime) -> PortResult<()> {
    if runtime.role_policy() == WorkspaceRolePolicy::ReadOnlyRole
        || matches!(
            runtime.connectivity_mode(),
            ConnectivityMode::OfflineLocalOnly
        )
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "workspace_read_only",
        ));
    }
    Ok(())
}

pub(super) async fn require_user_id(
    runtime: &LodyClientRuntime,
    explicit: Option<&str>,
) -> PortResult<String> {
    if let Some(uid) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(uid.to_string());
    }
    if let Some(uid) = runtime
        .resolved_user_id()
        .await
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        return Ok(uid);
    }
    Err(PortError::new(PortErrorKind::Forbidden, "unauthenticated"))
}

pub(crate) async fn resolve_s1_ctx(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
) -> PortResult<(WorkspaceId, Namespace, Arc<WorkspaceCatalogCoordinator>)> {
    let Some(ws) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    runtime.ensure_s1_workspace(&ws).await
}

pub(crate) async fn resolve_s2_ctx(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
) -> PortResult<(WorkspaceId, Namespace, Arc<WorkspaceSessionCoordinator>)> {
    let Some(ws) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    runtime.ensure_s2_workspace(&ws).await
}

pub(crate) fn read_mode(runtime: &LodyClientRuntime) -> ReadMode {
    if runtime.remote_streams_configured() {
        ReadMode::PullOnce
    } else {
        ReadMode::LocalOnly
    }
}

pub(crate) fn validate_non_empty_session_id(session_id: &str) -> PortResult<SessionId> {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_session: sessionId must not be empty",
        ));
    }
    Ok(SessionId(trimmed.to_string()))
}

pub(crate) fn now_epoch_ms(runtime: &LodyClientRuntime) -> u64 {
    runtime.clock_ref().now_epoch_ms().as_u64()
}

pub(crate) fn now_iso(now_ms: u64) -> String {
    format_iso_millis(i64::try_from(now_ms).unwrap_or(i64::MAX))
}

pub(crate) async fn read_session_doc_root(
    doc: &DocHandle,
    mode: ReadMode,
) -> PortResult<(TxId, Value)> {
    let root_path = wire_path_from_segments(&[])?.0;
    let snap = doc.read(root_path, mode).await.map_err(map_client_err)?;
    let root_val = json_from_wire_value(WireValue(snap.value))?;
    Ok((snap.room_tx_id, root_val))
}

pub(super) async fn apply_doc_patch_cas(
    doc: &DocHandle,
    ops: Vec<Value>,
    expected_room_tx_id: TxId,
) -> PortResult<Result<TxId, ()>> {
    let patch = wire_patch_from_ops(Value::Array(ops))?;
    let pre = WritePrecondition::Cas {
        expected_room_tx_id,
    };
    match doc.apply_patch(patch.0, Some(pre)).await {
        Ok(ack) => Ok(Ok(ack.tx_id)),
        Err(err) if is_precondition_failed(&err) => Ok(Err(())),
        Err(err) => Err(map_client_err(err)),
    }
}

pub(crate) async fn load_session_meta_fields_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
) -> PortResult<(TxId, BTreeMap<String, Value>)> {
    let doc_id = session_doc_id(sid);
    let scan = scan_flock_room_all(runtime.repo_client(), ws, RoomKey::meta()).await?;
    let meta_rows = map_to_flock_rows(&scan.rows);
    if !session_present(&meta_rows, &doc_id) {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            format!("session_not_found: {}", sid.0),
        ));
    }
    let fields: BTreeMap<String, Value> = doc_fields_from_meta(&meta_rows, &doc_id)
        .into_iter()
        .collect();
    Ok((scan.room_tx_id, fields))
}

pub(crate) async fn batch_session_meta_cas(
    ns: &Namespace,
    room_tx_id: TxId,
    ops: Vec<FlockOp>,
) -> PortResult<Result<TxId, ()>> {
    if ops.is_empty() {
        return Ok(Ok(room_tx_id));
    }
    let pre = WritePrecondition::Cas {
        expected_room_tx_id: room_tx_id,
    };
    match ns.meta().batch(ops, Some(pre)).await {
        Ok(ack) => Ok(Ok(ack.tx_id)),
        Err(err) if is_precondition_failed(&err) => Ok(Err(())),
        Err(err) => Err(map_client_err(err)),
    }
}

pub(super) async fn upsert_meta_fields_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    updates: Vec<(&str, Value)>,
) -> PortResult<BTreeMap<String, Value>> {
    let doc_id = session_doc_id(sid);
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        let mut ops = Vec::with_capacity(updates.len());
        for (key, val) in &updates {
            ops.push(set_doc_meta_field(
                &doc_id,
                *key,
                wire_value_from_json(val)?,
            ));
        }
        if (batch_session_meta_cas(ns, room_tx_id, ops).await?).is_ok() {
            return Ok(fields);
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "meta CAS retry budget exhausted",
    ))
}

pub(super) async fn read_machine_rows(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    machine_id: &str,
) -> Option<Vec<lody_mobile_projection::FlockRow>> {
    let mf_room = RoomKey::flock(machine_flock_id(ws, &MachineId(machine_id.to_string())));
    let scan = scan_flock_room_all(runtime.repo_client(), ws, mf_room)
        .await
        .ok()?;
    Some(map_to_flock_rows(&scan.rows))
}

pub(super) async fn read_machine_doc_fields(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    machine_id: &str,
) -> Option<BTreeMap<String, Value>> {
    let rows = read_machine_rows(runtime, ws, machine_id).await?;
    let doc_id = format!("machine-{machine_id}");
    let fields: BTreeMap<String, Value> =
        doc_fields_from_meta(&rows, &doc_id).into_iter().collect();
    if fields.is_empty() {
        None
    } else {
        Some(fields)
    }
}

pub(crate) async fn read_machine_acp_capability(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    machine_id: &str,
    agent_config_id: &str,
    cached_rows: Option<&Vec<lody_mobile_projection::FlockRow>>,
) -> Option<Value> {
    let find_in_rows = |rows: &[lody_mobile_projection::FlockRow]| -> Option<Value> {
        rows.iter()
            .find(|r| {
                r.key.len() == 2
                    && r.key[0].as_str() == Some("acpCapability")
                    && r.key[1].as_str() == Some(agent_config_id)
            })
            .and_then(|r| r.value.clone())
    };
    let mf_room = RoomKey::flock(machine_flock_id(ws, &MachineId(machine_id.to_string())));
    if let Ok(scan) = scan_flock_room_all(runtime.repo_client(), ws, mf_room).await {
        let rows = map_to_flock_rows(&scan.rows);
        if let Some(cap) = find_in_rows(&rows) {
            return Some(cap);
        }
    }
    cached_rows.and_then(|rows| find_in_rows(rows))
}

pub(super) fn derive_owner_hex_from_seed(seed_b64: &str) -> PortResult<String> {
    let bytes = STANDARD.decode(seed_b64.trim()).map_err(|err| {
        PortError::new(PortErrorKind::InvalidInput, format!("invalid_seed: {err}"))
    })?;
    let seed: [u8; 32] = bytes.try_into().map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_seed: expected 32-byte Ed25519 seed",
        )
    })?;
    let signing = SigningKey::from_bytes(&seed);
    Ok(hex::encode(signing.verifying_key().to_bytes()))
}

pub(crate) async fn best_effort_feature_rpc(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    machine_id: &str,
    method: &str,
    payload: Value,
) -> PortResult<Value> {
    let rpc = runtime
        .host_bridge_ref()
        .remote_machine_rpc()
        .ok_or_else(|| PortError::capability_unavailable("remote_machine_rpc"))?;
    let req_id = crate::runtime_s1::random_uuid_v4();
    let reply = rpc
        .send_feature_rpc(
            ws,
            &MachineId(machine_id.to_string()),
            &req_id,
            method,
            payload,
            None,
        )
        .await?;
    Ok(reply.result)
}

pub(super) fn trimmed_str(val: Option<&Value>) -> Option<String> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}
