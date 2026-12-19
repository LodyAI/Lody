use super::*;
use std::sync::atomic::AtomicUsize;

use crate::rooms::DEFAULT_REMOTE_ID;
use lody_ports::VirtualClock;
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, RemoteHealthState, RemoteStatus, RepoError, RpcResult,
    ServerMessage, TxId, decode_json_body, encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

type WorkspaceRolePolicyMap = Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceRolePolicy>>>;

fn default_role_policies() -> (WorkspaceRolePolicyMap, Arc<RwLock<WorkspaceRolePolicy>>) {
    (
        Arc::new(RwLock::new(BTreeMap::new())),
        Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
    )
}

fn plaintext_stub_for(ws: &WorkspaceId) -> Arc<dyn ClientE2eeEngine> {
    let stub = Arc::new(crate::e2ee::PlaintextStubE2eeEngine::new());
    stub.verify_and_pin_mode(ws, &WorkspaceSecurityMode::Plaintext)
        .expect("pin plaintext");
    stub
}

#[tokio::test]
async fn halt_for_logout_preserves_workspace_cancel_and_recovery_waiter_never_drops_wakeup() {
    let ws = WorkspaceId("ws-logout-wakeup".to_string());
    let sid = SessionId("s-logout-wakeup".to_string());
    let sync_calls = Arc::new(AtomicUsize::new(0));
    let sync_calls_srv = Arc::clone(&sync_calls);
    let ws_srv = ws.0.clone();

    let (client_io, server_io) = duplex(128 * 1024);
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
            let reply = match env.request {
                ClientRequest::SyncRooms { .. } => {
                    sync_calls_srv.fetch_add(1, Ordering::SeqCst);
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::SyncReport {
                            tx_id: TxId(1),
                            pushed_frames: 0,
                            pulled_frames: 0,
                            blocked_rooms: 0,
                        },
                    }
                }
                ClientRequest::GetRemoteStatus { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::RemoteStatusSnapshot {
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
                ClientRequest::RoostRead { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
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
                    req_id: env.req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                    },
                },
            };
            let encoded = encode_length_prefixed(&reply).expect("encode");
            if writer.write_all(&encoded).await.is_err() {
                break;
            }
        }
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
    let ns1 = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let coord = hub.ensure_workspace(&ws, ns1, None, true);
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
        .expect("initial open");

    // 1. P1-3: `halt_for_logout` must NOT cancel terminal `workspace_cancel`!
    coord.halt_for_logout();
    assert!(
        !coord.workspace_cancel.is_cancelled(),
        "halt_for_logout must keep workspace_cancel live for re-login"
    );
    assert!(
        !coord.current_namespace_cancel().is_cancelled(),
        "rotated namespace_cancel after halt_for_logout must be live"
    );

    // Re-login: replace namespace and foreground refresh clears halt and restores live state.
    let ns2 = repo_client.namespace(&ws.0, NamespaceConfig::default());
    coord.replace_namespace(ns2, None, true);
    coord
        .refresh_session(&sid, true, true)
        .await
        .expect("post-logout refresh recovers cleanly");

    // 2. P1-4: Calling `spawn_recovery_task` while `gate.lock` is held MUST NOT drop the wakeup.
    let before_calls = sync_calls.load(Ordering::SeqCst);
    let gate = coord.session_refresh_gate(&sid);
    let guard = gate.lock.lock().await;
    // Two rapid calls while locked coalesce into 1 queued waiter.
    coord.spawn_recovery_task(
        sid.clone(),
        Duration::ZERO,
        coord.current_namespace_cancel(),
    );
    coord.spawn_recovery_task(
        sid.clone(),
        Duration::ZERO,
        coord.current_namespace_cancel(),
    );
    drop(guard);

    for _ in 0..50 {
        if sync_calls.load(Ordering::SeqCst) > before_calls {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        sync_calls.load(Ordering::SeqCst) > before_calls,
        "queued recovery waiter must run immediately once gate.lock releases"
    );

    hub.stop_all();
    srv_task.abort();
}

