pub(crate) mod session_queue;

use crate::port::{
    CatalogEvent, ClientCommand, ClientEventKind, ClientReply, ClientStatus, SessionEvent,
};
use crate::rooms::{
    automation_flock_id, flock_delete, flock_entry_key_strings, flock_key, flock_put,
    is_path_not_found_client_error, json_from_wire_value, machine_flock_id, preview_comment_doc_id,
    schedule_doc_id, schedule_registry_flock_id, session_doc, session_doc_id,
    session_presence_room, session_roost_id, settings_flock_id, wire_patch_from_ops,
    wire_path_from_segments, wire_value_from_json, workspace_flock_id,
};
use crate::runtime::LodyClientRuntime;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_core::{PushDeviceRegistration, SessionSharePublishRequest};
use lody_ports::{
    E2eeAction, LocalProjectId, MachineAccessCheck, MachineId, PortError, PortErrorKind,
    PortResult, SessionId, TurnId, UserId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::repo_meta::{mark_doc_deleted, set_doc_meta_field};
use loro_repo_client::loro_repo_types::{
    ClientRequest, FlockReadBudget, FlockReadSelector, FlockScanQuery, RepoError, RoomKey,
    RoostBatchWrite, RoostQuery, RpcResult, TextIndexDefinition, TxId, WritePrecondition,
};
use loro_repo_client::{
    ClientError, EphemeralSetOpts, Namespace, ReadMode, RoostWriteBatchOpts, TextIndexQueryOpts,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const REPLY_SCHEMA_VERSION: u32 = 1;
const SESSION_DOC_CAS_RETRIES: usize = 8;

pub(crate) fn is_precondition_failed(err: &ClientError) -> bool {
    matches!(err, ClientError::Rpc(RepoError::PreconditionFailed { .. }))
}

async fn promote_session_mq_head(
    doc: &loro_repo_client::DocHandle,
) -> PortResult<Option<(Value, TxId)>> {
    let mq_path = wire_path_from_segments(&[json!("mq")])?.0;
    for attempt in 0..SESSION_DOC_CAS_RETRIES {
        let mq_snap = match doc.read(mq_path.clone(), ReadMode::PullOnce).await {
            Ok(snap) => snap,
            Err(err) if is_path_not_found_client_error(&err) => return Ok(None),
            Err(err) => return Err(crate::error::map_client_err(err)),
        };
        let items =
            json_from_wire_value(loro_repo_client::loro_repo_types::WireValue(mq_snap.value))?
                .as_array()
                .cloned()
                .unwrap_or_default();
        let Some(head) = items.into_iter().next() else {
            return Ok(None);
        };
        let patch = wire_patch_from_ops(json!([
            {
                "op": "arr_splice",
                "path": ["mq"],
                "at": 0,
                "del": 1,
                "items": []
            }
        ]))?;
        let pre = WritePrecondition::Cas {
            expected_room_tx_id: mq_snap.room_tx_id,
        };
        match doc.apply_patch(patch.0, Some(pre)).await {
            Ok(ack) => return Ok(Some((head, ack.tx_id))),
            Err(err) if is_precondition_failed(&err) && attempt + 1 < SESSION_DOC_CAS_RETRIES => {
                continue;
            }
            Err(err) => return Err(crate::error::map_client_err(err)),
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "session promote conflicted after bounded CAS retries",
    ))
}

async fn append_steer_history_row_cas(
    doc: &loro_repo_client::DocHandle,
    steer_turn_id: &str,
    user_row: Value,
) -> PortResult<TxId> {
    let history_path = wire_path_from_segments(&[json!("history")])?.0;
    let root_path = wire_path_from_segments(&[])?.0;
    for attempt in 0..SESSION_DOC_CAS_RETRIES {
        let (expected_room_tx_id, doc_tx_id, history_opt) =
            match doc.read(history_path.clone(), ReadMode::PullOnce).await {
                Ok(snap) => {
                    let entries = json_from_wire_value(
                        loro_repo_client::loro_repo_types::WireValue(snap.value),
                    )?
                    .as_array()
                    .cloned();
                    (snap.room_tx_id, snap.tx_id, entries)
                }
                Err(err) if is_path_not_found_client_error(&err) => {
                    let root_snap = doc
                        .read(root_path.clone(), ReadMode::PullOnce)
                        .await
                        .map_err(crate::error::map_client_err)?;
                    let root_val = json_from_wire_value(
                        loro_repo_client::loro_repo_types::WireValue(root_snap.value),
                    )?;
                    let entries = root_val.get("history").and_then(Value::as_array).cloned();
                    (root_snap.room_tx_id, root_snap.tx_id, entries)
                }
                Err(err) => return Err(crate::error::map_client_err(err)),
            };
        if let Some(ref entries) = history_opt
            && entries
                .iter()
                .any(|e| e.get("id").and_then(Value::as_str) == Some(steer_turn_id))
        {
            return Ok(doc_tx_id);
        }
        let patch = match history_opt {
            Some(entries) => wire_patch_from_ops(json!([
                {
                    "op": "arr_splice",
                    "path": ["history"],
                    "at": entries.len(),
                    "del": 0,
                    "items": [user_row.clone()]
                }
            ]))?,
            None => wire_patch_from_ops(json!([
                {
                    "op": "set",
                    "path": ["history"],
                    "value": [user_row.clone()]
                }
            ]))?,
        };
        let pre = WritePrecondition::Cas {
            expected_room_tx_id,
        };
        match doc.apply_patch(patch.0, Some(pre)).await {
            Ok(ack) => return Ok(ack.tx_id),
            Err(err) if is_precondition_failed(&err) && attempt + 1 < SESSION_DOC_CAS_RETRIES => {
                continue;
            }
            Err(err) => return Err(crate::error::map_client_err(err)),
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "session steer history append conflicted after bounded CAS retries",
    ))
}

async fn upsert_steer_turn_status_meta_cas(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    doc_id: &str,
    steer_turn_id: &str,
) -> PortResult<()> {
    let selectors = vec![FlockReadSelector::Key {
        key: vec![
            wire_value_from_json(&json!("m"))?,
            wire_value_from_json(&json!(doc_id))?,
            wire_value_from_json(&json!("steerTurnStatuses"))?,
        ],
    }];
    for attempt in 0..SESSION_DOC_CAS_RETRIES {
        let res = runtime
            .repo_client()
            .raw_call(ClientRequest::FlockReadMany {
                namespace: ns.id().to_owned(),
                room: RoomKey::meta(),
                selectors: selectors.clone(),
                budget: FlockReadBudget {
                    max_rows: 16,
                    max_bytes: 65_536,
                },
            })
            .await
            .map_err(crate::error::map_client_err)?;
        let RpcResult::FlockReadMany {
            room_tx_id,
            results,
            ..
        } = res
        else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "expected flock_read_many for steerTurnStatuses",
            ));
        };
        let mut statuses = results
            .into_iter()
            .flatten()
            .find(|entry| !entry.deleted)
            .and_then(|entry| json_from_wire_value(entry.value).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        if statuses.get(steer_turn_id).and_then(Value::as_str) == Some("pending") {
            return Ok(());
        }
        statuses.insert(steer_turn_id.to_string(), Value::String("pending".into()));
        let pre = WritePrecondition::Cas {
            expected_room_tx_id: room_tx_id,
        };
        match ns
            .meta()
            .batch(
                vec![set_doc_meta_field(
                    doc_id,
                    "steerTurnStatuses",
                    wire_value_from_json(&Value::Object(statuses))?,
                )],
                Some(pre),
            )
            .await
        {
            Ok(_) => return Ok(()),
            Err(err) if is_precondition_failed(&err) && attempt + 1 < SESSION_DOC_CAS_RETRIES => {
                continue;
            }
            Err(err) => return Err(crate::error::map_client_err(err)),
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "session steerTurnStatuses meta update conflicted after bounded CAS retries",
    ))
}

async fn resolve_permission_in_session_doc_cas(
    doc: &loro_repo_client::DocHandle,
    sid: &SessionId,
    request_id: &str,
    target_assistant_id: Option<&str>,
    outcome_val: &Value,
) -> PortResult<TxId> {
    let history_path = wire_path_from_segments(&[json!("history")])?.0;
    for attempt in 0..SESSION_DOC_CAS_RETRIES {
        let snap = match doc.read(history_path.clone(), ReadMode::PullOnce).await {
            Ok(snap) => snap,
            Err(err) if is_path_not_found_client_error(&err) => {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    format!(
                        "permissionRequest '{request_id}' not found in session '{}'",
                        sid.0
                    ),
                ));
            }
            Err(err) => return Err(crate::error::map_client_err(err)),
        };
        let entries =
            json_from_wire_value(loro_repo_client::loro_repo_types::WireValue(snap.value))?
                .as_array()
                .cloned()
                .unwrap_or_default();
        let found = entries
            .iter()
            .enumerate()
            .rev()
            .find_map(|(hist_idx, entry)| {
                if entry.get("role").and_then(Value::as_str) != Some("assistant") {
                    return None;
                }
                if let Some(asst_id) = target_assistant_id
                    && entry.get("id").and_then(Value::as_str) != Some(asst_id)
                {
                    return None;
                }
                let items = entry.get("items").and_then(Value::as_array)?;
                let item_idx = items.iter().rposition(|item| {
                    item.get("type").and_then(Value::as_str) == Some("tool_call")
                        && item
                            .get("permissionRequest")
                            .and_then(|pr| pr.get("requestId"))
                            .and_then(Value::as_str)
                            == Some(request_id)
                })?;
                Some((hist_idx, item_idx))
            });
        let Some((hist_idx, item_idx)) = found else {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!(
                    "permissionRequest '{request_id}' not found in session '{}'",
                    sid.0
                ),
            ));
        };
        let patch = wire_patch_from_ops(json!([
            {
                "op": "set",
                "path": ["history", hist_idx, "items", item_idx, "permissionRequest", "outcome"],
                "value": outcome_val.clone(),
            }
        ]))?;
        let pre = WritePrecondition::Cas {
            expected_room_tx_id: snap.room_tx_id,
        };
        match doc.apply_patch(patch.0, Some(pre)).await {
            Ok(ack) => return Ok(ack.tx_id),
            Err(err) if is_precondition_failed(&err) && attempt + 1 < SESSION_DOC_CAS_RETRIES => {
                continue;
            }
            Err(err) => return Err(crate::error::map_client_err(err)),
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "resolve_permission conflicted after bounded CAS retries",
    ))
}

