//! Wave `S5-A` settings, schedules, remoteSettings, and statusViewCommand handlers.

use std::collections::{BTreeMap, BTreeSet};

use lody_mobile_projection::s5::ops::plan_status_view_writes_with_scope;
use lody_mobile_projection::{
    CatalogLabels, FlockRow, MachineSettingsParams, PlannedStatusViewWrite, ProjectSettingsParams,
    RemoteSetting, RemoteSettingKind, RemoteSettingsParams, RemoteSettingsResult,
    ScheduleCommandAction, ScheduleCommandParams, ScheduleDetailParams, SchedulesParams,
    StatusViewCommandParams, StatusViewCommandResult, build_mcp_catalog, doc_fields_from_meta,
    merge_workspace_catalog,
};
use lody_ports::{MachineId, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::DocRootContainerKind;
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{RoomKey, WireValue};
use loro_repo_client::{Namespace, ReadMode};
use serde_json::{Value, json};

use super::roost_access::{is_doc_soft_deleted, pregate_workspace_write};
use super::{best_effort_feature_rpc, load_meta_docs_cas, now_epoch_ms, read_mode, resolve_s1_ctx};
use super::{decode_params, encode_result};
use crate::catalog_sync::{CatalogMutationOps, map_to_flock_rows, scan_flock_room_all};
use crate::error::map_client_err;
use crate::rooms::{
    flock_delete, flock_entry_key_strings, flock_key, flock_put, json_from_wire_value,
    machine_flock_id, schedule_doc_id, schedule_registry_flock_id, session_doc_id,
    settings_flock_id, wire_value_from_json, workspace_flock_id,
};
use crate::runtime::LodyClientRuntime;

fn build_schedule_item_json(
    schedule_id: &str,
    row: &Value,
    runtime_row: Option<&Value>,
    current_user_id: Option<&str>,
    online_machines: &BTreeSet<String>,
) -> Value {
    let owner_id = row
        .get("ownerUserId")
        .or_else(|| row.get("ownerId"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let machine_id = row
        .get("machineId")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_string();
    let enabled = row
        .get("enabled")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(true);
    let runtime_row = runtime_row.filter(|r| {
        r.get("activationId").unwrap_or(&serde_json::Value::Null)
            == row.get("activationId").unwrap_or(&serde_json::Value::Null)
            && r.get("observedDefinitionFingerprint")
                .unwrap_or(&serde_json::Value::Null)
                == row
                    .get("definitionFingerprint")
                    .unwrap_or(&serde_json::Value::Null)
    });
    let state = runtime_row
        .and_then(|r| r.get("state").cloned())
        .unwrap_or_else(|| {
            if enabled {
                json!({ "group": "running", "kind": "manual" })
            } else {
                json!({ "group": "paused", "kind": "paused" })
            }
        });
    let is_owner = current_user_id.is_some_and(|u| u == owner_id);
    let machine_supported = online_machines.is_empty() || online_machines.contains(&machine_id);
    json!({
        "scheduleId": schedule_id,
        "title": row.get("title").and_then(serde_json::Value::as_str).unwrap_or("Untitled schedule"),
        "ownerId": owner_id,
        "isOwner": is_owner,
        "machineId": machine_id,
        "machineName": row.get("machineName").cloned().unwrap_or(Value::Null),
        "machineSupported": machine_supported,
        "agentConfigId": row.get("agentConfigId").and_then(serde_json::Value::as_str).unwrap_or("default"),
        "agentName": row.get("agentName").cloned().unwrap_or(Value::Null),
        "agentType": row.get("agentType").cloned().unwrap_or(Value::Null),
        "enabled": enabled,
        "scheduledMessage": row.get("scheduledMessage").and_then(serde_json::Value::as_bool).unwrap_or(false),
        "rule": row.get("trigger").cloned().unwrap_or_else(|| json!({ "kind": "manual" })),
        "destination": row.get("destination").and_then(|v| v.get("kind")).and_then(serde_json::Value::as_str).unwrap_or("new_session"),
        "destinationSessionId": row.get("destination").unwrap_or(&serde_json::Value::Null).get("sessionId").cloned().unwrap_or(Value::Null),
        "projectKind": row.get("projectKind").cloned().unwrap_or(Value::Null),
        "projectKey": row.get("projectKey").cloned().unwrap_or(Value::Null),
        "projectName": row.get("projectName").cloned().unwrap_or(Value::Null),
        "state": state,
        "lastRunAt": runtime_row.and_then(|r| r.get("lastDispatch").unwrap_or(&serde_json::Value::Null).get("dispatchedAt").cloned()).unwrap_or(Value::Null),
        "lastSessionId": runtime_row.and_then(|r| r.get("lastDispatch").unwrap_or(&serde_json::Value::Null).get("sessionId").cloned()).unwrap_or(Value::Null),
        "createdAt": row.get("createdAt").and_then(serde_json::Value::as_f64).unwrap_or(0.0),
        "updatedAt": row.get("updatedAt").and_then(serde_json::Value::as_f64).unwrap_or(0.0),
    })
}

pub(super) async fn handle_schedules(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: SchedulesParams = decode_params("schedules", params)?;
    let (ws, ns, coord) = resolve_s1_ctx(
        runtime,
        Some(effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()))),
    )
    .await?;
    let current_user = runtime.resolved_user_id().await;
    let presence = coord.machine_presence();
    let online_machines: BTreeSet<String> = presence.online_machine_ids.iter().cloned().collect();
    let sr_id = schedule_registry_flock_id(&ws);
    let entries = match ns
        .flock(&sr_id)
        .scan(
            loro_repo_client::loro_repo_types::FlockScanQuery::default(),
            read_mode(runtime),
        )
        .await
    {
        Ok(rows) => rows,
        Err(err) => {
            let mapped = map_client_err(err);
            if mapped.kind == PortErrorKind::NotFound {
                Vec::new()
            } else {
                return Err(mapped);
            }
        }
    };

    let mut tombstones = BTreeSet::new();
    let mut schedules = BTreeMap::new();
    let mut runtimes = BTreeMap::new();
    for entry in entries {
        let key = flock_entry_key_strings(&entry);
        let Ok(val) = json_from_wire_value(entry.value) else {
            continue;
        };
        let kind = key.first().map(String::as_str);
        let id = key.get(1).map(String::as_str);
        if let (Some(k), Some(sid)) = (kind, id) {
            match k {
                "tombstone" if !val.is_null() => {
                    tombstones.insert(sid.to_string());
                }
                "schedule" if !val.is_null() => {
                    schedules.insert(sid.to_string(), val);
                }
                "runtime" if !val.is_null() => {
                    if let Some(mid) = key.get(2).map(String::as_str) {
                        runtimes.insert((sid.to_string(), mid.to_string()), val);
                    }
                }
                _ => {}
            }
        }
    }

    let mut items = Vec::new();
    for (sid, row) in &schedules {
        if tombstones.contains(sid) {
            continue;
        }
        items.push(build_schedule_item_json(
            sid,
            row,
            runtimes.get(&(
                sid.clone(),
                row.get("machineId")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
            )),
            current_user.as_deref(),
            &online_machines,
        ));
    }

    let mut owned_machine_ids = Vec::new();
    let mut machine_time_zones = BTreeMap::new();
    if let Ok(meta_scan) = scan_flock_room_all(runtime.repo_client(), &ws, RoomKey::meta()).await {
        let meta_rows = map_to_flock_rows(&meta_scan.rows);
        for mid in online_machines_or_known_ids(&online_machines, &meta_rows) {
            let doc_id = format!("machine-{mid}");
            if is_doc_soft_deleted(&meta_rows, &doc_id) {
                continue;
            }
            let m = doc_fields_from_meta(&meta_rows, &doc_id);
            if let Some(tz) = m.get("timeZone").and_then(Value::as_str) {
                machine_time_zones.insert(mid.clone(), Value::String(tz.to_string()));
            }
            if current_user.as_deref().is_some()
                && m.get("ownerUserId")
                    .or_else(|| m.get("ownerId"))
                    .and_then(Value::as_str)
                    == current_user.as_deref()
            {
                owned_machine_ids.push(mid);
            }
        }
    }

    Ok(json!({
        "items": items,
        "deviceTimeZone": "UTC",
        "machineTimeZones": machine_time_zones,
        "ownedMachineIds": owned_machine_ids,
    }))
}

fn online_machines_or_known_ids(
    online_machines: &BTreeSet<String>,
    meta_rows: &[FlockRow],
) -> Vec<String> {
    let mut set = online_machines.clone();
    for row in meta_rows {
        if row.key.first().and_then(Value::as_str) == Some("m")
            && let Some(id) = row.key.get(1).and_then(Value::as_str)
            && let Some(mid) = id.strip_prefix("machine-")
        {
            set.insert(mid.to_string());
        }
    }
    set.into_iter().collect()
}

pub(super) async fn handle_schedule_detail(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: ScheduleDetailParams = decode_params("scheduleDetail", params)?;
    let (ws, ns, coord) = resolve_s1_ctx(
        runtime,
        Some(effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()))),
    )
    .await?;
    let sr = ns.flock(schedule_registry_flock_id(&ws));
    let tomb = sr
        .get(
            flock_key(&["tombstone", &p.schedule_id]),
            read_mode(runtime),
        )
        .await
        .map_err(map_client_err)?;
    if tomb.found {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            format!("schedule_not_found: {}", p.schedule_id),
        ));
    }
    let row_entry = sr
        .get(flock_key(&["schedule", &p.schedule_id]), read_mode(runtime))
        .await
        .map_err(map_client_err)?;
    if !row_entry.found {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            format!("schedule_not_found: {}", p.schedule_id),
        ));
    }
    let row = json_from_wire_value(WireValue(row_entry.value))?;
    let rt_entry = sr
        .get(
            flock_key(&[
                "runtime",
                &p.schedule_id,
                row.get("machineId")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default(),
            ]),
            read_mode(runtime),
        )
        .await
        .map_err(map_client_err)?;
    let rt_row = if rt_entry.found {
        json_from_wire_value(WireValue(rt_entry.value)).ok()
    } else {
        None
    };

    let doc = ns.doc(schedule_doc_id(&p.schedule_id), None);
    let doc_root = super::read_session_doc_root(&doc, ReadMode::LocalOnly)
        .await
        .map(|(_, v)| v)
        .unwrap_or(Value::Null);
    let prompt = doc_root
        .get("prompt")
        .unwrap_or(&serde_json::Value::Null)
        .as_str()
        .or_else(|| row.get("prompt").and_then(serde_json::Value::as_str))
        .unwrap_or("")
        .to_string();

    let current_user = runtime.resolved_user_id().await;
    let online: BTreeSet<String> = coord
        .machine_presence()
        .online_machine_ids
        .into_iter()
        .collect();
    let item = build_schedule_item_json(
        &p.schedule_id,
        &row,
        rt_row.as_ref(),
        current_user.as_deref(),
        &online,
    );

    Ok(json!({
        "item": item,
        "prompt": prompt,
        "modelId": doc_root.get("definition").and_then(|v| v.get("agent")).and_then(|v| v.get("modelId")).unwrap_or(&serde_json::Value::Null),
        "modeId": doc_root.get("definition").and_then(|v| v.get("agent")).and_then(|v| v.get("modeId")).unwrap_or(&serde_json::Value::Null),
        "project": doc_root.get("definition").and_then(|v| v.get("project")).unwrap_or(&serde_json::Value::Null),
    }))
}

