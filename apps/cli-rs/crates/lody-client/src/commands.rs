use crate::port::{
    CatalogEvent, ClientCommand, ClientEventKind, ClientReply, ClientStatus, SessionEvent,
};
use crate::projection::collect_search_terms;
use crate::rooms::{
    automation_flock_id, flock_delete, flock_entry_key_strings, flock_key, flock_put,
    is_incompatible_root_client_error, is_path_not_found_client_error, json_from_wire_value,
    machine_flock_id, preview_comment_doc_id, schedule_doc_id, schedule_registry_flock_id,
    session_doc, session_doc_id, session_presence_room, session_roost_id, settings_flock_id,
    wire_patch_from_ops, wire_path_from_segments, wire_value_from_json, workspace_flock_id,
};
use crate::runtime::LodyClientRuntime;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_core::{PushDeviceRegistration, SessionSharePublishRequest};
use lody_ports::{
    LocalProjectId, MachineAccessCheck, MachineId, PortError, PortErrorKind, PortResult, SessionId,
    TurnId, UserId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::repo_meta::{
    RepoMetaSnapshot, mark_doc_deleted, set_doc_meta_field, upsert_doc,
};
use loro_repo_client::loro_repo_types::{
    ClientRequest, FlockEntry, FlockReadBudget, FlockReadSelector, FlockScanQuery, RepoError,
    RoomKey, RoostBatchWrite, RoostQuery, RpcResult, TextIndexDefinition, TxId, WireValue,
    WritePrecondition,
};
use loro_repo_client::{
    ClientError, EphemeralSetOpts, ReadMode, RoostWriteBatchOpts, TextIndexQueryOpts,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const REPLY_SCHEMA_VERSION: u32 = 1;
const SESSION_DOC_CAS_RETRIES: usize = 8;

fn is_precondition_failed(err: &ClientError) -> bool {
    matches!(err, ClientError::Rpc(RepoError::PreconditionFailed { .. }))
}

async fn ensure_session_doc_created(
    doc: &loro_repo_client::DocHandle,
    session_id: &SessionId,
) -> PortResult<TxId> {
    let root_path = wire_path_from_segments(&[])?.0;
    for attempt in 0..SESSION_DOC_CAS_RETRIES {
        let snap = doc
            .read(root_path.clone(), ReadMode::PullOnce)
            .await
            .map_err(crate::error::map_client_err)?;
        let root_val =
            json_from_wire_value(loro_repo_client::loro_repo_types::WireValue(snap.value))?;
        let mut ops = Vec::new();
        match root_val.get("meta").and_then(Value::as_object) {
            None => ops.push(json!({
                "op": "set",
                "path": ["meta"],
                "value": { "sessionId": session_id.0, "queuePaused": false }
            })),
            Some(meta) => {
                if meta.get("sessionId").is_none_or(Value::is_null) {
                    ops.push(json!({
                        "op": "set",
                        "path": ["meta", "sessionId"],
                        "value": session_id.0
                    }));
                }
                if meta.get("queuePaused").is_none_or(Value::is_null) {
                    ops.push(json!({
                        "op": "set",
                        "path": ["meta", "queuePaused"],
                        "value": false
                    }));
                }
            }
        }
        if root_val.get("mq").is_none_or(Value::is_null) {
            ops.push(json!({ "op": "set", "path": ["mq"], "value": [] }));
        }
        if root_val.get("control").is_none_or(Value::is_null) {
            ops.push(json!({ "op": "set", "path": ["control"], "value": {} }));
        }
        if ops.is_empty() {
            return Ok(snap.tx_id);
        }
        let patch = wire_patch_from_ops(Value::Array(ops))?;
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
        "session create conflicted after bounded CAS retries",
    ))
}

struct SessionMetaState {
    room_tx_id: TxId,
    snapshot: RepoMetaSnapshot,
}

struct EnqueueMqOutcome {
    tx_id: TxId,
    check_meta_publish: bool,
}

fn mq_item_turn_id(item: &Value) -> Option<&str> {
    item.get("turnId")
        .or_else(|| item.get("userTurnId"))
        .and_then(Value::as_str)
}

fn mq_item_matches_turn_id(item: &Value, turn_id: &TurnId) -> bool {
    item.get("turnId").and_then(Value::as_str) == Some(turn_id.0.as_str())
        || item.get("userTurnId").and_then(Value::as_str) == Some(turn_id.0.as_str())
}

fn history_item_matches_turn_id(item: &Value, turn_id: &TurnId) -> bool {
    mq_item_matches_turn_id(item, turn_id)
        || item.get("id").and_then(Value::as_str) == Some(turn_id.0.as_str())
}

fn normalized_mq_author(item: &Value) -> Option<&str> {
    item.get("authorUserId")
        .or_else(|| item.get("author"))
        .or_else(|| item.get("userId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn same_mq_user_input(existing: &Value, incoming: &Value) -> bool {
    let prompt_matches = match (
        existing
            .get("prompt")
            .and_then(Value::as_str)
            .map(str::trim),
        incoming
            .get("prompt")
            .and_then(Value::as_str)
            .map(str::trim),
    ) {
        (Some(a), Some(b)) => a == b,
        _ => false,
    };
    let blocks_matches = existing.get("inputBlocks").filter(|v| !v.is_null())
        == incoming.get("inputBlocks").filter(|v| !v.is_null());
    let author_matches = normalized_mq_author(existing) == normalized_mq_author(incoming);
    prompt_matches && blocks_matches && author_matches
}

fn same_history_user_input(existing: &Value, incoming: &Value) -> bool {
    let existing_prompt = existing
        .get("prompt")
        .or_else(|| existing.get("text"))
        .and_then(Value::as_str)
        .map(str::trim);
    let incoming_prompt = incoming
        .get("prompt")
        .and_then(Value::as_str)
        .map(str::trim);
    if let (Some(a), Some(b)) = (existing_prompt, incoming_prompt)
        && a != b
    {
        return false;
    }
    if let (Some(a), Some(b)) = (
        normalized_mq_author(existing),
        normalized_mq_author(incoming),
    ) && a != b
    {
        return false;
    }
    if let Some(existing_blocks) = existing.get("inputBlocks").filter(|v| !v.is_null())
        && incoming.get("inputBlocks").filter(|v| !v.is_null()) != Some(existing_blocks)
    {
        return false;
    }
    true
}

fn meta_doc_field_json(meta_snap: &RepoMetaSnapshot, doc_id: &str, field: &str) -> Option<Value> {
    let rec = meta_snap.docs.get(doc_id)?;
    if rec.deleted {
        return None;
    }
    let raw = rec.meta.get(field)?;
    serde_json::to_value(WireValue(raw.clone())).ok()
}

fn meta_doc_string_field(
    meta_snap: &RepoMetaSnapshot,
    doc_id: &str,
    field: &str,
) -> Option<String> {
    meta_doc_field_json(meta_snap, doc_id, field)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn meta_doc_missing_history_contains(
    meta_snap: &RepoMetaSnapshot,
    doc_id: &str,
    turn_id: &TurnId,
) -> bool {
    meta_doc_field_json(meta_snap, doc_id, "missingHistoryUserMsgIds")
        .and_then(|v| v.get(&turn_id.0).and_then(Value::as_bool))
        == Some(true)
}

fn meta_turn_already_accepted_or_terminal(
    meta_snap: &RepoMetaSnapshot,
    doc_id: &str,
    turn_id: &TurnId,
) -> bool {
    let tid = turn_id.0.as_str();
    [
        "lastHandledUserMsgId",
        "settledActivationUserMsgId",
        "processingUserMsgId",
        "lastCanceledTurn",
        "lastMissingHistoryUserMsgId",
        "latestUserMsgId",
    ]
    .into_iter()
    .any(|field| meta_doc_string_field(meta_snap, doc_id, field).as_deref() == Some(tid))
        || meta_doc_missing_history_contains(meta_snap, doc_id, turn_id)
}

async fn read_session_meta_with_tx(
    repo_client: &loro_repo_client::RepoClient,
    namespace_id: &str,
    meta: &loro_repo_client::MetaHandle,
    doc_id: &str,
) -> PortResult<SessionMetaState> {
    let _ = meta
        .read(ReadMode::PullOnce)
        .await
        .map_err(crate::error::map_client_err)?;
    let res = repo_client
        .raw_call(ClientRequest::FlockReadMany {
            namespace: namespace_id.to_owned(),
            room: RoomKey::meta(),
            selectors: vec![
                FlockReadSelector::Key {
                    key: vec![
                        wire_value_from_json(&json!("e"))?,
                        wire_value_from_json(&json!(doc_id))?,
                    ],
                },
                FlockReadSelector::Prefix {
                    prefix: vec![
                        wire_value_from_json(&json!("m"))?,
                        wire_value_from_json(&json!(doc_id))?,
                    ],
                },
            ],
            budget: FlockReadBudget {
                max_rows: 1024,
                max_bytes: 262_144,
            },
        })
        .await
        .map_err(crate::error::map_client_err)?;
    match res {
        RpcResult::FlockReadMany {
            room_tx_id,
            results,
            ..
        } => {
            let live_entries: Vec<FlockEntry> = results
                .into_iter()
                .flatten()
                .filter(|entry| !entry.deleted)
                .map(|entry| FlockEntry {
                    key: entry.key,
                    value: entry.value,
                })
                .collect();
            Ok(SessionMetaState {
                room_tx_id,
                snapshot: RepoMetaSnapshot::from_entries(&live_entries),
            })
        }
        other => Err(PortError::new(
            PortErrorKind::Internal,
            format!("expected flock_read_many for meta, got {other:?}"),
        )),
    }
}

async fn read_session_mq_state(
    doc: &loro_repo_client::DocHandle,
) -> PortResult<(TxId, TxId, Option<Vec<Value>>)> {
    let mq_path = wire_path_from_segments(&[json!("mq")])?.0;
    let root_path = wire_path_from_segments(&[])?.0;
    match doc.read(mq_path, ReadMode::PullOnce).await {
        Ok(snap) => {
            let items = json_from_wire_value(WireValue(snap.value))?
                .as_array()
                .cloned()
                .unwrap_or_default();
            Ok((snap.room_tx_id, snap.tx_id, Some(items)))
        }
        Err(err) if is_path_not_found_client_error(&err) => {
            let root_snap = doc
                .read(root_path, ReadMode::PullOnce)
                .await
                .map_err(crate::error::map_client_err)?;
            let root_val = json_from_wire_value(WireValue(root_snap.value))?;
            let maybe_items = root_val.get("mq").and_then(Value::as_array).cloned();
            Ok((root_snap.room_tx_id, root_snap.tx_id, maybe_items))
        }
        Err(err) => Err(crate::error::map_client_err(err)),
    }
}

async fn read_session_history_items(doc: &loro_repo_client::DocHandle) -> PortResult<Vec<Value>> {
    let history_path = wire_path_from_segments(&[json!("history")])?.0;
    match doc.read(history_path, ReadMode::PullOnce).await {
        Ok(snap) => Ok(json_from_wire_value(WireValue(snap.value))?
            .as_array()
            .cloned()
            .unwrap_or_default()),
        Err(err) if is_path_not_found_client_error(&err) => Ok(Vec::new()),
        Err(err) => Err(crate::error::map_client_err(err)),
    }
}

async fn publish_queued_meta_cas(
    repo_client: &loro_repo_client::RepoClient,
    namespace_id: &str,
    meta: &loro_repo_client::MetaHandle,
    doc: &loro_repo_client::DocHandle,
    doc_id: &str,
    turn_id: &TurnId,
    now_ms: u64,
) -> PortResult<bool> {
    for attempt in 0..SESSION_DOC_CAS_RETRIES {
        let meta_state = read_session_meta_with_tx(repo_client, namespace_id, meta, doc_id).await?;
        if meta_turn_already_accepted_or_terminal(&meta_state.snapshot, doc_id, turn_id) {
            return Ok(false);
        }
        let (_, _, mq_state) = read_session_mq_state(doc).await?;
        let is_still_tail = mq_state.is_some_and(|items| {
            items.last().and_then(mq_item_turn_id) == Some(turn_id.0.as_str())
        });
        if !is_still_tail {
            return Ok(false);
        }
        let pre = WritePrecondition::Cas {
            expected_room_tx_id: meta_state.room_tx_id,
        };
        match meta
            .batch(
                vec![
                    set_doc_meta_field(
                        doc_id,
                        "latestUserMsgId",
                        wire_value_from_json(&Value::String(turn_id.0.clone()))?,
                    ),
                    set_doc_meta_field(
                        doc_id,
                        "messageQueueUpdatedAt",
                        wire_value_from_json(&json!(now_ms))?,
                    ),
                ],
                Some(pre),
            )
            .await
        {
            Ok(_ack) => return Ok(true),
            Err(err) if is_precondition_failed(&err) && attempt + 1 < SESSION_DOC_CAS_RETRIES => {
                continue;
            }
            Err(err) => return Err(crate::error::map_client_err(err)),
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "session meta update conflicted after bounded CAS retries",
    ))
}

async fn enqueue_session_mq_item(
    repo_client: &loro_repo_client::RepoClient,
    namespace_id: &str,
    meta: &loro_repo_client::MetaHandle,
    doc: &loro_repo_client::DocHandle,
    doc_id: &str,
    turn_id: &TurnId,
    item: Value,
) -> PortResult<EnqueueMqOutcome> {
    for attempt in 0..SESSION_DOC_CAS_RETRIES {
        let (expected_room_tx_id, doc_tx_id, mq_state) = read_session_mq_state(doc).await?;

        let existing_in_mq = mq_state.as_ref().and_then(|items| {
            items
                .iter()
                .enumerate()
                .find(|(_, entry)| mq_item_matches_turn_id(entry, turn_id))
                .map(|(idx, entry)| (idx, entry, items.len()))
        });
        if let Some((idx, existing, len)) = existing_in_mq {
            if !same_mq_user_input(existing, &item) {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!(
                        "turn '{}' already queued with conflicting payload",
                        turn_id.0
                    ),
                ));
            }
            return Ok(EnqueueMqOutcome {
                tx_id: doc_tx_id,
                check_meta_publish: idx + 1 == len,
            });
        }
        let history = read_session_history_items(doc).await?;
        if let Some(existing_user_history) = history.iter().find(|entry| {
            entry.get("role").and_then(Value::as_str) == Some("user")
                && history_item_matches_turn_id(entry, turn_id)
        }) {
            if !same_history_user_input(existing_user_history, &item) {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!(
                        "turn '{}' already recorded in history with conflicting payload",
                        turn_id.0
                    ),
                ));
            }
            return Ok(EnqueueMqOutcome {
                tx_id: doc_tx_id,
                check_meta_publish: false,
            });
        }
        if history
            .iter()
            .any(|entry| history_item_matches_turn_id(entry, turn_id))
        {
            return Ok(EnqueueMqOutcome {
                tx_id: doc_tx_id,
                check_meta_publish: false,
            });
        }
        // Boundary: without adding new storage fields or opening/creating a roost room,
        // once a turn leaves `mq` and is absent from `doc["history"]`, `meta` still guards
        // turns present in trusted terminal/cursor fields, though evicted cursors and
        // non-history payload diffs cannot be detected without schema/storage changes.
        let meta_state = read_session_meta_with_tx(repo_client, namespace_id, meta, doc_id).await?;
        if meta_turn_already_accepted_or_terminal(&meta_state.snapshot, doc_id, turn_id) {
            return Ok(EnqueueMqOutcome {
                tx_id: doc_tx_id,
                check_meta_publish: false,
            });
        }
        let patch = match mq_state {
            Some(items) => wire_patch_from_ops(json!([
                {
                    "op": "arr_splice",
                    "path": ["mq"],
                    "at": items.len(),
                    "del": 0,
                    "items": [item.clone()]
                }
            ]))?,
            None => wire_patch_from_ops(json!([
                {
                    "op": "set",
                    "path": ["mq"],
                    "value": [item.clone()]
                }
            ]))?,
        };
        let pre = WritePrecondition::Cas {
            expected_room_tx_id,
        };
        match doc.apply_patch(patch.0, Some(pre)).await {
            Ok(ack) => {
                return Ok(EnqueueMqOutcome {
                    tx_id: ack.tx_id,
                    check_meta_publish: true,
                });
            }
            Err(err) if is_precondition_failed(&err) && attempt + 1 < SESSION_DOC_CAS_RETRIES => {
                continue;
            }
            Err(err) => return Err(crate::error::map_client_err(err)),
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "session enqueue conflicted after bounded CAS retries",
    ))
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

fn json_reply(data: Value) -> PortResult<ClientReply> {
    Ok(ClientReply::Json {
        schema_version: REPLY_SCHEMA_VERSION,
        data,
    })
}

fn require_str<'a>(payload: &'a Value, key: &str) -> PortResult<&'a str> {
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

