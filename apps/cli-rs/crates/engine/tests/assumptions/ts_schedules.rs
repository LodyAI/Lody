use super::*;

fn build_ts_schedule_doc_update_b64(
    definition: &Value,
    prompt_text: &str,
    message_payload: Option<&Value>,
    timeline: &[Value],
) -> String {
    use base64::Engine as _;
    use loro::{LoroDoc, LoroMap, LoroValue};

    fn json_to_loro_value(val: &Value) -> LoroValue {
        match val {
            Value::Null => LoroValue::Null,
            Value::Bool(b) => LoroValue::Bool(*b),
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    // Simulate JS loro-crdt encoding numbers >= i32::MAX as Double.
                    if i > i32::MAX as i64 || i < i32::MIN as i64 {
                        LoroValue::Double(i as f64)
                    } else {
                        LoroValue::I64(i)
                    }
                } else if let Some(u) = n.as_u64() {
                    LoroValue::Double(u as f64)
                } else {
                    LoroValue::Double(n.as_f64().unwrap_or(0.0))
                }
            }
            Value::String(s) => LoroValue::String(s.clone().into()),
            Value::Array(arr) => {
                LoroValue::from(arr.iter().map(json_to_loro_value).collect::<Vec<_>>())
            }
            Value::Object(map) => {
                let mut out = std::collections::HashMap::new();
                for (k, v) in map {
                    out.insert(k.as_str(), json_to_loro_value(v));
                }
                LoroValue::from(out)
            }
        }
    }

    fn write_json_into_loro_map(map: &LoroMap, obj: &serde_json::Map<String, Value>) {
        for (k, v) in obj {
            match v {
                Value::Object(nested) => {
                    let sub = map.insert_container(k, LoroMap::new()).unwrap();
                    write_json_into_loro_map(&sub, nested);
                }
                _ => {
                    map.insert(k, json_to_loro_value(v)).unwrap();
                }
            }
        }
    }

    let doc = LoroDoc::new();
    let def_map = doc.get_map("definition");
    write_json_into_loro_map(&def_map, definition.as_object().unwrap());

    let prompt = doc.get_text("prompt");
    if !prompt_text.is_empty() {
        prompt.insert(0, prompt_text).unwrap();
    }

    let msg_map = doc.get_map("message");
    if let Some(payload) = message_payload {
        msg_map
            .insert("payload", json_to_loro_value(payload))
            .unwrap();
    }

    let tl_list = doc.get_list("timeline");
    for entry in timeline {
        let item = tl_list.push_container(LoroMap::new()).unwrap();
        write_json_into_loro_map(&item, entry.as_object().unwrap());
    }

    doc.commit();
    let bytes = doc.export(loro::ExportMode::Snapshot).unwrap();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

struct FakeTsScheduleDoc {
    doc: loro::LoroDoc,
}

impl FakeTsScheduleDoc {
    fn new(peer_id: u64) -> Self {
        let doc = loro::LoroDoc::new();
        doc.set_peer_id(peer_id).unwrap();
        Self { doc }
    }

    fn apply_state(
        &self,
        definition: &Value,
        prompt_text: &str,
        append_timeline: &[Value],
    ) -> String {
        use base64::Engine as _;
        use loro::{LoroMap, LoroValue};

        fn json_to_loro_value(val: &Value) -> LoroValue {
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
                    } else if let Some(u) = n.as_u64() {
                        LoroValue::Double(u as f64)
                    } else {
                        LoroValue::Double(n.as_f64().unwrap_or(0.0))
                    }
                }
                Value::String(s) => LoroValue::String(s.clone().into()),
                Value::Array(arr) => {
                    LoroValue::from(arr.iter().map(json_to_loro_value).collect::<Vec<_>>())
                }
                Value::Object(map) => {
                    let mut out = std::collections::HashMap::new();
                    for (k, v) in map {
                        out.insert(k.as_str(), json_to_loro_value(v));
                    }
                    LoroValue::from(out)
                }
            }
        }

        fn sync_loro_map(map: &LoroMap, obj: &serde_json::Map<String, Value>) {
            for (k, v) in obj {
                match v {
                    Value::Object(nested) => {
                        let sub = match map.get(k) {
                            Some(loro::ValueOrContainer::Container(c)) => c.into_map().unwrap(),
                            _ => map.insert_container(k, LoroMap::new()).unwrap(),
                        };
                        sync_loro_map(&sub, nested);
                    }
                    _ => {
                        map.insert(k, json_to_loro_value(v)).unwrap();
                    }
                }
            }
        }

        let def_map = self.doc.get_map("definition");
        sync_loro_map(&def_map, definition.as_object().unwrap());

        let prompt = self.doc.get_text("prompt");
        let existing_len = prompt.len_unicode();
        if prompt.to_string() != prompt_text {
            if existing_len > 0 {
                prompt.delete(0, existing_len).unwrap();
            }
            if !prompt_text.is_empty() {
                prompt.insert(0, prompt_text).unwrap();
            }
        }

        let tl_list = self.doc.get_list("timeline");
        for entry in append_timeline {
            let item = tl_list.push_container(LoroMap::new()).unwrap();
            sync_loro_map(&item, entry.as_object().unwrap());
        }

        self.doc.commit();
        let bytes = self.doc.export(loro::ExportMode::Snapshot).unwrap();
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    fn import_base64(&self, b64: &str) {
        use base64::Engine as _;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .unwrap();
        self.doc.import(&bytes).unwrap();
    }
}

fn compute_test_ts_definition_fingerprint(
    definition: &Value,
    prompt_text: &str,
    message_payload: Option<&Value>,
) -> String {
    use sha2::{Digest as _, Sha256};
    fn normalize(val: &Value) -> Value {
        match val {
            Value::Array(items) => Value::Array(items.iter().map(normalize).collect()),
            Value::Object(map) => {
                let mut entries: Vec<(&String, &Value)> = map.iter().collect();
                entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
                let mut out = serde_json::Map::new();
                for (k, v) in entries {
                    out.insert(k.clone(), normalize(v));
                }
                Value::Object(out)
            }
            _ => val.clone(),
        }
    }

    let mut exec = definition.as_object().unwrap().clone();
    for stripped in ["title", "createdAt", "updatedAt", "createdBy"] {
        exec.remove(stripped);
    }
    if !exec.contains_key("destination") {
        exec.insert("destination".to_string(), json!({ "kind": "new_session" }));
    }
    let mut payload = serde_json::Map::new();
    payload.insert("definition".to_string(), Value::Object(exec));
    payload.insert("prompt".to_string(), Value::String(prompt_text.to_string()));
    if let Some(msg) = message_payload {
        payload.insert("message".to_string(), msg.clone());
    }
    let canonical = serde_json::to_string(&normalize(&Value::Object(payload))).unwrap();
    hex::encode(Sha256::digest(canonical.as_bytes()))
}

