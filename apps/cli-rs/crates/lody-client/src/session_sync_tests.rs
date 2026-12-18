use super::*;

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
    let coord = WorkspaceSessionCoordinator::new(
        WorkspaceId("ws-r23".to_string()),
        ns,
        clock,
        bus,
        Arc::new(crate::e2ee::PlaintextStubE2eeEngine::new()),
        Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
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
    let coord = WorkspaceSessionCoordinator::new(
        WorkspaceId("ws-r23-offline".to_string()),
        ns,
        clock,
        bus,
        Arc::new(crate::e2ee::PlaintextStubE2eeEngine::new()),
        Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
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
    let hub = SessionSyncHub::new(
        clock,
        bus,
        Arc::new(crate::e2ee::PlaintextStubE2eeEngine::new()),
        Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
    );
    let ws = WorkspaceId("ws-promote-sess".to_string());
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
    let hub = SessionSyncHub::new(
        clock,
        bus,
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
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
                ClientRequest::RoostRead { .. } => {
                    entered_roost_srv.notify_one();
                    release_roost_srv.notified().await;
                    RpcResult::DocSnapshot {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        value: serde_json::from_value(serde_json::json!({
                            "data": { "headers": [], "has_more": false }
                        }))
                        .expect("roost"),
                    }
                }
                _ => RpcResult::Ack {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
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
    let hub = SessionSyncHub::new(
        clock,
        bus,
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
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
    let hub = SessionSyncHub::new(
        clock,
        bus,
        Arc::new(crate::e2ee::PlaintextStubE2eeEngine::new()),
        Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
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
    let healthy = Arc::new(AtomicBool::new(false));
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
                            }],
                        },
                    }
                }
                ClientRequest::SyncRooms { .. } => {
                    if healthy_srv.load(Ordering::SeqCst) {
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::SyncReport {
                                tx_id: TxId(2),
                                pushed_frames: 0,
                                pulled_frames: 0,
                                blocked_rooms: 0,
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
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        value: serde_json::from_value(serde_json::json!({ "history": [] }))
                            .expect("doc"),
                    },
                },
                ClientRequest::RoostRead { query, .. } => {
                    let turn_id = "00000000000000000000000000000001";
                    let val = match query {
                        RoostQuery::Headers { .. } => serde_json::json!({
                            "data": {
                                "headers": [{ "header": { "turn_id": turn_id } }],
                                "has_more": false
                            }
                        }),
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
                                                "kind": "turn",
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
    let hub = SessionSyncHub::new(
        clock,
        bus,
        Arc::new(crate::e2ee::PlaintextStubE2eeEngine::new()),
        Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
    );
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let coord = hub.ensure_workspace(&ws, ns, None, true);
    subscribed.notified().await;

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

        let mut roost_read_attempt = 0usize;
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
                            }],
                        },
                    }
                }
                ClientRequest::SyncRooms { .. } => {
                    sync_calls_srv.fetch_add(1, Ordering::SeqCst);
                    // Simulate loro-repo-engine emitting `CatchingUp -> Current` on every sync_rooms.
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
                            }],
                        }));
                    }
                    ServerMessage::Ok {
                        req_id,
                        data: RpcResult::SyncReport {
                            tx_id: TxId(1),
                            pushed_frames: 0,
                            pulled_frames: 0,
                            blocked_rooms: 0,
                        },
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
                ClientRequest::RoostRead { .. } => {
                    roost_read_attempt += 1;
                    if roost_read_attempt % 2 == 1 {
                        ServerMessage::Err {
                            req_id,
                            error: RepoError::Storage("read_pull_failed".into()),
                        }
                    } else {
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::DocSnapshot {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                value: serde_json::from_value(serde_json::json!({
                                    "data": { "headers": [], "has_more": false }
                                }))
                                .expect("roost"),
                            },
                        }
                    }
                }
                _ => ServerMessage::Ok {
                    req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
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
    let hub = SessionSyncHub::new(
        clock,
        bus,
        Arc::new(crate::e2ee::PlaintextStubE2eeEngine::new()),
        Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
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
        .expect("cached doc opens in retrying after PullOnce RoostRead error");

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
    let hub = SessionSyncHub::new(
        clock,
        bus,
        Arc::new(crate::e2ee::PlaintextStubE2eeEngine::new()),
        Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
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
        seed_b64: String,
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
            if method == crate::e2ee_runtime::ROOST_WRITER_SEED {
                self.entered.notify_one();
                self.release.notified().await;
                return Ok(serde_json::json!({ "seedB64": self.seed_b64 }));
            }
            Ok(serde_json::json!({}))
        }
    }

    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let seed_b64 = base64::engine::general_purpose::STANDARD.encode([0x42u8; 32]);
    let e2ee = Arc::new(SlowSeedE2eeEngine {
        entered: Arc::clone(&entered),
        release: Arc::clone(&release),
        seed_b64,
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
    let hub = SessionSyncHub::new(
        clock,
        bus,
        e2ee,
        Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
    );
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let coord = hub.ensure_workspace(&ws, ns, None, true);

    // Start ensure_local_owner_hex in flight, wait until it enters ROOST_WRITER_SEED,
    // fire halt_all_for_logout() mid-flight, then release ROOST_WRITER_SEED.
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