#[tokio::test]
async fn sticky_receive_halted_not_cleared_on_local_fallback_or_blocked_rooms_and_roost_load_older_ignores_anchor()
 {
    let ws = WorkspaceId("ws-sticky-roost".to_string());
    let sid = SessionId("s-sticky-roost".to_string());
    let blocked_mode = Arc::new(AtomicUsize::new(1)); // 1 = LocalOnly fallback error, 2 = blocked_rooms=1
    let blocked_mode_srv = Arc::clone(&blocked_mode);
    let roost_read_count = Arc::new(AtomicUsize::new(0));
    let roost_read_count_srv = Arc::clone(&roost_read_count);
    let ws_srv = ws.0.clone();

    let (client_io, server_io) = duplex(128 * 1024);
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
            let mode = blocked_mode_srv.load(Ordering::SeqCst);
            let reply = match env.request {
                ClientRequest::SyncRooms { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::SyncReport {
                        tx_id: TxId(1),
                        pushed_frames: 0,
                        pulled_frames: 0,
                        blocked_rooms: if mode == 2 { 1 } else { 0 },
                    },
                },
                ClientRequest::GetRemoteStatus { .. } => {
                    let blocked = if mode == 2 {
                        vec![loro_repo_client::loro_repo_types::BlockedRoomStatus {
                            room: loro_repo_client::loro_repo_types::RoomKey::doc(
                                "session-other".to_string(),
                            ),
                            direction: loro_repo_client::loro_repo_types::BlockedDirection::Open,
                            writer: None,
                            kind: loro_repo_client::loro_repo_types::ProtectFailureKind::UnknownKey,
                            message: "other room".to_string(),
                            open_failures: 1,
                        }]
                    } else {
                        Vec::new()
                    };
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::RemoteStatusSnapshot {
                            statuses: vec![RemoteStatus {
                                namespace: ws_srv.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                health: if mode == 2 {
                                    RemoteHealthState::ProtectionBlocked
                                } else {
                                    RemoteHealthState::Current
                                },
                                paused: false,
                                pending_outbox: 0,
                                unsealed_outbox: 0,
                                sealed_outbox: 0,
                                blocked_rooms: blocked,
                                last_error: None,
                            }],
                        },
                    }
                }
                ClientRequest::DocRead { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        value: serde_json::from_value(serde_json::json!({
                            "history": [{ "id": "u-cached", "role": "user", "items": [] }]
                        }))
                        .expect("doc"),
                    },
                },
                ClientRequest::RoostRead { .. } => {
                    let n = roost_read_count_srv.fetch_add(1, Ordering::SeqCst);
                    if mode == 1 && n == 0 {
                        // First attempt (`PullOnce`) fails transiently -> triggers `LocalOnly` fallback!
                        ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Storage("transient_pull_err".to_string()),
                        }
                    } else {
                        ServerMessage::Ok {
                            req_id: env.req_id,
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
                    req_id: env.req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                    },
                },
            };
            let encoded = encode_length_prefixed(&reply).expect("encode");
            if writer.write_all(&encoded).await.is_err() {
                break;
            }
        }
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
    {
        let mut store = coord.store.lock();
        let mut st = TrackedSession::new(1, None, None, false);
        st.doc_value =
            Some(serde_json::json!({ "history": [{ "id": "u-cached", "role": "user" }] }));
        st.synced = true;
        store.sessions.insert(sid.clone(), st);
    }

    // Halt via ReceiveHalted with purge_decrypted_cache = false (retains cached doc in RAM).
    coord.halt_for_e2ee_with_source(
        "e2ee_upgrade_required",
        RoostHistorySyncState {
            source: "streams".to_string(),
            phase: "refused".to_string(),
            http_status: None,
            write_blocked: Some(true),
        },
        false,
        HaltSource::ReceiveHalted,
    );

    // Case (a): sync_rooms passes, but RoostRead(PullOnce) falls back to LocalOnly -> halt MUST stay latched!
    let err1 = coord
        .refresh_session(&sid, true, true)
        .await
        .expect_err("LocalOnly fallback must not clear ReceiveHalted halt");
    assert_eq!(err1.kind, PortErrorKind::Forbidden);
    assert!(coord.store.lock().workspace_e2ee_halt.is_some());

    // Case (b): sync_rooms has blocked_rooms == 1 (UnrelatedRoomsOnly) -> halt MUST stay latched!
    blocked_mode.store(2, Ordering::SeqCst);
    let err2 = coord
        .refresh_session(&sid, true, true)
        .await
        .expect_err("blocked_rooms > 0 must not clear ReceiveHalted halt");
    assert_eq!(err2.kind, PortErrorKind::Forbidden);
    assert!(coord.store.lock().workspace_e2ee_halt.is_some());

    // Case (c): P1-11 — Roost session (`roost_has_more = Some(true)`) with `catalog_coord = None`
    // calling `load_older_session(history_anchor_id = Some(...))` MUST NOT slip into ExplicitPosition!
    blocked_mode.store(0, Ordering::SeqCst);
    coord
        .refresh_session(&sid, true, true)
        .await
        .expect("clean online sync clears ReceiveHalted halt");
    {
        let mut store = coord.store.lock();
        let st = store.sessions.get_mut(&sid).expect("session");
        st.roost_has_more = Some(true);
        st.roost_oldest_cursor = Some("01900000000000000000000000000050".to_string());
    }
    let anchor_before = coord
        .store
        .lock()
        .sessions
        .get(&sid)
        .expect("st")
        .history_anchor_id
        .clone();
    let reads_before = roost_read_count.load(Ordering::SeqCst);
    coord
        .load_older_session(LoadOlderSessionParams {
            session_id: sid.0.clone(),
            history_start: None,
            history_anchor_id: Some("u-anchor".to_string()),
        })
        .await
        .expect("load_older_session uses RoostCursor");
    assert!(
        roost_read_count.load(Ordering::SeqCst) > reads_before,
        "load_older_session with roost_has_more=Some(true) and catalog_coord=None must enter RoostCursor"
    );
    let anchor_after = coord
        .store
        .lock()
        .sessions
        .get(&sid)
        .expect("st")
        .history_anchor_id
        .clone();
    assert_eq!(
        anchor_after, anchor_before,
        "must not overwrite history_anchor_id via ExplicitPosition"
    );
    assert_ne!(
        anchor_after.as_deref(),
        Some("u-anchor"),
        "must not adopt caller anchor via ExplicitPosition"
    );

    hub.stop_all();
    srv_task.abort();
}