pub(super) async fn handle_schedule_command(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: ScheduleCommandParams = decode_params("scheduleCommand", params)?;
    let ws = effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()));
    pregate_workspace_write(runtime, &ws).await?;
    let invalid = || PortError::new(PortErrorKind::InvalidInput, "schedule_invalid");
    if !is_schedule_identifier(&p.schedule_id) || !is_schedule_identifier(&p.request_id) {
        return Err(invalid());
    }
    let actor = super::require_user_id(runtime, None).await?;
    let run = match p.action {
        ScheduleCommandAction::Delete => false,
        ScheduleCommandAction::Run => true,
        ScheduleCommandAction::Create | ScheduleCommandAction::Edit => {
            save_schedule_from_draft(runtime, &ws, &p, &actor).await?;
            return encode_result("scheduleCommand", json!({ "scheduleId": p.schedule_id }));
        }
        ScheduleCommandAction::Pause | ScheduleCommandAction::Resume => {
            let ns = runtime.open_namespace(&ws).await?;
            set_schedule_enabled(
                &ns,
                &ws,
                &p.schedule_id,
                matches!(p.action, ScheduleCommandAction::Resume),
                &actor,
                now_epoch_ms(runtime),
                &p.request_id,
            )
            .await?;
            return encode_result("scheduleCommand", json!({ "scheduleId": p.schedule_id }));
        }
    };
    let ns = runtime.open_namespace(&ws).await?;
    let registry = ns.flock(schedule_registry_flock_id(&ws));
    let not_owner = || PortError::new(PortErrorKind::Forbidden, "schedule_not_owner");
    // Tombstone always wins; the definition is retained for history.
    if let Some(tomb) = registry_get(&registry, &["tombstone", &p.schedule_id]).await? {
        if run || tomb.get("actorId").and_then(serde_json::Value::as_str) != Some(actor.as_str()) {
            return Err(if run {
                PortError::new(PortErrorKind::NotFound, "schedule_not_found")
            } else {
                not_owner()
            });
        }
        return encode_result("scheduleCommand", json!({ "scheduleId": p.schedule_id }));
    }
    let row = registry_get(&registry, &["schedule", &p.schedule_id])
        .await?
        .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "schedule_not_found"))?;
    if row.get("ownerId").and_then(serde_json::Value::as_str) != Some(actor.as_str()) {
        return Err(not_owner());
    }
    let now = now_epoch_ms(runtime);
    let op = if run {
        let request = json!({
            "scheduleId": p.schedule_id, "actorId": actor, "manualRunId": p.request_id,
            "activationId": row.get("activationId").unwrap_or(&serde_json::Value::Null), "requestedAt": now,
        });
        let key = ["manual", p.schedule_id.as_str(), p.request_id.as_str()];
        if let Some(mut existing) = registry_get(&registry, &key).await? {
            crate::util::json_set(&mut existing, "requestedAt", json!(0))?;
            let mut same = request.clone();
            crate::util::json_set(&mut same, "requestedAt", json!(0))?;
            if existing != same {
                return Err(PortError::new(PortErrorKind::Conflict, "schedule_conflict"));
            }
            return encode_result("scheduleCommand", json!({ "scheduleId": p.schedule_id }));
        }
        flock_put(&key, &request)?
    } else {
        flock_put(
            &["tombstone", &p.schedule_id],
            &json!({ "deletedAt": now, "actorId": actor }),
        )?
    };
    registry
        .batch(vec![op], None)
        .await
        .map_err(map_client_err)?;
    encode_result("scheduleCommand", json!({ "scheduleId": p.schedule_id }))
}

pub(super) async fn registry_get(
    registry: &loro_repo_client::FlockHandle,
    key: &[&str],
) -> PortResult<Option<Value>> {
    let row = registry
        .get(flock_key(key), ReadMode::PullOnce)
        .await
        .map_err(map_client_err)?;
    if row.found {
        json_from_wire_value(WireValue(row.value)).map(Some)
    } else {
        Ok(None)
    }
}

/// `isScheduleIdentifier` in `protocol/schedules.ts`.
fn is_schedule_identifier(id: &str) -> bool {
    (1..=50).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn non_empty(s: &str) -> Option<&str> {
    Some(s.trim()).filter(|s| !s.is_empty())
}

/// `decodeWorktreeConfig` in `runtime/project-settings.ts`.
fn decode_worktree_config(raw: &Value) -> Value {
    let mut out = serde_json::Map::new();
    for shell in ["bash", "powershell"] {
        if let Some(script) = raw
            .get("scripts")
            .and_then(|s| s.get(shell))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            out.insert(shell.to_string(), json!(script));
        }
    }
    if let Some(ms) = raw
        .get("timeoutMs")
        .and_then(serde_json::Value::as_f64)
        .filter(|ms| *ms > 0.0)
    {
        out.insert("timeoutMs".to_string(), json!(ms.trunc() as i64));
    }
    Value::Object(out)
}

/// `encodeWorktreeConfig` in `runtime/project-settings.ts`.
fn encode_worktree_config(config: &Value) -> Value {
    let mut scripts = serde_json::Map::new();
    for shell in ["bash", "powershell"] {
        if let Some(script) = config[shell].as_str().filter(|s| !s.trim().is_empty()) {
            scripts.insert(shell.to_string(), json!(script));
        }
    }
    let mut payload = json!({ "scripts": scripts });
    if let Some(ms) = config
        .get("timeoutMs")
        .and_then(serde_json::Value::as_f64)
        .filter(|ms| *ms > 0.0)
    {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("timeoutMs".to_owned(), json!(ms.trunc() as i64));
        }
    }
    payload
}

async fn read_machine_os(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    machine_id: &str,
) -> Option<String> {
    let doc_id = format!("machine-{machine_id}");
    let (_, rows) = load_meta_docs_cas(runtime, ws, &[&doc_id]).await.ok()?;
    if is_doc_soft_deleted(&rows, &doc_id) {
        return None;
    }
    doc_fields_from_meta(&rows, &doc_id)
        .into_iter()
        .find(|(k, _)| k == "os")
        .and_then(|(_, v)| v.as_str().map(ToOwned::to_owned))
}

