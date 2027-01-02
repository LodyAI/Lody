#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::*;
use async_trait::async_trait;
use lody_ports::VirtualClock;
use loro_repo_client::loro_repo_types::{
    BlockedRoomStatus, ClientEnvelope, ClientRequest, RemoteStatus, RpcResult, ServerMessage, TxId,
    UpdateOrigin, decode_json_body, encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize};
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

fn pseudo_random_ascii(len: usize) -> String {
    let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
    let mut out = String::with_capacity(len);
    for _ in 0..len {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        let ch = b'A' + (state % 26) as u8;
        out.push(ch as char);
    }
    out
}

#[test]
fn a2_5_today_snapshot_over_8mib_saves_and_reopens_without_data_loss() {
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let mgr = TodayManager::new(clock.clone());
    let date = "2026-12-12";

    mgr.open_page("ws-a2", "u-a2", date, None)
        .expect("open empty page");

    // Use high-entropy text so Loro's exported snapshot exceeds the former 8 MiB cap.
    let large_text = pseudo_random_ascii(9 * 1024 * 1024);
    let cmd_res = mgr
        .run_command(
            "ws-a2",
            "u-a2",
            date,
            TodayCommand::InsertFirst {
                text: Some(large_text.clone()),
                parent_id: None,
            },
        )
        .expect("insert large text");

    let saved_b64 = cmd_res
        .page
        .snapshot_base64
        .expect("snapshot > 8 MiB must not be silently dropped on save");
    let saved_bytes = BASE64_STANDARD.decode(&saved_b64).expect("decode b64");
    assert!(
        saved_bytes.len() > 8 * 1024 * 1024,
        "expected exported Loro snapshot > 8 MiB, got {} bytes",
        saved_bytes.len()
    );

    mgr.close_page("ws-a2", "u-a2", date).expect("close page");

    // Reopen into a fresh manager from the >8 MiB cached snapshot.
    let reopened_mgr = TodayManager::new(clock);
    let reopened = reopened_mgr
        .open_page("ws-a2", "u-a2", date, Some(&saved_b64))
        .expect("reopen > 8 MiB page");
    assert!(!reopened.is_empty);
    assert_eq!(reopened.visible.len(), 1);
    assert_eq!(reopened.visible[0].text, large_text);

    // append_session on a >8 MiB closed page must also preserve snapshot_base64.
    reopened_mgr
        .close_page("ws-a2", "u-a2", date)
        .expect("close reopened page");
    let appended = reopened_mgr
        .append_session("ws-a2", "u-a2", date, "sess-large", Some(&saved_b64))
        .expect("append session to > 8 MiB page");
    let appended_b64 = appended
        .snapshot_base64
        .expect("append_session must return > 8 MiB snapshot_base64");
    let appended_bytes = BASE64_STANDARD
        .decode(&appended_b64)
        .expect("decode appended b64");
    assert!(appended_bytes.len() > 8 * 1024 * 1024);

    let after_append = reopened_mgr
        .open_page("ws-a2", "u-a2", date, Some(&appended_b64))
        .expect("reopen after append_session");
    assert_eq!(after_append.visible.len(), 2);
    assert_eq!(after_append.visible[0].text, large_text);
}

struct FakeTodayE2ee {
    ws: WorkspaceId,
    genesis: String,
    installed_epoch: AtomicU32,
    target_epoch: AtomicU32,
    advance_on_refresh: AtomicBool,
    revoke_on_refresh: AtomicBool,
    revoked: AtomicBool,
    refresh_calls: AtomicUsize,
}

impl FakeTodayE2ee {
    fn new(ws: WorkspaceId) -> Self {
        Self {
            ws,
            genesis: "a".repeat(64),
            installed_epoch: AtomicU32::new(0),
            target_epoch: AtomicU32::new(1),
            advance_on_refresh: AtomicBool::new(true),
            revoke_on_refresh: AtomicBool::new(false),
            revoked: AtomicBool::new(false),
            refresh_calls: AtomicUsize::new(0),
        }
    }
}

#[async_trait]
impl ClientE2eeEngine for FakeTodayE2ee {
    fn pinned_mode(&self, ws: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        (ws == &self.ws).then(|| WorkspaceSecurityMode::Encrypted {
            genesis_hash: self.genesis.clone(),
        })
    }

    fn verify_and_pin_mode(&self, _: &WorkspaceId, _: &WorkspaceSecurityMode) -> PortResult<()> {
        Ok(())
    }

