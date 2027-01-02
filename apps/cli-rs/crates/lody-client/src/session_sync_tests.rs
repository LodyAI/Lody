#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::*;
use crate::rooms::DEFAULT_REMOTE_ID;
use crate::session_sync_recovery::{RoostWindowMergeOutcome, merge_latest_roost_turns_into};
use loro_repo_client::loro_repo_types::{RoomKey, RoomKind};
use std::collections::BTreeSet;

fn plaintext_stub_for(ws: &WorkspaceId) -> Arc<dyn ClientE2eeEngine> {
    let stub = crate::e2ee::PlaintextStubE2eeEngine::new();
    stub.verify_and_pin_mode(ws, &lody_ports::WorkspaceSecurityMode::Plaintext)
        .expect("pin plaintext test workspace");
    Arc::new(stub)
}

type RolePolicyMap = Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceRolePolicy>>>;

fn default_role_policies() -> (RolePolicyMap, Arc<RwLock<WorkspaceRolePolicy>>) {
    (
        Arc::new(RwLock::new(BTreeMap::new())),
        Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
    )
}

#[test]
fn store_bounds_retained_working_sessions_and_respects_reserved_set() {
    let mut store = WorkspaceSessionStore {
        current: Some(SessionId("cur".to_string())),
        reserved: BTreeSet::from([SessionId("res".to_string())]),
        ..Default::default()
    };

    for (idx, name, working) in [
        (1, "w1", true),
        (2, "w2", true),
        (3, "idle-old", false),
        (4, "w3", true),
        (5, "w4", true),
        (6, "res", false),
        (7, "cur", false),
    ] {
        let sid = SessionId(name.to_string());
        let mut st = TrackedSession::new(idx, None, None, false);
        st.synced = true;
        st.is_working = working;
        store.sessions.insert(sid, st);
    }

    let evicted = store.trim_background_retained();
    // `idle-old` (synced + idle, not reserved, not current) AND oldest working `w1` evicted
    assert!(evicted.contains(&SessionId("idle-old".to_string())));
    assert!(evicted.contains(&SessionId("w1".to_string())));
    assert!(!store.sessions.contains_key(&SessionId("w1".to_string())));
    assert!(store.sessions.contains_key(&SessionId("w2".to_string())));
    assert!(store.sessions.contains_key(&SessionId("w3".to_string())));
    assert!(store.sessions.contains_key(&SessionId("w4".to_string())));
    assert!(store.sessions.contains_key(&SessionId("res".to_string())));
    assert!(store.sessions.contains_key(&SessionId("cur".to_string())));

    let (ids, reserved) = store.subscription_lists();
    assert_eq!(ids.first().map(String::as_str), Some("cur"));
    assert_eq!(reserved, vec!["res".to_string()]);
}

#[tokio::test]
async fn refresh_session_fails_closed_on_blocked_sync_without_clobbering_cache() {
    use lody_ports::VirtualClock;
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, RepoError, RpcResult, ServerMessage, decode_json_body,
        encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    let (client_io, server_io) = duplex(256 * 1024);
    let (outbound_tx, mut outbound_rx) = tokio::sync::mpsc::unbounded_channel::<ServerMessage>();
    let srv_task = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let writer_task = tokio::spawn(async move {
            while let Some(msg) = outbound_rx.recv().await {
                if let Ok(frame) = encode_length_prefixed(&msg)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
                {
                    break;
                }
            }
        });

        let mut tx_seq = 1u64;
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let req_id = env.req_id;
            let reply = match env.request {
                ClientRequest::SyncRooms { .. } => {
                    tx_seq += 1;
                    ServerMessage::Ok {
                        req_id,
                        data: RpcResult::SyncReport {
                            tx_id: TxId(tx_seq),
                            pushed_frames: 0,
                            pulled_frames: 0,
                            blocked_rooms: 1,
                            receiving_held: false,
                        },
                    }
                }
                ClientRequest::DocRead { .. } => ServerMessage::Err {
                    req_id,
                    error: RepoError::RoomNotFound(RoomKey::doc("session-s-fail")),
                },
                ClientRequest::RoostRead { .. } => ServerMessage::Err {
                    req_id,
                    error: RepoError::RoomNotFound(RoomKey::new(
                        RoomKind::RoostStream,
                        "ws-r23:sh:s-fail",
                    )),
                },
                _ => {
                    tx_seq += 1;
                    ServerMessage::Ok {
                        req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(tx_seq),
                            room_tx_id: TxId(tx_seq),
                            receiving_held: false,
                        },
                    }
                }
            };
            if outbound_tx.send(reply).is_err() {
                break;
            }
        }
        writer_task.abort();
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(ClientEventBus::new(
        Arc::clone(&clock) as Arc<dyn ClockPort>,
        32,
    ));
    let mut rx = bus.subscribe();
    let ns = repo_client.namespace("ws-r23", NamespaceConfig::default());
    let ws = WorkspaceId("ws-r23".to_string());
    let (role_policies, default_role_policy) = default_role_policies();
    let coord = WorkspaceSessionCoordinator::new(
        ws.clone(),
        ns,
        clock,
        bus,
        plaintext_stub_for(&ws),
        role_policies,
        default_role_policy,
        Arc::new(Mutex::new(1)),
        None,
        true,
    );

    // 1. Local empty + blocked remote sync -> must error and never mark synced/live/sendReady=true.
    let err = coord
        .open_session(
            OpenSessionParams {
                session_id: "s-fail".to_string(),
                history_start: None,
                history_anchor_id: None,
            },
            true,
        )
        .await
        .expect_err("blocked sync on empty session must fail");
    assert_eq!(err.kind, PortErrorKind::Forbidden);

    let (synced, doc_val, _) = coord
        .session_doc_and_roost_snapshot(&SessionId("s-fail".to_string()))
        .expect("tracked session exists");
    assert!(!synced, "failed sync must not mark synced=true");
    assert!(doc_val.is_none(), "failed sync must not populate empty doc");

    let mut saw_error_not_send_ready = false;
    while let Ok(ev) = rx.try_recv() {
        if let ClientEventKind::Runtime { event_json } = ev.kind
            && let Ok(val) = serde_json::from_str::<Value>(&event_json)
            && val["method"] == "session"
        {
            let sess: Value =
                serde_json::from_str(val["payload"]["session"].as_str().expect("session json"))
                    .expect("parse inner session");
            assert_ne!(sess["status"], "live");
            assert_ne!(sess["sendReady"], Value::Bool(true));
            if sess["status"] == "error" && sess["sendReady"] == Value::Bool(false) {
                saw_error_not_send_ready = true;
            }
        }
    }
    assert!(
        saw_error_not_send_ready,
        "expected error session event with sendReady=false"
    );

    // 2. When local cache already exists, subsequent blocked sync must fail WITHOUT overwriting cache.
    let cached_doc = serde_json::json!({
        "history": [{ "id": "u-cached", "role": "user", "status": "complete", "finished": true, "items": [] }]
    });
    coord.set_doc_value_and_flush(&SessionId("s-fail".to_string()), cached_doc.clone());
    let err2 = coord
        .refresh_session(&SessionId("s-fail".to_string()), true, true)
        .await
        .expect_err("blocked sync with existing cache still returns error");
    assert_eq!(err2.kind, PortErrorKind::Forbidden);
    let (_, doc_after, _) = coord
        .session_doc_and_roost_snapshot(&SessionId("s-fail".to_string()))
        .expect("tracked session exists");
    assert_eq!(
        doc_after,
        Some(cached_doc),
        "cached doc must not be overwritten on sync error"
    );

    coord.abort_all();
    srv_task.abort();
}

#[tokio::test]
async fn refresh_session_reads_local_history_on_transport_error_and_restore_continues() {
    use lody_ports::VirtualClock;
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, RepoError, RpcResult, ServerMessage, decode_json_body,
        encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    let (client_io, server_io) = duplex(256 * 1024);
    let (outbound_tx, mut outbound_rx) = tokio::sync::mpsc::unbounded_channel::<ServerMessage>();
    let srv_task = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let writer_task = tokio::spawn(async move {
            while let Some(msg) = outbound_rx.recv().await {
                if let Ok(frame) = encode_length_prefixed(&msg)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
                {
                    break;
                }
            }
        });

        let mut tx_seq = 1u64;
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let req_id = env.req_id;
            let reply = match env.request {
                ClientRequest::SyncRooms { .. } => ServerMessage::Err {
                    req_id,
                    error: RepoError::Storage("remote_transport_offline".into()),
                },
                ClientRequest::DocRead { room, .. } => {
                    if room.id == "session-s-local-ok" {
                        tx_seq += 1;
                        let doc = serde_json::json!({
                            "history": [{
                                "id": "u-local-1",
                                "role": "user",
                                "status": "complete",
                                "finished": true,
                                "items": [{ "type": "text", "text": "Offline cached prompt" }]
                            }]
                        });
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::DocSnapshot {
                                tx_id: TxId(tx_seq),
                                room_tx_id: TxId(tx_seq),
                                value: serde_json::from_value(doc).expect("wire val"),
                            },
                        }
                    } else {
                        ServerMessage::Err {
                            req_id,
                            error: RepoError::RoomNotFound(room),
                        }
                    }
                }
                ClientRequest::RoostRead { room, .. } => ServerMessage::Err {
                    req_id,
                    error: RepoError::RoomNotFound(room),
                },
                _ => {
                    tx_seq += 1;
                    ServerMessage::Ok {
                        req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(tx_seq),
                            room_tx_id: TxId(tx_seq),
                            receiving_held: false,
                        },
                    }
                }
            };
            if outbound_tx.send(reply).is_err() {
                break;
            }
        }
        writer_task.abort();
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(ClientEventBus::new(
        Arc::clone(&clock) as Arc<dyn ClockPort>,
        64,
    ));
    let mut rx = bus.subscribe();
    let ns = repo_client.namespace("ws-r23-offline", NamespaceConfig::default());
    let ws = WorkspaceId("ws-r23-offline".to_string());
    let (role_policies, default_role_policy) = default_role_policies();
    let coord = WorkspaceSessionCoordinator::new(
        ws.clone(),
        ns,
        clock,
        bus,
        plaintext_stub_for(&ws),
        role_policies,
        default_role_policy,
        Arc::new(Mutex::new(1)),
        None,
        true,
    );

    // `s-empty-fail` has no local data + transport error -> fails closed (`error`, `sendReady=false`).
    // `s-local-ok` has local history -> `restore_sessions` must continue past `s-empty-fail`
    // and serve `s-local-ok` as `live` + `sendReady=true` with recorded transport `reason`.
    coord
        .restore_sessions(RestoreSessionSubscriptionsParams {
            ids: vec!["s-empty-fail".to_string(), "s-local-ok".to_string()],
            reserved: Vec::new(),
            current: Some("s-local-ok".to_string()),
            history_start: None,
            history_anchor_id: None,
        })
        .await
        .expect("restore_sessions must not abort on single session failure");

    let (empty_synced, _, _) = coord
        .session_doc_and_roost_snapshot(&SessionId("s-empty-fail".to_string()))
        .expect("empty failing session tracked");
    assert!(!empty_synced);

    let (ok_synced, ok_doc, _) = coord
        .session_doc_and_roost_snapshot(&SessionId("s-local-ok".to_string()))
        .expect("local session tracked");
    assert!(ok_synced, "local history session must become synced");
    assert!(
        ok_doc
            .as_ref()
            .and_then(|d| d["history"].as_array())
            .is_some_and(|a| !a.is_empty()),
        "local doc history must be loaded via ReadMode::LocalOnly"
    );

    let mut saw_local_live = false;
    while let Ok(ev) = rx.try_recv() {
        if let ClientEventKind::Runtime { event_json } = ev.kind
            && let Ok(val) = serde_json::from_str::<Value>(&event_json)
            && val["method"] == "session"
            && val["payload"]["sessionId"] == "s-local-ok"
        {
            let sess: Value =
                serde_json::from_str(val["payload"]["session"].as_str().expect("session json"))
                    .expect("parse inner session");
            if sess["status"] == "live" && sess["sendReady"] == Value::Bool(true) {
                assert!(
                    sess["reason"]
                        .as_str()
                        .is_some_and(|r| r.contains("remote_transport_offline")),
                    "expected transport error reason preserved, got {sess:?}"
                );
                saw_local_live = true;
            }
        }
    }
    assert!(
        saw_local_live,
        "expected s-local-ok to emit live + sendReady=true from local read"
    );

    coord.abort_all();
    srv_task.abort();
}

