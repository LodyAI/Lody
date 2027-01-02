use crate::hub::{LoroEngineHub, map_v2_err};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionDocAutomationTurnProbe, SessionDocReadSnapshot,
    TurnTerminalOutcome, WorkspaceId,
};
use loro::{Container, LoroDoc, LoroMovableList, LoroValue, ValueOrContainer};
use loro_repo_engine::{ClientRequest, RepoError, RoomKey, RpcResult};
use serde_json::{Value, json};

pub(crate) fn loro_value_to_json(val: &LoroValue) -> Value {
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
    crate::session_loro::list_session_meta_fields(hub, workspace_id)
}

/// Page one immutable Meta export so active writers cannot invalidate the
/// cursor between pages. Keep only IDs and the current session's raw fields.
pub(crate) fn visit_session_meta_snapshot(
    flock: &mut flock::Flock,
    visit: &mut dyn FnMut(&str, &serde_json::Map<String, Value>),
) -> PortResult<()> {
    use flock::{ScanBound, ScanBudget, ScanOptions, ScanProjection, ScanRange};
    // Adjacent pages share compressed blocks. Keep a small decoded window
    // while walking the immutable snapshot instead of reopening each block.
    flock.set_read_cache_budget_bytes(1024 * 1024);
    let mut active = std::collections::BTreeSet::new();
    let mut current = None::<String>;
    let mut fields = serde_json::Map::new();
    for section in ["e", "m"] {
        let range = ScanRange::new(ScanOptions {
            start: Some(ScanBound::Inclusive(vec![
                json!(section),
                json!("session-"),
            ])),
            end: Some(ScanBound::Exclusive(vec![
                json!(section),
                json!("session."),
            ])),
            prefix: None,
        })
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let mut cursor: Option<Vec<u8>> = None;
        loop {
            let page = flock
                .try_scan_page(
                    &range,
                    cursor.as_deref(),
                    ScanBudget {
                        max_rows: 512,
                        max_bytes: 256 * 1024,
                    },
                    ScanProjection::Value,
                )
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            for row in page.rows {
                if !row.live {
                    continue;
                }
                let Some(id) = row
                    .key
                    .get(1)
                    .and_then(Value::as_str)
                    .and_then(|s| s.strip_prefix("session-"))
                else {
                    continue;
                };
                let value = row.value.unwrap_or(Value::Null);
                if section == "e" {
                    if row.key.len() == 2 && value == Value::Bool(true) {
                        active.insert(id.to_owned());
                    }
                    continue;
                }
                if current.as_deref() != Some(id) {
                    if !active.remove(id) {
                        continue;
                    }
                    if let Some(prev) = current.replace(id.to_owned()) {
                        visit(&prev, &fields);
                        fields.clear();
                    }
                }
                if row.key.len() == 2 {
                    if let Value::Object(map) = value {
                        fields.extend(map);
                    }
                } else if let Some(field) = row.key[2].as_str() {
                    fields.insert(field.to_owned(), value);
                }
            }
            if page.eof {
                break;
            }
            cursor = Some(page.last_inspected_key.ok_or_else(|| {
                PortError::new(PortErrorKind::Internal, "incomplete session metadata page")
            })?);
        }
    }
    if let Some(id) = current {
        visit(&id, &fields);
    }
    fields.clear();
    for id in active {
        visit(&id, &fields);
    }
    Ok(())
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

enum MqReadState {
    Missing,
    MovableList(LoroMovableList),
    Malformed,
}

fn inspect_mq_container(doc: &LoroDoc) -> MqReadState {
    match doc.get_by_str_path("mq") {
        None => MqReadState::Missing,
        Some(ValueOrContainer::Container(Container::MovableList(mq))) => {
            MqReadState::MovableList(mq)
        }
        Some(_) => MqReadState::Malformed,
    }
}

fn count_active_mq_items(
    mq: &LoroMovableList,
    history_user_ids: &std::collections::HashSet<&str>,
) -> usize {
    match loro_value_to_json(&mq.get_deep_value()) {
        Value::Array(arr) => arr
            .iter()
            .filter(|item| {
                item.is_object()
                    && item.get("isEditing").and_then(Value::as_bool) != Some(true)
                    && item.get("paused").and_then(Value::as_bool) != Some(true)
                    && item
                        .get("userTurnId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|id| !id.is_empty())
                        .is_none_or(|id| !history_user_ids.contains(id))
            })
            .count(),
        _ => 0,
    }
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
    let history = doc
        .get_by_str_path("history")
        .and_then(|value| match loro_value_to_json(&value.get_deep_value()) {
            Value::Array(arr) => Some(arr),
            _ => None,
        })
        .unwrap_or_default();
    let history_user_ids: std::collections::HashSet<&str> = history
        .iter()
        .filter(|entry| entry.get("role").and_then(Value::as_str) == Some("user"))
        .filter_map(|entry| {
            entry
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|id| !id.is_empty())
        })
        .collect();
    let queued_count = match inspect_mq_container(&doc) {
        MqReadState::MovableList(mq) => count_active_mq_items(&mq, &history_user_ids),
        MqReadState::Missing | MqReadState::Malformed => 0,
    };
    Ok(Some(SessionDocReadSnapshot {
        history,
        queued_count,
    }))
}

pub(crate) fn parse_ts_turn_status_outcome(status: Option<&str>) -> Option<TurnTerminalOutcome> {
    match status? {
        "handled" => Some(TurnTerminalOutcome::Finished),
        "failed" => Some(TurnTerminalOutcome::Failed),
        "canceled" | "cancelled" => Some(TurnTerminalOutcome::Canceled),
        _ => None,
    }
}

fn non_empty_trimmed_value_str(val: Option<&Value>) -> Option<&str> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn probe_meta_maps(
    maps: &[Option<&serde_json::Map<String, Value>>],
    workspace_id: &WorkspaceId,
    receipt_id: &str,
    turn_id: &str,
    probe: &mut SessionDocAutomationTurnProbe,
) {
    for meta in maps.iter().flatten() {
        if meta
            .get("queuePromotionLedger")
            .and_then(|v| v.get(receipt_id))
            .is_some_and(|v| !v.is_null())
        {
            probe.ledger_present = true;
        }
        if let Some(processing_id) = non_empty_trimmed_value_str(meta.get("processingUserMsgId")) {
            probe.processing_active = true;
            if processing_id == turn_id {
                probe.processing_matches = true;
            }
        }
        if non_empty_trimmed_value_str(meta.get("lastHandledUserMsgId")) == Some(turn_id)
            || non_empty_trimmed_value_str(meta.get("settledActivationUserMsgId")) == Some(turn_id)
        {
            probe.handled_by_meta = true;
        }
        if non_empty_trimmed_value_str(meta.get("lastCanceledTurn")) == Some(turn_id) {
            probe.canceled_in_doc = true;
        }
        let fenced = meta.get("importFence").is_some_and(|fence| {
            fence.get("workspaceId").and_then(Value::as_str) == Some(workspace_id.0.as_str())
                && fence
                    .get("turnIds")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| {
                        arr.iter()
                            .any(|v| non_empty_trimmed_value_str(Some(v)) == Some(turn_id))
                    })
        });
        if non_empty_trimmed_value_str(meta.get("latestUserMsgId")) == Some(turn_id)
            || meta
                .get("steerTurnStatuses")
                .and_then(|v| v.get(turn_id))
                .is_some_and(|v| !v.is_null())
            || non_empty_trimmed_value_str(meta.get("lastMissingHistoryUserMsgId")) == Some(turn_id)
            || meta
                .get("missingHistoryUserMsgIds")
                .and_then(|v| v.get(turn_id))
                .and_then(Value::as_bool)
                == Some(true)
            || fenced
        {
            probe.pending_in_meta = true;
        }
        if meta.get("queuePaused").and_then(Value::as_bool) == Some(true) {
            probe.queue_paused = true;
        }
        if meta.get("deleted").and_then(Value::as_bool) == Some(true)
            || meta.get("isArchived").and_then(Value::as_bool) == Some(true)
        {
            probe.deleted_or_archived = true;
        }
    }
}

