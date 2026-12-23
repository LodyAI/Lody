use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_engine::lody_routes::lody_workspace_roost_route;
use lody_engine::roost_transport::{pack_rst1_frames, roost_session_room_key, unpack_rst1_frames};
use lody_engine::{LoroEngineHub, RepoEngineClient, RoostHistoryStore};
use lody_ports::RoostSyncScope::{Encrypted, Plaintext};
use lody_ports::{
    DataPlaneDelta, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, HistoryBlock, HistoryPort,
    HistoryTurnRecord, LocalMachineRegistration, LoroSessionDocMutation, MachineId, PortErrorKind,
    SessionId, TurnId, TurnTerminalOutcome, UserId, WorkspaceId,
};
use loro_repo_engine::{ClientRequest, RepoError, RpcResult};
use loro_repo_types::{
    RoomKey, RoomKind, RoostBatchWrite, RoostBatchWriteOp, RoostPathSegment, RoostQuery,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

fn test_roost_room_exists(hub: &LoroEngineHub, ws: &WorkspaceId, room: &RoomKey) -> bool {
    match hub.engine().execute(ClientRequest::RoostRead {
        namespace: ws.0.clone(),
        room: room.clone(),
        query: RoostQuery::Changes,
    }) {
        Ok(_) => true,
        Err(RepoError::RoomNotFound(_)) => false,
        Err(err) => panic!("unexpected RoostRead error checking room existence: {err}"),
    }
}

fn test_match_roost_route(
    route: &loro_repo_types::StreamRouteRule,
    room_id: &str,
) -> Option<String> {
    let prefix = route.strip_prefix.as_deref()?;
    let rest = room_id.strip_prefix(prefix)?;
    if rest.is_empty() {
        return None;
    }
    if let Some(forbidden) = route.reject_rest_contains.as_deref()
        && rest.contains(forbidden)
    {
        return None;
    }
    Some(route.stream_id.replace("{rest}", rest))
}

struct RecordingPushSink(Arc<Mutex<Vec<(String, DataPlaneRoom)>>>);

impl DataPlanePushSink for RecordingPushSink {
    fn notify_room_updated(&self, workspace_id: &str, room: DataPlaneRoom) {
        self.0.lock().push((workspace_id.to_string(), room));
    }

    fn push_session_presence(
        &self,
        _workspace_id: &str,
        _session_id: &str,
        _status: Option<Value>,
    ) {
    }
}

#[test]
fn roost_transport_preserves_room_key_routes_and_plaintext_isolation() {
    let tmp = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("ws-route-check".to_string());
    let mid = MachineId("m-route-roost".to_string());
    let hub = LoroEngineHub::open_dir(tmp.path(), mid.clone()).unwrap();

    // Canonical LoroStreams route strips `{ws}:sh:` (matching `{ws}:sh:{sessionId}` while rejecting
    // sub-streams containing `:`), while legacy pre-upgrade rooms keep local `session-{sid}` fallback.
    let route = lody_workspace_roost_route(&ws.0);
    assert_eq!(route.kind, RoomKind::RoostStream);
    assert_eq!(route.strip_prefix.as_deref(), Some("ws-route-check:sh:"));
    assert_eq!(route.stream_id, "ws-route-check:sh:{rest}");
    assert_eq!(route.reject_rest_contains.as_deref(), Some(":"));
    assert!(!route.skip);
    assert_eq!(
        test_match_roost_route(&route, "ws-route-check:sh:sess-01").as_deref(),
        Some("ws-route-check:sh:sess-01")
    );
    assert_eq!(
        test_match_roost_route(&route, "ws-route-check:sh:sess-01:generation:1"),
        None
    );
    assert_eq!(test_match_roost_route(&route, "session-sess-01"), None);

    let room_key = roost_session_room_key("sess-01").unwrap();
    assert_eq!(
        room_key,
        RoomKey::new(RoomKind::RoostStream, "session-sess-01")
    );
    assert!(roost_session_room_key(" ").is_err());

    // Actual local read/write parity: canonical sessions use `{ws}:sh:{sid}` while seeded legacy
    // `session-{sid}` rooms read, export, and check durability in-place without migration.
    let store = RoostHistoryStore::new(Arc::clone(&hub));
    let canon_sid = SessionId("sess-canonical".to_string());
    let canon_room = RoomKey::new(
        RoomKind::RoostStream,
        format!("{}:sh:{}", ws.0, canon_sid.0),
    );
    let canon_legacy_room = roost_session_room_key(&canon_sid.0).unwrap();
    store
        .upsert_turn_record(
            &ws,
            &canon_sid,
            &HistoryTurnRecord {
                turn_id: TurnId("turn_canon_route".to_string()),
                author_user_id: Some(UserId("u_alice".to_string())),
                user_prompt: "canonical route prompt".to_string(),
                assistant_blocks: Vec::new(),
                outcome: Some(TurnTerminalOutcome::Finished),
            },
        )
        .unwrap();
    assert!(test_roost_room_exists(&hub, &ws, &canon_room));
    assert!(!test_roost_room_exists(&hub, &ws, &canon_legacy_room));
    assert_eq!(
        hub.roost_read_raw_entries(&ws, &canon_sid.0).unwrap().len(),
        1
    );
    assert!(
        !hub.roost_export_local_frames(Plaintext(&ws), &canon_sid.0, 0, 256 * 1024)
            .unwrap()
            .frames
            .is_empty()
    );

    let legacy_sid = SessionId("sess-legacy-route".to_string());
    let legacy_room = roost_session_room_key(&legacy_sid.0).unwrap();
    let legacy_canon_room = RoomKey::new(
        RoomKind::RoostStream,
        format!("{}:sh:{}", ws.0, legacy_sid.0),
    );
    hub.ensure_room(&ws, &legacy_room, BTreeMap::new()).unwrap();
    drop(
        hub.execute(ClientRequest::RoostWriteBatch {
            namespace: ws.0.clone(),
            room: legacy_room.clone(),
            writer_seed_b64: hub.roost_writer_seed_b64().to_string(),
            writes: vec![RoostBatchWrite::Create {
                parents: Vec::new(),
                content_json: json!({
                    "rawEntry": {
                        "id": "turn_legacy_route",
                        "userId": "u_alice",
                        "role": "user",
                        "status": "handled",
                        "timestamp": "2026-12-13T00:00:00Z",
                        "items": [{ "type": "text", "text": "legacy route prompt" }],
                    }
                })
                .to_string(),
            }],
            index_puts: Vec::new(),
            expected_event_cursor: None,
            expected_indexes: Vec::new(),
            receipt_checks: Vec::new(),
            commit_metadata: None,
            derived_indexes: None,
            exclusive: false,
            writer: None,
        })
        .unwrap(),
    );
    assert!(test_roost_room_exists(&hub, &ws, &legacy_room));
    assert!(!test_roost_room_exists(&hub, &ws, &legacy_canon_room));
    assert!(
        store
            .is_user_turn_durable(&ws, &legacy_sid, &TurnId("turn_legacy_route".to_string()))
            .unwrap()
    );
    assert_eq!(
        hub.roost_read_raw_entries(&ws, &legacy_sid.0)
            .unwrap()
            .len(),
        1
    );
    assert!(
        !hub.roost_export_local_frames(Plaintext(&ws), &legacy_sid.0, 0, 256 * 1024)
            .unwrap()
            .frames
            .is_empty()
    );
    assert!(!test_roost_room_exists(&hub, &ws, &legacy_canon_room));

    // Never treat RoostStream (:sh:) as a LoroDoc or FlockDoc room.
    let roost_room = DataPlaneRoom::RoostStream {
        session_id: "sess-01".to_string(),
    };
    let err_export = hub.export_room_delta(&ws, &roost_room, None).unwrap_err();
    assert_eq!(err_export.kind, PortErrorKind::InvalidInput);
    let err_import = hub
        .import_room_delta(
            &ws,
            &roost_room,
            DataPlaneDelta::DocUpdate {
                data_base64: STANDARD.encode(b"invalid"),
            },
        )
        .unwrap_err();
    assert_eq!(err_import.kind, PortErrorKind::InvalidInput);
    assert_eq!(
        hub.flock_get_value(&ws, &roost_room, &["k"])
            .unwrap_err()
            .kind,
        PortErrorKind::InvalidInput
    );

    let registration = LocalMachineRegistration {
        host_type: lody_ports::MachineHostType::User,
        machine_id: mid.0.clone(),
        machine_name: "Test Machine".to_string(),
        owner_user_id: "u_alice".to_string(),
        cli_version: "1.0.0-test".to_string(),
        os: "macos".to_string(),
    };
    hub.register_local_machine(&ws, &registration).unwrap();
    let machine_room_id = format!("machine-{}", mid.0);
    assert_eq!(
        hub.flock_get_value(
            &ws,
            &DataPlaneRoom::Meta,
            &["m", &mid.0, "protocolCapabilities"]
        )
        .unwrap(),
        None,
        "raw unprefixed machineId must not store protocolCapabilities in Meta"
    );
    assert_eq!(
        hub.flock_get_value(&ws, &DataPlaneRoom::Meta, &["m", &machine_room_id, "id"])
            .unwrap(),
        Some(json!(mid.0)),
    );
    let caps = hub
        .flock_get_value(
            &ws,
            &DataPlaneRoom::Meta,
            &["m", &machine_room_id, "protocolCapabilities"],
        )
        .unwrap()
        .expect("protocolCapabilities stored in Meta");
    assert!(
        caps.get("e2eeRoostStreams").is_none(),
        "plaintext workspace advertised encrypted Roost: {caps}"
    );

    // Encrypted workspace must fail closed on all plaintext Roost transport operations.
    let enc_ws = WorkspaceId("ws-encrypted-check".to_string());
    hub.configure_workspace_e2ee(&enc_ws, [0x11; 32], [0x22; 32], &[])
        .unwrap();
    hub.register_local_machine(&enc_ws, &registration).unwrap();
    let encrypted_caps = hub
        .flock_get_value(
            &enc_ws,
            &DataPlaneRoom::Meta,
            &["m", &machine_room_id, "protocolCapabilities"],
        )
        .unwrap()
        .unwrap();
    assert_eq!(encrypted_caps["e2eeRoostStreams"], 1);
    assert_eq!(encrypted_caps["sessionHistory"], 5);
    assert!(
        hub.roost_export_local_frames(Encrypted(&ws), "sess-01", 0, 100)
            .is_err()
    );
    let scope = Encrypted(&enc_ws);
    let table = "lody_streams_explicit_cursor_v1";
    assert!(
        hub.roost_read_sync_index(scope, "sess-01", table, b"k")
            .is_err()
    );
    hub.install_epoch_keys(
        &enc_ws,
        &[lody_ports::EpochKeyMaterial {
            epoch: 1,
            key_bytes: vec![3; 32],
        }],
    )
    .unwrap();
    hub.set_workspace_sealing_state(&enc_ws, Some(1), false)
        .unwrap();
    assert!(
        hub.roost_cas_sync_index(scope, "sess-01", table, b"k", None, b"v")
            .unwrap()
    );
    assert_eq!(
        hub.roost_read_sync_index(scope, "sess-01", table, b"k")
            .unwrap(),
        Some(b"v".to_vec())
    );
    hub.set_workspace_receive_hold(&enc_ws, true).unwrap();
    assert!(
        hub.roost_import_remote_frames(scope, "sess-01", &[])
            .is_err()
    );
    assert!(
        hub.roost_cas_sync_index(scope, "sess-01", table, b"k", Some(b"v"), b"new")
            .is_err()
    );
    hub.set_workspace_receive_hold(&enc_ws, false).unwrap();
    assert_eq!(
        hub.roost_read_sync_index(scope, "sess-01", table, b"k")
            .unwrap(),
        Some(b"v".to_vec())
    );
    assert!(!hub.roost_is_plaintext_sync_allowed(&enc_ws).unwrap());
    assert_eq!(
        hub.roost_export_local_frames(Plaintext(&enc_ws), "sess-01", 0, 64 * 1024)
            .unwrap_err()
            .kind,
        PortErrorKind::CapabilityUnavailable
    );
    assert_eq!(
        hub.roost_import_remote_frames(Plaintext(&enc_ws), "sess-01", &[b"frame".to_vec()])
            .unwrap_err()
            .kind,
        PortErrorKind::CapabilityUnavailable
    );
    assert_eq!(
        hub.roost_read_sync_index(Plaintext(&enc_ws), "sess-01", "t", b"k")
            .unwrap_err()
            .kind,
        PortErrorKind::CapabilityUnavailable
    );
    assert_eq!(
        hub.roost_cas_sync_index(Plaintext(&enc_ws), "sess-01", "t", b"k", None, b"v")
            .unwrap_err()
            .kind,
        PortErrorKind::CapabilityUnavailable
    );
}

#[test]
fn roost_rst1_batch_matches_ts_content_v1_vector_and_rejects_corruption() {
    // Exact fixtures from packages/e2ee-core/test/content-v1-vector.json ("roost.items") in TS baseline 3878436b.
    let item1 = hex::decode("01726f6f73742d6974656d2d31").unwrap();
    let item2 = hex::decode("02726f6f73742d6974656d2d32").unwrap();
    let frames = vec![item1.clone(), item2.clone()];

    let rst1 = pack_rst1_frames(&frames).unwrap();
    assert!(rst1.starts_with(b"RST1"));
    assert_eq!(unpack_rst1_frames(&rst1).unwrap(), frames);

    assert!(unpack_rst1_frames(b"BAD1").is_err());
    let mut with_trailing = rst1.clone();
    with_trailing.push(0x00);
    assert!(unpack_rst1_frames(&with_trailing).is_err());
    assert!(unpack_rst1_frames(&rst1[..rst1.len() - 1]).is_err());
}

#[test]
fn roost_import_detects_incomplete_turn_hole_and_clears_after_replay() {
    let dir_peer = tempfile::tempdir().unwrap();
    let dir_recv = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("ws-hole-check".to_string());
    let sid = "sess-hole-01";
    let peer = LoroEngineHub::open_dir(dir_peer.path(), MachineId("m-peer".to_string())).unwrap();
    let recv = LoroEngineHub::open_dir(dir_recv.path(), MachineId("m-recv".to_string())).unwrap();
    let canon = RoomKey::new(RoomKind::RoostStream, format!("{}:sh:{sid}", ws.0));
    peer.ensure_room(&ws, &canon, BTreeMap::new()).unwrap();

    let created = peer
        .execute(ClientRequest::RoostWriteBatch {
            namespace: ws.0.clone(),
            room: canon.clone(),
            writer_seed_b64: peer.roost_writer_seed_b64().to_string(),
            writes: vec![RoostBatchWrite::Create {
                parents: Vec::new(),
                content_json: json!({
                    "id": "turn-multi-seq",
                    "role": "assistant",
                    "content": [{ "type": "text", "text": "part1" }]
                })
                .to_string(),
            }],
            index_puts: Vec::new(),
            expected_event_cursor: None,
            expected_indexes: Vec::new(),
            receipt_checks: Vec::new(),
            commit_metadata: None,
            derived_indexes: None,
            exclusive: false,
            writer: None,
        })
        .unwrap();
    let turn_id_hex = match created {
        RpcResult::RoostBatch { updates, .. } => updates[0].turn_id_hex.clone(),
        other => panic!("unexpected RoostBatch result: {other:?}"),
    };
    drop(
        peer.execute(ClientRequest::RoostWriteBatch {
            namespace: ws.0.clone(),
            room: canon,
            writer_seed_b64: peer.roost_writer_seed_b64().to_string(),
            writes: vec![RoostBatchWrite::Edit {
                turn_id_hex,
                expected_next_seq: 1,
                ops: vec![RoostBatchWriteOp::Set {
                    path: vec![RoostPathSegment::Key("status".to_string())],
                    value_json: json!("handled").to_string(),
                }],
            }],
            index_puts: Vec::new(),
            expected_event_cursor: None,
            expected_indexes: Vec::new(),
            receipt_checks: Vec::new(),
            commit_metadata: None,
            derived_indexes: None,
            exclusive: false,
            writer: None,
        })
        .unwrap(),
    );

    let all_frames = peer
        .roost_export_local_frames(Plaintext(&ws), sid, 0, 256 * 1024)
        .unwrap()
        .frames;
    assert_eq!(all_frames.len(), 2);

    // Import only seq=1 edit before seq=0 create -> incomplete turn detected even on empty probe.
    let partial = recv
        .roost_import_remote_frames(Plaintext(&ws), sid, &[all_frames[1].clone()])
        .unwrap();
    assert!(
        partial.has_pending_dependencies,
        "importing seq=1 without seq=0 must surface has_pending_dependencies"
    );
    let empty_probe = recv
        .roost_import_remote_frames(Plaintext(&ws), sid, &[])
        .unwrap();
    assert!(
        empty_probe.has_pending_dependencies,
        "empty re-probe must continue reporting incomplete turns across restart"
    );

    // Replay complete frames from offset -1 -> hole clears cleanly.
    let repaired = recv
        .roost_import_remote_frames(Plaintext(&ws), sid, &all_frames)
        .unwrap();
    assert!(repaired.remote_changes_applied);
    assert!(
        !repaired.has_pending_dependencies,
        "hole repair replay must clear pending dependencies"
    );
    let entries = recv.roost_read_raw_entries(&ws, sid).unwrap();
    assert_eq!(entries.len(), 1);
}

#[test]
fn roost_transport_two_isolated_hubs_sync_bidirectionally_without_echo_or_duplicates() {
    let dir_rust = tempfile::tempdir().unwrap();
    let dir_ts_peer = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("ws-roost-interop".to_string());
    let sid = SessionId("sess-roost-01".to_string());
    let uid = UserId("u_alice".to_string());

    let recorded_pushes = Arc::new(Mutex::new(Vec::<(String, DataPlaneRoom)>::new()));
    let hub_rust =
        LoroEngineHub::open_dir(dir_rust.path(), MachineId("m_rust".to_string())).unwrap();
    hub_rust.set_push_sink(Arc::new(RecordingPushSink(Arc::clone(&recorded_pushes))));
    let repo_rust = RepoEngineClient::new(Arc::clone(&hub_rust));
    let history_rust = RoostHistoryStore::new(Arc::clone(&hub_rust));

    let hub_ts_peer =
        LoroEngineHub::open_dir(dir_ts_peer.path(), MachineId("m_ts_peer".to_string())).unwrap();

    assert!(hub_rust.roost_is_plaintext_sync_allowed(&ws).unwrap());

    // Rust writes a local turn via RoostHistoryStore -> emits DataPlaneRoom::RoostStream push notification.
    history_rust
        .upsert_turn_record(
            &ws,
            &sid,
            &HistoryTurnRecord {
                turn_id: TurnId("turn_rust_1".to_string()),
                author_user_id: Some(uid),
                user_prompt: "hello from rust".to_string(),
                assistant_blocks: vec![HistoryBlock::Text {
                    text: "ack".to_string(),
                }],
                outcome: Some(TurnTerminalOutcome::Finished),
            },
        )
        .unwrap();

    assert!(
        recorded_pushes.lock().iter().any(|(w, room)| {
            w == &ws.0
                && *room
                    == DataPlaneRoom::RoostStream {
                        session_id: sid.0.clone(),
                    }
        }),
        "local Roost turn write must notify DataPlaneRoom::RoostStream push sink"
    );

    // Export local frames on Rust peer.
    let batch1 = hub_rust
        .roost_export_local_frames(Plaintext(&ws), &sid.0, 0, 256 * 1024)
        .unwrap();
    assert!(!batch1.frames.is_empty());
    assert!(batch1.next_cursor > 0);
    assert!(!batch1.has_more);

    // Control doc queue write (EnqueueMqMessage when is_roost=true) must NOT emit RoostStream outbound frames.
    recorded_pushes.lock().clear();
    let _mq = hub_rust
        .mutate_loro_session_doc(
            &ws,
            &sid.0,
            true,
            &LoroSessionDocMutation::EnqueueMqMessage {
                item: json!({ "id": "mq-1", "text": "control doc only" }),
            },
        )
        .unwrap();
    let batch_after_mq = hub_rust
        .roost_export_local_frames(Plaintext(&ws), &sid.0, batch1.next_cursor, 256 * 1024)
        .unwrap();
    assert!(batch_after_mq.frames.is_empty());
    assert!(
        !recorded_pushes
            .lock()
            .iter()
            .any(|(_, room)| matches!(room, DataPlaneRoom::RoostStream { .. }))
    );

    // Import Rust frames into isolated TS-protocol peer via RST1/ImportRoomState path.
    let ts_import = hub_ts_peer
        .roost_import_remote_frames(Plaintext(&ws), &sid.0, &batch1.frames)
        .unwrap();
    assert!(ts_import.changed);
    assert!(ts_import.remote_changes_applied);

    let ts_entries = hub_ts_peer.roost_read_raw_entries(&ws, &sid.0).unwrap();
    assert_eq!(ts_entries.len(), 1);
    assert_eq!(
        ts_entries[0].get("id").and_then(Value::as_str),
        Some("turn_rust_1")
    );

    // Non-echo invariant: importing remote frames with enqueue_outbox=false must NOT re-export as local frames.
    let ts_echo_check = hub_ts_peer
        .roost_export_local_frames(Plaintext(&ws), &sid.0, 0, 256 * 1024)
        .unwrap();
    assert!(
        ts_echo_check.frames.is_empty(),
        "remote-imported frames must not echo out as Origin::Local"
    );

    // TS peer writes a streaming + sealed assistant turn referencing TS content schema.
    let ts_asst_turn_id = "turn_ts_asst_1";
    hub_ts_peer
        .mutate_loro_session_doc(
            &ws,
            &sid.0,
            true,
            &LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: ts_asst_turn_id.to_string(),
                user_turn_id: "turn_rust_1".to_string(),
                timestamp: "2026-12-13T00:00:00Z".to_string(),
                started_at: 1_760_000_000_000,
                model_info: None,
            },
        )
        .unwrap();
    hub_ts_peer
        .mutate_loro_session_doc(
            &ws,
            &sid.0,
            true,
            &LoroSessionDocMutation::AppendAssistantText {
                assistant_id: ts_asst_turn_id.to_string(),
                text: "reply from ts peer".to_string(),
            },
        )
        .unwrap();
    hub_ts_peer
        .mutate_loro_session_doc(
            &ws,
            &sid.0,
            true,
            &LoroSessionDocMutation::FinishAssistantTurn {
                assistant_id: ts_asst_turn_id.to_string(),
                ended_at: 1_760_000_001_000,
                error_text: None,
            },
        )
        .unwrap();

    // Respect max_bytes paging on TS peer export when small limit forces multi-batch export.
    let ts_page1 = hub_ts_peer
        .roost_export_local_frames(Plaintext(&ws), &sid.0, ts_echo_check.next_cursor, 1)
        .unwrap();
    assert_eq!(ts_page1.frames.len(), 1);
    let mut ts_all_frames = ts_page1.frames.clone();
    let mut ts_cur = ts_page1.next_cursor;
    while ts_cur < ts_import.latest_cursor + 100 {
        let next_page = hub_ts_peer
            .roost_export_local_frames(Plaintext(&ws), &sid.0, ts_cur, 256 * 1024)
            .unwrap();
        if next_page.frames.is_empty() {
            ts_cur = next_page.next_cursor;
            if !next_page.has_more {
                break;
            }
        } else {
            ts_all_frames.extend(next_page.frames);
            ts_cur = next_page.next_cursor;
            if !next_page.has_more {
                break;
            }
        }
    }
    assert!(ts_all_frames.len() >= 2);

    // Rust imports TS peer's frames -> entries appear under canonical `{ws}:sh:{sid}` room.
    let rust_import = hub_rust
        .roost_import_remote_frames(Plaintext(&ws), &sid.0, &ts_all_frames)
        .unwrap();
    assert!(rust_import.changed);
    assert!(rust_import.remote_changes_applied);

    // Duplicate re-import must be idempotent (no new change, no spurious notification trigger).
    let rust_dup = hub_rust
        .roost_import_remote_frames(Plaintext(&ws), &sid.0, &ts_all_frames)
        .unwrap();
    assert!(!rust_dup.changed);
    assert!(!rust_dup.remote_changes_applied);

    // Rust export starting after batch1 skips imported Origin::Remote frames with 0 echoed outbound items.
    let rust_no_echo = hub_rust
        .roost_export_local_frames(Plaintext(&ws), &sid.0, batch1.next_cursor, 256 * 1024)
        .unwrap();
    assert!(rust_no_echo.frames.is_empty());

    // Cursor CAS survives hub close/reopen on dir_rust under active canonical `{ws}:sh:{sid}` room.
    let table = "lody_streams_explicit_cursor_v1";
    let key = b"cursor_key_test1";
    assert!(
        hub_rust
            .roost_cas_sync_index(
                Plaintext(&ws),
                &sid.0,
                table,
                key,
                None,
                b"00000000000000000005"
            )
            .unwrap()
    );
    assert!(
        !hub_rust
            .roost_cas_sync_index(Plaintext(&ws), &sid.0, table, key, None, b"stale")
            .unwrap()
    );
    drop(history_rust);
    drop(repo_rust);
    drop(hub_rust);

    let reopened =
        LoroEngineHub::open_dir(dir_rust.path(), MachineId("m_rust".to_string())).unwrap();
    assert_eq!(
        reopened
            .roost_read_sync_index(Plaintext(&ws), &sid.0, table, key)
            .unwrap(),
        Some(b"00000000000000000005".to_vec())
    );
    let rust_entries = reopened.roost_read_raw_entries(&ws, &sid.0).unwrap();
    assert_eq!(rust_entries.len(), 2);
}