async fn collect_machine_settings(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    latency_ms: Option<i64>,
) -> PortResult<Value> {
    let meta_scan = scan_flock_room_all(runtime.repo_client(), ws, RoomKey::meta()).await?;
    let meta_rows = map_to_flock_rows(&meta_scan.rows);
    let (_ws2, _ns2, coord) = resolve_s1_ctx(runtime, Some(ws.clone())).await?;
    let presence = coord.machine_presence();
    let presence_live = presence.state == lody_mobile_projection::MachinePresenceState::Live;
    let online_ids: BTreeSet<String> = presence.online_machine_ids.into_iter().collect();

    // Only machines whose Meta existence flag is set: removal writes `["e", room] = false`.
    let mut machine_ids = BTreeSet::new();
    for row in &meta_rows {
        if row.key.first().and_then(Value::as_str) == Some("e")
            && row.value == Some(Value::Bool(true))
            && let Some(doc_id) = row.key.get(1).and_then(Value::as_str)
            && let Some(mid) = doc_id.strip_prefix("machine-")
        {
            machine_ids.insert(mid.to_string());
        }
    }
    let ns = runtime.open_namespace(ws).await?;
    let mut machines = Vec::new();
    for mid in machine_ids {
        let meta = doc_fields_from_meta(&meta_rows, &format!("machine-{mid}"));
        let owner_user_id = meta
            .get("ownerUserId")
            .and_then(Value::as_str)
            .or_else(|| meta.get("ownerId").and_then(Value::as_str))
            .unwrap_or("")
            .to_string();
        let host_type = if owner_user_id.starts_with("svc_")
            || meta.get("hostType").and_then(Value::as_str) == Some("cloud")
        {
            "cloud"
        } else {
            "personal"
        };
        let mf_rows = ns
            .flock(machine_flock_id(ws, &MachineId(mid.clone())))
            .scan(Default::default(), read_mode(runtime))
            .await
            .unwrap_or_default();
        let mut projects = Vec::new();
        let mut agents = Vec::new();
        for row in mf_rows {
            let keys = flock_entry_key_strings(&row);
            let [k0, k1] = keys.as_slice() else {
                continue;
            };
            let Ok(v) = json_from_wire_value(row.value) else {
                continue;
            };
            match k0.as_str() {
                "localProject" => {
                    if let Some(root_path) = v
                        .get("rootPath")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        projects.push(json!({
                            "id": format!("{mid}:local:{k1}"),
                            "localProjectId": k1,
                            "name": v.get("name").and_then(Value::as_str).unwrap_or(k1),
                            "rootPath": root_path,
                        }));
                    }
                }
                "agentConfig" => {
                    agents.push(json!({
                        "id": k1,
                        "name": v.get("name").and_then(Value::as_str).unwrap_or(k1),
                        "cliType": v.get("cliType").cloned(),
                        "agentType": v.get("agentType").cloned(),
                    }));
                }
                _ => {}
            }
        }
        machines.push(json!({
            "id": mid,
            "name": meta.get("name").and_then(Value::as_str).unwrap_or(&mid),
            "os": meta.get("os").and_then(Value::as_str).unwrap_or("unknown"),
            "cliVersion": meta.get("cliVersion").and_then(Value::as_str).unwrap_or(""),
            "ownerUserId": owner_user_id,
            "hostType": host_type,
            "online": online_ids.contains(&mid),
            "projects": projects,
            "agents": agents,
        }));
    }

    Ok(json!({
        "machines": machines,
        "presenceState": if presence_live { "live" } else { "unknown" },
        "latencyMs": latency_ms,
    }))
}

pub(super) async fn handle_machine_settings(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: MachineSettingsParams = decode_params("machineSettings", params)?;
    match p {
        MachineSettingsParams::List { workspace_id, .. } => {
            let (ws, _ns, _coord) = resolve_s1_ctx(
                runtime,
                Some(effective_workspace.unwrap_or(WorkspaceId(workspace_id))),
            )
            .await?;
            collect_machine_settings(runtime, &ws, None).await
        }
        MachineSettingsParams::Rename {
            workspace_id,
            machine_id,
            name,
            ..
        } => {
            let trimmed = name.trim();
            if trimmed.is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "invalid_params: machine name must not be empty",
                ));
            }
            let ws_for_gate = effective_workspace.unwrap_or(WorkspaceId(workspace_id));
            pregate_workspace_write(runtime, &ws_for_gate).await?;
            let (ws, ns, coord) = resolve_s1_ctx(runtime, Some(ws_for_gate)).await?;
            let room = format!("machine-{machine_id}");
            ns.meta()
                .batch(
                    vec![set_doc_meta_field(
                        &room,
                        "name",
                        wire_value_from_json(&json!(trimmed))?,
                    )],
                    None,
                )
                .await
                .map_err(map_client_err)?;
            coord.flush_after_mutation().await?;
            collect_machine_settings(runtime, &ws, None).await
        }
        MachineSettingsParams::Remove {
            workspace_id,
            machine_id,
            ..
        } => {
            let ws_for_gate = effective_workspace.unwrap_or(WorkspaceId(workspace_id));
            pregate_workspace_write(runtime, &ws_for_gate).await?;
            let (ws, ns, coord) = resolve_s1_ctx(runtime, Some(ws_for_gate)).await?;
            let room = format!("machine-{machine_id}");
            ns.meta()
                .batch(vec![flock_put(&["e", &room], &Value::Bool(false))?], None)
                .await
                .map_err(map_client_err)?;
            coord.flush_after_mutation().await?;
            collect_machine_settings(runtime, &ws, None).await
        }
        MachineSettingsParams::Ping {
            workspace_id,
            machine_id,
            ..
        } => {
            let (ws, _ns, _coord) = resolve_s1_ctx(
                runtime,
                Some(effective_workspace.unwrap_or(WorkspaceId(workspace_id))),
            )
            .await?;
            let t0 = now_epoch_ms(runtime);
            let reply = best_effort_feature_rpc(
                runtime,
                &ws,
                &machine_id,
                "machine/ping",
                json!({"requestId":crate::util::random_uuid_v4()?}),
            )
            .await?;
            if !(reply.get("pong").unwrap_or(&serde_json::Value::Null) == true
                || reply.get("message").unwrap_or(&serde_json::Value::Null) == "pong")
            {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    reply
                        .get("error")
                        .unwrap_or(&serde_json::Value::Null)
                        .as_str()
                        .filter(|e| !e.is_empty())
                        .unwrap_or("machine_ping_failed"),
                ));
            }
            let elapsed = now_epoch_ms(runtime).saturating_sub(t0) as i64;
            collect_machine_settings(runtime, &ws, Some(elapsed)).await
        }
    }
}

async fn project_history_request(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    machine_id: &str,
    mut request: Value,
) -> PortResult<Value> {
    crate::util::json_set(&mut request, "workspaceId", json!(ws.0))?;
    crate::util::json_set(&mut request, "machineId", json!(machine_id))?;
    crate::util::json_set(
        &mut request,
        "requestedByUserId",
        json!(super::require_user_id(runtime, None).await?),
    )?;
    best_effort_feature_rpc(
        runtime,
        ws,
        machine_id,
        "local-project/control",
        json!({ "request": request }),
    )
    .await
}