    async fn seal_outbound_bytes(&self, _: &WorkspaceId, p: &[u8]) -> PortResult<Vec<u8>> {
        Ok(p.to_vec())
    }

    async fn open_inbound_bytes(&self, _: &WorkspaceId, p: &[u8]) -> PortResult<Vec<u8>> {
        if self.revoked.load(Ordering::SeqCst) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_device_revoked",
            ));
        }
        Ok(p.to_vec())
    }

    async fn state_v2(&self, _: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        if self.revoked.load(Ordering::SeqCst) {
            return Ok(Some(E2eeStateV2::Wiped {
                workspace_id: self.ws.clone(),
                wiped_reason: "device_revoked".to_string(),
            }));
        }
        let ep = self.installed_epoch.load(Ordering::SeqCst);
        Ok(Some(E2eeStateV2::Unlocked {
            workspace_id: self.ws.clone(),
            genesis_hash: self.genesis.clone(),
            epoch: Some(ep),
            can_seal_writes: true,
            installed_epochs: (0..=ep).collect(),
            write_grace_deadline_ms: None,
        }))
    }

    async fn execute_s5_rpc(
        &self,
        method: &str,
        _: serde_json::Value,
    ) -> PortResult<serde_json::Value> {
        assert_eq!(method, "e2eeRefresh");
        self.refresh_calls.fetch_add(1, Ordering::SeqCst);
        if self.revoke_on_refresh.load(Ordering::SeqCst) {
            self.revoked.store(true, Ordering::SeqCst);
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_device_revoked",
            ));
        }
        if self.advance_on_refresh.load(Ordering::SeqCst) {
            self.installed_epoch
                .store(self.target_epoch.load(Ordering::SeqCst), Ordering::SeqCst);
        }
        Ok(json!({ "ok": true }))
    }
}

struct FakeTodayServer {
    repo: Arc<RepoClient>,
    pending_epoch_frames: Arc<Mutex<BTreeMap<u32, Vec<u8>>>>,
    invalid_frame: Arc<AtomicBool>,
    status_tx: mpsc::UnboundedSender<RemoteStatus>,
    task: JoinHandle<()>,
}

impl Drop for FakeTodayServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn remote_status_for(ws: &str, doc_id: &str, blocked: bool, invalid_frame: bool) -> RemoteStatus {
    let blocked_rooms = if blocked {
        vec![BlockedRoomStatus {
            room: RoomKey::doc(doc_id),
            direction: BlockedDirection::Open,
            writer: None,
            kind: if invalid_frame {
                ProtectFailureKind::InvalidFrame
            } else {
                ProtectFailureKind::UnknownKey
            },
            message: if invalid_frame {
                "bad frame"
            } else {
                "missing epoch"
            }
            .to_string(),
            open_failures: 1,
        }]
    } else {
        Vec::new()
    };
    RemoteStatus {
        namespace: ws.to_string(),
        remote_id: "default".to_string(),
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
    }
}