fn json_reply(data: Value) -> PortResult<ClientReply> {
    Ok(ClientReply::Json {
        schema_version: REPLY_SCHEMA_VERSION,
        data,
    })
}

pub(crate) fn require_str<'a>(payload: &'a Value, key: &str) -> PortResult<&'a str> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("payload.{key} must be a non-empty string"),
            )
        })
}

pub(crate) fn optional_str<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub(crate) fn require_workspace_id(
    runtime: &LodyClientRuntime,
    workspace_id: Option<WorkspaceId>,
) -> PortResult<WorkspaceId> {
    workspace_id
        .or_else(|| runtime.active_workspace())
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "workspace_id is required when no active workspace is selected",
            )
        })
}

pub(crate) fn require_session_id(
    session_id: Option<SessionId>,
    payload: &Value,
) -> PortResult<SessionId> {
    if let Some(sid) = session_id {
        if sid.0.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "session_id must not be empty",
            ));
        }
        return Ok(sid);
    }
    Ok(SessionId(require_str(payload, "sessionId")?.to_string()))
}

fn require_machine_id(machine_id: Option<MachineId>, payload: &Value) -> PortResult<MachineId> {
    if let Some(mid) = machine_id {
        if mid.0.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "machine_id must not be empty",
            ));
        }
        return Ok(mid);
    }
    Ok(MachineId(require_str(payload, "machineId")?.to_string()))
}

fn parse_security_mode(payload: &Value) -> PortResult<WorkspaceSecurityMode> {
    let target = payload.get("securityMode").unwrap_or(payload);
    serde_json::from_value::<WorkspaceSecurityMode>(target.clone()).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid WorkspaceSecurityMode payload: {err}"),
        )
    })
}

const ADMITTED_MACHINE_ACTIONS: &[&str] = &[
    "register",
    "verify_access",
    "read_agent_configs",
    "read_acp_capabilities",
    "list_state",
    "read_presence",
    "set_presence",
];

fn authorize_zero_key_action(surface: &str, action: &str, allowlist: &[&str]) -> PortResult<()> {
    if allowlist.contains(&action) {
        return Ok(());
    }
    Err(PortError::new(
        PortErrorKind::Forbidden,
        format!("{surface} action '{action}' is forbidden on zero-key client"),
    ))
}

pub(crate) async fn execute_command(
    runtime: &LodyClientRuntime,
    command: ClientCommand,
) -> PortResult<ClientReply> {
    runtime.ensure_started()?;
    match command {
        ClientCommand::Auth { action, payload } => execute_auth(runtime, &action, payload).await,
        ClientCommand::Workspace {
            action,
            workspace_id,
            payload,
        } => execute_workspace(runtime, &action, workspace_id, payload).await,
        ClientCommand::Session {
            action,
            workspace_id,
            session_id,
            turn_id,
            payload,
        } => execute_session(runtime, &action, workspace_id, session_id, turn_id, payload).await,
        ClientCommand::History {
            action,
            workspace_id,
            session_id,
            payload,
        } => execute_history(runtime, &action, workspace_id, session_id, payload).await,
        ClientCommand::Project {
            action,
            workspace_id,
            local_project_id,
            payload,
        } => execute_project(runtime, &action, workspace_id, local_project_id, payload).await,
        ClientCommand::Schedule {
            action,
            workspace_id,
            schedule_id,
            payload,
        } => execute_schedule(runtime, &action, workspace_id, schedule_id, payload).await,
        ClientCommand::Automation {
            action,
            workspace_id,
            automation_id,
            payload,
        } => execute_automation(runtime, &action, workspace_id, automation_id, payload).await,
        ClientCommand::Machine {
            action,
            workspace_id,
            machine_id,
            payload,
        } => execute_machine(runtime, &action, workspace_id, machine_id, payload).await,
        ClientCommand::E2ee {
            action,
            workspace_id,
            payload,
        } => execute_e2ee(runtime, &action, workspace_id, payload).await,
        ClientCommand::Extended {
            namespace,
            action,
            schema_version,
            payload,
        } => execute_extended(runtime, &namespace, &action, schema_version, payload).await,
    }
}

async fn execute_auth(
    runtime: &LodyClientRuntime,
    action: &str,
    _payload: Value,
) -> PortResult<ClientReply> {
    let backend = runtime.control_backend();
    let profile = backend.profile();
    match action {
        "current_token_status" => {
            let token = runtime
                .host_bridge()
                .current_auth_token(&profile.server_id)
                .await?;
            let user_id = backend.auth_and_access().current_user_id().await?;
            json_reply(json!({
                "serverId": profile.server_id.as_str(),
                "authenticated": token.is_some(),
                "userId": user_id,
            }))
        }
        "current_user" => {
            let user_id = backend.auth_and_access().current_user_id().await?;
            json_reply(json!({ "userId": user_id }))
        }
        "profile" | "get_profile" => json_reply(json!({
            "serverId": profile.server_id.as_str(),
            "serverOrigin": profile.server_origin,
            "streamsSyncUrl": profile.streams_sync_url(),
            "capabilities": profile.discovery.capabilities,
            "readOnlyOffline": runtime.read_only_offline(),
        })),
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unsupported auth action '{other}'"),
        )),
    }
}

async fn execute_workspace(
    runtime: &LodyClientRuntime,
    action: &str,
    workspace_id: Option<WorkspaceId>,
    payload: Value,
) -> PortResult<ClientReply> {
    match action {
        "pin_security_mode" => {
            let ws_id = require_workspace_id(runtime, workspace_id)?;
            let mode = parse_security_mode(&payload)?;
            runtime.pin_workspace_mode(&ws_id, &mode)?;
            drop(runtime.event_bus().emit(ClientEventKind::Catalog(
                CatalogEvent::WorkspaceAttached {
                    workspace_id: ws_id,
                    security_mode: mode,
                },
            )));
            Ok(ClientReply::Accepted)
        }
        "attach" => {
            let ws_id = require_workspace_id(runtime, workspace_id)?;
            let maybe_mode =
                if payload.get("mode").is_some() || payload.get("securityMode").is_some() {
                    Some(parse_security_mode(&payload)?)
                } else {
                    None
                };
            let mode = runtime.attach_workspace(&ws_id, maybe_mode).await?;
            json_reply(json!({
                "workspaceId": ws_id.0,
                "securityMode": mode,
                "attached": true,
            }))
        }
        "detach" => {
            let ws_id = require_workspace_id(runtime, workspace_id)?;
            runtime.detach_workspace(&ws_id)?;
            Ok(ClientReply::Accepted)
        }
        "set_active" => {
            runtime.set_active_internal(workspace_id).await?;
            Ok(ClientReply::Accepted)
        }
        "status" | "get" => {
            let ws_id = require_workspace_id(runtime, workspace_id)?;
            let mode = runtime.e2ee_engine().workspace_security_mode(&ws_id);
            let (stale, session_count) = runtime
                .catalog_sync()
                .get_workspace(&ws_id)
                .map_or((false, 0), |c| c.status_summary());
            json_reply(json!({
                "workspaceId": ws_id.0,
                "securityMode": mode,
                "attached": runtime.is_workspace_attached(&ws_id),
                "attachedWorkspaces": runtime.attached_workspaces(),
                "activeWorkspace": runtime.active_workspace(),
                "readOnlyOffline": runtime.read_only_offline(),
                "stale": stale,
                "sessionCount": session_count,
            }))
        }
        "sync" => {
            let ws_id = require_workspace_id(runtime, workspace_id)?;
            let ns = runtime.open_namespace(&ws_id).await?;
            let remote_id = optional_str(&payload, "remoteId");
            let report = ns
                .sync_all(remote_id)
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": ws_id.0,
                "txId": report.tx_id.0,
                "pushedFrames": report.pushed_frames,
                "pulledFrames": report.pulled_frames,
                "blockedRooms": report.blocked_rooms,
            }))
        }
        "list_sessions" | "list_catalog" | "snapshot" => {
            let ws_id = require_workspace_id(runtime, workspace_id)?;
            let (_ws, _ns, coord) = runtime.ensure_s1_workspace(&ws_id).await?;
            coord.refresh_from_repo(true).await?;
            let snap = coord.legacy_catalog_snapshot();
            json_reply(json!({
                "workspaceId": ws_id.0,
                "sessions": snap.sessions,
                "projects": snap.projects,
                "mcpServers": snap.mcp_servers,
                "agentRoles": snap.agent_roles,
                "pinSections": snap.pin_sections,
                "gitIdentities": snap.git_identities,
                "projectMcpDefaults": snap.project_mcp_defaults,
                "stale": snap.stale,
            }))
        }
        "set_pin_section" => {
            upsert_workspace_flock_item(runtime, workspace_id, "pinSection", "sectionId", &payload)
                .await
        }
        "delete_pin_section" => {
            delete_workspace_flock_item(runtime, workspace_id, "pinSection", "sectionId", &payload)
                .await
        }
        "upsert_agent_role" => {
            upsert_workspace_flock_item(runtime, workspace_id, "agentRole", "roleId", &payload)
                .await
        }
        "delete_agent_role" => {
            delete_workspace_flock_item(runtime, workspace_id, "agentRole", "roleId", &payload)
                .await
        }
        "upsert_mcp_server" => {
            upsert_workspace_flock_item(runtime, workspace_id, "mcpServer", "mcpServerId", &payload)
                .await
        }
        "delete_mcp_server" => {
            delete_workspace_flock_item(runtime, workspace_id, "mcpServer", "mcpServerId", &payload)
                .await
        }
        "entitlement" => {
            let ws_id = require_workspace_id(runtime, workspace_id)?;
            let backend = runtime.control_backend();
            let port = backend
                .entitlement()
                .ok_or_else(|| PortError::capability_unavailable("entitlement"))?;
            let status = port.workspace_entitlement(&ws_id).await?;
            json_reply(json!({
                "workspaceId": ws_id.0,
                "entitlement": status,
            }))
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unsupported workspace action '{other}'"),
        )),
    }
}

async fn upsert_workspace_flock_item(
    runtime: &LodyClientRuntime,
    workspace_id: Option<WorkspaceId>,
    family: &str,
    id_field: &str,
    payload: &Value,
) -> PortResult<ClientReply> {
    let ws_id = require_workspace_id(runtime, workspace_id)?;
    let item_id = require_str(payload, id_field)?;
    let value = payload.get("value").unwrap_or(payload);
    let ns = runtime.open_namespace(&ws_id).await?;
    let ack = ns
        .flock(workspace_flock_id(&ws_id))
        .batch(vec![flock_put(&[family, item_id], value)?], None)
        .await
        .map_err(crate::error::map_client_err)?;
    drop(
        runtime
            .event_bus()
            .emit(ClientEventKind::Catalog(CatalogEvent::SessionListUpdated {
                workspace_id: ws_id.clone(),
            })),
    );
    json_reply(json!({
        "workspaceId": ws_id.0,
        "family": family,
        "id": item_id,
        "txId": ack.tx_id.0,
        "roomTxId": ack.room_tx_id.0,
    }))
}