#[tokio::test]
async fn ensure_workspace_rebinds_session_coordinator_to_promoted_namespace() {
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, RpcResult, ServerMessage, TxId, decode_json_body,
        encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    let (client_io, server_io) = duplex(256 * 1024);
    let saw_remote_sync = Arc::new(AtomicBool::new(false));
    let saw_remote_sync_srv = Arc::clone(&saw_remote_sync);
    let srv_task = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut payload = vec![0u8; len];
            if reader.read_exact(&mut payload).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&payload) else {
                continue;
            };
            let data = match env.request {
                ClientRequest::SyncRooms { remote_id, .. } => {
                    if remote_id.as_deref() == Some(DEFAULT_REMOTE_ID) {
                        saw_remote_sync_srv.store(true, Ordering::SeqCst);
                    }
                    RpcResult::SyncReport {
                        tx_id: TxId(0),
                        pushed_frames: 0,
                        pulled_frames: 0,
                        blocked_rooms: 0,
                        receiving_held: false,
                    }
                }
                ClientRequest::DocRead { .. } | ClientRequest::RoostRead { .. } => {
                    RpcResult::DocSnapshot {
                        tx_id: TxId(0),
                        room_tx_id: TxId(0),
                        value: serde_json::from_value(serde_json::json!({ "history": [] }))
                            .expect("wv"),
                    }
                }
                _ => RpcResult::Ack {
                    tx_id: TxId(0),
                    room_tx_id: TxId(0),
                    receiving_held: false,
                },
            };
            let msg = ServerMessage::Ok {
                req_id: env.req_id,
                data,
            };
            if let Ok(frame) = encode_length_prefixed(&msg) {
                drop(writer.write_all(&frame).await);
            }
        }
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let clock: Arc<dyn ClockPort> = Arc::new(lody_ports::VirtualClock::new(1_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 16));
    let ws = WorkspaceId("ws-promote-sess".to_string());
    let (role_policies, default_role_policy) = default_role_policies();
    let hub = SessionSyncHub::new(
        clock,
        bus,
        plaintext_stub_for(&ws),
        role_policies,
        default_role_policy,
    );
    let sid = SessionId("s-promote".to_string());

    let offline_ns = repo_client.namespace(
        &ws.0,
        NamespaceConfig {
            remote_id: None,
            ..NamespaceConfig::default()
        },
    );
    let coord = hub.ensure_workspace(&ws, offline_ns, None, false);
    coord
        .refresh_session(&sid, true, true)
        .await
        .expect("offline refresh");
    assert!(!saw_remote_sync.load(Ordering::SeqCst));

    let promoted_ns = repo_client.namespace(
        &ws.0,
        NamespaceConfig {
            remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
            ..NamespaceConfig::default()
        },
    );
    let promoted_coord = hub.ensure_workspace(&ws, promoted_ns, None, true);
    assert!(Arc::ptr_eq(&coord, &promoted_coord));
    promoted_coord
        .refresh_session(&sid, true, true)
        .await
        .expect("promoted refresh");
    assert!(
        saw_remote_sync.load(Ordering::SeqCst),
        "promoted session coordinator must switch to promoted_ns and sync remote"
    );

    hub.stop_all();
    srv_task.abort();
}

struct StubEncryptedE2eeEngine {
    mode: WorkspaceSecurityMode,
    state: Mutex<Option<crate::e2ee::E2eeStateV2>>,
    refresh_calls: Arc<std::sync::atomic::AtomicUsize>,
    on_refresh: Option<Box<dyn Fn() + Send + Sync>>,
}

#[async_trait::async_trait]
impl ClientE2eeEngine for StubEncryptedE2eeEngine {
    fn pinned_mode(&self, _workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        Some(self.mode.clone())
    }

    fn verify_and_pin_mode(
        &self,
        _workspace_id: &WorkspaceId,
        _next_mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        Ok(())
    }

    async fn seal_outbound_bytes(
        &self,
        _workspace_id: &WorkspaceId,
        plaintext: &[u8],
    ) -> PortResult<Vec<u8>> {
        Ok(plaintext.to_vec())
    }

    async fn open_inbound_bytes(
        &self,
        _workspace_id: &WorkspaceId,
        payload: &[u8],
    ) -> PortResult<Vec<u8>> {
        Ok(payload.to_vec())
    }

    async fn state_v2(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<Option<crate::e2ee::E2eeStateV2>> {
        Ok(self.state.lock().clone())
    }

    async fn execute_s5_rpc(&self, method: &str, _params: Value) -> PortResult<Value> {
        if method == "e2eeRefresh" {
            self.refresh_calls.fetch_add(1, Ordering::SeqCst);
            if let Some(ref cb) = self.on_refresh {
                cb();
            }
            return Ok(serde_json::json!({ "ok": true }));
        }
        Err(PortError::capability_unavailable("e2ee_engine"))
    }
}

#[tokio::test]
async fn refresh_session_self_heals_transient_unknown_key_and_enforces_upgrade_required() {
    use lody_ports::VirtualClock;
    use loro_repo_client::loro_repo_types::{
        BlockedDirection, BlockedRoomStatus, ClientEnvelope, ClientRequest, ProtectFailureKind,
        RemoteHealthState, RemoteStatus, RpcResult, ServerMessage, TxId, decode_json_body,
        encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use std::sync::atomic::AtomicUsize;
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    let ws = WorkspaceId("ws-e2ee-heal".to_string());
    let sid = SessionId("s-heal".to_string());
    let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid));
    let key_installed = Arc::new(AtomicBool::new(false));
    let key_installed_srv = Arc::clone(&key_installed);
    let ws_srv = ws.0.clone();
    let roost_room_srv = roost_room.clone();

    let (client_io, server_io) = duplex(256 * 1024);
    let srv_task = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let data = match env.request {
                ClientRequest::SyncRooms { .. } => {
                    let blocked = usize::from(!key_installed_srv.load(Ordering::SeqCst));
                    RpcResult::SyncReport {
                        tx_id: TxId(1),
                        pushed_frames: 0,
                        pulled_frames: 1,
                        blocked_rooms: blocked,
                        receiving_held: false,
                    }
                }
                ClientRequest::GetRemoteStatus { .. } => {
                    let blocked_rooms = if key_installed_srv.load(Ordering::SeqCst) {
                        Vec::new()
                    } else {
                        vec![BlockedRoomStatus {
                            room: roost_room_srv.clone(),
                            direction: BlockedDirection::Open,
                            writer: None,
                            kind: ProtectFailureKind::UnknownKey,
                            message: "missing epoch 1".to_string(),
                            open_failures: 1,
                        }]
                    };
                    RpcResult::RemoteStatusSnapshot {
                        statuses: vec![RemoteStatus {
                            namespace: ws_srv.clone(),
                            remote_id: DEFAULT_REMOTE_ID.to_string(),
                            health: if blocked_rooms.is_empty() {
                                RemoteHealthState::Current
                            } else {
                                RemoteHealthState::ProtectionBlocked
                            },
                            paused: false,
                            pending_outbox: 0,
                            unsealed_outbox: 0,
                            sealed_outbox: 0,
                            blocked_rooms,
                            last_error: None,
                            upload_failures: Vec::new(),
                        }],
                    }
                }
                ClientRequest::DocRead { .. } => RpcResult::DocSnapshot {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    value: serde_json::from_value(serde_json::json!({ "history": [] }))
                        .expect("doc"),
                },
                ClientRequest::RoostRead { .. } => RpcResult::DocSnapshot {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    value: serde_json::from_value(serde_json::json!({
                        "data": { "headers": [], "has_more": false }
                    }))
                    .expect("roost"),
                },
                _ => RpcResult::Ack {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    receiving_held: false,
                },
            };
            let msg = ServerMessage::Ok {
                req_id: env.req_id,
                data,
            };
            if let Ok(frame) = encode_length_prefixed(&msg) {
                drop(writer.write_all(&frame).await);
            }
        }
    });

    let refresh_calls = Arc::new(AtomicUsize::new(0));
    let key_installed_cb = Arc::clone(&key_installed);
    let e2ee = Arc::new(StubEncryptedE2eeEngine {
        mode: WorkspaceSecurityMode::Encrypted {
            genesis_hash: "a".repeat(64),
        },
        state: Mutex::new(Some(crate::e2ee::E2eeStateV2::Unlocked {
            workspace_id: ws.clone(),
            genesis_hash: "a".repeat(64),
            epoch: Some(0),
            can_seal_writes: true,
            installed_epochs: vec![0],
            write_grace_deadline_ms: None,
        })),
        refresh_calls: Arc::clone(&refresh_calls),
        on_refresh: Some(Box::new(move || {
            key_installed_cb.store(true, Ordering::SeqCst);
        })),
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 64));
    let mut rx = bus.subscribe();
    let (role_policies, default_role_policy) = default_role_policies();
    let hub = SessionSyncHub::new(
        clock,
        bus,
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        role_policies,
        default_role_policy,
    );
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let coord = hub.ensure_workspace(&ws, ns, None, true);

    // 1. Initial sync sees UnknownKey -> triggers e2eeRefresh -> retries sync -> succeeds live!
    coord
        .open_session(
            OpenSessionParams {
                session_id: sid.0.clone(),
                history_start: None,
                history_anchor_id: None,
            },
            true,
        )
        .await
        .expect("transient UnknownKey should self-heal after e2eeRefresh");
    assert_eq!(
        refresh_calls.load(Ordering::SeqCst),
        1,
        "expected exactly one bounded e2eeRefresh catchup"
    );
    let (synced, _, _) = coord
        .session_doc_and_roost_snapshot(&sid)
        .expect("tracked session");
    assert!(synced);

    // 2. Latching UpgradeRequired must immediately fail closed as offline + refused + sendReady/controlReady=false.
    *e2ee.state.lock() = Some(crate::e2ee::E2eeStateV2::UpgradeRequired {
        workspace_id: ws.clone(),
        upgrade_required: "protocol v99".to_string(),
    });
    let err = coord
        .refresh_session(&sid, true, true)
        .await
        .expect_err("upgrade_required must fail closed");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert_eq!(err.message, "e2ee_upgrade_required");

    let (synced_after, _, _) = coord
        .session_doc_and_roost_snapshot(&sid)
        .expect("tracked session");
    assert!(
        !synced_after,
        "terminal halt must mark synced=false and stop observers"
    );

    let mut saw_offline_refused = false;
    while let Ok(ev) = rx.try_recv() {
        if let ClientEventKind::Runtime { event_json } = ev.kind
            && let Ok(val) = serde_json::from_str::<Value>(&event_json)
            && val["method"] == "session"
        {
            let sess: Value =
                serde_json::from_str(val["payload"]["session"].as_str().expect("session json"))
                    .expect("inner session");
            if sess["status"] == "offline"
                && sess["reason"] == "e2ee_upgrade_required"
                && sess["historySync"]["phase"] == "refused"
                && sess["sendReady"] == Value::Bool(false)
                && sess["controlReady"] == Value::Bool(false)
            {
                saw_offline_refused = true;
            }
        }
    }
    assert!(
        saw_offline_refused,
        "expected offline + e2ee_upgrade_required + refused + sendReady/controlReady=false"
    );

    // 3. Revocation (`Wiped`) must purge decrypted doc/roost caches from RAM.
    *e2ee.state.lock() = Some(crate::e2ee::E2eeStateV2::Wiped {
        workspace_id: ws.clone(),
        wiped_reason: "revoked".to_string(),
    });
    let rev_err = coord
        .refresh_session(&sid, true, true)
        .await
        .expect_err("revoked must fail closed");
    assert_eq!(rev_err.message, "e2ee_device_revoked");
    let (rev_synced, rev_doc, rev_roost) = coord
        .session_doc_and_roost_snapshot(&sid)
        .expect("tracked session");
    assert!(!rev_synced);
    assert!(rev_doc.is_none());
    assert!(rev_roost.is_empty());

    // 4. detach_workspace must abort all observers and evict tracked session state.
    hub.detach_workspace(&ws);
    assert!(hub.get_workspace(&ws).is_none());
    assert!(coord.session_doc_and_roost_snapshot(&sid).is_none());

    srv_task.abort();
}