fn spawn_fake_today_server(
    ws: &str,
    doc_id: &str,
    baseline: Vec<u8>,
    e2ee: Arc<FakeTodayE2ee>,
) -> FakeTodayServer {
    let (client_io, server_io) = duplex(256 * 1024);
    let pending_epoch_frames = Arc::new(Mutex::new(BTreeMap::<u32, Vec<u8>>::new()));
    let invalid_frame = Arc::new(AtomicBool::new(false));
    let (status_tx, mut status_rx) = mpsc::unbounded_channel::<RemoteStatus>();
    let pending_srv = Arc::clone(&pending_epoch_frames);
    let invalid_srv = Arc::clone(&invalid_frame);
    let ws_srv = ws.to_string();
    let doc_srv = doc_id.to_string();
    let task = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let (mut doc_sub, mut status_sub, mut next_sub, mut tx_seq, mut rtx) =
            (None, None, 1u64, 2u64, 1u64);
        let mut len_buf = [0u8; 4];
        loop {
            tokio::select! {
                Some(st) = status_rx.recv() => {
                    if let Some(sub_id) = status_sub {
                        let msg = ServerMessage::RemoteStatusPatch { sub_id, statuses: vec![st] };
                        if let Ok(frame) = encode_length_prefixed(&msg) {
                            drop(writer.write_all(&frame).await);
                        }
                    }
                }
                read = reader.read_exact(&mut len_buf) => {
                    if read.is_err() { break; }
                    let mut body = vec![0u8; u32::from_be_bytes(len_buf) as usize];
                    if reader.read_exact(&mut body).await.is_err() { break; }
                    let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else { continue; };
                    let data = match env.request {
                        ClientRequest::DocSubscribeUpdates { .. } => {
                            let sid = next_sub;
                            next_sub += 1;
                            doc_sub = Some(sid);
                            RpcResult::Subscribed {
                                sub_id: sid, tx_id: TxId(1), room_tx_id: TxId(rtx),
                                snapshot: serde_json::from_value(json!(null)).unwrap(),
                            }
                        }
                        ClientRequest::LoroExportRaw { .. } => RpcResult::RawBytes {
                            tx_id: TxId(1), room_tx_id: TxId(rtx),
                            bytes_b64: BASE64_STANDARD.encode(&baseline),
                        },
                        ClientRequest::SubscribeRemoteStatus { .. } => {
                            let sid = next_sub;
                            next_sub += 1;
                            status_sub = Some(sid);
                            let blocked = e2ee.installed_epoch.load(Ordering::SeqCst)
                                < e2ee.target_epoch.load(Ordering::SeqCst)
                                || invalid_srv.load(Ordering::SeqCst);
                            RpcResult::RemoteStatusSubscribed {
                                sub_id: sid,
                                statuses: vec![remote_status_for(&ws_srv, &doc_srv, blocked, invalid_srv.load(Ordering::SeqCst))],
                            }
                        }
                        ClientRequest::GetRemoteStatus { .. } => {
                            let blocked = e2ee.installed_epoch.load(Ordering::SeqCst)
                                < e2ee.target_epoch.load(Ordering::SeqCst)
                                || invalid_srv.load(Ordering::SeqCst);
                            RpcResult::RemoteStatusSnapshot {
                                statuses: vec![remote_status_for(&ws_srv, &doc_srv, blocked, invalid_srv.load(Ordering::SeqCst))],
                            }
                        }
                        ClientRequest::SyncRooms { .. } => {
                            let inst = e2ee.installed_epoch.load(Ordering::SeqCst);
                            let tgt = e2ee.target_epoch.load(Ordering::SeqCst);
                            if invalid_srv.load(Ordering::SeqCst) || inst < tgt {
                                RpcResult::SyncReport { tx_id: TxId(tx_seq), pushed_frames: 0, pulled_frames: 0, blocked_rooms: 1, receiving_held: false }
                            } else {
                                let ready: Vec<Vec<u8>> = {
                                    let mut guard = pending_srv.lock().unwrap();
                                    let keys: Vec<u32> = guard.keys().copied().filter(|e| *e <= inst).collect();
                                    keys.into_iter().filter_map(|e| guard.remove(&e)).collect()
                                };
                                let pulled = ready.len();
                                if pulled > 0 && let Some(sub_id) = doc_sub {
                                    let updates: Vec<_> = ready.iter().map(|b| json!({ "update": BASE64_STANDARD.encode(b) })).collect();
                                    let from = rtx; rtx += 1; tx_seq += 1;
                                    let patch = ServerMessage::FlockChanges {
                                        sub_id, from_room_tx_id: TxId(from), tx_id: TxId(tx_seq), room_tx_id: TxId(rtx),
                                        changes: serde_json::from_value(json!(updates)).unwrap(), gap: false, origin: UpdateOrigin::Remote,
                                    };
                                    if let Ok(frame) = encode_length_prefixed(&patch) {
                                        drop(writer.write_all(&frame).await);
                                    }
                                }
                                RpcResult::SyncReport { tx_id: TxId(tx_seq), pushed_frames: 0, pulled_frames: pulled, blocked_rooms: 0, receiving_held: false }
                            }
                        }
                        _ => RpcResult::ack(TxId(tx_seq), TxId(rtx)),
                    };
                    tx_seq += 1;
                    if let Ok(frame) = encode_length_prefixed(&ServerMessage::Ok { req_id: env.req_id, data }) {
                        drop(writer.write_all(&frame).await);
                    }
                }
            }
        }
    });
    FakeTodayServer {
        repo: RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        ),
        pending_epoch_frames,
        invalid_frame,
        status_tx,
        task,
    }
}