async fn delete_workspace_flock_item(
    runtime: &LodyClientRuntime,
    workspace_id: Option<WorkspaceId>,
    family: &str,
    id_field: &str,
    payload: &Value,
) -> PortResult<ClientReply> {
    let ws_id = require_workspace_id(runtime, workspace_id)?;
    let item_id = require_str(payload, id_field)?;
    let ns = runtime.open_namespace(&ws_id).await?;
    let ack = ns
        .flock(workspace_flock_id(&ws_id))
        .batch(vec![flock_delete(&[family, item_id])], None)
        .await
        .map_err(crate::error::map_client_err)?;
    drop(
        runtime
            .event_bus()
            .emit(ClientEventKind::Catalog(CatalogEvent::SessionListUpdated {
                workspace_id: ws_id.clone(),
            })),
    );
    json_reply(json!({
        "workspaceId": ws_id.0,
        "family": family,
        "id": item_id,
        "deleted": true,
        "txId": ack.tx_id.0,
    }))
}

async fn reject_legacy_session_write_if_roost(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
) -> PortResult<()> {
    if !runtime.read_only_offline() && runtime.namespace_has_remote(ws) {
        crate::rpc::roost_ops::pull_room_strict_bounded(
            runtime,
            ns,
            ws,
            sid,
            RoomKey::meta(),
            false,
            crate::rpc::roost_ops::ROOST_RECOVERY_PULL_TIMEOUT_MS,
            "meta_sync_timeout",
        )
        .await?;
    }
    let doc_id = session_doc_id(sid);
    let meta_snap = ns
        .meta()
        .read(ReadMode::LocalOnly)
        .await
        .map_err(crate::error::map_client_err)?;
    if let Some(rec) = meta_snap.docs.get(&doc_id)
        && !rec.deleted
        && rec
            .meta
            .get("historyBackend")
            .and_then(|v| {
                serde_json::to_value(loro_repo_client::loro_repo_types::WireValue(v.clone())).ok()
            })
            .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
            .as_deref()
            == Some("roost")
    {
        return Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            "use unified runtime_call",
        ));
    }
    Ok(())
}

