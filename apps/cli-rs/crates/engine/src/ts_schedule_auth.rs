use super::{
    json_values_canonically_equal, non_empty_str, parse_ts_schedule_doc, schedule_doc_room,
};
use crate::hub::{LoroEngineHub, map_v2_err};
use crate::session_loro::loro_to_json;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{PortError, PortErrorKind, PortResult, TsScheduleAuthSnapshot, WorkspaceId};
use loro::{ContainerID, ID, Index, LoroDoc, VersionVector};
use loro_repo_engine::{ClientRequest, RepoError, RpcResult};
use serde_json::Value;

fn load_existing_schedule_doc(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    schedule_id: &str,
) -> PortResult<Option<LoroDoc>> {
    let res = match hub.engine().execute(ClientRequest::LoroExportRaw {
        namespace: workspace_id.0.clone(),
        room: schedule_doc_room(schedule_id),
    }) {
        Ok(res) => res,
        Err(RepoError::RoomNotFound(_)) => return Ok(None),
        Err(err) => return Err(map_v2_err(err)),
    };
    let RpcResult::RawBytes { bytes_b64, .. } = res else {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "unexpected rpc result for schedule loro_export_raw",
        ));
    };
    let doc = LoroDoc::new();
    if !bytes_b64.is_empty() {
        let raw = STANDARD.decode(&bytes_b64).map_err(|err| {
            PortError::new(
                PortErrorKind::Internal,
                format!("schedule raw decode failed: {err}"),
            )
        })?;
        doc.import(&raw)
            .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
    }
    Ok(Some(doc))
}

/// Mirrors TS `readScheduleAuthorization(doc, manualRunKey)`: scans the `scheduleAuthorizations`
/// `LoroList` from newest to oldest and selects the last matching declaration record.
pub(crate) fn read_schedule_authorization(
    doc_val: &Value,
    manual_run_key: Option<&str>,
) -> Option<Value> {
    let list = doc_val.get("scheduleAuthorizations")?.as_array()?;
    let expected_kind = if manual_run_key.is_some() {
        "manual"
    } else {
        "definition"
    };
    for item in list.iter().rev() {
        let Some(map) = item.as_object() else {
            continue;
        };
        if map.get("kind").and_then(Value::as_str) != Some(expected_kind) {
            continue;
        }
        if let Some(key) = manual_run_key
            && map.get("manualRunKey").and_then(Value::as_str) != Some(key)
        {
            continue;
        }
        return Some(Value::Object(map.clone()));
    }
    None
}

fn json_option_canonically_equal(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(va), Some(vb)) => json_values_canonically_equal(va, vb),
        _ => false,
    }
}

fn local_project_id_from_definition(def_obj: &serde_json::Map<String, Value>) -> Option<String> {
    let project = def_obj.get("project")?.as_object()?;
    if project.get("kind").and_then(Value::as_str) != Some("local") {
        return None;
    }
    non_empty_str(project.get("localProjectId")).map(str::to_string)
}

fn snapshot_from_doc(
    schedule_id: &str,
    doc: &LoroDoc,
    manual_run_key: Option<&str>,
) -> TsScheduleAuthSnapshot {
    let doc_val = loro_to_json(&doc.get_deep_value());
    let parsed = parse_ts_schedule_doc(schedule_id, &doc_val);
    let selected_definition = read_schedule_authorization(&doc_val, None);
    let selected_manual =
        manual_run_key.and_then(|key| read_schedule_authorization(&doc_val, Some(key)));
    TsScheduleAuthSnapshot {
        schedule_id: schedule_id.to_string(),
        computed_fingerprint: parsed.as_ref().map(|d| d.computed_fingerprint.clone()),
        owner_id: parsed.as_ref().map(|d| d.owner_id.clone()),
        machine_id: parsed.as_ref().map(|d| d.machine_id.clone()),
        enabled: parsed.as_ref().map(|d| d.enabled),
        local_project_id: parsed
            .as_ref()
            .and_then(|d| local_project_id_from_definition(&d.definition_obj)),
        oplog_version_bytes: doc.oplog_vv().encode(),
        selected_definition,
        selected_manual,
    }
}