/// Inspects both Flock session metadata and the session Loro document (`mq`, `history`,
/// `cancelRequest`, and `meta`) without creating a missing room.
pub(crate) fn probe_session_doc_automation_turn(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    receipt_id: &str,
    turn_id: &str,
) -> PortResult<Option<SessionDocAutomationTurnProbe>> {
    let Some(flock_meta) =
        crate::session_loro::read_session_meta_fields(hub, workspace_id, session_id)?
    else {
        return Ok(None);
    };

    let mut probe = SessionDocAutomationTurnProbe::default();
    probe_meta_maps(
        &[Some(&flock_meta)],
        workspace_id,
        receipt_id,
        turn_id,
        &mut probe,
    );

    let doc_lock = hub.session_doc_lock(workspace_id, session_id);
    let _doc_guard = doc_lock.lock();
    // Roost stores user status outside the session doc, which still owns
    // the queue and may not be present yet after a restart.
    let is_roost = flock_meta.get("historyBackend").and_then(Value::as_str) == Some("roost");
    if is_roost {
        let _proj_guard = crate::session_loro::enter_projection_reason(
            "session_read::probe_automation_history",
            "scan",
        );
        let entries = crate::session_loro::roost_read_raw_entries(hub, workspace_id, session_id)?;
        probe_automation_history(Some(&Value::Array(entries)), turn_id, &mut probe);
    }
    let room = RoomKey::doc(format!("session-{session_id}"));
    let res = match hub.engine().execute(ClientRequest::LoroExportRaw {
        namespace: workspace_id.0.clone(),
        room,
    }) {
        Ok(res) => res,
        Err(RepoError::RoomNotFound(_)) => return Ok(Some(probe)),
        Err(err) => return Err(map_v2_err(err)),
    };
    let RpcResult::RawBytes { bytes_b64, .. } = res else {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "unexpected rpc result for loro_export_raw",
        ));
    };
    if bytes_b64.is_empty() {
        return Ok(Some(probe));
    }
    let bytes = STANDARD
        .decode(&bytes_b64)
        .map_err(|err| PortError::from_source(PortErrorKind::Internal, err.to_string(), err))?;
    if bytes.is_empty() {
        return Ok(Some(probe));
    }
    let doc = LoroDoc::new();
    doc.import(&bytes)
        .map_err(|err| PortError::from_source(PortErrorKind::Internal, err.to_string(), err))?;
    probe.doc_present = true;

    let doc_meta = doc
        .get_by_str_path("meta")
        .map(|value| loro_value_to_json(&value.get_deep_value()));
    probe_meta_maps(
        &[doc_meta.as_ref().and_then(Value::as_object)],
        workspace_id,
        receipt_id,
        turn_id,
        &mut probe,
    );

    let fallback_op_id = format!("queue:{turn_id}");
    match inspect_mq_container(&doc) {
        MqReadState::Missing => {}
        MqReadState::Malformed => {
            probe.mq_unreadable = true;
        }
        MqReadState::MovableList(mq) => match loro_value_to_json(&mq.get_deep_value()) {
            Value::Array(items) => {
                for item in items {
                    let Some(obj) = item.as_object() else {
                        probe.mq_unreadable = true;
                        continue;
                    };
                    if non_empty_trimmed_value_str(obj.get("operationId"))
                        .is_some_and(|op| op == receipt_id || op == fallback_op_id)
                        || non_empty_trimmed_value_str(obj.get("userTurnId")) == Some(turn_id)
                        || non_empty_trimmed_value_str(obj.get("turnId")) == Some(turn_id)
                        || non_empty_trimmed_value_str(obj.get("turn_id")) == Some(turn_id)
                    {
                        probe.in_message_queue = true;
                    }
                }
            }
            _ => {
                probe.mq_unreadable = true;
            }
        },
    }

    if !is_roost {
        let history = doc
            .get_by_str_path("history")
            .map(|v| loro_value_to_json(&v.get_deep_value()));
        probe_automation_history(history.as_ref(), turn_id, &mut probe);
    }

    if doc
        .get_by_str_path("cancelRequest")
        .map(|value| loro_value_to_json(&value.get_deep_value()))
        .as_ref()
        .and_then(|v| non_empty_trimmed_value_str(v.get("turnId")))
        == Some(turn_id)
    {
        probe.canceled_in_doc = true;
    }

    Ok(Some(probe))
}

