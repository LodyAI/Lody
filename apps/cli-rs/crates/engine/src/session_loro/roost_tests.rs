use super::*;
use lody_ports::MachineId;
use loro::{ContainerTrait, LoroMap};

fn export_roost_room_batches_b64(
    src: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &RoomKey,
) -> Vec<String> {
    let RpcResult::DocSnapshot { value, .. } = src
        .engine()
        .execute(ClientRequest::RoostRead {
            namespace: ws.0.clone(),
            room: room.clone(),
            query: RoostQuery::Headers {
                before: None,
                after: None,
                limit: 256,
            },
        })
        .expect("read src headers")
    else {
        panic!("expected DocSnapshot");
    };
    let v = wire_to_value(&value).expect("wire");
    let headers = v
        .pointer("/data/headers")
        .and_then(Value::as_array)
        .expect("headers array");
    let mut updates_b64 = Vec::new();
    for item in headers.iter().rev() {
        let tid = item
            .pointer("/header/turn_id")
            .and_then(Value::as_str)
            .expect("turn_id");
        let next_seq = item
            .pointer("/header/next_seq")
            .and_then(Value::as_str)
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(1);
        let RpcResult::DocSnapshot { value: exp, .. } = src
            .engine()
            .execute(ClientRequest::RoostRead {
                namespace: ws.0.clone(),
                room: room.clone(),
                query: RoostQuery::ExportUpdates {
                    turn_id: tid.to_string(),
                    from: "0".to_string(),
                    limit: next_seq.max(1),
                },
            })
            .expect("export updates")
        else {
            panic!("expected DocSnapshot");
        };
        let ev = wire_to_value(&exp).expect("wire");
        let b64 = ev
            .pointer("/data/batch_b64")
            .and_then(Value::as_str)
            .expect("batch_b64")
            .to_string();
        updates_b64.push(b64);
    }
    updates_b64
}

fn sync_roost_room_via_export_import(
    src: &LoroEngineHub,
    dst: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &RoomKey,
) {
    dst.ensure_room(ws, room, BTreeMap::new())
        .expect("ensure dst room");
    let updates_b64 = export_roost_room_batches_b64(src, ws, room);
    drop(
        dst.execute(ClientRequest::ImportRoomState {
            namespace: ws.0.clone(),
            room: room.clone(),
            snapshot_b64: None,
            updates_b64,
            enqueue_outbox: false,
            writer: None,
        })
        .expect("import room updates into dst"),
    );
}

#[test]
fn ts_3878436b5_wire_fixture_imports_and_projects_identically_in_rust() {
    let fixture: Value =
        serde_json::from_str(include_str!("fixtures/ts_3878436b5_roost_interop.json"))
            .expect("parse TS fixture JSON");
    let ws = WorkspaceId(
        fixture["workspaceId"]
            .as_str()
            .expect("workspaceId")
            .to_string(),
    );
    let sid = fixture["sessionId"].as_str().expect("sessionId");
    let expected_stream_id = fixture["streamId"].as_str().expect("streamId");
    let room = canonical_roost_room(&ws, sid).expect("canonical room");
    assert_eq!(room.id, expected_stream_id);

    let batches_b64: Vec<String> = fixture["batches_b64"]
        .as_array()
        .expect("batches_b64 array")
        .iter()
        .map(|v| v.as_str().expect("batch b64 str").to_string())
        .collect();
    assert_eq!(batches_b64.len(), 6);

    let dir = tempfile::tempdir().expect("tempdir");
    let hub_rs = LoroEngineHub::open_dir(dir.path(), MachineId("m_rs_ts_fixture".to_string()))
        .expect("open rust engine");
    hub_rs
        .ensure_room(&ws, &room, BTreeMap::new())
        .expect("ensure canonical room");
    drop(
        hub_rs
            .execute(ClientRequest::ImportRoomState {
                namespace: ws.0.clone(),
                room: room.clone(),
                snapshot_b64: None,
                updates_b64: batches_b64,
                enqueue_outbox: false,
                writer: None,
            })
            .expect("import TS-generated RST1 fixture batches"),
    );

    let actual = roost_read_raw_entries(&hub_rs, &ws, sid).expect("rust project TS fixture");
    let expected = fixture["expectedVisible"]
        .as_array()
        .expect("expectedVisible array")
        .clone();
    assert_eq!(actual, expected);

    // Rust updates the sealed TS replacement user turn (status -> handled/failed) and appends a
    // new turn u-rs-next, then exports RST1 frames carrying valid lodyHistory v1 envelopes.
    let mut updated_rep = actual[2].clone();
    updated_rep["status"] = json!("failed");
    roost_upsert_raw_entry_with_seal(&hub_rs, &ws, sid, &updated_rep, true)
        .expect("rust updates sealed TS replacement turn via state segment");

    let rs_next = json!({
        "id": "u-rs-next",
        "role": "user",
        "status": "pending",
        "read": false,
        "timestamp": "2026-12-13T00:00:04.000Z",
        "items": [{ "type": "text", "text": "rust followup" }],
    });
    roost_append_raw_entry(&hub_rs, &ws, sid, &rs_next).expect("rust append");

    let exported = export_roost_room_batches_b64(&hub_rs, &ws, &room);
    assert!(exported.len() >= 2);
    for b64 in &exported {
        let raw = STANDARD.decode(b64).expect("decode exported batch_b64");
        assert!(
            raw.starts_with(b"RST1"),
            "exported batch must start with RST1"
        );
    }

    // Reopen persisted TempDir hub and confirm both TS-imported turns and Rust edits survive.
    drop(hub_rs);
    let hub_reopened =
        LoroEngineHub::open_dir(dir.path(), MachineId("m_rs_ts_fixture".to_string()))
            .expect("reopen persisted engine");
    let reread = roost_read_raw_entries(&hub_reopened, &ws, sid).expect("reread persisted");
    assert_eq!(reread.len(), 4);
    assert_eq!(reread[0], expected[0]);
    assert_eq!(reread[1], expected[1]);
    assert_eq!(reread[2]["id"], "u-ts-1");
    assert_eq!(reread[2]["status"], "failed");
    assert_eq!(reread[3]["id"], "u-rs-next");

    let proj = read_room_projection(&hub_reopened, &ws, &room).expect("read projection");
    assert!(proj.visible[2].latest_state.is_some());
    assert!(proj.visible[3].uses_lody_envelope);
}

