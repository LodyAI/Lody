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
    coord.replace_namespace(
        ns2,
        NamespaceOpenMeta {
            encrypted: false,
            remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
        },
        None,
        true,
    );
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
                        // First attempt (`LocalOnly` ensure) fails transiently -> keeps halt latched!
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

    // Case (a): transient pull/ensure error -> halt MUST stay latched!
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
                ClientRequest::DocRead { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        value: serde_json::from_value(serde_json::json!({})).expect("doc"),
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
            assert_eq!(err.message, "workspace_read_only");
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

    // Also verify the post-`e2eeRefresh` retry `Err(raw_err)` HTTP 403 arm canonicalizes to
    // `"workspace_read_only"` instead of leaking raw `loro-repo` protocol text (`#473` P1-2).
    let ws_retry = WorkspaceId("ws-pull-retry-403".to_string());
    let sid_retry = SessionId("sess-pull-retry-403".to_string());
    let ws_retry_srv = ws_retry.0.clone();
    let roost_retry_id = session_roost_id(&ws_retry, &sid_retry);
    let (client_io2, server_io2) = duplex(64 * 1024);
    let retry_sync_calls = Arc::new(AtomicUsize::new(0));
    let retry_sync_calls_srv = Arc::clone(&retry_sync_calls);
    let srv_task2 = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io2);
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
                ClientRequest::DocRead { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        value: serde_json::from_value(serde_json::json!({})).expect("doc"),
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
                ClientRequest::SyncRooms { .. } => {
                    let n = retry_sync_calls_srv.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::SyncReport {
                                tx_id: TxId(1),
                                pushed_frames: 0,
                                pulled_frames: 0,
                                blocked_rooms: 1,
                            },
                        }
                    } else {
                        ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Protocol(
                                "durable streams rejected the write: write denied".into(),
                            ),
                        }
                    }
                }
                ClientRequest::GetRemoteStatus { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::RemoteStatusSnapshot {
                        statuses: vec![RemoteStatus {
                            namespace: ws_retry_srv.clone(),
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
                                        roost_retry_id.clone(),
                                    ),
                                    direction:
                                        loro_repo_client::loro_repo_types::BlockedDirection::Open,
                                    writer: None,
                                    kind:
                                        loro_repo_client::loro_repo_types::ProtectFailureKind::UnknownKey,
                                    message: "key pending".to_string(),
                                    open_failures: 1,
                                },
                            ],
                            last_error: None,
                        }],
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

    struct RefreshableReadyEngine(WorkspaceId);
    #[async_trait::async_trait]
    impl ClientE2eeEngine for RefreshableReadyEngine {
        fn workspace_security_mode(&self, ws: &WorkspaceId) -> WorkspaceSecurityMode {
            if ws == &self.0 {
                WorkspaceSecurityMode::Encrypted {
                    genesis_hash: "aa".repeat(32),
                }
            } else {
                WorkspaceSecurityMode::Plaintext
            }
        }
        fn pinned_mode(&self, ws: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
            Some(self.workspace_security_mode(ws))
        }
        fn verify_and_pin_mode(
            &self,
            _: &WorkspaceId,
            _: &WorkspaceSecurityMode,
        ) -> PortResult<()> {
            Ok(())
        }
        async fn state_v2(&self, ws: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
            if ws == &self.0 {
                Ok(Some(E2eeStateV2::Unlocked {
                    workspace_id: ws.clone(),
                    genesis_hash: "aa".repeat(32),
                    epoch: Some(1),
                    can_seal_writes: true,
                    installed_epochs: vec![1],
                    write_grace_deadline_ms: None,
                }))
            } else {
                Ok(None)
            }
        }
        async fn open_inbound_bytes(&self, _: &WorkspaceId, bytes: &[u8]) -> PortResult<Vec<u8>> {
            Ok(bytes.to_vec())
        }
        async fn seal_outbound_bytes(&self, _: &WorkspaceId, bytes: &[u8]) -> PortResult<Vec<u8>> {
            Ok(bytes.to_vec())
        }
        async fn execute_s5_rpc(&self, _: &str, _: Value) -> PortResult<Value> {
            Ok(serde_json::json!({ "ok": true }))
        }
    }

    let repo_client2 = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io2)),
        ClientOptions::default(),
    );
    let ns2 = repo_client2.namespace(&ws_retry.0, NamespaceConfig::default());
    let engine2 = RefreshableReadyEngine(ws_retry.clone());
    let retry_outcome =
        pull_session_rooms_with_catchup(&ns2, &engine2, &ws_retry, &sid_retry, true, false, None)
            .await;
    assert_eq!(retry_sync_calls.load(Ordering::SeqCst), 2);
    match retry_outcome {
        SessionRoomPullOutcome::TerminalHttp { err, sync_state } => {
            assert_eq!(err.kind, PortErrorKind::Forbidden);
            assert_eq!(err.message, "workspace_read_only");
            assert_eq!(sync_state.phase, "refused");
            assert_eq!(sync_state.http_status, Some(403));
            assert_eq!(sync_state.write_blocked, Some(true));
        }
        _ => panic!("expected canonical TerminalHttp(403) on post-e2eeRefresh streams HTTP 403"),
    }

    srv_task2.abort();
}