fn probe_automation_history(
    history_val: Option<&Value>,
    turn_id: &str,
    probe: &mut SessionDocAutomationTurnProbe,
) {
    match history_val {
        None | Some(Value::Null) => {}
        Some(Value::Array(entries)) => {
            // Canonical user turn status in TS is the last entry matching `turn_id` (`copies.at(-1)`).
            let mut last_user_outcome = None;
            for entry in entries {
                let id_matches = non_empty_trimmed_value_str(entry.get("id")) == Some(turn_id);
                if id_matches
                    || non_empty_trimmed_value_str(entry.get("userTurnId")) == Some(turn_id)
                {
                    probe.in_doc_history = true;
                }
                let is_user_row = id_matches
                    && non_empty_trimmed_value_str(entry.get("role"))
                        .is_none_or(|role| role == "user");
                if is_user_row {
                    last_user_outcome = parse_ts_turn_status_outcome(non_empty_trimmed_value_str(
                        entry.get("status"),
                    ));
                }
            }
            probe.doc_turn_outcome = last_user_outcome;
            if matches!(probe.doc_turn_outcome, Some(TurnTerminalOutcome::Canceled)) {
                probe.canceled_in_doc = true;
            }
        }
        Some(_) => {
            probe.in_doc_history = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, MachineId};
    use loro::ExportMode;
    use std::collections::BTreeMap;

    #[test]
    fn session_list_streams_one_snapshot_across_pages_and_concurrent_deletion() {
        let hub = LoroEngineHub::in_memory(MachineId("list".into()));
        let ws = WorkspaceId("list".into());
        let room = DataPlaneRoom::Meta;
        let ids: Vec<_> = (0..1100).map(|i| format!("session-{i:03}")).collect();
        let active = json!(true);
        let legacy = json!({"title":"old","ownerUserId":"owner"});
        let keys: Vec<_> = ids
            .iter()
            .flat_map(|id| [(["e", id.as_str()], &active), (["m", id.as_str()], &legacy)])
            .collect();
        let mut rows: Vec<_> = keys
            .iter()
            .map(|(key, value)| (key.as_slice(), *value))
            .collect();
        let title = json!("new");
        rows.push((&["m", "session-529", "title"], &title));
        rows.push((&["e", "session-empty"], &active));
        hub.flock_put_batch(&ws, &room, &rows).unwrap();
        let expected: BTreeMap<_, _> = hub
            .list_workspace_session_meta_fields(&ws)
            .unwrap()
            .into_iter()
            .collect();
        let mut actual = BTreeMap::new();
        assert!(
            hub.try_visit_live_sessions(&ws, &mut |id, fields| {
                assert!(actual.insert(id.to_owned(), fields.clone()).is_none());
            })
            .unwrap()
        );
        assert_eq!(actual, expected);
        actual.clear();
        let complete = hub
            .try_visit_live_sessions(&ws, &mut |id, fields| {
                if actual.is_empty() {
                    hub.flock_put_batch(&ws, &room, &[(&["e", "session-529"], &json!(false))])
                        .unwrap();
                }
                assert!(actual.insert(id.to_owned(), fields.clone()).is_none());
            })
            .unwrap();
        assert!(!complete);
        assert!(!actual.is_empty() && actual.len() < expected.len());
        actual.clear();
        hub.visit_workspace_session_meta_fields(&ws, &mut |id, _| assert_ne!(id, "529"))
            .unwrap();
        hub.flock_put_batch(&ws, &room, &[(&["e", "session-529"], &active)])
            .unwrap();
        hub.visit_workspace_session_meta_fields(&ws, &mut |id, fields| {
            if actual.is_empty() {
                hub.flock_put_batch(&ws, &room, &[(&["e", "session-529"], &json!(false))])
                    .unwrap();
            }
            assert!(actual.insert(id.to_owned(), fields.clone()).is_none());
        })
        .unwrap();
        assert_eq!(actual, expected);
        assert_eq!(actual["529"]["title"], "new");
        assert!(actual["empty"].is_empty());
        hub.visit_workspace_session_meta_fields(&ws, &mut |id, _| assert_ne!(id, "529"))
            .unwrap();
    }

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

        let mq_list = doc.get_movable_list("mq");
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

    #[test]
    fn read_session_doc_snapshot_fields_deduplicates_mq_item_already_in_history() {
        let hub = LoroEngineHub::in_memory(MachineId("m-dedup-mq".to_string()));
        let ws = WorkspaceId("ws-dedup-mq".to_string());
        let doc = LoroDoc::new();
        let history = doc.get_list("history");
        let h_entry = [
            (
                "id".to_string(),
                LoroValue::String("inbox-same-turn".into()),
            ),
            ("role".to_string(), LoroValue::String("user".into())),
        ]
        .into_iter()
        .collect::<std::collections::HashMap<_, _>>();
        history
            .push(LoroValue::Map(h_entry.into()))
            .expect("push history entry");
        let mq = doc.get_movable_list("mq");
        mq.push(LoroValue::Map(
            [
                (
                    "userTurnId".to_string(),
                    LoroValue::String("inbox-same-turn".into()),
                ),
                (
                    "task".to_string(),
                    LoroValue::String("promoted turn".into()),
                ),
            ]
            .into_iter()
            .collect::<std::collections::HashMap<_, _>>()
            .into(),
        ))
        .expect("push duplicate mq entry");
        mq.push(LoroValue::Map(
            [
                (
                    "userTurnId".to_string(),
                    LoroValue::String("inbox-next-turn".into()),
                ),
                ("task".to_string(), LoroValue::String("still queued".into())),
            ]
            .into_iter()
            .collect::<std::collections::HashMap<_, _>>()
            .into(),
        ))
        .expect("push distinct mq entry");
        let snapshot_bytes = doc.export(ExportMode::Snapshot).expect("export snapshot");
        hub.import_room_delta(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: "session-sess-dedup".to_string(),
            },
            DataPlaneDelta::DocUpdate {
                data_base64: STANDARD.encode(snapshot_bytes),
            },
        )
        .expect("import doc snapshot");

        let snap = read_session_doc_snapshot_fields(&hub, &ws, "sess-dedup")
            .expect("read doc snapshot")
            .expect("snapshot exists");
        assert_eq!(snap.history.len(), 1);
        assert_eq!(
            snap.queued_count, 1,
            "already-promoted mq item must not be double-counted"
        );
    }

    #[test]
    fn probe_session_doc_automation_turn_extracts_ts_user_row_outcomes_and_meta_before_doc() {
        let hub = LoroEngineHub::in_memory(MachineId("m-probe-ts".to_string()));
        let ws = WorkspaceId("ws-probe-ts".to_string());
        let sid = "sess-probe-ts";

        // 1. Meta arrives before Doc: handled_by_meta is true while doc_present is false.
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", &format!("session-{sid}")], &json!(true)),
                (
                    &["m", &format!("session-{sid}"), "lastHandledUserMsgId"],
                    &json!("u_canceled"),
                ),
            ],
        )
        .expect("write meta");
        let meta_only = probe_session_doc_automation_turn(&hub, &ws, sid, "r1", "u_canceled")
            .expect("probe meta only")
            .expect("meta exists");
        assert!(!meta_only.doc_present);
        assert!(meta_only.handled_by_meta);
        assert_eq!(meta_only.doc_turn_outcome, None);
        assert!(!meta_only.canceled_in_doc);

        // 2. Doc arrives with TS user rows (canceled / failed / handled, plus assistant row).
        let doc = LoroDoc::new();
        let hist = doc.get_list("history");
        for (idx, id, role, status) in [
            (0, "u_canceled", "user", "pending"),
            (1, "u_canceled", "user", "canceled"),
            (2, "assistant-1", "assistant", "handled"),
            (3, "u_failed", "user", "failed"),
            (4, "u_handled", "user", "handled"),
        ] {
            let map = LoroValue::Map(
                [
                    ("id".to_string(), LoroValue::String(id.into())),
                    ("role".to_string(), LoroValue::String(role.into())),
                    ("status".to_string(), LoroValue::String(status.into())),
                ]
                .into_iter()
                .collect::<std::collections::HashMap<_, _>>()
                .into(),
            );
            hist.insert(idx, map).expect("insert history row");
        }
        doc.commit();
        let snapshot_bytes = doc.export(ExportMode::Snapshot).expect("export doc");
        hub.import_room_delta(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{sid}"),
            },
            DataPlaneDelta::DocUpdate {
                data_base64: STANDARD.encode(snapshot_bytes),
            },
        )
        .expect("import doc");

        let canceled = probe_session_doc_automation_turn(&hub, &ws, sid, "r1", "u_canceled")
            .expect("probe canceled")
            .expect("some");
        assert!(canceled.doc_present);
        assert!(canceled.handled_by_meta);
        assert!(canceled.canceled_in_doc);
        assert_eq!(
            canceled.doc_turn_outcome,
            Some(TurnTerminalOutcome::Canceled)
        );

        let failed = probe_session_doc_automation_turn(&hub, &ws, sid, "r2", "u_failed")
            .expect("probe failed")
            .expect("some");
        assert_eq!(failed.doc_turn_outcome, Some(TurnTerminalOutcome::Failed));
        assert!(!failed.canceled_in_doc);

        let handled = probe_session_doc_automation_turn(&hub, &ws, sid, "r3", "u_handled")
            .expect("probe handled")
            .expect("some");
        assert_eq!(
            handled.doc_turn_outcome,
            Some(TurnTerminalOutcome::Finished)
        );
    }

    #[test]
    fn automation_reads_roost_outcome_without_a_session_doc() {
        let hub = LoroEngineHub::in_memory(MachineId("m-probe".into()));
        let ws = WorkspaceId("ws-probe".into());
        let sid = "sess-probe";
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", "session-sess-probe"], &json!(true)),
                (
                    &["m", "session-sess-probe", "historyBackend"],
                    &json!("roost"),
                ),
            ],
        )
        .unwrap();
        hub.roost_append_raw_entry(
            &ws,
            sid,
            &json!({"role":"user","id":"auto_1","status":"handled","items":[]}),
        )
        .unwrap();
        let probe = probe_session_doc_automation_turn(&hub, &ws, sid, "1", "auto_1")
            .unwrap()
            .unwrap();
        assert!(probe.in_doc_history);
        assert_eq!(probe.doc_turn_outcome, Some(TurnTerminalOutcome::Finished));
    }

    #[test]
    fn mq_readers_require_movable_list_without_materializing_missing_root() {
        let hub = LoroEngineHub::in_memory(MachineId("m-mq-readers".to_string()));
        let ws = WorkspaceId("ws-mq-readers".to_string());

        let import_doc = |sid: &str, doc: &LoroDoc| {
            let session_room_key = format!("session-{sid}");
            hub.flock_put_batch(
                &ws,
                &DataPlaneRoom::Meta,
                &[(&["e", &session_room_key], &json!(true))],
            )
            .expect("mark session alive");
            let bytes = doc.export(ExportMode::Snapshot).expect("export doc");
            hub.import_room_delta(
                &ws,
                &DataPlaneRoom::Doc {
                    doc_id: format!("session-{sid}"),
                },
                DataPlaneDelta::DocUpdate {
                    data_base64: STANDARD.encode(bytes),
                },
            )
            .expect("import doc");
        };

        let sid_missing = "sess-mq-missing";
        let missing_doc = LoroDoc::new();
        missing_doc
            .get_list("history")
            .push(LoroValue::Map(
                [
                    ("id".to_string(), LoroValue::String("u_hist".into())),
                    ("role".to_string(), LoroValue::String("user".into())),
                    ("status".to_string(), LoroValue::String("handled".into())),
                ]
                .into_iter()
                .collect::<std::collections::HashMap<_, _>>()
                .into(),
            ))
            .expect("push history");
        missing_doc
            .get_map("cancelRequest")
            .insert("turnId", "u_cancel")
            .expect("insert cancel turnId");
        import_doc(sid_missing, &missing_doc);
        let before_vv = hub
            .doc_version(&ws, &RoomKey::doc(format!("session-{sid_missing}")))
            .expect("doc version before read");

        let snap_missing = read_session_doc_snapshot_fields(&hub, &ws, sid_missing)
            .expect("read snapshot")
            .expect("doc exists");
        assert_eq!(snap_missing.history.len(), 1);
        assert_eq!(snap_missing.queued_count, 0);

        let probe_missing =
            probe_session_doc_automation_turn(&hub, &ws, sid_missing, "r-miss", "u_cancel")
                .expect("probe missing mq")
                .expect("probe exists");
        assert!(!probe_missing.in_message_queue);
        assert!(!probe_missing.mq_unreadable);
        assert!(probe_missing.canceled_in_doc);

        let ctrl_missing = crate::session_loro::read_loro_session_control(&hub, &ws, sid_missing)
            .expect("read control missing mq");
        assert!(!ctrl_missing.has_queued_drafts);
        assert_eq!(ctrl_missing.queued_count, 0);
        assert_eq!(ctrl_missing.cancel_turn_id.as_deref(), Some("u_cancel"));
        assert_eq!(
            hub.doc_version(&ws, &RoomKey::doc(format!("session-{sid_missing}")))
                .expect("doc version after read"),
            before_vv
        );

        let sid_movable = "sess-mq-movable";
        let movable_doc = LoroDoc::new();
        movable_doc
            .get_list("history")
            .push(LoroValue::Map(
                [("id".to_string(), LoroValue::String("u_h2".into()))]
                    .into_iter()
                    .collect::<std::collections::HashMap<_, _>>()
                    .into(),
            ))
            .expect("push history");
        movable_doc
            .get_map("cancelRequest")
            .insert("turnId", "u_cancel_2")
            .expect("insert cancel turnId");
        let mq = movable_doc.get_movable_list("mq");
        mq.push(LoroValue::Map(
            [
                ("operationId".to_string(), LoroValue::String("r-mq".into())),
                (
                    "userTurnId".to_string(),
                    LoroValue::String("u_queued".into()),
                ),
            ]
            .into_iter()
            .collect::<std::collections::HashMap<_, _>>()
            .into(),
        ))
        .expect("push queued item");
        mq.push(LoroValue::Map(
            [
                (
                    "userTurnId".to_string(),
                    LoroValue::String("u_paused".into()),
                ),
                ("paused".to_string(), LoroValue::Bool(true)),
            ]
            .into_iter()
            .collect::<std::collections::HashMap<_, _>>()
            .into(),
        ))
        .expect("push paused item");
        mq.push(LoroValue::String("malformed-scalar".into()))
            .expect("push malformed item");
        import_doc(sid_movable, &movable_doc);

        let snap_movable = read_session_doc_snapshot_fields(&hub, &ws, sid_movable)
            .expect("read movable snapshot")
            .expect("doc exists");
        assert_eq!(snap_movable.history.len(), 1);
        assert_eq!(snap_movable.queued_count, 1);

        let probe_movable =
            probe_session_doc_automation_turn(&hub, &ws, sid_movable, "r-mq", "u_queued")
                .expect("probe movable mq")
                .expect("probe exists");
        assert!(probe_movable.in_message_queue);
        assert!(probe_movable.mq_unreadable);

        let ctrl_movable = crate::session_loro::read_loro_session_control(&hub, &ws, sid_movable)
            .expect("read movable control");
        assert!(ctrl_movable.has_queued_drafts);
        assert_eq!(ctrl_movable.queued_count, 1);
        assert_eq!(ctrl_movable.cancel_turn_id.as_deref(), Some("u_cancel_2"));

        let sid_malformed = "sess-mq-map";
        let malformed_doc = LoroDoc::new();
        malformed_doc
            .get_list("history")
            .push(LoroValue::Map(
                [("id".to_string(), LoroValue::String("u_h3".into()))]
                    .into_iter()
                    .collect::<std::collections::HashMap<_, _>>()
                    .into(),
            ))
            .expect("push history");
        malformed_doc
            .get_map("mq")
            .insert("unexpected", "object")
            .expect("insert malformed mq map");
        import_doc(sid_malformed, &malformed_doc);

        let snap_malformed = read_session_doc_snapshot_fields(&hub, &ws, sid_malformed)
            .expect("read malformed snapshot")
            .expect("doc exists");
        assert_eq!(snap_malformed.history.len(), 1);
        assert_eq!(snap_malformed.queued_count, 0);

        let probe_malformed =
            probe_session_doc_automation_turn(&hub, &ws, sid_malformed, "r-map", "u_map")
                .expect("probe malformed mq")
                .expect("probe exists");
        assert!(!probe_malformed.in_message_queue);
        assert!(probe_malformed.mq_unreadable);

        let ctrl_malformed =
            crate::session_loro::read_loro_session_control(&hub, &ws, sid_malformed)
                .expect("read malformed control");
        assert!(!ctrl_malformed.has_queued_drafts);
        assert_eq!(ctrl_malformed.queued_count, 0);
    }
}
