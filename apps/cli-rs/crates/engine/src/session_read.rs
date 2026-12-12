use crate::hub::{LoroEngineHub, map_v2_err};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{PortError, PortErrorKind, PortResult, SessionDocReadSnapshot, WorkspaceId};
use loro::{LoroDoc, LoroValue};
use loro_repo_engine::{ClientRequest, RepoError, RoomKey, RpcResult};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

fn loro_value_to_json(val: &LoroValue) -> Value {
    match val {
        LoroValue::Null => Value::Null,
        LoroValue::Bool(b) => Value::Bool(*b),
        LoroValue::I64(i) => json!(i),
        LoroValue::Double(f) => json!(f),
        LoroValue::String(s) => Value::String(s.to_string()),
        LoroValue::Binary(b) => Value::String(STANDARD.encode(b.as_slice())),
        LoroValue::List(arr) => Value::Array(arr.iter().map(loro_value_to_json).collect()),
        LoroValue::Map(map) => {
            let mut obj = serde_json::Map::with_capacity(map.len());
            for (k, v) in map.iter() {
                obj.insert(k.clone(), loro_value_to_json(v));
            }
            Value::Object(obj)
        }
        LoroValue::Container(_) => Value::Null,
    }
}

/// Lists all alive (`e["session-<id>"] == true`) session metadata maps in a workspace's meta room
/// without creating rooms on read.
pub(crate) fn list_workspace_session_meta_fields(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
) -> PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
    let meta_room = RoomKey::meta();
    let existence_rows = hub.flock_scan_prefix(workspace_id, &meta_room, &["e"])?;
    let mut active_rooms = BTreeSet::new();
    for (key, val) in existence_rows {
        if key.len() == 2 && key[1].starts_with("session-") && val.as_bool() == Some(true) {
            active_rooms.insert(key[1].clone());
        }
    }
    if active_rooms.is_empty() {
        return Ok(Vec::new());
    }

    let meta_rows = hub.flock_scan_prefix(workspace_id, &meta_room, &["m"])?;
    let mut grouped: BTreeMap<String, serde_json::Map<String, Value>> = BTreeMap::new();
    for room_id in &active_rooms {
        grouped.insert(room_id.clone(), serde_json::Map::new());
    }
    for (key, val) in meta_rows {
        if key.len() < 2 || !active_rooms.contains(&key[1]) {
            continue;
        }
        let fields = grouped.entry(key[1].clone()).or_default();
        if key.len() == 2
            && let Some(obj) = val.as_object()
        {
            for (k, v) in obj {
                fields.insert(k.clone(), v.clone());
            }
        } else if key.len() >= 3 {
            fields.insert(key[2].clone(), val);
        }
    }

    Ok(grouped
        .into_iter()
        .filter_map(|(room_id, fields)| {
            room_id
                .strip_prefix("session-")
                .map(|sid| (sid.to_string(), fields))
        })
        .collect())
}

