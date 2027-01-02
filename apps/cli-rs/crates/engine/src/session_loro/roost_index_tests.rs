use super::*;

fn full_find(hub: &LoroEngineHub, ws: &WorkspaceId, sid: &str, id: &str) -> Option<Value> {
    roost_read_raw_entries(hub, ws, sid)
        .expect("full read")
        .into_iter()
        .rev()
        .find(|e| e.get("id").and_then(Value::as_str) == Some(id))
}

#[test]
fn point_read_preserves_permission_outcomes_before_envelope_id_normalization() {
    let hub = LoroEngineHub::in_memory(lody_ports::MachineId("m-permission".into()));
    let ws = WorkspaceId("lw_permission".into());
    let owner = hub.roost_owner_b64();
    let segment = format!("response:{}", roost_owner_hex(owner).expect("owner"));
    for (sid, raw_id) in [("ordinary", "a-public"), ("legacy", "a-original")] {
        let room = canonical_roost_room(&ws, sid).expect("room");
        hub.ensure_room(&ws, &room, BTreeMap::new())
            .expect("create room");
        let assistant = json!({
            "id": raw_id,
            "role": "assistant",
            "userTurnId": "u-1",
            "items": [{
                "type": "tool_call",
                "toolCallId": "tool-1",
                "permissionRequest": { "requestId": "request-1" }
            }]
        });
        create_lody_turn(
            RoostRoomWriter {
                hub: &hub,
                workspace_id: &ws,
                room: &room,
                owner_b64: owner,
            },
            "a-public",
            "primary",
            Vec::new(),
            &assistant,
            true,
        )
        .expect("assistant");
        let outcome = json!({ "outcome": "cancelled" });
        let response = json!({
            "lodyHistory": {
                "version": "1",
                "kind": "permission_response",
                "businessId": "request-1",
                "segmentId": segment
            },
            "content": { "assistantBusinessId": raw_id, "outcome": outcome },
            "attachments": []
        });
        let key = lody_message_binding_key_b64("permission_response", "request-1", &segment);
        execute_batch(
            &hub,
            &ws,
            &room,
            owner,
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: key.clone(),
                    parents: Vec::new(),
                    content_json: response.to_string(),
                },
                RoostBatchWrite::SealOnce {
                    key_b64: key,
                    expected_next_seq: 1,
                },
            ],
        )
        .expect("sealed permission response");
        let full = full_find(&hub, &ws, sid, "a-public").expect("normalized assistant");
        assert_eq!(full["items"][0]["permissionRequest"]["outcome"], outcome);
        assert_eq!(
            roost_read_raw_entry(&hub, &ws, sid, "a-public").expect("point read"),
            Some(full),
            "raw assistant id {raw_id}"
        );
        if raw_id == "a-public" {
            assert!(matches!(
                read_raw_entry_indexed(&hub, &ws, &room, "a-public").expect("hot lookup"),
                IndexedRawEntry::Found(_)
            ));
        }
    }
}

#[test]
fn point_read_matches_full_scan_and_uses_index_for_hot_paths() {
    let hub = LoroEngineHub::in_memory(lody_ports::MachineId("m-point".into()));
    let ws = WorkspaceId("lw_point".into());
    let sid = "sess-point";
    let room = canonical_roost_room(&ws, sid).expect("room");

    // Missing room returns Missing without scanning or creating storage.
    assert!(matches!(
        read_raw_entry_indexed(&hub, &ws, &room, "absent").expect("missing room"),
        IndexedRawEntry::Missing
    ));
    assert_eq!(
        roost_read_raw_entry(&hub, &ws, sid, "absent").expect("entry"),
        None
    );

    // Standard envelope entry: hot hit returns Found (not Fallback).
    let u1 = json!({"id":"u-1","role":"user","status":"pending","text":"first"});
    roost_append_raw_entry(&hub, &ws, sid, &u1).expect("append u1");
    let got = read_raw_entry_indexed(&hub, &ws, &room, "u-1").expect("indexed u1");
    assert!(matches!(got, IndexedRawEntry::Found(_)));
    assert_eq!(
        roost_read_raw_entry(&hub, &ws, sid, "u-1").expect("entry u1"),
        full_find(&hub, &ws, sid, "u-1")
    );

    // Live-room confirmed miss returns Missing (not Fallback).
    assert!(matches!(
        read_raw_entry_indexed(&hub, &ws, &room, "absent").expect("indexed absent"),
        IndexedRawEntry::Missing
    ));
    assert_eq!(
        roost_read_raw_entry(&hub, &ws, sid, "absent").expect("entry absent"),
        None
    );

    // Non-envelope legacy entry written directly is indexed and matches full scan.
    let legacy = json!({"id":"legacy-1","role":"user","text":"legacy"});
    let content_json = serde_json::to_string(&json!({ "rawEntry": legacy })).expect("json");
    execute_batch_with_cursor(
        &hub,
        &ws,
        &room,
        hub.roost_owner_b64(),
        vec![RoostBatchWrite::Create {
            parents: Vec::new(),
            content_json,
        }],
    )
    .expect("legacy write");
    assert!(matches!(
        read_raw_entry_indexed(&hub, &ws, &room, "legacy-1").expect("indexed legacy"),
        IndexedRawEntry::Found(_)
    ));
    assert_eq!(
        roost_read_raw_entry(&hub, &ws, sid, "legacy-1").expect("entry legacy"),
        full_find(&hub, &ws, sid, "legacy-1")
    );

    // Multi-generation state updates match full scan (Fallback when state_len > 1).
    let state_v1 = json!({"id":"u-state","role":"user","status":"pending","text":"s"});
    let state_v2 = json!({"id":"u-state","role":"user","status":"running","text":"s"});
    let state_v3 = json!({"id":"u-state","role":"user","status":"done","text":"s"});
    roost_append_raw_entry_with_seal(&hub, &ws, sid, &state_v1, true).expect("state v1");
    roost_upsert_raw_entry_with_seal(&hub, &ws, sid, &state_v2, true).expect("state v2");
    roost_upsert_raw_entry_with_seal(&hub, &ws, sid, &state_v3, true).expect("state v3");
    assert!(matches!(
        read_raw_entry_indexed(&hub, &ws, &room, "u-state").expect("indexed multi-state"),
        IndexedRawEntry::Fallback
    ));
    assert_eq!(
        roost_read_raw_entry(&hub, &ws, sid, "u-state").expect("entry state"),
        full_find(&hub, &ws, sid, "u-state")
    );

    // Duplicate primaries fall back and return the exact latest copy.
    let dup_1 = json!({"id":"u-dup","role":"user","text":"old"});
    let dup_2 = json!({"id":"u-dup","role":"user","text":"new"});
    let owner_b64 = hub.roost_owner_b64().to_string();
    for payload in [dup_1, dup_2] {
        let env = build_lody_message_envelope("u-dup", "primary", &payload);
        execute_batch_with_cursor(
            &hub,
            &ws,
            &room,
            &owner_b64,
            vec![RoostBatchWrite::Create {
                parents: Vec::new(),
                content_json: serde_json::to_string(&env).expect("env json"),
            }],
        )
        .expect("dup write");
    }
    assert!(matches!(
        read_raw_entry_indexed(&hub, &ws, &room, "u-dup").expect("indexed dup"),
        IndexedRawEntry::Fallback
    ));
    assert_eq!(
        roost_read_raw_entry(&hub, &ws, sid, "u-dup").expect("entry dup"),
        full_find(&hub, &ws, sid, "u-dup")
    );
    assert_eq!(
        roost_read_raw_entry(&hub, &ws, sid, "").expect("empty id"),
        full_find(&hub, &ws, sid, "")
    );
}