fn container_root_name(doc: &LoroDoc, cid: &ContainerID) -> Option<String> {
    if let Some(path) = doc.get_path_to_container(cid)
        && let Some((_, Index::Key(root))) = path.first()
    {
        return Some(root.to_string());
    }
    if cid.is_root()
        && let ContainerID::Root { name, .. } = cid
    {
        return Some(name.to_string());
    }
    None
}

fn schedule_changed_since(doc: &LoroDoc, before_bytes: &[u8]) -> PortResult<bool> {
    let before_vv = VersionVector::decode(before_bytes).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid schedule version vector: {err}"),
        )
    })?;
    let current_vv = doc.oplog_vv();
    for (peer, &end) in current_vv.iter() {
        let start = before_vv.get(peer).copied().unwrap_or(0);
        if start >= end {
            continue;
        }
        let span = usize::try_from(end - start)
            .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
        for cid in doc.get_changed_containers_in(ID::new(*peer, start), span) {
            if matches!(
                container_root_name(doc, &cid).as_deref(),
                Some("definition" | "prompt" | "message")
            ) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

pub(crate) fn inspect_ts_schedule_authorization(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    schedule_id: &str,
    manual_run_key: Option<&str>,
) -> PortResult<Option<TsScheduleAuthSnapshot>> {
    let Some(doc) = load_existing_schedule_doc(hub, workspace_id, schedule_id)? else {
        return Ok(None);
    };
    Ok(Some(snapshot_from_doc(schedule_id, &doc, manual_run_key)))
}

pub(crate) fn ts_schedule_doc_unchanged_since(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    schedule_id: &str,
    manual_run_key: Option<&str>,
    snapshot: &TsScheduleAuthSnapshot,
) -> PortResult<bool> {
    let Some(doc) = load_existing_schedule_doc(hub, workspace_id, schedule_id)? else {
        return Ok(false);
    };
    if schedule_changed_since(&doc, &snapshot.oplog_version_bytes)? {
        return Ok(false);
    }
    let doc_val = loro_to_json(&doc.get_deep_value());
    let current_fp = parse_ts_schedule_doc(schedule_id, &doc_val).map(|d| d.computed_fingerprint);
    if snapshot.computed_fingerprint.is_none() || current_fp != snapshot.computed_fingerprint {
        return Ok(false);
    }
    let current_def = read_schedule_authorization(&doc_val, None);
    if !json_option_canonically_equal(current_def.as_ref(), snapshot.selected_definition.as_ref()) {
        return Ok(false);
    }
    if manual_run_key.is_some() {
        let current_manual = read_schedule_authorization(&doc_val, manual_run_key);
        if !json_option_canonically_equal(
            current_manual.as_ref(),
            snapshot.selected_manual.as_ref(),
        ) {
            return Ok(false);
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, MachineId};
    use loro::{LoroList, LoroMap, LoroValue};
    use loro_repo_engine::RoomKey;
    use serde_json::json;
    use std::sync::Arc;

    fn write_json_map(map: &LoroMap, obj: &serde_json::Map<String, Value>) {
        fn to_loro(val: &Value) -> LoroValue {
            match val {
                Value::Null => LoroValue::Null,
                Value::Bool(b) => LoroValue::Bool(*b),
                Value::Number(n) => {
                    if let Some(i) = n.as_i64() {
                        if i > i32::MAX as i64 || i < i32::MIN as i64 {
                            LoroValue::Double(i as f64)
                        } else {
                            LoroValue::I64(i)
                        }
                    } else {
                        LoroValue::Double(n.as_f64().unwrap_or(0.0))
                    }
                }
                Value::String(s) => LoroValue::String(s.clone().into()),
                Value::Array(arr) => LoroValue::from(arr.iter().map(to_loro).collect::<Vec<_>>()),
                Value::Object(map) => {
                    let mut out = std::collections::HashMap::new();
                    for (k, v) in map {
                        out.insert(k.as_str(), to_loro(v));
                    }
                    LoroValue::from(out)
                }
            }
        }
        for (k, v) in obj {
            match v {
                Value::Object(nested) => {
                    let sub = match map.get(k) {
                        Some(loro::ValueOrContainer::Container(c)) => c.into_map().unwrap(),
                        _ => map.insert_container(k, LoroMap::new()).unwrap(),
                    };
                    write_json_map(&sub, nested);
                }
                _ => {
                    map.insert(k, to_loro(v)).unwrap();
                }
            }
        }
    }

    fn base_definition(machine_id: &str) -> Value {
        json!({
            "scheduleId": "sched_auth_1",
            "title": "Auth Fence Test",
            "ownerId": "u_owner",
            "machineId": machine_id,
            "enabled": true,
            "activationId": "act_1",
            "activeFrom": 1_700_000_000_000_i64,
            "trigger": { "kind": "cron", "expression": "0 9 * * *", "timeZone": "UTC" },
            "misfirePolicy": { "kind": "run_once" },
            "overlapPolicy": "queue_one",
            "agent": { "agentConfigId": "scripted-acp" },
            "destination": { "kind": "own_session", "epoch": 1 },
            "retryPolicy": { "dispatchMaxAttempts": 3, "dispatchMaxAgeMs": 60_000 }
        })
    }

    fn import_doc_to_hub(hub: &LoroEngineHub, ws: &WorkspaceId, sched_id: &str, doc: &LoroDoc) {
        let bytes = doc.export(loro::ExportMode::Snapshot).unwrap();
        let b64 = STANDARD.encode(bytes);
        hub.import_room_delta(
            ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("schedule-{sched_id}"),
            },
            DataPlaneDelta::DocUpdate { data_base64: b64 },
        )
        .unwrap();
    }

    fn build_doc_with_auths(machine_id: &str, auths: &[Value]) -> LoroDoc {
        let doc = LoroDoc::new();
        doc.set_peer_id(7).unwrap();
        write_json_map(
            &doc.get_map("definition"),
            base_definition(machine_id).as_object().unwrap(),
        );
        doc.get_text("prompt").insert(0, "Run audit").unwrap();
        let auth_list = doc.get_list("scheduleAuthorizations");
        for auth in auths {
            let item = auth_list.push_container(LoroMap::new()).unwrap();
            write_json_map(&item, auth.as_object().unwrap());
        }
        doc.commit();
        doc
    }

    #[test]
    fn read_schedule_authorization_selects_newest_matching_kind_and_manual_key() {
        let doc_val = json!({
            "scheduleAuthorizations": [
                { "kind": "definition", "e2eeIntent": "old_def" },
                "malformed_entry",
                { "kind": "manual", "manualRunKey": "k1", "e2eeIntent": "m1_old" },
                { "kind": "definition", "e2eeIntent": "new_def" },
                { "kind": "manual", "manualRunKey": "k2", "e2eeIntent": "m2" },
                { "kind": "manual", "manualRunKey": "k1", "e2eeIntent": "m1_new" }
            ]
        });
        assert_eq!(
            read_schedule_authorization(&doc_val, None)
                .unwrap()
                .get("e2eeIntent")
                .and_then(Value::as_str),
            Some("new_def")
        );
        assert_eq!(
            read_schedule_authorization(&doc_val, Some("k1"))
                .unwrap()
                .get("e2eeIntent")
                .and_then(Value::as_str),
            Some("m1_new")
        );
        assert!(read_schedule_authorization(&doc_val, Some("missing")).is_none());
    }

    #[test]
    fn mutation_fence_allows_timeline_appends_and_rejects_same_value_definition_and_auth_edits() {
        let mid = MachineId("m_auth_fence".to_string());
        let ws = WorkspaceId("ws_auth_fence".to_string());
        let sched_id = "sched_auth_1";
        let hub = Arc::new(LoroEngineHub::in_memory(mid.clone()));

        // Missing room returns None without creating the schedule room.
        assert!(
            inspect_ts_schedule_authorization(&hub, &ws, sched_id, None)
                .unwrap()
                .is_none()
        );
        assert!(matches!(
            hub.engine().execute(ClientRequest::LoroExportRaw {
                namespace: ws.0.clone(),
                room: RoomKey::doc(format!("schedule-{sched_id}")),
            }),
            Err(RepoError::RoomNotFound(_))
        ));

        let doc = build_doc_with_auths(
            &mid.0,
            &[
                json!({
                    "kind": "definition",
                    "definitionFingerprint": "fp1",
                    "e2eeIntent": "sig_def_1",
                }),
                json!({
                    "kind": "manual",
                    "manualRunKey": "run_key_1",
                    "definitionFingerprint": "fp1",
                    "e2eeIntent": "sig_man_1",
                }),
            ],
        );
        import_doc_to_hub(&hub, &ws, sched_id, &doc);

        let snap = inspect_ts_schedule_authorization(&hub, &ws, sched_id, Some("run_key_1"))
            .unwrap()
            .expect("snapshot");
        assert!(
            ts_schedule_doc_unchanged_since(&hub, &ws, sched_id, Some("run_key_1"), &snap).unwrap()
        );

        // Appending timeline entry does NOT trip post-signing fence.
        let tl = doc.get_list("timeline");
        let tl_item = tl.push_container(LoroMap::new()).unwrap();
        tl_item.insert("kind", "dispatched").unwrap();
        doc.commit();
        import_doc_to_hub(&hub, &ws, sched_id, &doc);
        assert!(
            ts_schedule_doc_unchanged_since(&hub, &ws, sched_id, Some("run_key_1"), &snap).unwrap(),
            "timeline appends must not trip post-signing fence"
        );

        // Same-value rewrite inside `definition` (e.g., delete + re-insert keeping identical JSON/fingerprint)
        // DOES trip the causal oplog fence.
        doc.get_map("definition").delete("title").unwrap();
        doc.get_map("definition")
            .insert("title", "Auth Fence Test")
            .unwrap();
        doc.commit();
        import_doc_to_hub(&hub, &ws, sched_id, &doc);
        assert!(
            !ts_schedule_doc_unchanged_since(&hub, &ws, sched_id, Some("run_key_1"), &snap)
                .unwrap(),
            "same-value rewrite to definition must trip post-signing fence"
        );

        // Fresh snapshot + mutation to `prompt` trips fence.
        let snap2 = inspect_ts_schedule_authorization(&hub, &ws, sched_id, None)
            .unwrap()
            .expect("snapshot2");
        doc.get_text("prompt").insert(0, "extra ").unwrap();
        doc.commit();
        import_doc_to_hub(&hub, &ws, sched_id, &doc);
        assert!(
            !ts_schedule_doc_unchanged_since(&hub, &ws, sched_id, None, &snap2).unwrap(),
            "prompt mutation must trip post-signing fence"
        );

        // Fresh snapshot + newer matching `scheduleAuthorizations` entry trips fence.
        let snap3 = inspect_ts_schedule_authorization(&hub, &ws, sched_id, None)
            .unwrap()
            .expect("snapshot3");
        let auths: LoroList = doc.get_list("scheduleAuthorizations");
        let replacement = auths.push_container(LoroMap::new()).unwrap();
        write_json_map(
            &replacement,
            json!({
                "kind": "definition",
                "definitionFingerprint": snap3.computed_fingerprint,
                "e2eeIntent": "sig_def_2",
            })
            .as_object()
            .unwrap(),
        );
        doc.commit();
        import_doc_to_hub(&hub, &ws, sched_id, &doc);
        assert!(
            !ts_schedule_doc_unchanged_since(&hub, &ws, sched_id, None, &snap3).unwrap(),
            "replacing selected scheduleAuthorizations record must trip fence"
        );
    }
}
