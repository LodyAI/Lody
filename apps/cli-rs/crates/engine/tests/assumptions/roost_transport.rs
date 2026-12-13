use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_engine::lody_routes::lody_workspace_roost_route;
use lody_engine::roost_transport::{pack_rst1_frames, roost_active_room_key, unpack_rst1_frames};
use lody_engine::{LoroEngineHub, RepoEngineClient, RoostHistoryStore};
use lody_ports::{
    DataPlaneDelta, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, EnginePort, HistoryBlock,
    HistoryPort, HistoryTurnRecord, LocalMachineRegistration, LoroSessionDocMutation, MachineId,
    PortErrorKind, SessionId, TurnId, TurnTerminalOutcome, UserId, WorkspaceId,
};
use loro_repo_engine::ClientRequest;
use loro_repo_types::{
    RoomKey, RoomKind, RoostBatchWrite, RoostBatchWriteOp, RoostPathSegment, RoostQuery,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::BTreeMap;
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

fn roost_room_exists(hub: &LoroEngineHub, ws: &WorkspaceId, room: &RoomKey) -> bool {
    hub.execute(ClientRequest::RoostRead {
        namespace: ws.0.clone(),
        room: room.clone(),
        query: RoostQuery::Changes,
    })
    .is_ok()
}

#[test]
fn roost_transport_preserves_new_and_legacy_rooms_without_migration_or_dual_write() {
    let dir_rust = tempfile::tempdir().unwrap();
    let dir_peer = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("ws-route-check".to_string());
    let mid = MachineId("m-route-roost".to_string());
    let hub_rust = LoroEngineHub::open_dir(dir_rust.path(), mid.clone()).unwrap();
    let hub_peer =
        LoroEngineHub::open_dir(dir_peer.path(), MachineId("m-peer-b".to_string())).unwrap();

    // Verify route matches A1's lody_workspace_roost_route.
    let route = lody_workspace_roost_route(&ws.0);
    assert_eq!(route.kind, RoomKind::RoostStream);
    assert_eq!(route.strip_prefix.as_deref(), Some("session-"));
    assert_eq!(route.stream_id, "ws-route-check:sh:{rest}");
    assert!(!route.skip);

    // 1. New session resolves to canonical {ws}:sh:{sid}, writes/exports/imports without touching legacy.
    let new_sid = "sess-new";
    let canonical_new = RoomKey::new(RoomKind::RoostStream, format!("{}:sh:{new_sid}", ws.0));
    let legacy_new = RoomKey::new(RoomKind::RoostStream, format!("session-{new_sid}"));
    assert_eq!(
        roost_active_room_key(&hub_rust, &ws, new_sid).unwrap(),
        canonical_new
    );

    hub_rust
        .roost_upsert_raw_entry(
            &ws,
            new_sid,
            &json!({
                "id": "turn-new-local-1",
                "role": "user",
                "status": "handled",
                "content": [{ "type": "text", "text": "hello new session" }]
            }),
        )
        .unwrap();
    assert!(roost_room_exists(&hub_rust, &ws, &canonical_new));
    assert!(
        !roost_room_exists(&hub_rust, &ws, &legacy_new),
        "new session must not dual-write into legacy room"
    );

    let new_export = hub_rust
        .roost_export_local_frames(&ws, new_sid, 0, 256 * 1024)
        .unwrap();
    assert!(!new_export.frames.is_empty());

    // Peer B writes a remote completed reply turn + settled queued user turn on canonical new session.
    hub_peer
        .roost_import_remote_frames(&ws, new_sid, &new_export.frames)
        .unwrap();
    hub_peer
        .roost_upsert_raw_entry(
            &ws,
            new_sid,
            &json!({
                "id": "turn-queued-new-done",
                "role": "user",
                "status": "handled",
                "content": [{ "type": "text", "text": "already executed on peer b" }]
            }),
        )
        .unwrap();
    let peer_new_export = hub_peer
        .roost_export_local_frames(&ws, new_sid, 0, 256 * 1024)
        .unwrap();
    assert!(!peer_new_export.frames.is_empty());

    // Enqueue same queued userTurnId locally in control doc mq, import remote completed turn,
    // and assert PromoteFirstQueuedMessage consumes it as stale without re-dispatching.
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            new_sid,
            true,
            &LoroSessionDocMutation::EnqueueMqMessage {
                item: json!({
                    "operationId": "op-new-done",
                    "userTurnId": "turn-queued-new-done",
                    "task": "already executed on peer b",
                    "userId": "u_alice"
                }),
            },
        )
        .unwrap();

    let new_imp = hub_rust
        .roost_import_remote_frames(&ws, new_sid, &peer_new_export.frames)
        .unwrap();
    assert!(new_imp.changed);
    assert!(new_imp.remote_changes_applied);
    assert!(!roost_room_exists(&hub_rust, &ws, &legacy_new));

    let promoted_new = hub_rust
        .mutate_loro_session_doc(
            &ws,
            new_sid,
            true,
            &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                new_turn_id: "turn-fallback-new".to_string(),
                timestamp: "2026-12-13T08:00:00Z".to_string(),
                now_ms: Some(1_760_000_000_000),
            },
        )
        .unwrap();
    assert_eq!(
        promoted_new, None,
        "completed remote turn on new canonical room must not re-dispatch queued item"
    );
    let new_entries = hub_rust.roost_read_raw_entries(&ws, new_sid).unwrap();
    let new_ids: Vec<&str> = new_entries
        .iter()
        .filter_map(|v| v.get("id").and_then(Value::as_str))
        .collect();
    assert_eq!(new_ids, vec!["turn-new-local-1", "turn-queued-new-done"]);

    // 2. Legacy session (pre-upgrade data only in session-{sid}) keeps reading/exporting/importing
    // in session-{sid} without migration or dual-write, and prevents stale queue re-dispatch.
    let legacy_sid = "sess-legacy";
    let canonical_legacy = RoomKey::new(RoomKind::RoostStream, format!("{}:sh:{legacy_sid}", ws.0));
    let legacy_room = RoomKey::new(RoomKind::RoostStream, format!("session-{legacy_sid}"));
    hub_rust
        .ensure_room(&ws, &legacy_room, BTreeMap::new())
        .unwrap();
    let seed_json = serde_json::to_string(&json!({
        "id": "turn-legacy-local-1",
        "role": "user",
        "status": "handled",
        "content": [{ "type": "text", "text": "legacy turn" }]
    }))
    .unwrap();
    drop(
        hub_rust
            .execute(ClientRequest::RoostWriteBatch {
                namespace: ws.0.clone(),
                room: legacy_room.clone(),
                writer_seed_b64: hub_rust.roost_writer_seed_b64().to_string(),
                writes: vec![RoostBatchWrite::Create {
                    parents: Vec::new(),
                    content_json: seed_json,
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
    assert_eq!(
        roost_active_room_key(&hub_rust, &ws, legacy_sid).unwrap(),
        legacy_room
    );

    let legacy_export = hub_rust
        .roost_export_local_frames(&ws, legacy_sid, 0, 256 * 1024)
        .unwrap();
    assert!(!legacy_export.frames.is_empty());

    hub_peer
        .roost_import_remote_frames(&ws, legacy_sid, &legacy_export.frames)
        .unwrap();
    hub_peer
        .roost_upsert_raw_entry(
            &ws,
            legacy_sid,
            &json!({
                "id": "turn-queued-legacy-done",
                "role": "user",
                "status": "handled",
                "content": [{ "type": "text", "text": "remote reply on legacy session" }]
            }),
        )
        .unwrap();
    let peer_legacy_export = hub_peer
        .roost_export_local_frames(&ws, legacy_sid, 0, 256 * 1024)
        .unwrap();

    hub_rust
        .mutate_loro_session_doc(
            &ws,
            legacy_sid,
            true,
            &LoroSessionDocMutation::EnqueueMqMessage {
                item: json!({
                    "operationId": "op-legacy-done",
                    "userTurnId": "turn-queued-legacy-done",
                    "task": "remote reply on legacy session",
                    "userId": "u_alice"
                }),
            },
        )
        .unwrap();

    let legacy_imp = hub_rust
        .roost_import_remote_frames(&ws, legacy_sid, &peer_legacy_export.frames)
        .unwrap();
    assert!(legacy_imp.changed);
    assert!(legacy_imp.remote_changes_applied);
    assert!(
        !roost_room_exists(&hub_rust, &ws, &canonical_legacy),
        "legacy session must keep reading/writing legacy room without migrating or dual-writing canonical"
    );

    let promoted_legacy = hub_rust
        .mutate_loro_session_doc(
            &ws,
            legacy_sid,
            true,
            &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                new_turn_id: "turn-fallback-legacy".to_string(),
                timestamp: "2026-12-13T08:00:00Z".to_string(),
                now_ms: Some(1_760_000_000_000),
            },
        )
        .unwrap();
    assert_eq!(
        promoted_legacy, None,
        "completed remote turn imported into legacy room must prevent queued re-dispatch"
    );

    let legacy_entries = hub_rust.roost_read_raw_entries(&ws, legacy_sid).unwrap();
    let legacy_ids: Vec<&str> = legacy_entries
        .iter()
        .filter_map(|v| v.get("id").and_then(Value::as_str))
        .collect();
    assert_eq!(
        legacy_ids,
        vec!["turn-legacy-local-1", "turn-queued-legacy-done"]
    );

    // Reject non-Roost operations on DataPlaneRoom::RoostStream (:sh: != doc/flock).
    let roost_room = DataPlaneRoom::RoostStream {
        session_id: new_sid.to_string(),
    };
    assert_eq!(
        hub_rust
            .export_room_delta(&ws, &roost_room, None)
            .unwrap_err()
            .kind,
        PortErrorKind::InvalidInput
    );
    assert_eq!(
        hub_rust
            .import_room_delta(
                &ws,
                &roost_room,
                DataPlaneDelta::DocUpdate {
                    data_base64: STANDARD.encode(b"invalid"),
                },
            )
            .unwrap_err()
            .kind,
        PortErrorKind::InvalidInput
    );
    assert_eq!(
        hub_rust
            .flock_get_value(&ws, &roost_room, &["k"])
            .unwrap_err()
            .kind,
        PortErrorKind::InvalidInput
    );

    // Unsupported capability e2eeRoostStreams stays disabled / unadvertised.
    hub_rust
        .register_local_machine(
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
    let caps = hub_rust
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
    hub_rust
        .configure_workspace_e2ee(&enc_ws, [0x11; 32], [0x22; 32], &[])
        .unwrap();
    assert!(!hub_rust.roost_is_plaintext_sync_allowed(&enc_ws).unwrap());
    assert_eq!(
        hub_rust
            .roost_export_local_frames(&enc_ws, "sess-01", 0, 64 * 1024)
            .unwrap_err()
            .kind,
        PortErrorKind::CapabilityUnavailable
    );
    assert_eq!(
        hub_rust
            .roost_import_remote_frames(&enc_ws, "sess-01", &[b"frame".to_vec()])
            .unwrap_err()
            .kind,
        PortErrorKind::CapabilityUnavailable
    );
    assert_eq!(
        hub_rust
            .roost_read_sync_index(&enc_ws, "sess-01", "t", b"k")
            .unwrap_err()
            .kind,
        PortErrorKind::CapabilityUnavailable
    );
    assert_eq!(
        hub_rust
            .roost_cas_sync_index(&enc_ws, "sess-01", "t", b"k", None, b"v")
            .unwrap_err()
            .kind,
        PortErrorKind::CapabilityUnavailable
    );
}

#[test]
fn roost_rst1_batch_matches_ts_content_v1_vector_and_detects_missing_parent_holes() {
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

    // Out-of-order seq/hole detection: import seq=1 edit before seq=0 create -> has_pending_dependencies = true.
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
        loro_repo_engine::RpcResult::RoostBatch { updates, .. } => updates[0].turn_id_hex.clone(),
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
        .roost_export_local_frames(&ws, sid, 0, 256 * 1024)
        .unwrap()
        .frames;
    assert_eq!(all_frames.len(), 2);

    // Import only frame[1] (seq=1) first -> must report pending dependencies (hole).
    let partial = recv
        .roost_import_remote_frames(&ws, sid, &[all_frames[1].clone()])
        .unwrap();
    assert!(
        partial.has_pending_dependencies,
        "importing seq=1 without seq=0 must surface has_pending_dependencies"
    );

    // Replay complete frames from offset -1 -> hole resolves cleanly and disappears.
    let repaired = recv
        .roost_import_remote_frames(&ws, sid, &all_frames)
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
    let expected_canon = RoomKey::new(RoomKind::RoostStream, format!("{}:sh:{}", ws.0, sid.0));
    assert_eq!(
        roost_active_room_key(&hub_rust, &ws, &sid.0).unwrap(),
        expected_canon
    );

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

    let batch1 = hub_rust
        .roost_export_local_frames(&ws, &sid.0, 0, 256 * 1024)
        .unwrap();
    assert!(!batch1.frames.is_empty());
    assert!(batch1.next_cursor > 0);
    assert!(!batch1.has_more);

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

    let ts_import = hub_ts_peer
        .roost_import_remote_frames(&ws, &sid.0, &batch1.frames)
        .unwrap();
    assert!(ts_import.changed);
    assert!(ts_import.remote_changes_applied);
    assert!(!ts_import.has_pending_dependencies);

    let ts_entries = hub_ts_peer.roost_read_raw_entries(&ws, &sid.0).unwrap();
    assert_eq!(ts_entries.len(), 1);
    assert_eq!(
        ts_entries[0].get("id").and_then(Value::as_str),
        Some("turn_rust_1")
    );

    let ts_echo_check = hub_ts_peer
        .roost_export_local_frames(&ws, &sid.0, 0, 256 * 1024)
        .unwrap();
    assert!(
        ts_echo_check.frames.is_empty(),
        "remote-imported frames must not echo out as Origin::Local"
    );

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

    let rust_import = hub_rust
        .roost_import_remote_frames(&ws, &sid.0, &ts_all_frames)
        .unwrap();
    assert!(rust_import.changed);
    assert!(rust_import.remote_changes_applied);
    assert!(!rust_import.has_pending_dependencies);

    let rust_dup = hub_rust
        .roost_import_remote_frames(&ws, &sid.0, &ts_all_frames)
        .unwrap();
    assert!(!rust_dup.changed);
    assert!(!rust_dup.remote_changes_applied);

    let rust_no_echo = hub_rust
        .roost_export_local_frames(&ws, &sid.0, batch1.next_cursor, 256 * 1024)
        .unwrap();
    assert!(rust_no_echo.frames.is_empty());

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