#[test]
fn index_meta_decode_and_events_contiguity_fall_back_on_corruption_or_gaps() {
    let valid = encode_json_bytes(&RsIndexMeta {
        version: IDX_VERSION,
        event_cursor: 7,
        latest_sealed_id: None,
        latest_sealed_hash: None,
    })
    .expect("encode valid meta");
    let future = encode_json_bytes(&RsIndexMeta {
        version: IDX_VERSION + 1,
        event_cursor: 7,
        latest_sealed_id: None,
        latest_sealed_hash: None,
    })
    .expect("encode future meta");
    assert_eq!(decode_index_meta(None).expect("empty").0.event_cursor, 0);
    assert_eq!(
        decode_index_meta(Some(valid))
            .expect("valid")
            .0
            .event_cursor,
        7
    );
    assert!(decode_index_meta(Some(future)).is_none());
    assert!(decode_index_meta(Some(b"{not-json".to_vec())).is_none());

    let page = [json!({"cursor": "4"}), json!({"cursor": 5})];
    assert!(events_page_contiguous(&page, 3, 5, true, 2));
    assert!(events_page_contiguous(&[], 5, 5, false, 2));
    assert!(!events_page_contiguous(&[], 5, 5, true, 2));
    assert!(!events_page_contiguous(&[], 5, 6, false, 2));
    assert!(!events_page_contiguous(&page, 2, 5, false, 2));
    assert!(!events_page_contiguous(&page, 3, 6, false, 2));
    assert!(!events_page_contiguous(&page, 3, 5, false, 1));
    assert!(!events_page_contiguous(
        &[json!({"cursor": 0})],
        u64::MAX,
        0,
        false,
        1
    ));
}
fn read_meta_bytes(hub: &LoroEngineHub, ws: &WorkspaceId, room: &RoomKey) -> Option<Vec<u8>> {
    index_read_batch(hub, ws, room, &[index_key(IDX_META_TABLE, IDX_META_KEY)])
        .expect("read meta")
        .into_iter()
        .next()
        .flatten()
}