#[test]
fn ts_published_disabled_schedules_persist_and_read_with_rust_records_without_rewrite_or_execution()
{
    use flock::{Flock, FormatConfig};
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort};
    use loro_repo_engine::{ClientRequest, RepoError, RoomKey, RpcResult};
    use loro_repo_types::WirePath;

    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let mid = MachineId("m_ts_sched_1".to_string());
    let ws = WorkspaceId("ws_ts_compat".to_string());
    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", ws.0),
    };
    let sr_room_key = RoomKey::flock(format!("{}:sr", ws.0));

    let cron_def = json!({
        "scheduleId": "sched_ts_cron",
        "title": "TS Disabled Cron",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_ts_cron_1",
        "activeFrom": 1_700_000_000_000_i64,
        "trigger": { "kind": "cron", "expression": "0 9 * * *", "timeZone": "UTC" },
        "misfirePolicy": { "kind": "run_once" },
        "overlapPolicy": "queue_one",
        "agent": {
            "agentConfigId": "claude-code",
            "modeId": "safe",
            "configOptionValues": { "fast": false }
        },
        "destination": { "kind": "own_session", "epoch": 2 },
        "retryPolicy": { "dispatchMaxAttempts": 5, "dispatchMaxAgeMs": 86_400_000 },
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_005_000_i64,
        "createdBy": "u_ts_owner"
    });
    let fp_cron = compute_test_ts_definition_fingerprint(&cron_def, "Run TS cron audit", None);
    let cron_row = json!({
        "scheduleId": "sched_ts_cron",
        "title": "TS Disabled Cron",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_ts_cron_1",
        "activeFrom": 1_700_000_000_000_i64,
        "trigger": { "kind": "cron", "expression": "0 9 * * *", "timeZone": "UTC" },
        "destination": { "kind": "own_session", "epoch": 2 },
        "agentConfigId": "claude-code",
        "projectKind": "local",
        "projectKey": "local-project-123",
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_005_000_i64,
        "elevatedPermissions": false,
        "definitionFingerprint": fp_cron
    });

    let msg_def = json!({
        "scheduleId": "sched_ts_msg",
        "messageVersion": 1,
        "title": "TS Scheduled Message",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_ts_msg_1",
        "activeFrom": 1_700_000_100_000_i64,
        "trigger": { "kind": "once", "at": "2026-12-31T09:00:00.000Z" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "codex" },
        "destination": { "kind": "existing_session", "sessionId": "sess_existing_1" },
        "retryPolicy": { "dispatchMaxAttempts": 3, "dispatchMaxAgeMs": 3_600_000 },
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "createdBy": "u_ts_owner"
    });
    let msg_payload = json!({
        "inputBlocks": [
            { "type": "text", "text": "Line one" },
            { "type": "text", "text": "Line two" }
        ]
    });
    let fp_msg =
        compute_test_ts_definition_fingerprint(&msg_def, "Line one\nLine two", Some(&msg_payload));
    let msg_row = json!({
        "scheduleId": "sched_ts_msg",
        "title": "TS Scheduled Message",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_ts_msg_1",
        "activeFrom": 1_700_000_100_000_i64,
        "trigger": { "kind": "once", "at": "2026-12-31T09:00:00.000Z" },
        "destination": { "kind": "existing_session", "sessionId": "sess_existing_1" },
        "agentConfigId": "codex",
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "scheduledMessage": true,
        "elevatedPermissions": false,
        "definitionFingerprint": fp_msg
    });

    // Legacy TS document omits `destination` (must default to NewSession, not OwnSession{epoch:0}).
    let legacy_def = json!({
        "scheduleId": "sched_ts_legacy",
        "title": "TS Legacy No Destination",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_ts_legacy_1",
        "activeFrom": 1_700_000_200_000_i64,
        "trigger": { "kind": "manual" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "codex" },
        "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 1_800_000 },
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "createdBy": "u_ts_owner"
    });
    let fp_legacy =
        compute_test_ts_definition_fingerprint(&legacy_def, "Legacy manual prompt", None);
    let legacy_row = json!({
        "scheduleId": "sched_ts_legacy",
        "title": "TS Legacy No Destination",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_ts_legacy_1",
        "activeFrom": 1_700_000_200_000_i64,
        "trigger": { "kind": "manual" },
        "agentConfigId": "codex",
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "definitionFingerprint": fp_legacy
    });

    let deleted_def = json!({
        "scheduleId": "sched_ts_deleted",
        "title": "Deleted Schedule",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_del_1",
        "activeFrom": 1_700_000_000_000_i64,
        "trigger": { "kind": "manual" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "codex" },
        "destination": { "kind": "new_session" },
        "retryPolicy": { "dispatchMaxAttempts": 1, "dispatchMaxAgeMs": 60_000 },
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "createdBy": "u_ts_owner"
    });
    let fp_deleted = compute_test_ts_definition_fingerprint(&deleted_def, "Deleted", None);
    let fp_missing = "e".repeat(64);
    let fp_bad_msg = "f".repeat(64);
    let deleted_row = json!({
        "scheduleId": "sched_ts_deleted",
        "title": "Deleted Schedule",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_del_1",
        "activeFrom": 1_700_000_000_000_i64,
        "trigger": { "kind": "manual" },
        "destination": { "kind": "new_session" },
        "agentConfigId": "codex",
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "definitionFingerprint": fp_deleted
    });

    let orphan_def = json!({
        "scheduleId": "sched_ts_orphan",
        "title": "Orphan Unpublished",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": true,
        "activationId": "act_orphan_1",
        "activeFrom": 1_700_000_000_000_i64,
        "trigger": { "kind": "manual" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "codex" },
        "destination": { "kind": "new_session" },
        "retryPolicy": { "dispatchMaxAttempts": 1, "dispatchMaxAgeMs": 60_000 },
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "createdBy": "u_ts_owner"
    });

    let missing_doc_row = json!({
        "scheduleId": "sched_ts_missing_doc",
        "title": "Missing Doc Row",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_missing_1",
        "activeFrom": 1_700_000_000_000_i64,
        "trigger": { "kind": "manual" },
        "destination": { "kind": "new_session" },
        "agentConfigId": "codex",
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "definitionFingerprint": fp_missing
    });

    // `messageVersion: 1` without `message.payload` must fail TS validation (read returns None).
    let bad_msg_def = json!({
        "scheduleId": "sched_ts_bad_msg",
        "messageVersion": 1,
        "title": "Broken Scheduled Message",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_bad_msg_1",
        "activeFrom": 1_700_000_000_000_i64,
        "trigger": { "kind": "manual" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "codex" },
        "destination": { "kind": "existing_session", "sessionId": "sess_existing_1" },
        "retryPolicy": { "dispatchMaxAttempts": 1, "dispatchMaxAgeMs": 60_000 },
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "createdBy": "u_ts_owner"
    });
    let bad_msg_row = json!({
        "scheduleId": "sched_ts_bad_msg",
        "title": "Broken Scheduled Message",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_bad_msg_1",
        "activeFrom": 1_700_000_000_000_i64,
        "trigger": { "kind": "manual" },
        "destination": { "kind": "existing_session", "sessionId": "sess_existing_1" },
        "agentConfigId": "codex",
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "scheduledMessage": true,
        "definitionFingerprint": fp_bad_msg
    });

    let mut ts_flock = Flock::create(FormatConfig::v1(), "ts-peer".to_string()).unwrap();
    for (id, row) in [
        ("sched_ts_cron", &cron_row),
        ("sched_ts_msg", &msg_row),
        ("sched_ts_legacy", &legacy_row),
        ("sched_ts_deleted", &deleted_row),
        ("sched_ts_missing_doc", &missing_doc_row),
        ("sched_ts_bad_msg", &bad_msg_row),
    ] {
        ts_flock
            .put(vec![json!("schedule"), json!(id)], row.clone(), None)
            .unwrap();
    }
    ts_flock
        .put(
            vec![json!("tombstone"), json!("sched_ts_deleted")],
            json!({ "deletedAt": 1_700_000_999_000_i64, "actorId": "u_ts_owner" }),
            None,
        )
        .unwrap();
    let sr_bundle = serde_json::to_value(ts_flock.export_json(None, None, None)).unwrap();

    let cron_doc_b64 = build_ts_schedule_doc_update_b64(
        &cron_def,
        "Run TS cron audit",
        None,
        &[
            json!({ "id": "actv_1", "kind": "created", "actorId": "u_ts_owner", "createdAt": 1_700_000_000_000_i64 }),
            json!({ "id": "actv_2", "kind": "edited", "actorId": "u_ts_owner", "createdAt": 1_700_000_003_000_i64 }),
            json!({ "id": "actv_3", "kind": "paused", "actorId": "u_ts_owner", "createdAt": 1_700_000_005_000_i64 }),
        ],
    );
    let msg_doc_b64 = build_ts_schedule_doc_update_b64(
        &msg_def,
        "Line one\nLine two",
        Some(&msg_payload),
        &[
            json!({ "id": "actv_msg_1", "kind": "created", "actorId": "u_ts_owner", "createdAt": 1_700_000_000_000_i64 }),
        ],
    );
    let legacy_doc_b64 = build_ts_schedule_doc_update_b64(
        &legacy_def,
        "Legacy manual prompt",
        None,
        &[
            json!({ "id": "actv_leg_1", "kind": "created", "actorId": "u_ts_owner", "createdAt": 1_700_000_000_000_i64 }),
        ],
    );
    let deleted_doc_b64 = build_ts_schedule_doc_update_b64(&deleted_def, "Deleted", None, &[]);
    let orphan_doc_b64 = build_ts_schedule_doc_update_b64(&orphan_def, "Orphan", None, &[]);
    let bad_msg_doc_b64 = build_ts_schedule_doc_update_b64(&bad_msg_def, "fallback", None, &[]);

    {
        let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
        hub.import_room_delta(
            &ws,
            &sr_room,
            DataPlaneDelta::FlockJson { bundle: sr_bundle },
        )
        .unwrap();
        for (id, b64) in [
            ("sched_ts_cron", cron_doc_b64),
            ("sched_ts_msg", msg_doc_b64),
            ("sched_ts_legacy", legacy_doc_b64),
            ("sched_ts_deleted", deleted_doc_b64),
            ("sched_ts_orphan", orphan_doc_b64),
            ("sched_ts_bad_msg", bad_msg_doc_b64),
        ] {
            hub.import_room_delta(
                &ws,
                &DataPlaneRoom::Doc {
                    doc_id: format!("schedule-{id}"),
                },
                DataPlaneDelta::DocUpdate { data_base64: b64 },
            )
            .unwrap();
        }

        // Coexist with an existing Rust-written ScheduleRecord in the same workspace.
        let repo = EngineScheduleRepo::new(Arc::clone(&hub));
        repo.upsert_schedule(&ScheduleRecord {
            schedule_id: "sched_rust_existing".to_string(),
            workspace_id: ws.clone(),
            session_id: None,
            author_user_id: UserId("u_rust_owner".to_string()),
            machine_id: mid.clone(),
            title: "Rust Existing Disabled".to_string(),
            rule: json!({ "kind": "manual" }),
            prompt_text: "Rust prompt".to_string(),
            enabled: false,
            activation_id: "act_rust_1".to_string(),
            active_from: 1_000,
            misfire_policy: ScheduleMisfirePolicy::Skip,
            overlap_policy: ScheduleOverlapPolicy::Skip,
            destination: ScheduleDestination::OwnSession { epoch: 0 },
            retry_policy: ScheduleRetryPolicy::default(),
            adapter_id: "codex".to_string(),
            definition_fingerprint: "fp_rust_1".to_string(),
            content_revision: 1,
        })
        .unwrap();

        // Independent raw engine reader confirms both Flock index and LoroDoc definition exist.
        assert!(
            hub.flock_get_optional(&ws, &sr_room_key, &["schedule", "sched_ts_cron"])
                .unwrap()
                .is_some()
        );
        assert!(matches!(
            hub.engine().execute(ClientRequest::DocRead {
                namespace: ws.0.clone(),
                room: RoomKey::doc("schedule-sched_ts_cron"),
                path: WirePath(Default::default()),
            }),
            Ok(RpcResult::DocSnapshot { .. })
        ));
    }

    // Reopen from disk in a fresh LoroEngineHub instance (real persistence contract).
    let reopened = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
    let repo = EngineScheduleRepo::new(Arc::clone(&reopened));

    let tracked_rooms = [
        sr_room.clone(),
        DataPlaneRoom::Doc {
            doc_id: "schedule-sched_ts_cron".to_string(),
        },
        DataPlaneRoom::Doc {
            doc_id: "schedule-sched_ts_msg".to_string(),
        },
        DataPlaneRoom::Doc {
            doc_id: "schedule-sched_ts_legacy".to_string(),
        },
        DataPlaneRoom::Doc {
            doc_id: "schedule-sched_rust_existing".to_string(),
        },
    ];
    let before_versions: Vec<Option<String>> = tracked_rooms
        .iter()
        .map(|room| {
            reopened
                .export_room_delta(&ws, room, None)
                .unwrap()
                .server_version
        })
        .collect();

    let managed = repo.list_managed_schedules(&ws, 30, 0).unwrap();
    assert_eq!(managed.len(), 1);
    assert_eq!(managed[0].schedule_id, "sched_rust_existing");
    assert!(
        repo.get_managed_schedule(&ws, "sched_ts_cron")
            .unwrap()
            .is_none(),
        "the runner cannot recover a dispatch from a read-only projection"
    );
    let listed = repo.list_schedules(&ws, None, 30, 0).unwrap();
    let listed_ids: Vec<&str> = listed.iter().map(|s| s.schedule_id.as_str()).collect();
    assert_eq!(
        listed_ids,
        vec![
            "sched_rust_existing",
            "sched_ts_cron",
            "sched_ts_legacy",
            "sched_ts_msg",
        ],
        "must include both TS and Rust schedules once each, excluding tombstoned/orphan/missing-doc"
    );
    assert!(
        listed.iter().all(|s| !s.enabled),
        "disabled/import-fenced schedules must remain disabled"
    );

    // Public list pages read Flock index summaries only (matching TS list: includes summary-only rows).
    let all_pages = repo.list_schedule_page(&ws, None, 30, 0).unwrap();
    let all_page_ids: Vec<&str> = all_pages
        .schedules
        .iter()
        .map(|s| s.schedule_id.as_str())
        .collect();
    assert_eq!(
        all_page_ids,
        vec![
            "sched_rust_existing",
            "sched_ts_bad_msg",
            "sched_ts_cron",
            "sched_ts_legacy",
            "sched_ts_missing_doc",
            "sched_ts_msg",
        ],
        "summary list must match Flock registry without requiring Doc presence"
    );
    let first = repo.list_schedule_page(&ws, Some("ts "), 2, 0).unwrap();
    assert_eq!(first.matched, 3);
    assert_eq!(first.next_offset, Some(2));
    assert_eq!(first.schedules.len(), 2);
    assert_eq!(serde_json::to_value(&first.schedules[0]).unwrap(), cron_row);
    assert!(!first.schedules[1].enabled);
    let last = repo.list_schedule_page(&ws, Some("TS "), 2, 2).unwrap();
    assert_eq!(
        serde_json::to_value(last).unwrap(),
        json!({"matched": 3, "schedules": [msg_row]})
    );
    let local = repo.list_schedule_page(&ws, Some("Rust"), 10, 0).unwrap();
    assert_eq!(local.matched, 1);
    assert!(
        !serde_json::to_string(&local)
            .unwrap()
            .contains("Rust prompt")
    );
    assert_eq!(
        repo.list_schedule_page(&ws, Some("Line two"), 30, 0)
            .unwrap()
            .matched,
        0
    );

    let filtered_msg = repo.list_schedules(&ws, Some("Line two"), 30, 0).unwrap();
    assert_eq!(filtered_msg.len(), 1);
    assert_eq!(filtered_msg[0].schedule_id, "sched_ts_msg");

    let cron = repo
        .get_schedule(&ws, "sched_ts_cron")
        .unwrap()
        .expect("TS cron schedule must be found via get_schedule");
    assert!(!cron.enabled);
    assert_eq!(cron.author_user_id, UserId("u_ts_owner".to_string()));
    assert_eq!(cron.machine_id, mid);
    assert_eq!(cron.title, "TS Disabled Cron");
    assert_eq!(cron.prompt_text, "Run TS cron audit");
    assert_eq!(cron.adapter_id, "claude-code");
    assert_eq!(cron.misfire_policy, ScheduleMisfirePolicy::RunOnce);
    assert_eq!(cron.overlap_policy, ScheduleOverlapPolicy::QueueOne);
    assert_eq!(
        cron.destination,
        ScheduleDestination::OwnSession { epoch: 2 }
    );
    assert_eq!(cron.session_id, None);
    assert_eq!(cron.retry_policy.max_attempts, 5);
    assert_eq!(cron.retry_policy.dispatch_max_age_ms, 86_400_000);
    assert_eq!(cron.definition_fingerprint, fp_cron);
    assert_eq!(cron.content_revision, 2);

    let msg = repo
        .get_schedule(&ws, "sched_ts_msg")
        .unwrap()
        .expect("TS scheduled message must be found via get_schedule");
    assert!(!msg.enabled);
    assert_eq!(msg.prompt_text, "Line one\nLine two");
    assert_eq!(
        msg.destination,
        ScheduleDestination::ExistingSession {
            session_id: SessionId("sess_existing_1".to_string()),
        }
    );
    assert_eq!(
        msg.session_id,
        Some(SessionId("sess_existing_1".to_string()))
    );

    let legacy = repo
        .get_schedule(&ws, "sched_ts_legacy")
        .unwrap()
        .expect("TS legacy schedule without destination must be found");
    assert!(!legacy.enabled, "Flock index enabled=false gate must win");
    assert_eq!(legacy.destination, ScheduleDestination::NewSession);

    assert!(
        repo.get_schedule(&ws, "sched_ts_deleted")
            .unwrap()
            .is_none()
    );
    assert!(repo.get_schedule(&ws, "sched_ts_orphan").unwrap().is_none());
    assert!(
        repo.get_schedule(&ws, "sched_ts_missing_doc")
            .unwrap()
            .is_none()
    );
    assert!(
        repo.get_schedule(&ws, "sched_ts_bad_msg")
            .unwrap()
            .is_none()
    );

    let paged = repo.list_schedules(&ws, None, 2, 1).unwrap();
    let paged_ids: Vec<&str> = paged.iter().map(|s| s.schedule_id.as_str()).collect();
    assert_eq!(paged_ids, vec!["sched_ts_cron", "sched_ts_legacy"]);

    // Pausing an already-paused TS schedule must be a zero-write no-op.
    assert!(
        !repo
            .pause_schedule(
                &ws,
                None,
                &UserId("u_ts_owner".to_string()),
                "sched_ts_cron",
                "req_pause_noop",
            )
            .unwrap()
    );

    // Reading/listing/no-op-pausing must not mutate or synthesize any Flock or Doc room.
    for (room, prev_ver) in tracked_rooms.iter().zip(before_versions.iter()) {
        let delta = reopened
            .export_room_delta(&ws, room, prev_ver.as_deref())
            .unwrap();
        assert_eq!(delta.server_version, *prev_ver);
        assert!(
            delta.payload.is_none(),
            "read path must not rewrite room {room:?}"
        );
    }
    assert!(matches!(
        reopened.engine().execute(ClientRequest::DocRead {
            namespace: ws.0,
            room: RoomKey::doc("schedule-sched_ts_missing_doc"),
            path: WirePath(Default::default()),
        }),
        Err(RepoError::RoomNotFound(_))
    ));
    assert!(
        !data_dir.join("schedules.sqlite").exists(),
        "test must not create or trigger schedule execution ledger"
    );
}

