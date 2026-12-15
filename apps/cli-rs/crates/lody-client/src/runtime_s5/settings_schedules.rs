//! Wave `S5-A` settings, schedules, remoteSettings, and statusViewCommand handlers.

use std::collections::{BTreeMap, BTreeSet};

use lody_mobile_projection::{
    CatalogLabels, FlockRow, MachineSettingsParams, PlannedStatusViewWrite, ProjectSettingsParams,
    RemoteSetting, RemoteSettingKind, RemoteSettingsParams, RemoteSettingsResult,
    ScheduleCommandAction, ScheduleCommandParams, ScheduleCommandResult, ScheduleDetailParams,
    SchedulesParams, StatusViewCommandParams, StatusViewCommandResult, doc_fields_from_meta,
    merge_workspace_catalog, plan_status_view_writes,
};
use lody_ports::{MachineId, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::ReadMode;
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{FlockOp, RoomKey, WireValue, WritePrecondition};
use serde_json::{Value, json};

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
use crate::runtime_s3_s4::{
    S3_S4_CAS_RETRIES, best_effort_feature_rpc, now_epoch_ms, read_mode, resolve_s1_ctx,
};

fn build_schedule_item_json(
    schedule_id: &str,
    row: &Value,
    runtime_row: Option<&Value>,
    current_user_id: Option<&str>,
    online_machines: &BTreeSet<String>,
) -> Value {
    let owner_id = row["ownerId"].as_str().unwrap_or("").to_string();
    let machine_id = row["machineId"].as_str().unwrap_or("").to_string();
    let enabled = row["enabled"].as_bool().unwrap_or(true);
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
        "rule": row.get("rule").cloned().unwrap_or_else(|| json!({ "kind": "manual" })),
        "destination": row["destination"].as_str().unwrap_or("new_session"),
        "destinationSessionId": row.get("destinationSessionId").cloned().unwrap_or(Value::Null),
        "projectKind": row.get("projectKind").cloned().unwrap_or(Value::Null),
        "projectKey": row.get("projectKey").cloned().unwrap_or(Value::Null),
        "projectName": row.get("projectName").cloned().unwrap_or(Value::Null),
        "state": state,
        "lastRunAt": runtime_row.and_then(|r| r.get("lastRunAt").cloned()).unwrap_or(Value::Null),
        "lastSessionId": runtime_row.and_then(|r| r.get("lastSessionId").cloned()).unwrap_or(Value::Null),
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
    let (ws, _ns, coord) = resolve_s1_ctx(
        runtime,
        Some(effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()))),
    )
    .await?;
    let current_user = runtime.resolved_user_id().await;
    let presence = coord.machine_presence();
    let online_machines: BTreeSet<String> = presence.online_machine_ids.iter().cloned().collect();
    let scan = scan_flock_room_all(
        runtime.repo_client(),
        &ws,
        RoomKey::flock(schedule_registry_flock_id(&ws)),
    )
    .await?;

    let mut tombstones = BTreeSet::new();
    let mut schedules = BTreeMap::new();
    let mut runtimes = BTreeMap::new();
    for (_c, (key, val)) in scan.rows {
        let kind = key.first().and_then(Value::as_str);
        let id = key.get(1).and_then(Value::as_str);
        if let (Some(k), Some(sid)) = (kind, id) {
            match k {
                "tombstone" if !val.is_null() => {
                    tombstones.insert(sid.to_string());
                }
                "schedule" if !val.is_null() => {
                    schedules.insert(sid.to_string(), val);
                }
                "runtime" if !val.is_null() => {
                    runtimes.insert(sid.to_string(), val);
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
            runtimes.get(sid),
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
                && m.get("ownerId").and_then(Value::as_str) == current_user.as_deref()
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
        .get(flock_key(&["runtime", &p.schedule_id]), read_mode(runtime))
        .await
        .map_err(map_client_err)?;
    let rt_row = if rt_entry.found {
        json_from_wire_value(WireValue(rt_entry.value)).ok()
    } else {
        None
    };

    let doc = ns.doc(schedule_doc_id(&p.schedule_id), None);
    let doc_root = crate::runtime_s3_s4::read_session_doc_root(&doc, ReadMode::LocalOnly)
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
        "modelId": doc_root.get("modelId").cloned().or_else(|| row.get("modelId").cloned()).unwrap_or(Value::Null),
        "modeId": doc_root.get("modeId").cloned().or_else(|| row.get("modeId").cloned()).unwrap_or(Value::Null),
        "project": row.get("project").cloned().unwrap_or(Value::Null),
    }))
}