pub(super) async fn handle_project_settings(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: ProjectSettingsParams = decode_params("projectSettings", params)?;
    match p {
        ProjectSettingsParams::GetWorktree {
            workspace_id,
            user_id,
            machine_id,
            local_project_id,
        } => {
            let ws = effective_workspace.unwrap_or(WorkspaceId(workspace_id));
            let mut phases = Vec::with_capacity(2);
            for phase in ["setup", "cleanup"] {
                let raw = super::project_control(
                    runtime,
                    &ws,
                    &machine_id,
                    json!({ "type": format!("local-project/get-worktree-{phase}"),
                            "localProjectId": local_project_id,
                            "requestedByUserId": non_empty(&user_id) }),
                )
                .await?;
                phases.push(decode_worktree_config(&raw));
            }
            let os = read_machine_os(runtime, &ws, &machine_id).await;
            let [setup, cleanup] = <[Value; 2]>::try_from(phases)
                .map_err(|_| PortError::new(PortErrorKind::Internal, "worktree phases"))?;
            Ok(json!({
                "outcome": "worktree",
                "shell": if os.as_deref() == Some("win32") { "powershell" } else { "bash" },
                "setup": setup,
                "cleanup": cleanup,
            }))
        }
        ProjectSettingsParams::SetWorktree {
            workspace_id,
            user_id,
            machine_id,
            local_project_id,
            phase,
            config,
        } => {
            let ws = effective_workspace.unwrap_or(WorkspaceId(workspace_id));
            pregate_workspace_write(runtime, &ws).await?;
            let phase = if phase == "cleanup" {
                "cleanup"
            } else {
                "setup"
            };
            let raw = super::project_control(
                runtime,
                &ws,
                &machine_id,
                json!({ "type": format!("local-project/set-worktree-{phase}"),
                        "localProjectId": local_project_id,
                        "config": encode_worktree_config(&config),
                        "requestedByUserId": non_empty(&user_id) }),
            )
            .await?;
            Ok(json!({
                "outcome": "worktreeSaved",
                "phase": phase,
                "config": decode_worktree_config(&raw),
            }))
        }
        ProjectSettingsParams::GetDefaultMcp {
            workspace_id,
            project_kind,
            machine_id,
            local_project_id,
            repo_full_name,
            ..
        } => {
            let (ws, ns, coord) = resolve_s1_ctx(
                runtime,
                Some(effective_workspace.unwrap_or(WorkspaceId(workspace_id))),
            )
            .await?;
            let wf_id = workspace_flock_id(&ws);
            let ws_sync =
                super::collab::sync_workspace_flock_rows(runtime, &ws, &ns, &coord, true).await?;
            let key_id = project_mcp_key_json(
                &project_kind,
                machine_id.as_deref(),
                local_project_id.as_deref(),
                repo_full_name.as_deref(),
            )?;
            let entry = ns
                .flock(&wf_id)
                .get(
                    flock_key(&["projectMcpDefault", &key_id]),
                    ReadMode::LocalOnly,
                )
                .await
                .map_err(map_client_err)?;
            build_default_mcp_response(
                &ws_sync.rows,
                ws_sync.synced || entry.found,
                entry
                    .found
                    .then(|| json_from_wire_value(WireValue(entry.value)))
                    .transpose()?,
                !runtime.workspace_read_only_for(&ws),
            )
        }
        ProjectSettingsParams::SetDefaultMcp {
            workspace_id,
            project_kind,
            machine_id,
            local_project_id,
            repo_full_name,
            server_ids,
            ..
        } => {
            let ws_target = effective_workspace.unwrap_or(WorkspaceId(workspace_id));
            pregate_workspace_write(runtime, &ws_target).await?;
            let (ws, ns, coord) = resolve_s1_ctx(runtime, Some(ws_target)).await?;
            let wf_id = workspace_flock_id(&ws);
            let key_id = project_mcp_key_json(
                &project_kind,
                machine_id.as_deref(),
                local_project_id.as_deref(),
                repo_full_name.as_deref(),
            )?;
            let val = json!({ "ids": server_ids });
            ns.flock(&wf_id)
                .batch(
                    vec![flock_put(&["projectMcpDefault", &key_id], &val)?],
                    None,
                )
                .await
                .map_err(map_client_err)?;
            drop(coord.flush_after_mutation().await);
            coord.emit_workspace_event("mcpCatalogChanged", json!({}));
            let ws_rows = scan_flock_room_all(runtime.repo_client(), &ws, RoomKey::flock(&wf_id))
                .await
                .map(|s| map_to_flock_rows(&s.rows))
                .unwrap_or_default();
            build_default_mcp_response(
                &ws_rows,
                true,
                Some(val),
                !runtime.workspace_read_only_for(&ws),
            )
        }
        ProjectSettingsParams::DeleteLocalProject {
            workspace_id,
            machine_id,
            local_project_id,
            ..
        } => {
            let ws = effective_workspace.unwrap_or(WorkspaceId(workspace_id));
            pregate_workspace_write(runtime, &ws).await?;
            let ns = runtime.open_namespace(&ws).await?;
            ns.flock(machine_flock_id(&ws, &MachineId(machine_id)))
                .batch(
                    vec![flock_delete(&["localProject", &local_project_id])],
                    None,
                )
                .await
                .map_err(map_client_err)?;
            Ok(json!({ "outcome": "deleted" }))
        }
        ProjectSettingsParams::GetHistory { .. } => Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            "unsupported_method: projectSettings.getHistory",
        )),
        ProjectSettingsParams::SyncHistory {
            workspace_id,
            machine_id,
            local_project_id,
            provider,
            ..
        } => {
            let ws = effective_workspace.unwrap_or(WorkspaceId(workspace_id));
            pregate_workspace_write(runtime, &ws).await?;
            let raw = project_history_request(
                runtime,
                &ws,
                &machine_id,
                json!({
                    "type": "local-project/sync-history",
                    "localProjectId": local_project_id,
                    "provider": provider,
                }),
            )
            .await?;
            let state =
                build_history_provider_state(&raw, &provider, Some(now_epoch_ms(runtime) as f64));
            Ok(json!({
                "outcome": "historySynced",
                "provider": state,
            }))
        }
        ProjectSettingsParams::ImportHistory {
            workspace_id,
            machine_id,
            local_project_id,
            provider,
            acp_session_ids,
            ..
        } => {
            let ws = effective_workspace.unwrap_or(WorkspaceId(workspace_id));
            pregate_workspace_write(runtime, &ws).await?;
            let raw = project_history_request(
                runtime,
                &ws,
                &machine_id,
                json!({
                    "type": "local-project/import-history",
                    "localProjectId": local_project_id,
                    "provider": provider,
                    "acpSessionIds": acp_session_ids,
                }),
            )
            .await?;
            let catalog_obj = raw.get("catalog").unwrap_or(&raw);
            let state = build_history_provider_state(
                catalog_obj,
                &provider,
                Some(now_epoch_ms(runtime) as f64),
            );
            let summary = build_history_sync_summary(raw.get("summary"));
            Ok(json!({
                "outcome": "historyImported",
                "provider": state,
                "summary": summary,
            }))
        }
        ProjectSettingsParams::ResolveHistoryConflict {
            workspace_id,
            machine_id,
            local_project_id,
            provider,
            session_id,
            acp_session_id,
            ..
        } => {
            let ws = effective_workspace.unwrap_or(WorkspaceId(workspace_id));
            pregate_workspace_write(runtime, &ws).await?;
            let raw = project_history_request(
                runtime,
                &ws,
                &machine_id,
                json!({
                    "type": "local-project/resolve-history-conflict",
                    "localProjectId": local_project_id,
                    "provider": provider,
                    "sessionId": session_id,
                    "acpSessionId": acp_session_id,
                }),
            )
            .await?;
            let catalog_obj = raw.get("catalog").unwrap_or(&raw);
            let state = build_history_provider_state(
                catalog_obj,
                &provider,
                Some(now_epoch_ms(runtime) as f64),
            );
            Ok(json!({
                "outcome": "historyConflictResolved",
                "provider": state,
            }))
        }
    }
}

pub(super) async fn handle_remote_settings(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: RemoteSettingsParams = decode_params("remoteSettings", params)?;
    let ws_for_gate = effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()));
    if p.edit.is_some() {
        pregate_workspace_write(runtime, &ws_for_gate).await?;
    }
    let (ws, ns, coord) = resolve_s1_ctx(runtime, Some(ws_for_gate)).await?;

    if let Some(edit) = p.edit {
        let trimmed_name = edit.name.trim();
        if trimmed_name.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid_params: setting name must not be empty",
            ));
        }
        match edit.item.kind {
            RemoteSettingKind::Machine => {
                let room = format!("machine-{}", edit.item.id);
                ns.meta()
                    .batch(
                        vec![set_doc_meta_field(
                            &room,
                            "name",
                            wire_value_from_json(&json!(trimmed_name))?,
                        )],
                        None,
                    )
                    .await
                    .map_err(map_client_err)?;
                coord.flush_after_mutation().await?;
            }
            RemoteSettingKind::Agent => {
                let settings_flock = ns.flock(settings_flock_id(&ws));
                let entry_val = json!({
                    "id": edit.item.id,
                    "name": trimmed_name,
                    "machineId": edit.item.machine_id,
                    "prompt": edit.prompt,
                });
                settings_flock
                    .batch(
                        vec![flock_put(&["agent", &edit.item.id], &entry_val)?],
                        None,
                    )
                    .await
                    .map_err(map_client_err)?;
            }
        }
    }

    let mut settings = Vec::new();
    match p.kind {
        RemoteSettingKind::Machine => {
            let ms = collect_machine_settings(runtime, &ws, None).await?;
            if let Some(arr) = ms.get("machines").and_then(serde_json::Value::as_array) {
                for m in arr {
                    let id = m
                        .get("id")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let name = m
                        .get("name")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or(&id)
                        .to_string();
                    settings.push(RemoteSetting {
                        kind: RemoteSettingKind::Machine,
                        id,
                        name,
                        machine_id: None,
                        machine_name: None,
                        read_only: Some(false),
                        detail: m
                            .get("os")
                            .and_then(serde_json::Value::as_str)
                            .map(ToOwned::to_owned),
                        prompt: None,
                    });
                }
            }
        }
        RemoteSettingKind::Agent => {
            let stored_agents = ns
                .flock(settings_flock_id(&ws))
                .scan(
                    loro_repo_client::loro_repo_types::FlockScanQuery {
                        prefix: Some(flock_key(&["agent"])),
                        ..Default::default()
                    },
                    read_mode(runtime),
                )
                .await
                .unwrap_or_default();
            let mut seen = BTreeSet::new();
            for row in stored_agents {
                if let Some(id) = flock_entry_key_strings(&row).get(1).cloned()
                    && let Ok(v) = json_from_wire_value(row.value)
                {
                    seen.insert(id.clone());
                    settings.push(RemoteSetting {
                        kind: RemoteSettingKind::Agent,
                        id,
                        name: v
                            .get("name")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        machine_id: v
                            .get("machineId")
                            .and_then(serde_json::Value::as_str)
                            .map(ToOwned::to_owned),
                        machine_name: None,
                        read_only: Some(false),
                        detail: None,
                        prompt: v
                            .get("prompt")
                            .and_then(serde_json::Value::as_str)
                            .map(ToOwned::to_owned),
                    });
                }
            }
            let ms = collect_machine_settings(runtime, &ws, None).await?;
            if let Some(arr) = ms.get("machines").and_then(serde_json::Value::as_array) {
                for m in arr {
                    let mid = m
                        .get("id")
                        .and_then(serde_json::Value::as_str)
                        .map(ToOwned::to_owned);
                    let mname = m
                        .get("name")
                        .and_then(serde_json::Value::as_str)
                        .map(ToOwned::to_owned);
                    if let Some(agents) = m.get("agents").and_then(serde_json::Value::as_array) {
                        for ag in agents {
                            let id = ag
                                .get("id")
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            if seen.insert(id.clone()) {
                                settings.push(RemoteSetting {
                                    kind: RemoteSettingKind::Agent,
                                    id,
                                    name: ag
                                        .get("name")
                                        .and_then(serde_json::Value::as_str)
                                        .unwrap_or("")
                                        .to_string(),
                                    machine_id: mid.clone(),
                                    machine_name: mname.clone(),
                                    read_only: Some(false),
                                    detail: ag
                                        .get("agentType")
                                        .and_then(serde_json::Value::as_str)
                                        .map(ToOwned::to_owned),
                                    prompt: None,
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    encode_result("remoteSettings", RemoteSettingsResult { settings })
}

pub(super) async fn handle_status_view_command(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: StatusViewCommandParams = decode_params("statusViewCommand", params)?;
    let ws_for_gate = effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()));
    pregate_workspace_write(runtime, &ws_for_gate).await?;
    let (ws, _ns, coord) = resolve_s1_ctx(runtime, Some(ws_for_gate)).await?;
    drop(runtime.enforce_workspace_gate(&ws).await?);

    let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
    let current_user_id = runtime.resolved_user_id().await;
    let now_ms = i64::try_from(now_epoch_ms(runtime)).unwrap_or(i64::MAX);
    let writes = coord
        .mutate_catalog_cas("statusViewCommand", |meta_rows| {
            let catalog = merge_workspace_catalog(
                meta_rows,
                &snap.machine_rows,
                &snap.workspace_rows,
                &[],
                &CatalogLabels::default(),
            );
            let planned = plan_status_view_writes_with_scope(
                &catalog.sessions,
                catalog.pin_sections.as_deref().unwrap_or(&[]),
                &p.command,
                now_ms,
                p.scope,
                current_user_id.as_deref(),
            );
            let mut meta_ops = Vec::new();
            let mut ws_ops = Vec::new();
            for w in &planned {
                match w {
                    PlannedStatusViewWrite::MetaField {
                        session_id,
                        field,
                        value,
                    } => {
                        let doc_id = session_doc_id(&SessionId(session_id.clone()));
                        if value.is_null() {
                            meta_ops.push(flock_delete(&["m", &doc_id, field]));
                        } else {
                            meta_ops.push(set_doc_meta_field(
                                &doc_id,
                                field,
                                wire_value_from_json(value)?,
                            ));
                        }
                    }
                    PlannedStatusViewWrite::WorkspacePinSection { section_id, value } => {
                        match value {
                            Some(v) => ws_ops.push(flock_put(&["pinSection", section_id], v)?),
                            None => ws_ops.push(flock_delete(&["pinSection", section_id])),
                        }
                    }
                }
            }
            Ok((CatalogMutationOps { meta_ops, ws_ops }, planned.len()))
        })
        .await?;

    encode_result("statusViewCommand", StatusViewCommandResult { writes })
}

fn project_mcp_key_json(
    project_kind: &str,
    machine_id: Option<&str>,
    local_project_id: Option<&str>,
    repo_full_name: Option<&str>,
) -> PortResult<String> {
    let parts: Vec<String> = if project_kind == "github" {
        let repo = repo_full_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "invalid_params: repoFullName required for github project",
                )
            })?
            .to_ascii_lowercase();
        vec!["v1".to_string(), "github".to_string(), repo]
    } else {
        let mid = machine_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "invalid_params: machineId required for local project",
                )
            })?;
        let lp_id = local_project_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "invalid_params: localProjectId required for local project",
                )
            })?;
        vec![
            "v1".to_string(),
            "local".to_string(),
            mid.to_string(),
            lp_id.to_string(),
        ]
    };
    serde_json::to_string(&parts)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("encode mcp key: {e}")))
}