async fn execute_session(
    runtime: &LodyClientRuntime,
    action: &str,
    workspace_id: WorkspaceId,
    session_id: Option<SessionId>,
    turn_id: Option<TurnId>,
    payload: Value,
) -> PortResult<ClientReply> {
    if matches!(action, "publish_share" | "revoke_share")
        && !matches!(
            runtime.e2ee_engine().workspace_security_mode(&workspace_id),
            WorkspaceSecurityMode::Plaintext
        )
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_sharing_disabled",
        ));
    }
    let ns = runtime.open_namespace(&workspace_id).await?;
    match action {
        "list" => {
            let (_ws, _ns, coord) = runtime.ensure_s1_workspace(&workspace_id).await?;
            coord.refresh_from_repo(true).await?;
            let snap = coord.legacy_catalog_snapshot();
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessions": snap.sessions,
            }))
        }
        "create" => {
            let sid = require_session_id(session_id, &payload)?;
            if payload
                .get("historyBackend")
                .and_then(Value::as_str)
                .is_some_and(|v| v.trim() == "roost")
            {
                return Err(PortError::new(
                    PortErrorKind::CapabilityUnavailable,
                    "use unified runtime_call",
                ));
            }
            session_queue::create_session(runtime, &workspace_id, &ns, &sid, &payload).await
        }
        "get" | "read_meta" => {
            let sid = require_session_id(session_id, &payload)?;
            let doc_id = session_doc_id(&sid);
            let meta_snap = ns
                .meta()
                .read(ReadMode::PullOnce)
                .await
                .map_err(crate::error::map_client_err)?;
            let root_path = wire_path_from_segments(&[])?.0;
            let doc_snap = session_doc(&ns, &sid)
                .read(root_path, ReadMode::PullOnce)
                .await
                .map_err(crate::error::map_client_err)?;
            let meta_fields: BTreeMap<String, Value> = meta_snap
                .docs
                .get(&doc_id)
                .map(|rec| {
                    rec.meta
                        .iter()
                        .filter_map(|(k, v)| {
                            serde_json::to_value(loro_repo_client::loro_repo_types::WireValue(
                                v.clone(),
                            ))
                            .ok()
                            .map(|jv| (k.clone(), jv))
                        })
                        .collect()
                })
                .unwrap_or_default();
            let doc_json =
                json_from_wire_value(loro_repo_client::loro_repo_types::WireValue(doc_snap.value))?;
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": sid.0,
                "deleted": meta_snap.docs.get(&doc_id).is_some_and(|r| r.deleted),
                "meta": meta_fields,
                "doc": doc_json,
                "txId": doc_snap.tx_id.0,
            }))
        }
        "subscribe" | "watch" => {
            let sid = require_session_id(session_id, &payload)?;
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": sid.0,
                "subscribed": true,
            }))
        }
        "send_message" | "enqueue_message" | "queue" => {
            let sid = require_session_id(session_id, &payload)?;
            reject_legacy_session_write_if_roost(runtime, &workspace_id, &ns, &sid).await?;
            session_queue::send_session_message(
                runtime,
                &workspace_id,
                &ns,
                &sid,
                turn_id,
                &payload,
            )
            .await
        }
        "promote_queued_message" => {
            let sid = require_session_id(session_id, &payload)?;
            reject_legacy_session_write_if_roost(runtime, &workspace_id, &ns, &sid).await?;
            let doc = session_doc(&ns, &sid);
            let Some((head, doc_tx_id)) = promote_session_mq_head(&doc).await? else {
                return json_reply(json!({
                    "workspaceId": workspace_id.0,
                    "sessionId": sid.0,
                    "promoted": null,
                }));
            };
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": sid.0,
                "promoted": head,
                "txId": doc_tx_id.0,
            }))
        }
        "set_queue_paused" | "pause_queue" | "resume_queue" => {
            let sid = require_session_id(session_id, &payload)?;
            reject_legacy_session_write_if_roost(runtime, &workspace_id, &ns, &sid).await?;
            let paused = match action {
                "pause_queue" => true,
                "resume_queue" => false,
                _ => payload
                    .get("paused")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "payload.paused boolean is required",
                        )
                    })?,
            };
            let patch = wire_patch_from_ops(json!([
                {
                    "op": "set",
                    "path": ["meta", "queuePaused"],
                    "value": paused
                }
            ]))?;
            let ack = session_doc(&ns, &sid)
                .apply_patch(patch.0, None)
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": sid.0,
                "queuePaused": paused,
                "txId": ack.tx_id.0,
            }))
        }
        "steer" => {
            let sid = require_session_id(session_id, &payload)?;
            reject_legacy_session_write_if_roost(runtime, &workspace_id, &ns, &sid).await?;
            let text =
                require_str(&payload, "prompt").or_else(|_| require_str(&payload, "text"))?;
            let steer_turn_id = optional_str(&payload, "userTurnId")
                .map(str::to_owned)
                .or_else(|| turn_id.as_ref().map(|t| t.0.clone()))
                .unwrap_or_else(|| {
                    optional_str(&payload, "requestId")
                        .unwrap_or("steer-req")
                        .to_string()
                });
            let now_ms = runtime.clock().now_epoch_ms().as_u64();
            let iso_ts = lody_ports::format_iso_millis(i64::try_from(now_ms).unwrap_or(i64::MAX));
            let mut user_row = json!({
                "id": steer_turn_id,
                "role": "user",
                "status": "pending_apply",
                "timestamp": iso_ts,
                "content": [{ "type": "text", "text": text }],
                "inputConfig": { "prompt": text },
            });
            if let Some(uid) =
                optional_str(&payload, "userId").or_else(|| optional_str(&payload, "authorUserId"))
            {
                user_row["userId"] = json!(uid);
            }
            let doc = session_doc(&ns, &sid);
            let doc_tx_id = append_steer_history_row_cas(&doc, &steer_turn_id, user_row).await?;
            let doc_id = session_doc_id(&sid);
            upsert_steer_turn_status_meta_cas(runtime, &ns, &doc_id, &steer_turn_id).await?;
            drop(runtime.event_bus().emit(ClientEventKind::Session(
                SessionEvent::ActivityChanged {
                    workspace_id: workspace_id.clone(),
                    session_id: sid.clone(),
                    state: "steering".to_string(),
                },
            )));
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": sid.0,
                "turnId": steer_turn_id,
                "txId": doc_tx_id.0,
            }))
        }
        "cancel" | "stop" => {
            let sid = require_session_id(session_id, &payload)?;
            reject_legacy_session_write_if_roost(runtime, &workspace_id, &ns, &sid).await?;
            let request_id = optional_str(&payload, "requestId").unwrap_or("cancel-req");
            let pause_inbox = payload
                .get("pauseInbox")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let doc_id = session_doc_id(&sid);
            let mut resolved_turn_id = turn_id
                .as_ref()
                .map(|t| t.0.clone())
                .or_else(|| optional_str(&payload, "turnId").map(str::to_owned));
            if resolved_turn_id.is_none() {
                let meta_snap = ns
                    .meta()
                    .read(ReadMode::LocalOnly)
                    .await
                    .map_err(crate::error::map_client_err)?;
                if let Some(rec) = meta_snap.docs.get(&doc_id)
                    && !rec.deleted
                {
                    resolved_turn_id = rec
                        .meta
                        .get("processingUserMsgId")
                        .or_else(|| rec.meta.get("latestUserMsgId"))
                        .and_then(|v| {
                            serde_json::to_value(loro_repo_client::loro_repo_types::WireValue(
                                v.clone(),
                            ))
                            .ok()
                        })
                        .and_then(|v| {
                            v.as_str()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(str::to_owned)
                        });
                }
            }
            let mut ops = vec![
                json!({ "op": "set", "path": ["cancelRequest", "id"], "value": request_id }),
                json!({ "op": "set", "path": ["cancelRequest", "pauseInbox"], "value": pause_inbox }),
            ];
            if let Some(ref tid) = resolved_turn_id {
                ops.push(json!({ "op": "set", "path": ["cancelRequest", "turnId"], "value": tid }));
            }
            let patch = wire_patch_from_ops(Value::Array(ops))?;
            let ack = session_doc(&ns, &sid)
                .apply_patch(patch.0, None)
                .await
                .map_err(crate::error::map_client_err)?;
            let cancel_marker = format!("cancel-request:{request_id}");
            ns.meta()
                .batch(
                    vec![set_doc_meta_field(
                        doc_id,
                        "lastCanceledTurn",
                        wire_value_from_json(&Value::String(cancel_marker))?,
                    )],
                    None,
                )
                .await
                .map_err(crate::error::map_client_err)?;
            drop(runtime.event_bus().emit(ClientEventKind::Session(
                SessionEvent::ActivityChanged {
                    workspace_id: workspace_id.clone(),
                    session_id: sid.clone(),
                    state: "canceling".to_string(),
                },
            )));
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": sid.0,
                "requestId": request_id,
                "turnId": resolved_turn_id,
                "txId": ack.tx_id.0,
            }))
        }
        "resolve_permission" => {
            let sid = require_session_id(session_id, &payload)?;
            reject_legacy_session_write_if_roost(runtime, &workspace_id, &ns, &sid).await?;
            let request_id = require_str(&payload, "requestId")?;
            let cancelled = payload
                .get("cancelled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let option_id = if cancelled {
                optional_str(&payload, "optionId")
            } else {
                Some(require_str(&payload, "optionId")?)
            };
            let outcome_val = if let Some(obj) = payload.get("outcome").filter(|v| v.is_object()) {
                obj.clone()
            } else if cancelled {
                json!({ "outcome": "cancelled" })
            } else {
                json!({
                    "outcome": "selected",
                    "optionId": option_id.unwrap_or_default(),
                })
            };
            let target_assistant_id = optional_str(&payload, "assistantId")
                .or_else(|| turn_id.as_ref().map(|t| t.0.as_str()));
            let doc = session_doc(&ns, &sid);
            let tx_id = resolve_permission_in_session_doc_cas(
                &doc,
                &sid,
                request_id,
                target_assistant_id,
                &outcome_val,
            )
            .await?;
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": sid.0,
                "requestId": request_id,
                "optionId": option_id,
                "outcome": outcome_val,
                "txId": tx_id.0,
            }))
        }
        "rename" => {
            let sid = require_session_id(session_id, &payload)?;
            reject_legacy_session_write_if_roost(runtime, &workspace_id, &ns, &sid).await?;
            let title = require_str(&payload, "title")?;
            let doc_id = session_doc_id(&sid);
            let ack = ns
                .meta()
                .batch(
                    vec![set_doc_meta_field(
                        doc_id,
                        "title",
                        wire_value_from_json(&Value::String(title.to_string()))?,
                    )],
                    None,
                )
                .await
                .map_err(crate::error::map_client_err)?;
            drop(runtime.event_bus().emit(ClientEventKind::Catalog(
                CatalogEvent::SessionListUpdated {
                    workspace_id: workspace_id.clone(),
                },
            )));
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": sid.0,
                "title": title,
                "txId": ack.tx_id.0,
            }))
        }
        "archive" => {
            let sid = require_session_id(session_id, &payload)?;
            reject_legacy_session_write_if_roost(runtime, &workspace_id, &ns, &sid).await?;
            let archived = payload
                .get("archived")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let doc_id = session_doc_id(&sid);
            let mut ops = vec![set_doc_meta_field(
                doc_id.clone(),
                "isArchived",
                wire_value_from_json(&Value::Bool(archived))?,
            )];
            if archived {
                ops.push(set_doc_meta_field(
                    doc_id,
                    "status",
                    wire_value_from_json(&json!({ "type": "idle" }))?,
                ));
            }
            let ack = ns
                .meta()
                .batch(ops, None)
                .await
                .map_err(crate::error::map_client_err)?;
            drop(runtime.event_bus().emit(ClientEventKind::Catalog(
                CatalogEvent::SessionListUpdated {
                    workspace_id: workspace_id.clone(),
                },
            )));
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": sid.0,
                "archived": archived,
                "txId": ack.tx_id.0,
            }))
        }
        "delete" => {
            let sid = require_session_id(session_id, &payload)?;
            reject_legacy_session_write_if_roost(runtime, &workspace_id, &ns, &sid).await?;
            let doc_id = session_doc_id(&sid);
            let writer = crate::rpc::session_delete::resolve_meta_writer(runtime, &workspace_id)?;
            let (machine_ids_hint, machines_in_meta_hint) =
                crate::rpc::session_delete::collect_local_machine_hints(
                    runtime,
                    &workspace_id,
                    std::slice::from_ref(&sid.0),
                )
                .await?;
            let auth_snapshot = crate::rpc::session_delete::fetch_session_delete_auth_snapshot(
                runtime,
                &workspace_id,
                &machine_ids_hint,
                &machines_in_meta_hint,
            )
            .await?;

            let mut tx_id = None;
            for _attempt in 0..8 {
                let probe_parent = crate::rpc::session_delete::read_meta_selectors(
                    runtime,
                    &workspace_id,
                    vec![loro_repo_client::loro_repo_types::FlockReadSelector::Key {
                        key: flock_key(&["m", &doc_id, "parentSessionId"]),
                    }],
                )
                .await?
                .0;
                let parent_id = probe_parent
                    .first()
                    .and_then(|s| crate::rpc::session_delete::live_slot_json(s))
                    .and_then(|v| v.as_str().map(str::trim).map(ToOwned::to_owned))
                    .filter(|s| !s.is_empty());

                let mut selectors = vec![
                    loro_repo_client::loro_repo_types::FlockReadSelector::Key {
                        key: flock_key(&["e", &doc_id]),
                    },
                    loro_repo_client::loro_repo_types::FlockReadSelector::Key {
                        key: flock_key(&["m", &doc_id, "userId"]),
                    },
                    loro_repo_client::loro_repo_types::FlockReadSelector::Key {
                        key: flock_key(&["m", &doc_id, "parentSessionId"]),
                    },
                    loro_repo_client::loro_repo_types::FlockReadSelector::Key {
                        key: flock_key(&["m", &doc_id, "machineId"]),
                    },
                    loro_repo_client::loro_repo_types::FlockReadSelector::Key {
                        key: flock_key(&["m", &doc_id, "project"]),
                    },
                ];
                if let Some(ref pid) = parent_id {
                    let pdoc = session_doc_id(&SessionId(pid.clone()));
                    selectors.push(loro_repo_client::loro_repo_types::FlockReadSelector::Key {
                        key: flock_key(&["e", &pdoc]),
                    });
                    selectors.push(loro_repo_client::loro_repo_types::FlockReadSelector::Key {
                        key: flock_key(&["m", &pdoc, "userId"]),
                    });
                }

                let (results, read_set) = crate::rpc::session_delete::read_meta_selectors(
                    runtime,
                    &workspace_id,
                    selectors,
                )
                .await?;
                let exists = crate::rpc::session_delete::live_slot_json(&results[0])
                    .and_then(|v| v.as_bool())
                    == Some(true);
                if !exists {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        format!("session_not_found: {}", sid.0),
                    ));
                }
                let actual_parent = crate::rpc::session_delete::live_slot_json(&results[2])
                    .and_then(|v| v.as_str().map(str::trim).map(ToOwned::to_owned))
                    .filter(|s| !s.is_empty());
                if actual_parent != parent_id {
                    continue;
                }
                let record = crate::rpc::session_delete::session_record_from_slots(
                    sid.0.clone(),
                    crate::rpc::session_delete::live_slot_json(&results[1]),
                    crate::rpc::session_delete::live_slot_json(&results[2]),
                    crate::rpc::session_delete::live_slot_json(&results[3]),
                    crate::rpc::session_delete::live_slot_json(&results[4]),
                );
                let mut parents_by_id = std::collections::HashMap::new();
                if let Some(ref pid) = parent_id
                    && crate::rpc::session_delete::live_slot_json(&results[5])
                        .and_then(|v| v.as_bool())
                        == Some(true)
                {
                    parents_by_id.insert(
                        pid.clone(),
                        crate::rpc::session_delete::session_record_from_slots(
                            pid.clone(),
                            crate::rpc::session_delete::live_slot_json(&results[6]),
                            None,
                            None,
                            None,
                        ),
                    );
                }
                crate::rpc::session_delete::check_session_delete_targets_local(
                    &auth_snapshot,
                    &[record],
                    &parents_by_id,
                )?;

                let write_res = runtime
                    .repo_client()
                    .raw_call(
                        loro_repo_client::loro_repo_types::ClientRequest::FlockBatchConditional {
                            namespace: workspace_id.0.clone(),
                            room: RoomKey::meta(),
                            ops: vec![mark_doc_deleted(doc_id.clone())],
                            read_set,
                            writer: writer.clone(),
                        },
                    )
                    .await;
                match write_res {
                    Ok(loro_repo_client::loro_repo_types::RpcResult::Ack {
                        tx_id: ack_tx, ..
                    }) => {
                        tx_id = Some(ack_tx.0);
                        break;
                    }
                    Ok(other) => {
                        return Err(PortError::new(
                            PortErrorKind::Internal,
                            format!("expected Ack for session delete, got {other:?}"),
                        ));
                    }
                    Err(err)
                        if crate::rpc::session_delete::is_conditional_precondition_failed(&err) =>
                    {
                        continue;
                    }
                    Err(err) => return Err(crate::error::map_client_err(err)),
                }
            }
            let tx_id = tx_id.ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Conflict,
                    "delete conflicted after conditional retries",
                )
            })?;
            drop(runtime.event_bus().emit(ClientEventKind::Catalog(
                CatalogEvent::SessionListUpdated {
                    workspace_id: workspace_id.clone(),
                },
            )));
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": sid.0,
                "deleted": true,
                "txId": tx_id,
            }))
        }
        "read_presence" => {
            let sid = require_session_id(session_id, &payload)?;
            let entries = ns
                .ephemeral(session_presence_room(&sid), "presence")
                .read()
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": sid.0,
                "entries": entries,
            }))
        }
        "set_presence" => {
            let sid = require_session_id(session_id, &payload)?;
            reject_legacy_session_write_if_roost(runtime, &workspace_id, &ns, &sid).await?;
            let key = require_str(&payload, "key")?;
            let value = match payload.get("value") {
                Some(Value::Null) | None => None,
                Some(v) => Some(wire_value_from_json(v)?.0),
            };
            let ttl_ms = payload
                .get("ttlMs")
                .and_then(Value::as_u64)
                .unwrap_or(90_000);
            ns.ephemeral(session_presence_room(&sid), "presence")
                .set(
                    key,
                    value,
                    EphemeralSetOpts {
                        connection_bound: payload
                            .get("connectionBound")
                            .and_then(Value::as_bool)
                            .unwrap_or(true),
                        ttl_ms,
                    },
                )
                .await
                .map_err(crate::error::map_client_err)?;
            Ok(ClientReply::Accepted)
        }
        "publish_share" => {
            let sid = require_session_id(session_id, &payload)?;
            reject_legacy_session_write_if_roost(runtime, &workspace_id, &ns, &sid).await?;
            let backend = runtime.control_backend();
            let port = backend
                .session_sharing()
                .ok_or_else(|| PortError::capability_unavailable("session_sharing"))?;
            let record = port
                .publish_session_share(&SessionSharePublishRequest {
                    workspace_id: workspace_id.clone(),
                    session_id: sid,
                    title: optional_str(&payload, "title").map(ToOwned::to_owned),
                    expires_at_epoch_ms: payload.get("expiresAtEpochMs").and_then(Value::as_u64),
                })
                .await?;
            json_reply(
                serde_json::to_value(record)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
            )
        }
        "revoke_share" => {
            let share_id = require_str(&payload, "shareId")?;
            let backend = runtime.control_backend();
            let port = backend
                .session_sharing()
                .ok_or_else(|| PortError::capability_unavailable("session_sharing"))?;
            port.revoke_session_share(&workspace_id, share_id).await?;
            Ok(ClientReply::Accepted)
        }
        "associate_pr" => {
            let sid = require_session_id(session_id, &payload)?;
            reject_legacy_session_write_if_roost(runtime, &workspace_id, &ns, &sid).await?;
            let backend = runtime.control_backend();
            let port = backend
                .scm()
                .ok_or_else(|| PortError::capability_unavailable("scm"))?;
            let assoc = lody_ports::PullRequestAssociation {
                workspace_id: workspace_id.clone(),
                session_id: sid,
                repo_full_name: require_str(&payload, "repoFullName")?.to_string(),
                pr_number: payload
                    .get("prNumber")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "payload.prNumber is required")
                    })?,
                pr_url: require_str(&payload, "prUrl")?.to_string(),
                branch: require_str(&payload, "branch")?.to_string(),
                status: require_str(&payload, "status")?.to_string(),
            };
            let ok = port.associate_pull_request(&assoc).await?;
            json_reply(json!({ "associated": ok }))
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unsupported session action '{other}'"),
        )),
    }
}