#[tokio::test]
async fn halt_for_e2ee_fences_inflight_refresh_against_stale_cache_writeback() {
    use lody_ports::VirtualClock;
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, RpcResult, ServerMessage, TxId, decode_json_body,
        encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use std::sync::atomic::AtomicUsize;
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};
    use tokio::sync::Notify;

    let ws = WorkspaceId("ws-halt-fence".to_string());
    let sid = SessionId("s-fence".to_string());
    let entered_roost = Arc::new(Notify::new());
    let release_roost = Arc::new(Notify::new());
    let entered_roost_srv = Arc::clone(&entered_roost);
    let release_roost_srv = Arc::clone(&release_roost);

    let (client_io, server_io) = duplex(256 * 1024);
    let srv_task = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let data = match env.request {
                ClientRequest::SyncRooms { .. } => RpcResult::SyncReport {
                    tx_id: TxId(1),
                    pushed_frames: 0,
                    pulled_frames: 1,
                    blocked_rooms: 0,
                    receiving_held: false,
                },
                ClientRequest::DocRead { .. } => RpcResult::DocSnapshot {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    value: serde_json::from_value(serde_json::json!({
                        "history": [{
                            "id": "secret-turn",
                            "role": "user",
                            "status": "complete",
                            "finished": true,
                            "items": [{ "type": "text", "text": "CONFIDENTIAL" }]
                        }]
                    }))
                    .expect("doc"),
                },
                ClientRequest::RoostRead { query, .. } => {
                    let val = match query {
                        loro_repo_client::loro_repo_types::RoostQuery::Headers {
                            limit, ..
                        } => {
                            if limit > 1 {
                                entered_roost_srv.notify_one();
                                release_roost_srv.notified().await;
                            }
                            serde_json::json!({ "data": { "headers": [], "has_more": false } })
                        }
                        loro_repo_client::loro_repo_types::RoostQuery::IndexScan { .. } => {
                            serde_json::json!({ "data": { "rows": [] } })
                        }
                        loro_repo_client::loro_repo_types::RoostQuery::Events { .. } => {
                            serde_json::json!({ "data": { "events": [], "has_more": false } })
                        }
                        _ => serde_json::json!({ "data": {} }),
                    };
                    RpcResult::DocSnapshot {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        value: serde_json::from_value(val).expect("roost"),
                    }
                }
                _ => RpcResult::Ack {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    receiving_held: false,
                },
            };
            let msg = ServerMessage::Ok {
                req_id: env.req_id,
                data,
            };
            if let Ok(frame) = encode_length_prefixed(&msg) {
                drop(writer.write_all(&frame).await);
            }
        }
    });

    let e2ee = Arc::new(StubEncryptedE2eeEngine {
        mode: WorkspaceSecurityMode::Encrypted {
            genesis_hash: "b".repeat(64),
        },
        state: Mutex::new(Some(crate::e2ee::E2eeStateV2::Unlocked {
            workspace_id: ws.clone(),
            genesis_hash: "b".repeat(64),
            epoch: Some(0),
            can_seal_writes: true,
            installed_epochs: vec![0],
            write_grace_deadline_ms: None,
        })),
        refresh_calls: Arc::new(AtomicUsize::new(0)),
        on_refresh: None,
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 64));
    let (role_policies, default_role_policy) = default_role_policies();
    let hub = SessionSyncHub::new(
        clock,
        bus,
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        role_policies,
        default_role_policy,
    );
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let coord = hub.ensure_workspace(&ws, ns, None, true);

    let coord_open = Arc::clone(&coord);
    let sid_open = sid.0.clone();
    let open_handle = tokio::spawn(async move {
        coord_open
            .open_session(
                OpenSessionParams {
                    session_id: sid_open,
                    history_start: None,
                    history_anchor_id: None,
                },
                true,
            )
            .await
    });

    // Wait until `refresh_session` is deterministically paused mid-flight inside `read_roost_page`.
    entered_roost.notified().await;

    // Trigger concurrent E2EE revocation halt with RAM cache purge BEFORE `refresh_session` commits.
    coord.halt_for_e2ee(
        "e2ee_device_revoked",
        RoostHistorySyncState {
            source: "streams".to_string(),
            phase: "refused".to_string(),
            http_status: Some(403),
            write_blocked: Some(true),
        },
        true,
    );
    release_roost.notify_one();

    let err = open_handle
        .await
        .expect("open task joined")
        .expect_err("halted refresh must abort commit instead of returning Ok");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert_eq!(err.message, "e2ee_device_revoked");

    let (synced, doc_val, roost_turns) = coord
        .session_doc_and_roost_snapshot(&sid)
        .expect("tracked session");
    assert!(!synced, "stale refresh must not mark halted session synced");
    assert!(
        doc_val.is_none(),
        "stale refresh must not repopulate purged decrypted doc cache"
    );
    assert!(
        roost_turns.is_empty(),
        "stale refresh must not repopulate purged roost cache"
    );

    hub.stop_all();
    srv_task.abort();
}

#[tokio::test]
async fn receive_halted_on_roost_read_halts_offline_without_local_fallback() {
    use lody_ports::VirtualClock;
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, RepoError, RpcResult, ServerMessage, TxId, decode_json_body,
        encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use std::sync::atomic::AtomicUsize;
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    let ws = WorkspaceId("ws-recv-halt".to_string());
    let sid = SessionId("s-recv-halt".to_string());
    let roost_reads = Arc::new(AtomicUsize::new(0));
    let roost_reads_srv = Arc::clone(&roost_reads);
    let ws_srv = ws.0.clone();

    let (client_io, server_io) = duplex(256 * 1024);
    let srv_task = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let msg = match env.request {
                ClientRequest::SyncRooms { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::SyncReport {
                        tx_id: TxId(1),
                        pushed_frames: 0,
                        pulled_frames: 0,
                        blocked_rooms: 0,
                        receiving_held: false,
                    },
                },
                ClientRequest::DocRead { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        value: serde_json::from_value(serde_json::json!({ "history": [] }))
                            .expect("doc"),
                    },
                },
                ClientRequest::RoostRead { .. } => {
                    roost_reads_srv.fetch_add(1, Ordering::SeqCst);
                    ServerMessage::Err {
                        req_id: env.req_id,
                        error: RepoError::ReceiveHalted {
                            namespace: ws_srv.clone(),
                        },
                    }
                }
                _ => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        receiving_held: false,
                    },
                },
            };
            if let Ok(frame) = encode_length_prefixed(&msg) {
                drop(writer.write_all(&frame).await);
            }
        }
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 64));
    let mut rx = bus.subscribe();
    let (role_policies, default_role_policy) = default_role_policies();
    let hub = SessionSyncHub::new(
        clock,
        bus,
        plaintext_stub_for(&ws),
        role_policies,
        default_role_policy,
    );
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let coord = hub.ensure_workspace(&ws, ns, None, true);

    let err = coord
        .open_session(
            OpenSessionParams {
                session_id: sid.0.clone(),
                history_start: None,
                history_anchor_id: None,
            },
            true,
        )
        .await
        .expect_err("ReceiveHalted on RoostRead must halt offline");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert_eq!(err.message, "e2ee_upgrade_required");
    assert_eq!(
        roost_reads.load(Ordering::SeqCst),
        1,
        "ReceiveHalted must never fall back to ReadMode::LocalOnly"
    );

    let mut saw_offline_refused = false;
    while let Ok(ev) = rx.try_recv() {
        if let ClientEventKind::Runtime { event_json } = ev.kind
            && let Ok(val) = serde_json::from_str::<Value>(&event_json)
            && val["method"] == "session"
        {
            let sess: Value =
                serde_json::from_str(val["payload"]["session"].as_str().expect("session json"))
                    .expect("inner session");
            if sess["status"] == "offline"
                && sess["reason"] == "e2ee_upgrade_required"
                && sess["historySync"]["phase"] == "refused"
                && sess["sendReady"] == Value::Bool(false)
                && sess["controlReady"] == Value::Bool(false)
            {
                saw_offline_refused = true;
            }
        }
    }
    assert!(
        saw_offline_refused,
        "expected ReceiveHalted to project offline + refused + sendReady/controlReady=false"
    );

    hub.stop_all();
    srv_task.abort();
}

#[test]
fn merge_latest_roost_turns_distinguishes_subsumed_from_discontinuous_reset() {
    fn raw(id: &str, parent: Option<&str>) -> RawRoostTurn {
        RawRoostTurn {
            turn_id: id.to_string(),
            owner_hex: "owner-a".to_string(),
            parents: parent
                .map(|p| vec![(p.to_string(), "0".repeat(64))])
                .unwrap_or_default(),
            next_seq: 1,
            sealed: true,
            sealed_hash: None,
            body_verified: true,
            hash_verified: true,
            content: serde_json::json!({
                "lodyHistory": { "version": "1", "kind": "turn", "businessId": id, "segmentId": "primary" },
                "content": { "id": id, "role": "user", "status": "complete", "finished": true, "items": [] }
            }),
        }
    }

    let mut existing = Vec::new();
    assert_eq!(
        merge_latest_roost_turns_into(&mut existing, vec![raw("t1", None), raw("t2", Some("t1"))]),
        RoostWindowMergeOutcome::DiscontinuousReset
    );

    // Streaming delta covering the same oldest turn `t1` is `Subsumed`, not a discontinuous reset.
    assert_eq!(
        merge_latest_roost_turns_into(
            &mut existing,
            vec![
                raw("t1", None),
                raw("t2", Some("t1")),
                raw("t3", Some("t2")),
            ],
        ),
        RoostWindowMergeOutcome::Subsumed
    );
    assert_eq!(existing.len(), 3);

    // Prepending older turn `t0` and then merging latest `[t2, t3, t4]` yields `Extended` and preserves `t0`.
    prepend_older_roost_turns_into(&mut existing, vec![raw("t0", None)]);
    assert_eq!(
        merge_latest_roost_turns_into(
            &mut existing,
            vec![
                raw("t2", Some("t1")),
                raw("t3", Some("t2")),
                raw("t4", Some("t3")),
            ],
        ),
        RoostWindowMergeOutcome::Extended
    );
    assert_eq!(
        existing
            .iter()
            .map(|t| t.turn_id.as_str())
            .collect::<Vec<_>>(),
        vec!["t0", "t1", "t2", "t3", "t4"]
    );

    // Disjoint window with no overlap or parent chain triggers `DiscontinuousReset`.
    assert_eq!(
        merge_latest_roost_turns_into(
            &mut existing,
            vec![raw("t50", Some("t49")), raw("t51", Some("t50"))],
        ),
        RoostWindowMergeOutcome::DiscontinuousReset
    );
    assert_eq!(
        existing
            .iter()
            .map(|t| t.turn_id.as_str())
            .collect::<Vec<_>>(),
        vec!["t50", "t51"]
    );
}

