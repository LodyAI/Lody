use super::{LoroEngineHub, MachineId, WorkspaceId};

#[test]
fn upsert_system_notice_inserts_before_turn_and_is_idempotent_on_doc_and_roost() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, LoroSessionDocMutation};

    let temp = tempfile::tempdir().unwrap();
    let hub = LoroEngineHub::open_dir(temp.path().join("data"), MachineId("m_notice".to_string()))
        .expect("open hub");
    let ws = WorkspaceId("ws_notice".to_string());
    let sid_doc = "s_notice_doc";
    let doc_room = DataPlaneRoom::Doc {
        doc_id: format!("session-{sid_doc}"),
    };

    let doc = loro::LoroDoc::new();
    let history = doc.get_list("history");
    for (id, role) in [
        ("t1", "user"),
        ("assistant-t1", "assistant"),
        ("t2", "user"),
    ] {
        let m = history.push_container(loro::LoroMap::new()).unwrap();
        m.insert("id", id).unwrap();
        m.insert("role", role).unwrap();
    }
    doc.commit();
    hub.import_room_delta(
        &ws,
        &doc_room,
        DataPlaneDelta::DocUpdate {
            data_base64: STANDARD.encode(doc.export(loro::ExportMode::Snapshot).unwrap()),
        },
    )
    .expect("import doc");

    let notice_entry = serde_json::json!({
        "id": "agent-switched:t2",
        "role": "system",
        "timestamp": "2026-01-01T00:00:02.000Z",
        "fileDiff": [],
        "items": [{
            "type": "system_notice",
            "name": "agent_switched",
            "meta": {
                "fromAgentConfigId": "cfg-a",
                "toAgentConfigId": "cfg-b"
            }
        }]
    });
    let mutation = LoroSessionDocMutation::UpsertSystemNotice {
        notice_id: "agent-switched:t2".to_string(),
        entry: notice_entry.clone(),
        before_turn_id: Some("t2".to_string()),
    };
    hub.mutate_loro_session_doc(&ws, sid_doc, false, &mutation)
        .expect("insert doc notice");
    hub.mutate_loro_session_doc(&ws, sid_doc, false, &mutation)
        .expect("idempotent doc notice");

    let doc_ids: Vec<String> = hub
        .read_loro_session_history_entries(&ws, sid_doc)
        .expect("read doc entries")
        .into_iter()
        .filter_map(|e| e.get("id").and_then(|v| v.as_str()).map(ToOwned::to_owned))
        .collect();
    assert_eq!(
        doc_ids,
        vec!["t1", "assistant-t1", "agent-switched:t2", "t2"]
    );

    let sid_roost = "s_notice_roost";
    hub.mutate_loro_session_doc(&ws, sid_roost, true, &mutation)
        .expect("insert roost notice");
    hub.mutate_loro_session_doc(&ws, sid_roost, true, &mutation)
        .expect("idempotent roost notice");
    let roost_notices: Vec<_> = hub
        .roost_read_raw_entries(&ws, sid_roost)
        .expect("read roost entries")
        .into_iter()
        .filter(|e| e.get("id").and_then(|v| v.as_str()) == Some("agent-switched:t2"))
        .collect();
    assert_eq!(roost_notices.len(), 1);
}