#[test]
fn ts_pause_rejects_stale_or_syncing_doc_and_publishes_atomic_pause_across_restart() {
    use flock::{Flock, FormatConfig};
    use lody_ports::{
        DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, PortErrorKind, VirtualClock,
    };

    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let mid = MachineId("m_pause_1".to_string());
    let ws = WorkspaceId("ws_pause".to_string());
    let owner = UserId("u_owner".to_string());
    let other_user = UserId("u_other".to_string());
    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", ws.0),
    };
    let doc_room = DataPlaneRoom::Doc {
        doc_id: "schedule-sched_pause_1".to_string(),
    };

    let make_def = |enabled: bool, activation_id: &str, updated_at: i64| {
        json!({
            "scheduleId": "sched_pause_1",
            "title": "Pause Sync Schedule",
            "ownerId": owner.0,
            "machineId": mid.0,
            "enabled": enabled,
            "activationId": activation_id,
            "activeFrom": updated_at,
            "trigger": { "kind": "cron", "expression": "0 8 * * *", "timeZone": "UTC" },
            "misfirePolicy": { "kind": "skip" },
            "overlapPolicy": "skip",
            "agent": { "agentConfigId": "codex" },
            "destination": { "kind": "new_session" },
            "retryPolicy": { "dispatchMaxAttempts": 3, "dispatchMaxAgeMs": 3_600_000 },
            "createdAt": 1_700_000_000_000_i64,
            "updatedAt": updated_at,
            "createdBy": owner.0
        })
    };
    let make_row = |enabled: bool, activation_id: &str, updated_at: i64, fp: &str| {
        json!({
            "scheduleId": "sched_pause_1",
            "title": "Pause Sync Schedule",
            "ownerId": owner.0,
            "machineId": mid.0,
            "enabled": enabled,
            "activationId": activation_id,
            "activeFrom": updated_at,
            "trigger": { "kind": "cron", "expression": "0 8 * * *", "timeZone": "UTC" },
            "destination": { "kind": "new_session" },
            "agentConfigId": "codex",
            "createdAt": 1_700_000_000_000_i64,
            "updatedAt": updated_at,
            "elevatedPermissions": false,
            "definitionFingerprint": fp
        })
    };

    // State A: paused; State B: resumed on remote peer.
    let ts_doc = FakeTsScheduleDoc::new(101);
    let def_a = make_def(false, "act_A", 1_700_000_005_000_i64);
    let doc_a_b64 = ts_doc.apply_state(
        &def_a,
        "Run pause check",
        &[
            json!({ "id": "actv_create", "kind": "created", "actorId": owner.0, "createdAt": 1_700_000_000_000_i64 }),
            json!({ "id": "actv_pause_a", "kind": "paused", "actorId": owner.0, "createdAt": 1_700_000_005_000_i64 }),
        ],
    );
    let def_b = make_def(true, "act_B", 1_700_000_010_000_i64);
    let fp_b = compute_test_ts_definition_fingerprint(&def_b, "Run pause check", None);
    let row_b = make_row(true, "act_B", 1_700_000_010_000_i64, &fp_b);
    let doc_b_b64 = ts_doc.apply_state(
        &def_b,
        "Run pause check",
        &[
            json!({ "id": "actv_resume_b", "kind": "resumed", "actorId": owner.0, "createdAt": 1_700_000_010_000_i64 }),
        ],
    );

    // Syncing-only summary row without Doc room.
    let def_sync = json!({
        "scheduleId": "sched_syncing_1",
        "title": "Summary Only Schedule",
        "ownerId": owner.0,
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_sync_1",
        "activeFrom": 1_700_000_020_000_i64,
        "trigger": { "kind": "manual" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "codex" },
        "destination": { "kind": "new_session" },
        "retryPolicy": { "dispatchMaxAttempts": 1, "dispatchMaxAgeMs": 60_000 },
        "createdAt": 1_700_000_020_000_i64,
        "updatedAt": 1_700_000_020_000_i64,
        "createdBy": owner.0
    });
    let fp_sync = compute_test_ts_definition_fingerprint(&def_sync, "Pending sync", None);
    let row_sync = json!({
        "scheduleId": "sched_syncing_1",
        "title": "Summary Only Schedule",
        "ownerId": owner.0,
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_sync_1",
        "activeFrom": 1_700_000_020_000_i64,
        "trigger": { "kind": "manual" },
        "destination": { "kind": "new_session" },
        "agentConfigId": "codex",
        "definitionFingerprint": fp_sync
    });

    let mut ts_flock = Flock::create(FormatConfig::v1(), "ts-peer".to_string()).unwrap();
    let mut export_sr_bundle = |row_for_pause: &Value| {
        ts_flock
            .put(
                vec![json!("schedule"), json!("sched_pause_1")],
                row_for_pause.clone(),
                None,
            )
            .unwrap();
        ts_flock
            .put(
                vec![json!("schedule"), json!("sched_syncing_1")],
                row_sync.clone(),
                None,
            )
            .unwrap();
        serde_json::to_value(ts_flock.export_json(None, None, None)).unwrap()
    };

    // 1) Sync B summary FIRST while Doc STILL holds old paused A.
    {
        let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
        hub.import_room_delta(
            &ws,
            &sr_room,
            DataPlaneDelta::FlockJson {
                bundle: export_sr_bundle(&row_b),
            },
        )
        .unwrap();
        hub.import_room_delta(
            &ws,
            &doc_room,
            DataPlaneDelta::DocUpdate {
                data_base64: doc_a_b64,
            },
        )
        .unwrap();
    }

    // Reopen and verify stale-doc pause MUST reject with Conflict (never Ok(false)).
    {
        let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
        let clock = Arc::new(VirtualClock::new(1_700_000_050_000));
        let repo = EngineScheduleRepo::new(Arc::clone(&hub)).with_clock(clock);

        let page = repo
            .list_schedule_page(&ws, Some("Pause Sync"), 10, 0)
            .unwrap();
        assert_eq!(page.matched, 1);
        assert!(page.schedules[0].enabled);
        assert_eq!(page.schedules[0].activation_id, "act_B");
        assert_eq!(page.schedules[0].definition_fingerprint, fp_b);
        assert!(repo.get_schedule(&ws, "sched_pause_1").unwrap().is_none());

        let stale_err = repo
            .pause_schedule(&ws, None, &owner, "sched_pause_1", "req_pause_1")
            .unwrap_err();
        assert_eq!(stale_err.kind, PortErrorKind::Conflict);

        // Summary-only row without Doc must fail with Unavailable (syncing), never Ok(false).
        let syncing_err = repo
            .pause_schedule(&ws, None, &owner, "sched_syncing_1", "req_pause_sync")
            .unwrap_err();
        assert_eq!(syncing_err.kind, PortErrorKind::Unavailable);

        // Authoritative summary B stays enabled.
        let after_page = repo
            .list_schedule_page(&ws, Some("Pause Sync"), 10, 0)
            .unwrap();
        assert!(after_page.schedules[0].enabled);
        assert_eq!(after_page.schedules[0].definition_fingerprint, fp_b);

        // Now B Doc arrives late -> list/show consistently report B enabled.
        hub.import_room_delta(
            &ws,
            &doc_room,
            DataPlaneDelta::DocUpdate {
                data_base64: doc_b_b64,
            },
        )
        .unwrap();
        let show_b = repo
            .get_schedule(&ws, "sched_pause_1")
            .unwrap()
            .expect("B must be visible once summary and doc agree");
        assert!(show_b.enabled);
        assert_eq!(show_b.activation_id, "act_B");
        assert_eq!(show_b.definition_fingerprint, fp_b);
        assert!(
            repo.get_managed_schedule(&ws, "sched_pause_1")
                .unwrap()
                .is_none()
        );

        // Ownership guard.
        let forbidden = repo
            .pause_schedule(&ws, None, &other_user, "sched_pause_1", "req_pause_1")
            .unwrap_err();
        assert_eq!(forbidden.kind, PortErrorKind::Forbidden);

        // Owner pauses consistently -> returns Ok(true), publishes new paused Doc + Flock.
        let session_a = SessionId("sess_mcp_a".to_string());
        assert!(
            repo.pause_schedule(
                &ws,
                Some(&session_a),
                &owner,
                "sched_pause_1",
                "req_pause_1",
            )
            .unwrap()
        );

        let paused_show = repo.get_schedule(&ws, "sched_pause_1").unwrap().unwrap();
        assert!(!paused_show.enabled);
        assert_eq!(paused_show.activation_id, "req_pause_1");
        assert_ne!(paused_show.definition_fingerprint, fp_b);
        let paused_page = repo
            .list_schedule_page(&ws, Some("Pause Sync"), 10, 0)
            .unwrap();
        assert!(!paused_page.schedules[0].enabled);
        assert_eq!(paused_page.schedules[0].activation_id, "req_pause_1");
        assert_eq!(
            paused_page.schedules[0].definition_fingerprint,
            paused_show.definition_fingerprint
        );

        // Compute TS fingerprint on paused definition (note: activeFrom kept from B!).
        let expected_paused_def = make_def(false, "req_pause_1", 1_700_000_050_000_i64);
        let mut expected_def_map = expected_paused_def.as_object().unwrap().clone();
        expected_def_map.insert("activeFrom".to_string(), json!(1_700_000_010_000_i64));
        let expected_fp = compute_test_ts_definition_fingerprint(
            &Value::Object(expected_def_map),
            "Run pause check",
            None,
        );
        assert_eq!(paused_show.definition_fingerprint, expected_fp);
    }

    // Reopen from disk: pause MUST remain disabled and consistent; idempotent retry -> Ok(false).
    let reopened = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
    let repo = EngineScheduleRepo::new(Arc::clone(&reopened));
    let persisted_show = repo.get_schedule(&ws, "sched_pause_1").unwrap().unwrap();
    assert!(!persisted_show.enabled);
    assert_eq!(persisted_show.activation_id, "req_pause_1");
    let persisted_page = repo
        .list_schedule_page(&ws, Some("Pause Sync"), 10, 0)
        .unwrap();
    assert!(!persisted_page.schedules[0].enabled);
    assert_eq!(
        persisted_page.schedules[0].definition_fingerprint,
        persisted_show.definition_fingerprint
    );

    let session_a = SessionId("sess_mcp_a".to_string());
    let session_b = SessionId("sess_mcp_b".to_string());
    assert!(
        !repo
            .pause_schedule(
                &ws,
                Some(&session_a),
                &owner,
                "sched_pause_1",
                "req_pause_1",
            )
            .unwrap()
    );
    assert_eq!(
        repo.pause_schedule(
            &ws,
            Some(&session_b),
            &owner,
            "sched_pause_1",
            "req_pause_1",
        )
        .unwrap_err()
        .kind,
        PortErrorKind::Conflict
    );

    // Remote resume C (after Rust pause synced to TS peer): replaying old `req_pause_1` MUST fail with Conflict, never undo C.
    if let Some(DataPlaneDelta::DocUpdate { data_base64 }) = reopened
        .export_room_delta(&ws, &doc_room, None)
        .unwrap()
        .payload
    {
        ts_doc.import_base64(&data_base64);
    }
    let def_c = make_def(true, "act_C", 1_700_000_090_000_i64);
    let fp_c = compute_test_ts_definition_fingerprint(&def_c, "Run pause check", None);
    let row_c = make_row(true, "act_C", 1_700_000_090_000_i64, &fp_c);
    let doc_c_b64 = ts_doc.apply_state(
        &def_c,
        "Run pause check",
        &[
            json!({ "id": "actv_resume_c", "kind": "resumed", "actorId": owner.0, "createdAt": 1_700_000_090_000_i64 }),
        ],
    );
    reopened
        .import_room_delta(
            &ws,
            &doc_room,
            DataPlaneDelta::DocUpdate {
                data_base64: doc_c_b64,
            },
        )
        .unwrap();
    reopened
        .import_room_delta(
            &ws,
            &sr_room,
            DataPlaneDelta::FlockJson {
                bundle: export_sr_bundle(&row_c),
            },
        )
        .unwrap();
    let replay_after_resume = repo
        .pause_schedule(
            &ws,
            Some(&session_a),
            &owner,
            "sched_pause_1",
            "req_pause_1",
        )
        .unwrap_err();
    assert_eq!(replay_after_resume.kind, PortErrorKind::Conflict);
    assert!(
        repo.get_schedule(&ws, "sched_pause_1")
            .unwrap()
            .unwrap()
            .enabled
    );
    assert!(
        !data_dir.join("schedules.sqlite").exists(),
        "test must not create or trigger schedule execution ledger"
    );
}