#[tokio::test]
async fn remote_status_recovery_auto_refreshes_retrying_session_to_ready() {
    exercise_remote_refresh(false).await;
}

#[tokio::test]
async fn first_pull_becomes_ready_when_a_loro_observation_precedes_the_first_roost_page() {
    exercise_remote_refresh(true).await;
}

async fn exercise_remote_refresh(race: bool) {
    use lody_ports::VirtualClock;
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, RemoteHealthState, RemoteStatus, RepoError, RpcResult,
        ServerMessage, TxId, decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};
    use tokio::sync::Notify;

    let ws = WorkspaceId("ws-recover".to_string());
    let sid = SessionId("s-recover".to_string());
    let healthy = Arc::new(AtomicBool::new(race));
    let observer = Arc::new(Mutex::new(None::<Arc<WorkspaceSessionCoordinator>>));
    let observer_srv = observer.clone();
    let sid_srv = sid.clone();
    let healthy_srv = Arc::clone(&healthy);
    let subscribed = Arc::new(Notify::new());
    let subscribed_srv = Arc::clone(&subscribed);
    let ws_srv = ws.0.clone();

    let (client_io, server_io) = duplex(256 * 1024);
    let (outbound_tx, mut outbound_rx) = tokio::sync::mpsc::unbounded_channel::<ServerMessage>();
    let outbound_tx_test = outbound_tx.clone();
    let srv_task = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let writer_task = tokio::spawn(async move {
            while let Some(msg) = outbound_rx.recv().await {
                if let Ok(frame) = encode_length_prefixed(&msg)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
                {
                    break;
                }
            }
        });

        let mut pulled = false;
        let mut version = TxId(1);
        let mut doc = serde_json::json!({"history":[]});
        let mut index_tables: std::collections::HashMap<(String, Vec<u8>), Vec<u8>> =
            std::collections::HashMap::new();
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let req_id = env.req_id;
            let reply = match env.request {
                ClientRequest::SubscribeRemoteStatus { .. } => {
                    subscribed_srv.notify_one();
                    ServerMessage::Ok {
                        req_id,
                        data: RpcResult::RemoteStatusSubscribed {
                            sub_id: 7,
                            statuses: vec![RemoteStatus {
                                namespace: ws_srv.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                health: RemoteHealthState::Retrying,
                                paused: false,
                                pending_outbox: 0,
                                unsealed_outbox: 0,
                                sealed_outbox: 0,
                                blocked_rooms: Vec::new(),
                                last_error: Some("offline".to_string()),
                                upload_failures: Vec::new(),
                            }],
                        },
                    }
                }
                ClientRequest::GetRemoteStatus { .. } => ServerMessage::Ok {
                    req_id,
                    data: RpcResult::RemoteStatusSnapshot {
                        statuses: vec![RemoteStatus {
                            namespace: ws_srv.clone(),
                            remote_id: DEFAULT_REMOTE_ID.to_string(),
                            health: if healthy_srv.load(Ordering::SeqCst) {
                                RemoteHealthState::Current
                            } else {
                                RemoteHealthState::Retrying
                            },
                            paused: false,
                            pending_outbox: 0,
                            unsealed_outbox: 0,
                            sealed_outbox: 0,
                            blocked_rooms: Vec::new(),
                            last_error: None,
                            upload_failures: Vec::new(),
                        }],
                    },
                },
                ClientRequest::SyncRooms { .. } => {
                    pulled = true;
                    if healthy_srv.load(Ordering::SeqCst) {
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::SyncReport {
                                tx_id: TxId(2),
                                pushed_frames: 0,
                                pulled_frames: 0,
                                blocked_rooms: 0,
                                receiving_held: false,
                            },
                        }
                    } else {
                        ServerMessage::Err {
                            req_id,
                            error: RepoError::Storage("temporary_offline".into()),
                        }
                    }
                }
                ClientRequest::DocRead { .. } => ServerMessage::Ok {
                    req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: version,
                        room_tx_id: version,
                        value: serde_json::from_value(doc.clone()).expect("doc"),
                    },
                },
                ClientRequest::RoostCompareAndWriteIndex {
                    expected, changes, ..
                } => {
                    use base64::Engine as _;
                    use base64::engine::general_purpose::STANDARD;
                    let matched = expected.iter().all(|exp| {
                        let k = STANDARD.decode(&exp.key_b64).unwrap_or_default();
                        let exp_v = exp
                            .value_b64
                            .as_deref()
                            .map(|b| STANDARD.decode(b).unwrap_or_default());
                        index_tables.get(&(exp.table.clone(), k)) == exp_v.as_ref()
                    });
                    if matched {
                        for ch in changes {
                            let k = STANDARD.decode(&ch.key_b64).unwrap_or_default();
                            match ch.value_b64 {
                                Some(b) => {
                                    let v = STANDARD.decode(b).unwrap_or_default();
                                    index_tables.insert((ch.table, k), v);
                                }
                                None => {
                                    index_tables.remove(&(ch.table, k));
                                }
                            }
                        }
                    }
                    ServerMessage::Ok {
                        req_id,
                        data: RpcResult::RoostIndexCas {
                            committed: matched,
                            tx_id: TxId(2),
                        },
                    }
                }
                ClientRequest::RoostRead { query, .. } => {
                    use base64::Engine as _;
                    use base64::engine::general_purpose::STANDARD;
                    let turn_id = "00000000000000000000000000000001";
                    let val = match query {
                        RoostQuery::Headers { .. } => {
                            // Headers are read after the baseline. Deliver one newer
                            // local observation before allowing the page to commit.
                            if pulled && let Some(coord) = observer_srv.lock().take() {
                                version = TxId(2);
                                doc = serde_json::json!({"history":[{"role":"user","id":"loro","items":[{"type":"text","text":"new"}]}]});
                                coord
                                    .store
                                    .lock()
                                    .sessions
                                    .get_mut(&sid_srv)
                                    .unwrap()
                                    .install_display(doc.clone(), Some(version));
                            }
                            serde_json::json!({
                                "data": {
                                    "headers": [{ "header": { "turn_id": turn_id } }],
                                    "has_more": false
                                }
                            })
                        }
                        RoostQuery::Events { after, .. } => {
                            let after_u = after.parse::<u64>().unwrap_or(0);
                            let events = if after_u == 0 {
                                vec![serde_json::json!({
                                    "cursor": "1",
                                    "change": {
                                        "kind": "changed",
                                        "turn_id": turn_id
                                    }
                                })]
                            } else {
                                Vec::new()
                            };
                            serde_json::json!({
                                "data": {
                                    "events": events,
                                    "next_cursor": "1",
                                    "has_more": false
                                }
                            })
                        }
                        RoostQuery::IndexRead { keys } => {
                            let values_b64: Vec<serde_json::Value> = keys
                                .iter()
                                .map(|k| {
                                    let raw_k = STANDARD.decode(&k.key_b64).unwrap_or_default();
                                    match index_tables.get(&(k.table.clone(), raw_k)) {
                                        Some(v) => serde_json::Value::String(STANDARD.encode(v)),
                                        None => serde_json::Value::Null,
                                    }
                                })
                                .collect();
                            serde_json::json!({ "data": { "values_b64": values_b64 } })
                        }
                        RoostQuery::IndexScan {
                            table,
                            start_b64,
                            end_b64,
                            reverse,
                            limit,
                        } => {
                            let start = start_b64.and_then(|s| STANDARD.decode(s).ok());
                            let end = end_b64.and_then(|e| STANDARD.decode(e).ok());
                            let mut entries: Vec<_> = index_tables
                                .iter()
                                .filter(|((t, k), _)| {
                                    t == &table
                                        && start
                                            .as_ref()
                                            .is_none_or(|s| k.as_slice() >= s.as_slice())
                                        && end.as_ref().is_none_or(|e| k.as_slice() < e.as_slice())
                                })
                                .collect();
                            entries.sort_by(|((_, k1), _), ((_, k2), _)| k1.cmp(k2));
                            if reverse {
                                entries.reverse();
                            }
                            let rows: Vec<_> = entries
                                .into_iter()
                                .take(limit)
                                .map(|((_, k), v)| {
                                    serde_json::json!({
                                        "key_b64": STANDARD.encode(k),
                                        "value_b64": STANDARD.encode(v)
                                    })
                                })
                                .collect();
                            serde_json::json!({ "data": { "rows": rows } })
                        }
                        RoostQuery::Turns { .. } => serde_json::json!({
                            "data": {
                                "turns": [{
                                    "status": "found",
                                    "turn": {
                                        "turn_id": turn_id,
                                        "owner": "owner-a",
                                        "parents": [],
                                        "sealed": true,
                                        "body_verified": true,
                                        "hash_verified": true,
                                        "content": {
                                            "lodyHistory": {
                                                "version": "1",
                                                "kind": "message",
                                                "businessId": "u-1",
                                                "segmentId": "primary"
                                            },
                                            "content": {
                                                "id": "u-1",
                                                "role": "user",
                                                "status": "complete",
                                                "finished": true,
                                                "items": [{ "type": "text", "text": "hello" }]
                                            }
                                        }
                                    }
                                }]
                            }
                        }),
                        _ => serde_json::json!({ "data": {} }),
                    };
                    ServerMessage::Ok {
                        req_id,
                        data: RpcResult::DocSnapshot {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            value: serde_json::from_value(val).expect("roost"),
                        },
                    }
                }
                _ => ServerMessage::Ok {
                    req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        receiving_held: false,
                    },
                },
            };
            if outbound_tx.send(reply).is_err() {
                break;
            }
        }
        writer_task.abort();
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 64));
    let mut rx = bus.subscribe();
    let (role_policies, default_role_policy) = default_role_policies();
    let hub = SessionSyncHub::new(
        clock,
        bus,
        plaintext_stub_for(&ws),
        role_policies,
        default_role_policy,
    );
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let coord = hub.ensure_workspace(&ws, ns, None, true);
    subscribed.notified().await;

    if race {
        coord
            .store
            .lock()
            .sessions
            .insert(sid.clone(), TrackedSession::new(1, None, None, false));
        *observer.lock() = Some(coord.clone());
        coord.refresh_session(&sid, true, true).await.unwrap();
        assert!(observer.lock().is_none());
        {
            let store = coord.store.lock();
            let st = &store.sessions[&sid];
            assert!(
                st.synced,
                "a newer local observation must not discard remote readiness"
            );
            assert_eq!(st.status, "live");
            assert_eq!(st.roost_sync_state.phase, "ready");
            assert_eq!(st.doc_value.as_ref().unwrap()["history"][0]["id"], "loro");
            assert!(
                st.roost_has_more.is_some(),
                "the first Roost page must be applied"
            );
        }
        hub.stop_all();
        srv_task.abort();
        return;
    }

    // 1. Initial open fails remote sync -> serves local cached Roost turn in `retrying` with `sendReady=false`.
    coord
        .open_session(
            OpenSessionParams {
                session_id: sid.0.clone(),
                history_start: None,
                history_anchor_id: None,
            },
            true,
        )
        .await
        .expect("cached roost session opens locally in retrying state");

    let mut saw_retrying = false;
    while let Ok(ev) = rx.try_recv() {
        if let ClientEventKind::Runtime { event_json } = ev.kind
            && let Ok(val) = serde_json::from_str::<Value>(&event_json)
            && val["method"] == "session"
        {
            let sess: Value =
                serde_json::from_str(val["payload"]["session"].as_str().expect("session json"))
                    .expect("inner session");
            if sess["historySync"]["phase"] == "retrying" && sess["sendReady"] == Value::Bool(false)
            {
                saw_retrying = true;
            }
        }
    }
    assert!(
        saw_retrying,
        "expected Roost session in retrying phase to gate sendReady=false"
    );

    // 2. Connectivity recovers -> RemoteStatusPatch(Current) auto-refreshes session back to `ready` + `sendReady=true`.
    healthy.store(true, Ordering::SeqCst);
    outbound_tx_test
        .send(ServerMessage::RemoteStatusPatch {
            sub_id: 7,
            statuses: vec![RemoteStatus {
                namespace: ws.0.clone(),
                remote_id: DEFAULT_REMOTE_ID.to_string(),
                health: RemoteHealthState::Current,
                paused: false,
                pending_outbox: 0,
                unsealed_outbox: 0,
                sealed_outbox: 0,
                blocked_rooms: Vec::new(),
                last_error: None,
                upload_failures: Vec::new(),
            }],
        })
        .expect("push remote status recovery patch");

    let recovered = tokio::time::timeout(Duration::from_secs(5), async {
        while let Ok(ev) = rx.recv().await {
            if let ClientEventKind::Runtime { event_json } = ev.kind
                && let Ok(val) = serde_json::from_str::<Value>(&event_json)
                && val["method"] == "session"
            {
                let sess: Value =
                    serde_json::from_str(val["payload"]["session"].as_str().expect("session json"))
                        .expect("inner session");
                if sess["historySync"]["phase"] == "ready" && sess["sendReady"] == Value::Bool(true)
                {
                    return true;
                }
            }
        }
        false
    })
    .await
    .expect("timed out waiting for auto-recovery session event");
    assert!(
        recovered,
        "expected remote_status recovery to transition retrying session back to ready + sendReady=true"
    );

    hub.stop_all();
    srv_task.abort();
}