fn build_default_mcp_response(
    ws_rows: &[FlockRow],
    ws_synced: bool,
    row_value: Option<Value>,
    can_manage: bool,
) -> PortResult<Value> {
    let mcp = build_mcp_catalog(ws_rows, ws_synced);
    let stored_ids: Option<Vec<String>> = row_value
        .as_ref()
        .and_then(|v| v.get("ids").and_then(Value::as_array))
        .map(|arr| {
            arr.iter()
                .filter_map(|x| {
                    x.as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                })
                .collect()
        });
    let customized = stored_ids.is_some();
    let selected_ids: Vec<String> = match stored_ids {
        Some(ids) => ids,
        None => mcp
            .servers
            .iter()
            .filter(|s| s.enabled_by_default)
            .map(|s| s.id.clone())
            .collect(),
    };
    let servers: Vec<Value> = mcp
        .servers
        .into_iter()
        .map(|s| {
            json!({
                "id": s.id,
                "name": s.name,
                "transport": s.transport,
                "description": s.description,
                "connectionSummary": s.connection_summary,
                "enabledByDefault": s.enabled_by_default,
                "configured": true,
            })
        })
        .collect();
    Ok(json!({
        "outcome": "defaultMcp",
        "state": {
            "servers": servers,
            "selectedIds": selected_ids,
            "customized": customized,
            "inheritingMachineDefault": !customized,
            "canManage": can_manage,
        }
    }))
}

fn build_history_provider_state(
    raw_catalog: &Value,
    provider_param: &Value,
    now_ms: Option<f64>,
) -> Value {
    let cli_type = provider_param
        .get("cliType")
        .and_then(Value::as_str)
        .unwrap_or("custom");
    let agent_type = provider_param
        .get("agentType")
        .and_then(Value::as_str)
        .unwrap_or("custom");
    let agent_config_id = provider_param
        .get("agentConfigId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mut provider_ref = json!({
        "cliType": cli_type,
        "agentType": agent_type,
    });
    if let Some(cfg_id) = agent_config_id {
        if let Some(obj) = provider_ref.as_object_mut() {
            obj.insert("agentConfigId".to_owned(), json!(cfg_id));
        }
    }

    let provider_key = raw_catalog
        .get("providerKey")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("{cli_type}:{agent_type}"));
    let label = raw_catalog
        .get("label")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| match agent_type {
            "claude" => "Claude".to_string(),
            "codex" => "Codex".to_string(),
            "grok" => "Grok".to_string(),
            other => other.to_string(),
        });
    let can_sync = raw_catalog
        .get("canSync")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let last_listed_at = raw_catalog
        .get("lastListedAt")
        .and_then(Value::as_f64)
        .or(now_ms);

    let sessions: Vec<Value> = raw_catalog
        .get("sessions")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let acp_id = item
                        .get("acpSessionId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())?;
                    let title = item
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("Untitled")
                        .to_string();
                    let updated_at = match item.get("updatedAt") {
                        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
                        Some(Value::Number(n)) => n
                            .as_i64()
                            .or_else(|| n.as_f64().map(|f| f as i64))
                            .and_then(chrono::DateTime::from_timestamp_millis)
                            .map(|dt| dt.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()),
                        _ => None,
                    };
                    let imported_sid = item
                        .get("importedSessionId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned);
                    let status = match item.get("status").and_then(Value::as_str) {
                        Some(s @ ("available" | "imported" | "sync_conflict")) => s,
                        _ if item.get("conflict").and_then(Value::as_bool) == Some(true) => {
                            "sync_conflict"
                        }
                        _ if item.get("imported").and_then(Value::as_bool) == Some(true)
                            || imported_sid.is_some() =>
                        {
                            "imported"
                        }
                        _ => "available",
                    };
                    Some(json!({
                        "acpSessionId": acp_id,
                        "title": title,
                        "updatedAt": updated_at,
                        "importedSessionId": imported_sid,
                        "status": status,
                    }))
                })
                .collect()
        })
        .unwrap_or_default();

    json!({
        "providerKey": provider_key,
        "provider": provider_ref,
        "label": label,
        "canSync": can_sync,
        "lastListedAt": last_listed_at,
        "sessions": sessions,
    })
}

fn build_history_sync_summary(raw: Option<&Value>) -> Value {
    let map = raw.and_then(Value::as_object);
    let get_int = |k: &str| -> i64 {
        map.and_then(|m| m.get(k))
            .and_then(Value::as_i64)
            .unwrap_or(0)
    };
    let imported = get_int("imported");
    let refreshed = map
        .and_then(|m| m.get("refreshed").or_else(|| m.get("updated")))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let skipped = get_int("skipped");
    let conflicted = map
        .and_then(|m| m.get("conflicted").or_else(|| m.get("conflicts")))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let failures: Vec<Value> = map
        .and_then(|m| m.get("failures"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|f| {
                    let acp_id = f.get("acpSessionId").and_then(Value::as_str)?;
                    let msg = f.get("message").and_then(Value::as_str).unwrap_or("Failed");
                    Some(json!({
                        "acpSessionId": acp_id,
                        "message": msg,
                    }))
                })
                .collect()
        })
        .unwrap_or_default();
    let failed = map
        .and_then(|m| m.get("failed"))
        .and_then(Value::as_i64)
        .unwrap_or(failures.len() as i64);
    let listed = map
        .and_then(|m| m.get("listed"))
        .and_then(Value::as_i64)
        .unwrap_or(imported + refreshed + skipped + conflicted + failed);

    json!({
        "listed": listed,
        "imported": imported,
        "refreshed": refreshed,
        "skipped": skipped,
        "conflicted": conflicted,
        "failed": failed,
        "failures": failures,
    })
}

// ---------------------------------------------------------------------------
// Schedule repository (`runtime/schedules.ts` `scheduleRepository` +
// `runtime/handlers/schedules.ts` `draftInput`/`triggerOf`). The per-schedule
// document is written first, then its fingerprinted `{ws}:sr` row.
// ---------------------------------------------------------------------------

pub(super) fn schedule_error(code: &str) -> PortError {
    let kind = match code {
        "schedule_not_owner" | "schedule_message_read_only" => PortErrorKind::Forbidden,
        "schedule_not_found" => PortErrorKind::NotFound,
        "schedule_conflict" | "schedule_deleted" => PortErrorKind::Conflict,
        "schedule_machine_unsupported" | "schedule_write_unknown" => PortErrorKind::Unavailable,
        _ => PortErrorKind::InvalidInput,
    };
    PortError::new(kind, code)
}