#[test]
fn prepend_and_merge_roost_turns_keep_canonical_turn_id_order_for_cross_page_state_patches() {
    let mk_turn = |tid: &str, content: serde_json::Value| RawRoostTurn {
        turn_id: tid.to_string(),
        owner_hex: "aa".repeat(32),
        parents: Vec::new(),
        next_seq: 1,
        sealed: true,
        sealed_hash: Some("bb".repeat(32)),
        body_verified: true,
        hash_verified: true,
        content,
    };
    let primary_t001 = mk_turn(
        "01900000000000000000000000000001",
        serde_json::json!({
            "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-1", "segmentId": "primary" },
            "content": { "id": "u-1", "role": "user", "status": "pending", "timestamp": "2026-12-18T00:00:01Z", "items": [] }
        }),
    );
    let mid_state_t050 = mk_turn(
        "01900000000000000000000000000050",
        serde_json::json!({
            "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-1", "segmentId": format!("state:01900000000000000000000000000001:{}:1", "aa".repeat(32)) },
            "content": { "format": "lody-message-state", "version": 1, "primaryTurnId": "01900000000000000000000000000001", "patches": [{ "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"processing\"" }] }
        }),
    );
    let newest_state_t090 = mk_turn(
        "01900000000000000000000000000090",
        serde_json::json!({
            "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-1", "segmentId": format!("state:01900000000000000000000000000001:{}:2", "aa".repeat(32)) },
            "content": { "format": "lody-message-state", "version": 1, "primaryTurnId": "01900000000000000000000000000001", "patches": [{ "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"handled\"" }] }
        }),
    );

    // Prepending older page containing cross-page hydrated `t090` onto existing window `[t050]`
    // MUST sort canonically `[t001, t050, t090]` so `t090` ("handled") wins over `t050` ("processing").
    let mut turns = vec![mid_state_t050.clone()];
    prepend_older_roost_turns_into(
        &mut turns,
        vec![primary_t001.clone(), newest_state_t090.clone()],
    );
    let ids: Vec<&str> = turns.iter().map(|t| t.turn_id.as_str()).collect();
    assert_eq!(
        ids,
        vec![
            "01900000000000000000000000000001",
            "01900000000000000000000000000050",
            "01900000000000000000000000000090",
        ]
    );
    let entries =
        reconstruct_roost_entries_with_options(&turns, &RoostProjectionOptions::default());
    assert_eq!(entries[0]["status"], serde_json::json!("handled"));

    // Merging latest page overlapping `t050` with out-of-order hydrated `t090` also stays sorted.
    let mut merged_turns = vec![primary_t001, newest_state_t090];
    let _ = merge_latest_roost_turns_into(&mut merged_turns, vec![mid_state_t050]);
    let merged_ids: Vec<&str> = merged_turns.iter().map(|t| t.turn_id.as_str()).collect();
    assert!(merged_ids.windows(2).all(|w| w[0] <= w[1]));
}