#[tokio::test]
async fn catching_up_to_current_status_patches_do_not_loop_retrying_session() {
    use lody_ports::VirtualClock;
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, RemoteHealthState, RemoteStatus, RepoError, RpcResult,
        ServerMessage, TxId, decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use std::sync::atomic::AtomicUsize;
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};
    use tokio::sync::Notify;

    let ws = WorkspaceId("ws-no-loop".to_string());
    let sid = SessionId("s-no-loop".to_string());
    let sync_calls = Arc::new(AtomicUsize::new(0));
    let sync_calls_srv = Arc::clone(&sync_calls);
    let subscribed = Arc::new(Notify::new());
    let subscribed_srv = Arc::clone(&subscribed);
    let ws_srv = ws.0.clone();

    let (client_io, server_io) = duplex(256 * 1024);
    let (outbound_tx, mut outbound_rx) = tokio::sync::mpsc::unbounded_channel::<ServerMessage>();
    let outbound_tx_srv = outbound_tx.clone();
    let outbound_tx_test = outbound_tx;
    let srv_task = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let writer_task = tokio::spawn(async move {
            while let Some(msg) = outbound_rx.recv().await {
                if let Ok(frame) = encode_length_prefixed(&msg)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
                {
                    break;
                }
            }
        });

        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let req_id = env.req_id;
            let reply = match env.request {
                ClientRequest::SubscribeRemoteStatus { .. } => {
                    subscribed_srv.notify_one();
                    ServerMessage::Ok {
                        req_id,
                        data: RpcResult::RemoteStatusSubscribed {
                            sub_id: 9,
                            statuses: vec![RemoteStatus {
                                namespace: ws_srv.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                health: RemoteHealthState::Current,
                                paused: false,
                                pending_outbox: 0,
                                unsealed_outbox: 0,
                                sealed_outbox: 0,
                                blocked_rooms: Vec::new(),
                                last_error: None,
                                upload_failures: Vec::new(),
                            }],
                        },
                    }
                }
                ClientRequest::SyncRooms { .. } => {
                    sync_calls_srv.fetch_add(1, Ordering::SeqCst);
                    // Simulate loro-repo-engine emitting `CatchingUp -> Current` while the initial
                    // sync returns a transient transport failure so the cached session opens in
                    // `retrying` (`INV-2`).
                    for health in [RemoteHealthState::CatchingUp, RemoteHealthState::Current] {
                        drop(outbound_tx_srv.send(ServerMessage::RemoteStatusPatch {
                            sub_id: 9,
                            statuses: vec![RemoteStatus {
                                namespace: ws_srv.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                health,
                                paused: false,
                                pending_outbox: 0,
                                unsealed_outbox: 0,
                                sealed_outbox: 0,
                                blocked_rooms: Vec::new(),
                                last_error: None,
                                upload_failures: Vec::new(),
                            }],
                        }));
                    }
                    ServerMessage::Err {
                        req_id,
                        error: RepoError::Storage("transient_sync_503".into()),
                    }
                }
                ClientRequest::DocRead { .. } => ServerMessage::Ok {
                    req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        value: serde_json::from_value(serde_json::json!({
                            "history": [{
                                "id": "u-cached",
                                "role": "user",
                                "status": "complete",
                                "finished": true,
                                "items": [{ "type": "text", "text": "cached" }]
                            }]
                        }))
                        .expect("doc"),
                    },
                },
                ClientRequest::RoostRead { .. } => ServerMessage::Ok {
                    req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        value: serde_json::from_value(serde_json::json!({
                            "data": { "headers": [], "has_more": false }
                        }))
                        .expect("roost"),
                    },
                },
                _ => ServerMessage::Ok {
                    req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        receiving_held: false,
                    },
                },
            };
            if outbound_tx_srv.send(reply).is_err() {
                break;
            }
        }
        writer_task.abort();
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 64));
    let (role_policies, default_role_policy) = default_role_policies();
    let hub = SessionSyncHub::new(
        clock,
        bus,
        plaintext_stub_for(&ws),
        role_policies,
        default_role_policy,
    );
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let coord = hub.ensure_workspace(&ws, ns, None, true);
    subscribed.notified().await;

    coord
        .open_session(
            OpenSessionParams {
                session_id: sid.0.clone(),
                history_start: None,
                history_anchor_id: None,
            },
            true,
        )
        .await
        .expect("cached doc opens in retrying after transient SyncRooms error");

    // Pump additional `CatchingUp -> Current` patches and yield so observer processes them.
    for health in [
        RemoteHealthState::CatchingUp,
        RemoteHealthState::Current,
        RemoteHealthState::CatchingUp,
        RemoteHealthState::Current,
    ] {
        outbound_tx_test
            .send(ServerMessage::RemoteStatusPatch {
                sub_id: 9,
                statuses: vec![RemoteStatus {
                    namespace: ws.0.clone(),
                    remote_id: DEFAULT_REMOTE_ID.to_string(),
                    health,
                    paused: false,
                    pending_outbox: 0,
                    unsealed_outbox: 0,
                    sealed_outbox: 0,
                    blocked_rooms: Vec::new(),
                    last_error: None,
                    upload_failures: Vec::new(),
                }],
            })
            .expect("send CatchingUp/Current patch");
    }
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }

    assert_eq!(
        sync_calls.load(Ordering::SeqCst),
        1,
        "CatchingUp -> Current without an explicit degraded transition must never trigger a refresh loop"
    );

    hub.stop_all();
    srv_task.abort();
}

#[tokio::test]
async fn halt_all_for_logout_clears_local_owner_hex_and_purges_decrypted_session_caches() {
    use lody_ports::VirtualClock;
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use tokio::io::duplex;

    let ws = WorkspaceId("ws-logout-purge".to_string());
    let sid = SessionId("s-logout-purge".to_string());
    let (client_io, server_io) = duplex(1024);
    drop(server_io);
    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 64));
    let (role_policies, default_role_policy) = default_role_policies();
    let hub = SessionSyncHub::new(
        clock,
        bus,
        plaintext_stub_for(&ws),
        role_policies,
        default_role_policy,
    );
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let coord = hub.ensure_workspace(&ws, ns, None, true);
    *coord.local_owner_hex.write() = Some("a".repeat(64));
    {
        let mut store = coord.store.lock();
        let st = store
            .sessions
            .entry(sid.clone())
            .or_insert_with(|| TrackedSession::new(1, None, None, false));
        st.doc_value = Some(serde_json::json!({ "history": [{ "id": "secret-1" }] }));
        st.synced = true;
    }

    hub.halt_all_for_logout();

    assert!(
        coord.local_owner_hex.read().is_none(),
        "logout halt must clear cached local_owner_hex"
    );
    let (synced, doc_val, roost_turns) = coord
        .session_doc_and_roost_snapshot(&sid)
        .expect("tracked session");
    assert!(!synced);
    assert!(
        doc_val.is_none(),
        "logout halt must purge decrypted doc cache"
    );
    assert!(roost_turns.is_empty(), "logout halt must purge roost cache");
}

#[tokio::test]
async fn ensure_local_owner_hex_fences_inflight_seed_fetch_against_concurrent_logout() {
    use async_trait::async_trait;
    use base64::Engine as _;
    use lody_ports::{VirtualClock, WorkspaceSecurityMode};
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use tokio::io::duplex;
    use tokio::sync::Notify;

    struct SlowSeedE2eeEngine {
        entered: Arc<Notify>,
        release: Arc<Notify>,
        owner_b64: String,
    }

    #[async_trait]
    impl crate::e2ee::ClientE2eeEngine for SlowSeedE2eeEngine {
        fn engine_mode_name(&self) -> &'static str {
            "test_slow_seed"
        }
        fn workspace_security_mode(&self, _: &WorkspaceId) -> WorkspaceSecurityMode {
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: "aa".repeat(32),
            }
        }
        fn pinned_mode(&self, ws: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
            Some(self.workspace_security_mode(ws))
        }
        fn verify_and_pin_mode(
            &self,
            _: &WorkspaceId,
            _: &WorkspaceSecurityMode,
        ) -> lody_ports::PortResult<()> {
            Ok(())
        }
        async fn open_inbound_bytes(
            &self,
            _: &WorkspaceId,
            bytes: &[u8],
        ) -> lody_ports::PortResult<Vec<u8>> {
            Ok(bytes.to_vec())
        }
        async fn seal_outbound_bytes(
            &self,
            _: &WorkspaceId,
            bytes: &[u8],
        ) -> lody_ports::PortResult<Vec<u8>> {
            Ok(bytes.to_vec())
        }
        async fn execute_e2ee_command(
            &self,
            _: &WorkspaceId,
            _: &str,
            _: serde_json::Value,
        ) -> lody_ports::PortResult<crate::port::ClientReply> {
            Ok(crate::port::ClientReply::Json {
                schema_version: 1,
                data: serde_json::json!({}),
            })
        }
        async fn execute_s5_rpc(
            &self,
            method: &str,
            _: serde_json::Value,
        ) -> lody_ports::PortResult<serde_json::Value> {
            if method == crate::e2ee_runtime::ROOST_WRITER_OWNER {
                self.entered.notify_one();
                self.release.notified().await;
                return Ok(serde_json::json!({ "ownerB64": self.owner_b64 }));
            }
            Ok(serde_json::json!({}))
        }
    }

    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let owner_b64 = base64::engine::general_purpose::STANDARD.encode([0x42u8; 32]);
    let e2ee = Arc::new(SlowSeedE2eeEngine {
        entered: Arc::clone(&entered),
        release: Arc::clone(&release),
        owner_b64,
    });

    let ws = WorkspaceId("ws-c35-fence".to_string());
    let (client_io, server_io) = duplex(1024);
    drop(server_io);
    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 64));
    let (role_policies, default_role_policy) = default_role_policies();
    let hub = SessionSyncHub::new(clock, bus, e2ee, role_policies, default_role_policy);
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let coord = hub.ensure_workspace(&ws, ns, None, true);

    // Start ensure_local_owner_hex in flight, wait until it enters ROOST_WRITER_OWNER,
    // fire halt_all_for_logout() mid-flight, then release ROOST_WRITER_OWNER.
    let coord_c = Arc::clone(&coord);
    let task = tokio::spawn(async move {
        coord_c.ensure_local_owner_hex().await;
    });
    entered.notified().await;
    hub.halt_all_for_logout();
    release.notify_one();
    task.await.expect("join ensure_local_owner_hex");

    assert!(
        coord.roost_projection_options().local_owner_hex.is_none(),
        "C3-5: in-flight ensure_local_owner_hex must NOT write stale owner_hex after logout halt"
    );
}