#[tokio::test]
async fn local_refresh_preserves_remote_sync_health_and_does_not_steal_dirty_pull() {
    let ws = WorkspaceId("ws-inv4-ortho".to_string());
    let sid = SessionId("sess-inv4-ortho".to_string());
    let sync_calls = Arc::new(AtomicUsize::new(0));
    let sync_calls_srv = Arc::clone(&sync_calls);
    let (sync_tx, mut sync_rx) = tokio::sync::watch::channel(0usize);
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
                    let count = sync_calls_srv.fetch_add(1, Ordering::SeqCst) + 1;
                    sync_tx.send_replace(count);
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::SyncReport {
                            tx_id: TxId(1),
                            pushed_frames: 0,
                            pulled_frames: 1,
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
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let coord = hub.ensure_workspace(&ws, ns, None, true);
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

    // --- Repro A1: local refresh MUST preserve `"retrying"`, `http_status`, `reason`, and
    // `recovery_backoff_step` so `RemoteStatus` recovery stays armed! ---
    {
        let mut store = coord.store.lock();
        let st = store.sessions.get_mut(&sid).expect("tracked session");
        st.roost_sync_state = RoostHistorySyncState {
            source: "streams".to_string(),
            phase: "retrying".to_string(),
            http_status: Some(503),
            write_blocked: None,
        };
        st.recovery_backoff_step = 2;
        st.reason = Some("upstream_503".to_string());
    }
    coord
        .refresh_session(&sid, false, true)
        .await
        .expect("local refresh during retrying");
    {
        let store = coord.store.lock();
        let st = store.sessions.get(&sid).expect("tracked session");
        assert_eq!(st.roost_sync_state.phase, "retrying");
        assert_eq!(st.roost_sync_state.http_status, Some(503));
        assert_eq!(st.recovery_backoff_step, 2);
        assert_eq!(st.reason.as_deref(), Some("upstream_503"));
    }
    // Verify `evaluate_session_recovery_trigger` STILL fires on `Healthy` transition!
    let mut armed = HashSet::from([sid.clone()]);
    let healthy_statuses = vec![RemoteStatus {
        namespace: ws.0.clone(),
        remote_id: DEFAULT_REMOTE_ID.to_string(),
        health: RemoteHealthState::Current,
        paused: false,
        pending_outbox: 0,
        unsealed_outbox: 0,
        sealed_outbox: 0,
        blocked_rooms: Vec::new(),
        last_error: None,
    }];
    let ready =
        coord.collect_sessions_to_recover_on_remote_status(&healthy_statuses, &mut armed, 1);
    assert_eq!(
        ready.len(),
        1,
        "session must stay armed for recovery after local refresh"
    );
    assert_eq!(ready[0].0, sid);

    // --- Repro A2: local refresh MUST preserve non-halted HTTP 403 `"refused"` (and `write_blocked`,
    // `synced == false`, `status == "error"`)! ---
    {
        let mut store = coord.store.lock();
        let st = store.sessions.get_mut(&sid).expect("tracked session");
        st.roost_sync_state = RoostHistorySyncState {
            source: "streams".to_string(),
            phase: "refused".to_string(),
            http_status: Some(403),
            write_blocked: Some(true),
        };
        st.reason = Some("write denied".to_string());
        st.synced = false;
        st.status = "error".to_string();
    }
    coord
        .refresh_session(&sid, false, true)
        .await
        .expect("local refresh during HTTP 403 refused");
    {
        let store = coord.store.lock();
        let st = store.sessions.get(&sid).expect("tracked session");
        assert_eq!(st.roost_sync_state.phase, "refused");
        assert_eq!(st.roost_sync_state.http_status, Some(403));
        assert_eq!(st.roost_sync_state.write_blocked, Some(true));
        assert_eq!(st.reason.as_deref(), Some("write denied"));
        assert!(!st.synced);
        assert_eq!(st.status, "error");
    }

    // --- Repro B: `refresh_session(sid, false, true)` while recovery waiter is pending MUST NOT
    // steal `dirty_pull`, so the recovery pull executes once permits free! ---
    let before_syncs = sync_calls.load(Ordering::SeqCst);
    let gate = coord.session_refresh_gate(&sid);
    // Saturate all background recovery permits deterministically so `spawn_recovery_task` marks
    // `dirty_pull = true`, claims the waiter slot, and parks waiting for a permit (no sleep races).
    let mut held_permits = Vec::new();
    while let Ok(permit) = Arc::clone(&coord.background_recovery_permits).try_acquire_owned() {
        held_permits.push(permit);
    }
    coord.spawn_recovery_task(
        sid.clone(),
        Duration::ZERO,
        coord.current_namespace_cancel(),
    );
    assert!(
        gate.dirty_pull.load(Ordering::Acquire),
        "spawn_recovery_task must set dirty_pull"
    );

    // Run foreground local refreshes (with and without `dirty_local`) while recovery is parked.
    gate.mark_dirty(false);
    coord
        .refresh_session(&sid, false, true)
        .await
        .expect("first local refresh while recovery parked");
    assert!(
        gate.dirty_pull.load(Ordering::Acquire),
        "local refresh must NEVER steal dirty_pull"
    );
    assert!(
        !gate.dirty_local.load(Ordering::Acquire),
        "local refresh must still consume dirty_local"
    );
    coord
        .refresh_session(&sid, false, true)
        .await
        .expect("second local refresh while recovery parked");
    assert!(
        gate.dirty_pull.load(Ordering::Acquire),
        "repeated local refresh must STILL preserve dirty_pull"
    );
    assert_eq!(
        sync_calls.load(Ordering::SeqCst),
        before_syncs,
        "local refreshes must not run SyncRooms"
    );

    // Release permits: parked recovery task wakes, sees `dirty_pull == true`, and executes pull!
    drop(held_permits);
    tokio::time::timeout(
        Duration::from_secs(3),
        sync_rx.wait_for(|&count| count > before_syncs),
    )
    .await
    .expect("timed out waiting for recovery SyncRooms")
    .expect("sync watch channel stayed open");
    assert!(
        sync_calls.load(Ordering::SeqCst) > before_syncs,
        "recovery task must have called SyncRooms"
    );

    // Wait for recovery task to finish updating `roost_sync_state` to `"ready"` under `gate.lock`.
    let _after_guard = gate.lock.lock().await;
    assert_eq!(
        coord
            .store
            .lock()
            .sessions
            .get(&sid)
            .expect("tracked session")
            .roost_sync_state
            .phase,
        "ready",
        "completed recovery pull must promote session back to ready"
    );
    drop(_after_guard);

    hub.stop_all();
    srv_task.abort();
}

#[tokio::test]
async fn p1_1_unsynced_syncing_local_refresh_never_promotes_and_forbidden_sets_refused_state() {
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, RemoteHealthState, RemoteStatus, RepoError, RpcResult,
        ServerMessage, TxId, decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use std::sync::atomic::AtomicU8;
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    let (client_io, server_io) = duplex(256 * 1024);
    let ws = WorkspaceId("ws-p1-1".to_string());
    let sid = SessionId("sess-p1-1".to_string());
    let ws_srv = ws.0.clone();
    let sync_calls = Arc::new(AtomicUsize::new(0));
    let sync_calls_srv = Arc::clone(&sync_calls);
    // 0 = healthy, 1 = DocRead returns Forbidden (HTTP 403), 2 = RoostRead returns Forbidden (HTTP 403)
    let read_fault = Arc::new(AtomicU8::new(0));
    let read_fault_srv = Arc::clone(&read_fault);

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
            let msg = match env.request {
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
                ClientRequest::DocRead { .. } => {
                    if read_fault_srv.load(Ordering::SeqCst) == 1 {
                        ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Protocol("remote rejected the write (403)".into()),
                        }
                    } else {
                        ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::DocSnapshot {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                value: serde_json::from_value(serde_json::json!({ "history": [] }))
                                    .expect("doc"),
                            },
                        }
                    }
                }
                ClientRequest::RoostRead { .. } => {
                    if read_fault_srv.load(Ordering::SeqCst) == 2 {
                        ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Protocol("write denied (403)".into()),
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

    // Part (a): Track session in initial unsynced `"syncing"` state (before first remote pull).
    {
        let mut store = coord.store.lock();
        let seq = store.bump_order();
        store
            .sessions
            .insert(sid.clone(), TrackedSession::new(seq, None, None, false));
    }
    coord
        .refresh_session(&sid, false, true)
        .await
        .expect("local refresh on syncing session");
    {
        let store = coord.store.lock();
        let st = store.sessions.get(&sid).expect("tracked session");
        assert_eq!(
            st.roost_sync_state.phase, "syncing",
            "pull_once=false MUST NEVER promote unsynced syncing session to ready"
        );
        assert!(!st.synced, "synced must remain false without remote pull");
        assert_eq!(st.status, "syncing");
    }
    assert_eq!(
        sync_calls.load(Ordering::SeqCst),
        0,
        "pull_once=false must not issue SyncRooms"
    );
    assert!(
        !coord
            .session_remote_synced_snapshot(&sid)
            .expect("snapshot")
            .0,
        "session_remote_synced_snapshot must report remote_synced=false while still syncing"
    );

    // Part (b): Perform initial pull -> ready/live, then trigger Forbidden on DocRead AND RoostRead.
    coord
        .refresh_session(&sid, true, true)
        .await
        .expect("initial online pull succeeds");
    assert!(
        coord
            .session_remote_synced_snapshot(&sid)
            .expect("snapshot")
            .0,
        "after clean pull_once=true, remote_synced must be true"
    );

    // Forbidden on DocRead -> MUST transition previously synced session to phase="refused", http_status=403!
    read_fault.store(1, Ordering::SeqCst);
    let doc_err = coord
        .refresh_session(&sid, true, true)
        .await
        .expect_err("DocRead 403 must fail");
    assert_eq!(doc_err.kind, PortErrorKind::Forbidden);
    {
        let store = coord.store.lock();
        let st = store.sessions.get(&sid).expect("tracked session");
        assert_eq!(st.roost_sync_state.phase, "refused");
        assert_eq!(st.roost_sync_state.http_status, Some(403));
        assert_eq!(st.roost_sync_state.write_blocked, Some(true));
    }
    assert!(
        !coord
            .session_remote_synced_snapshot(&sid)
            .expect("snapshot")
            .0,
        "DocRead Forbidden must mark remote_synced=false"
    );

    // Recover back to ready, then trigger Forbidden on RoostRead!
    read_fault.store(0, Ordering::SeqCst);
    coord
        .refresh_session(&sid, true, true)
        .await
        .expect("recover back to ready");
    read_fault.store(2, Ordering::SeqCst);
    let roost_err = coord
        .refresh_session(&sid, true, true)
        .await
        .expect_err("RoostRead 403 must fail");
    assert_eq!(roost_err.kind, PortErrorKind::Forbidden);
    {
        let store = coord.store.lock();
        let st = store.sessions.get(&sid).expect("tracked session");
        assert_eq!(st.roost_sync_state.phase, "refused");
        assert_eq!(st.roost_sync_state.http_status, Some(403));
        assert_eq!(st.roost_sync_state.write_blocked, Some(true));
    }
    assert!(
        !coord
            .session_remote_synced_snapshot(&sid)
            .expect("snapshot")
            .0,
        "RoostRead Forbidden must mark remote_synced=false"
    );

    hub.stop_all();
    srv_task.abort();
}

#[tokio::test]
async fn p1_2_multi_session_sticky_halt_gates_sibling_local_offline_refresh_and_recovers_siblings()
{
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, RemoteHealthState, RemoteStatus, RpcResult, ServerMessage,
        TxId, decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    struct ToggleEncryptedEngine {
        ws: WorkspaceId,
        genesis: String,
        unlocked: AtomicBool,
    }

    #[async_trait::async_trait]
    impl ClientE2eeEngine for ToggleEncryptedEngine {
        fn pinned_mode(&self, ws: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
            (*ws == self.ws).then(|| WorkspaceSecurityMode::Encrypted {
                genesis_hash: self.genesis.clone(),
            })
        }
        fn verify_and_pin_mode(
            &self,
            _ws: &WorkspaceId,
            _next_mode: &WorkspaceSecurityMode,
        ) -> PortResult<()> {
            Ok(())
        }
        async fn seal_outbound_bytes(
            &self,
            _ws: &WorkspaceId,
            plaintext: &[u8],
        ) -> PortResult<Vec<u8>> {
            Ok(plaintext.to_vec())
        }
        async fn open_inbound_bytes(
            &self,
            _ws: &WorkspaceId,
            payload: &[u8],
        ) -> PortResult<Vec<u8>> {
            Ok(payload.to_vec())
        }
        async fn state_v2(&self, ws: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
            if *ws != self.ws {
                return Ok(None);
            }
            if self.unlocked.load(Ordering::SeqCst) {
                Ok(Some(E2eeStateV2::Unlocked {
                    workspace_id: ws.clone(),
                    genesis_hash: self.genesis.clone(),
                    epoch: Some(1),
                    can_seal_writes: true,
                    installed_epochs: vec![1],
                    write_grace_deadline_ms: None,
                }))
            } else {
                Ok(Some(E2eeStateV2::Locked {
                    workspace_id: ws.clone(),
                    genesis_hash: Some(self.genesis.clone()),
                }))
            }
        }
    }

    let (client_io, server_io) = duplex(256 * 1024);
    let ws = WorkspaceId("ws-p1-2".to_string());
    let sid_a = SessionId("sess-p1-2-a".to_string());
    let sid_b = SessionId("sess-p1-2-b".to_string());
    let ws_srv = ws.0.clone();
    let sid_b_doc = crate::rooms::session_doc_id(&sid_b);
    let (sync_b_tx, mut sync_b_rx) = tokio::sync::watch::channel(0usize);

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
            let msg = match env.request {
                ClientRequest::SyncRooms { rooms, .. } => {
                    if rooms.iter().any(|r| r.id == sid_b_doc) {
                        sync_b_tx.send_modify(|c| *c += 1);
                    }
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
    let e2ee = Arc::new(ToggleEncryptedEngine {
        ws: ws.clone(),
        genesis: "ef".repeat(32),
        unlocked: AtomicBool::new(true),
    });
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

    // Open both A and B while unlocked.
    coord
        .open_session(
            OpenSessionParams {
                session_id: sid_a.0.clone(),
                history_start: None,
                history_anchor_id: None,
            },
            true,
        )
        .await
        .expect("open A");
    coord
        .ensure_session(sid_b.0.clone())
        .await
        .expect("ensure B");
    let before_b_syncs = *sync_b_rx.borrow();

    // Sticky workspace halt marks BOTH A and B halted and aborts all observers.
    e2ee.unlocked.store(false, Ordering::SeqCst);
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
    {
        let store = coord.store.lock();
        assert!(store.workspace_e2ee_halt.is_some());
        assert!(store.sessions[&sid_a].e2ee_halted);
        assert!(store.sessions[&sid_b].e2ee_halted);
        assert!(store.sessions[&sid_b].tasks.is_empty());
    }

    // Hold all background recovery permits so when A unhalts the workspace, B's automatically
    // scheduled recovery task is deterministically parked before it pulls.
    let mut held_permits = Vec::new();
    while let Ok(p) = Arc::clone(&coord.background_recovery_permits).try_acquire_owned() {
        held_permits.push(p);
    }

    // Unlock and refresh A -> clears workspace_e2ee_halt, unhalts A, and queues recovery for B.
    e2ee.unlocked.store(true, Ordering::SeqCst);
    coord
        .refresh_session(&sid_a, true, true)
        .await
        .expect("A pulls cleanly and clears workspace_e2ee_halt");
    {
        let store = coord.store.lock();
        assert!(store.workspace_e2ee_halt.is_none());
        assert!(!store.sessions[&sid_a].e2ee_halted);
        assert!(
            store.sessions[&sid_b].e2ee_halted,
            "sibling B must remain e2ee_halted until its own online pull completes"
        );
        assert!(store.sessions[&sid_b].tasks.is_empty());
    }

    // (a1) pull_once=false refresh on halted sibling B while workspace_e2ee_halt is None
    //      MUST fail closed without clearing B.e2ee_halted or spawning observers!
    let local_err = coord
        .refresh_session(&sid_b, false, true)
        .await
        .expect_err("pull_once=false on halted sibling B must fail closed");
    assert_eq!(local_err.kind, PortErrorKind::Forbidden);
    {
        let store = coord.store.lock();
        let st_b = &store.sessions[&sid_b];
        assert!(
            st_b.e2ee_halted,
            "B.e2ee_halted must NOT be cleared by pull_once=false"
        );
        assert!(
            st_b.tasks.is_empty(),
            "B must NOT spawn observers while halted"
        );
        assert_eq!(st_b.roost_sync_state.phase, "refused");
        assert_eq!(st_b.status, "offline");
    }

    // (a2) Offline refresh (`remote_configured = false`) on halted sibling B MUST also fail closed!
    coord.remote_configured.store(false, Ordering::Release);
    let offline_err = coord
        .refresh_session(&sid_b, true, true)
        .await
        .expect_err("offline refresh on halted sibling B must fail closed");
    assert_eq!(offline_err.kind, PortErrorKind::Forbidden);
    {
        let store = coord.store.lock();
        let st_b = &store.sessions[&sid_b];
        assert!(
            st_b.e2ee_halted,
            "offline refresh must NOT clear B.e2ee_halted"
        );
        assert!(
            st_b.tasks.is_empty(),
            "offline refresh must NOT spawn B observers"
        );
    }
    coord.remote_configured.store(true, Ordering::Release);

    // (b) Release permits: the recovery task automatically scheduled when A cleared
    //     `workspace_e2ee_halt` runs online pull for B, unhalts B, and respawns B's observers!
    drop(held_permits);
    tokio::time::timeout(
        Duration::from_secs(3),
        sync_b_rx.wait_for(|&count| count > before_b_syncs),
    )
    .await
    .expect("timed out waiting for automatic sibling B recovery pull")
    .expect("sync_b watch open");

    let gate_b = coord.session_refresh_gate(&sid_b);
    let _guard_b = gate_b.lock.lock().await;
    {
        let store = coord.store.lock();
        let st_b = &store.sessions[&sid_b];
        assert!(
            !st_b.e2ee_halted,
            "automatic sibling recovery pull must unhalt B"
        );
        assert!(st_b.synced, "sibling B must be synced after recovery");
        assert_eq!(st_b.roost_sync_state.phase, "ready");
        assert_eq!(st_b.status, "live");
        assert!(
            !st_b.tasks.is_empty(),
            "sibling B must respawn live observers after clean online pull"
        );
    }
    drop(_guard_b);

    hub.stop_all();
    srv_task.abort();
}

/// Regression for `#435` P1-2:
/// 1. `coord.ensure_session(s1)` when `already_synced == true` after custody transitions to
///    `UpgradeRequired` / `Locked` / `StoreError` MUST run `resolve_e2ee_custody_state`, halt `s1`,
///    broadcast `SessionEventPayload(offline, refused, reason="e2ee_*")`, and return canonical
///    `Err(Forbidden("e2ee_*"))` (never returning `Ok(())` or spawning observers).
/// 2. Cold `coord.open_session(s2)` and `coord.ensure_session(s3)` MUST await custody verification
///    BEFORE calling `spawn_session_observers`, so zero observers exist while `state_v2().await` is
///    in flight or after custody returns `Terminal`.
#[tokio::test]
async fn p1_2_open_and_ensure_session_verify_custody_before_observers_and_already_synced() {
    struct GatedCustodyEngine {
        ws: WorkspaceId,
        genesis: String,
        state: parking_lot::RwLock<PortResult<Option<E2eeStateV2>>>,
        gate: parking_lot::Mutex<Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>>,
    }

    #[async_trait::async_trait]
    impl ClientE2eeEngine for GatedCustodyEngine {
        fn pinned_mode(&self, ws: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
            (ws == &self.ws).then(|| WorkspaceSecurityMode::Encrypted {
                genesis_hash: self.genesis.clone(),
            })
        }

        fn verify_and_pin_mode(
            &self,
            _ws: &WorkspaceId,
            _mode: &WorkspaceSecurityMode,
        ) -> PortResult<()> {
            Ok(())
        }

        fn workspace_security_mode(&self, ws: &WorkspaceId) -> WorkspaceSecurityMode {
            if ws == &self.ws {
                WorkspaceSecurityMode::Encrypted {
                    genesis_hash: self.genesis.clone(),
                }
            } else {
                WorkspaceSecurityMode::Unknown
            }
        }

        async fn open_inbound_bytes(&self, _ws: &WorkspaceId, bytes: &[u8]) -> PortResult<Vec<u8>> {
            Ok(bytes.to_vec())
        }

        async fn seal_outbound_bytes(
            &self,
            _ws: &WorkspaceId,
            bytes: &[u8],
        ) -> PortResult<Vec<u8>> {
            Ok(bytes.to_vec())
        }

        async fn state_v2(&self, _ws: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
            let pair = self.gate.lock().take();
            if let Some((entered, release)) = pair {
                entered.notify_one();
                release.notified().await;
            }
            match &*self.state.read() {
                Ok(state) => Ok(state.clone()),
                Err(err) => Err(PortError::new(err.kind, err.message.clone())),
            }
        }
    }

    let ws = WorkspaceId("ws-p1-2-custody-precheck".to_string());
    let g = "cd".repeat(32);

    // Part A: `already_synced == true` `ensure_session(s1)` across UpgradeRequired / Locked / StoreError.
    let transitions: [(&str, PortResult<Option<E2eeStateV2>>, &str, bool); 3] = [
        (
            "UpgradeRequired",
            Ok(Some(E2eeStateV2::UpgradeRequired {
                workspace_id: ws.clone(),
                upgrade_required: "v99".to_string(),
            })),
            "e2ee_upgrade_required",
            false,
        ),
        (
            "Locked",
            Ok(Some(E2eeStateV2::Locked {
                workspace_id: ws.clone(),
                genesis_hash: Some(g.clone()),
            })),
            "e2ee_workspace_locked",
            true,
        ),
        (
            "StoreError",
            Err(PortError::new(
                PortErrorKind::Internal,
                "sqlite_e2ee_store_io_error",
            )),
            "e2ee_workspace_locked",
            true,
        ),
    ];

    for (idx, (label, next_state, expected_reason, expect_purge)) in
        transitions.into_iter().enumerate()
    {
        let (client_io, server_io) = duplex(65_536);
        let srv = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            loop {
                let mut len_buf = [0u8; 4];
                if reader.read_exact(&mut len_buf).await.is_err() {
                    break;
                }
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len];
                if reader.read_exact(&mut body).await.is_err() {
                    break;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                    break;
                };
                let msg = match env.request {
                    ClientRequest::DocRead { .. } => ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::DocSnapshot {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            value: serde_json::from_value(serde_json::json!({
                                "history": [{ "id": "t-1", "role": "user", "text": "secret" }]
                            }))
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
        let e2ee = Arc::new(GatedCustodyEngine {
            ws: ws.clone(),
            genesis: g.clone(),
            state: parking_lot::RwLock::new(Ok(Some(E2eeStateV2::Unlocked {
                workspace_id: ws.clone(),
                genesis_hash: g.clone(),
                epoch: Some(1),
                can_seal_writes: true,
                installed_epochs: vec![1],
                write_grace_deadline_ms: None,
            }))),
            gate: parking_lot::Mutex::new(None),
        });
        let (role_policies, default_role_policy) = default_role_policies();
        let hub = SessionSyncHub::new(
            clock,
            Arc::clone(&bus),
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            role_policies,
            default_role_policy,
        );
        let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
        let coord = hub.ensure_workspace(&ws, ns, None, false);

        let sid = SessionId(format!("s-already-synced-{idx}"));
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
            .expect("open s1 while unlocked");
        {
            let store = coord.store.lock();
            let st = &store.sessions[&sid];
            assert!(st.synced && !st.e2ee_halted && store.workspace_e2ee_halt.is_none());
            assert!(st.doc_value.is_some());
            assert!(!st.tasks.is_empty());
        }

        // Transition custody WITHOUT latching `workspace_e2ee_halt`, then call `ensure_session`.
        *e2ee.state.write() = next_state;
        let mut rx = bus.subscribe();
        let err = coord
            .ensure_session(sid.0.clone())
            .await
            .expect_err(&format!(
                "{label}: ensure_session on already_synced must fail closed"
            ));
        assert_eq!(err.kind, PortErrorKind::Forbidden, "{label}: {err:?}");
        assert_eq!(err.message, expected_reason, "{label}: {err:?}");

        {
            let store = coord.store.lock();
            let st = &store.sessions[&sid];
            assert!(
                store.workspace_e2ee_halt.is_some(),
                "{label}: workspace_e2ee_halt must latch"
            );
            assert!(st.e2ee_halted, "{label}: s1 must be e2ee_halted");
            assert!(st.tasks.is_empty(), "{label}: s1 observers must be aborted");
            assert_eq!(st.status, "offline");
            assert_eq!(st.roost_sync_state.phase, "refused");
            if expect_purge {
                assert!(
                    st.doc_value.is_none(),
                    "{label}: decrypted cache must be purged"
                );
            } else {
                assert!(
                    st.doc_value.is_some(),
                    "{label}: UpgradeRequired preserves local decrypted cache"
                );
            }
        }

        let mut saw_refused = false;
        while let Ok(ev) = rx.try_recv() {
            if let ClientEventKind::Runtime { event_json } = ev.kind
                && let Ok(val) = serde_json::from_str::<serde_json::Value>(&event_json)
                && val["method"] == "session"
                && val["payload"]["sessionId"] == sid.0
                && let Some(raw) = val["payload"]["session"].as_str()
                && let Ok(sess) = serde_json::from_str::<serde_json::Value>(raw)
                && sess["status"] == "offline"
                && sess["reason"] == expected_reason
                && sess["historySync"]["phase"] == "refused"
            {
                saw_refused = true;
            }
        }
        assert!(
            saw_refused,
            "{label}: ensure_session must broadcast SessionEventPayload(offline, refused, reason={expected_reason})"
        );
        hub.stop_all();
        srv.abort();
    }

    // Part B: Cold `open_session(s2)` and `ensure_session(s3)` MUST NOT spawn any observers while
    // `state_v2().await` is in flight or when custody resolves to `Terminal`.
    let (client_io, server_io) = duplex(65_536);
    let srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        loop {
            let mut len_buf = [0u8; 4];
            if reader.read_exact(&mut len_buf).await.is_err() {
                break;
            }
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                break;
            };
            let msg = ServerMessage::Ok {
                req_id: env.req_id,
                data: RpcResult::Ack {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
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
    let e2ee = Arc::new(GatedCustodyEngine {
        ws: ws.clone(),
        genesis: g.clone(),
        state: parking_lot::RwLock::new(Ok(Some(E2eeStateV2::Locked {
            workspace_id: ws.clone(),
            genesis_hash: Some(g.clone()),
        }))),
        gate: parking_lot::Mutex::new(None),
    });
    let (role_policies, default_role_policy) = default_role_policies();
    let hub = SessionSyncHub::new(
        clock,
        bus,
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        role_policies,
        default_role_policy,
    );
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let coord = hub.ensure_workspace(&ws, ns, None, false);

    // Cold `open_session(s2)` paused inside `state_v2().await`.
    let sid_open = SessionId("s-cold-open-no-obs".to_string());
    let entered_open = Arc::new(tokio::sync::Notify::new());
    let release_open = Arc::new(tokio::sync::Notify::new());
    *e2ee.gate.lock() = Some((Arc::clone(&entered_open), Arc::clone(&release_open)));
    let coord_open = Arc::clone(&coord);
    let sid_open_task = sid_open.0.clone();
    let open_handle = tokio::spawn(async move {
        coord_open
            .open_session(
                OpenSessionParams {
                    session_id: sid_open_task,
                    history_start: None,
                    history_anchor_id: None,
                },
                true,
            )
            .await
    });
    tokio::time::timeout(Duration::from_secs(2), entered_open.notified())
        .await
        .expect("open_session must enter state_v2 custody check");
    {
        let store = coord.store.lock();
        let st = store
            .sessions
            .get(&sid_open)
            .expect("s2 tracked before custody check");
        assert!(
            st.tasks.is_empty(),
            "open_session MUST NOT spawn observers while state_v2().await is in flight"
        );
    }
    release_open.notify_one();
    let open_err = open_handle
        .await
        .expect("join open_session")
        .expect_err("locked open_session must fail closed");
    assert_eq!(open_err.kind, PortErrorKind::Forbidden);
    assert_eq!(open_err.message, "e2ee_workspace_locked");
    {
        let store = coord.store.lock();
        let st = &store.sessions[&sid_open];
        assert!(st.e2ee_halted);
        assert!(st.tasks.is_empty());
    }

    // Clear workspace halt to test cold `ensure_session(s3)` with `StoreError` paused mid-flight.
    coord.store.lock().workspace_e2ee_halt = None;
    *e2ee.state.write() = Err(PortError::new(
        PortErrorKind::Internal,
        "sqlite_e2ee_store_corrupt",
    ));
    let sid_ensure = SessionId("s-cold-ensure-no-obs".to_string());
    let entered_ensure = Arc::new(tokio::sync::Notify::new());
    let release_ensure = Arc::new(tokio::sync::Notify::new());
    *e2ee.gate.lock() = Some((Arc::clone(&entered_ensure), Arc::clone(&release_ensure)));
    let coord_ensure = Arc::clone(&coord);
    let sid_ensure_task = sid_ensure.0.clone();
    let ensure_handle =
        tokio::spawn(async move { coord_ensure.ensure_session(sid_ensure_task).await });
    tokio::time::timeout(Duration::from_secs(2), entered_ensure.notified())
        .await
        .expect("ensure_session must enter state_v2 custody check");
    {
        let store = coord.store.lock();
        let st = store
            .sessions
            .get(&sid_ensure)
            .expect("s3 tracked before custody check");
        assert!(
            st.tasks.is_empty(),
            "ensure_session MUST NOT spawn observers while state_v2().await is in flight"
        );
    }
    release_ensure.notify_one();
    let ensure_err = ensure_handle
        .await
        .expect("join ensure_session")
        .expect_err("store-error ensure_session must fail closed");
    assert_eq!(ensure_err.kind, PortErrorKind::Forbidden);
    assert_eq!(ensure_err.message, "e2ee_workspace_locked");
    {
        let store = coord.store.lock();
        let st = &store.sessions[&sid_ensure];
        assert!(st.e2ee_halted);
        assert!(st.tasks.is_empty());
    }

    hub.stop_all();
    srv.abort();
}