#[tokio::test]
async fn post_e2ee_refresh_paused_remote_stays_retrying_and_does_not_clear_custody_or_receive_halt()
{
    struct AwaitingKeyRefreshEngine {
        ws: WorkspaceId,
        second_call_awaiting: AtomicBool,
        state_calls: AtomicUsize,
    }
    #[async_trait::async_trait]
    impl ClientE2eeEngine for AwaitingKeyRefreshEngine {
        fn workspace_security_mode(&self, workspace_id: &WorkspaceId) -> WorkspaceSecurityMode {
            if workspace_id == &self.ws {
                WorkspaceSecurityMode::Encrypted {
                    genesis_hash: "aa".repeat(32),
                }
            } else {
                WorkspaceSecurityMode::Plaintext
            }
        }
        fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
            Some(self.workspace_security_mode(workspace_id))
        }
        fn verify_and_pin_mode(
            &self,
            _workspace_id: &WorkspaceId,
            _mode: &WorkspaceSecurityMode,
        ) -> PortResult<()> {
            Ok(())
        }
        async fn state_v2(&self, _ws: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
            let call = self.state_calls.fetch_add(1, Ordering::SeqCst);
            if self.second_call_awaiting.load(Ordering::Acquire) && call >= 1 {
                return Ok(Some(E2eeStateV2::AwaitingKeys {
                    workspace_id: self.ws.clone(),
                    epoch: Some(1),
                }));
            }
            Ok(Some(E2eeStateV2::Unlocked {
                workspace_id: self.ws.clone(),
                genesis_hash: "aa".repeat(32),
                epoch: Some(1),
                can_seal_writes: true,
                installed_epochs: vec![1],
                write_grace_deadline_ms: None,
            }))
        }
        async fn open_inbound_bytes(&self, _ws: &WorkspaceId, b: &[u8]) -> PortResult<Vec<u8>> {
            Ok(b.to_vec())
        }
        async fn seal_outbound_bytes(&self, _ws: &WorkspaceId, b: &[u8]) -> PortResult<Vec<u8>> {
            Ok(b.to_vec())
        }
        async fn execute_s5_rpc(&self, _method: &str, _params: Value) -> PortResult<Value> {
            Ok(serde_json::json!({ "ok": true }))
        }
    }

    let ws = WorkspaceId("ws-retry-paused".to_string());
    let sid = SessionId("s-retry-paused".to_string());
    let sync_attempt = Arc::new(AtomicUsize::new(0));
    let sync_attempt_srv = Arc::clone(&sync_attempt);
    let ws_srv = ws.0.clone();
    let roost_id = session_roost_id(&ws, &sid);

    let (client_io, server_io) = duplex(128 * 1024);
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
            let reply = match env.request {
                ClientRequest::SyncRooms { .. } => {
                    let n = sync_attempt_srv.fetch_add(1, Ordering::SeqCst);
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::SyncReport {
                            tx_id: TxId(1),
                            pushed_frames: 0,
                            pulled_frames: 0,
                            // First attempt blocked (triggers e2eeRefresh retry); 2nd returns 0 while Paused!
                            blocked_rooms: if n == 0 { 1 } else { 0 },
                        },
                    }
                }
                ClientRequest::GetRemoteStatus { .. } => {
                    let n = sync_attempt_srv.load(Ordering::SeqCst);
                    let status = if n <= 1 {
                        RemoteStatus {
                            namespace: ws_srv.clone(),
                            remote_id: DEFAULT_REMOTE_ID.to_string(),
                            health: RemoteHealthState::ProtectionBlocked,
                            paused: false,
                            pending_outbox: 0,
                            unsealed_outbox: 0,
                            sealed_outbox: 0,
                            blocked_rooms: vec![
                                loro_repo_client::loro_repo_types::BlockedRoomStatus {
                                    room: loro_repo_client::loro_repo_types::RoomKey::new(
                                        loro_repo_client::loro_repo_types::RoomKind::RoostStream,
                                        roost_id.clone(),
                                    ),
                                    direction: loro_repo_client::loro_repo_types::BlockedDirection::Open,
                                    writer: None,
                                    kind: loro_repo_client::loro_repo_types::ProtectFailureKind::UnknownKey,
                                    message: "key pending".to_string(),
                                    open_failures: 1,
                                },
                            ],
                            last_error: None,
                        }
                    } else {
                        RemoteStatus {
                            namespace: ws_srv.clone(),
                            remote_id: DEFAULT_REMOTE_ID.to_string(),
                            health: RemoteHealthState::Paused,
                            paused: true,
                            pending_outbox: 0,
                            unsealed_outbox: 0,
                            sealed_outbox: 0,
                            blocked_rooms: Vec::new(),
                            last_error: Some("paused_after_refresh".to_string()),
                        }
                    };
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::RemoteStatusSnapshot {
                            statuses: vec![status],
                        },
                    }
                }
                ClientRequest::DocRead { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        value: serde_json::from_value(serde_json::json!({ "history": [] }))
                            .expect("doc"),
                    },
                },
                ClientRequest::RoostRead { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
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
                    req_id: env.req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                    },
                },
            };
            let encoded = encode_length_prefixed(&reply).expect("encode");
            if writer.write_all(&encoded).await.is_err() {
                break;
            }
        }
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let engine = Arc::new(AwaitingKeyRefreshEngine {
        ws: ws.clone(),
        second_call_awaiting: AtomicBool::new(false),
        state_calls: AtomicUsize::new(0),
    });

    // 1. Post-e2eeRefresh retry returning blocked_rooms==0 while remote is Paused MUST stay "retrying"!
    let outcome = pull_session_rooms_with_catchup(
        &ns,
        engine.as_ref(),
        &ws,
        &sid,
        true,
        false,
        Some(E2eeStateV2::Unlocked {
            workspace_id: ws.clone(),
            genesis_hash: "aa".repeat(32),
            epoch: Some(1),
            can_seal_writes: true,
            installed_epochs: vec![1],
            write_grace_deadline_ms: None,
        }),
    )
    .await;
    match outcome {
        SessionRoomPullOutcome::Continue {
            next_sync_state,
            remote_sync_err,
            sync_had_zero_blocked_rooms,
            ..
        } => {
            assert!(sync_had_zero_blocked_rooms);
            assert_eq!(
                next_sync_state.phase, "retrying",
                "Paused remote after e2eeRefresh retry must NOT be marked ready"
            );
            assert!(
                remote_sync_err.is_some(),
                "Paused remote after e2eeRefresh retry must set remote_sync_err"
            );
        }
        _ => panic!("expected Continue(retrying) on post-e2eeRefresh Paused remote"),
    }

    // 2. Second resolve_e2ee_custody_state returning AwaitingKeys right before commit MUST NOT clear Custody halt!
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 64));
    let (role_policies, default_role_policy) = default_role_policies();
    let engine2 = Arc::new(AwaitingKeyRefreshEngine {
        ws: ws.clone(),
        second_call_awaiting: AtomicBool::new(true),
        state_calls: AtomicUsize::new(0),
    });
    let hub = SessionSyncHub::new(clock, bus, engine2, role_policies, default_role_policy);
    let coord = hub.ensure_workspace(&ws, ns, None, true);
    {
        let mut store = coord.store.lock();
        let mut st = TrackedSession::new(1, None, None, false);
        st.synced = true;
        store.sessions.insert(sid.clone(), st);
    }
    coord.halt_for_e2ee_with_source(
        "e2ee_workspace_locked",
        RoostHistorySyncState {
            source: "streams".to_string(),
            phase: "refused".to_string(),
            http_status: None,
            write_blocked: Some(true),
        },
        true,
        HaltSource::Custody,
    );
    let err = coord
        .refresh_session(&sid, true, true)
        .await
        .expect_err("Custody halt must not clear when final custody check returns AwaitingKeys");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert!(coord.store.lock().workspace_e2ee_halt.is_some());

    hub.stop_all();
    srv_task.abort();
}