#[tokio::test]
async fn req_sync_01_foreground_open_session_completes_under_200ms_while_background_stalls() {
    use lody_ports::VirtualClock;
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, RpcResult, ServerMessage, TxId, decode_json_body,
        encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    let ws = WorkspaceId("ws-sync-01".to_string());
    let bg_entered = Arc::new(tokio::sync::Notify::new());
    let bg_release = Arc::new(tokio::sync::Notify::new());
    let bg_entered_srv = Arc::clone(&bg_entered);
    let bg_release_srv = Arc::clone(&bg_release);

    let (client_io, server_io) = duplex(128 * 1024);
    let srv_task = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<ServerMessage>();
        let writer_task = tokio::spawn(async move {
            while let Some(msg) = rx.recv().await {
                if let Ok(frame) = encode_length_prefixed(&msg)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
                {
                    break;
                }
            }
        });
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let tx_c = tx.clone();
            let bg_entered_c = Arc::clone(&bg_entered_srv);
            let bg_release_c = Arc::clone(&bg_release_srv);
            tokio::spawn(async move {
                let req_id = env.req_id;
                let data = match env.request {
                    ClientRequest::SyncRooms { rooms, .. } => {
                        let is_bg = rooms.iter().any(|r| r.id.contains("s-bg"));
                        if is_bg {
                            bg_entered_c.notify_one();
                            bg_release_c.notified().await;
                        }
                        RpcResult::SyncReport {
                            tx_id: TxId(1),
                            pushed_frames: 0,
                            pulled_frames: 0,
                            blocked_rooms: 0,
                            receiving_held: false,
                        }
                    }
                    ClientRequest::DocRead { .. } => RpcResult::DocSnapshot {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        value: serde_json::from_value(serde_json::json!({ "history": [] }))
                            .expect("doc"),
                    },
                    ClientRequest::RoostRead { .. } => RpcResult::DocSnapshot {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        value: serde_json::from_value(serde_json::json!({
                            "data": { "headers": [], "has_more": false, "rows": [] }
                        }))
                        .expect("roost"),
                    },
                    _ => RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        receiving_held: false,
                    },
                };
                drop(tx_c.send(ServerMessage::Ok { req_id, data }));
            });
        }
        writer_task.abort();
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 64));
    let (role_policies, default_role_policy) = default_role_policies();
    let hub = SessionSyncHub::new(
        clock,
        bus,
        plaintext_stub_for(&ws),
        role_policies,
        default_role_policy,
    );
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let coord = hub.ensure_workspace(&ws, ns, None, true);

    let coord_bg = Arc::clone(&coord);
    let bg_task = tokio::spawn(async move {
        coord_bg
            .open_session(
                OpenSessionParams {
                    session_id: "s-bg".to_string(),
                    history_start: None,
                    history_anchor_id: None,
                },
                true,
            )
            .await
    });
    bg_entered.notified().await;

    // While `s-bg` is stalled indefinitely inside SyncRooms, foreground `s-fg` MUST finish <200ms!
    let fg_res = tokio::time::timeout(
        std::time::Duration::from_millis(200),
        coord.open_session(
            OpenSessionParams {
                session_id: "s-fg".to_string(),
                history_start: None,
                history_anchor_id: None,
            },
            true,
        ),
    )
    .await
    .expect(
        "foreground open_session must not be head-of-line blocked by stalled background session",
    );
    fg_res.expect("foreground open_session succeeds");

    bg_release.notify_one();
    bg_task
        .await
        .expect("bg task joined")
        .expect("bg open completes once released");
    hub.stop_all();
    srv_task.abort();
}

#[tokio::test]
async fn req_sync_02_sibling_protection_blocked_zero_spin_and_degraded_to_healthy_epoch_catches_up()
{
    use lody_ports::VirtualClock;
    use loro_repo_client::loro_repo_types::{
        BlockedDirection, BlockedRoomStatus, ClientEnvelope, ClientRequest, ProtectFailureKind,
        RemoteHealthState, RemoteStatus, RepoError, RpcResult, ServerMessage, TxId,
        decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use std::sync::atomic::AtomicUsize;
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    let ws = WorkspaceId("ws-sync-02".to_string());
    let sid = SessionId("s-target".to_string());
    let sync_calls = Arc::new(AtomicUsize::new(0));
    let sync_calls_srv = Arc::clone(&sync_calls);
    let fail_first = Arc::new(AtomicBool::new(true));
    let fail_first_srv = Arc::clone(&fail_first);
    let first_sync_entered = Arc::new(tokio::sync::Notify::new());
    let first_sync_entered_srv = Arc::clone(&first_sync_entered);
    let release_first_sync = Arc::new(tokio::sync::Notify::new());
    let release_first_sync_srv = Arc::clone(&release_first_sync);
    let second_sync_done = Arc::new(tokio::sync::Notify::new());
    let second_sync_done_srv = Arc::clone(&second_sync_done);
    let subscribed = Arc::new(tokio::sync::Notify::new());
    let subscribed_srv = Arc::clone(&subscribed);

    let (client_io, server_io) = duplex(128 * 1024);
    let (outbound_tx, mut outbound_rx) = tokio::sync::mpsc::unbounded_channel::<ServerMessage>();
    let outbound_tx_test = outbound_tx.clone();
    let ws_srv = ws.0.clone();

    let srv_task = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let writer_task = tokio::spawn(async move {
            while let Some(msg) = outbound_rx.recv().await {
                if let Ok(frame) = encode_length_prefixed(&msg)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
                {
                    break;
                }
            }
        });
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let tx_c = outbound_tx.clone();
            let ws_c = ws_srv.clone();
            let sync_calls_c = Arc::clone(&sync_calls_srv);
            let fail_first_c = Arc::clone(&fail_first_srv);
            let first_entered_c = Arc::clone(&first_sync_entered_srv);
            let release_first_c = Arc::clone(&release_first_sync_srv);
            let second_done_c = Arc::clone(&second_sync_done_srv);
            let subscribed_c = Arc::clone(&subscribed_srv);
            tokio::spawn(async move {
                let req_id = env.req_id;
                let reply = match env.request {
                    ClientRequest::SubscribeRemoteStatus { .. } => {
                        subscribed_c.notify_one();
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::RemoteStatusSubscribed {
                                sub_id: 11,
                                statuses: vec![RemoteStatus {
                                    namespace: ws_c,
                                    remote_id: DEFAULT_REMOTE_ID.to_string(),
                                    health: RemoteHealthState::Retrying,
                                    paused: false,
                                    pending_outbox: 0,
                                    unsealed_outbox: 0,
                                    sealed_outbox: 0,
                                    blocked_rooms: Vec::new(),
                                    last_error: Some("degraded".to_string()),
                                    upload_failures: Vec::new(),
                                }],
                            },
                        }
                    }
                    ClientRequest::SyncRooms { .. } => {
                        let n = sync_calls_c.fetch_add(1, Ordering::SeqCst) + 1;
                        if n == 1 && fail_first_c.swap(false, Ordering::SeqCst) {
                            first_entered_c.notify_one();
                            release_first_c.notified().await;
                            ServerMessage::Err {
                                req_id,
                                error: RepoError::Storage("transient_error".into()),
                            }
                        } else {
                            second_done_c.notify_one();
                            ServerMessage::Ok {
                                req_id,
                                data: RpcResult::SyncReport {
                                    tx_id: TxId(2),
                                    pushed_frames: 0,
                                    pulled_frames: 0,
                                    blocked_rooms: 0,
                                    receiving_held: false,
                                },
                            }
                        }
                    }
                    ClientRequest::DocRead { .. } => ServerMessage::Ok {
                        req_id,
                        data: RpcResult::DocSnapshot {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            value: serde_json::from_value(serde_json::json!({
                                "history": [{ "id": "u-1", "role": "user", "status": "handled", "items": [{ "type": "text", "text": "hi" }] }]
                            }))
                            .expect("doc"),
                        },
                    },
                    ClientRequest::RoostRead { .. } => ServerMessage::Ok {
                        req_id,
                        data: RpcResult::DocSnapshot {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            value: serde_json::from_value(serde_json::json!({
                                "data": { "headers": [], "has_more": false, "rows": [] }
                            }))
                            .expect("roost"),
                        },
                    },
                    _ => ServerMessage::Ok {
                        req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            receiving_held: false,
                        },
                    },
                };
                drop(tx_c.send(reply));
            });
        }
        writer_task.abort();
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 64));
    let (role_policies, default_role_policy) = default_role_policies();
    let hub = SessionSyncHub::new(
        clock,
        bus,
        plaintext_stub_for(&ws),
        role_policies,
        default_role_policy,
    );
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let coord = hub.ensure_workspace(&ws, ns, None, true);
    subscribed.notified().await;

    // 1. Start open_session; pause it mid-flight inside the failing SyncRooms.
    let coord_open = Arc::clone(&coord);
    let sid_open = sid.0.clone();
    let open_task = tokio::spawn(async move {
        coord_open
            .open_session(
                OpenSessionParams {
                    session_id: sid_open,
                    history_start: None,
                    history_anchor_id: None,
                },
                true,
            )
            .await
    });
    first_sync_entered.notified().await;

    // 2. While first sync is STILL in flight (before session enters "retrying"), remote recovers
    // to Current! Epoch advances; when the first sync fails into "retrying", REQ-SYNC-02 MUST
    // notice `cur_epoch > failed_sync_start_epoch` and schedule exactly 1 catchup refresh!
    outbound_tx_test
        .send(ServerMessage::RemoteStatusPatch {
            sub_id: 11,
            statuses: vec![RemoteStatus {
                namespace: ws.0.clone(),
                remote_id: DEFAULT_REMOTE_ID.to_string(),
                health: RemoteHealthState::Current,
                paused: false,
                pending_outbox: 0,
                unsealed_outbox: 0,
                sealed_outbox: 0,
                blocked_rooms: Vec::new(),
                last_error: None,
                upload_failures: Vec::new(),
            }],
        })
        .expect("send recovery patch during in-flight failing sync");
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    release_first_sync.notify_one();
    open_task
        .await
        .expect("open joined")
        .expect("cached open returns ok in retrying");

    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        second_sync_done.notified(),
    )
    .await
    .expect("epoch catchup must recover retrying session after mid-flight Degraded->Healthy");
    assert_eq!(sync_calls.load(Ordering::SeqCst), 2);

    // 3. Repeated sibling ProtectionBlocked patches (non-empty blocked_rooms for OTHER room) must
    // disarm workspace_armed and produce ZERO recovery spin!
    for _ in 0..5 {
        outbound_tx_test
            .send(ServerMessage::RemoteStatusPatch {
                sub_id: 11,
                statuses: vec![RemoteStatus {
                    namespace: ws.0.clone(),
                    remote_id: DEFAULT_REMOTE_ID.to_string(),
                    health: RemoteHealthState::ProtectionBlocked,
                    paused: false,
                    pending_outbox: 1,
                    unsealed_outbox: 0,
                    sealed_outbox: 1,
                    blocked_rooms: vec![BlockedRoomStatus {
                        room: RoomKey::new(RoomKind::RoostStream, "ws-sync-02:sh:other-sibling"),
                        direction: BlockedDirection::Seal,
                        writer: None,
                        kind: ProtectFailureKind::Unauthorized,
                        message: "403".to_string(),
                        open_failures: 0,
                    }],
                    last_error: None,
                    upload_failures: Vec::new(),
                }],
            })
            .expect("send sibling ProtectionBlocked");
    }
    for _ in 0..12 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        sync_calls.load(Ordering::SeqCst),
        2,
        "sibling ProtectionBlocked must NOT spin recovery loops"
    );

    hub.stop_all();
    srv_task.abort();
}