#[test]
fn bad_or_oversized_meta_uses_full_projection_without_overwriting_meta() {
    for case in ["corrupt", "future_version", "oversized_cursor"] {
        let dir = tempfile::tempdir().expect("tempdir");
        let mid = lody_ports::MachineId(format!("m-meta-{case}"));
        let hub = LoroEngineHub::open_dir(dir.path(), mid.clone()).expect("open hub");
        let ws = WorkspaceId(format!("lw_meta_{case}"));
        let sid = "sess-meta";
        let room = canonical_roost_room(&ws, sid).expect("room");

        let u1 = json!({"id":"u-1","role":"user","status":"done","text":"first"});
        let u2 = json!({"id":"u-2","role":"user","status":"done","text":"second"});
        roost_append_raw_entry(&hub, &ws, sid, &u1).expect("append u1");
        roost_append_raw_entry(&hub, &ws, sid, &u2).expect("append u2");

        // Healthy baseline still uses the caught-up index.
        assert!(
            matches!(
                ensure_roost_index_caught_up(&hub, &ws, &room).expect("healthy catchup"),
                IndexCatchupOutcome::Ready { .. }
            ),
            "{case}: healthy room should be Ready"
        );
        assert!(
            matches!(
                read_raw_entry_indexed(&hub, &ws, &room, "u-1").expect("healthy lookup"),
                IndexedRawEntry::Found(_)
            ),
            "{case}: healthy room should hit index"
        );

        let u1_key = sha256_bytes(b"u-1");
        let dirty_key = sha256_bytes(b"dirty-biz");
        let initial = index_read_batch(
            &hub,
            &ws,
            &room,
            &[
                index_key(IDX_META_TABLE, IDX_META_KEY),
                index_key(IDX_BIZ_TABLE, &u1_key),
                index_key(IDX_BIZ_TABLE, &dirty_key),
            ],
        )
        .expect("read initial index");
        let initial_meta = initial[0].clone().expect("healthy meta");
        let u1_biz = initial[1].clone().expect("healthy u1 biz");
        assert!(initial[2].is_none(), "{case}: dirty key starts absent");

        let parsed_meta: RsIndexMeta =
            serde_json::from_slice(&initial_meta).expect("decode healthy meta");
        let bad_meta = match case {
            "corrupt" => b"{corrupt-meta".to_vec(),
            "future_version" => encode_json_bytes(&RsIndexMeta {
                version: IDX_VERSION + 1,
                event_cursor: 0,
                latest_sealed_id: None,
                latest_sealed_hash: None,
            })
            .expect("encode future meta"),
            "oversized_cursor" => encode_json_bytes(&RsIndexMeta {
                version: IDX_VERSION,
                event_cursor: parsed_meta.event_cursor.saturating_add(100),
                latest_sealed_id: parsed_meta.latest_sealed_id.clone(),
                latest_sealed_hash: parsed_meta.latest_sealed_hash.clone(),
            })
            .expect("encode oversized meta"),
            _ => unreachable!(),
        };

        // Atomically poison meta, drop u-1's biz row (catches false Missing),
        // and inject a dirty biz row pointing at u-1's real turn.
        let poisoned = cas_index(
            &hub,
            &ws,
            &room,
            vec![
                index_entry(IDX_META_TABLE, IDX_META_KEY, Some(&initial_meta)),
                index_entry(IDX_BIZ_TABLE, &u1_key, Some(&u1_biz)),
                index_entry(IDX_BIZ_TABLE, &dirty_key, None),
            ],
            vec![
                index_entry(IDX_META_TABLE, IDX_META_KEY, Some(&bad_meta)),
                index_entry(IDX_BIZ_TABLE, &u1_key, None),
                index_entry(IDX_BIZ_TABLE, &dirty_key, Some(&u1_biz)),
            ],
        )
        .expect("poison index");
        assert!(poisoned, "{case}: poison CAS must commit");

        let assert_full_projection = |h: &LoroEngineHub, phase: &str, ids: &[&str]| {
            assert!(
                matches!(
                    ensure_roost_index_caught_up(h, &ws, &room).expect("catchup"),
                    IndexCatchupOutcome::UseFullProjection
                ),
                "{case} ({phase}): must fall back to UseFullProjection"
            );
            for id in ids {
                assert!(
                    matches!(
                        read_raw_entry_indexed(h, &ws, &room, id).expect("indexed read"),
                        IndexedRawEntry::Fallback
                    ),
                    "{case} ({phase}): indexed read for {id} must return Fallback"
                );
                assert_eq!(
                    roost_read_raw_entry(h, &ws, sid, id).expect("point read"),
                    full_find(h, &ws, sid, id),
                    "{case} ({phase}): point read mismatch for {id}"
                );
            }
            assert_eq!(
                read_meta_bytes(h, &ws, &room),
                Some(bad_meta.clone()),
                "{case} ({phase}): meta bytes must not be overwritten"
            );
        };

        assert_full_projection(
            &hub,
            "before_append",
            &["u-1", "u-2", "dirty-biz", "absent"],
        );
        assert!(
            roost_read_raw_entry(&hub, &ws, sid, "u-1")
                .expect("u1 present")
                .is_some(),
            "{case}: u-1 must stay visible"
        );
        assert!(
            roost_read_raw_entry(&hub, &ws, sid, "dirty-biz")
                .expect("dirty absent")
                .is_none(),
            "{case}: dirty-biz must not resolve"
        );

        let u_new = json!({"id":"u-new","role":"user","status":"done","text":"after-poison"});
        roost_append_raw_entry(&hub, &ws, sid, &u_new).expect("append u-new");
        assert_full_projection(
            &hub,
            "after_append",
            &["u-1", "u-2", "u-new", "dirty-biz", "absent"],
        );

        drop(hub);
        let reopened = LoroEngineHub::open_dir(dir.path(), mid).expect("reopen hub");
        assert_full_projection(
            &reopened,
            "after_reopen",
            &["u-1", "u-2", "u-new", "dirty-biz", "absent"],
        );
        assert!(
            roost_read_raw_entry(&reopened, &ws, sid, "u-new")
                .expect("u-new after reopen")
                .is_some(),
            "{case}: u-new must persist across reopen"
        );
    }
}