pub(super) fn text_of(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn schedule_doc_roots() -> BTreeMap<String, DocRootContainerKind> {
    BTreeMap::from([
        ("definition".to_string(), DocRootContainerKind::Map),
        ("prompt".to_string(), DocRootContainerKind::Text),
        ("message".to_string(), DocRootContainerKind::Map),
        ("timeline".to_string(), DocRootContainerKind::List),
    ])
}

fn schedule_doc(ns: &Namespace, schedule_id: &str) -> loro_repo_client::DocHandle {
    ns.doc(schedule_doc_id(schedule_id), None)
        .with_root_containers(schedule_doc_roots())
}

/// Canonical JSON as `canonicalScheduleJson`: keys in UTF-16 order, nulls dropped.
fn canonical_schedule_json(value: &Value, out: &mut String) {
    match value {
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                canonical_schedule_json(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            let mut entries: Vec<_> = map.iter().filter(|(_, v)| !v.is_null()).collect();
            entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            for (i, (k, v)) in entries.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String(k.clone()).to_string());
                out.push(':');
                canonical_schedule_json(v, out);
            }
            out.push('}');
        }
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.fract() == 0.0 && f.abs() < 9.007_199_254_740_992e15 => {
                out.push_str(&format!("{}", f as i64));
            }
            _ => out.push_str(&n.to_string()),
        },
        other => out.push_str(&other.to_string()),
    }
}

pub(super) fn canonical_schedule(value: &Value) -> String {
    let mut out = String::new();
    canonical_schedule_json(value, &mut out);
    out
}

/// `scheduleDefinitionFingerprint`: what the machine executes, without display fields.
fn schedule_fingerprint(definition: &Value, prompt: &str) -> String {
    use sha2::Digest;
    let mut execution = definition.as_object().cloned().unwrap_or_default();
    for key in ["title", "createdAt", "updatedAt", "createdBy"] {
        execution.remove(key);
    }
    execution
        .entry("destination")
        .or_insert_with(|| json!({ "kind": "new_session" }));
    let digest = canonical_schedule(&json!({ "definition": execution, "prompt": prompt }));
    hex::encode(sha2::Sha256::digest(digest.as_bytes()))
}

fn is_elevated_permission(value: &str) -> bool {
    matches!(
        value,
        "agent-full-access"
            | "danger-full-access"
            | "dontAsk"
            | "bypassPermissions"
            | "yolo"
            | "always-approve"
    )
}

/// `buildScheduleRegistryRow`: the `{ws}:sr` row that publishes a document.
fn schedule_registry_row(definition: &Value, prompt: &str) -> Value {
    let agent = definition.get("agent").unwrap_or(&serde_json::Value::Null);
    let elevated = agent
        .get("modeId")
        .and_then(serde_json::Value::as_str)
        .is_some_and(is_elevated_permission)
        || agent
            .get("configOptionValues")
            .unwrap_or(&serde_json::Value::Null)
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(_, v)| v.as_str())
            .any(is_elevated_permission);
    let mut row = json!({
        "scheduleId": definition.get("scheduleId").unwrap_or(&serde_json::Value::Null), "title": definition.get("title").unwrap_or(&serde_json::Value::Null),
        "ownerId": definition.get("ownerId").unwrap_or(&serde_json::Value::Null), "machineId": definition.get("machineId").unwrap_or(&serde_json::Value::Null),
        "enabled": definition.get("enabled").unwrap_or(&serde_json::Value::Null), "activationId": definition.get("activationId").unwrap_or(&serde_json::Value::Null),
        "activeFrom": definition.get("activeFrom").unwrap_or(&serde_json::Value::Null), "trigger": definition.get("trigger").unwrap_or(&serde_json::Value::Null),
        "destination": definition.get("destination").unwrap_or(&serde_json::Value::Null), "agentConfigId": agent.get("agentConfigId").unwrap_or(&serde_json::Value::Null),
        "createdAt": definition.get("createdAt").unwrap_or(&serde_json::Value::Null), "updatedAt": definition.get("updatedAt").unwrap_or(&serde_json::Value::Null),
        "elevatedPermissions": elevated,
        "definitionFingerprint": schedule_fingerprint(definition, prompt),
    });
    let project = definition.get("project").unwrap_or(&Value::Null);
    match project.get("kind").and_then(Value::as_str) {
        Some("github") => {
            if let Some(obj) = row.as_object_mut() {
                obj.insert("projectKind".to_owned(), json!("github"));
                obj.insert(
                    "projectKey".to_owned(),
                    project.get("repoFullName").cloned().unwrap_or(Value::Null),
                );
            }
        }
        Some("local") => {
            if let Some(obj) = row.as_object_mut() {
                obj.insert("projectKind".to_owned(), json!("local"));
                obj.insert(
                    "projectKey".to_owned(),
                    project
                        .get("localProjectId")
                        .cloned()
                        .unwrap_or(Value::Null),
                );
            }
        }
        _ => {}
    }
    row
}

/// A schedule document as read back: definition, prompt and timeline.
pub(super) struct ScheduleDocument {
    pub(super) definition: Value,
    pub(super) prompt: String,
    pub(super) timeline: Vec<Value>,
    pub(super) message: bool,
}

pub(super) async fn read_schedule_document(
    ns: &Namespace,
    schedule_id: &str,
) -> PortResult<Option<ScheduleDocument>> {
    let root = match super::read_session_doc_root(
        &schedule_doc(ns, schedule_id),
        ReadMode::PullOnce,
    )
    .await
    {
        Ok((_, root)) => root,
        Err(err) if err.kind == PortErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err),
    };
    if !root
        .get("definition")
        .is_some_and(serde_json::Value::is_object)
        || root
            .get("definition")
            .and_then(|v| v.get("scheduleId"))
            .unwrap_or(&serde_json::Value::Null)
            != schedule_id
    {
        return Ok(None);
    }
    Ok(Some(ScheduleDocument {
        definition: root
            .get("definition")
            .cloned()
            .unwrap_or(serde_json::Value::Null),
        prompt: root
            .get("prompt")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string(),
        timeline: root
            .get("timeline")
            .and_then(serde_json::Value::as_array)
            .cloned()
            .unwrap_or_default(),
        message: root
            .get("message")
            .and_then(|v| v.get("payload"))
            .is_some_and(serde_json::Value::is_object),
    }))
}

/// `owned`: the caller's own, editable schedule.
async fn owned_schedule(
    ns: &Namespace,
    registry: &loro_repo_client::FlockHandle,
    schedule_id: &str,
    actor: &str,
) -> PortResult<ScheduleDocument> {
    let row = registry_get(registry, &["schedule", schedule_id]).await?;
    let document = read_schedule_document(ns, schedule_id).await?;
    if document.as_ref().is_some_and(|d| d.message) {
        return Err(schedule_error("schedule_message_read_only"));
    }
    let (Some(row), Some(document)) = (row, document) else {
        return Err(schedule_error("schedule_not_found"));
    };
    if row.get("ownerId").unwrap_or(&serde_json::Value::Null) != actor
        || document
            .definition
            .get("ownerId")
            .unwrap_or(&serde_json::Value::Null)
            != actor
    {
        return Err(schedule_error("schedule_not_owner"));
    }
    Ok(document)
}

/// `write`: rewrites the document, then republishes its registry row unless deleted.
async fn write_schedule_document(
    ns: &Namespace,
    registry: &loro_repo_client::FlockHandle,
    document: &ScheduleDocument,
    previous_timeline_len: Option<usize>,
) -> PortResult<()> {
    let schedule_id = text_of(
        document
            .definition
            .get("scheduleId")
            .unwrap_or(&serde_json::Value::Null),
    )
    .to_string();
    let appended: Vec<&Value> = document
        .timeline
        .iter()
        .skip(previous_timeline_len.unwrap_or(0))
        .collect();
    let mut ops = vec![
        json!({ "op": "set", "path": ["definition"], "value": document.definition }),
        json!({ "op": "set", "path": ["prompt"], "value": document.prompt }),
    ];
    if !appended.is_empty() {
        ops.push(json!({ "op": "arr_splice", "path": ["timeline"],
            "at": previous_timeline_len.unwrap_or(0), "del": 0, "items": appended }));
    }
    let patch = crate::rooms::wire_patch_from_ops(Value::Array(ops))?;
    schedule_doc(ns, &schedule_id)
        .apply_patch(patch.0, None)
        .await
        .map_err(map_client_err)?;
    if registry_get(registry, &["tombstone", &schedule_id])
        .await?
        .is_some()
    {
        return Err(schedule_error("schedule_deleted"));
    }
    let row = schedule_registry_row(&document.definition, &document.prompt);
    registry
        .batch(vec![flock_put(&["schedule", &schedule_id], &row)?], None)
        .await
        .map_err(map_client_err)?;
    Ok(())
}

/// What a save writes: the editor's draft after `draftInput`.
pub(super) struct ScheduleSave<'a> {
    pub(super) schedule_id: &'a str,
    pub(super) input: Value,
    pub(super) actor: &'a str,
    pub(super) now: u64,
    pub(super) activity_id: &'a str,
    pub(super) create: bool,
}