#[tokio::test]
async fn req_e2ee_27_28_sync_04_05_sticky_halt_replace_namespace_sealing_held_and_roost_watermark()
{
    use lody_ports::VirtualClock;
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use tokio::io::duplex;

    // 1. REQ-SYNC-03 watermark parser extracts cursor from initial Snapshot (never dropped).
    assert_eq!(
        crate::session_sync_recovery::parse_roost_obs_cursor_value(
            &serde_json::json!({ "cursor": "42" })
        ),
        Some(42)
    );
    assert_eq!(
        crate::session_sync_recovery::parse_roost_obs_cursor_value(
            &serde_json::json!({ "data": { "cursor": 99 } })
        ),
        Some(99)
    );

    let ws = WorkspaceId("ws-sticky-halt".to_string());
    let sid = SessionId("s-sticky".to_string());
    let (client_io, server_io) = duplex(1024);
    drop(server_io);
    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 64));
    let (role_policies, default_role_policy) = default_role_policies();
    let hub = SessionSyncHub::new(
        clock,
        bus,
        plaintext_stub_for(&ws),
        role_policies,
        default_role_policy,
    );
    let ns1 = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let coord = hub.ensure_workspace(&ws, ns1, None, false);

    // Seed cached doc & SealingHeld write_blocked_by_e2ee.
    {
        let mut store = coord.store.lock();
        let st = store
            .sessions
            .entry(sid.clone())
            .or_insert_with(|| TrackedSession::new(1, None, None, false));
        st.doc_value = Some(serde_json::json!({ "history": [{ "id": "u-1" }] }));
        st.synced = true;
        st.write_blocked_by_e2ee = true;
        st.roost_sync_state = RoostHistorySyncState {
            source: "streams".to_string(),
            phase: "ready".to_string(),
            http_status: None,
            write_blocked: Some(true),
        };
    }

    // 2. REQ-SYNC-05: set_read_only(false) must NEVER clear SealingHeld `write_blocked_by_e2ee`!
    coord.set_read_only(false);
    {
        let store = coord.store.lock();
        let st = store.sessions.get(&sid).expect("tracked session");
        assert!(st.write_blocked_by_e2ee);
        assert_eq!(
            st.roost_sync_state.write_blocked,
            Some(true),
            "set_read_only(false) must preserve SealingHeld write_blocked"
        );
    }

    // 3. REQ-E2EE-28: UpgradeRequired halt preserves RAM cache while setting workspace_e2ee_halt.
    coord.halt_for_e2ee(
        "e2ee_upgrade_required",
        RoostHistorySyncState {
            source: "streams".to_string(),
            phase: "refused".to_string(),
            http_status: None,
            write_blocked: Some(true),
        },
        false,
    );
    {
        let store = coord.store.lock();
        assert!(store.workspace_e2ee_halt.is_some());
        let st = store.sessions.get(&sid).expect("session");
        assert!(st.e2ee_halted);
        assert!(
            st.doc_value.is_some(),
            "UpgradeRequired halt must preserve frozen RAM cache (purge_decrypted_cache=false)"
        );
    }

    // 4. REQ-E2EE-27: Offline refresh MUST NOT clear sticky workspace_e2ee_halt!
    let offline_err = coord
        .refresh_session(&sid, false, true)
        .await
        .expect_err("offline refresh must never unhalt workspace_e2ee_halt");
    assert_eq!(offline_err.kind, PortErrorKind::Forbidden);
    assert_eq!(offline_err.message, "e2ee_upgrade_required");

    // 5. REQ-SYNC-04 + REQ-E2EE-27: replace_namespace preserves workspace_e2ee_halt & st.e2ee_halted.
    let ns2 = repo_client.namespace(&ws.0, NamespaceConfig::default());
    coord.replace_namespace(ns2, None, true);
    {
        let store = coord.store.lock();
        assert!(
            store.workspace_e2ee_halt.is_some(),
            "replace_namespace must preserve sticky workspace_e2ee_halt"
        );
        assert!(store.sessions.get(&sid).expect("session").e2ee_halted);
    }

    // 6. REQ-E2EE-28: Revoked halt (purge_decrypted_cache=true) purges RAM doc/roost caches!
    coord.halt_for_e2ee(
        "e2ee_device_revoked",
        RoostHistorySyncState {
            source: "streams".to_string(),
            phase: "refused".to_string(),
            http_status: Some(403),
            write_blocked: Some(true),
        },
        true,
    );
    {
        let store = coord.store.lock();
        let st = store.sessions.get(&sid).expect("session");
        assert!(
            st.doc_value.is_none(),
            "Revoked halt must purge decrypted RAM cache"
        );
    }

    hub.stop_all();
}

#[tokio::test]
async fn req_cons_09_load_older_session_guards_cold_roost_against_loro_step_and_explicit_position()
{
    use lody_ports::VirtualClock;
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use tokio::io::duplex;

    let ws = WorkspaceId("ws-cons-09".to_string());
    let sid = SessionId("s-cold-roost".to_string());
    let (client_io, server_io) = duplex(16 * 1024);
    let srv_task = tokio::spawn(async move {
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, RpcResult, ServerMessage, TxId, decode_json_body,
            encode_length_prefixed,
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut next_sub = 1u64;
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let flock_entry = loro_repo_client::loro_repo_types::FlockEntry {
                key: crate::rooms::flock_key(&["m", "session-s-cold-roost", "historyBackend"]),
                value: crate::rooms::wire_value_from_json(&serde_json::json!("roost"))
                    .expect("val"),
            };
            let state_entry = loro_repo_client::loro_repo_types::FlockStateEntry {
                key: crate::rooms::flock_key(&["m", "session-s-cold-roost", "historyBackend"]),
                value: crate::rooms::wire_value_from_json(&serde_json::json!("roost"))
                    .expect("val"),
                deleted: false,
            };
            let data = match env.request {
                ClientRequest::FlockSubscribeChanges { .. }
                | ClientRequest::DocSubscribe { .. } => {
                    let sub_id = next_sub;
                    next_sub += 1;
                    RpcResult::Subscribed {
                        sub_id,
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        snapshot: crate::rooms::wire_value_from_json(&serde_json::json!(null))
                            .expect("null"),
                    }
                }
                ClientRequest::EphemeralSubscribe { .. } => {
                    let sub_id = next_sub;
                    next_sub += 1;
                    RpcResult::EphemeralSubscribed {
                        sub_id,
                        entries: Vec::new(),
                    }
                }
                ClientRequest::EphemeralRead { .. } => RpcResult::EphemeralSnapshot {
                    entries: Vec::new(),
                },
                ClientRequest::FlockScan { room, .. } => RpcResult::FlockEntries {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    entries: if room == RoomKey::meta() {
                        vec![flock_entry]
                    } else {
                        Vec::new()
                    },
                },
                ClientRequest::FlockScanPage { room, .. } => {
                    let entries = if room == RoomKey::meta() {
                        vec![state_entry]
                    } else {
                        Vec::new()
                    };
                    RpcResult::FlockPage {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        page: loro_repo_client::loro_repo_types::FlockReadPage {
                            examined_rows: entries.len(),
                            examined_bytes: 0,
                            entries,
                            cursor: None,
                            eof: true,
                        },
                    }
                }
                _ => RpcResult::Ack {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    receiving_held: false,
                },
            };
            if let Ok(frame) = encode_length_prefixed(&ServerMessage::Ok {
                req_id: env.req_id,
                data,
            }) {
                drop(writer.write_all(&frame).await);
            }
        }
    });
    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 64));
    let cat_hub = crate::catalog_sync::CatalogSyncHub::new(
        Arc::clone(&repo_client),
        Arc::clone(&clock),
        Arc::clone(&bus),
    );
    let (role_policies, default_role_policy) = default_role_policies();
    let hub = SessionSyncHub::new(
        clock,
        bus,
        plaintext_stub_for(&ws),
        role_policies,
        default_role_policy,
    );
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let cat_coord = cat_hub.attach_workspace(&ws, ns.clone(), false);
    cat_coord
        .refresh_from_repo(false)
        .await
        .expect("refresh catalog meta");
    let coord = hub.ensure_workspace(&ws, ns, Some(cat_coord), false);

    // Seed a cold/empty Roost session where `:meta` marks `historyBackend == "roost"` and
    // `roost_has_more == None` (no Roost turns loaded yet), plus fake legacy Loro history!
    {
        let mut store = coord.store.lock();
        let mut st = TrackedSession::new(1, None, None, false);
        st.doc_value = Some(serde_json::json!({
            "history": [
                { "id": "legacy-1", "role": "user", "items": [{ "type": "text", "text": "legacy" }] }
            ]
        }));
        st.synced = true;
        st.roost_has_more = None;
        store.sessions.insert(sid.clone(), st);
    }

    // Both `history_start: None` (LoroStep) and `history_anchor_id: Some(...)` with `history_start: None`
    // (ExplicitPosition) MUST NOT slip into Loro paging and alter history_start on a Roost session!
    coord
        .load_older_session(LoadOlderSessionParams {
            session_id: sid.0.clone(),
            history_start: None,
            history_anchor_id: None,
        })
        .await
        .expect("cold Roost load_older_session is a safe no-op");
    coord
        .load_older_session(LoadOlderSessionParams {
            session_id: sid.0.clone(),
            history_start: None,
            history_anchor_id: Some("legacy-1".to_string()),
        })
        .await
        .expect(
            "cold Roost ExplicitPosition with history_start=None does not slip into Loro paging",
        );

    {
        let store = coord.store.lock();
        let st = store.sessions.get(&sid).expect("session");
        assert_eq!(
            st.history_start, None,
            "Roost session must never have Loro history_start mutated"
        );
        assert_eq!(
            st.history_anchor_id, None,
            "Roost session must never slip into ExplicitPosition Loro paging"
        );
    }
    hub.stop_all();
    cat_hub.stop_all();
    srv_task.abort();
}

#[tokio::test]
async fn last_heartbeat_expires_without_another_room_event() {
    use lody_ports::VirtualClock;
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};

    // Keep the transport open and silent. Advance the injected clock before the
    // current-thread executor first polls the observer, as after device sleep.
    let (io, _silent_peer) = tokio::io::duplex(256 * 1024);
    let repo = RepoClient::new(
        Box::new(FramedStreamTransport::new(io)),
        ClientOptions::default(),
    );
    let now = 1_760_000_000_000u64;
    let clock = Arc::new(VirtualClock::new(now));
    let bus = Arc::new(ClientEventBus::new(clock.clone(), 32));
    let ws = WorkspaceId("expiry".into());
    let (roles, default_role) = default_role_policies();
    let coord = WorkspaceSessionCoordinator::new(
        ws.clone(),
        repo.namespace("expiry", NamespaceConfig::default()),
        clock.clone(),
        bus.clone(),
        plaintext_stub_for(&ws),
        roles,
        default_role,
        Arc::new(Mutex::new(1)),
        None,
        false,
    );
    let sid = SessionId("silent".into());
    let mut tracked = TrackedSession::new(1, None, None, false);
    tracked.presence_entries.push((
        "agent".into(),
        serde_json::json!({
            "kind": "session", "sessionId": "silent", "updatedAt": now,
            "status": {"type": "running"}
        }),
    ));
    {
        let mut store = coord.store.lock();
        store.current = Some(sid.clone());
        store.sessions.insert(sid.clone(), tracked);
    }
    let (_, _, edge) = coord.project_and_build_event(&sid).expect("live snapshot");
    assert!(edge.expect("initial state").live_status.is_some());
    let mut events = bus.subscribe();
    coord.spawn_session_observers(&sid);
    clock.advance_ms(90_000);
    let session = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let ClientEventKind::Runtime { event_json } =
                events.recv().await.expect("event").kind
            {
                let event: Value = serde_json::from_str(&event_json).expect("runtime envelope");
                if event["method"] == "session" {
                    break serde_json::from_str::<Value>(
                        event["payload"]["session"].as_str().expect("session"),
                    )
                    .expect("snapshot");
                }
            }
        }
    })
    .await
    .expect("the heartbeat timer must publish even when the agent disappears");
    assert!(session["liveStatus"].is_null());
    coord.halt_for_logout();
}