#[test]
fn rpc_turn_lookup_indexed_tracks_user_and_completed_assistant_replies() {
    let dir = tempfile::tempdir().expect("tempdir");
    let mid = lody_ports::MachineId("m-rpc-idx".to_owned());
    let ws = WorkspaceId("ws-rpc-idx".to_owned());
    let sid = "s-rpc-idx";
    let hub = LoroEngineHub::open_dir(dir.path(), mid.clone()).expect("open hub");
    let room = canonical_roost_room(&ws, sid).expect("room");

    let u1 = json!({"id":"u-1","role":"user","status":"pending","text":"first"});
    roost_append_raw_entry_with_seal(&hub, &ws, sid, &u1, true).expect("u1");
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-1").expect("lookup u1"),
        IndexedRpcTurnLookup::Found(ref e) if e["id"] == "u-1"
    ));
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-missing").expect("lookup missing"),
        IndexedRpcTurnLookup::Missing
    ));

    // Assistant reply without finished/endedAt must not mark u-1 Completed.
    let a1_pending = json!({"id":"a-1","role":"assistant","userTurnId":"u-1","text":"working"});
    roost_append_raw_entry_with_seal(&hub, &ws, sid, &a1_pending, true).expect("a1 pending");
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-1").expect("lookup u1 still open"),
        IndexedRpcTurnLookup::Found(_)
    ));

    // Updating a-1 with finished=true marks u-1 Completed via reply index.
    let a1_done =
        json!({"id":"a-1","role":"assistant","userTurnId":"u-1","finished":true,"text":"done"});
    roost_upsert_raw_entry_with_seal(&hub, &ws, sid, &a1_done, true).expect("a1 done");
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-1").expect("lookup u1 completed"),
        IndexedRpcTurnLookup::Completed
    ));

    // Second user turn after reply stays Found, proving reply index stays in lockstep.
    let u2 = json!({"id":"u-2","role":"user","status":"pending","text":"second"});
    roost_append_raw_entry_with_seal(&hub, &ws, sid, &u2, true).expect("u2");
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-2").expect("lookup u2"),
        IndexedRpcTurnLookup::Found(ref e) if e["id"] == "u-2"
    ));

    // Small stale reply metadata catches up inline and returns the exact entry instead of Missing.
    let stale_rm = encode_json_bytes(&RsReplyMeta {
        version: IDX_REPLY_VERSION,
        event_cursor: 0,
    })
    .expect("rm bytes");
    cas_index(
        &hub,
        &ws,
        &room,
        Vec::new(),
        vec![index_entry(
            IDX_REPLY_TABLE,
            IDX_REPLY_META_KEY,
            Some(&stale_rm),
        )],
    )
    .expect("write stale reply meta");
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-2").expect("inline catchup"),
        IndexedRpcTurnLookup::Found(ref e) if e["id"] == "u-2"
    ));

    // Ahead/inconsistent reply metadata still falls back cleanly instead of trusting it.
    let ahead_rm = encode_json_bytes(&RsReplyMeta {
        version: IDX_REPLY_VERSION,
        event_cursor: u64::MAX,
    })
    .expect("ahead rm bytes");
    cas_index(
        &hub,
        &ws,
        &room,
        Vec::new(),
        vec![index_entry(
            IDX_REPLY_TABLE,
            IDX_REPLY_META_KEY,
            Some(&ahead_rm),
        )],
    )
    .expect("write ahead reply meta");
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-2").expect("ahead fallback"),
        IndexedRpcTurnLookup::Fallback
    ));
}

fn full_scan_rpc_turn_oracle(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    id: &str,
) -> (&'static str, Option<Value>) {
    let history = roost_read_raw_entries(hub, ws, sid).expect("full read");
    let completed = history.iter().any(|row| {
        row["role"] == "assistant"
            && row["userTurnId"].as_str() == Some(id)
            && (row["finished"].as_bool() == Some(true) || row["endedAt"].is_number())
    });
    if completed {
        return ("completed", None);
    }
    match history
        .into_iter()
        .rev()
        .find(|entry| entry["id"].as_str() == Some(id))
    {
        Some(entry) => ("found", Some(entry)),
        None => ("missing", None),
    }
}

fn assert_lookup_matches_oracle(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &RoomKey,
    sid: &str,
    id: &str,
    allow_fallback: bool,
) {
    let (expected_kind, expected_entry) = full_scan_rpc_turn_oracle(hub, ws, sid, id);
    let actual = read_rpc_turn_lookup_indexed(hub, ws, room, id).expect("indexed lookup");
    match actual {
        IndexedRpcTurnLookup::Completed => assert_eq!(expected_kind, "completed", "id={id}"),
        IndexedRpcTurnLookup::Found(entry) => {
            assert_eq!(expected_kind, "found", "id={id}");
            assert_eq!(Some(entry), expected_entry, "id={id}");
        }
        IndexedRpcTurnLookup::Missing => assert_eq!(expected_kind, "missing", "id={id}"),
        IndexedRpcTurnLookup::Fallback => {
            assert!(allow_fallback, "unexpected Fallback for id={id}");
        }
    }
}

fn write_state_segment(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &RoomKey,
    business_id: &str,
    primary_tid: &str,
    suffix: &str,
    state_content: &Value,
) {
    let owner_b64 = hub.roost_owner_b64().to_string();
    let owner_hex = roost_owner_hex(&owner_b64).expect("owner hex");
    let seg = format!("state:{primary_tid}:{owner_hex}:{suffix}");
    create_lody_turn(
        RoostRoomWriter {
            hub,
            workspace_id: ws,
            room,
            owner_b64: &owner_b64,
        },
        business_id,
        &seg,
        Vec::new(),
        state_content,
        true,
    )
    .expect("write state segment");
}

