//! Wave `S5-A` settings, schedules, remoteSettings, and statusViewCommand handlers.

use std::collections::{BTreeMap, BTreeSet};

use lody_mobile_projection::s5::ops::plan_status_view_writes_with_sections;
use lody_mobile_projection::{
    CatalogLabels, FlockRow, MachineSettingsParams, PlannedStatusViewWrite, ProjectSettingsParams,
    RemoteSetting, RemoteSettingKind, RemoteSettingsParams, RemoteSettingsResult,
    ScheduleCommandAction, ScheduleCommandParams, ScheduleDetailParams, SchedulesParams,
    StatusViewCommandParams, StatusViewCommandResult, build_mcp_catalog, doc_fields_from_meta,
    merge_workspace_catalog,
};
use lody_ports::{MachineId, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::ReadMode;
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{FlockOp, RoomKey, WireValue, WritePrecondition};
use serde_json::{Value, json};

use super::{S3_S4_CAS_RETRIES, best_effort_feature_rpc, now_epoch_ms, read_mode, resolve_s1_ctx};
use super::{decode_params, encode_result};
use crate::catalog_sync::{map_to_flock_rows, scan_flock_room_all};
use crate::commands::is_precondition_failed;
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
    let machine_id = row["machineId"].as_str().unwrap_or("").to_string();
    let enabled = row["enabled"].as_bool().unwrap_or(true);
    let runtime_row = runtime_row.filter(|r| {
        r["activationId"] == row["activationId"]
            && r["observedDefinitionFingerprint"] == row["definitionFingerprint"]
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
        "title": row["title"].as_str().unwrap_or("Untitled schedule"),
        "ownerId": owner_id,
        "isOwner": is_owner,
        "machineId": machine_id,
        "machineName": row.get("machineName").cloned().unwrap_or(Value::Null),
        "machineSupported": machine_supported,
        "agentConfigId": row["agentConfigId"].as_str().unwrap_or("default"),
        "agentName": row.get("agentName").cloned().unwrap_or(Value::Null),
        "agentType": row.get("agentType").cloned().unwrap_or(Value::Null),
        "enabled": enabled,
        "scheduledMessage": row["scheduledMessage"].as_bool().unwrap_or(false),
        "rule": row.get("trigger").cloned().unwrap_or_else(|| json!({ "kind": "manual" })),
        "destination": row["destination"]["kind"].as_str().unwrap_or("new_session"),
        "destinationSessionId": row["destination"].get("sessionId").cloned().unwrap_or(Value::Null),
        "projectKind": row.get("projectKind").cloned().unwrap_or(Value::Null),
        "projectKey": row.get("projectKey").cloned().unwrap_or(Value::Null),
        "projectName": row.get("projectName").cloned().unwrap_or(Value::Null),
        "state": state,
        "lastRunAt": runtime_row.and_then(|r| r["lastDispatch"].get("dispatchedAt").cloned()).unwrap_or(Value::Null),
        "lastSessionId": runtime_row.and_then(|r| r["lastDispatch"].get("sessionId").cloned()).unwrap_or(Value::Null),
        "createdAt": row["createdAt"].as_f64().unwrap_or(0.0),
        "updatedAt": row["updatedAt"].as_f64().unwrap_or(0.0),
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
                row["machineId"].as_str().unwrap_or_default().to_owned(),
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
            let m = doc_fields_from_meta(&meta_rows, &format!("machine-{mid}"));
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
                row["machineId"].as_str().unwrap_or_default(),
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
    let prompt = doc_root["prompt"]
        .as_str()
        .or_else(|| row["prompt"].as_str())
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
        "modelId": doc_root["definition"]["agent"]["modelId"],
        "modeId": doc_root["definition"]["agent"]["modeId"],
        "project": doc_root["definition"]["project"],
    }))
}