/// `save`: creates or edits a schedule; retrying the same request completes it.
pub(super) async fn save_schedule(
    ns: &Namespace,
    ws: &WorkspaceId,
    args: ScheduleSave<'_>,
) -> PortResult<()> {
    if !is_schedule_identifier(args.schedule_id) || !is_schedule_identifier(args.activity_id) {
        return Err(schedule_error("schedule_invalid"));
    }
    let title = text_of(args.input.get("title").unwrap_or(&serde_json::Value::Null))
        .trim()
        .to_string();
    if title.is_empty() || title.encode_utf16().count() > 200 {
        return Err(schedule_error("schedule_title_invalid"));
    }
    let registry = ns.flock(schedule_registry_flock_id(ws));
    let previous = if args.create {
        let read = read_schedule_document(ns, args.schedule_id).await?;
        if read.as_ref().is_some_and(|d| d.message) {
            return Err(schedule_error("schedule_conflict"));
        }
        read
    } else {
        Some(owned_schedule(ns, &registry, args.schedule_id, args.actor).await?)
    };
    let incoming = json!({
        "title": title, "machineId": args.input.get("machineId").unwrap_or(&serde_json::Value::Null), "trigger": args.input.get("trigger").unwrap_or(&serde_json::Value::Null),
        "agent": args.input.get("agent").unwrap_or(&serde_json::Value::Null), "project": args.input.get("project").unwrap_or(&serde_json::Value::Null),
        "destination": args.input.get("destination").unwrap_or(&serde_json::Value::Null),
    });
    let prompt = text_of(args.input.get("prompt").unwrap_or(&serde_json::Value::Null)).to_string();
    if let Some(previous) = &previous
        && let Some(prior) = previous
            .timeline
            .iter()
            .find(|e| e.get("id").unwrap_or(&serde_json::Value::Null) == &args.activity_id)
    {
        let d = &previous.definition;
        let stored = json!({ "title": d.get("title").unwrap_or(&serde_json::Value::Null), "machineId": d.get("machineId").unwrap_or(&serde_json::Value::Null),
            "trigger": d.get("trigger").unwrap_or(&serde_json::Value::Null), "agent": d.get("agent").unwrap_or(&serde_json::Value::Null), "project": d.get("project").unwrap_or(&serde_json::Value::Null),
            "destination": d.get("destination").unwrap_or(&serde_json::Value::Null), "prompt": previous.prompt });
        let mut asked = incoming.clone();
        crate::util::json_set(&mut asked, "prompt", json!(prompt))?;
        if prior.get("actorId").unwrap_or(&serde_json::Value::Null) != &args.actor
            || d.get("ownerId").unwrap_or(&serde_json::Value::Null) != args.actor
            || prior.get("kind").unwrap_or(&serde_json::Value::Null)
                != if args.create { "created" } else { "edited" }
            || canonical_schedule(&stored) != canonical_schedule(&asked)
        {
            return Err(schedule_error("schedule_conflict"));
        }
        return write_schedule_document(ns, &registry, previous, Some(previous.timeline.len()))
            .await;
    }
    if args.create && previous.is_some() {
        return Err(schedule_error("schedule_conflict"));
    }
    let prior = previous.as_ref().map(|p| &p.definition);
    let policy = |key: &str, default: Value| {
        prior
            .map(|d| d[key].clone())
            .filter(|v| !v.is_null())
            .unwrap_or(default)
    };
    let mut definition = json!({
        "scheduleId": args.schedule_id,
        "title": title,
        "ownerId": args.actor,
        "machineId": incoming.get("machineId").unwrap_or(&serde_json::Value::Null),
        "enabled": prior.map_or(Value::Bool(true), |d| d.get("enabled").cloned().unwrap_or(serde_json::Value::Null)),
        "activationId": crate::util::random_uuid_v4()?,
        "activeFrom": args.now,
        "trigger": incoming.get("trigger").unwrap_or(&serde_json::Value::Null),
        "misfirePolicy": policy("misfirePolicy", json!({ "kind": "run_once" })),
        "overlapPolicy": policy("overlapPolicy", json!("queue_one")),
        "agent": incoming.get("agent").unwrap_or(&serde_json::Value::Null),
        "destination": incoming.get("destination").unwrap_or(&serde_json::Value::Null),
        "retryPolicy": policy("retryPolicy",
            json!({ "dispatchMaxAttempts": 5, "dispatchMaxAgeMs": 86_400_000 })),
        "createdAt": prior.map_or(json!(args.now), |d| d.get("createdAt").cloned().unwrap_or(serde_json::Value::Null)),
        "updatedAt": args.now,
        "createdBy": prior.map_or(json!(args.actor), |d| d.get("createdBy").cloned().unwrap_or(serde_json::Value::Null)),
    });
    if !incoming
        .get("project")
        .is_none_or(serde_json::Value::is_null)
    {
        crate::util::json_set(
            &mut definition,
            "project",
            incoming
                .get("project")
                .cloned()
                .unwrap_or(serde_json::Value::Null),
        )?;
    }
    let previous_len = previous.as_ref().map(|p| p.timeline.len());
    let mut timeline = previous.map(|p| p.timeline).unwrap_or_default();
    timeline.push(json!({
        "id": args.activity_id,
        "kind": if previous_len.is_some() { "edited" } else { "created" },
        "actorId": args.actor,
        "createdAt": args.now,
    }));
    let document = ScheduleDocument {
        definition,
        prompt,
        timeline,
        message: false,
    };
    write_schedule_document(ns, &registry, &document, previous_len).await
}

/// `setEnabled`: pause keeps the activation; resume starts a new one.
async fn set_schedule_enabled(
    ns: &Namespace,
    ws: &WorkspaceId,
    schedule_id: &str,
    enabled: bool,
    actor: &str,
    now: u64,
    request_id: &str,
) -> PortResult<()> {
    let registry = ns.flock(schedule_registry_flock_id(ws));
    let mut document = owned_schedule(ns, &registry, schedule_id, actor).await?;
    let kind = if enabled { "resumed" } else { "paused" };
    let len = document.timeline.len();
    if let Some(prior) = document
        .timeline
        .iter()
        .find(|e| e.get("id").unwrap_or(&serde_json::Value::Null) == request_id)
    {
        if prior.get("kind").unwrap_or(&serde_json::Value::Null) != kind
            || prior.get("actorId").unwrap_or(&serde_json::Value::Null) != actor
        {
            return Err(schedule_error("schedule_conflict"));
        }
        return write_schedule_document(ns, &registry, &document, Some(len)).await;
    }
    crate::util::json_set(&mut document.definition, "enabled", json!(enabled))?;
    crate::util::json_set(&mut document.definition, "updatedAt", json!(now))?;
    if enabled {
        crate::util::json_set(
            &mut document.definition,
            "activationId",
            json!(crate::util::random_uuid_v4()?),
        )?;
        crate::util::json_set(&mut document.definition, "activeFrom", json!(now))?;
    }
    document.timeline.push(json!({
        "id": request_id, "kind": kind, "actorId": actor, "createdAt": now,
    }));
    write_schedule_document(ns, &registry, &document, Some(len)).await
}

fn rule_number(rule: &Value, key: &str) -> PortResult<i64> {
    rule[key]
        .as_f64()
        .filter(|n| n.fract() == 0.0)
        .map(|n| n as i64)
        .ok_or_else(|| schedule_error("schedule_trigger_invalid"))
}

fn iso_from_ms(ms: f64) -> PortResult<String> {
    if !ms.is_finite() {
        return Err(schedule_error("schedule_trigger_invalid"));
    }
    Ok(super::now_iso(ms as u64))
}