#[test]
fn rpc_turn_lookup_indexed_matches_full_scan_for_state_and_edge_cases() {
    let dir = tempfile::tempdir().expect("tempdir");
    let mid = lody_ports::MachineId("m-rpc-equiv".to_owned());
    let ws = WorkspaceId("ws-rpc-equiv".to_owned());
    let sid = "s-rpc-equiv";
    let hub = LoroEngineHub::open_dir(dir.path(), mid).expect("open hub");
    let room = canonical_roost_room(&ws, sid).expect("room");
    let owner_b64 = hub.roost_owner_b64().to_string();

    for uid in [
        "u-state-add",
        "u-old",
        "u-new",
        "u-append-fix",
        "u-root",
        "u-sup",
        "u-orphan",
        "u-ooo-set",
        "u-ooo-pre-tail",
        "u-snap",
        "u-role-patch",
    ] {
        roost_append_raw_entry_with_seal(
            &hub,
            &ws,
            sid,
            &json!({"id": uid, "role": "user", "status": "pending", "text": uid}),
            true,
        )
        .expect("append user");
    }

    // (a) state:* adds userTurnId onto assistant primary that had none.
    let a_add = roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "a-add", "role": "assistant", "finished": true, "text": "done"}),
        true,
    )
    .expect("a-add");
    write_state_segment(
        &hub,
        &ws,
        &room,
        "a-add",
        &a_add.roost_turn_id,
        "s1",
        &json!({
            "format": "lody-message-state",
            "version": 1,
            "primaryTurnId": a_add.roost_turn_id,
            "patches": [{ "kind": "set", "path": [{ "key": "userTurnId" }], "contentJson": "\"u-state-add\"" }]
        }),
    );

    // (b) state:* changes userTurnId from u-old to u-new.
    let a_move = roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "a-move", "role": "assistant", "userTurnId": "u-old", "finished": true}),
        true,
    )
    .expect("a-move");
    write_state_segment(
        &hub,
        &ws,
        &room,
        "a-move",
        &a_move.roost_turn_id,
        "s1",
        &json!({
            "format": "lody-message-state",
            "version": 1,
            "primaryTurnId": a_move.roost_turn_id,
            "patches": [{ "kind": "set", "path": [{ "key": "userTurnId" }], "contentJson": "\"u-new\"" }]
        }),
    );

    // (c) state:* uses appendText on userTurnId ("u-append" + "-fix").
    let a_app = roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "a-app", "role": "assistant", "userTurnId": "u-append", "finished": true}),
        true,
    )
    .expect("a-app");
    write_state_segment(
        &hub,
        &ws,
        &room,
        "a-app",
        &a_app.roost_turn_id,
        "s1",
        &json!({
            "format": "lody-message-state",
            "version": 1,
            "primaryTurnId": a_app.roost_turn_id,
            "patches": [{ "kind": "appendText", "path": [{ "key": "userTurnId" }], "text": "-fix" }]
        }),
    );

    // (d) state:* replaces root via empty path [].
    let a_root = roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "a-root", "role": "assistant", "text": "init"}),
        true,
    )
    .expect("a-root");
    let root_replacement =
        json!({"id": "a-root", "role": "assistant", "userTurnId": "u-root", "finished": true})
            .to_string();
    write_state_segment(
        &hub,
        &ws,
        &room,
        "a-root",
        &a_root.roost_turn_id,
        "s1",
        &json!({
            "format": "lody-message-state",
            "version": 1,
            "primaryTurnId": a_root.roost_turn_id,
            "patches": [{ "kind": "set", "path": [], "contentJson": root_replacement }]
        }),
    );

    // (e) state:* full snapshot (has explicit `id`) adds userTurnId.
    let a_snap = roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "a-snap", "role": "assistant", "text": "snap"}),
        true,
    )
    .expect("a-snap");
    write_state_segment(
        &hub,
        &ws,
        &room,
        "a-snap",
        &a_snap.roost_turn_id,
        "s1",
        &json!({"id": "a-snap", "role": "assistant", "userTurnId": "u-snap", "finished": true}),
    );

    // (f) state:* sets role="assistant" on a primary that had no role.
    let a_role = roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "a-role", "userTurnId": "u-role-patch", "finished": true}),
        true,
    )
    .expect("a-role");
    write_state_segment(
        &hub,
        &ws,
        &room,
        "a-role",
        &a_role.roost_turn_id,
        "s1",
        &json!({
            "format": "lody-message-state",
            "version": 1,
            "primaryTurnId": a_role.roost_turn_id,
            "patches": [{ "kind": "set", "path": [{ "key": "role" }], "contentJson": "\"assistant\"" }]
        }),
    );

    // (g) supersession removes completion of superseded assistant.
    let a_sup = roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "a-sup", "role": "assistant", "userTurnId": "u-sup", "finished": true}),
        true,
    )
    .expect("a-sup");
    let a_sup_hash = read_sealed_hash_for_turn(&hub, &ws, &room, &a_sup.roost_turn_id)
        .expect("read sealed hash")
        .expect("a-sup sealed hash");
    let sup_env = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "supersession",
            "businessId": "sup-a-sup",
            "segmentId": "supersession"
        },
        "content": {
            "version": "1",
            "supersedes": [a_sup.roost_turn_id]
        },
        "attachments": []
    });
    let sup_key = lody_message_binding_key_b64("supersession", "sup-a-sup", "supersession");
    execute_batch(
        &hub,
        &ws,
        &room,
        &owner_b64,
        vec![
            RoostBatchWrite::CreateOnce {
                key_b64: sup_key.clone(),
                parents: vec![RoostParentRef {
                    id: a_sup.roost_turn_id.clone(),
                    hash_hex: a_sup_hash,
                }],
                content_json: sup_env.to_string(),
            },
            RoostBatchWrite::SealOnce {
                key_b64: sup_key,
                expected_next_seq: 1,
            },
        ],
    )
    .expect("sealed sup");

    // (h) Orphan state:* without any primary turn.
    let orphan_primary_hex = "019000000000000000000000000000aa";
    write_state_segment(
        &hub,
        &ws,
        &room,
        "a-orphan",
        orphan_primary_hex,
        "s1",
        &json!({
            "format": "lody-message-state",
            "version": 1,
            "primaryTurnId": orphan_primary_hex,
            "patches": [{ "kind": "set", "path": [{ "key": "userTurnId" }], "contentJson": "\"u-orphan\"" }]
        }),
    );

    // (i) Out-of-order: write state:* setting userTurnId BEFORE its primary exists,
    // then write primary via a raw envelope reusing the pre-allocated turn ID is not exposed,
    // so simulate out-of-order index arrival by resetting meta+reply and catching up in reverse order!
    let a_ooo_set = roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "a-ooo-set", "role": "assistant", "finished": true}),
        true,
    )
    .expect("a-ooo-set");
    let a_ooo_pre = roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "a-ooo-pre", "role": "assistant", "userTurnId": "u-ooo-pre", "finished": true}),
        true,
    )
    .expect("a-ooo-pre");
    // Write state for a-ooo-set (set) and a-ooo-pre (appendText).
    write_state_segment(
        &hub,
        &ws,
        &room,
        "a-ooo-set",
        &a_ooo_set.roost_turn_id,
        "s1",
        &json!({
            "format": "lody-message-state",
            "version": 1,
            "primaryTurnId": a_ooo_set.roost_turn_id,
            "patches": [{ "kind": "set", "path": [{ "key": "userTurnId" }], "contentJson": "\"u-ooo-set\"" }]
        }),
    );
    write_state_segment(
        &hub,
        &ws,
        &room,
        "a-ooo-pre",
        &a_ooo_pre.roost_turn_id,
        "s1",
        &json!({
            "format": "lody-message-state",
            "version": 1,
            "primaryTurnId": a_ooo_pre.roost_turn_id,
            "patches": [{ "kind": "appendText", "path": [{ "key": "userTurnId" }], "text": "-tail" }]
        }),
    );

    // Verify exact equivalence against the full-scan oracle for every case.
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-state-add").expect("add"),
        IndexedRpcTurnLookup::Completed
    ));
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-old").expect("old"),
        IndexedRpcTurnLookup::Found(_)
    ));
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-new").expect("new"),
        IndexedRpcTurnLookup::Completed
    ));
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-append-fix").expect("append"),
        IndexedRpcTurnLookup::Completed
    ));
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-root").expect("root"),
        IndexedRpcTurnLookup::Completed
    ));
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-snap").expect("snap"),
        IndexedRpcTurnLookup::Completed
    ));
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-role-patch").expect("role"),
        IndexedRpcTurnLookup::Completed
    ));
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-sup").expect("sup"),
        IndexedRpcTurnLookup::Found(_)
    ));
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-ooo-set").expect("ooo set"),
        IndexedRpcTurnLookup::Completed
    ));
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-ooo-pre-tail").expect("ooo tail"),
        IndexedRpcTurnLookup::Completed
    ));

    for uid in [
        "u-state-add",
        "u-old",
        "u-new",
        "u-append-fix",
        "u-root",
        "u-sup",
        "u-orphan",
        "u-ooo-set",
        "u-ooo-pre-tail",
        "u-snap",
        "u-role-patch",
        "u-absent",
    ] {
        // Orphan state segment without primary safely falls back instead of returning a wrong Completed.
        assert_lookup_matches_oracle(&hub, &ws, &room, sid, uid, uid == "u-orphan");
    }

    // Verify out-of-order `collect_reply_pairs_for_turns`: when `state:*` precedes `primary`
    // (i.e. `lody_rs_st_v1` already holds the state turn_id before the primary batch arrives).
    let state_ids_for_pre = index_read_batch(
        &hub,
        &ws,
        &room,
        &[index_key(
            IDX_STATE_TABLE,
            a_ooo_pre.roost_turn_id.as_bytes(),
        )],
    )
    .expect("read st")
    .into_iter()
    .next()
    .flatten()
    .expect("state list");
    let st_vec = decode_index_json::<Vec<String>>(&state_ids_for_pre, IDX_STATE_TABLE)
        .expect("decode state list");
    assert!(!st_vec.is_empty());
    let mut raw_primary = Vec::new();
    read_raw_turn_batch(
        &hub,
        &ws,
        &room,
        std::slice::from_ref(&a_ooo_pre.roost_turn_id),
        &mut raw_primary,
    )
    .expect("read primary");
    let parsed_primary: Vec<_> = raw_primary
        .into_iter()
        .map(|t| {
            let p = parse_lody_envelope(&t);
            (t, p)
        })
        .collect();
    let ooo_pairs = collect_reply_pairs_for_turns(hub.engine(), &ws, &room, &parsed_primary)
        .expect("ooo pairs");
    assert!(
        ooo_pairs.contains(&(
            "u-ooo-pre-tail".to_string(),
            a_ooo_pre.roost_turn_id.clone()
        )),
        "primary arriving after state:* in lody_rs_st_v1 must evaluate prior state segment: {ooo_pairs:?}"
    );
}