#[test]
fn ts_partial_sync_separates_summary_list_show_definition_and_managed_execution() {
    use flock::{Flock, FormatConfig};
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, PortErrorKind};
    use loro_repo_engine::RoomKey;

    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let mid = MachineId("m_split_1".to_string());
    let ws = WorkspaceId("ws_split".to_string());
    let owner = UserId("u_split_owner".to_string());
    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", ws.0),
    };
    let doc_room_ab = DataPlaneRoom::Doc {
        doc_id: "schedule-sched_split_ab".to_string(),
    };
    let doc_room_c = DataPlaneRoom::Doc {
        doc_id: "schedule-sched_summary_c".to_string(),
    };

    let make_once_parts = |id: &str, title: &str, at: &str, act: &str, updated_at: i64| {
        let def = json!({
            "scheduleId": id,
            "title": title,
            "ownerId": owner.0,
            "machineId": mid.0,
            "enabled": true,
            "activationId": act,
            "activeFrom": updated_at,
            "trigger": { "kind": "once", "at": at },
            "misfirePolicy": { "kind": "skip" },
            "overlapPolicy": "skip",
            "agent": { "agentConfigId": "codex" },
            "destination": { "kind": "new_session" },
            "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 3_600_000 },
            "createdAt": 1_700_000_000_000_i64,
            "updatedAt": updated_at,
            "createdBy": owner.0
        });
        let fp = compute_test_ts_definition_fingerprint(&def, title, None);
        let row = json!({
            "scheduleId": id,
            "title": title,
            "ownerId": owner.0,
            "machineId": mid.0,
            "enabled": true,
            "activationId": act,
            "activeFrom": updated_at,
            "trigger": { "kind": "once", "at": at },
            "destination": { "kind": "new_session" },
            "agentConfigId": "codex",
            "createdAt": 1_700_000_000_000_i64,
            "updatedAt": updated_at,
            "elevatedPermissions": false,
            "definitionFingerprint": fp
        });
        (def, row, fp)
    };

    let (def_a, row_a, fp_a) = make_once_parts(
        "sched_split_ab",
        "TEST-A",
        "2099-01-07T09:00:00.000Z",
        "act_A",
        1_700_000_001_000_i64,
    );
    let (def_b, row_b, fp_b) = make_once_parts(
        "sched_split_ab",
        "TEST-B",
        "2099-01-04T09:00:00.000Z",
        "act_B",
        1_700_000_002_000_i64,
    );
    let (def_c, row_c, fp_c) = make_once_parts(
        "sched_summary_c",
        "TEST-C",
        "2099-01-10T09:00:00.000Z",
        "act_C",
        1_700_000_003_000_i64,
    );
    let ts_doc_ab = FakeTsScheduleDoc::new(201);
    let doc_a = ts_doc_ab.apply_state(&def_a, "TEST-A", &[]);
    let doc_b = ts_doc_ab.apply_state(&def_b, "TEST-B", &[]);
    let ts_doc_c = FakeTsScheduleDoc::new(202);
    let doc_c = ts_doc_c.apply_state(&def_c, "TEST-C", &[]);

    let mut ts_flock = Flock::create(FormatConfig::v1(), "ts-peer".to_string()).unwrap();
    let mut export_two = |ab_row: &Value, c_row: &Value| {
        ts_flock
            .put(
                vec![json!("schedule"), json!("sched_split_ab")],
                ab_row.clone(),
                None,
            )
            .unwrap();
        ts_flock
            .put(
                vec![json!("schedule"), json!("sched_summary_c")],
                c_row.clone(),
                None,
            )
            .unwrap();
        serde_json::to_value(ts_flock.export_json(None, None, None)).unwrap()
    };

    let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
    let repo = EngineScheduleRepo::new(Arc::clone(&hub));

    // Initial A published (both summary + doc), plus C summary-only (no doc yet).
    hub.import_room_delta(
        &ws,
        &sr_room,
        DataPlaneDelta::FlockJson {
            bundle: export_two(&row_a, &row_c),
        },
    )
    .unwrap();
    hub.import_room_delta(
        &ws,
        &doc_room_ab,
        DataPlaneDelta::DocUpdate { data_base64: doc_a },
    )
    .unwrap();

    // Now B Doc arrives WITHOUT B summary; Flock still holds A!
    hub.import_room_delta(
        &ws,
        &doc_room_ab,
        DataPlaneDelta::DocUpdate { data_base64: doc_b },
    )
    .unwrap();

    // Summary list preserves published A and lists summary-only C (matching TS list).
    let list = repo.list_schedule_page(&ws, None, 20, 0).unwrap();
    assert_eq!(list.matched, 2);
    assert_eq!(list.schedules[0].schedule_id, "sched_split_ab");
    assert_eq!(list.schedules[0].title, "TEST-A");
    assert_eq!(list.schedules[0].activation_id, "act_A");
    assert_eq!(
        list.schedules[0].trigger,
        json!({ "kind": "once", "at": "2099-01-07T09:00:00.000Z" })
    );
    assert_eq!(list.schedules[0].definition_fingerprint, fp_a);
    assert_eq!(list.schedules[1].schedule_id, "sched_summary_c");
    assert_eq!(list.schedules[1].title, "TEST-C");
    assert_eq!(list.schedules[1].definition_fingerprint, fp_c);

    // Full definition & executability must reject mixed B doc + A index AND summary-only C!
    assert!(
        repo.get_schedule(&ws, "sched_split_ab").unwrap().is_none(),
        "show must not return TEST-B paired with A fingerprint"
    );
    assert!(
        repo.get_schedule(&ws, "sched_summary_c").unwrap().is_none(),
        "show must return None until C Doc arrives"
    );
    assert!(repo.list_schedules(&ws, None, 20, 0).unwrap().is_empty());
    assert!(repo.list_managed_schedules(&ws, 20, 0).unwrap().is_empty());
    assert_eq!(
        repo.pause_schedule(&ws, None, &owner, "sched_split_ab", "req_split")
            .unwrap_err()
            .kind,
        PortErrorKind::Conflict
    );

    // Deliver B summary and C doc -> both become consistently inspectable, still non-executable as TS.
    hub.import_room_delta(
        &ws,
        &sr_room,
        DataPlaneDelta::FlockJson {
            bundle: export_two(&row_b, &row_c),
        },
    )
    .unwrap();
    hub.import_room_delta(
        &ws,
        &doc_room_c,
        DataPlaneDelta::DocUpdate { data_base64: doc_c },
    )
    .unwrap();
    drop(hub);

    let reopened = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
    let repo = EngineScheduleRepo::new(Arc::clone(&reopened));
    let show_b = repo.get_schedule(&ws, "sched_split_ab").unwrap().unwrap();
    assert_eq!(show_b.title, "TEST-B");
    assert_eq!(show_b.activation_id, "act_B");
    assert_eq!(
        show_b.rule,
        json!({ "kind": "once", "at": "2099-01-04T09:00:00.000Z" })
    );
    assert_eq!(show_b.definition_fingerprint, fp_b);
    let show_c = repo.get_schedule(&ws, "sched_summary_c").unwrap().unwrap();
    assert_eq!(show_c.title, "TEST-C");
    assert_eq!(show_c.definition_fingerprint, fp_c);
    assert!(
        repo.list_managed_schedules(&ws, 20, 0).unwrap().is_empty(),
        "TS schedules remain non-executable by Rust runner"
    );

    // Rust-managed coexistence + importFence execution guard + pause.
    let rust_rec = ScheduleRecord {
        schedule_id: "sched_rust_fenced".to_string(),
        workspace_id: ws.clone(),
        session_id: None,
        author_user_id: owner.clone(),
        machine_id: mid.clone(),
        title: "Rust Fenced Schedule".to_string(),
        rule: json!({ "kind": "manual" }),
        prompt_text: "Rust fenced prompt".to_string(),
        enabled: true,
        activation_id: "act_rust_fenced".to_string(),
        active_from: 1_000,
        misfire_policy: ScheduleMisfirePolicy::Skip,
        overlap_policy: ScheduleOverlapPolicy::Skip,
        destination: ScheduleDestination::NewSession,
        retry_policy: ScheduleRetryPolicy::default(),
        adapter_id: "codex".to_string(),
        definition_fingerprint: "fp_rust_fenced".to_string(),
        content_revision: 1,
    };
    repo.upsert_schedule(&rust_rec).unwrap();
    reopened
        .flock_put(
            &ws,
            &RoomKey::meta(),
            &["m", "schedule-sched_rust_fenced", "importFence"],
            &json!({ "workspaceId": ws.0, "activationId": "act_rust_fenced" }),
        )
        .unwrap();
    let fenced_managed = repo
        .get_managed_schedule(&ws, "sched_rust_fenced")
        .unwrap()
        .unwrap();
    assert!(!fenced_managed.enabled, "importFence must gate execution");
    assert!(
        repo.pause_schedule(&ws, None, &owner, "sched_rust_fenced", "req_rust_pause")
            .unwrap()
    );
    assert!(
        !repo
            .pause_schedule(&ws, None, &owner, "sched_rust_fenced", "req_rust_pause_2")
            .unwrap()
    );
    assert!(
        !repo
            .get_schedule(&ws, "sched_rust_fenced")
            .unwrap()
            .unwrap()
            .enabled
    );
    assert!(
        !data_dir.join("schedules.sqlite").exists(),
        "test must not create or trigger schedule execution ledger"
    );
}