#[test]
fn roost_transport_routes_new_and_legacy_rooms_without_migration_or_duplicate_dispatch() {
    let ws = WorkspaceId("ws-room-parity".to_string());
    let uid = UserId("u_alice".to_string());

    // 1. New session: local write -> export -> peer import -> canonical `{ws}:sh:{sid}` only, no legacy room,
    //    and completed/queued turn stays durable (`is_user_turn_durable` true) so it is never re-dispatched.
    let new_dir_a = tempfile::tempdir().unwrap();
    let new_dir_b = tempfile::tempdir().unwrap();
    let hub_a =
        LoroEngineHub::open_dir(new_dir_a.path(), MachineId("m_new_a".to_string())).unwrap();
    let hub_b =
        LoroEngineHub::open_dir(new_dir_b.path(), MachineId("m_new_b".to_string())).unwrap();
    let store_a = RoostHistoryStore::new(Arc::clone(&hub_a));
    let store_b = RoostHistoryStore::new(Arc::clone(&hub_b));
    let new_sid = SessionId("sess-new-canonical".to_string());
    let canonical_new = RoomKey::new(RoomKind::RoostStream, format!("{}:sh:{}", ws.0, new_sid.0));
    let legacy_new = roost_session_room_key(&new_sid.0).unwrap();

    store_a
        .upsert_turn_record(
            &ws,
            &new_sid,
            &HistoryTurnRecord {
                turn_id: TurnId("turn_done_new".to_string()),
                author_user_id: Some(uid.clone()),
                user_prompt: "run diagnostics".to_string(),
                assistant_blocks: vec![HistoryBlock::Text {
                    text: "all green".to_string(),
                }],
                outcome: Some(TurnTerminalOutcome::Finished),
            },
        )
        .unwrap();
    assert!(test_roost_room_exists(&hub_a, &ws, &canonical_new));
    assert!(!test_roost_room_exists(&hub_a, &ws, &legacy_new));

    let exported_new = hub_a
        .roost_export_local_frames(Plaintext(&ws), &new_sid.0, 0, 256 * 1024)
        .unwrap();
    assert!(!exported_new.frames.is_empty());
    let imported_b = hub_b
        .roost_import_remote_frames(Plaintext(&ws), &new_sid.0, &exported_new.frames)
        .unwrap();
    assert!(imported_b.changed);
    assert!(test_roost_room_exists(&hub_b, &ws, &canonical_new));
    assert!(!test_roost_room_exists(&hub_b, &ws, &legacy_new));
    assert!(
        store_b
            .is_user_turn_durable(&ws, &new_sid, &TurnId("turn_done_new".to_string()))
            .unwrap()
    );
    assert_eq!(store_b.read_session_turns(&ws, &new_sid).unwrap().len(), 1);

    // 2. Legacy pre-upgrade session: history already stored in `session-{sid}` while canonical does not exist.
    //    Export, peer round-trip, import, sync index, and `is_user_turn_durable` all stay in `session-{sid}`
    //    without migrating or double-writing to `{ws}:sh:{sid}`.
    let legacy_dir = tempfile::tempdir().unwrap();
    let peer_dir = tempfile::tempdir().unwrap();
    let hub_legacy =
        LoroEngineHub::open_dir(legacy_dir.path(), MachineId("m_legacy".to_string())).unwrap();
    let hub_peer =
        LoroEngineHub::open_dir(peer_dir.path(), MachineId("m_peer".to_string())).unwrap();
    let store_legacy = RoostHistoryStore::new(Arc::clone(&hub_legacy));
    let legacy_sid = SessionId("sess-legacy-01".to_string());
    let legacy_room = roost_session_room_key(&legacy_sid.0).unwrap();
    let canonical_legacy = RoomKey::new(
        RoomKind::RoostStream,
        format!("{}:sh:{}", ws.0, legacy_sid.0),
    );

    // Seed pre-upgrade `{rawEntry}` turn frames into legacy `session-sess-legacy-01` via the official
    // CreateRoom (`ensure_room`) + `ImportRoomState` (RST1 batch) persistence path.
    let pre_dir = tempfile::tempdir().unwrap();
    let hub_pre =
        LoroEngineHub::open_dir(pre_dir.path(), MachineId("m_legacy".to_string())).unwrap();
    hub_pre
        .ensure_room(&ws, &legacy_room, BTreeMap::new())
        .unwrap();
    drop(
        hub_pre
            .execute(ClientRequest::RoostWriteBatch {
                namespace: ws.0.clone(),
                room: legacy_room.clone(),
                writer_seed_b64: hub_pre.roost_writer_seed_b64().to_string(),
                writes: vec![RoostBatchWrite::Create {
                    parents: Vec::new(),
                    content_json: json!({
                        "rawEntry": {
                            "id": "turn_legacy_done",
                            "userId": uid.0,
                            "role": "user",
                            "status": "handled",
                            "timestamp": "2026-12-13T00:00:00Z",
                            "items": [{ "type": "text", "text": "legacy question" }],
                        }
                    })
                    .to_string(),
                }],
                index_puts: Vec::new(),
                expected_event_cursor: None,
                expected_indexes: Vec::new(),
                receipt_checks: Vec::new(),
                commit_metadata: None,
                derived_indexes: None,
                exclusive: false,
                writer: None,
            })
            .unwrap(),
    );
    let pre_frames = hub_pre
        .roost_export_local_frames(Plaintext(&ws), &legacy_sid.0, 0, 256 * 1024)
        .unwrap()
        .frames;
    let pre_rst1 = pack_rst1_frames(&pre_frames).unwrap();
    hub_legacy
        .ensure_room(&ws, &legacy_room, BTreeMap::new())
        .unwrap();
    drop(
        hub_legacy
            .execute(ClientRequest::ImportRoomState {
                namespace: ws.0.clone(),
                room: legacy_room.clone(),
                snapshot_b64: None,
                updates_b64: vec![STANDARD.encode(&pre_rst1)],
                enqueue_outbox: false,
                writer: None,
            })
            .unwrap(),
    );
    assert!(test_roost_room_exists(&hub_legacy, &ws, &legacy_room));
    assert!(!test_roost_room_exists(&hub_legacy, &ws, &canonical_legacy));

    // Write another local turn on legacy host -> must append to legacy room and export cleanly.
    store_legacy
        .upsert_turn_record(
            &ws,
            &legacy_sid,
            &HistoryTurnRecord {
                turn_id: TurnId("turn_legacy_local_2".to_string()),
                author_user_id: Some(uid),
                user_prompt: "follow-up".to_string(),
                assistant_blocks: Vec::new(),
                outcome: None,
            },
        )
        .unwrap();
    assert!(!test_roost_room_exists(&hub_legacy, &ws, &canonical_legacy));
    let exported_legacy = hub_legacy
        .roost_export_local_frames(Plaintext(&ws), &legacy_sid.0, 0, 256 * 1024)
        .unwrap();
    assert!(!exported_legacy.frames.is_empty());

    // Peer imports legacy session's frames cleanly.
    let mut peer_seed = pre_frames;
    peer_seed.extend(exported_legacy.frames);
    assert!(
        hub_peer
            .roost_import_remote_frames(Plaintext(&ws), &legacy_sid.0, &peer_seed)
            .unwrap()
            .changed
    );

    // Peer writes assistant reply; legacy host imports reply into `session-{sid}` (no migration/no dups).
    hub_peer
        .mutate_loro_session_doc(
            &ws,
            &legacy_sid.0,
            true,
            &LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "asst_legacy_reply".to_string(),
                user_turn_id: "turn_legacy_local_2".to_string(),
                timestamp: "2026-12-13T00:05:00Z".to_string(),
                started_at: 1_760_000_300_000,
                model_info: None,
            },
        )
        .unwrap();
    let peer_reply_batch = hub_peer
        .roost_export_local_frames(Plaintext(&ws), &legacy_sid.0, 0, 256 * 1024)
        .unwrap();
    let legacy_import = hub_legacy
        .roost_import_remote_frames(Plaintext(&ws), &legacy_sid.0, &peer_reply_batch.frames)
        .unwrap();
    assert!(legacy_import.changed);
    assert!(!test_roost_room_exists(&hub_legacy, &ws, &canonical_legacy));

    // Completed turn remains visible & durable on legacy host (never re-dispatched) alongside peer reply.
    assert!(
        store_legacy
            .is_user_turn_durable(&ws, &legacy_sid, &TurnId("turn_legacy_done".to_string()))
            .unwrap()
    );
    let legacy_entries = hub_legacy
        .roost_read_raw_entries(&ws, &legacy_sid.0)
        .unwrap();
    let legacy_ids: Vec<&str> = legacy_entries
        .iter()
        .filter_map(|v| v.get("id").and_then(Value::as_str))
        .collect();
    assert_eq!(
        legacy_ids,
        vec![
            "turn_legacy_done",
            "turn_legacy_local_2",
            "asst_legacy_reply"
        ]
    );

    // Hole repair + missing-Create detection on a legacy `session-{sid}` room also stays scoped to
    // `legacy_room` without touching `{ws}:sh:{sid}` or emitting spurious outbound frames.
    let hole_created = hub_peer
        .execute(ClientRequest::RoostWriteBatch {
            namespace: ws.0.clone(),
            room: canonical_legacy.clone(),
            writer_seed_b64: hub_peer.roost_writer_seed_b64().to_string(),
            writes: vec![RoostBatchWrite::Create {
                parents: Vec::new(),
                content_json: json!({
                    "id": "turn_legacy_repaired",
                    "role": "user",
                    "status": "queued",
                    "items": [{ "type": "text", "text": "repaired legacy hole" }],
                })
                .to_string(),
            }],
            index_puts: Vec::new(),
            expected_event_cursor: None,
            expected_indexes: Vec::new(),
            receipt_checks: Vec::new(),
            commit_metadata: None,
            derived_indexes: None,
            exclusive: false,
            writer: None,
        })
        .unwrap();
    let hole_turn_hex = match hole_created {
        RpcResult::RoostBatch { updates, .. } => updates[0].turn_id_hex.clone(),
        other => panic!("unexpected RoostBatch result: {other:?}"),
    };
    drop(
        hub_peer
            .execute(ClientRequest::RoostWriteBatch {
                namespace: ws.0.clone(),
                room: canonical_legacy.clone(),
                writer_seed_b64: hub_peer.roost_writer_seed_b64().to_string(),
                writes: vec![RoostBatchWrite::Edit {
                    turn_id_hex: hole_turn_hex,
                    expected_next_seq: 1,
                    ops: vec![RoostBatchWriteOp::Set {
                        path: vec![RoostPathSegment::Key("status".to_string())],
                        value_json: json!("handled").to_string(),
                    }],
                }],
                index_puts: Vec::new(),
                expected_event_cursor: None,
                expected_indexes: Vec::new(),
                receipt_checks: Vec::new(),
                commit_metadata: None,
                derived_indexes: None,
                exclusive: false,
                writer: None,
            })
            .unwrap(),
    );
    let hole_frames = hub_peer
        .roost_export_local_frames(
            Plaintext(&ws),
            &legacy_sid.0,
            peer_reply_batch.next_cursor,
            256 * 1024,
        )
        .unwrap()
        .frames;
    assert_eq!(hole_frames.len(), 2);

    let legacy_partial = hub_legacy
        .roost_import_remote_frames(Plaintext(&ws), &legacy_sid.0, &[hole_frames[1].clone()])
        .unwrap();
    assert!(legacy_partial.has_pending_dependencies);
    assert!(!test_roost_room_exists(&hub_legacy, &ws, &canonical_legacy));
    assert!(
        hub_legacy
            .roost_import_remote_frames(Plaintext(&ws), &legacy_sid.0, &[])
            .unwrap()
            .has_pending_dependencies
    );
    assert!(
        hub_legacy
            .roost_export_local_frames(
                Plaintext(&ws),
                &legacy_sid.0,
                exported_legacy.next_cursor,
                256 * 1024
            )
            .unwrap()
            .frames
            .is_empty()
    );

    let legacy_repaired = hub_legacy
        .roost_import_remote_frames(Plaintext(&ws), &legacy_sid.0, &hole_frames)
        .unwrap();
    assert!(legacy_repaired.remote_changes_applied);
    assert!(!legacy_repaired.has_pending_dependencies);
    assert!(!test_roost_room_exists(&hub_legacy, &ws, &canonical_legacy));

    let after_repair_entries = hub_legacy
        .roost_read_raw_entries(&ws, &legacy_sid.0)
        .unwrap();
    let after_repair_ids: Vec<&str> = after_repair_entries
        .iter()
        .filter_map(|v| v.get("id").and_then(Value::as_str))
        .collect();
    assert_eq!(
        after_repair_ids,
        vec![
            "turn_legacy_done",
            "turn_legacy_local_2",
            "asst_legacy_reply",
            "turn_legacy_repaired"
        ]
    );
}