#[test]
fn reply_index_backfill_upgrades_v1_room_handles_concurrent_writes_and_resumes_restart() {
    let dir = tempfile::tempdir().expect("tempdir");
    let mid = lody_ports::MachineId("m-backfill".to_owned());
    let ws = WorkspaceId("ws-backfill".to_owned());
    let sid = "s-backfill";
    let hub = LoroEngineHub::open_dir(dir.path(), mid.clone()).expect("open hub");
    let room = canonical_roost_room(&ws, sid).expect("room");

    // Seed 3 user turns + 2 completed replies + 1 state-linked reply.
    for i in 1..=3 {
        roost_append_raw_entry_with_seal(
            &hub,
            &ws,
            sid,
            &json!({"id": format!("u-{i}"), "role": "user", "status": "pending"}),
            true,
        )
        .expect("append user");
    }
    roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "a-1", "role": "assistant", "userTurnId": "u-1", "finished": true}),
        true,
    )
    .expect("a1");
    let a2 = roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "a-2", "role": "assistant", "finished": true}),
        true,
    )
    .expect("a2");
    write_state_segment(
        &hub,
        &ws,
        &room,
        "a-2",
        &a2.roost_turn_id,
        "s1",
        &json!({
            "format": "lody-message-state",
            "version": 1,
            "primaryTurnId": a2.roost_turn_id,
            "patches": [{ "kind": "set", "path": [{ "key": "userTurnId" }], "contentJson": "\"u-2\"" }]
        }),
    );

    // Ensure v1 meta index is caught up, then simulate an upgraded pre-existing v1 room
    // by deleting `lody_rs_reply_v1/__meta__` and the reply rows.
    assert!(matches!(
        ensure_roost_index_caught_up(&hub, &ws, &room).expect("catchup"),
        IndexCatchupOutcome::Ready { .. }
    ));
    let u1_key = sha256_bytes(b"u-1");
    let u2_key = sha256_bytes(b"u-2");
    cas_index(
        &hub,
        &ws,
        &room,
        Vec::new(),
        vec![
            index_entry(IDX_REPLY_TABLE, IDX_REPLY_META_KEY, None),
            index_entry(IDX_REPLY_TABLE, &u1_key, None),
            index_entry(IDX_REPLY_TABLE, &u2_key, None),
        ],
    )
    .expect("clear reply index");
    assert!(read_reply_meta(&hub, &ws, &room).expect("rm").is_none());

    // Step 1: bounded backfill advances only 2 events (strictly partial progress).
    let step1 = backfill_reply_index_step_with_engine(hub.engine(), &ws, &room, 2).expect("step1");
    assert!(
        matches!(step1, BackfillStepOutcome::Progressed),
        "expected partial progress to cursor 2"
    );
    assert_eq!(
        read_reply_meta(&hub, &ws, &room)
            .expect("rm")
            .expect("rm present")
            .event_cursor,
        2
    );

    // Concurrent new message written while backfill is mid-way must succeed and stay visible.
    roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "u-concurrent", "role": "user", "status": "pending"}),
        true,
    )
    .expect("u-concurrent");
    roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "a-concurrent", "role": "assistant", "userTurnId": "u-concurrent", "finished": true}),
        true,
    )
    .expect("a-concurrent");
    assert!(matches!(
        ensure_roost_index_caught_up(&hub, &ws, &room).expect("catchup after concurrent"),
        IndexCatchupOutcome::Ready { .. }
    ));
    // Concurrent write must NOT clobber partial reply cursor.
    assert_eq!(
        read_reply_meta(&hub, &ws, &room)
            .expect("rm")
            .expect("rm present")
            .event_cursor,
        2
    );

    // Restart mid-backfill: drop hub and reopen from disk.
    drop(hub);
    let reopened = LoroEngineHub::open_dir(dir.path(), mid).expect("reopen hub");
    assert_eq!(
        read_reply_meta(&reopened, &ws, &room)
            .expect("rm after reopen")
            .expect("rm present")
            .event_cursor,
        2
    );

    // Resume bounded backfill steps to completion.
    let mut completed = false;
    for _ in 0..32 {
        match backfill_reply_index_step_with_engine(reopened.engine(), &ws, &room, 2)
            .expect("resume step")
        {
            BackfillStepOutcome::Progressed => {}
            BackfillStepOutcome::Retry => {}
            BackfillStepOutcome::Complete => {
                completed = true;
                break;
            }
            BackfillStepOutcome::Stopped => panic!("unexpected Stopped during backfill"),
        }
    }
    assert!(completed, "backfill must complete after restart");

    // Now every turn (including pre-upgrade state-linked and mid-backfill concurrent)
    // resolves directly from the index (no Fallback).
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&reopened, &ws, &room, "u-1").expect("u1"),
        IndexedRpcTurnLookup::Completed
    ));
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&reopened, &ws, &room, "u-2").expect("u2"),
        IndexedRpcTurnLookup::Completed
    ));
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&reopened, &ws, &room, "u-3").expect("u3"),
        IndexedRpcTurnLookup::Found(_)
    ));
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&reopened, &ws, &room, "u-concurrent").expect("conc"),
        IndexedRpcTurnLookup::Completed
    ));
    assert!(matches!(
        read_rpc_turn_lookup_indexed(&reopened, &ws, &room, "u-missing").expect("missing"),
        IndexedRpcTurnLookup::Missing
    ));
}