async fn execute_history(
    runtime: &LodyClientRuntime,
    action: &str,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    payload: Value,
) -> PortResult<ClientReply> {
    let ns = runtime.open_namespace(&workspace_id).await?;
    let roost = ns.roost(session_roost_id(&workspace_id, &session_id));
    match action {
        "read" | "read_turns" | "list" => {
            let limit = payload
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|n| usize::try_from(n).ok())
                .unwrap_or(50)
                .clamp(1, 500);
            let before = optional_str(&payload, "before").map(ToOwned::to_owned);
            let after = optional_str(&payload, "after").map(ToOwned::to_owned);
            let headers = roost
                .read(
                    RoostQuery::Headers {
                        before,
                        after,
                        limit,
                    },
                    ReadMode::PullOnce,
                )
                .await
                .map_err(crate::error::map_client_err)?;
            let data = json_from_wire_value(loro_repo_client::loro_repo_types::WireValue(headers))?;
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": session_id.0,
                "turns": data,
            }))
        }
        "read_turn" => {
            let turn_id = require_str(&payload, "turnId")?.to_string();
            let val = roost
                .read(
                    RoostQuery::Value {
                        turn_id: turn_id.clone(),
                        path: Vec::new(),
                        raw_json: false,
                    },
                    ReadMode::PullOnce,
                )
                .await
                .map_err(crate::error::map_client_err)?;
            let data = json_from_wire_value(loro_repo_client::loro_repo_types::WireValue(val))?;
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": session_id.0,
                "turnId": turn_id,
                "content": data,
            }))
        }
        "append_turn" | "create_turn" => {
            let owner_b64 = require_str(&payload, "ownerB64")?.to_string();
            let content = payload.get("content").ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "payload.content is required")
            })?;
            let content_json = serde_json::to_string(content)
                .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
            let write = if let Some(create_key) = optional_str(&payload, "createKey") {
                RoostBatchWrite::CreateOnce {
                    key_b64: BASE64_STANDARD.encode(create_key.as_bytes()),
                    parents: Vec::new(),
                    content_json,
                }
            } else {
                RoostBatchWrite::Create {
                    parents: Vec::new(),
                    content_json,
                }
            };
            let res = roost
                .write_batch(
                    vec![write],
                    RoostWriteBatchOpts {
                        owner_b64,
                        ..RoostWriteBatchOpts::default()
                    },
                )
                .await
                .map_err(crate::error::map_client_err)?;
            drop(runtime.event_bus().emit(ClientEventKind::Session(
                SessionEvent::HistoryAppended {
                    workspace_id: workspace_id.clone(),
                    session_id: session_id.clone(),
                    revision: res.tx_id.0,
                },
            )));
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": session_id.0,
                "txId": res.tx_id.0,
                "updates": res.updates,
            }))
        }
        "seal_turn" => {
            let owner_b64 = require_str(&payload, "ownerB64")?.to_string();
            let turn_id_hex = require_str(&payload, "turnIdHex")?.to_string();
            let expected_next_seq = payload
                .get("expectedNextSeq")
                .and_then(Value::as_u64)
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "payload.expectedNextSeq is required",
                    )
                })?;
            let res = roost
                .write_batch(
                    vec![RoostBatchWrite::Seal {
                        turn_id_hex,
                        expected_next_seq,
                    }],
                    RoostWriteBatchOpts {
                        owner_b64,
                        ..RoostWriteBatchOpts::default()
                    },
                )
                .await
                .map_err(crate::error::map_client_err)?;
            drop(runtime.event_bus().emit(ClientEventKind::Session(
                SessionEvent::HistoryAppended {
                    workspace_id: workspace_id.clone(),
                    session_id: session_id.clone(),
                    revision: res.tx_id.0,
                },
            )));
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": session_id.0,
                "txId": res.tx_id.0,
                "updates": res.updates,
            }))
        }
        "search" => {
            let query = optional_str(&payload, "query").unwrap_or("");
            let index = optional_str(&payload, "index").unwrap_or("history");
            let limit = payload
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok());
            let res = ns
                .text_index(index)
                .query(
                    query,
                    TextIndexQueryOpts {
                        rooms: Some(vec![session_roost_id(&workspace_id, &session_id)]),
                        limit,
                        ..TextIndexQueryOpts::default()
                    },
                )
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": session_id.0,
                "groups": res.groups,
                "nextCursor": res.next_cursor,
                "status": res.status,
            }))
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unsupported history action '{other}'"),
        )),
    }
}

async fn execute_project(
    runtime: &LodyClientRuntime,
    action: &str,
    workspace_id: WorkspaceId,
    local_project_id: Option<LocalProjectId>,
    payload: Value,
) -> PortResult<ClientReply> {
    let ns = runtime.open_namespace(&workspace_id).await?;
    match action {
        "list" => {
            let entries = ns
                .flock(workspace_flock_id(&workspace_id))
                .scan(
                    FlockScanQuery {
                        prefix: Some(flock_key(&["project"])),
                        ..FlockScanQuery::default()
                    },
                    ReadMode::PullOnce,
                )
                .await
                .map_err(crate::error::map_client_err)?;
            let projects: Vec<Value> = entries
                .into_iter()
                .filter_map(|e| json_from_wire_value(e.value).ok())
                .collect();
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "projects": projects,
            }))
        }
        "get" => {
            let pid = local_project_id
                .map(|p| p.0)
                .or_else(|| optional_str(&payload, "projectId").map(ToOwned::to_owned))
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "projectId is required")
                })?;
            let res = ns
                .flock(workspace_flock_id(&workspace_id))
                .get(flock_key(&["project", &pid]), ReadMode::PullOnce)
                .await
                .map_err(crate::error::map_client_err)?;
            let project = if res.found {
                Some(json_from_wire_value(
                    loro_repo_client::loro_repo_types::WireValue(res.value),
                )?)
            } else {
                None
            };
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "projectId": pid,
                "project": project,
            }))
        }
        "upsert" => {
            let pid = local_project_id
                .map(|p| p.0)
                .or_else(|| optional_str(&payload, "projectId").map(ToOwned::to_owned))
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "projectId is required")
                })?;
            let val = payload.get("project").unwrap_or(&payload);
            let ack = ns
                .flock(workspace_flock_id(&workspace_id))
                .batch(vec![flock_put(&["project", &pid], val)?], None)
                .await
                .map_err(crate::error::map_client_err)?;
            drop(runtime.event_bus().emit(ClientEventKind::Catalog(
                CatalogEvent::SessionListUpdated {
                    workspace_id: workspace_id.clone(),
                },
            )));
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "projectId": pid,
                "txId": ack.tx_id.0,
            }))
        }
        "delete" => {
            let pid = local_project_id
                .map(|p| p.0)
                .or_else(|| optional_str(&payload, "projectId").map(ToOwned::to_owned))
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "projectId is required")
                })?;
            let ack = ns
                .flock(workspace_flock_id(&workspace_id))
                .batch(vec![flock_delete(&["project", &pid])], None)
                .await
                .map_err(crate::error::map_client_err)?;
            drop(runtime.event_bus().emit(ClientEventKind::Catalog(
                CatalogEvent::SessionListUpdated {
                    workspace_id: workspace_id.clone(),
                },
            )));
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "projectId": pid,
                "deleted": true,
                "txId": ack.tx_id.0,
            }))
        }
        "list_local" => {
            let mid = MachineId(require_str(&payload, "machineId")?.to_string());
            let entries = ns
                .flock(machine_flock_id(&workspace_id, &mid))
                .scan(
                    FlockScanQuery {
                        prefix: Some(flock_key(&["localProject"])),
                        ..FlockScanQuery::default()
                    },
                    ReadMode::PullOnce,
                )
                .await
                .map_err(crate::error::map_client_err)?;
            let projects: Vec<Value> = entries
                .into_iter()
                .filter_map(|e| json_from_wire_value(e.value).ok())
                .collect();
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "machineId": mid.0,
                "projects": projects,
            }))
        }
        "upsert_local" => {
            let mid = MachineId(require_str(&payload, "machineId")?.to_string());
            let pid = local_project_id
                .map(|p| p.0)
                .or_else(|| optional_str(&payload, "localProjectId").map(ToOwned::to_owned))
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "localProjectId is required")
                })?;
            let val = payload.get("project").unwrap_or(&payload);
            let ack = ns
                .flock(machine_flock_id(&workspace_id, &mid))
                .batch(vec![flock_put(&["localProject", &pid], val)?], None)
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "machineId": mid.0,
                "localProjectId": pid,
                "txId": ack.tx_id.0,
            }))
        }
        "delete_local" => {
            let mid = MachineId(require_str(&payload, "machineId")?.to_string());
            let pid = local_project_id
                .map(|p| p.0)
                .or_else(|| optional_str(&payload, "localProjectId").map(ToOwned::to_owned))
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "localProjectId is required")
                })?;
            let ack = ns
                .flock(machine_flock_id(&workspace_id, &mid))
                .batch(vec![flock_delete(&["localProject", &pid])], None)
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "machineId": mid.0,
                "localProjectId": pid,
                "deleted": true,
                "txId": ack.tx_id.0,
            }))
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unsupported project action '{other}'"),
        )),
    }
}

