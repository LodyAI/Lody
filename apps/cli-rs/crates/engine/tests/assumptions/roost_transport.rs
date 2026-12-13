use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_engine::lody_routes::lody_workspace_roost_route;
use lody_engine::roost_transport::{pack_rst1_frames, roost_session_room_key, unpack_rst1_frames};
use lody_engine::{LoroEngineHub, RepoEngineClient, RoostHistoryStore};
use lody_ports::{
    DataPlaneDelta, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, EnginePort, HistoryBlock,
    HistoryPort, HistoryTurnRecord, LocalMachineRegistration, LoroSessionDocMutation, MachineId,
    PortErrorKind, SessionId, TurnId, TurnTerminalOutcome, UserId, WorkspaceId,
};
use loro_repo_types::{RoomKey, RoomKind};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::sync::Arc;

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

    // Verify route aligns with A1's lody_workspace_roost_route and preserves RoomKind::RoostStream session-{sid}.
    let route = lody_workspace_roost_route(&ws.0);
    assert_eq!(route.kind, RoomKind::RoostStream);
    assert_eq!(route.strip_prefix.as_deref(), Some("session-"));
    assert_eq!(route.stream_id, "ws-route-check:sh:{rest}");
    assert!(!route.skip);

    let room_key = roost_session_room_key("sess-01").unwrap();
    assert_eq!(
        room_key,
        RoomKey::new(RoomKind::RoostStream, "session-sess-01")
    );
    assert!(roost_session_room_key(" ").is_err());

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

    // Unsupported capability e2eeRoostStreams stays disabled / unadvertised by default.
    hub.register_local_machine(
        &ws,
        &LocalMachineRegistration {
            machine_id: mid.0.clone(),
            machine_name: "Test Machine".to_string(),
            owner_user_id: "u_alice".to_string(),
            cli_version: "1.0.0-test".to_string(),
            os: "macos".to_string(),
        },
    )
    .unwrap();
    let caps = hub
        .flock_get_value(
            &ws,
            &DataPlaneRoom::Meta,
            &["m", &mid.0, "protocolCapabilities"],
        )
        .unwrap()
        .expect("protocolCapabilities stored in Meta");
    assert!(
        caps.get("e2eeRoostStreams").is_none(),
        "unsupported e2eeRoostStreams capability must remain off/unadvertised: {caps}"
    );

    // Encrypted workspace must fail closed on all plaintext Roost transport operations.
    let enc_ws = WorkspaceId("ws-encrypted-check".to_string());
    hub.configure_workspace_e2ee(&enc_ws, [0x11; 32], [0x22; 32], &[])
        .unwrap();
    assert!(!hub.roost_is_plaintext_sync_allowed(&enc_ws).unwrap());
    assert_eq!(
        hub.roost_export_local_frames(&enc_ws, "sess-01", 0, 64 * 1024)
            .unwrap_err()
            .kind,
        PortErrorKind::CapabilityUnavailable
    );
    assert_eq!(
        hub.roost_import_remote_frames(&enc_ws, "sess-01", &[b"frame".to_vec()])
            .unwrap_err()
            .kind,
        PortErrorKind::CapabilityUnavailable
    );
    assert_eq!(
        hub.roost_read_sync_index(&enc_ws, "sess-01", "t", b"k")
            .unwrap_err()
            .kind,
        PortErrorKind::CapabilityUnavailable
    );
    assert_eq!(
        hub.roost_cas_sync_index(&enc_ws, "sess-01", "t", b"k", None, b"v")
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
        .roost_export_local_frames(&ws, &sid.0, 0, 256 * 1024)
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
        .roost_export_local_frames(&ws, &sid.0, batch1.next_cursor, 256 * 1024)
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
        .roost_import_remote_frames(&ws, &sid.0, &batch1.frames)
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
        .roost_export_local_frames(&ws, &sid.0, 0, 256 * 1024)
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
        .roost_export_local_frames(&ws, &sid.0, ts_echo_check.next_cursor, 1)
        .unwrap();
    assert_eq!(ts_page1.frames.len(), 1);
    let mut ts_all_frames = ts_page1.frames.clone();
    let mut ts_cur = ts_page1.next_cursor;
    while ts_cur < ts_import.latest_cursor + 100 {
        let next_page = hub_ts_peer
            .roost_export_local_frames(&ws, &sid.0, ts_cur, 256 * 1024)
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

    // Rust imports TS peer's frames -> entries appear under RoomKind::RoostStream ("session-sess-roost-01").
    let rust_import = hub_rust
        .roost_import_remote_frames(&ws, &sid.0, &ts_all_frames)
        .unwrap();
    assert!(rust_import.changed);
    assert!(rust_import.remote_changes_applied);

    // Duplicate re-import must be idempotent (no new change, no spurious notification trigger).
    let rust_dup = hub_rust
        .roost_import_remote_frames(&ws, &sid.0, &ts_all_frames)
        .unwrap();
    assert!(!rust_dup.changed);
    assert!(!rust_dup.remote_changes_applied);

    // Rust export starting after batch1 skips imported Origin::Remote frames with 0 echoed outbound items.
    let rust_no_echo = hub_rust
        .roost_export_local_frames(&ws, &sid.0, batch1.next_cursor, 256 * 1024)
        .unwrap();
    assert!(rust_no_echo.frames.is_empty());

    // Cursor CAS survives hub close/reopen on dir_rust with immutable RoomKind::RoostStream storage key.
    let table = "lody_streams_explicit_cursor_v1";
    let key = b"cursor_key_test1";
    assert!(
        hub_rust
            .roost_cas_sync_index(&ws, &sid.0, table, key, None, b"00000000000000000005")
            .unwrap()
    );
    assert!(
        !hub_rust
            .roost_cas_sync_index(&ws, &sid.0, table, key, None, b"stale")
            .unwrap()
    );
    drop(history_rust);
    drop(repo_rust);
    drop(hub_rust);

    let reopened =
        LoroEngineHub::open_dir(dir_rust.path(), MachineId("m_rust".to_string())).unwrap();
    assert_eq!(
        reopened
            .roost_read_sync_index(&ws, &sid.0, table, key)
            .unwrap(),
        Some(b"00000000000000000005".to_vec())
    );
    let rust_entries = reopened.roost_read_raw_entries(&ws, &sid.0).unwrap();
    assert_eq!(rust_entries.len(), 2);
}