#[test]
fn rpc_turn_state_catches_up_small_reply_index_lag_without_full_projection() {
    let hub = LoroEngineHub::in_memory(lody_ports::MachineId("m-reply-lag".to_owned()));
    let ws = WorkspaceId("ws-reply-lag".to_owned());
    let sid = "s-reply-lag";
    let room = canonical_roost_room(&ws, sid).expect("room");
    crate::session_loro::write_session_meta_entry(
        &hub,
        &ws,
        sid,
        true,
        &BTreeMap::from([("historyBackend".to_string(), json!("roost"))]),
    )
    .expect("meta");
    roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "u-0", "role": "user", "status": "handled", "read": true}),
        true,
    )
    .expect("u0");
    assert!(matches!(
        ensure_roost_index_caught_up(&hub, &ws, &room).expect("catchup0"),
        IndexCatchupOutcome::Ready { .. }
    ));
    let rm_before = read_reply_meta(&hub, &ws, &room)
        .expect("rm")
        .expect("rm present");
    let before_cursor = rm_before.event_cursor;
    assert!(before_cursor > 0);

    // Append 1 user turn + 1 completed assistant turn, then simulate reply index
    // lagging behind lody_rs_meta_v1 by rewinding lody_rs_reply_v1/__meta__.
    roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "u-lag", "role": "user", "status": "pending"}),
        true,
    )
    .expect("u-lag");
    roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "a-lag", "role": "assistant", "userTurnId": "u-lag", "finished": true}),
        true,
    )
    .expect("a-lag");
    assert!(matches!(
        ensure_roost_index_caught_up(&hub, &ws, &room).expect("catchup1"),
        IndexCatchupOutcome::Ready { .. }
    ));
    let expected_after_cursor = read_reply_meta(&hub, &ws, &room)
        .expect("rm1")
        .expect("rm1 present")
        .event_cursor;
    assert!(expected_after_cursor > before_cursor);
    let old_rm_bytes = encode_json_bytes(&rm_before).expect("encode");
    let u_lag_key = sha256_bytes(b"u-lag");
    cas_index(
        &hub,
        &ws,
        &room,
        Vec::new(),
        vec![
            index_entry(IDX_REPLY_TABLE, IDX_REPLY_META_KEY, Some(&old_rm_bytes)),
            index_entry(IDX_REPLY_TABLE, &u_lag_key, None),
        ],
    )
    .expect("rewind reply meta");

    roost_test_take_projection_count();
    let state = crate::session_loro::admission::rpc_turn_state(&hub, &ws, sid, "u-lag")
        .expect("rpc_turn_state");
    assert_eq!(state, lody_ports::RpcTurnState::Retired);
    assert_eq!(
        roost_test_take_projection_count(),
        0,
        "small reply index lag must catch up inline without full room projection"
    );
    let rm_after = read_reply_meta(&hub, &ws, &room)
        .expect("rm after")
        .expect("rm after present");
    assert_eq!(rm_after.event_cursor, expected_after_cursor);
}