async fn execute_schedule(
    runtime: &LodyClientRuntime,
    action: &str,
    workspace_id: WorkspaceId,
    schedule_id: Option<String>,
    payload: Value,
) -> PortResult<ClientReply> {
    let ns = runtime.open_namespace(&workspace_id).await?;
    let sr = ns.flock(schedule_registry_flock_id(&workspace_id));
    match action {
        "list" => {
            let tombstones: std::collections::BTreeSet<String> = sr
                .scan(
                    FlockScanQuery {
                        prefix: Some(flock_key(&["tombstone"])),
                        ..FlockScanQuery::default()
                    },
                    ReadMode::PullOnce,
                )
                .await
                .map_err(crate::error::map_client_err)?
                .into_iter()
                .filter_map(|e| flock_entry_key_strings(&e).get(1).cloned())
                .collect();
            let rows = sr
                .scan(
                    FlockScanQuery {
                        prefix: Some(flock_key(&["schedule"])),
                        ..FlockScanQuery::default()
                    },
                    ReadMode::PullOnce,
                )
                .await
                .map_err(crate::error::map_client_err)?;
            let mut schedules = Vec::new();
            for row in rows {
                let keys = flock_entry_key_strings(&row);
                if let Some(id) = keys.get(1)
                    && !tombstones.contains(id)
                    && let Ok(v) = json_from_wire_value(row.value)
                {
                    schedules.push(v);
                }
            }
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "schedules": schedules,
            }))
        }
        "get" => {
            let sid = schedule_id
                .as_deref()
                .or_else(|| optional_str(&payload, "scheduleId"))
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "scheduleId is required")
                })?;
            let tomb = sr
                .get(flock_key(&["tombstone", sid]), ReadMode::PullOnce)
                .await
                .map_err(crate::error::map_client_err)?;
            if tomb.found {
                return json_reply(json!({
                    "workspaceId": workspace_id.0,
                    "scheduleId": sid,
                    "schedule": null,
                }));
            }
            let res = sr
                .get(flock_key(&["schedule", sid]), ReadMode::PullOnce)
                .await
                .map_err(crate::error::map_client_err)?;
            let schedule = if res.found {
                Some(json_from_wire_value(
                    loro_repo_client::loro_repo_types::WireValue(res.value),
                )?)
            } else {
                None
            };
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "scheduleId": sid,
                "schedule": schedule,
            }))
        }
        "upsert" => {
            let sid = schedule_id
                .as_deref()
                .or_else(|| optional_str(&payload, "scheduleId"))
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "scheduleId is required")
                })?;
            let def = payload.get("schedule").unwrap_or(&payload);
            let sr_ack = sr
                .batch(vec![flock_put(&["schedule", sid], def)?], None)
                .await
                .map_err(crate::error::map_client_err)?;
            let patch = wire_patch_from_ops(json!([
                { "op": "set", "path": ["definition"], "value": def }
            ]))?;
            let doc_ack = ns
                .doc(schedule_doc_id(sid), None)
                .apply_patch(patch.0, None)
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "scheduleId": sid,
                "txId": sr_ack.tx_id.0.max(doc_ack.tx_id.0),
            }))
        }
        "pause" | "resume" => {
            let sid = schedule_id
                .as_deref()
                .or_else(|| optional_str(&payload, "scheduleId"))
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "scheduleId is required")
                })?;
            let enabled = action == "resume";
            let res = sr
                .get(flock_key(&["schedule", sid]), ReadMode::PullOnce)
                .await
                .map_err(crate::error::map_client_err)?;
            if !res.found {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    format!("schedule '{sid}' not found"),
                ));
            }
            let mut record =
                json_from_wire_value(loro_repo_client::loro_repo_types::WireValue(res.value))?;
            if let Some(obj) = record.as_object_mut() {
                obj.insert("enabled".to_string(), Value::Bool(enabled));
            }
            let ack = sr
                .batch(vec![flock_put(&["schedule", sid], &record)?], None)
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "scheduleId": sid,
                "enabled": enabled,
                "txId": ack.tx_id.0,
            }))
        }
        "propose" | "propose_edit" => {
            let request_id = require_str(&payload, "requestId")?;
            let invoking_session = require_str(&payload, "invokingSessionId")?;
            let proposal_id = format!("prop-{invoking_session}-{request_id}");
            let ack = sr
                .batch(
                    vec![
                        flock_put(&["proposal", &proposal_id], &payload)?,
                        flock_put(
                            &["proposalByRequest", invoking_session, request_id],
                            &json!({ "proposalId": proposal_id, "status": "pending_confirmation" }),
                        )?,
                    ],
                    None,
                )
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "proposalId": proposal_id,
                "status": "pending_confirmation",
                "txId": ack.tx_id.0,
            }))
        }
        "delete" => {
            let sid = schedule_id
                .as_deref()
                .or_else(|| optional_str(&payload, "scheduleId"))
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "scheduleId is required")
                })?;
            let ack = sr
                .batch(
                    vec![flock_put(
                        &["tombstone", sid],
                        &json!({ "deletedAtMs": runtime.clock().now_epoch_ms().as_u64() }),
                    )?],
                    None,
                )
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "scheduleId": sid,
                "deleted": true,
                "txId": ack.tx_id.0,
            }))
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unsupported schedule action '{other}'"),
        )),
    }
}

async fn execute_automation(
    runtime: &LodyClientRuntime,
    action: &str,
    workspace_id: WorkspaceId,
    automation_id: Option<String>,
    payload: Value,
) -> PortResult<ClientReply> {
    let ns = runtime.open_namespace(&workspace_id).await?;
    let flock = ns.flock(automation_flock_id(&workspace_id));
    match action {
        "list" => {
            let rows = flock
                .scan(
                    FlockScanQuery {
                        prefix: Some(flock_key(&["automation"])),
                        ..FlockScanQuery::default()
                    },
                    ReadMode::PullOnce,
                )
                .await
                .map_err(crate::error::map_client_err)?;
            let automations: Vec<Value> = rows
                .into_iter()
                .filter_map(|e| json_from_wire_value(e.value).ok())
                .collect();
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "automations": automations,
            }))
        }
        "get" => {
            let aid = automation_id
                .as_deref()
                .or_else(|| optional_str(&payload, "automationId"))
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "automationId is required")
                })?;
            let res = flock
                .get(flock_key(&["automation", aid]), ReadMode::PullOnce)
                .await
                .map_err(crate::error::map_client_err)?;
            let automation = if res.found {
                Some(json_from_wire_value(
                    loro_repo_client::loro_repo_types::WireValue(res.value),
                )?)
            } else {
                None
            };
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "automationId": aid,
                "automation": automation,
            }))
        }
        "register" | "upsert" => {
            let aid = automation_id
                .as_deref()
                .or_else(|| optional_str(&payload, "automationId"))
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "automationId is required")
                })?;
            let ack = flock
                .batch(vec![flock_put(&["automation", aid], &payload)?], None)
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "automationId": aid,
                "txId": ack.tx_id.0,
            }))
        }
        "delete" => {
            let aid = automation_id
                .as_deref()
                .or_else(|| optional_str(&payload, "automationId"))
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "automationId is required")
                })?;
            let ack = flock
                .batch(vec![flock_delete(&["automation", aid])], None)
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "automationId": aid,
                "deleted": true,
                "txId": ack.tx_id.0,
            }))
        }
        "list_receipts" => {
            let prefix = match automation_id
                .as_deref()
                .or_else(|| optional_str(&payload, "automationId"))
            {
                Some(aid) => flock_key(&["receipt", aid]),
                None => flock_key(&["receipt"]),
            };
            let rows = flock
                .scan(
                    FlockScanQuery {
                        prefix: Some(prefix),
                        ..FlockScanQuery::default()
                    },
                    ReadMode::PullOnce,
                )
                .await
                .map_err(crate::error::map_client_err)?;
            let receipts: Vec<Value> = rows
                .into_iter()
                .filter_map(|e| json_from_wire_value(e.value).ok())
                .collect();
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "receipts": receipts,
            }))
        }
        "record_receipt" => {
            let aid = automation_id
                .as_deref()
                .or_else(|| optional_str(&payload, "automationId"))
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "automationId is required")
                })?;
            let receipt_id = require_str(&payload, "receiptId")?;
            let ack = flock
                .batch(
                    vec![flock_put(&["receipt", aid, receipt_id], &payload)?],
                    None,
                )
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "automationId": aid,
                "receiptId": receipt_id,
                "txId": ack.tx_id.0,
            }))
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unsupported automation action '{other}'"),
        )),
    }
}

