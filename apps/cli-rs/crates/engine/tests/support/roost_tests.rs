use super::*;
use lody_ports::MachineId;
use std::path::Path;

fn export_roost_room_batches_b64(
    src: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &RoomKey,
) -> Vec<String> {
    let mut before: Option<String> = None;
    let mut turn_cursors: Vec<(String, usize)> = Vec::new();
    loop {
        let RpcResult::DocSnapshot { value, .. } = src
            .engine()
            .execute(ClientRequest::RoostRead {
                namespace: ws.0.clone(),
                room: room.clone(),
                query: RoostQuery::Headers {
                    before: before.clone(),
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
        if headers.is_empty() {
            break;
        }
        let mut last_id: Option<String> = None;
        for item in headers {
            let tid = item
                .pointer("/header/turn_id")
                .and_then(Value::as_str)
                .expect("turn_id")
                .to_string();
            let next_seq = item
                .pointer("/header/next_seq")
                .and_then(Value::as_str)
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(1);
            last_id = Some(tid.clone());
            turn_cursors.push((tid, next_seq));
        }
        if headers.len() < 256 {
            break;
        }
        match last_id {
            Some(next_before) if before.as_deref() != Some(next_before.as_str()) => {
                before = Some(next_before);
            }
            _ => break,
        }
    }
    turn_cursors.reverse();
    let mut updates_b64 = Vec::with_capacity(turn_cursors.len());
    for (tid, next_seq) in turn_cursors {
        let RpcResult::DocSnapshot { value: exp, .. } = src
            .engine()
            .execute(ClientRequest::RoostRead {
                namespace: ws.0.clone(),
                room: room.clone(),
                query: RoostQuery::ExportUpdates {
                    turn_id: tid,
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

/// The expected value comes from Node's `crypto`: the Ed25519 public key of
/// `sha256("lody/roost-writer-seed/v1\0machine-1")`, which wire v1 daemons wrote as owner.
#[test]
fn daemon_roost_owner_stays_the_wire_v1_public_key() {
    let hub = LoroEngineHub::in_memory(MachineId("machine-1".to_string()));
    assert_eq!(
        roost_owner_hex(hub.roost_owner_b64()).expect("owner hex"),
        "90fe79b7e08ab1772af2a81183bb0bf83f1abb04ee36c0ad3fff0d4f327c58df"
    );
}

#[test]
#[ignore = "requires TS-generated fixture; run node apps/cli-rs/crates/engine/tests/fixtures/ts_3878436b5_roost_interop.mjs --roundtrip"]
fn ts_3878436b5_real_fixture_projects_identically_in_rust() {
    let fixture_path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../target/roost-interop/ts_3878436b5_roost_interop.json");
    let raw = std::fs::read_to_string(&fixture_path).unwrap_or_else(|err| {
        panic!(
            "missing TS fixture at {}: {err}. Generate it first via ts_3878436b5_roost_interop.mjs --generate",
            fixture_path.display()
        )
    });
    let fixture: Value = serde_json::from_str(&raw).expect("parse TS fixture JSON");
    let sessions = fixture["sessions"]
        .as_array()
        .expect("fixture sessions array");
    assert!(
        !sessions.is_empty(),
        "TS fixture must include at least one synthetic session"
    );

    let dir = tempfile::tempdir().expect("tempdir");
    let hub_rs = LoroEngineHub::open_dir(dir.path(), MachineId("m_rs_ts_fixture".to_string()))
        .expect("open rust engine");

    for session in sessions {
        let label = session["label"].as_str().unwrap_or("unknown");
        let ws = WorkspaceId(
            session["workspaceId"]
                .as_str()
                .expect("workspaceId")
                .to_string(),
        );
        let sid = session["sessionId"].as_str().expect("sessionId");
        let expected_stream_id = session["streamId"].as_str().expect("streamId");
        let room = canonical_roost_room(&ws, sid).expect("canonical room");
        assert_eq!(room.id, expected_stream_id, "streamId mismatch for {label}");

        let batches_b64: Vec<String> = session["batches_b64"]
            .as_array()
            .expect("batches_b64 array")
            .iter()
            .map(|v| v.as_str().expect("batch b64 str").to_string())
            .collect();
        assert!(
            !batches_b64.is_empty(),
            "session {label} must contain raw TS frames"
        );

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
                .unwrap_or_else(|err| panic!("import TS frames for {label}: {err:?}")),
        );

        let actual = roost_read_raw_entries(&hub_rs, &ws, sid)
            .unwrap_or_else(|err| panic!("rust read entries for {label}: {err:?}"));
        let expected = session["expectedVisible"]
            .as_array()
            .expect("expectedVisible array")
            .clone();
        assert_eq!(
            actual, expected,
            "Rust projected entries diverged from TS read-back for {label}"
        );
    }

    // Export Rust-authored state update + new turn for TS `--verify-rust` decode verification.
    let first = &sessions[0];
    let ws = WorkspaceId(first["workspaceId"].as_str().expect("ws").to_string());
    let sid = first["sessionId"].as_str().expect("sid");
    let room = canonical_roost_room(&ws, sid).expect("canonical room");

    let mut entries = roost_read_raw_entries(&hub_rs, &ws, sid).expect("read imported TS entries");
    let initial_count = entries.len();
    let first_user_idx = entries
        .iter()
        .position(|e| e.get("role").and_then(Value::as_str) == Some("user"))
        .expect("imported TS history must contain at least one user turn");
    let first_user_id = entries[first_user_idx]["id"]
        .as_str()
        .expect("first TS user turn id")
        .to_string();
    entries[first_user_idx]["status"] = json!("handled");
    entries[first_user_idx]["read"] = json!(true);
    roost_upsert_raw_entry_with_seal(&hub_rs, &ws, sid, &entries[first_user_idx], true)
        .expect("rust updates sealed TS user turn via state segment");

    let rs_user = json!({
        "id": "u-rs-written-1",
        "role": "user",
        "userId": "user-rs-peer",
        "status": "pending",
        "read": false,
        "timestamp": "2026-12-13T00:10:00.000Z",
        "items": [{ "type": "text", "text": "authored by Rust" }],
        "fileDiff": [],
    });
    roost_append_raw_entry_with_seal(&hub_rs, &ws, sid, &rs_user, true)
        .expect("rust append sealed user turn");

    let mut rs_asst = json!({
        "id": "a-rs-written-1",
        "role": "assistant",
        "userTurnId": "u-rs-written-1",
        "timestamp": "2026-12-13T00:10:01.000Z",
        "finished": false,
        "items": [{ "type": "text", "text": "streaming " }],
        "fileDiff": [],
    });
    roost_append_raw_entry(&hub_rs, &ws, sid, &rs_asst).expect("rust append unsealed assistant");
    rs_asst["items"][0]["text"] = json!("streaming done");
    rs_asst["finished"] = json!(true);
    roost_upsert_raw_entry_with_seal(&hub_rs, &ws, sid, &rs_asst, true)
        .expect("rust edit and seal assistant turn");

    let expected_visible =
        roost_read_raw_entries(&hub_rs, &ws, sid).expect("read expected visible");
    assert_eq!(
        expected_visible.len(),
        initial_count + 2,
        "Rust writes must append exactly two visible turns"
    );
    let projected_first_user = expected_visible
        .iter()
        .find(|e| e.get("id").and_then(Value::as_str) == Some(first_user_id.as_str()))
        .expect("first TS user turn must remain in expectedVisible");
    assert_eq!(projected_first_user["status"], json!("handled"));
    assert_eq!(projected_first_user["read"], json!(true));

    let projected_rs_user = expected_visible
        .iter()
        .find(|e| e.get("id").and_then(Value::as_str) == Some("u-rs-written-1"))
        .expect("u-rs-written-1 must be present in expectedVisible");
    assert_eq!(projected_rs_user["role"], json!("user"));
    assert_eq!(
        projected_rs_user["items"][0]["text"],
        json!("authored by Rust")
    );

    let projected_rs_asst = expected_visible
        .iter()
        .find(|e| e.get("id").and_then(Value::as_str) == Some("a-rs-written-1"))
        .expect("a-rs-written-1 must be present in expectedVisible");
    assert_eq!(projected_rs_asst["role"], json!("assistant"));
    assert_eq!(projected_rs_asst["userTurnId"], json!("u-rs-written-1"));
    assert_eq!(projected_rs_asst["finished"], json!(true));
    assert_eq!(
        projected_rs_asst["items"][0]["text"],
        json!("streaming done")
    );

    let projection = read_room_projection(&hub_rs, &ws, &room).expect("read projection seals");
    let rs_user_proj = projection
        .visible
        .iter()
        .find(|p| entry_business_id(&p.entry) == Some("u-rs-written-1"))
        .expect("u-rs-written-1 projection");
    assert!(rs_user_proj.sealed, "u-rs-written-1 must be sealed");
    let rs_asst_proj = projection
        .visible
        .iter()
        .find(|p| entry_business_id(&p.entry) == Some("a-rs-written-1"))
        .expect("a-rs-written-1 projection");
    assert!(rs_asst_proj.sealed, "a-rs-written-1 must be sealed");

    let exported_batches_b64 = export_roost_room_batches_b64(&hub_rs, &ws, &room);
    for b64 in &exported_batches_b64 {
        let raw_bytes = STANDARD.decode(b64).expect("decode exported batch");
        assert!(
            raw_bytes.starts_with(b"RST1"),
            "exported batch must use RST1 framing"
        );
    }

    let out_path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../target/roost-interop/rust_to_ts_roost_batches.json");
    if let Some(parent) = out_path.parent() {
        std::fs::create_dir_all(parent).expect("create target/roost-interop dir");
    }
    let payload = json!({
        "workspaceId": ws.0,
        "sessionId": sid,
        "streamId": room.id,
        "firstUserId": first_user_id,
        "batches_b64": exported_batches_b64,
        "expectedVisible": expected_visible,
    });
    std::fs::write(
        &out_path,
        serde_json::to_string_pretty(&payload).expect("serialize rust_to_ts payload"),
    )
    .expect("write rust_to_ts_roost_batches.json");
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
    let owner_b64_a = hub_a.roost_owner_b64().to_string();
    let owner_a_hex = roost_owner_hex(&owner_b64_a).expect("peer a owner");

    let user_entry = json!({
        "id": "u-a-1",
        "role": "user",
        "status": "pending",
        "read": false,
        "timestamp": "2026-12-13T00:00:00Z",
        "items": [{ "type": "text", "text": "hello from peer A" }],
    });
    let writer_a = RoostRoomWriter {
        hub: &hub_a,
        workspace_id: &ws,
        room: &room,
        owner_b64: &owner_b64_a,
    };
    let (u_turn_id, _, u_sealed) =
        create_lody_turn(writer_a, "u-a-1", "primary", Vec::new(), &user_entry, true)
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
    let (a_turn_id, _, _) =
        create_lody_turn(writer_a, "a-a-1", "primary", Vec::new(), &asst_entry, false)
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
        &owner_b64_a,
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
        let (_, sealed) =
            edit_existing_turn(writer_a, &p_a.roost_turn_id, p_a.next_seq, Vec::new(), true)
                .expect("seal a-a-1");
        assert!(sealed);
        let proj2 = read_room_projection(&hub_a, &ws, &room).expect("proj2");
        (
            proj2.visible[0].sealed_hash.clone().expect("u hash"),
            proj2.visible[1].sealed_hash.clone().expect("a hash"),
        )
    };
    let mut targets = [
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
        &owner_b64_a,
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

#[test]
fn sqlite_index_stays_consistent_across_restart_concurrent_writers_and_import_sync() {
    let dir_a = tempfile::tempdir().expect("tempdir a");
    let ws = WorkspaceId("ws-idx-sync".to_string());
    let sid = "sess-idx-sync";
    let room = canonical_roost_room(&ws, sid).expect("canonical room");

    let u1 = json!({
        "id": "u-idx-1",
        "role": "user",
        "status": "pending",
        "timestamp": "2026-12-13T00:00:00Z",
        "items": [{ "type": "text", "text": "one" }],
    });
    let u2 = json!({
        "id": "u-idx-2",
        "role": "user",
        "status": "pending",
        "timestamp": "2026-12-13T00:00:01Z",
        "items": [{ "type": "text", "text": "two" }],
    });

    {
        let hub_a1 = LoroEngineHub::open_dir(dir_a.path(), MachineId("m_idx_a".to_string()))
            .expect("open hub_a1");
        roost_append_raw_entry_with_seal(&hub_a1, &ws, sid, &u1, true).expect("append u1");
        roost_append_raw_entry_with_seal(&hub_a1, &ws, sid, &u2, true).expect("append u2");
    }

    // Reopen fresh hub from disk to simulate restart without any in-memory cache.
    let hub_a2 =
        LoroEngineHub::open_dir(dir_a.path(), MachineId("m_idx_a".to_string())).expect("reopen a2");
    roost_append_raw_entry_with_seal(&hub_a2, &ws, sid, &u1, true)
        .expect("idempotent retry across restart");
    let mut u1_tampered = u1.clone();
    u1_tampered["items"][0]["text"] = json!("tampered");
    assert_eq!(
        roost_append_raw_entry(&hub_a2, &ws, sid, &u1_tampered)
            .expect_err("conflict after restart must be detected")
            .kind,
        PortErrorKind::Conflict
    );

    // Concurrent peer B syncs via ImportRoomState, writes a remote state patch + new turn.
    let hub_b = LoroEngineHub::in_memory(MachineId("m_idx_b".to_string()));
    sync_roost_room_via_export_import(&hub_a2, &hub_b, &ws, &room);
    let mut u2_remote_edit = u2.clone();
    u2_remote_edit["status"] = json!("handled");
    u2_remote_edit["items"][0]["text"] = json!("two-patched-by-b");
    roost_upsert_raw_entry_with_seal(&hub_b, &ws, sid, &u2_remote_edit, true)
        .expect("peer b remote state patch");
    let u3 = json!({
        "id": "u-idx-3",
        "role": "user",
        "status": "pending",
        "timestamp": "2026-12-13T00:00:02Z",
        "items": [{ "type": "text", "text": "three-from-b" }],
    });
    roost_append_raw_entry_with_seal(&hub_b, &ws, sid, &u3, true).expect("peer b u3");

    sync_roost_room_via_export_import(&hub_b, &hub_a2, &ws, &room);

    // Hub A2 must catch up remote ImportRoomState incrementally before checking Conflict/Idempotency.
    roost_append_raw_entry_with_seal(&hub_a2, &ws, sid, &u3, true)
        .expect("idempotent retry for remotely synced u3");
    roost_append_raw_entry_with_seal(&hub_a2, &ws, sid, &u2_remote_edit, true)
        .expect("idempotent retry matches state-patched u2");
    assert_eq!(
        roost_append_raw_entry(&hub_a2, &ws, sid, &u2)
            .expect_err("stale pre-patch u2 must now conflict")
            .kind,
        PortErrorKind::Conflict
    );

    let final_entries = roost_read_raw_entries(&hub_a2, &ws, sid).expect("final read");
    assert_eq!(final_entries.len(), 3);
    assert_eq!(final_entries[1]["items"][0]["text"], "two-patched-by-b");
    assert_eq!(final_entries[1]["status"], "handled");
    assert_eq!(final_entries[2]["id"], "u-idx-3");
}

#[test]
fn interleaved_import_between_no_id_create_and_seal_is_not_skipped_by_fast_path() {
    let hub_local = LoroEngineHub::in_memory(MachineId("m_interleave_local".to_string()));
    let hub_remote = LoroEngineHub::in_memory(MachineId("m_interleave_remote".to_string()));
    let ws = WorkspaceId("ws-interleave".to_string());
    let sid = "sess-interleave";
    let room = canonical_roost_room(&ws, sid).expect("canonical room");

    let u_ext = json!({
        "id": "u-interleaved-ext",
        "role": "user",
        "status": "pending",
        "timestamp": "2026-12-13T00:00:00Z",
        "items": [{ "type": "text", "text": "external import" }],
    });
    roost_append_raw_entry_with_seal(&hub_remote, &ws, sid, &u_ext, true)
        .expect("remote append u_ext");

    hub_local
        .ensure_room(&ws, &room, BTreeMap::new())
        .expect("ensure local room");
    let roost_index::IndexCatchupOutcome::Ready {
        meta,
        expected_meta_bytes,
    } = roost_index::ensure_roost_index_caught_up(&hub_local, &ws, &room).expect("initial catchup")
    else {
        panic!("expected Ready index state");
    };

    let no_id_entry = json!({
        "role": "system",
        "timestamp": "2026-12-13T00:00:01Z",
        "items": [{ "type": "text", "text": "local no-id system turn" }],
    });
    let empty_segs = HashSet::new();
    roost_index::append_indexed_entry_with_interleave(
        &hub_local,
        &ws,
        &room,
        roost_index::IndexedAppendState {
            meta: &meta,
            expected_meta_bytes: &expected_meta_bytes,
            existing_opt: None,
            used_segments: &empty_segs,
        },
        &no_id_entry,
        true,
        &mut || {
            sync_roost_room_via_export_import(&hub_remote, &hub_local, &ws, &room);
            Ok(())
        },
    )
    .expect("append no-id sealed with interleaved external import");

    assert!(matches!(
        roost_index::ensure_roost_index_caught_up(&hub_local, &ws, &room)
            .expect("catchup after interleave"),
        roost_index::IndexCatchupOutcome::Ready { .. }
    ));
    let (indexed_ext, _) =
        roost_index::lookup_projected_by_business(&hub_local, &ws, &room, "u-interleaved-ext")
            .expect("lookup interleaved turn via index");
    let projection = read_room_projection(&hub_local, &ws, &room).expect("full projection");
    let proj_ext = projection
        .visible
        .iter()
        .find(|p| entry_business_id(&p.entry) == Some("u-interleaved-ext"))
        .expect("interleaved turn present in full projection");
    assert_eq!(
        indexed_ext.as_ref().map(|e| (&e.roost_turn_id, &e.entry)),
        Some((&proj_ext.roost_turn_id, &proj_ext.entry))
    );

    roost_append_raw_entry(&hub_local, &ws, sid, &u_ext)
        .expect("re-appending u_ext must deduplicate cleanly");
    let mut u_ext_tampered = u_ext.clone();
    u_ext_tampered["items"][0]["text"] = json!("tampered");
    assert_eq!(
        roost_append_raw_entry(&hub_local, &ws, sid, &u_ext_tampered)
            .expect_err("re-appending tampered u_ext must fail Conflict")
            .kind,
        PortErrorKind::Conflict
    );
    let final_visible = roost_read_raw_entries(&hub_local, &ws, sid).expect("read entries");
    let final_projection = read_room_projection(&hub_local, &ws, &room).expect("final projection");
    let expected_visible: Vec<Value> = final_projection
        .visible
        .iter()
        .map(|p| p.entry.clone())
        .collect();
    assert_eq!(final_visible.len(), 2);
    assert_eq!(final_visible, expected_visible);
    assert!(final_visible.contains(&no_id_entry));
    assert!(final_visible.contains(&u_ext));
}

fn collect_room_sealed_primaries(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &RoomKey,
) -> Vec<(String, String)> {
    let mut before: Option<String> = None;
    let mut out = Vec::new();
    loop {
        let val = roost_read_query(
            hub,
            ws,
            room,
            RoostQuery::Headers {
                before: before.clone(),
                after: None,
                limit: 256,
            },
        )
        .expect("query headers")
        .expect("headers snapshot");
        let headers = val["headers"].as_array().expect("headers array");
        if headers.is_empty() {
            break;
        }
        let mut last_id = None;
        for item in headers {
            let hdr = item.get("header").unwrap_or(item);
            let tid = hdr["turn_id"].as_str().expect("turn_id").to_string();
            last_id = Some(tid.clone());
            if let Some(hash) = hdr["sealed_hash"].as_str() {
                out.push((tid, hash.to_string()));
            }
        }
        if headers.len() < 256 {
            break;
        }
        before = last_id;
    }
    out.reverse();
    out
}

#[test]
fn oversized_index_catchup_shrinks_pages_atomically_and_falls_back_on_single_event_overflow() {
    // Part A: A single catchup page generating >1001 changes across multiple events
    // shrinks page_limit cleanly and commits each shrunk page via a single atomic CAS.
    let hub_src = LoroEngineHub::in_memory(MachineId("m_shrink_src".to_string()));
    let hub_dst = LoroEngineHub::in_memory(MachineId("m_shrink_dst".to_string()));
    let ws = WorkspaceId("ws-oversize-shrink".to_string());
    let sid = "sess-oversize-shrink";
    let room = canonical_roost_room(&ws, sid).expect("canonical room");
    hub_src
        .ensure_room(&ws, &room, BTreeMap::new())
        .expect("ensure src room");
    let owner_b64 = hub_src.roost_owner_b64().to_string();

    let mut primary_writes = Vec::with_capacity(550 * 2);
    for i in 0..550usize {
        let biz = format!("u-batch-{i:04}");
        let entry = json!({
            "id": biz,
            "role": "user",
            "status": "pending",
            "timestamp": "2026-12-13T00:00:00Z",
            "items": [{ "type": "text", "text": format!("msg {i}") }],
        });
        let env = build_lody_message_envelope(&biz, "primary", &entry);
        let key_b64 = lody_message_binding_key_b64("message", &biz, "primary");
        primary_writes.push(RoostBatchWrite::CreateOnce {
            key_b64: key_b64.clone(),
            parents: Vec::new(),
            content_json: env.to_string(),
        });
        primary_writes.push(RoostBatchWrite::SealOnce {
            key_b64,
            expected_next_seq: 1,
        });
    }
    execute_batch(&hub_src, &ws, &room, &owner_b64, primary_writes).expect("seed 550 primaries");

    let sealed_primaries = collect_room_sealed_primaries(&hub_src, &ws, &room);
    assert_eq!(sealed_primaries.len(), 550);

    let mut sup_writes = Vec::with_capacity(40 * 2);
    for chunk_idx in 0..40usize {
        let slice = &sealed_primaries[chunk_idx * 13..(chunk_idx + 1) * 13];
        let sup_ids: Vec<String> = slice.iter().map(|(id, _)| id.clone()).collect();
        let sup_parents: Vec<RoostParentRef> = slice
            .iter()
            .map(|(id, hash)| RoostParentRef {
                id: id.clone(),
                hash_hex: hash.clone(),
            })
            .collect();
        let sup_biz = format!("op-sup-{chunk_idx:02}");
        let sup_env = json!({
            "lodyHistory": {
                "version": "1",
                "kind": "supersession",
                "businessId": sup_biz,
                "segmentId": "supersession",
            },
            "content": { "version": "1", "supersedes": sup_ids },
            "attachments": [],
        });
        let sup_key = lody_message_binding_key_b64("supersession", &sup_biz, "supersession");
        sup_writes.push(RoostBatchWrite::CreateOnce {
            key_b64: sup_key.clone(),
            parents: sup_parents,
            content_json: sup_env.to_string(),
        });
        sup_writes.push(RoostBatchWrite::SealOnce {
            key_b64: sup_key,
            expected_next_seq: 1,
        });
    }
    execute_batch(&hub_src, &ws, &room, &owner_b64, sup_writes).expect("seed 40 supersessions");

    sync_roost_room_via_export_import(&hub_src, &hub_dst, &ws, &room);
    assert!(matches!(
        roost_index::ensure_roost_index_caught_up(&hub_dst, &ws, &room)
            .expect("atomic shrunk index catchup"),
        roost_index::IndexCatchupOutcome::Ready { .. }
    ));

    let u_survivor = json!({
        "id": "u-survivor",
        "role": "user",
        "status": "pending",
        "timestamp": "2026-12-13T00:01:00Z",
        "items": [{ "type": "text", "text": "after shrunk catchup" }],
    });
    roost_append_raw_entry_with_seal(&hub_dst, &ws, sid, &u_survivor, true)
        .expect("append survivor");
    let visible = roost_read_raw_entries(&hub_dst, &ws, sid).expect("read visible");
    let part_a_projection = read_room_projection(&hub_dst, &ws, &room).expect("part a projection");
    let part_a_expected: Vec<Value> = part_a_projection
        .visible
        .iter()
        .map(|p| p.entry.clone())
        .collect();
    assert_eq!(visible.len(), 31, "550 - 520 superseded + 1 survivor");
    assert_eq!(visible, part_a_expected);

    // Surviving turn must conflict on content mismatch; superseded turn ID may be appended anew.
    assert_eq!(
        roost_append_raw_entry(
            &hub_dst,
            &ws,
            sid,
            &json!({
                "id": "u-batch-0549",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-12-13T00:00:00Z",
                "items": [{ "type": "text", "text": "conflicting change" }],
            }),
        )
        .expect_err("surviving primary must reject conflicting duplicate")
        .kind,
        PortErrorKind::Conflict
    );
    roost_append_raw_entry(
        &hub_dst,
        &ws,
        sid,
        &json!({
            "id": "u-batch-0000",
            "role": "user",
            "status": "pending",
            "timestamp": "2026-12-13T00:02:00Z",
            "items": [{ "type": "text", "text": "reused after supersession" }],
        }),
    )
    .expect("superseded turn ID must not block re-append");

    // Part B: A single Supersession event touching >1001 index entries cleanly falls back
    // to full projection without truncation, partial index writes, or errors.
    let hub_big_src = LoroEngineHub::in_memory(MachineId("m_big_src".to_string()));
    let hub_big_dst = LoroEngineHub::in_memory(MachineId("m_big_dst".to_string()));
    let big_ws = WorkspaceId("ws-oversize-single".to_string());
    let big_sid = "sess-oversize-single";
    let big_room = canonical_roost_room(&big_ws, big_sid).expect("canonical big room");
    hub_big_src
        .ensure_room(&big_ws, &big_room, BTreeMap::new())
        .expect("ensure big src room");
    let big_owner_b64 = hub_big_src.roost_owner_b64().to_string();

    let mut big_primaries = Vec::with_capacity(520 * 2);
    for i in 0..520usize {
        let biz = format!("u-big-{i:04}");
        let entry = json!({
            "id": biz,
            "role": "user",
            "status": "pending",
            "timestamp": "2026-12-13T00:00:00Z",
            "items": [{ "type": "text", "text": format!("big {i}") }],
        });
        let env = build_lody_message_envelope(&biz, "primary", &entry);
        let key_b64 = lody_message_binding_key_b64("message", &biz, "primary");
        big_primaries.push(RoostBatchWrite::CreateOnce {
            key_b64: key_b64.clone(),
            parents: Vec::new(),
            content_json: env.to_string(),
        });
        big_primaries.push(RoostBatchWrite::SealOnce {
            key_b64,
            expected_next_seq: 1,
        });
    }
    execute_batch(
        &hub_big_src,
        &big_ws,
        &big_room,
        &big_owner_b64,
        big_primaries,
    )
    .expect("seed 520 big primaries");
    let big_sealed = collect_room_sealed_primaries(&hub_big_src, &big_ws, &big_room);
    assert_eq!(big_sealed.len(), 520);

    let giant_sup_ids: Vec<String> = big_sealed.iter().map(|(id, _)| id.clone()).collect();
    let giant_parents: Vec<RoostParentRef> = big_sealed
        .iter()
        .map(|(id, hash)| RoostParentRef {
            id: id.clone(),
            hash_hex: hash.clone(),
        })
        .collect();
    let giant_sup_env = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "supersession",
            "businessId": "op-giant-sup",
            "segmentId": "supersession",
        },
        "content": { "version": "1", "supersedes": giant_sup_ids },
        "attachments": [],
    });
    let giant_key = lody_message_binding_key_b64("supersession", "op-giant-sup", "supersession");
    execute_batch(
        &hub_big_src,
        &big_ws,
        &big_room,
        &big_owner_b64,
        vec![
            RoostBatchWrite::CreateOnce {
                key_b64: giant_key.clone(),
                parents: giant_parents,
                content_json: giant_sup_env.to_string(),
            },
            RoostBatchWrite::SealOnce {
                key_b64: giant_key,
                expected_next_seq: 1,
            },
        ],
    )
    .expect("seed giant single supersession");

    sync_roost_room_via_export_import(&hub_big_src, &hub_big_dst, &big_ws, &big_room);
    assert!(matches!(
        roost_index::ensure_roost_index_caught_up(&hub_big_dst, &big_ws, &big_room)
            .expect("catchup signals fallback cleanly"),
        roost_index::IndexCatchupOutcome::UseFullProjection
    ));

    let after_giant = json!({
        "id": "u-after-giant",
        "role": "user",
        "status": "pending",
        "timestamp": "2026-12-13T00:05:00Z",
        "items": [{ "type": "text", "text": "visible after giant sup" }],
    });
    roost_append_raw_entry_with_seal(&hub_big_dst, &big_ws, big_sid, &after_giant, true)
        .expect("append succeeds via full projection fallback");
    let mut after_giant_patched = after_giant.clone();
    after_giant_patched["status"] = json!("handled");
    roost_upsert_raw_entry_with_seal(&hub_big_dst, &big_ws, big_sid, &after_giant_patched, true)
        .expect("upsert succeeds via full projection fallback");
    let big_visible = roost_read_raw_entries(&hub_big_dst, &big_ws, big_sid).expect("read big");
    let big_projection =
        read_room_projection(&hub_big_dst, &big_ws, &big_room).expect("big full projection");
    let big_expected: Vec<Value> = big_projection
        .visible
        .iter()
        .map(|p| p.entry.clone())
        .collect();
    assert_eq!(big_visible.len(), 1);
    assert_eq!(big_visible[0]["id"], "u-after-giant");
    assert_eq!(big_visible[0]["status"], "handled");
    assert_eq!(big_visible, big_expected);
}

#[test]
fn envelope_primary_without_content_id_projects_business_id_across_state_permissions_and_writeback()
{
    let hub_a = LoroEngineHub::in_memory(MachineId("m_env_a".to_string()));
    let hub_b = LoroEngineHub::in_memory(MachineId("m_env_b".to_string()));
    let ws = WorkspaceId("ws-env-id".to_string());
    let sid = "sess-env-id";
    let room = canonical_roost_room(&ws, sid).expect("canonical room");

    hub_a
        .ensure_room(&ws, &room, BTreeMap::new())
        .expect("ensure room a");
    let owner_b64_a = hub_a.roost_owner_b64().to_string();
    let owner_a_hex = roost_owner_hex(&owner_b64_a).expect("owner a hex");
    let writer_a = RoostRoomWriter {
        hub: &hub_a,
        workspace_id: &ws,
        room: &room,
        owner_b64: &owner_b64_a,
    };

    // Native/TS primaries omit `id` in envelope content and store it on `lodyHistory.businessId`.
    let u_raw = json!({
        "role": "user",
        "status": "pending",
        "timestamp": "2026-12-13T00:00:00Z",
        "items": [{ "type": "text", "text": "hello envelope" }],
    });
    let (u_turn_id, _, u_sealed) =
        create_lody_turn(writer_a, "u-env-1", "primary", Vec::new(), &u_raw, true)
            .expect("create sealed user primary");
    assert!(u_sealed);
    assert_ne!(u_turn_id, "u-env-1");

    assert_eq!(
        roost_find_queued_turn_status(&hub_a, &ws, sid, "u-env-1").expect("queued status"),
        (true, Some("pending".to_string()), false)
    );
    assert_eq!(
        roost_find_queued_turn_status(&hub_a, &ws, sid, &u_turn_id)
            .expect("physical turn id must not match business id"),
        (false, None, false)
    );

    let a_raw = json!({
        "role": "assistant",
        "userTurnId": "u-env-1",
        "timestamp": "2026-12-13T00:00:01Z",
        "finished": false,
        "items": [
            { "type": "text", "text": "partial " },
            {
                "type": "tool_call",
                "toolCallId": "tc-env-1",
                "status": "pending",
                "permissionRequest": { "requestId": "perm-env-1" },
            }
        ],
    });
    let (a_turn_id, _, a_sealed) =
        create_lody_turn(writer_a, "a-env-1", "primary", Vec::new(), &a_raw, true)
            .expect("create sealed assistant primary");
    assert!(a_sealed);
    assert_ne!(a_turn_id, "a-env-1");

    let perm_env = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "permission_response",
            "businessId": "perm-env-1",
            "segmentId": format!("response:{owner_a_hex}"),
        },
        "content": {
            "assistantBusinessId": "a-env-1",
            "outcome": { "outcome": "selected", "optionId": "allow-once" },
        },
        "attachments": [],
    });
    let perm_key = lody_message_binding_key_b64(
        "permission_response",
        "perm-env-1",
        &format!("response:{owner_a_hex}"),
    );
    execute_batch(
        &hub_a,
        &ws,
        &room,
        &owner_b64_a,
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
    .expect("create sealed permission response");

    // Incremental `lody-message-state` omitting `id` must NOT take effect (no false `finished` or permission overlay).
    let no_id_delta = json!({
        "format": "lody-message-state",
        "version": 1,
        "primaryTurnId": a_turn_id,
        "patches": [
            {
                "kind": "set",
                "path": [{ "key": "items" }, { "index": 0 }, { "key": "text" }],
                "contentJson": json!("no-id delta").to_string(),
            },
            {
                "kind": "set",
                "path": [{ "key": "finished" }],
                "contentJson": "true",
            }
        ],
    });
    let (_, _, s0_sealed) = create_lody_turn(
        writer_a,
        "a-env-1",
        &format!("state:{a_turn_id}:{owner_a_hex}:s0-no-id"),
        Vec::new(),
        &no_id_delta,
        true,
    )
    .expect("create no-id delta state");
    assert!(s0_sealed);

    sync_roost_room_via_export_import(&hub_a, &hub_b, &ws, &room);
    let b_before_valid_id =
        roost_read_raw_entries(&hub_b, &ws, sid).expect("peer b before valid id state");
    assert_eq!(b_before_valid_id.len(), 2);
    assert_eq!(b_before_valid_id[1]["id"], "a-env-1");
    assert_eq!(b_before_valid_id[1]["finished"], false);
    assert_eq!(b_before_valid_id[1]["items"][0]["text"], "partial ");
    assert!(
        b_before_valid_id[1]["items"][1]["permissionRequest"]
            .get("outcome")
            .is_none(),
        "raw primary without id must skip permission overlay before final normalize (matching TS a-native-1)"
    );
    assert_eq!(
        roost_find_queued_turn_status(&hub_b, &ws, sid, "u-env-1")
            .expect("queued status must stay pending when no-id state is rejected"),
        (true, Some("pending".to_string()), false)
    );

    let valid_delta = json!({
        "format": "lody-message-state",
        "version": 1,
        "primaryTurnId": a_turn_id,
        "patches": [
            {
                "kind": "set",
                "path": [{ "key": "id" }],
                "contentJson": "\"a-env-1\"",
            },
            {
                "kind": "set",
                "path": [{ "key": "items" }, { "index": 0 }, { "key": "text" }],
                "contentJson": json!("partial delta").to_string(),
            },
            {
                "kind": "set",
                "path": [{ "key": "finished" }],
                "contentJson": "true",
            }
        ],
    });
    let (_, _, s1_sealed) = create_lody_turn(
        writer_a,
        "a-env-1",
        &format!("state:{a_turn_id}:{owner_a_hex}:s1"),
        Vec::new(),
        &valid_delta,
        true,
    )
    .expect("create partial delta state");
    assert!(s1_sealed);

    for (suffix, bad_id) in [("s2-bad", "wrong-id"), ("s3-pad", " a-env-1 ")] {
        let tampered_delta = json!({
            "format": "lody-message-state",
            "version": 1,
            "primaryTurnId": a_turn_id,
            "patches": [
                {
                    "kind": "set",
                    "path": [{ "key": "id" }],
                    "contentJson": json!(bad_id).to_string(),
                }
            ],
        });
        let (_, _, bad_sealed) = create_lody_turn(
            writer_a,
            "a-env-1",
            &format!("state:{a_turn_id}:{owner_a_hex}:{suffix}"),
            Vec::new(),
            &tampered_delta,
            true,
        )
        .expect("create tampered state");
        assert!(bad_sealed);
    }

    sync_roost_room_via_export_import(&hub_a, &hub_b, &ws, &room);

    let b_entries = roost_read_raw_entries(&hub_b, &ws, sid).expect("peer b full projection");
    assert_eq!(b_entries.len(), 2);
    assert_eq!(b_entries[0]["id"], "u-env-1");
    assert_eq!(b_entries[1]["id"], "a-env-1");
    assert_eq!(b_entries[1]["finished"], true);
    assert_eq!(b_entries[1]["items"][0]["text"], "partial delta");
    assert_eq!(
        b_entries[1]["items"][1]["permissionRequest"]["outcome"],
        json!({ "outcome": "selected", "optionId": "allow-once" })
    );

    assert_eq!(
        roost_find_queued_turn_status(&hub_b, &ws, sid, "u-env-1").expect("queued after finish"),
        (false, None, true)
    );

    let catchup = roost_index::ensure_roost_index_caught_up(&hub_b, &ws, &room).expect("catchup");
    assert!(matches!(
        catchup,
        roost_index::IndexCatchupOutcome::Ready { .. }
    ));
    let phys_lookup =
        roost_index::lookup_indexed_business(&hub_b, &ws, &room, &a_turn_id).expect("phys lookup");
    assert!(phys_lookup.existing.is_none());
    let biz_lookup =
        roost_index::lookup_indexed_business(&hub_b, &ws, &room, "a-env-1").expect("biz lookup");
    let indexed_a = biz_lookup.existing.expect("indexed a-env-1");
    assert_eq!(indexed_a.roost_turn_id, a_turn_id);
    assert_eq!(indexed_a.entry, b_entries[1]);

    // Writing back from Rust emits a TS-compatible state patch establishing `id = a-env-1`.
    let mut writeback = b_entries[1].clone();
    writeback["items"][0]["text"] = json!("written-back-by-rust");
    let stored = roost_upsert_raw_entry_with_seal(&hub_b, &ws, sid, &writeback, true)
        .expect("rust writeback onto native primary");
    assert_eq!(stored.roost_turn_id, a_turn_id);

    sync_roost_room_via_export_import(&hub_b, &hub_a, &ws, &room);
    let a_after = roost_read_raw_entries(&hub_a, &ws, sid).expect("peer a readback");
    assert_eq!(a_after[1]["id"], "a-env-1");
    assert_eq!(a_after[1]["items"][0]["text"], "written-back-by-rust");

    let proj_after = read_room_projection(&hub_a, &ws, &room).expect("projection after writeback");
    let latest_state = proj_after.visible[1]
        .latest_state
        .as_ref()
        .expect("latest state after writeback");
    assert_eq!(latest_state.content["format"], "lody-message-state");
    assert_eq!(latest_state.content["primaryTurnId"], a_turn_id);
    let patches = latest_state.content["patches"]
        .as_array()
        .expect("patches array");
    assert!(patches.iter().any(|p| {
        p["kind"] == "set"
            && p["path"] == json!([{ "key": "id" }])
            && p["contentJson"] == "\"a-env-1\""
    }));
    let applied_by_ts_rules = apply_roost_message_state(&a_raw, &a_turn_id, &latest_state.content)
        .expect("written state applies cleanly");
    assert_eq!(applied_by_ts_rules["id"], "a-env-1");

    // Writing back onto a sealed no-id primary without prior state still establishes `id` explicitly.
    let wb_primary_raw = json!({
        "role": "assistant",
        "userTurnId": "u-env-1",
        "timestamp": "2026-12-13T00:00:02Z",
        "finished": false,
        "items": [{ "type": "text", "text": "fresh primary without id" }],
    });
    let (wb_turn_id, _, wb_sealed) = create_lody_turn(
        writer_a,
        "a-env-wb",
        "primary",
        Vec::new(),
        &wb_primary_raw,
        true,
    )
    .expect("create sealed no-id primary for writeback");
    assert!(wb_sealed);
    sync_roost_room_via_export_import(&hub_a, &hub_b, &ws, &room);
    let legacy_shape_update = json!({
        "lodyTurnId": "a-env-wb",
        "role": "assistant",
        "userTurnId": "u-env-1",
        "timestamp": "2026-12-13T00:00:02Z",
        "finished": true,
        "items": [{ "type": "text", "text": "written-back-without-prior-state" }],
    });
    roost_upsert_raw_entry_with_seal(&hub_b, &ws, sid, &legacy_shape_update, true)
        .expect("writeback onto sealed no-id primary");
    sync_roost_room_via_export_import(&hub_b, &hub_a, &ws, &room);
    let proj_wb = read_room_projection(&hub_a, &ws, &room).expect("projection with wb primary");
    assert_eq!(proj_wb.visible.len(), 3);
    assert_eq!(proj_wb.visible[2].entry["id"], "a-env-wb");
    assert_eq!(proj_wb.visible[2].entry["finished"], true);
    let wb_state = proj_wb.visible[2]
        .latest_state
        .as_ref()
        .expect("wb state written");
    let wb_applied = apply_roost_message_state(&wb_primary_raw, &wb_turn_id, &wb_state.content)
        .expect("wb state applies onto primary without id");
    assert_eq!(wb_applied["id"], "a-env-wb");
}

#[test]
fn non_envelope_legacy_lody_turn_id_preserves_state_updates_across_projection_and_index() {
    let hub = LoroEngineHub::in_memory(MachineId("m_legacy_lody_id".to_string()));
    let ws = WorkspaceId("ws-legacy-lody-id".to_string());
    let sid = "sess-legacy-lody-id";
    let room = canonical_roost_room(&ws, sid).expect("canonical room");
    hub.ensure_room(&ws, &room, BTreeMap::new())
        .expect("ensure canonical room");

    let owner_b64 = hub.roost_owner_b64().to_string();
    let owner_hex = roost_owner_hex(&owner_b64).expect("owner hex");
    let legacy_raw = json!({
        "lodyTurnId": "legacy-lody-1",
        "role": "user",
        "status": "pending",
        "read": false,
        "timestamp": "2026-12-13T00:00:00Z",
        "items": [{ "type": "text", "text": "legacy turn without id" }],
    });
    let (legacy_turn_id, seq_1, _) = execute_batch(
        &hub,
        &ws,
        &room,
        &owner_b64,
        vec![RoostBatchWrite::Create {
            parents: Vec::new(),
            content_json: legacy_raw.to_string(),
        }],
    )
    .expect("seed non-envelope legacy turn");
    let (_seq_2, sealed) = edit_existing_turn(
        RoostRoomWriter {
            hub: &hub,
            workspace_id: &ws,
            room: &room,
            owner_b64: &owner_b64,
        },
        &legacy_turn_id,
        seq_1,
        Vec::new(),
        true,
    )
    .expect("seal non-envelope legacy turn");
    assert!(sealed);

    // Upsert with only `lodyTurnId` (no `id`) creates a state segment without forcing `id`.
    let mut updated_legacy = legacy_raw.clone();
    updated_legacy["status"] = json!("handled");
    updated_legacy["read"] = json!(true);
    let stored = roost_upsert_raw_entry_with_seal(&hub, &ws, sid, &updated_legacy, true)
        .expect("upsert sealed non-envelope legacy turn");
    assert_eq!(stored.roost_turn_id, legacy_turn_id);

    // Mismatched `lodyTurnId` state on non-envelope primary must still be rejected.
    let bad_state = json!({
        "format": "lody-message-state",
        "version": 1,
        "primaryTurnId": legacy_turn_id,
        "patches": [
            {
                "kind": "set",
                "path": [{ "key": "lodyTurnId" }],
                "contentJson": "\"other-legacy-id\"",
            },
            {
                "kind": "set",
                "path": [{ "key": "status" }],
                "contentJson": "\"canceled\"",
            }
        ],
    });
    let (_, _, bad_sealed) = create_lody_turn(
        RoostRoomWriter {
            hub: &hub,
            workspace_id: &ws,
            room: &room,
            owner_b64: &owner_b64,
        },
        "legacy-lody-1",
        &format!("state:{legacy_turn_id}:{owner_hex}:bad"),
        Vec::new(),
        &bad_state,
        true,
    )
    .expect("append mismatched non-envelope state");
    assert!(bad_sealed);

    let entries = roost_read_raw_entries(&hub, &ws, sid).expect("full projection reread");
    assert_eq!(entries.len(), 1);
    assert!(entries[0].get("id").is_none());
    assert_eq!(entries[0]["lodyTurnId"], "legacy-lody-1");
    assert_eq!(entries[0]["status"], "handled");
    assert_eq!(entries[0]["read"], true);

    let catchup = roost_index::ensure_roost_index_caught_up(&hub, &ws, &room).expect("catchup");
    assert!(matches!(
        catchup,
        roost_index::IndexCatchupOutcome::Ready { .. }
    ));
    let indexed = roost_index::lookup_indexed_business(&hub, &ws, &room, "legacy-lody-1")
        .expect("lookup legacy-lody-1")
        .existing
        .expect("legacy-lody-1 must exist in index");
    assert_eq!(indexed.roost_turn_id, legacy_turn_id);
    assert_eq!(indexed.entry, entries[0]);
    let latest_state = indexed.latest_state.expect("valid state retained");
    assert_eq!(latest_state.content["format"], "lody-message-state");
    assert!(
        latest_state.content["patches"]
            .as_array()
            .expect("patches")
            .iter()
            .all(|p| p["path"] != json!([{ "key": "id" }]))
    );
}

#[test]
fn engine_roost_proto_guard_allows_constructor_and_prototype_payloads_while_blocking_dunder_proto()
{
    let valid_payload = json!({
        "rawInput": {
            "constructor": "Widget",
            "prototype": { "render": true }
        }
    });
    assert!(!has_unsafe_proto_keys(&valid_payload));

    let bad_payload: Value =
        serde_json::from_str(r#"{"rawInput":{"__proto__":{"polluted":true}}}"#).expect("json");
    assert!(has_unsafe_proto_keys(&bad_payload));

    // PatchSegment::Key allows "constructor" and "prototype" (round-trip parity with
    // `build_roost_message_state_content` & TS `applyRoostStatePatch`) while rejecting "__proto__".
    let pid = "0123456789abcdef0123456789abcdef";
    let primary = json!({
        "id": "t1",
        "role": "assistant",
        "timestamp": "2026-01-01T00:00:00Z",
        "finished": false,
        "items": [{
            "type": "tool_call",
            "toolCallId": "tc1",
            "rawOutput": { "constructor": "old", "prototype": "p1", "x": 1 }
        }]
    });
    let next = json!({
        "id": "t1",
        "role": "assistant",
        "timestamp": "2026-01-01T00:00:00Z",
        "finished": true,
        "items": [
            {
                "type": "tool_call",
                "toolCallId": "tc1",
                "rawOutput": { "constructor": "new", "prototype": "p2", "x": 1 }
            },
            { "type": "text", "text": "All done!" }
        ]
    });
    let delta = build_roost_message_state_content(&primary, pid, Some("t1"), &next);
    assert_eq!(delta["format"], "lody-message-state");
    let reconstructed = apply_roost_message_state(&primary, pid, &delta)
        .expect("round-trip delta touching constructor/prototype keys must succeed");
    assert_eq!(reconstructed, next);

    let patch_dunder_proto = json!({
        "format": "lody-message-state",
        "version": 1,
        "primaryTurnId": pid,
        "patches": [{
            "kind": "set",
            "path": [{ "key": "items" }, { "index": 0 }, { "key": "rawOutput" }, { "key": "__proto__" }],
            "contentJson": "\"Polluted\""
        }]
    });
    assert!(apply_roost_message_state(&primary, pid, &patch_dunder_proto).is_err());
}

#[test]
fn engine_roost_chained_deep_set_patches_reject_cleanly_on_512kb_stack() {
    let handle = std::thread::Builder::new()
        .stack_size(512 * 1024)
        .spawn(|| {
            let pid = "0123456789abcdef0123456789abcdef";
            let primary = json!({ "id": "u-dos", "role": "assistant", "items": [] });
            let mut deep_chunk = json!({});
            for _ in 0..50 {
                deep_chunk = json!({ "a": deep_chunk });
            }
            let chunk_str = deep_chunk.to_string();
            let mut patches = Vec::with_capacity(120);
            let mut path = vec![json!({ "key": "payload" })];
            for _ in 0..120 {
                patches.push(json!({
                    "kind": "set",
                    "path": path.clone(),
                    "contentJson": chunk_str,
                }));
                for _ in 0..50 {
                    path.push(json!({ "key": "a" }));
                }
            }
            let dos_delta = json!({
                "format": "lody-message-state",
                "version": 1,
                "primaryTurnId": pid,
                "patches": patches,
            });
            assert!(
                apply_roost_message_state(&primary, pid, &dos_delta).is_err(),
                "engine apply_roost_message_state must cleanly reject 120x50-deep Set patches"
            );

            let too_many: Vec<Value> = (0..4097)
                .map(|i| {
                    json!({
                        "kind": "set",
                        "path": [{ "key": format!("k{i}") }],
                        "contentJson": "1"
                    })
                })
                .collect();
            let many_delta = json!({
                "format": "lody-message-state",
                "version": 1,
                "primaryTurnId": pid,
                "patches": too_many,
            });
            assert!(
                apply_roost_message_state(&primary, pid, &many_delta).is_err(),
                "engine apply_roost_message_state must reject >4096 patches"
            );
        })
        .expect("spawn 512KB worker thread");
    handle.join().expect("512KB thread must not overflow stack");
}

#[test]
fn partial_ancestor_sealed_chain_projects_and_allows_local_append_across_restart() {
    let ws = WorkspaceId("ws-partial-engine".to_string());
    let sid = "sess-partial-engine";
    let canon_room = canonical_roost_room(&ws, sid).expect("canonical room");

    // 1. Author a valid chain `t0 -> t1 -> t2` on the canonical stream, then export ONLY `t0`'s
    //    unsealed `Create` frame (seq 0, modeling `t0` after a pre-#3746 seal hash mismatch
    //    rejection) alongside full sealed batches for `t1` and `t2`.
    let hub_src = LoroEngineHub::in_memory(MachineId("m_canon_owner".to_string()));
    hub_src
        .ensure_room(&ws, &canon_room, BTreeMap::new())
        .expect("ensure src room");
    let src_owner = hub_src.roost_owner_b64().to_string();
    let writer = RoostRoomWriter {
        hub: &hub_src,
        workspace_id: &ws,
        room: &canon_room,
        owner_b64: &src_owner,
    };
    let u0_entry = json!({
        "id": "u-legacy-bad-seal",
        "role": "user",
        "status": "handled",
        "timestamp": "2026-12-01T00:00:00Z",
        "items": [{ "type": "text", "text": "legacy parent turn" }],
    });
    let (t0_id, _, t0_sealed) = create_lody_turn(
        writer,
        "u-legacy-bad-seal",
        "primary",
        Vec::new(),
        &u0_entry,
        true,
    )
    .expect("create t0");
    assert!(t0_sealed);
    let read_hash = |tid: &str| {
        roost_read_query(
            &hub_src,
            &ws,
            &canon_room,
            RoostQuery::Turns {
                turn_ids: vec![tid.to_string()],
            },
        )
        .expect("read turn")
        .expect("turn query")["turns"][0]["turn"]["sealed_hash"]
            .as_str()
            .expect("sealed_hash")
            .to_string()
    };
    let export_range = |tid: &str, limit: usize| {
        roost_read_query(
            &hub_src,
            &ws,
            &canon_room,
            RoostQuery::ExportUpdates {
                turn_id: tid.to_string(),
                from: "0".to_string(),
                limit,
            },
        )
        .expect("export updates")
        .expect("export value")["batch_b64"]
            .as_str()
            .expect("batch_b64")
            .to_string()
    };
    let t0_hash = read_hash(&t0_id);

    let a1_entry = json!({
        "id": "a-partial-child",
        "role": "assistant",
        "userTurnId": "u-legacy-bad-seal",
        "timestamp": "2026-12-06T00:00:01Z",
        "finished": true,
        "items": [{ "type": "text", "text": "sealed child after unsealed parent" }],
    });
    let (t1_id, _, t1_sealed) = create_lody_turn(
        writer,
        "a-partial-child",
        "primary",
        vec![RoostParentRef {
            id: t0_id.clone(),
            hash_hex: t0_hash,
        }],
        &a1_entry,
        true,
    )
    .expect("create t1");
    assert!(t1_sealed);
    let t1_hash = read_hash(&t1_id);

    let u2_entry = json!({
        "id": "u-partial-grandchild",
        "role": "user",
        "status": "handled",
        "timestamp": "2026-12-06T00:00:02Z",
        "items": [{ "type": "text", "text": "sealed grandchild" }],
    });
    let (t2_id, _, t2_sealed) = create_lody_turn(
        writer,
        "u-partial-grandchild",
        "primary",
        vec![RoostParentRef {
            id: t1_id.clone(),
            hash_hex: t1_hash,
        }],
        &u2_entry,
        true,
    )
    .expect("create t2");
    assert!(t2_sealed);
    let updates_b64 = vec![
        export_range(&t0_id, 1),
        export_range(&t1_id, 2),
        export_range(&t2_id, 2),
    ];

    // 3. Import into a persisted `LoroEngineHub` and verify projection, honest verification flags,
    //    local writes (both before and after index catch-up), and cold restart durability.
    let dir = tempfile::tempdir().expect("tempdir");
    {
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId("m_local_reader".to_string()))
            .expect("open hub");
        hub.ensure_room(&ws, &canon_room, BTreeMap::new())
            .expect("ensure target canon room");
        drop(
            hub.execute(ClientRequest::ImportRoomState {
                namespace: ws.0.clone(),
                room: canon_room.clone(),
                snapshot_b64: None,
                updates_b64,
                enqueue_outbox: false,
                writer: None,
            })
            .expect("import partial ancestor chain"),
        );

        let raw_turns = roost_read_query(
            &hub,
            &ws,
            &canon_room,
            RoostQuery::Turns {
                turn_ids: vec![t0_id.clone(), t1_id.clone(), t2_id.clone()],
            },
        )
        .expect("read raw turns")
        .expect("raw turns value");
        let turn_by_id = |tid: &str| {
            raw_turns["turns"]
                .as_array()
                .expect("turns array")
                .iter()
                .find(|row| row["turn"]["turn_id"].as_str() == Some(tid))
                .expect("turn present")["turn"]
                .clone()
        };
        let raw_t0 = turn_by_id(&t0_id);
        assert_eq!(raw_t0["sealed"], json!(false));
        assert_eq!(raw_t0["body_verified"], json!(false));
        assert_eq!(raw_t0["hash_verified"], json!(false));
        for tid in [&t1_id, &t2_id] {
            let raw = turn_by_id(tid);
            assert_eq!(raw["sealed"], json!(true));
            assert_eq!(raw["body_verified"], json!(true));
            assert_eq!(
                raw["hash_verified"],
                json!(false),
                "descendant of unsealed parent must stay hash_verified=false"
            );
        }

        let entries = roost_read_raw_entries(&hub, &ws, sid).expect("project entries");
        let ids: Vec<&str> = entries
            .iter()
            .filter_map(|e| e.get("id").and_then(Value::as_str))
            .collect();
        assert_eq!(
            ids,
            vec![
                "u-legacy-bad-seal",
                "a-partial-child",
                "u-partial-grandchild"
            ]
        );

        // Local append BEFORE index catch-up (roost.rs decode path) must not chain onto unverified
        // ancestor and hit `parent hash mismatch`.
        let local_reply_1 = json!({
            "id": "a-local-after-partial-1",
            "role": "assistant",
            "userTurnId": "u-partial-grandchild",
            "timestamp": "2026-12-06T00:00:03Z",
            "finished": true,
            "items": [{ "type": "text", "text": "local reply before index" }],
        });
        roost_append_raw_entry_with_seal(&hub, &ws, sid, &local_reply_1, true)
            .expect("local append before index catch-up must succeed");

        // Catch up engine index, then append again (roost_index.rs latest_sealed_primary path).
        let catchup =
            roost_index::ensure_roost_index_caught_up(&hub, &ws, &canon_room).expect("catchup");
        assert!(matches!(
            catchup,
            roost_index::IndexCatchupOutcome::Ready { .. }
        ));
        let local_reply_2 = json!({
            "id": "u-local-after-partial-2",
            "role": "user",
            "status": "handled",
            "timestamp": "2026-12-06T00:00:04Z",
            "items": [{ "type": "text", "text": "local follow-up after index" }],
        });
        roost_append_raw_entry_with_seal(&hub, &ws, sid, &local_reply_2, true)
            .expect("local append after index catch-up must succeed");
    }

    // 4. Cold restart: reopen from disk and verify exact order and durability.
    let reopened = LoroEngineHub::open_dir(dir.path(), MachineId("m_local_reader".to_string()))
        .expect("reopen hub");
    let entries_after = roost_read_raw_entries(&reopened, &ws, sid).expect("read after restart");
    let ids_after: Vec<&str> = entries_after
        .iter()
        .filter_map(|e| e.get("id").and_then(Value::as_str))
        .collect();
    assert_eq!(
        ids_after,
        vec![
            "u-legacy-bad-seal",
            "a-partial-child",
            "u-partial-grandchild",
            "a-local-after-partial-1",
            "u-local-after-partial-2",
        ]
    );
}