#[test]
fn completed_assistant_ended_at_indexed_matches_numeric_ended_at_without_full_projection() {
    let hub = LoroEngineHub::in_memory(lody_ports::MachineId("m-ended-at".to_owned()));
    let ws = WorkspaceId("ws-ended-at".to_owned());
    let sid = "s-ended-at";
    let room = canonical_roost_room(&ws, sid).expect("room");
    crate::session_loro::write_session_meta_entry(
        &hub,
        &ws,
        sid,
        true,
        &BTreeMap::from([("historyBackend".to_string(), json!("roost"))]),
    )
    .expect("meta");

    // 1. Assistant with `finished: true` only (no numeric `endedAt`) must return Some(false).
    roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "u-fin-only", "role": "user", "status": "pending"}),
        true,
    )
    .expect("u-fin-only");
    roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "a-fin-only", "role": "assistant", "userTurnId": "u-fin-only", "finished": true}),
        true,
    )
    .expect("a-fin-only");
    // 2. Assistant with numeric `endedAt` returns Some(true).
    roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "u-done", "role": "user", "status": "pending"}),
        true,
    )
    .expect("u-done");
    roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "a-done", "role": "assistant", "userTurnId": "u-done", "finished": true, "endedAt": 12345}),
        true,
    )
    .expect("a-done");
    // 3. Out-of-order: assistant with numeric `endedAt` arrives before its user turn.
    roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "a-ooo", "role": "assistant", "userTurnId": "u-ooo", "endedAt": 22222}),
        true,
    )
    .expect("a-ooo");
    roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "u-ooo", "role": "user", "status": "pending"}),
        true,
    )
    .expect("u-ooo");
    // 4. Assistant primary lacks userTurnId and endedAt; state segment supplies both.
    let a_state_tid = roost_test_create_turn_with_owner(
        &hub,
        &ws,
        sid,
        hub.roost_owner_b64(),
        &json!({"id": "a-state", "role": "assistant"}),
        true,
    )
    .expect("a-state");
    write_state_segment(
        &hub,
        &ws,
        &room,
        "a-state",
        &a_state_tid,
        "s1",
        &json!({
            "format": "lody-message-state",
            "version": 1,
            "primaryTurnId": a_state_tid,
            "patches": [
                { "kind": "set", "path": [{ "key": "userTurnId" }], "contentJson": "\"u-state-ended\"" },
                { "kind": "set", "path": [{ "key": "endedAt" }], "contentJson": "33333" }
            ]
        }),
    );

    // 5. Waiting user turn with no assistant returns Some(false).
    roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "u-pending", "role": "user", "status": "pending"}),
        true,
    )
    .expect("u-pending");

    assert!(matches!(
        ensure_roost_index_caught_up(&hub, &ws, &room).expect("catchup"),
        IndexCatchupOutcome::Ready { .. }
    ));

    roost_test_take_projection_count();
    assert_eq!(
        read_completed_assistant_ended_at_indexed(&hub, &ws, &room, "u-fin-only").expect("fin"),
        Some(false)
    );
    assert_eq!(
        read_completed_assistant_ended_at_indexed(&hub, &ws, &room, "u-done").expect("done"),
        Some(true)
    );
    assert_eq!(
        read_completed_assistant_ended_at_indexed(&hub, &ws, &room, "u-ooo").expect("ooo"),
        Some(true)
    );
    assert_eq!(
        read_completed_assistant_ended_at_indexed(&hub, &ws, &room, "u-state-ended")
            .expect("state"),
        Some(true)
    );
    assert_eq!(
        read_completed_assistant_ended_at_indexed(&hub, &ws, &room, "u-pending").expect("pending"),
        Some(false)
    );
    assert_eq!(
        roost_test_take_projection_count(),
        0,
        "completed assistant endedAt lookups must not run full room projections"
    );

    // 6. Late user arrival delta includes the new user turn without a full projection.
    let cursor_before = roost_read_event_cursor(&hub, &ws, sid)
        .expect("cursor")
        .expect("cursor present");
    roost_append_raw_entry_with_seal(
        &hub,
        &ws,
        sid,
        &json!({"id": "u-late", "role": "user", "status": "pending"}),
        true,
    )
    .expect("u-late");
    roost_test_take_projection_count();
    let delta = read_pending_delta(
        &hub,
        &ws,
        &room,
        cursor_before,
        256,
        &std::collections::BTreeSet::new(),
    )
    .expect("delta");
    match delta {
        RoostPendingDelta::Applied {
            next_cursor,
            touched_user_biz_ids,
        } => {
            assert!(next_cursor > cursor_before);
            assert!(touched_user_biz_ids.iter().any(|id| id == "u-late"));
        }
        _ => panic!("expected Applied delta for late user turn"),
    }
    assert_eq!(roost_test_take_projection_count(), 0);
}