async fn execute_machine(
    runtime: &LodyClientRuntime,
    action: &str,
    workspace_id: Option<WorkspaceId>,
    machine_id: Option<MachineId>,
    payload: Value,
) -> PortResult<ClientReply> {
    authorize_zero_key_action("machine", action, ADMITTED_MACHINE_ACTIONS)?;
    match action {
        "register" => {
            let ws_id = require_workspace_id(runtime, workspace_id)?;
            drop(runtime.enforce_workspace_gate(&ws_id).await?);
            let mid = require_machine_id(machine_id, &payload)?;
            runtime
                .control_backend()
                .auth_and_access()
                .register_machine(&ws_id, &mid)
                .await?;
            json_reply(json!({
                "workspaceId": ws_id.0,
                "machineId": mid.0,
                "registered": true,
            }))
        }
        "verify_access" => {
            let ws_id = require_workspace_id(runtime, workspace_id)?;
            drop(runtime.enforce_workspace_gate(&ws_id).await?);
            let requester = UserId(require_str(&payload, "requesterUserId")?.to_string());
            let mid = machine_id
                .or_else(|| optional_str(&payload, "machineId").map(|s| MachineId(s.to_string())));
            let decision = runtime
                .control_backend()
                .auth_and_access()
                .verify_machine_access(&MachineAccessCheck {
                    workspace_id: ws_id.clone(),
                    requester_user_id: requester,
                    machine_id: mid,
                    local_project_id: optional_str(&payload, "localProjectId")
                        .map(|s| LocalProjectId(s.to_string())),
                })
                .await?;
            json_reply(json!({
                "workspaceId": ws_id.0,
                "decision": decision,
            }))
        }
        "read_agent_configs" | "read_acp_capabilities" | "list_state" => {
            let ws_id = require_workspace_id(runtime, workspace_id)?;
            let ns = runtime.open_namespace(&ws_id).await?;
            let mid = require_machine_id(machine_id, &payload)?;
            let prefix = match action {
                "read_agent_configs" => Some(flock_key(&["agentConfig"])),
                "read_acp_capabilities" => Some(flock_key(&["acpCapability"])),
                _ => None,
            };
            let rows = ns
                .flock(machine_flock_id(&ws_id, &mid))
                .scan(
                    FlockScanQuery {
                        prefix,
                        ..FlockScanQuery::default()
                    },
                    ReadMode::PullOnce,
                )
                .await
                .map_err(crate::error::map_client_err)?;
            let items: Vec<Value> = rows
                .into_iter()
                .filter_map(|e| {
                    let keys = flock_entry_key_strings(&e);
                    json_from_wire_value(e.value)
                        .ok()
                        .map(|v| json!({ "key": keys, "value": v }))
                })
                .collect();
            json_reply(json!({
                "workspaceId": ws_id.0,
                "machineId": mid.0,
                "entries": items,
            }))
        }
        "read_presence" => {
            let ws_id = require_workspace_id(runtime, workspace_id)?;
            let ns = runtime.open_namespace(&ws_id).await?;
            let entries = ns
                .ephemeral(
                    loro_repo_client::loro_repo_types::RoomKey::meta(),
                    "presence",
                )
                .read()
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": ws_id.0,
                "entries": entries,
            }))
        }
        "set_presence" => {
            let ws_id = require_workspace_id(runtime, workspace_id)?;
            let ns = runtime.open_namespace(&ws_id).await?;
            let mid = require_machine_id(machine_id, &payload)?;
            let value = payload.get("value").unwrap_or(&payload);
            let ttl_ms = payload
                .get("ttlMs")
                .and_then(Value::as_u64)
                .unwrap_or(90_000);
            ns.ephemeral(
                loro_repo_client::loro_repo_types::RoomKey::meta(),
                "presence",
            )
            .set(
                &mid.0,
                Some(wire_value_from_json(value)?.0),
                EphemeralSetOpts {
                    connection_bound: true,
                    ttl_ms,
                },
            )
            .await
            .map_err(crate::error::map_client_err)?;
            Ok(ClientReply::Accepted)
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unsupported machine action '{other}'"),
        )),
    }
}

async fn execute_e2ee(
    runtime: &LodyClientRuntime,
    action: &str,
    workspace_id: WorkspaceId,
    payload: Value,
) -> PortResult<ClientReply> {
    let Some(parsed) = E2eeAction::parse_wire(action) else {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("e2ee action '{action}' is forbidden on zero-key client"),
        ));
    };
    match parsed {
        E2eeAction::PinSecurityMode => {
            let mode = parse_security_mode(&payload)?;
            runtime.pin_workspace_mode(&workspace_id, &mode)?;
            Ok(ClientReply::Accepted)
        }
        E2eeAction::Status => {
            match runtime
                .e2ee_engine()
                .execute_e2ee_command(&workspace_id, parsed.as_str(), payload)
                .await
            {
                Ok(reply) => Ok(reply),
                Err(err) if err.kind == PortErrorKind::CapabilityUnavailable => {
                    let mode = runtime.e2ee_engine().workspace_security_mode(&workspace_id);
                    json_reply(json!({
                        "workspaceId": workspace_id.0,
                        "securityMode": mode,
                    }))
                }
                Err(err) => Err(err),
            }
        }
        E2eeAction::GetState
        | E2eeAction::CreateGroup
        | E2eeAction::SyncLedger
        | E2eeAction::SyncEnvelopes
        | E2eeAction::PairInitiate
        | E2eeAction::PairApprove
        | E2eeAction::PairComplete
        | E2eeAction::PairListPending
        | E2eeAction::PairWithdraw
        | E2eeAction::PairDecline
        | E2eeAction::InviteMember
        | E2eeAction::AdmitMember
        | E2eeAction::RotateEpoch
        | E2eeAction::ResumePendingRotations
        | E2eeAction::RevokeDevice
        | E2eeAction::RemoveMember
        | E2eeAction::ListDevices
        | E2eeAction::WriteDeviceNote
        | E2eeAction::ExportNotificationKeys
        | E2eeAction::RpcSecretSend
        | E2eeAction::AgentConfig
        | E2eeAction::VaultCreate
        | E2eeAction::VaultUnlock
        | E2eeAction::VaultAddSlot
        | E2eeAction::VaultRemoveSlot
        | E2eeAction::RewrapKek
        | E2eeAction::Lock
        | E2eeAction::Unlock
        | E2eeAction::CompletePendingWipe
        | E2eeAction::ResetRevokedIdentity
        | E2eeAction::SecurityCode
        | E2eeAction::DesktopPrepareCreation
        | E2eeAction::DesktopRecordCreated
        | E2eeAction::DesktopOpen
        | E2eeAction::DesktopClose
        | E2eeAction::DesktopStatus
        | E2eeAction::DesktopRefresh
        | E2eeAction::DesktopReadIdentity
        | E2eeAction::DesktopUpgradeHalt
        | E2eeAction::DesktopIngestLedgerRecords
        | E2eeAction::DesktopLedgerView
        | E2eeAction::DesktopResetIdentity
        | E2eeAction::DesktopContentStreamsToken
        | E2eeAction::DesktopPrivate
        | E2eeAction::DesktopSeal
        | E2eeAction::DesktopOpenContent
        | E2eeAction::DesktopPrepareDispatch
        | E2eeAction::DesktopAcceptDispatchResponse
        | E2eeAction::DesktopPrepareFeatureRpc
        | E2eeAction::DesktopAcceptFeatureRpcResponse
        | E2eeAction::DesktopSignPermissionResponse
        | E2eeAction::DesktopSignScheduleDeclaration
        | E2eeAction::DesktopSignForkClaimResolution
        | E2eeAction::DesktopPrepareLocalAgent
        | E2eeAction::DesktopAdmitLocalAgent
        | E2eeAction::DesktopResetLocalAgent
        | E2eeAction::DesktopRequestAccountPairing
        | E2eeAction::DesktopAccountPairingRequest
        | E2eeAction::DesktopCancelAccountPairing
        | E2eeAction::DesktopAccountPairingCode
        | E2eeAction::DesktopInspectAccountPairing
        | E2eeAction::DesktopApproveAccountPairing
        | E2eeAction::DesktopDeclineAccountPairing
        | E2eeAction::DesktopManagementState
        | E2eeAction::DesktopUpdateKeys
        | E2eeAction::DesktopRevokeDevice
        | E2eeAction::DesktopRevokeDeviceAndRotate
        | E2eeAction::DesktopCreateMemberInvitation
        | E2eeAction::DesktopRevokeMemberInvitation
        | E2eeAction::DesktopPrepareMemberJoin
        | E2eeAction::DesktopClaimMemberJoin
        | E2eeAction::DesktopPendingMemberJoin
        | E2eeAction::DesktopCancelPendingMemberJoin
        | E2eeAction::DesktopMemberJoinRequests
        | E2eeAction::DesktopApproveMemberJoin
        | E2eeAction::DesktopRejectMemberJoin
        | E2eeAction::DesktopMemberKeyDeliveries
        | E2eeAction::DesktopRetryMemberKeyDelivery
        | E2eeAction::DesktopRemoveMember
        | E2eeAction::DesktopSetMemberRole
        | E2eeAction::DesktopTransferOwnership
        | E2eeAction::DesktopRecoveryReplacementPlan
        | E2eeAction::DesktopRecentAccountSecurityEvents
        | E2eeAction::DesktopRecoveryPasskeyAvailable
        | E2eeAction::DesktopRecoveryPasskeyDefaultLabel
        | E2eeAction::DesktopCreateRecoveryVault
        | E2eeAction::DesktopSaveRecoveryVaultFile
        | E2eeAction::DesktopSetRecoveryPassword
        | E2eeAction::DesktopRemoveRecoveryPassword
        | E2eeAction::DesktopSetupWorkspaceRecovery
        | E2eeAction::DesktopSetupRecoveryForWorkspaces
        | E2eeAction::DesktopListRecoveryPasskeys
        | E2eeAction::DesktopAddRecoveryPasskey
        | E2eeAction::DesktopRemoveRecoveryPasskey
        | E2eeAction::DesktopBeginRecoveryReplacement
        | E2eeAction::DesktopReplaceRecoveryVault
        | E2eeAction::DesktopContinueRecoveryReplacement
        | E2eeAction::DesktopAbandonRecoveryReplacement
        | E2eeAction::DesktopInspectRecoveryFile
        | E2eeAction::DesktopRestoreFromRecoveryFile
        | E2eeAction::DesktopReadMachineSharing
        | E2eeAction::DesktopUpdateMachineSharing
        | E2eeAction::DesktopBeginRemoteMachinePairing
        | E2eeAction::DesktopInspectRemoteMachinePairing
        | E2eeAction::DesktopApproveRemoteMachinePairing
        | E2eeAction::DesktopCancelRemoteMachinePairing => {
            match runtime
                .e2ee_engine()
                .execute_e2ee_command(&workspace_id, parsed.as_str(), payload)
                .await
            {
                Ok(reply) => Ok(reply),
                Err(err) if err.kind == PortErrorKind::CapabilityUnavailable => {
                    let mode = runtime.e2ee_engine().workspace_security_mode(&workspace_id);
                    if matches!(mode, WorkspaceSecurityMode::Encrypted { .. }) {
                        drop(runtime.enforce_workspace_gate(&workspace_id).await?);
                    }
                    Err(err)
                }
                Err(err) => Err(err),
            }
        }
    }
}