/// Regression: `InFlightUploadGuard` marks MUST be refcounted across overlapping guards on the
/// same `physical_turn_id` AND MUST NOT be wiped by `prune_session_refresh_gates` when a session
/// is closed/evicted while an upload is still active.
#[tokio::test]
async fn pr3b1_p1_2_in_flight_upload_guards_are_refcounted_and_survive_session_eviction() {
    use crate::rpc::roost_upload_confirm::InFlightUploadGuard;
    use lody_ports::VirtualClock;
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};

    let (io, _silent_peer) = tokio::io::duplex(64 * 1024);
    let repo = RepoClient::new(
        Box::new(FramedStreamTransport::new(io)),
        ClientOptions::default(),
    );
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(ClientEventBus::new(clock.clone(), 16));
    let ws = WorkspaceId("ws-inflight-refcount".into());
    let (roles, default_role) = default_role_policies();
    let coord = WorkspaceSessionCoordinator::new(
        ws.clone(),
        repo.namespace("ws-inflight-refcount", NamespaceConfig::default()),
        clock,
        bus,
        plaintext_stub_for(&ws),
        roles,
        default_role,
        Arc::new(Mutex::new(1)),
        None,
        false,
    );
    let sid = SessionId("s-inflight".into());
    let tid = "aa".repeat(16);

    let g1 = InFlightUploadGuard::new(&coord, &sid, Some(&tid));
    let g2 = InFlightUploadGuard::new(&coord, &sid, Some(&tid.to_ascii_uppercase()));
    assert!(coord.in_flight_uploads_for(&sid).contains(&tid));

    coord.prune_session_refresh_gates(std::slice::from_ref(&sid));
    assert!(
        coord.in_flight_uploads_for(&sid).contains(&tid),
        "session eviction must not clear active InFlightUploadGuard"
    );

    drop(g1);
    assert!(
        coord.in_flight_uploads_for(&sid).contains(&tid),
        "dropping 1 of 2 overlapping guards must keep turn protected"
    );

    g2.finish();
    assert!(
        coord.in_flight_uploads_for(&sid).is_empty(),
        "dropping last guard must release in-flight mark"
    );
    coord.halt_for_logout();
}

#[tokio::test(start_paused = true)]
async fn item54_session_observers_retry_storage_protocol_errors_replace_dead_handles_and_stop_on_halt_logout_or_close()
 {
    use lody_ports::VirtualClock;
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, RepoError, RpcResult, ServerMessage, TxId, WireValue,
        decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use std::sync::atomic::AtomicUsize;
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    let (client_io, server_io) = duplex(256 * 1024);
    let doc_sub_calls = Arc::new(AtomicUsize::new(0));
    let roost_sub_calls = Arc::new(AtomicUsize::new(0));
    let ephem_sub_calls = Arc::new(AtomicUsize::new(0));

    let doc_c = Arc::clone(&doc_sub_calls);
    let roost_c = Arc::clone(&roost_sub_calls);
    let ephem_c = Arc::clone(&ephem_sub_calls);

    let srv_task = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut next_sub_id = 100u64;
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut payload = vec![0u8; len];
            if reader.read_exact(&mut payload).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&payload) else {
                continue;
            };
            let msg = match env.request {
                ClientRequest::DocSubscribePaths { .. } => {
                    let count = doc_c.fetch_add(1, Ordering::SeqCst);
                    match count {
                        0 => ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Storage("doc sqlite busy".into()),
                        },
                        1 => ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Protocol("doc protocol error".into()),
                        },
                        _ => {
                            let sub_id = next_sub_id;
                            next_sub_id += 1;
                            ServerMessage::Ok {
                                req_id: env.req_id,
                                data: RpcResult::Subscribed {
                                    sub_id,
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    snapshot: WireValue::default(),
                                },
                            }
                        }
                    }
                }
                ClientRequest::RoostSubscribe { .. } => {
                    let count = roost_c.fetch_add(1, Ordering::SeqCst);
                    match count {
                        0 => ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Storage("roost storage busy".into()),
                        },
                        1 => ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Protocol("roost protocol error".into()),
                        },
                        _ => {
                            let sub_id = next_sub_id;
                            next_sub_id += 1;
                            ServerMessage::Ok {
                                req_id: env.req_id,
                                data: RpcResult::Subscribed {
                                    sub_id,
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    snapshot: WireValue::default(),
                                },
                            }
                        }
                    }
                }
                ClientRequest::EphemeralSubscribe { .. } => {
                    let count = ephem_c.fetch_add(1, Ordering::SeqCst);
                    match count {
                        0 => ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Storage("presence storage busy".into()),
                        },
                        1 => ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Protocol("presence protocol error".into()),
                        },
                        _ => {
                            let sub_id = next_sub_id;
                            next_sub_id += 1;
                            ServerMessage::Ok {
                                req_id: env.req_id,
                                data: RpcResult::EphemeralSubscribed {
                                    sub_id,
                                    entries: Vec::new(),
                                },
                            }
                        }
                    }
                }
                _ => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        receiving_held: false,
                    },
                },
            };
            if let Ok(frame) = encode_length_prefixed(&msg) {
                drop(writer.write_all(&frame).await);
            }
        }
    });

    let repo = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 16));
    let ws = WorkspaceId("ws-item54-sess".into());
    let (roles, default_role) = default_role_policies();
    let coord = WorkspaceSessionCoordinator::new(
        ws.clone(),
        repo.namespace("ws-item54-sess", NamespaceConfig::default()),
        clock,
        bus,
        plaintext_stub_for(&ws),
        roles,
        default_role,
        Arc::new(Mutex::new(1)),
        None,
        false,
    );
    let sid = SessionId("s-item54".into());
    coord
        .store
        .lock()
        .sessions
        .insert(sid.clone(), TrackedSession::new(1, None, None, false));
    coord.spawn_session_observers(&sid);

    for _ in 0..40 {
        tokio::time::advance(Duration::from_millis(250)).await;
        tokio::task::yield_now().await;
    }

    assert!(
        doc_sub_calls.load(Ordering::SeqCst) >= 3,
        "doc observer must retry after Storage + Protocol errors, got {}",
        doc_sub_calls.load(Ordering::SeqCst)
    );
    assert!(
        roost_sub_calls.load(Ordering::SeqCst) >= 3,
        "roost observer must retry after Storage + Protocol errors, got {}",
        roost_sub_calls.load(Ordering::SeqCst)
    );
    assert!(
        ephem_sub_calls.load(Ordering::SeqCst) >= 3,
        "presence observer must retry after Storage + Protocol errors, got {}",
        ephem_sub_calls.load(Ordering::SeqCst)
    );

    // Dead finished task handles in `st.tasks` must NOT block `spawn_session_observers`.
    let dead = tokio::spawn(async {});
    tokio::task::yield_now().await;
    assert!(dead.is_finished());
    {
        let mut store = coord.store.lock();
        let st = store.sessions.get_mut(&sid).expect("tracked session");
        for prev in st.take_tasks() {
            prev.abort();
        }
        st.tasks.push(dead);
    }
    let doc_before_respawn = doc_sub_calls.load(Ordering::SeqCst);
    coord.spawn_session_observers(&sid);
    for _ in 0..10 {
        tokio::time::advance(Duration::from_millis(50)).await;
        tokio::task::yield_now().await;
    }
    assert!(
        doc_sub_calls.load(Ordering::SeqCst) > doc_before_respawn,
        "spawn_session_observers must replace finished handles instead of returning early"
    );

    // Reverse permission/revocation check: halt_for_logout must immediately stop all observers.
    coord.halt_for_logout();
    for _ in 0..5 {
        tokio::task::yield_now().await;
    }
    let doc_after_logout = doc_sub_calls.load(Ordering::SeqCst);
    let roost_after_logout = roost_sub_calls.load(Ordering::SeqCst);
    let ephem_after_logout = ephem_sub_calls.load(Ordering::SeqCst);
    for _ in 0..20 {
        tokio::time::advance(Duration::from_secs(5)).await;
        tokio::task::yield_now().await;
    }
    assert_eq!(doc_sub_calls.load(Ordering::SeqCst), doc_after_logout);
    assert_eq!(roost_sub_calls.load(Ordering::SeqCst), roost_after_logout);
    assert_eq!(ephem_sub_calls.load(Ordering::SeqCst), ephem_after_logout);

    // Reverse Closed check: closing RepoClient must immediately terminate observers without retrying.
    drop(repo.close().await);
    srv_task.abort();
}

#[tokio::test]
async fn item57_session_sync_reconnect_resets_backoff_and_skips_halted_or_refused_sessions() {
    use lody_ports::VirtualClock;
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};

    let (client_io, _server_io) = tokio::io::duplex(64 * 1024);
    let repo = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let ws = WorkspaceId("ws-item57-client".into());
    let ns = repo.namespace(&ws.0, NamespaceConfig::default());
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 16));
    let (roles, default_role) = default_role_policies();
    let hub = SessionSyncHub::new(clock, bus, plaintext_stub_for(&ws), roles, default_role);
    let coord = hub.ensure_workspace(&ws, ns, None, true);
    let s_active = SessionId("s-active".into());
    let s_refused = SessionId("s-refused".into());
    let s_halted = SessionId("s-halted".into());
    {
        let mut store = coord.store.lock();
        let active = store
            .sessions
            .entry(s_active.clone())
            .or_insert_with(|| TrackedSession::new(1, None, None, false));
        active.recovery_backoff_step = 5;
        active.roost_sync_state.phase = "retrying".to_string();

        let refused = store
            .sessions
            .entry(s_refused.clone())
            .or_insert_with(|| TrackedSession::new(2, None, None, false));
        refused.recovery_backoff_step = 4;
        refused.roost_sync_state.phase = "refused".to_string();

        let halted = store
            .sessions
            .entry(s_halted.clone())
            .or_insert_with(|| TrackedSession::new(3, None, None, false));
        halted.recovery_backoff_step = 3;
        halted.e2ee_halted = true;
    }

    hub.reconnect_all();

    {
        let store = coord.store.lock();
        assert_eq!(
            store.sessions.get(&s_active).unwrap().recovery_backoff_step,
            0,
            "active retrying session backoff must reset to 0 on reconnect"
        );
        assert_eq!(
            store
                .sessions
                .get(&s_refused)
                .unwrap()
                .recovery_backoff_step,
            4,
            "refused (403) session must not be reset/retried by reconnect"
        );
        assert_eq!(
            store.sessions.get(&s_halted).unwrap().recovery_backoff_step,
            3,
            "E2EE-halted session must not be reset/retried by reconnect"
        );
    }

    // Reverse logout check: after halt_for_logout, reconnect_all must not reset backoff.
    coord.halt_for_logout();
    {
        let mut store = coord.store.lock();
        store
            .sessions
            .get_mut(&s_active)
            .unwrap()
            .recovery_backoff_step = 5;
    }
    hub.reconnect_all();
    assert_eq!(
        coord
            .store
            .lock()
            .sessions
            .get(&s_active)
            .unwrap()
            .recovery_backoff_step,
        5,
        "logged-out workspace must never be reconnected"
    );

    hub.stop_all();
    drop(repo.close().await);
}