#[test]
fn legacy_session_history_and_completed_queued_turn_are_retained_without_redispatch() {
    let dir = tempfile::tempdir().expect("tempdir");
    let ws = WorkspaceId("ws-legacy-up".to_string());
    let sid = "sess-legacy-up";
    let queued_turn_id = "u-legacy-completed";

    {
        let hub_old = LoroEngineHub::open_dir(dir.path(), MachineId("m_old_rs".to_string()))
            .expect("open old hub");
        super::super::write_session_meta_entry(&hub_old, &ws, sid, true, &BTreeMap::new())
            .expect("seed session meta");

        // Pre-upgrade Rust wrote Roost history into legacy `session-{sid}` room.
        let legacy_room = legacy_roost_room(sid);
        hub_old
            .ensure_room(&ws, &legacy_room, BTreeMap::new())
            .expect("ensure legacy room");
        let old_seed = hub_old.roost_writer_seed_b64().to_string();

        let old_user = json!({
            "id": queued_turn_id,
            "role": "user",
            "status": "handled",
            "timestamp": "2026-12-13T00:00:00Z",
            "items": [{ "type": "text", "text": "already executed before crash" }],
        });
        let old_asst = json!({
            "id": "a-legacy-1",
            "role": "assistant",
            "userTurnId": queued_turn_id,
            "finished": true,
            "endedAt": 1_765_584_001_000i64,
            "timestamp": "2026-12-13T00:00:01Z",
            "items": [{ "type": "text", "text": "legacy answer" }],
        });
        execute_batch(
            &hub_old,
            &ws,
            &legacy_room,
            &old_seed,
            vec![RoostBatchWrite::Create {
                parents: Vec::new(),
                content_json: json!({ "rawEntry": old_user }).to_string(),
            }],
        )
        .expect("seed old user turn");
        execute_batch(
            &hub_old,
            &ws,
            &legacy_room,
            &old_seed,
            vec![RoostBatchWrite::Create {
                parents: Vec::new(),
                content_json: json!({ "rawEntry": old_asst }).to_string(),
            }],
        )
        .expect("seed old assistant turn");

        // Crash left the already-executed queued draft still sitting in `SessionDoc` `mq`.
        let (doc_room, doc) = super::super::load_session_doc(&hub_old, &ws, sid).expect("load doc");
        let before_vv = doc.oplog_vv();
        let mq = doc.get_movable_list("mq");
        let item = mq.push_container(LoroMap::new()).expect("push mq item");
        item.insert(
            "userTurnId",
            super::super::json_to_loro_value(&json!(queued_turn_id)),
        )
        .expect("set userTurnId");
        item.insert(
            "task",
            super::super::json_to_loro_value(&json!("already executed before crash")),
        )
        .expect("set task");
        super::super::commit_session_doc_delta(&hub_old, &ws, &doc_room, &doc, &before_vv)
            .expect("commit mq item");
    }

    // Reopen with upgraded hub on the same TempDir.
    let hub_new =
        LoroEngineHub::open_dir(dir.path(), MachineId("m_old_rs".to_string())).expect("reopen hub");

    let read_back = roost_read_raw_entries(&hub_new, &ws, sid).expect("read legacy history");
    assert_eq!(read_back.len(), 2);
    assert_eq!(read_back[0]["id"], queued_turn_id);
    assert_eq!(read_back[1]["id"], "a-legacy-1");

    let q_state = roost_find_queued_turn_status(&hub_new, &ws, sid, queued_turn_id)
        .expect("query queued state in legacy room");
    assert!(
        q_state.2 || (q_state.0 && q_state.1.as_deref() == Some("handled")),
        "completed turn in legacy room must be detected"
    );

    // Promoting `mq` must NOT re-promote or append a duplicate turn!
    let promoted = super::super::queue::promote_first_queued_message(
        &hub_new,
        &ws,
        sid,
        true,
        "fallback-dup-id",
        "2026-12-13T00:01:00Z",
        Some(2_000),
    )
    .expect("promote check");
    assert_eq!(promoted, None, "settled legacy queued turn must not replay");

    // Subsequent turns continue in the same room without splitting history or double-writing.
    roost_append_raw_entry(
        &hub_new,
        &ws,
        sid,
        &json!({
            "id": "u-after-upgrade",
            "role": "user",
            "status": "pending",
            "timestamp": "2026-12-13T00:02:00Z",
            "items": [{ "type": "text", "text": "new prompt" }],
        }),
    )
    .expect("append followup after upgrade");

    let unified = roost_read_raw_entries(&hub_new, &ws, sid).expect("unified history");
    assert_eq!(unified.len(), 3);
    assert_eq!(unified[0]["id"], queued_turn_id);
    assert_eq!(unified[1]["id"], "a-legacy-1");
    assert_eq!(unified[2]["id"], "u-after-upgrade");

    let canonical = canonical_roost_room(&ws, sid).expect("canonical room");
    assert!(
        !roost_room_exists(&hub_new, &ws, &canonical).expect("check canonical absent"),
        "legacy session must not double-write or split across canonical room"
    );
}