#[test]
fn ts_catalog_reads_empty_12000_chinese_and_non_bmp_prompts_while_keeping_managed_empty_and_native_writes_strict()
 {
    use flock::{Flock, FormatConfig};
    use lody_ports::{
        DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, PortErrorKind, ScheduleProposalInput,
        SessionId,
    };

    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_prompt_cases".to_string());
    let ws = WorkspaceId("ws_prompt_cases".to_string());
    let owner = UserId("u_owner".to_string());
    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", ws.0),
    };

    let zh_12k = "中".repeat(12_000);
    assert_eq!(zh_12k.encode_utf16().count(), 12_000);
    assert_eq!(zh_12k.len(), 36_000);

    let non_bmp_9k = "😀".repeat(9_000);
    assert_eq!(non_bmp_9k.encode_utf16().count(), 18_000);
    assert_eq!(non_bmp_9k.len(), 36_000);

    let non_bmp_17k = "😀".repeat(17_000);
    assert_eq!(non_bmp_17k.encode_utf16().count(), 34_000);
    assert_eq!(non_bmp_17k.len(), 68_000);

    let cases = [
        ("sched_ts_empty", ""),
        ("sched_ts_whitespace", "   "),
        ("sched_ts_zh12k", zh_12k.as_str()),
        ("sched_ts_nonbmp_9k", non_bmp_9k.as_str()),
        ("sched_ts_nonbmp_17k", non_bmp_17k.as_str()),
    ];

    let mut ts_flock = Flock::create(FormatConfig::v1(), "ts-peer".to_string()).unwrap();
    let mut doc_updates = Vec::with_capacity(cases.len());

    for (id, prompt) in cases {
        let def = json!({
            "scheduleId": id,
            "title": format!("Title {id}"),
            "ownerId": owner.0,
            "machineId": mid.0,
            "enabled": true,
            "activationId": format!("act_{id}"),
            "activeFrom": 1_700_000_000_000_i64,
            "trigger": { "kind": "once", "at": "2099-01-04T09:00:00.000Z" },
            "misfirePolicy": { "kind": "skip" },
            "overlapPolicy": "skip",
            "agent": { "agentConfigId": "codex" },
            "destination": { "kind": "new_session" },
            "retryPolicy": { "dispatchMaxAttempts": 3, "dispatchMaxAgeMs": 3_600_000 },
            "createdAt": 1_700_000_000_000_i64,
            "updatedAt": 1_700_000_000_000_i64,
            "createdBy": owner.0
        });
        let fp = compute_test_ts_definition_fingerprint(&def, prompt, None);
        let row = json!({
            "scheduleId": id,
            "title": format!("Title {id}"),
            "ownerId": owner.0,
            "machineId": mid.0,
            "enabled": true,
            "activationId": format!("act_{id}"),
            "activeFrom": 1_700_000_000_000_i64,
            "trigger": { "kind": "once", "at": "2099-01-04T09:00:00.000Z" },
            "destination": { "kind": "new_session" },
            "agentConfigId": "codex",
            "createdAt": 1_700_000_000_000_i64,
            "updatedAt": 1_700_000_000_000_i64,
            "definitionFingerprint": fp
        });
        ts_flock
            .put(vec![json!("schedule"), json!(id)], row, None)
            .unwrap();
        doc_updates.push((
            id,
            prompt,
            fp,
            build_ts_schedule_doc_update_b64(&def, prompt, None, &[]),
        ));
    }

    let sr_bundle = serde_json::to_value(ts_flock.export_json(None, None, None)).unwrap();
    let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).unwrap();
    hub.import_room_delta(
        &ws,
        &sr_room,
        DataPlaneDelta::FlockJson { bundle: sr_bundle },
    )
    .unwrap();
    for (id, _, _, doc_b64) in &doc_updates {
        hub.import_room_delta(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("schedule-{id}"),
            },
            DataPlaneDelta::DocUpdate {
                data_base64: doc_b64.clone(),
            },
        )
        .unwrap();
    }

    let repo = EngineScheduleRepo::new(hub);
    for (id, prompt, fp, _) in &doc_updates {
        let catalog = repo
            .get_schedule(&ws, id)
            .unwrap()
            .unwrap_or_else(|| panic!("TS schedule {id} should remain readable in catalog"));
        assert!(catalog.enabled);
        assert_eq!(catalog.prompt_text, *prompt);
        assert_eq!(catalog.definition_fingerprint, *fp);
        assert!(
            repo.get_managed_schedule(&ws, id).unwrap().is_none(),
            "TS schedule {id} must stay outside Managed execution"
        );
    }

    let listed = repo.list_schedules(&ws, None, 20, 0).unwrap();
    assert_eq!(listed.len(), cases.len());
    let page = repo.list_schedule_page(&ws, None, 20, 0).unwrap();
    assert_eq!(page.schedules.len(), cases.len());
    assert!(repo.list_managed_schedules(&ws, 20, 0).unwrap().is_empty());

    // Native Rust write paths still reject empty and >32 KiB UTF-8 prompts.
    for (idx, bad_prompt) in ["", "   ", zh_12k.as_str(), non_bmp_9k.as_str()]
        .into_iter()
        .enumerate()
    {
        let err = repo
            .propose_schedule(&ScheduleProposalInput {
                workspace_id: ws.clone(),
                invoking_session_id: SessionId("sess_native_strict".to_string()),
                author: owner.clone(),
                request_id: format!("req_strict_{idx}"),
                title: "Strict native".to_string(),
                prompt_text: bad_prompt.to_string(),
                rule: json!({ "kind": "manual" }),
            })
            .unwrap_err();
        assert_eq!(err.kind, PortErrorKind::InvalidInput);
    }

    // Native write + pause/revoke behavior remains intact alongside readable TS records.
    repo.upsert_schedule(&ScheduleRecord {
        schedule_id: "sched_rust_keep_pause".to_string(),
        workspace_id: ws.clone(),
        session_id: None,
        author_user_id: owner.clone(),
        machine_id: mid,
        title: "Native schedule".to_string(),
        rule: json!({ "kind": "manual" }),
        prompt_text: "Valid native prompt".to_string(),
        enabled: true,
        activation_id: "act_native_1".to_string(),
        active_from: 1_700_000_000_000,
        misfire_policy: ScheduleMisfirePolicy::Skip,
        overlap_policy: ScheduleOverlapPolicy::Skip,
        destination: ScheduleDestination::OwnSession { epoch: 0 },
        retry_policy: ScheduleRetryPolicy::default(),
        adapter_id: "codex".to_string(),
        definition_fingerprint: "fp_native_1".to_string(),
        content_revision: 1,
    })
    .unwrap();
    assert!(
        repo.pause_schedule(
            &ws,
            None,
            &owner,
            "sched_rust_keep_pause",
            "req_native_pause"
        )
        .unwrap()
    );
    assert!(
        !repo
            .get_managed_schedule(&ws, "sched_rust_keep_pause")
            .unwrap()
            .unwrap()
            .enabled
    );
}