/// Reads all metadata fields for a single alive session from the workspace meta room without
/// creating rooms on read.
pub(crate) fn read_session_meta_fields_map(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<Option<serde_json::Map<String, Value>>> {
    let meta_room = RoomKey::meta();
    let room_id = format!("session-{session_id}");
    let exists = hub
        .flock_get_optional(workspace_id, &meta_room, &["e", &room_id])?
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if !exists {
        return Ok(None);
    }
    let rows = hub.flock_scan_prefix(workspace_id, &meta_room, &["m", &room_id])?;
    let mut fields = serde_json::Map::new();
    for (key, val) in rows {
        if key.len() == 2
            && let Some(obj) = val.as_object()
        {
            for (k, v) in obj {
                fields.insert(k.clone(), v.clone());
            }
        } else if key.len() >= 3 {
            fields.insert(key[2].clone(), val);
        }
    }
    Ok(Some(fields))
}

/// Reads a session Loro document's `history` entries and active `mq` queue count without
/// creating a missing doc room.
pub(crate) fn read_session_doc_snapshot_fields(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<Option<SessionDocReadSnapshot>> {
    let room = RoomKey::doc(format!("session-{session_id}"));
    let res = match hub.engine().execute(ClientRequest::LoroExportRaw {
        namespace: workspace_id.0.clone(),
        room,
    }) {
        Ok(res) => res,
        Err(RepoError::RoomNotFound(_)) => return Ok(None),
        Err(err) => return Err(map_v2_err(err)),
    };
    let RpcResult::RawBytes { bytes_b64, .. } = res else {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "unexpected rpc result for loro_export_raw",
        ));
    };
    if bytes_b64.is_empty() {
        return Ok(Some(SessionDocReadSnapshot::default()));
    }
    let bytes = STANDARD
        .decode(&bytes_b64)
        .map_err(|err| PortError::from_source(PortErrorKind::Internal, err.to_string(), err))?;
    if bytes.is_empty() {
        return Ok(Some(SessionDocReadSnapshot::default()));
    }
    let doc = LoroDoc::new();
    doc.import(&bytes)
        .map_err(|err| PortError::from_source(PortErrorKind::Internal, err.to_string(), err))?;
    let root = loro_value_to_json(&doc.get_deep_value());
    let history = root
        .get("history")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let queued_count = root
        .get("mq")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter(|item| {
                    item.get("isEditing").and_then(Value::as_bool) != Some(true)
                        && item.get("paused").and_then(Value::as_bool) != Some(true)
                })
                .count()
        })
        .unwrap_or(0);
    Ok(Some(SessionDocReadSnapshot {
        history,
        queued_count,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, MachineId};
    use loro::ExportMode;

    #[test]
    fn session_read_scans_alive_meta_and_reads_doc_without_materializing_missing_rooms() {
        let hub = LoroEngineHub::in_memory(MachineId("m-read-test".to_string()));
        let ws = WorkspaceId("ws-read-test".to_string());

        let mut alive_fields = BTreeMap::new();
        alive_fields.insert("title".to_string(), json!("Alive Session"));
        alive_fields.insert("ownerUserId".to_string(), json!("u_owner"));
        let alive_e = json!(true);
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[(&["e", "session-sess-alive"], &alive_e)],
        )
        .expect("mark alive session in existence index");
        hub.update_loro_session_meta_fields(&ws, "sess-alive", &alive_fields)
            .expect("write alive session meta");

        // Write a tombstoned session directly into the Meta Flock.
        let dead_e = json!(false);
        let dead_title = json!("Deleted Session");
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", "session-sess-dead"], &dead_e),
                (&["m", "session-sess-dead", "title"], &dead_title),
            ],
        )
        .expect("write tombstoned meta");

        let listed =
            list_workspace_session_meta_fields(&hub, &ws).expect("list alive session metas");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].0, "sess-alive");
        assert_eq!(
            listed[0].1.get("title").and_then(Value::as_str),
            Some("Alive Session")
        );

        let dead_meta = read_session_meta_fields_map(&hub, &ws, "sess-dead")
            .expect("read tombstoned meta should succeed with None");
        assert!(dead_meta.is_none());

        // Reading a missing doc room must return None and must not materialize a doc room.
        assert!(
            read_session_doc_snapshot_fields(&hub, &ws, "sess-missing-doc")
                .expect("read missing doc")
                .is_none()
        );
        assert!(
            hub.engine()
                .execute(ClientRequest::LoroExportRaw {
                    namespace: ws.0.clone(),
                    room: RoomKey::doc("session-sess-missing-doc"),
                })
                .is_err(),
            "read path must not materialize missing doc rooms"
        );

        // Build a real Loro session doc with history entries + mixed mq items.
        let doc = LoroDoc::new();
        let history_list = doc.get_list("history");
        let mut u_entry = std::collections::HashMap::new();
        u_entry.insert("id".to_string(), LoroValue::String("u_1".into()));
        u_entry.insert("role".to_string(), LoroValue::String("user".into()));
        u_entry.insert(
            "items".to_string(),
            LoroValue::List(
                vec![LoroValue::Map(
                    [
                        ("type".to_string(), LoroValue::String("text".into())),
                        ("text".to_string(), LoroValue::String("hello loro".into())),
                    ]
                    .into_iter()
                    .collect::<std::collections::HashMap<_, _>>()
                    .into(),
                )]
                .into(),
            ),
        );
        history_list
            .push(LoroValue::Map(u_entry.into()))
            .expect("push history entry");

        let mq_list = doc.get_list("mq");
        mq_list
            .push(LoroValue::Map(
                [("id".to_string(), LoroValue::String("q_active".into()))]
                    .into_iter()
                    .collect::<std::collections::HashMap<_, _>>()
                    .into(),
            ))
            .expect("push active mq");
        mq_list
            .push(LoroValue::Map(
                [
                    ("id".to_string(), LoroValue::String("q_editing".into())),
                    ("isEditing".to_string(), LoroValue::Bool(true)),
                ]
                .into_iter()
                .collect::<std::collections::HashMap<_, _>>()
                .into(),
            ))
            .expect("push editing mq");
        mq_list
            .push(LoroValue::Map(
                [
                    ("id".to_string(), LoroValue::String("q_paused".into())),
                    ("paused".to_string(), LoroValue::Bool(true)),
                ]
                .into_iter()
                .collect::<std::collections::HashMap<_, _>>()
                .into(),
            ))
            .expect("push paused mq");

        let snapshot_bytes = doc.export(ExportMode::Snapshot).expect("export doc");
        hub.import_room_delta(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: "session-sess-alive".to_string(),
            },
            DataPlaneDelta::DocUpdate {
                data_base64: STANDARD.encode(snapshot_bytes),
            },
        )
        .expect("import doc snapshot");

        let snap = read_session_doc_snapshot_fields(&hub, &ws, "sess-alive")
            .expect("read doc snapshot")
            .expect("snapshot exists");
        assert_eq!(snap.history.len(), 1);
        assert_eq!(
            snap.history[0]["items"][0]["text"].as_str(),
            Some("hello loro")
        );
        assert_eq!(snap.queued_count, 1);
    }
}