/// `triggerOf`: the editor's rule as a trigger; an unchanged rule keeps `previous`.
pub(super) fn schedule_trigger_of(
    rule: &Value,
    zone: &str,
    now: u64,
    previous: Option<&Value>,
) -> PortResult<Value> {
    let time_zone = rule
        .get("timeZone")
        .unwrap_or(&serde_json::Value::Null)
        .as_str()
        .filter(|z| !z.is_empty())
        .unwrap_or(zone);
    let kind = text_of(rule.get("kind").unwrap_or(&serde_json::Value::Null));
    let cron = |expression: String| json!({ "kind": "cron", "expression": expression, "timeZone": time_zone });
    let time = || -> PortResult<(i64, i64)> {
        let (hour, minute) = (rule_number(rule, "hour")?, rule_number(rule, "minute")?);
        if !(0..24).contains(&hour) || !(0..60).contains(&minute) {
            return Err(schedule_error("schedule_trigger_invalid"));
        }
        Ok((hour, minute))
    };
    let list = |key: &str, range: std::ops::RangeInclusive<i64>| -> PortResult<String> {
        let mut values: Vec<i64> = rule[key]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_i64)
            .filter(|v| range.contains(v))
            .collect();
        values.sort_unstable();
        values.dedup();
        if values.is_empty() {
            return Err(schedule_error("schedule_trigger_invalid"));
        }
        Ok(values
            .iter()
            .map(i64::to_string)
            .collect::<Vec<_>>()
            .join(","))
    };
    let next = match kind {
        "manual" => json!({ "kind": "manual" }),
        "once" => json!({ "kind": "once",
            "at": iso_from_ms(rule.get("at").and_then(serde_json::Value::as_f64).unwrap_or(f64::NAN))? }),
        "unsupported" => {
            return previous
                .filter(|p| p.get("kind").unwrap_or(&serde_json::Value::Null) != "manual")
                .cloned()
                .ok_or_else(|| schedule_error("schedule_trigger_invalid"));
        }
        "minutes" | "hours" => {
            let every = rule_number(rule, "every")?;
            if every < 1 {
                return Err(schedule_error("schedule_trigger_invalid"));
            }
            let (per, unit_ms, expression) = if kind == "minutes" {
                (60, 60_000, format!("*/{every} * * * *"))
            } else {
                (24, 3_600_000, format!("0 */{every} * * *"))
            };
            if per % every == 0 {
                cron(expression)
            } else {
                let every_ms = every * unit_ms;
                if previous.is_some_and(|p| {
                    p.get("kind").unwrap_or(&serde_json::Value::Null) == "interval"
                        && p.get("everyMs").unwrap_or(&serde_json::Value::Null) == every_ms
                }) {
                    return previous
                        .cloned()
                        .ok_or_else(|| schedule_error("schedule_trigger_invalid"));
                }
                json!({ "kind": "interval", "everyMs": every_ms, "anchorAt": super::now_iso(now) })
            }
        }
        "daily" | "weekdays" | "weekly" | "monthly" => {
            let (hour, minute) = time()?;
            let weekday = match kind {
                "weekdays" => "1-5".to_string(),
                "weekly" => list("weekdays", 0..=6)?,
                _ => "*".to_string(),
            };
            let day = if kind == "monthly" {
                list("days", 1..=31)?
            } else {
                "*".to_string()
            };
            cron(format!("{minute} {hour} {day} * {weekday}"))
        }
        _ => return Err(schedule_error("schedule_trigger_invalid")),
    };
    if let Some(previous) = previous
        && previous.get("kind").unwrap_or(&serde_json::Value::Null)
            == next.get("kind").unwrap_or(&serde_json::Value::Null)
        && previous.get("kind").unwrap_or(&serde_json::Value::Null) != "manual"
        && previous
            .get("expression")
            .unwrap_or(&serde_json::Value::Null)
            == next.get("expression").unwrap_or(&serde_json::Value::Null)
        && previous.get("timeZone").unwrap_or(&serde_json::Value::Null)
            == next.get("timeZone").unwrap_or(&serde_json::Value::Null)
        && previous.get("at").unwrap_or(&serde_json::Value::Null)
            == next.get("at").unwrap_or(&serde_json::Value::Null)
    {
        return Ok(previous.clone());
    }
    Ok(next)
}

pub(super) fn schedule_project_ref(project: &Value) -> PortResult<Value> {
    let invalid = || schedule_error("schedule_invalid");
    if project.is_null() {
        return Ok(Value::Null);
    }
    if project.get("kind").unwrap_or(&serde_json::Value::Null) == "github" {
        let repo = text_of(
            project
                .get("repoFullName")
                .unwrap_or(&serde_json::Value::Null),
        )
        .trim();
        let branch = text_of(project.get("branch").unwrap_or(&serde_json::Value::Null)).trim();
        let parts: Vec<&str> = repo.split('/').collect();
        if parts.len() != 2
            || parts
                .iter()
                .any(|p| p.is_empty() || p.contains(char::is_whitespace))
            || branch.is_empty()
        {
            return Err(invalid());
        }
        return Ok(json!({ "kind": "github", "repoFullName": repo, "branch": branch }));
    }
    let local = text_of(
        project
            .get("localProjectId")
            .unwrap_or(&serde_json::Value::Null),
    )
    .trim();
    if local.is_empty() {
        return Err(invalid());
    }
    let mut out = json!({ "kind": "local", "localProjectId": local });
    if let Some(branch) = project
        .get("branch")
        .unwrap_or(&serde_json::Value::Null)
        .as_str()
        .map(str::trim)
        .filter(|b| !b.is_empty())
    {
        crate::util::json_set(&mut out, "branch", json!(branch))?;
    }
    if let Some(worktree) = project
        .get("useWorktree")
        .and_then(serde_json::Value::as_bool)
    {
        crate::util::json_set(&mut out, "useWorktree", json!(worktree))?;
    }
    Ok(out)
}

/// `draftInput`: an edit keeps Agent options and memory (same Agent), a picked chat
/// destination and the owned chat's epoch.
pub(super) fn schedule_draft_input(
    draft: &Value,
    prior: Option<&Value>,
    zone: &str,
    now: u64,
) -> PortResult<Value> {
    if text_of(draft.get("prompt").unwrap_or(&serde_json::Value::Null)).is_empty() {
        return Err(schedule_error("schedule_prompt_invalid"));
    }
    let agent_config_id = text_of(
        draft
            .get("agentConfigId")
            .unwrap_or(&serde_json::Value::Null),
    );
    let same_agent = prior.is_some_and(|p| {
        p.get("agent")
            .and_then(|v| v.get("agentConfigId"))
            .unwrap_or(&serde_json::Value::Null)
            == agent_config_id
    });
    let mut agent = json!({ "agentConfigId": agent_config_id });
    if same_agent && let Some(p) = prior {
        for key in ["memory", "configOptionValues"] {
            if let Some(val) = p.get("agent").and_then(|a| a.get(key))
                && !val.is_null()
            {
                crate::util::json_set(&mut agent, key, val.clone())?;
            }
        }
    }
    for key in ["modeId", "modelId"] {
        if let Some(v) = draft
            .get(key)
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
            && let Some(obj) = agent.as_object_mut()
        {
            obj.insert(key.to_owned(), json!(v));
        }
    }
    let prior_destination = prior.map(|p| p.get("destination").unwrap_or(&serde_json::Value::Null));
    let destination = match prior_destination {
        Some(d) if d.get("kind").unwrap_or(&serde_json::Value::Null) == "existing_session" => {
            d.clone()
        }
        Some(d)
            if draft.get("destination").unwrap_or(&serde_json::Value::Null) == "own_session"
                && d.get("kind").unwrap_or(&serde_json::Value::Null) == "own_session" =>
        {
            d.clone()
        }
        _ if draft.get("destination").unwrap_or(&serde_json::Value::Null) == "own_session" => {
            json!({ "kind": "own_session", "epoch": 0 })
        }
        _ => json!({ "kind": "new_session" }),
    };
    let project = if destination.get("kind").unwrap_or(&serde_json::Value::Null) == "new_session" {
        schedule_project_ref(draft.get("project").unwrap_or(&serde_json::Value::Null))?
    } else {
        Value::Null
    };
    Ok(json!({
        "title": draft.get("title").unwrap_or(&serde_json::Value::Null), "prompt": draft.get("prompt").unwrap_or(&serde_json::Value::Null), "machineId": draft.get("machineId").unwrap_or(&serde_json::Value::Null),
        "agent": agent, "project": project, "destination": destination,
        "trigger": schedule_trigger_of(draft.get("rule").unwrap_or(&serde_json::Value::Null), zone, now, prior.map(|p| p.get("trigger").unwrap_or(&serde_json::Value::Null)))?,
    }))
}

/// `scheduleMachine`: owner, clock and schedule protocol support from Meta.
pub(super) fn schedule_machine(
    meta_rows: &[FlockRow],
    machine_id: &str,
) -> (String, Option<String>) {
    let doc_id = format!("machine-{machine_id}");
    if is_doc_soft_deleted(meta_rows, &doc_id) {
        return (String::new(), None);
    }
    let fields = doc_fields_from_meta(meta_rows, &doc_id);
    let text = |k: &str| {
        fields
            .get(k)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
    };
    (text("ownerUserId").unwrap_or_default(), text("timeZone"))
}

/// `create` and `edit` from the mobile editor.
async fn save_schedule_from_draft(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    p: &ScheduleCommandParams,
    actor: &str,
) -> PortResult<()> {
    let draft = p
        .draft
        .as_ref()
        .ok_or_else(|| schedule_error("schedule_invalid"))?;
    let machine_id = text_of(draft.get("machineId").unwrap_or(&serde_json::Value::Null));
    let machine_doc_id = format!("machine-{machine_id}");
    let (_, meta_rows) = load_meta_docs_cas(runtime, ws, &[&machine_doc_id]).await?;
    let (owner, zone) = schedule_machine(&meta_rows, machine_id);
    if owner != actor && owner != format!("svc_ws_{}", ws.0) {
        return Err(schedule_error("schedule_not_owner"));
    }
    let agent_listed = super::read_machine_rows(runtime, ws, machine_id)
        .await
        .unwrap_or_default()
        .iter()
        .any(|r| {
            matches!(r.key.as_slice(), [k0, k1] if k0 == "agentConfig" && k1 == text_of(draft.get("agentConfigId").unwrap_or(&Value::Null)))
                && r.value
                    .as_ref()
                    .is_some_and(|v| v.get("machineId").and_then(Value::as_str) == Some(machine_id))
        });
    if !agent_listed {
        return Err(schedule_error("schedule_invalid"));
    }
    let ns = runtime.open_namespace(ws).await?;
    let create = matches!(p.action, ScheduleCommandAction::Create);
    let prior = if create {
        None
    } else {
        let registry = ns.flock(schedule_registry_flock_id(ws));
        Some(owned_schedule(&ns, &registry, &p.schedule_id, actor).await?)
    };
    let now = now_epoch_ms(runtime);
    let input = schedule_draft_input(
        draft,
        prior.as_ref().map(|d| &d.definition),
        zone.as_deref().unwrap_or("UTC"),
        now,
    )?;
    save_schedule(
        &ns,
        ws,
        ScheduleSave {
            schedule_id: &p.schedule_id,
            input,
            actor,
            now,
            activity_id: &p.request_id,
            create,
        },
    )
    .await
}