pub(super) async fn handle_schedule_command(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: ScheduleCommandParams = decode_params("scheduleCommand", params)?;
    let (ws, ns, _coord) = resolve_s1_ctx(
        runtime,
        Some(effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()))),
    )
    .await?;
    let sr = ns.flock(schedule_registry_flock_id(&ws));
    let now_ms = now_epoch_ms(runtime) as f64;
    let owner = runtime.resolved_user_id().await.unwrap_or_default();

    match p.action {
        ScheduleCommandAction::Create => {
            let mut val = p.draft.unwrap_or_else(|| json!({}));
            if let Some(obj) = val.as_object_mut() {
                obj.insert("scheduleId".to_string(), json!(p.schedule_id));
                obj.entry("ownerId").or_insert_with(|| json!(owner));
                obj.entry("enabled").or_insert_with(|| json!(true));
                obj.entry("createdAt").or_insert_with(|| json!(now_ms));
                obj.insert("updatedAt".to_string(), json!(now_ms));
            }
            sr.batch(vec![flock_put(&["schedule", &p.schedule_id], &val)?], None)
                .await
                .map_err(map_client_err)?;
        }
        ScheduleCommandAction::Edit => {
            let existing = sr
                .get(flock_key(&["schedule", &p.schedule_id]), read_mode(runtime))
                .await
                .map_err(map_client_err)?;
            let mut val = if existing.found {
                json_from_wire_value(WireValue(existing.value))?
            } else {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    format!("schedule_not_found: {}", p.schedule_id),
                ));
            };
            if let (Some(base), Some(patch)) = (
                val.as_object_mut(),
                p.draft.as_ref().and_then(Value::as_object),
            ) {
                for (k, v) in patch {
                    base.insert(k.clone(), v.clone());
                }
                base.insert("updatedAt".to_string(), json!(now_ms));
            }
            sr.batch(vec![flock_put(&["schedule", &p.schedule_id], &val)?], None)
                .await
                .map_err(map_client_err)?;
        }
        ScheduleCommandAction::Pause | ScheduleCommandAction::Resume => {
            let existing = sr
                .get(flock_key(&["schedule", &p.schedule_id]), read_mode(runtime))
                .await
                .map_err(map_client_err)?;
            if !existing.found {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    format!("schedule_not_found: {}", p.schedule_id),
                ));
            }
            let mut val = json_from_wire_value(WireValue(existing.value))?;
            if let Some(obj) = val.as_object_mut() {
                obj.insert(
                    "enabled".to_string(),
                    json!(matches!(p.action, ScheduleCommandAction::Resume)),
                );
                obj.insert("updatedAt".to_string(), json!(now_ms));
            }
            sr.batch(vec![flock_put(&["schedule", &p.schedule_id], &val)?], None)
                .await
                .map_err(map_client_err)?;
        }
        ScheduleCommandAction::Delete => {
            sr.batch(
                vec![flock_put(
                    &["tombstone", &p.schedule_id],
                    &json!({ "deletedAt": now_ms }),
                )?],
                None,
            )
            .await
            .map_err(map_client_err)?;
        }
        ScheduleCommandAction::Run => {
            let existing = sr
                .get(flock_key(&["schedule", &p.schedule_id]), read_mode(runtime))
                .await
                .map_err(map_client_err)?;
            if !existing.found {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    format!("schedule_not_found: {}", p.schedule_id),
                ));
            }
            let val = json_from_wire_value(WireValue(existing.value))?;
            if let Some(mid) = val["machineId"].as_str()
                && runtime.host_bridge_ref().remote_machine_rpc().is_some()
            {
                drop(
                    best_effort_feature_rpc(
                        runtime,
                        &ws,
                        mid,
                        "schedule/run",
                        json!({
                            "workspaceId": ws.0,
                            "scheduleId": p.schedule_id,
                            "requestId": p.request_id,
                        }),
                    )
                    .await?,
                );
            }
        }
    }

    encode_result(
        "scheduleCommand",
        ScheduleCommandResult {
            schedule_id: p.schedule_id,
        },
    )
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

    let mut machine_ids = BTreeSet::new();
    for row in &meta_rows {
        if row.key.first().and_then(Value::as_str) == Some("m")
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
            drop(
                best_effort_feature_rpc(runtime, &ws, &machine_id, "machine/ping", json!({}))
                    .await?,
            );
            let elapsed = now_epoch_ms(runtime).saturating_sub(t0) as i64;
            collect_machine_settings(runtime, &ws, Some(elapsed)).await
        }
    }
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
            machine_id,
            local_project_id,
            ..
        } => {
            let ws = effective_workspace.unwrap_or(WorkspaceId(workspace_id));
            let ns = runtime.open_namespace(&ws).await?;
            let mf = ns.flock(machine_flock_id(&ws, &MachineId(machine_id)));
            let row = mf
                .get(
                    flock_key(&["localProject", &local_project_id, "worktree"]),
                    read_mode(runtime),
                )
                .await
                .map_err(map_client_err)?;
            let val = if row.found {
                json_from_wire_value(WireValue(row.value))?
            } else {
                Value::Null
            };
            Ok(json!({
                "outcome": "worktree",
                "shell": val.get("shell").and_then(Value::as_str).unwrap_or("bash"),
                "setup": val.get("setup").cloned().unwrap_or_else(|| json!({})),
                "cleanup": val.get("cleanup").cloned().unwrap_or_else(|| json!({})),
            }))
        }
        ProjectSettingsParams::SetWorktree {
            workspace_id,
            machine_id,
            local_project_id,
            phase,
            config,
            ..
        } => {
            let ws = effective_workspace.unwrap_or(WorkspaceId(workspace_id));
            let ns = runtime.open_namespace(&ws).await?;
            let mf = ns.flock(machine_flock_id(&ws, &MachineId(machine_id)));
            let key = flock_key(&["localProject", &local_project_id, "worktree"]);
            let cur = mf
                .get(key.clone(), read_mode(runtime))
                .await
                .map_err(map_client_err)?;
            let mut val = if cur.found {
                json_from_wire_value(WireValue(cur.value))?
            } else {
                json!({ "shell": "bash", "setup": {}, "cleanup": {} })
            };
            if let Some(obj) = val.as_object_mut() {
                obj.insert(phase.clone(), config.clone());
            }
            mf.batch(
                vec![flock_put(
                    &["localProject", &local_project_id, "worktree"],
                    &val,
                )?],
                None,
            )
            .await
            .map_err(map_client_err)?;
            Ok(json!({
                "outcome": "worktreeSaved",
                "phase": phase,
                "config": config,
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
            let ws = effective_workspace.unwrap_or(WorkspaceId(workspace_id));
            let ns = runtime.open_namespace(&ws).await?;
            let key_id = if project_kind == "github" {
                format!("github:{}", repo_full_name.unwrap_or_default())
            } else {
                format!(
                    "{}:local:{}",
                    machine_id.unwrap_or_default(),
                    local_project_id.unwrap_or_default()
                )
            };
            let entry = ns
                .flock(settings_flock_id(&ws))
                .get(
                    flock_key(&["projectDefaultMcp", &key_id]),
                    read_mode(runtime),
                )
                .await
                .map_err(map_client_err)?;
            let selected_ids: Vec<String> = if entry.found {
                serde_json::from_value(json_from_wire_value(WireValue(entry.value))?)
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            Ok(json!({
                "outcome": "defaultMcp",
                "state": {
                    "servers": [],
                    "selectedIds": selected_ids.clone(),
                    "customized": !selected_ids.is_empty(),
                    "inheritingMachineDefault": selected_ids.is_empty(),
                    "canManage": true,
                }
            }))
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
            let ws = effective_workspace.unwrap_or(WorkspaceId(workspace_id));
            let ns = runtime.open_namespace(&ws).await?;
            let key_id = if project_kind == "github" {
                format!("github:{}", repo_full_name.unwrap_or_default())
            } else {
                format!(
                    "{}:local:{}",
                    machine_id.unwrap_or_default(),
                    local_project_id.unwrap_or_default()
                )
            };
            ns.flock(settings_flock_id(&ws))
                .batch(
                    vec![flock_put(
                        &["projectDefaultMcp", &key_id],
                        &json!(server_ids),
                    )?],
                    None,
                )
                .await
                .map_err(map_client_err)?;
            Ok(json!({
                "outcome": "defaultMcp",
                "state": {
                    "servers": [],
                    "selectedIds": server_ids,
                    "customized": true,
                    "inheritingMachineDefault": false,
                    "canManage": true,
                }
            }))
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
        ProjectSettingsParams::GetHistory {
            workspace_id,
            machine_id,
            local_project_id,
            ..
        } => {
            let ws = effective_workspace.unwrap_or(WorkspaceId(workspace_id));
            best_effort_feature_rpc(
                runtime,
                &ws,
                &machine_id,
                "project/history-list",
                json!({ "localProjectId": local_project_id }),
            )
            .await
        }
        ProjectSettingsParams::SyncHistory {
            workspace_id,
            machine_id,
            local_project_id,
            provider,
            ..
        } => {
            let ws = effective_workspace.unwrap_or(WorkspaceId(workspace_id));
            best_effort_feature_rpc(
                runtime,
                &ws,
                &machine_id,
                "project/history-sync",
                json!({ "localProjectId": local_project_id, "provider": provider }),
            )
            .await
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
            best_effort_feature_rpc(
                runtime,
                &ws,
                &machine_id,
                "project/history-import",
                json!({
                    "localProjectId": local_project_id,
                    "provider": provider,
                    "acpSessionIds": acp_session_ids,
                }),
            )
            .await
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
            best_effort_feature_rpc(
                runtime,
                &ws,
                &machine_id,
                "project/history-resolve-conflict",
                json!({
                    "localProjectId": local_project_id,
                    "provider": provider,
                    "sessionId": session_id,
                    "acpSessionId": acp_session_id,
                }),
            )
            .await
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
    let planned = plan_status_view_writes(&catalog.sessions, &p.command, now_ms);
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
                meta_ops.push(set_doc_meta_field(
                    &doc_id,
                    field,
                    wire_value_from_json(value)?,
                ));
            }
            PlannedStatusViewWrite::WorkspacePinSection { section_id, value } => match value {
                Some(v) => ws_ops.push(flock_put(&["pinSection", section_id], v)?),
                None => ws_ops.push(flock_delete(&["pinSection", section_id])),
            },
        }
    }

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
        coord.flush_after_mutation().await?;
    }

    if !ws_ops.is_empty() {
        let wf = ns.flock(workspace_flock_id(&ws));
        wf.batch(ws_ops, None).await.map_err(map_client_err)?;
        coord.flush_after_mutation().await?;
    }

    encode_result(
        "statusViewCommand",
        StatusViewCommandResult {
            writes: planned.len(),
        },
    )
}