#[tokio::test]
async fn pull_session_rooms_with_catchup_classifies_http_403_protocol_err_as_terminal_http() {
    let ws = WorkspaceId("ws-pull-403".to_string());
    let sid = SessionId("sess-pull-403".to_string());
    let (client_io, server_io) = duplex(64 * 1024);

    let call_idx = Arc::new(AtomicUsize::new(0));
    let call_idx_srv = Arc::clone(&call_idx);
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
            let reply = match env.request {
                ClientRequest::SyncRooms { .. } => {
                    let n = call_idx_srv.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        // Exact HTTP 403 `RepoError::Protocol` shape from `loro-repo-engine` `streams_backend.rs:226`.
                        ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Protocol(
                                "durable streams rejected the write: write denied".into(),
                            ),
                        }
                    } else {
                        // Transient HTTP 503 must remain retrying (`Continue`), NOT `TerminalHttp`.
                        ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Protocol(
                                "durable streams transient error: 503".into(),
                            ),
                        }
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
            let encoded = encode_length_prefixed(&reply).expect("encode");
            if writer.write_all(&encoded).await.is_err() {
                break;
            }
        }
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let engine = plaintext_stub_for(&ws);

    let outcome_403 =
        pull_session_rooms_with_catchup(&ns, engine.as_ref(), &ws, &sid, false, false, None).await;
    match outcome_403 {
        SessionRoomPullOutcome::TerminalHttp { err, sync_state } => {
            assert_eq!(err.kind, PortErrorKind::Forbidden);
            assert_eq!(sync_state.phase, "refused");
            assert_eq!(sync_state.http_status, Some(403));
            assert_eq!(sync_state.write_blocked, Some(true));
        }
        _ => panic!("expected TerminalHttp(403) on streams HTTP 403"),
    }

    let outcome_503 =
        pull_session_rooms_with_catchup(&ns, engine.as_ref(), &ws, &sid, false, false, None).await;
    match outcome_503 {
        SessionRoomPullOutcome::Continue {
            next_sync_state,
            remote_sync_err,
            ..
        } => {
            assert_eq!(next_sync_state.phase, "retrying");
            assert!(remote_sync_err.is_some());
        }
        _ => panic!("expected Continue(retrying) on transient 503"),
    }

    srv_task.abort();
}