#[test]
fn rust_multi_writer_state_permission_and_supersession_roundtrip() {
    let hub_a = LoroEngineHub::in_memory(MachineId("m_peer_a".to_string()));
    let hub_b = LoroEngineHub::in_memory(MachineId("m_peer_b".to_string()));
    let ws = WorkspaceId("ws-interop-1".to_string());
    let sid = "sess-interop-1";
    let room = canonical_roost_room(&ws, sid).expect("canonical room");
    assert_eq!(room.id, "ws-interop-1:sh:sess-interop-1");

    hub_a
        .ensure_room(&ws, &room, BTreeMap::new())
        .expect("ensure peer a room");
    let seed_a = hub_a.roost_writer_seed_b64().to_string();
    let owner_a_hex = derive_roost_owner_hex(&seed_a).expect("peer a owner");

    let user_entry = json!({
        "id": "u-a-1",
        "role": "user",
        "status": "pending",
        "read": false,
        "timestamp": "2026-12-13T00:00:00Z",
        "items": [{ "type": "text", "text": "hello from peer A" }],
    });
    let (u_turn_id, _, u_sealed) = create_lody_turn(
        &hub_a,
        &ws,
        &room,
        &seed_a,
        "u-a-1",
        "primary",
        Vec::new(),
        &user_entry,
        true,
    )
    .expect("peer a create sealed user turn");
    assert!(u_sealed);

    let asst_entry = json!({
        "id": "a-a-1",
        "role": "assistant",
        "userTurnId": "u-a-1",
        "timestamp": "2026-12-13T00:00:01Z",
        "finished": false,
        "items": [
            { "type": "text", "text": "Hi " },
            {
                "type": "tool_call",
                "toolCallId": "tc-1",
                "status": "pending",
                "permissionRequest": { "requestId": "perm-1" }
            }
        ],
    });
    let (a_turn_id, _, _) = create_lody_turn(
        &hub_a,
        &ws,
        &room,
        &seed_a,
        "a-a-1",
        "primary",
        Vec::new(),
        &asst_entry,
        false,
    )
    .expect("peer a create unsealed assistant turn");

    let perm_env = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "permission_response",
            "businessId": "perm-1",
            "segmentId": format!("response:{owner_a_hex}"),
        },
        "content": {
            "assistantBusinessId": "a-a-1",
            "outcome": { "outcome": "selected", "optionId": "allow-once" },
        },
        "attachments": [],
    });
    let perm_key = lody_message_binding_key_b64(
        "permission_response",
        "perm-1",
        &format!("response:{owner_a_hex}"),
    );
    execute_batch(
        &hub_a,
        &ws,
        &room,
        &seed_a,
        vec![
            RoostBatchWrite::CreateOnce {
                key_b64: perm_key.clone(),
                parents: Vec::new(),
                content_json: perm_env.to_string(),
            },
            RoostBatchWrite::SealOnce {
                key_b64: perm_key,
                expected_next_seq: 1,
            },
        ],
    )
    .expect("peer a permission response");

    sync_roost_room_via_export_import(&hub_a, &hub_b, &ws, &room);

    let b_entries = roost_read_raw_entries(&hub_b, &ws, sid).expect("peer b read");
    assert_eq!(b_entries.len(), 2);
    assert_eq!(b_entries[0]["id"], "u-a-1");
    assert_eq!(b_entries[0]["status"], "pending");
    assert_eq!(
        b_entries[1]["items"][1]["permissionRequest"]["outcome"],
        json!({ "outcome": "selected", "optionId": "allow-once" })
    );

    let mut updated_user = b_entries[0].clone();
    updated_user["status"] = json!("handled");
    updated_user["read"] = json!(true);
    let u_res = roost_upsert_raw_entry_with_seal(&hub_b, &ws, sid, &updated_user, false)
        .expect("peer b updates sealed foreign user turn via state segment");
    assert_eq!(u_res.roost_turn_id, u_turn_id);

    let mut updated_asst = b_entries[1].clone();
    updated_asst["items"][0]["text"] = json!("Hi there!");
    updated_asst["finished"] = json!(true);
    let a_res = roost_upsert_raw_entry_with_seal(&hub_b, &ws, sid, &updated_asst, true)
        .expect("peer b updates unsealed foreign assistant turn via state segment");
    assert_eq!(a_res.roost_turn_id, a_turn_id);

    let b_user_2 = json!({
        "id": "u-b-2",
        "role": "user",
        "status": "pending",
        "timestamp": "2026-12-13T00:00:02Z",
        "items": [{ "type": "text", "text": "from peer b" }],
    });
    roost_append_raw_entry(&hub_b, &ws, sid, &b_user_2).expect("peer b append");

    sync_roost_room_via_export_import(&hub_b, &hub_a, &ws, &room);
    let a_read = roost_read_raw_entries(&hub_a, &ws, sid).expect("peer a read back");
    assert_eq!(a_read.len(), 3);
    assert_eq!(a_read[0]["status"], "handled");
    assert_eq!(a_read[0]["read"], true);
    assert_eq!(a_read[1]["items"][0]["text"], "Hi there!");
    assert_eq!(a_read[1]["finished"], true);
    assert_eq!(a_read[2]["id"], "u-b-2");

    let proj = read_room_projection(&hub_a, &ws, &room).expect("projection");
    assert!(proj.visible[2].uses_lody_envelope);

    let (u_sealed_hash, a_sealed_hash) = {
        let p_a = &proj.visible[1];
        let (_, _, _) = edit_existing_turn(
            &hub_a,
            &ws,
            &room,
            &seed_a,
            &p_a.roost_turn_id,
            p_a.next_seq,
            Vec::new(),
            true,
        )
        .expect("seal a-a-1");
        let proj2 = read_room_projection(&hub_a, &ws, &room).expect("proj2");
        (
            proj2.visible[0].sealed_hash.clone().expect("u hash"),
            proj2.visible[1].sealed_hash.clone().expect("a hash"),
        )
    };
    let mut targets = vec![
        (u_turn_id.clone(), u_sealed_hash),
        (a_turn_id.clone(), a_sealed_hash),
    ];
    targets.sort_by(|a, b| a.0.cmp(&b.0));
    let sup_parents: Vec<RoostParentRef> = targets
        .iter()
        .map(|(id, hash)| RoostParentRef {
            id: id.clone(),
            hash_hex: hash.clone(),
        })
        .collect();
    let sup_ids: Vec<String> = targets.iter().map(|(id, _)| id.clone()).collect();
    let sup_env = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "supersession",
            "businessId": "op-edit-resend-1",
            "segmentId": "supersession",
        },
        "content": {
            "version": "1",
            "supersedes": sup_ids,
        },
        "attachments": [],
    });
    let sup_key = lody_message_binding_key_b64("supersession", "op-edit-resend-1", "supersession");
    let rep_entry = json!({
        "id": "u-a-1",
        "role": "user",
        "status": "pending",
        "timestamp": "2026-12-13T00:00:03Z",
        "items": [{ "type": "text", "text": "edited resend prompt" }],
    });
    let rep_env = build_lody_message_envelope("u-a-1", "primary:edited1", &rep_entry);
    let rep_key = lody_message_binding_key_b64("message", "u-a-1", "primary:edited1");
    execute_batch(
        &hub_a,
        &ws,
        &room,
        &seed_a,
        vec![
            RoostBatchWrite::CreateOnce {
                key_b64: sup_key.clone(),
                parents: sup_parents,
                content_json: sup_env.to_string(),
            },
            RoostBatchWrite::SealOnce {
                key_b64: sup_key,
                expected_next_seq: 1,
            },
            RoostBatchWrite::CreateOnce {
                key_b64: rep_key.clone(),
                parents: Vec::new(),
                content_json: rep_env.to_string(),
            },
            RoostBatchWrite::SealOnce {
                key_b64: rep_key,
                expected_next_seq: 1,
            },
        ],
    )
    .expect("supersede and append replacement");

    sync_roost_room_via_export_import(&hub_a, &hub_b, &ws, &room);
    let after_sup = roost_read_raw_entries(&hub_b, &ws, sid).expect("read after sup");
    assert_eq!(after_sup.len(), 2);
    assert_eq!(after_sup[0]["id"], "u-b-2");
    assert_eq!(after_sup[1]["id"], "u-a-1");
    assert_eq!(after_sup[1]["items"][0]["text"], "edited resend prompt");
}