async fn execute_extended(
    runtime: &LodyClientRuntime,
    namespace: &str,
    action: &str,
    _schema_version: u32,
    payload: Value,
) -> PortResult<ClientReply> {
    match namespace {
        "catalog" => {
            let ws_id = crate::runtime::payload_workspace_id(&payload);
            let mapped = match action {
                "snapshot" | "sessions" => "list_catalog",
                other => other,
            };
            execute_workspace(runtime, mapped, ws_id, payload).await
        }
        "message" => {
            let ws_id =
                require_workspace_id(runtime, crate::runtime::payload_workspace_id(&payload))?;
            let sid = optional_str(&payload, "sessionId").map(|s| SessionId(s.to_string()));
            let tid = optional_str(&payload, "turnId").map(|s| TurnId(s.to_string()));
            let mapped = match action {
                "send" => "send_message",
                other => other,
            };
            execute_session(runtime, mapped, ws_id, sid, tid, payload).await
        }
        "search" => execute_search(runtime, action, payload).await,
        "preview" => execute_preview(runtime, action, payload).await,
        "settings" => execute_settings(runtime, action, payload).await,
        "client" | "mobile" => execute_client_meta(runtime, action, payload).await,
        "runtime" => execute_runtime(runtime, action, payload).await,
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unsupported extended namespace '{other}' action '{action}'"),
        )),
    }
}

async fn execute_search(
    runtime: &LodyClientRuntime,
    action: &str,
    payload: Value,
) -> PortResult<ClientReply> {
    let ws_id = require_workspace_id(runtime, crate::runtime::payload_workspace_id(&payload))?;
    let ns = runtime.open_namespace(&ws_id).await?;
    let index_name = optional_str(&payload, "index").unwrap_or("workspace");
    let handle = ns.text_index(index_name);
    match action {
        "query" => {
            let query = optional_str(&payload, "query").unwrap_or("");
            let limit = payload
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok());
            let cursor = optional_str(&payload, "cursor").map(ToOwned::to_owned);
            let res = handle
                .query(
                    query,
                    TextIndexQueryOpts {
                        limit,
                        cursor,
                        ..TextIndexQueryOpts::default()
                    },
                )
                .await
                .map_err(crate::error::map_client_err)?;
            let session_matches = runtime
                .catalog_sync()
                .get_workspace(&ws_id)
                .map(|c| c.search_session_ids(query))
                .unwrap_or_default();
            json_reply(json!({
                "workspaceId": ws_id.0,
                "index": index_name,
                "groups": res.groups,
                "nextCursor": res.next_cursor,
                "status": res.status,
                "sessionMatches": session_matches,
            }))
        }
        "define_index" => {
            let def: TextIndexDefinition =
                serde_json::from_value(payload.get("definition").cloned().unwrap_or(payload))
                    .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
            handle
                .define(def)
                .await
                .map_err(crate::error::map_client_err)?;
            Ok(ClientReply::Accepted)
        }
        "status" => {
            let status = handle
                .status()
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": ws_id.0,
                "index": index_name,
                "status": status,
            }))
        }
        "drop_index" => {
            handle
                .drop_index()
                .await
                .map_err(crate::error::map_client_err)?;
            Ok(ClientReply::Accepted)
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unsupported search action '{other}'"),
        )),
    }
}

async fn execute_preview(
    runtime: &LodyClientRuntime,
    action: &str,
    payload: Value,
) -> PortResult<ClientReply> {
    let ws_id = require_workspace_id(runtime, crate::runtime::payload_workspace_id(&payload))?;
    match action {
        "issue_ice_servers" => {
            drop(runtime.enforce_workspace_gate(&ws_id).await?);
            let backend = runtime.control_backend();
            let port = backend
                .preview_tunnel()
                .ok_or_else(|| PortError::capability_unavailable("preview_tunnel"))?;
            let requester = UserId(require_str(&payload, "requesterUserId")?.to_string());
            let mid = optional_str(&payload, "machineId").map(|s| MachineId(s.to_string()));
            let servers = port
                .issue_ice_servers(&MachineAccessCheck {
                    workspace_id: ws_id.clone(),
                    requester_user_id: requester,
                    machine_id: mid,
                    local_project_id: None,
                })
                .await?;
            json_reply(json!({ "workspaceId": ws_id.0, "iceServers": servers }))
        }
        "comments_list" => {
            let ns = runtime.open_namespace(&ws_id).await?;
            let target_id = require_str(&payload, "targetId")?;
            let snap = ns
                .doc(preview_comment_doc_id(target_id), None)
                .read(
                    wire_path_from_segments(&[json!("comments")])?.0,
                    ReadMode::PullOnce,
                )
                .await
                .map_err(crate::error::map_client_err)?;
            let comments =
                json_from_wire_value(loro_repo_client::loro_repo_types::WireValue(snap.value))?;
            json_reply(json!({
                "workspaceId": ws_id.0,
                "targetId": target_id,
                "comments": comments,
            }))
        }
        "comments_add" => {
            let ns = runtime.open_namespace(&ws_id).await?;
            let target_id = require_str(&payload, "targetId")?;
            let comment = payload.get("comment").ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "payload.comment is required")
            })?;
            let doc = ns.doc(preview_comment_doc_id(target_id), None);
            let existing = doc
                .read(
                    wire_path_from_segments(&[json!("comments")])?.0,
                    ReadMode::PullOnce,
                )
                .await
                .map_err(crate::error::map_client_err)?;
            let len =
                json_from_wire_value(loro_repo_client::loro_repo_types::WireValue(existing.value))?
                    .as_array()
                    .map_or(0, Vec::len);
            let patch = wire_patch_from_ops(json!([
                {
                    "op": "arr_splice",
                    "path": ["comments"],
                    "at": len,
                    "del": 0,
                    "items": [comment]
                }
            ]))?;
            let ack = doc
                .apply_patch(patch.0, None)
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": ws_id.0,
                "targetId": target_id,
                "txId": ack.tx_id.0,
            }))
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unsupported preview action '{other}'"),
        )),
    }
}

async fn execute_settings(
    runtime: &LodyClientRuntime,
    action: &str,
    payload: Value,
) -> PortResult<ClientReply> {
    let ws_id = require_workspace_id(runtime, crate::runtime::payload_workspace_id(&payload))?;
    match action {
        "get" => {
            let ns = runtime.open_namespace(&ws_id).await?;
            let key = require_str(&payload, "key")?;
            let res = ns
                .flock(settings_flock_id(&ws_id))
                .get(flock_key(&["setting", key]), ReadMode::PullOnce)
                .await
                .map_err(crate::error::map_client_err)?;
            let value = if res.found {
                Some(json_from_wire_value(
                    loro_repo_client::loro_repo_types::WireValue(res.value),
                )?)
            } else {
                None
            };
            json_reply(json!({
                "workspaceId": ws_id.0,
                "key": key,
                "value": value,
            }))
        }
        "set" => {
            let ns = runtime.open_namespace(&ws_id).await?;
            let key = require_str(&payload, "key")?;
            let value = payload.get("value").unwrap_or(&Value::Null);
            let ack = ns
                .flock(settings_flock_id(&ws_id))
                .batch(vec![flock_put(&["setting", key], value)?], None)
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": ws_id.0,
                "key": key,
                "txId": ack.tx_id.0,
            }))
        }
        "delete" => {
            let ns = runtime.open_namespace(&ws_id).await?;
            let key = require_str(&payload, "key")?;
            let ack = ns
                .flock(settings_flock_id(&ws_id))
                .batch(vec![flock_delete(&["setting", key])], None)
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": ws_id.0,
                "key": key,
                "deleted": true,
                "txId": ack.tx_id.0,
            }))
        }
        "register_push_device" => {
            drop(runtime.enforce_workspace_gate(&ws_id).await?);
            let backend = runtime.control_backend();
            let port = backend
                .notifications()
                .ok_or_else(|| PortError::capability_unavailable("notifications"))?;
            let reg = PushDeviceRegistration {
                platform: require_str(&payload, "platform")?.to_string(),
                device_token: require_str(&payload, "deviceToken")?.to_string(),
                machine_id: optional_str(&payload, "machineId").map(|s| MachineId(s.to_string())),
            };
            port.register_push_device(&reg).await?;
            Ok(ClientReply::Accepted)
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unsupported settings action '{other}'"),
        )),
    }
}

async fn execute_client_meta(
    runtime: &LodyClientRuntime,
    action: &str,
    payload: Value,
) -> PortResult<ClientReply> {
    let backend = runtime.control_backend();
    let profile = backend.profile();
    match action {
        "capabilities" | "status" => json_reply(json!({
            "serverId": profile.server_id.as_str(),
            "readOnlyOffline": runtime.read_only_offline(),
            "active": runtime.is_foreground_active(),
            "activeWorkspace": runtime.active_workspace(),
            "attachedWorkspaces": runtime.attached_workspaces(),
            "ready": runtime.is_started(),
            "e2eeMode": runtime.e2ee_engine().engine_mode_name(),
        })),
        "set_foreground_active" => {
            let active = payload
                .get("active")
                .and_then(Value::as_bool)
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "payload.active is required")
                })?;
            runtime.set_foreground_active(active)?;
            drop(
                runtime
                    .event_bus()
                    .emit(ClientEventKind::Status(ClientStatus::Ready {
                        active_workspace: runtime.active_workspace(),
                    })),
            );
            json_reply(json!({ "active": active }))
        }
        "diagnostics" => {
            let ws_id =
                require_workspace_id(runtime, crate::runtime::payload_workspace_id(&payload))?;
            let ns = runtime.open_namespace(&ws_id).await?;
            let diag = ns
                .diagnostics()
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(
                serde_json::to_value(diag)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
            )
        }
        "remote_status" => {
            let ws_id =
                require_workspace_id(runtime, crate::runtime::payload_workspace_id(&payload))?;
            let ns = runtime.open_namespace(&ws_id).await?;
            let statuses = ns
                .remote_status(optional_str(&payload, "remoteId"))
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": ws_id.0,
                "statuses": statuses,
            }))
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unsupported client action '{other}'"),
        )),
    }
}

async fn execute_runtime(
    runtime: &LodyClientRuntime,
    action: &str,
    payload: Value,
) -> PortResult<ClientReply> {
    let ws_id = crate::runtime::payload_workspace_id(&payload);
    let data = runtime
        .runtime_call(ws_id.as_ref(), action, payload)
        .await?;
    json_reply(data)
}