fn seed_today_chain(
    clock: Arc<VirtualClock>,
    ws: &str,
    uid: &str,
    date: &str,
    rows: &[&str],
) -> Vec<Vec<u8>> {
    let mgr = TodayManager::new(clock);
    mgr.open_page(ws, uid, date, None).unwrap();
    let mut prev: Option<(String, usize)> = None;
    let mut snapshots = Vec::with_capacity(rows.len());
    for row in rows {
        let (node_id, len) = match prev.take() {
            None => {
                let res = mgr
                    .run_command(
                        ws,
                        uid,
                        date,
                        TodayCommand::InsertFirst {
                            text: Some((*row).to_string()),
                            parent_id: None,
                        },
                    )
                    .unwrap();
                let created = res.page.visible.last().unwrap();
                (created.id.clone(), created.text.len())
            }
            Some((prev_id, offset)) => {
                let split = mgr
                    .run_command(
                        ws,
                        uid,
                        date,
                        TodayCommand::Split {
                            node_id: prev_id,
                            offset,
                            into_children: Some(false),
                        },
                    )
                    .unwrap();
                let new_id = split.page.visible.last().unwrap().id.clone();
                mgr.run_command(
                    ws,
                    uid,
                    date,
                    TodayCommand::EditText {
                        node_id: new_id.clone(),
                        text: (*row).to_string(),
                        mentions: Vec::new(),
                        caret_offset: None,
                    },
                )
                .unwrap();
                (new_id, row.len())
            }
        };
        prev = Some((node_id, len));
        snapshots.push(mgr.export_all_updates_bytes(ws, uid, date).unwrap());
    }
    snapshots
}