#[test]
fn splice_text_and_splice_array_patches_handle_unicode_scalars_and_idempotent_create_once() {
    let primary = json!({
        "id": "t-uni",
        "role": "assistant",
        "timestamp": "2026-12-13T00:00:00Z",
        "items": [{ "type": "text", "text": "a😀c" }],
    });
    let state = json!({
        "format": "lody-message-state",
        "version": 1,
        "primaryTurnId": "01900000000070008000000000000001",
        "patches": [
            {
                "kind": "spliceText",
                "path": [{ "key": "items" }, { "index": 0 }, { "key": "text" }],
                "index": 1,
                "delete": 1,
                "text": "🚀b",
            },
            {
                "kind": "spliceArray",
                "path": [{ "key": "items" }],
                "index": 1,
                "delete": 0,
                "valuesJson": "[{\"type\":\"thought\",\"text\":\"hmm\"}]",
            }
        ]
    });
    let projected = apply_roost_message_state(&primary, "01900000000070008000000000000001", &state)
        .expect("apply unicode spliceText + spliceArray");
    assert_eq!(projected["items"][0]["text"], "a🚀bc");
    assert_eq!(projected["items"][1]["type"], "thought");

    let hub = LoroEngineHub::in_memory(MachineId("m_idemp".to_string()));
    let ws = WorkspaceId("ws-idemp".to_string());
    let sid = "sess-idemp";
    let entry = json!({
        "id": "u-retry",
        "role": "user",
        "status": "pending",
        "timestamp": "2026-12-13T00:00:00Z",
        "items": [{ "type": "text", "text": "once" }],
    });
    roost_append_raw_entry(&hub, &ws, sid, &entry).expect("first append");
    roost_append_raw_entry(&hub, &ws, sid, &entry).expect("idempotent retry append");
    let conflict = roost_append_raw_entry(
        &hub,
        &ws,
        sid,
        &json!({
            "id": "u-retry",
            "role": "user",
            "status": "pending",
            "timestamp": "2026-12-13T00:00:00Z",
            "items": [{ "type": "text", "text": "tampered" }],
        }),
    )
    .expect_err("conflicting content on same id must fail Conflict");
    assert_eq!(conflict.kind, PortErrorKind::Conflict);
    assert_eq!(
        roost_read_raw_entries(&hub, &ws, sid).expect("read").len(),
        1
    );
}