fn optional_str<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn require_workspace_id(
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

fn require_session_id(session_id: Option<SessionId>, payload: &Value) -> PortResult<SessionId> {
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

const ADMITTED_E2EE_ACTIONS: &[&str] = &[
    "pin_security_mode",
    "status",
    "get_state",
    "create_group",
    "sync_ledger",
    "sync_envelopes",
    "pair_discover_workspaces",
    "pair_initiate",
    "pair_approve",
    "pair_complete",
    "pair_list_pending",
    "pair_withdraw",
    "pair_decline",
    "invite_member",
    "admit_member",
    "rotate_epoch",
    "resume_pending_rotations",
    "revoke_device",
    "remove_member",
    "list_devices",
    "write_device_note",
    "export_notification_keys",
    "rpc_secret_send",
    "agent_config",
    "vault_create",
    "vault_unlock",
    "vault_add_slot",
    "vault_remove_slot",
    "rewrap_kek",
    "lock",
    "unlock",
    "complete_pending_wipe",
    "security_code",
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

fn auth_session_consistent(
    runtime: &LodyClientRuntime,
    before_generation: u64,
    before_offline: bool,
) -> bool {
    runtime.is_started()
        && runtime.session_guard().current_generation() == before_generation
        && runtime.read_only_offline() == before_offline
}

async fn resolve_auth_status_and_user(
    runtime: &LodyClientRuntime,
    server_id: &lody_core::ServerId,
) -> PortResult<(bool, Option<lody_ports::UserId>)> {
    let before_generation = runtime.session_guard().current_generation();
    let before_offline = runtime.read_only_offline();
    if !runtime.is_started() {
        return Err(PortError::new(
            PortErrorKind::Unauthorized,
            "host session state changed while auth status request was in flight",
        ));
    }
    let auth_access = runtime.control_backend().auth_and_access();
    if runtime.host_bridge().is_host_connected() {
        let maybe_tok = runtime.host_bridge().current_auth_token(server_id).await?;
        if !auth_session_consistent(runtime, before_generation, before_offline)
            || !runtime.host_bridge().is_host_connected()
        {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "host session state changed while auth status request was in flight",
            ));
        }
        let Some(before_tok) = maybe_tok
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
        else {
            return Ok((false, None));
        };
        let user_id = auth_access.verify_bearer_user_id(&before_tok).await?;
        if !auth_session_consistent(runtime, before_generation, before_offline)
            || !runtime.host_bridge().is_host_connected()
        {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "host session state changed while auth status request was in flight",
            ));
        }
        let after_maybe_tok = runtime.host_bridge().current_auth_token(server_id).await?;
        if !auth_session_consistent(runtime, before_generation, before_offline)
            || !runtime.host_bridge().is_host_connected()
        {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "host session state changed while auth status request was in flight",
            ));
        }
        let after_tok = after_maybe_tok
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if after_tok != Some(before_tok.as_str()) {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "host auth token changed or signed out while auth status request was in flight",
            ));
        }
        return Ok((true, user_id));
    }
    let has_local = auth_access.has_local_auth_credential();
    let before_digest = auth_access.local_auth_credential_digest();
    let user_id = auth_access.current_user_id().await?;
    if !auth_session_consistent(runtime, before_generation, before_offline)
        || runtime.host_bridge().is_host_connected()
        || auth_access.has_local_auth_credential() != has_local
        || auth_access.local_auth_credential_digest() != before_digest
    {
        return Err(PortError::new(
            PortErrorKind::Unauthorized,
            "auth session state changed while auth status request was in flight",
        ));
    }
    Ok((has_local.unwrap_or(user_id.is_some()), user_id))
}