#[tokio::test]
async fn open_page_synced_auto_advances_epoch_cooldown_invalid_frame_revocation_and_status_task() {
    let (ws, uid, date) = ("ws-k2b", "u-dave", "2026-12-26");
    let doc_id = get_today_doc_id(uid, &parse_today_date(date).unwrap()).unwrap();
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let chain = seed_today_chain(
        clock.clone(),
        ws,
        uid,
        date,
        &["CANARY_EP0", "CANARY_EP1", "CANARY_EP2"],
    );
    let (ep0, ep1, ep2) = (chain[0].clone(), chain[1].clone(), chain[2].clone());

    // 1. Auto-advances 0 -> 1 and 1 -> 2 at same timestamp without manual e2eeRefresh.
    let e2ee = Arc::new(FakeTodayE2ee::new(WorkspaceId(ws.into())));
    let srv = spawn_fake_today_server(ws, &doc_id, ep0.clone(), e2ee.clone());
    srv.pending_epoch_frames
        .lock()
        .unwrap()
        .insert(1, ep1.clone());
    let mgr = Arc::new(TodayManager::new(clock.clone()));
    mgr.attach_repo_client(srv.repo.clone(), Some(e2ee.clone()), Some("default".into()));
    let snap1 = mgr.open_page_synced(ws, uid, date).await.unwrap();
    let texts1: Vec<_> = snap1.visible.iter().map(|r| r.text.as_str()).collect();
    assert_eq!(texts1, vec!["CANARY_EP0", "CANARY_EP1"]);
    assert_eq!(snap1.sync_state, TodaySyncState::Live);
    assert_eq!(e2ee.refresh_calls.load(Ordering::SeqCst), 1);

    e2ee.target_epoch.store(2, Ordering::SeqCst);
    srv.pending_epoch_frames.lock().unwrap().insert(2, ep2);
    let snap2 = mgr.open_page_synced(ws, uid, date).await.unwrap();
    let texts2: Vec<_> = snap2.visible.iter().map(|r| r.text.as_str()).collect();
    assert_eq!(texts2, vec!["CANARY_EP0", "CANARY_EP1", "CANARY_EP2"]);
    assert_eq!(snap2.sync_state, TodaySyncState::Live);
    assert_eq!(e2ee.refresh_calls.load(Ordering::SeqCst), 2);

    // 2. Cooldown prevents tight retry loop when key is not delivered yet, then recovers at +5000ms.
    let e2ee_cd = Arc::new(FakeTodayE2ee::new(WorkspaceId(ws.into())));
    e2ee_cd.advance_on_refresh.store(false, Ordering::SeqCst);
    let srv_cd = spawn_fake_today_server(ws, &doc_id, ep0.clone(), e2ee_cd.clone());
    srv_cd
        .pending_epoch_frames
        .lock()
        .unwrap()
        .insert(1, ep1.clone());
    let mgr_cd = Arc::new(TodayManager::new(clock.clone()));
    mgr_cd.attach_repo_client(
        srv_cd.repo.clone(),
        Some(e2ee_cd.clone()),
        Some("default".into()),
    );
    for delta_ms in [0u64, 500, 500, 3_500] {
        clock.advance_ms(delta_ms);
        let snap = mgr_cd.open_page_synced(ws, uid, date).await.unwrap();
        assert_eq!(snap.sync_state, TodaySyncState::Offline);
        assert_eq!(
            snap.visible
                .iter()
                .map(|r| r.text.as_str())
                .collect::<Vec<_>>(),
            vec!["CANARY_EP0"]
        );
    }
    assert_eq!(e2ee_cd.refresh_calls.load(Ordering::SeqCst), 1);
    clock.advance_ms(500);
    e2ee_cd.advance_on_refresh.store(true, Ordering::SeqCst);
    let healed = mgr_cd.open_page_synced(ws, uid, date).await.unwrap();
    assert_eq!(healed.sync_state, TodaySyncState::Live);
    assert_eq!(
        healed
            .visible
            .iter()
            .map(|r| r.text.as_str())
            .collect::<Vec<_>>(),
        vec!["CANARY_EP0", "CANARY_EP1"]
    );
    assert_eq!(e2ee_cd.refresh_calls.load(Ordering::SeqCst), 2);

    // 3. InvalidFrame skips refresh; revocation during refresh fails closed.
    let e2ee_inv = Arc::new(FakeTodayE2ee::new(WorkspaceId(ws.into())));
    let srv_inv = spawn_fake_today_server(ws, &doc_id, ep0.clone(), e2ee_inv.clone());
    srv_inv.invalid_frame.store(true, Ordering::SeqCst);
    let mgr_inv = Arc::new(TodayManager::new(clock.clone()));
    mgr_inv.attach_repo_client(
        srv_inv.repo.clone(),
        Some(e2ee_inv.clone()),
        Some("default".into()),
    );
    assert_eq!(
        mgr_inv
            .open_page_synced(ws, uid, date)
            .await
            .unwrap()
            .sync_state,
        TodaySyncState::Offline
    );
    assert_eq!(e2ee_inv.refresh_calls.load(Ordering::SeqCst), 0);
    srv_inv.invalid_frame.store(false, Ordering::SeqCst);
    e2ee_inv.revoke_on_refresh.store(true, Ordering::SeqCst);
    let rev_err = mgr_inv.open_page_synced(ws, uid, date).await.unwrap_err();
    assert_eq!(rev_err.kind, PortErrorKind::Forbidden);

    // 4. Live status_task heals a ProtectionBlocked Today page and emits TodayPageUpdated.
    let e2ee_live = Arc::new(FakeTodayE2ee::new(WorkspaceId(ws.into())));
    e2ee_live.target_epoch.store(0, Ordering::SeqCst);
    let srv_live = spawn_fake_today_server(ws, &doc_id, ep0, e2ee_live.clone());
    let mgr_live = Arc::new(TodayManager::new(clock));
    let (tx, mut rx) = mpsc::unbounded_channel();
    mgr_live.add_event_listener(Arc::new(move |ev| {
        if let TodayEvent::TodayPageUpdated(p) = ev
            && p.visible.iter().any(|r| r.text == "CANARY_EP1")
        {
            drop(tx.send(p));
        }
    }));
    mgr_live.attach_repo_client(
        srv_live.repo.clone(),
        Some(e2ee_live.clone()),
        Some("default".into()),
    );
    assert_eq!(
        mgr_live
            .open_page_synced(ws, uid, date)
            .await
            .unwrap()
            .sync_state,
        TodaySyncState::Live
    );
    e2ee_live.target_epoch.store(1, Ordering::SeqCst);
    srv_live.pending_epoch_frames.lock().unwrap().insert(1, ep1);
    srv_live
        .status_tx
        .send(remote_status_for(ws, &doc_id, true, false))
        .unwrap();
    let updated = tokio::time::timeout(Duration::from_secs(3), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        updated
            .visible
            .iter()
            .map(|r| r.text.as_str())
            .collect::<Vec<_>>(),
        vec!["CANARY_EP0", "CANARY_EP1"]
    );
    assert_eq!(e2ee_live.refresh_calls.load(Ordering::SeqCst), 1);
}