#[test]
fn ts_inspect_schedule_run_authority_separates_absent_or_stale_from_authoritative_revocation() {
    use flock::{Flock, FormatConfig};
    use lody_ports::{
        DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, ScheduleRunAuthority,
        ScheduleRunExpectation,
    };

    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_auth_host".to_string());
    let other_mid = MachineId("m_other_host".to_string());
    let ws = WorkspaceId("ws_auth_split".to_string());
    let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).unwrap();
    let repo = EngineScheduleRepo::new(Arc::clone(&hub));

    let expect_v1 = |updated_at: Option<i64>, is_manual: bool| ScheduleRunExpectation {
        local_machine_id: &mid,
        activation_id: "act_1",
        definition_fingerprint: "fp_1",
        definition_updated_at: updated_at,
        is_manual,
    };

    // 1. Missing workspace `<ws>:sr` room (e.g. TS `loro-repo` in another directory) -> Indeterminate.
    assert_eq!(
        repo.inspect_schedule_run_authority(&ws, "sched_missing", &expect_v1(None, false))
            .unwrap(),
        ScheduleRunAuthority::Indeterminate
    );

    // 2. Unrecognized future registry row format -> Indeterminate; matching summary-first TS row -> Preserved.
    let def_v1 = json!({
        "scheduleId": "sched_ts_auth",
        "title": "TS Auth Check",
        "ownerId": "local:owner",
        "machineId": mid.0,
        "enabled": true,
        "activationId": "act_1",
        "activeFrom": 1_700_000_000_000_i64,
        "trigger": { "kind": "once", "at": "2099-01-04T09:00:00.000Z" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "codex" },
        "destination": { "kind": "new_session" },
        "retryPolicy": { "dispatchMaxAttempts": 3, "dispatchMaxAgeMs": 3_600_000 },
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "createdBy": "local:owner"
    });
    let fp_v1 = compute_test_ts_definition_fingerprint(&def_v1, "Auth prompt", None);
    let make_row =
        |id: &str, enabled: bool, machine: &str, act: &str, fp: &str, updated_at: i64| {
            json!({
                "scheduleId": id,
                "title": "TS Auth Check",
                "ownerId": "local:owner",
                "machineId": machine,
                "enabled": enabled,
                "activationId": act,
                "activeFrom": 1_700_000_000_000_i64,
                "trigger": { "kind": "once", "at": "2099-01-04T09:00:00.000Z" },
                "destination": { "kind": "new_session" },
                "agentConfigId": "codex",
                "createdAt": 1_700_000_000_000_i64,
                "updatedAt": updated_at,
                "definitionFingerprint": fp
            })
        };

    let mut ts_flock = Flock::create(FormatConfig::v1(), "ts-peer".to_string()).unwrap();
    ts_flock
        .put(
            vec![json!("schedule"), json!("sched_unknown_schema")],
            json!({ "futureVersion": 99 }),
            None,
        )
        .unwrap();
    ts_flock
        .put(
            vec![json!("schedule"), json!("sched_ts_auth")],
            make_row(
                "sched_ts_auth",
                true,
                &mid.0,
                "act_1",
                &fp_v1,
                1_700_000_000_000,
            ),
            None,
        )
        .unwrap();
    ts_flock
        .put(
            vec![json!("schedule"), json!("sched_ts_paused")],
            make_row(
                "sched_ts_paused",
                false,
                &mid.0,
                "act_paused",
                &fp_v1,
                1_700_000_005_000,
            ),
            None,
        )
        .unwrap();
    ts_flock
        .put(
            vec![json!("schedule"), json!("sched_ts_deleted")],
            make_row(
                "sched_ts_deleted",
                true,
                &mid.0,
                "act_1",
                &fp_v1,
                1_700_000_000_000,
            ),
            None,
        )
        .unwrap();
    ts_flock
        .put(
            vec![json!("tombstone"), json!("sched_ts_deleted")],
            json!({ "deletedAt": 1_700_000_010_000_i64 }),
            None,
        )
        .unwrap();
    ts_flock
        .put(
            vec![json!("tombstone"), json!("sched_ts_tomb_only")],
            json!({ "deletedAt": 1_700_000_010_000_i64 }),
            None,
        )
        .unwrap();

    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", ws.0),
    };
    hub.import_room_delta(
        &ws,
        &sr_room,
        DataPlaneDelta::FlockJson {
            bundle: serde_json::to_value(ts_flock.export_json(None, None, None)).unwrap(),
        },
    )
    .unwrap();

    let expect_ts = |updated_at: Option<i64>, is_manual: bool| ScheduleRunExpectation {
        local_machine_id: &mid,
        activation_id: "act_1",
        definition_fingerprint: &fp_v1,
        definition_updated_at: updated_at,
        is_manual,
    };

    assert_eq!(
        repo.inspect_schedule_run_authority(&ws, "sched_unknown_schema", &expect_ts(None, false))
            .unwrap(),
        ScheduleRunAuthority::Indeterminate
    );
    // Missing key in an existing `<ws>:sr` room (e.g. unsynced/doc-first) -> Indeterminate.
    assert_eq!(
        repo.inspect_schedule_run_authority(&ws, "sched_not_synced", &expect_ts(None, false))
            .unwrap(),
        ScheduleRunAuthority::Indeterminate
    );
    // Summary-first matching TS row -> Preserved even before doc room arrives.
    assert_eq!(
        repo.inspect_schedule_run_authority(&ws, "sched_ts_auth", &expect_ts(None, false))
            .unwrap(),
        ScheduleRunAuthority::Preserved
    );
    // Stale registry row (`updatedAt < run.definition.updatedAt`) -> Indeterminate instead of revoking newer external run.
    assert_eq!(
        repo.inspect_schedule_run_authority(
            &ws,
            "sched_ts_auth",
            &ScheduleRunExpectation {
                local_machine_id: &mid,
                activation_id: "act_newer_external",
                definition_fingerprint: "fp_newer_external",
                definition_updated_at: Some(1_700_000_050_000),
                is_manual: false,
            },
        )
        .unwrap(),
        ScheduleRunAuthority::Indeterminate
    );
    // Changed activation when registry row is NOT older -> Invalidated.
    assert_eq!(
        repo.inspect_schedule_run_authority(
            &ws,
            "sched_ts_auth",
            &ScheduleRunExpectation {
                local_machine_id: &mid,
                activation_id: "act_old",
                definition_fingerprint: "fp_old",
                definition_updated_at: Some(1_700_000_000_000),
                is_manual: false,
            },
        )
        .unwrap(),
        ScheduleRunAuthority::Invalidated
    );
    // Reassigned machine -> Invalidated.
    assert_eq!(
        repo.inspect_schedule_run_authority(
            &ws,
            "sched_ts_auth",
            &ScheduleRunExpectation {
                local_machine_id: &other_mid,
                activation_id: "act_1",
                definition_fingerprint: &fp_v1,
                definition_updated_at: None,
                is_manual: false,
            },
        )
        .unwrap(),
        ScheduleRunAuthority::Invalidated
    );
    // Explicitly paused or tombstoned -> Invalidated.
    assert_eq!(
        repo.inspect_schedule_run_authority(&ws, "sched_ts_paused", &expect_ts(None, false))
            .unwrap(),
        ScheduleRunAuthority::Invalidated
    );
    assert_eq!(
        repo.inspect_schedule_run_authority(&ws, "sched_ts_deleted", &expect_ts(None, false))
            .unwrap(),
        ScheduleRunAuthority::Invalidated
    );
    assert_eq!(
        repo.inspect_schedule_run_authority(&ws, "sched_ts_tomb_only", &expect_ts(None, false))
            .unwrap(),
        ScheduleRunAuthority::Invalidated
    );
}