pub(super) async fn handle_schedule_command(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: ScheduleCommandParams = decode_params("scheduleCommand", params)?;
    let ws = effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()));
    let invalid = || PortError::new(PortErrorKind::InvalidInput, "schedule_invalid");
    if !is_schedule_identifier(&p.schedule_id) || !is_schedule_identifier(&p.request_id) {
        return Err(invalid());
    }
    let run = match p.action {
        ScheduleCommandAction::Delete => false,
        ScheduleCommandAction::Run => true,
        // A definition change rewrites the per-schedule Loro document and its
        // fingerprinted registry row; that repository is not ported to this client.
        other => {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                format!("schedule_document_write_unavailable: {other:?}"),
            ));
        }
    };
    super::require_writable(runtime)?;
    let actor = super::require_user_id(runtime, None).await?;
    let ns = runtime.open_namespace(&ws).await?;
    let registry = ns.flock(schedule_registry_flock_id(&ws));
    let not_owner = || PortError::new(PortErrorKind::Forbidden, "schedule_not_owner");
    // Tombstone always wins; the definition is retained for history.
    if let Some(tomb) = registry_get(&registry, &["tombstone", &p.schedule_id]).await? {
        if run || tomb["actorId"].as_str() != Some(actor.as_str()) {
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
    if row["ownerId"].as_str() != Some(actor.as_str()) {
        return Err(not_owner());
    }
    let now = now_epoch_ms(runtime);
    let op = if run {
        let request = json!({
            "scheduleId": p.schedule_id, "actorId": actor, "manualRunId": p.request_id,
            "activationId": row["activationId"], "requestedAt": now,
        });
        let key = ["manual", p.schedule_id.as_str(), p.request_id.as_str()];
        if let Some(mut existing) = registry_get(&registry, &key).await? {
            existing["requestedAt"] = json!(0);
            let mut same = request.clone();
            same["requestedAt"] = json!(0);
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

async fn registry_get(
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
        if let Some(script) = raw["scripts"][shell].as_str().filter(|s| !s.is_empty()) {
            out.insert(shell.to_string(), json!(script));
        }
    }
    if let Some(ms) = raw["timeoutMs"].as_f64().filter(|ms| *ms > 0.0) {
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
    if let Some(ms) = config["timeoutMs"].as_f64().filter(|ms| *ms > 0.0) {
        payload["timeoutMs"] = json!(ms.trunc() as i64);
    }
    payload
}

async fn read_machine_os(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    machine_id: &str,
) -> Option<String> {
    let scan = scan_flock_room_all(runtime.repo_client(), ws, RoomKey::meta())
        .await
        .ok()?;
    let rows = map_to_flock_rows(&scan.rows);
    doc_fields_from_meta(&rows, &format!("machine-{machine_id}"))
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
            if keys.len() != 2 {
                continue;
            }
            let Ok(v) = json_from_wire_value(row.value) else {
                continue;
            };
            match keys[0].as_str() {
                "localProject" => {
                    if let Some(root_path) = v["rootPath"].as_str().filter(|s| !s.is_empty()) {
                        projects.push(json!({
                            "id": format!("{mid}:local:{}", keys[1]),
                            "localProjectId": keys[1],
                            "name": v["name"].as_str().unwrap_or(&keys[1]),
                            "rootPath": root_path,
                        }));
                    }
                }
                "agentConfig" => {
                    agents.push(json!({
                        "id": keys[1],
                        "name": v["name"].as_str().unwrap_or(&keys[1]),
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
            let (ws, ns, coord) = resolve_s1_ctx(
                runtime,
                Some(effective_workspace.unwrap_or(WorkspaceId(workspace_id))),
            )
            .await?;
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
            let (ws, ns, coord) = resolve_s1_ctx(
                runtime,
                Some(effective_workspace.unwrap_or(WorkspaceId(workspace_id))),
            )
            .await?;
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
            if !(reply["pong"] == true || reply["message"] == "pong") {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    reply["error"]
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
    request["workspaceId"] = json!(ws.0);
    request["machineId"] = json!(machine_id);
    request["requestedByUserId"] = json!(super::require_user_id(runtime, None).await?);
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
            super::require_writable(runtime)?;
            let ws = effective_workspace.unwrap_or(WorkspaceId(workspace_id));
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
            if !runtime.read_only_offline() {
                drop(
                    ns.sync_rooms(
                        vec![RoomKey::flock(&wf_id)],
                        runtime.effective_remote_id_for(&ws).as_deref(),
                        true,
                    )
                    .await,
                );
            }
            let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
            let ws_scan =
                scan_flock_room_all(runtime.repo_client(), &ws, RoomKey::flock(&wf_id)).await;
            let ws_rows = match ws_scan {
                Ok(s) => map_to_flock_rows(&s.rows),
                Err(_) => snap.workspace_rows.clone(),
            };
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
                    read_mode(runtime),
                )
                .await
                .map_err(map_client_err)?;
            build_default_mcp_response(
                &ws_rows,
                snap.workspace_synced || entry.found,
                entry
                    .found
                    .then(|| json_from_wire_value(WireValue(entry.value)))
                    .transpose()?,
                !runtime.workspace_read_only(),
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
            super::require_writable(runtime)?;
            let (ws, ns, coord) = resolve_s1_ctx(
                runtime,
                Some(effective_workspace.unwrap_or(WorkspaceId(workspace_id))),
            )
            .await?;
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
            let ws_rows = scan_flock_room_all(runtime.repo_client(), &ws, RoomKey::flock(&wf_id))
                .await
                .map(|s| map_to_flock_rows(&s.rows))
                .unwrap_or_default();
            build_default_mcp_response(&ws_rows, true, Some(val), !runtime.workspace_read_only())
        }
        ProjectSettingsParams::DeleteLocalProject {
            workspace_id,
            machine_id,
            local_project_id,
            ..
        } => {
            let ws = effective_workspace.unwrap_or(WorkspaceId(workspace_id));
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
    let (ws, ns, coord) = resolve_s1_ctx(
        runtime,
        Some(effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()))),
    )
    .await?;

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
            if let Some(arr) = ms["machines"].as_array() {
                for m in arr {
                    let id = m["id"].as_str().unwrap_or("").to_string();
                    let name = m["name"].as_str().unwrap_or(&id).to_string();
                    settings.push(RemoteSetting {
                        kind: RemoteSettingKind::Machine,
                        id,
                        name,
                        machine_id: None,
                        machine_name: None,
                        read_only: Some(false),
                        detail: m["os"].as_str().map(ToOwned::to_owned),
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
                        name: v["name"].as_str().unwrap_or("").to_string(),
                        machine_id: v["machineId"].as_str().map(ToOwned::to_owned),
                        machine_name: None,
                        read_only: Some(false),
                        detail: None,
                        prompt: v["prompt"].as_str().map(ToOwned::to_owned),
                    });
                }
            }
            let ms = collect_machine_settings(runtime, &ws, None).await?;
            if let Some(arr) = ms["machines"].as_array() {
                for m in arr {
                    let mid = m["id"].as_str().map(ToOwned::to_owned);
                    let mname = m["name"].as_str().map(ToOwned::to_owned);
                    if let Some(agents) = m["agents"].as_array() {
                        for ag in agents {
                            let id = ag["id"].as_str().unwrap_or("").to_string();
                            if seen.insert(id.clone()) {
                                settings.push(RemoteSetting {
                                    kind: RemoteSettingKind::Agent,
                                    id,
                                    name: ag["name"].as_str().unwrap_or("").to_string(),
                                    machine_id: mid.clone(),
                                    machine_name: mname.clone(),
                                    read_only: Some(false),
                                    detail: ag["agentType"].as_str().map(ToOwned::to_owned),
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
    let (ws, ns, coord) = resolve_s1_ctx(
        runtime,
        Some(effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()))),
    )
    .await?;
    drop(runtime.enforce_workspace_gate(&ws).await?);

    let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
    let catalog = merge_workspace_catalog(
        &snap.meta_rows,
        &snap.machine_rows,
        &snap.workspace_rows,
        &[],
        &CatalogLabels::default(),
    );
    let now_ms = i64::try_from(now_epoch_ms(runtime)).unwrap_or(i64::MAX);
    let planned = plan_status_view_writes_with_sections(
        &catalog.sessions,
        catalog.pin_sections.as_deref().unwrap_or(&[]),
        &p.command,
        now_ms,
    );
    if planned.is_empty() {
        return encode_result("statusViewCommand", StatusViewCommandResult { writes: 0 });
    }

    let mut meta_ops: Vec<FlockOp> = Vec::new();
    let mut ws_ops: Vec<FlockOp> = Vec::new();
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
            PlannedStatusViewWrite::WorkspacePinSection { section_id, value } => match value {
                Some(v) => ws_ops.push(flock_put(&["pinSection", section_id], v)?),
                None => ws_ops.push(flock_delete(&["pinSection", section_id])),
            },
        }
    }

    let any_written = !meta_ops.is_empty() || !ws_ops.is_empty();
    if !meta_ops.is_empty() {
        for attempt in 0..S3_S4_CAS_RETRIES {
            let scan = scan_flock_room_all(runtime.repo_client(), &ws, RoomKey::meta()).await?;
            let pre = WritePrecondition::Cas {
                expected_room_tx_id: scan.room_tx_id,
            };
            match ns.meta().batch(meta_ops.clone(), Some(pre)).await {
                Ok(_) => break,
                Err(err) if is_precondition_failed(&err) && attempt + 1 < S3_S4_CAS_RETRIES => {
                    continue;
                }
                Err(err) => return Err(map_client_err(err)),
            }
        }
    }

    if !ws_ops.is_empty() {
        let wf = ns.flock(workspace_flock_id(&ws));
        wf.batch(ws_ops, None).await.map_err(map_client_err)?;
    }
    if any_written {
        coord.flush_after_mutation().await?;
    }

    encode_result(
        "statusViewCommand",
        StatusViewCommandResult {
            writes: planned.len(),
        },
    )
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
        provider_ref["agentConfigId"] = json!(cfg_id);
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