async fn execute_auth(
    runtime: &LodyClientRuntime,
    action: &str,
    _payload: Value,
) -> PortResult<ClientReply> {
    let profile = runtime.control_backend().profile();
    match action {
        "current_token_status" => {
            let (authenticated, user_id) =
                resolve_auth_status_and_user(runtime, &profile.server_id).await?;
            json_reply(json!({
                "serverId": profile.server_id.as_str(),
                "authenticated": authenticated,
                "userId": user_id,
            }))
        }
        "current_user" => {
            let (_authenticated, user_id) =
                resolve_auth_status_and_user(runtime, &profile.server_id).await?;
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
            let proj = runtime.projection_snapshot(&ws_id);
            json_reply(json!({
                "workspaceId": ws_id.0,
                "securityMode": mode,
                "activeWorkspace": runtime.active_workspace(),
                "readOnlyOffline": runtime.read_only_offline(),
                "stale": proj.as_ref().is_some_and(|p| p.stale),
                "sessionCount": proj.as_ref().map_or(0, |p| p.active_sessions().len()),
            }))
        }
        "sync" => {
            let ws_id = require_workspace_id(runtime, workspace_id)?;
            let ns = runtime.open_namespace_for_sync(&ws_id).await?;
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
            let proj = runtime.load_or_refresh_projection(&ws_id).await?;
            let sessions: Vec<_> = proj.active_sessions().into_iter().cloned().collect();
            json_reply(json!({
                "workspaceId": ws_id.0,
                "sessions": sessions,
                "projects": proj.projects,
                "mcpServers": proj.mcp_servers,
                "agentRoles": proj.agent_roles,
                "pinSections": proj.pin_sections,
                "gitIdentities": proj.git_identities,
                "projectMcpDefaults": proj.project_mcp_defaults,
                "stale": proj.stale,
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
            let port = runtime
                .control_backend()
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

async fn execute_session(
    runtime: &LodyClientRuntime,
    action: &str,
    workspace_id: WorkspaceId,
    session_id: Option<SessionId>,
    turn_id: Option<TurnId>,
    payload: Value,
) -> PortResult<ClientReply> {
    let ns = runtime.open_namespace(&workspace_id).await?;
    match action {
        "list" => {
            let proj = runtime.load_or_refresh_projection(&workspace_id).await?;
            let sessions: Vec<_> = proj.active_sessions().into_iter().cloned().collect();
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessions": sessions,
            }))
        }
        "create" => {
            let sid = require_session_id(session_id, &payload)?;
            let doc_id = session_doc_id(&sid);
            let mut fields: Vec<(String, _)> = Vec::new();
            if let Some(obj) = payload.as_object() {
                for (k, v) in obj {
                    if k != "sessionId" {
                        fields.push((k.clone(), wire_value_from_json(v)?));
                    }
                }
            }
            let doc_tx_id = ensure_session_doc_created(&session_doc(&ns, &sid), &sid).await?;
            let ops = upsert_doc(doc_id, fields, std::iter::empty::<String>());
            let meta_ack = ns
                .meta()
                .batch(ops, None)
                .await
                .map_err(crate::error::map_client_err)?;
            runtime.ensure_session_observers(&workspace_id, &sid, &ns);
            drop(runtime.event_bus().emit(ClientEventKind::Catalog(
                CatalogEvent::SessionListUpdated {
                    workspace_id: workspace_id.clone(),
                },
            )));
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": sid.0,
                "docTxId": doc_tx_id.0,
                "metaTxId": meta_ack.tx_id.0,
            }))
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
            let doc_snap = match session_doc(&ns, &sid)
                .read(root_path.clone(), ReadMode::PullOnce)
                .await
            {
                Ok(snap) => snap,
                // Pre-schema rooms with non-empty plain `List` `mq` reject `MovableList`
                // root checks; keep legacy queued messages readable without mutating data.
                Err(err) if is_incompatible_root_client_error(&err) => ns
                    .doc(&doc_id, None)
                    .read(root_path, ReadMode::PullOnce)
                    .await
                    .map_err(crate::error::map_client_err)?,
                Err(err) => return Err(crate::error::map_client_err(err)),
            };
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
            runtime.ensure_session_observers(&workspace_id, &sid, &ns);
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
            runtime.ensure_session_observers(&workspace_id, &sid, &ns);
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": sid.0,
                "subscribed": true,
            }))
        }
        "send_message" | "enqueue_message" | "queue" => {
            let sid = require_session_id(session_id, &payload)?;
            let tid = turn_id
                .or_else(|| optional_str(&payload, "turnId").map(|s| TurnId(s.to_string())))
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "turn_id or payload.turnId is required",
                    )
                })?;
            let prompt = require_str(&payload, "prompt")?;
            let author_user_id = optional_str(&payload, "userId")
                .or_else(|| optional_str(&payload, "authorUserId"))
                .or_else(|| optional_str(&payload, "author"));
            let input_blocks = payload.get("inputBlocks").filter(|v| !v.is_null()).cloned();
            let doc_id = session_doc_id(&sid);
            let doc = session_doc(&ns, &sid);
            let mut item = json!({
                "turnId": tid.0,
                "prompt": prompt,
                "status": "queued",
                "createdAtMs": runtime.clock().now_epoch_ms().as_u64(),
            });
            if let Some(uid) = author_user_id {
                item["authorUserId"] = Value::String(uid.to_string());
            }
            if let Some(blocks) = input_blocks {
                item["inputBlocks"] = blocks;
            }
            let meta = ns.meta();
            let outcome = enqueue_session_mq_item(
                runtime.repo_client(),
                ns.id(),
                &meta,
                &doc,
                &doc_id,
                &tid,
                item,
            )
            .await?;
            if outcome.check_meta_publish {
                let now_ms = runtime.clock().now_epoch_ms().as_u64();
                let published = publish_queued_meta_cas(
                    runtime.repo_client(),
                    ns.id(),
                    &meta,
                    &doc,
                    &doc_id,
                    &tid,
                    now_ms,
                )
                .await?;
                if published {
                    drop(runtime.event_bus().emit(ClientEventKind::Session(
                        SessionEvent::ActivityChanged {
                            workspace_id: workspace_id.clone(),
                            session_id: sid.clone(),
                            state: "queued".to_string(),
                        },
                    )));
                }
            }
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": sid.0,
                "turnId": tid.0,
                "txId": outcome.tx_id.0,
            }))
        }
        "promote_queued_message" => {
            let sid = require_session_id(session_id, &payload)?;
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
            let text =
                require_str(&payload, "prompt").or_else(|_| require_str(&payload, "text"))?;
            let request_id = optional_str(&payload, "requestId").unwrap_or("steer-req");
            let steer_val = json!({
                "requestId": request_id,
                "turnId": turn_id.as_ref().map(|t| t.0.as_str()),
                "text": text,
                "sentAtMs": runtime.clock().now_epoch_ms().as_u64(),
            });
            let patch = wire_patch_from_ops(json!([
                {
                    "op": "set",
                    "path": ["control", "steer"],
                    "value": steer_val
                }
            ]))?;
            let ack = session_doc(&ns, &sid)
                .apply_patch(patch.0, None)
                .await
                .map_err(crate::error::map_client_err)?;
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
                "txId": ack.tx_id.0,
            }))
        }
        "cancel" | "stop" => {
            let sid = require_session_id(session_id, &payload)?;
            let request_id = optional_str(&payload, "requestId").unwrap_or("cancel-req");
            let pause_inbox = payload
                .get("pauseInbox")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let mut ops = vec![
                json!({ "op": "set", "path": ["control", "cancelRequestId"], "value": request_id }),
                json!({ "op": "set", "path": ["control", "cancelPauseInbox"], "value": pause_inbox }),
            ];
            if let Some(tid) = turn_id
                .as_ref()
                .map(|t| t.0.as_str())
                .or_else(|| optional_str(&payload, "turnId"))
            {
                ops.push(json!({ "op": "set", "path": ["control", "cancelTurnId"], "value": tid }));
            }
            let patch = wire_patch_from_ops(Value::Array(ops))?;
            let ack = session_doc(&ns, &sid)
                .apply_patch(patch.0, None)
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
                "txId": ack.tx_id.0,
            }))
        }
        "resolve_permission" => {
            let sid = require_session_id(session_id, &payload)?;
            let request_id = require_str(&payload, "requestId")?;
            let option_id = require_str(&payload, "optionId")?;
            let patch = wire_patch_from_ops(json!([
                {
                    "op": "set",
                    "path": ["control", "resolvedPermissions", request_id],
                    "value": {
                        "optionId": option_id,
                        "resolvedAtMs": runtime.clock().now_epoch_ms().as_u64(),
                    }
                }
            ]))?;
            let ack = session_doc(&ns, &sid)
                .apply_patch(patch.0, None)
                .await
                .map_err(crate::error::map_client_err)?;
            json_reply(json!({
                "workspaceId": workspace_id.0,
                "sessionId": sid.0,
                "requestId": request_id,
                "optionId": option_id,
                "txId": ack.tx_id.0,
            }))
        }
        "rename" => {
            let sid = require_session_id(session_id, &payload)?;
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
            let doc_id = session_doc_id(&sid);
            let ack = ns
                .meta()
                .batch(vec![mark_doc_deleted(doc_id)], None)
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
                "deleted": true,
                "txId": ack.tx_id.0,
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
            let port = runtime
                .control_backend()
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
            let port = runtime
                .control_backend()
                .session_sharing()
                .ok_or_else(|| PortError::capability_unavailable("session_sharing"))?;
            port.revoke_session_share(&workspace_id, share_id).await?;
            Ok(ClientReply::Accepted)
        }
        "associate_pr" => {
            let sid = require_session_id(session_id, &payload)?;
            let port = runtime
                .control_backend()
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
    let roost = ns.roost(session_roost_id(&session_id));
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
            let writer_seed_b64 = require_str(&payload, "writerSeedB64")?.to_string();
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
                        writer_seed_b64,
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
            let writer_seed_b64 = require_str(&payload, "writerSeedB64")?.to_string();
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
                        writer_seed_b64,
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
                        rooms: Some(vec![session_roost_id(&session_id)]),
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
    authorize_zero_key_action("e2ee", action, ADMITTED_E2EE_ACTIONS)?;
    match action {
        "pin_security_mode" => {
            let mode = parse_security_mode(&payload)?;
            runtime.pin_workspace_mode(&workspace_id, &mode)?;
            Ok(ClientReply::Accepted)
        }
        "status" => {
            match runtime
                .e2ee_engine()
                .execute_e2ee_command(&workspace_id, action, payload)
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
        _ => {
            match runtime
                .e2ee_engine()
                .execute_e2ee_command(&workspace_id, action, payload)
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
            let ws_id = optional_str(&payload, "workspaceId").map(|s| WorkspaceId(s.to_string()));
            let mapped = match action {
                "snapshot" | "sessions" => "list_catalog",
                other => other,
            };
            execute_workspace(runtime, mapped, ws_id, payload).await
        }
        "message" => {
            let ws_id = require_workspace_id(
                runtime,
                optional_str(&payload, "workspaceId").map(|s| WorkspaceId(s.to_string())),
            )?;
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
    let ws_id = require_workspace_id(
        runtime,
        optional_str(&payload, "workspaceId").map(|s| WorkspaceId(s.to_string())),
    )?;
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
            let proj = runtime.projection_snapshot(&ws_id);
            let session_matches = proj
                .as_ref()
                .map(|p| collect_search_terms(&p.active_sessions(), query))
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
    let ws_id = require_workspace_id(
        runtime,
        optional_str(&payload, "workspaceId").map(|s| WorkspaceId(s.to_string())),
    )?;
    match action {
        "issue_ice_servers" => {
            drop(runtime.enforce_workspace_gate(&ws_id).await?);
            let port = runtime
                .control_backend()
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
    let ws_id = require_workspace_id(
        runtime,
        optional_str(&payload, "workspaceId").map(|s| WorkspaceId(s.to_string())),
    )?;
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
            let port = runtime
                .control_backend()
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
    let profile = runtime.control_backend().profile();
    match action {
        "capabilities" | "status" => json_reply(json!({
            "serverId": profile.server_id.as_str(),
            "readOnlyOffline": runtime.read_only_offline(),
            "active": runtime.is_foreground_active(),
            "activeWorkspace": runtime.active_workspace(),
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
            let ws_id = require_workspace_id(
                runtime,
                optional_str(&payload, "workspaceId").map(|s| WorkspaceId(s.to_string())),
            )?;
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
            let ws_id = require_workspace_id(
                runtime,
                optional_str(&payload, "workspaceId").map(|s| WorkspaceId(s.to_string())),
            )?;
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
