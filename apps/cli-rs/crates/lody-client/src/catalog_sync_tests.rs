#![expect(clippy::disallowed_methods, reason = "test helper task")]
use std::sync::atomic::AtomicUsize;

use super::*;
use lody_ports::VirtualClock;
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, FlockEntry, FlockReadPage, FlockStateEntry, RpcResult,
    ServerMessage, TxId, decode_json_body, encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

#[tokio::test]
async fn attach_workspace_rebinds_coordinator_to_promoted_namespace_on_online_upgrade() {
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
                ClientRequest::FlockScan { .. } => RpcResult::FlockEntries {
                    tx_id: TxId(0),
                    room_tx_id: TxId(0),
                    entries: Vec::new(),
                },
                ClientRequest::FlockScanPage { .. } => RpcResult::FlockPage {
                    tx_id: TxId(0),
                    room_tx_id: TxId(0),
                    page: FlockReadPage {
                        entries: Vec::new(),
                        cursor: None,
                        eof: true,
                        examined_rows: 0,
                        examined_bytes: 0,
                    },
                },
                ClientRequest::GetRemoteStatus { .. } => RpcResult::RemoteStatusSnapshot {
                    statuses: Vec::new(),
                },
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
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 16));
    let hub = CatalogSyncHub::new(Arc::clone(&repo_client), clock, bus);
    let ws = WorkspaceId("ws-promote-cat".to_string());

    let offline_ns = repo_client.namespace(
        &ws.0,
        NamespaceConfig {
            remote_id: None,
            ..NamespaceConfig::default()
        },
    );
    let coord = hub.attach_workspace(&ws, offline_ns, false);
    coord.ensure_snapshot(true).await.expect("offline snapshot");
    assert!(!saw_remote_sync.load(Ordering::SeqCst));

    let promoted_ns = repo_client.namespace(
        &ws.0,
        NamespaceConfig {
            remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
            ..NamespaceConfig::default()
        },
    );
    let promoted_coord = hub.attach_workspace(&ws, promoted_ns, true);
    assert!(Arc::ptr_eq(&coord, &promoted_coord));
    promoted_coord
        .ensure_snapshot(true)
        .await
        .expect("promoted online snapshot");
    assert!(
        saw_remote_sync.load(Ordering::SeqCst),
        "promoted coordinator must switch to promoted_ns and sync remote"
    );

    hub.stop_all();
    srv_task.abort();
}

#[test]
fn meta_room_cache_enforces_monotonic_tx_id_and_reset_baseline() {
    use crate::rooms::{flock_delete, flock_key, wire_value_from_json};
    use lody_mobile_projection::doc_fields_from_meta;
    use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
    use serde_json::json;

    let w = |v: Value| wire_value_from_json(&v).expect("wire");
    let delta = |tx: u64, val: Value| FlockStateDelta {
        tx_id: TxId(tx),
        room_tx_id: TxId(tx),
        entries: vec![FlockStateEntry {
            key: flock_key(&["m", "session-s1", "title"]),
            value: w(val),
            deleted: false,
        }],
        origin: None,
    };
    let mut rows = BTreeMap::new();
    for (k, v) in [
        (vec![json!("e"), json!("session-s1")], json!(true)),
        (
            vec![json!("m"), json!("session-s1"), json!("title")],
            json!("Initial"),
        ),
    ] {
        rows.insert(canonical_flock_key(&k).expect("canon"), (k, v));
    }

    let mut cache = MetaRoomCache::default();
    assert!(!cache.is_ready() && cache.cas_seed().is_none());
    assert!(cache.apply_baseline_scan(FlockScanSnapshot {
        room_tx_id: TxId(5),
        rows
    }));
    assert_eq!(cache.cas_seed().expect("ready").0, TxId(5));

    assert!(!cache.apply_delta(delta(5, json!("Dup"))).expect("dup"));
    assert!(!cache.apply_delta(delta(4, json!("Old"))).expect("old"));
    assert!(
        cache
            .apply_delta(delta(7, json!("Remote Newer")))
            .expect("new")
    );

    let stale_put = set_doc_meta_field("session-s1", "title", w(json!("Stale Local")));
    assert!(
        !cache
            .apply_local_commit(&[stale_put], TxId(6))
            .expect("stale")
    );
    let (tx, seed_rows) = cache.cas_seed().expect("seed");
    assert_eq!(tx, TxId(7));
    assert_eq!(
        doc_fields_from_meta(&seed_rows, "session-s1").get("title"),
        Some(&json!("Remote Newer"))
    );

    assert!(
        cache
            .apply_local_commit(&[flock_delete(&["m", "session-s1", "title"])], TxId(8))
            .expect("del")
    );
    let (tx_del, rows_del) = cache.cas_seed().expect("after del");
    assert_eq!(tx_del, TxId(8));
    assert_eq!(
        doc_fields_from_meta(&rows_del, "session-s1").get("title"),
        None
    );

    cache.reset_baseline();
    assert!(
        !cache.is_ready() && cache.cas_seed().is_none() && !cache.rows.is_empty(),
        "reset_baseline must drop TxId while retaining cached rows"
    );
    // Deltas after a gap/reset update visible rows for browsing without promoting
    // an unready cache to CAS-ready, even if a stale baseline scan arrives afterward.
    assert!(
        cache
            .apply_delta(delta(9, json!("After Gap")))
            .expect("delta after reset")
    );
    assert!(cache.cas_seed().is_none());
    let stale_pk = vec![json!("e"), json!("session-stale-scan")];
    assert!(!cache.apply_baseline_scan(FlockScanSnapshot {
        room_tx_id: TxId(8),
        rows: BTreeMap::from([(
            canonical_flock_key(&stale_pk).expect("canon"),
            (stale_pk, json!(true)),
        )]),
    }));
    assert!(cache.cas_seed().is_none());

    let pk = vec![json!("e"), json!("session-promoted")];
    let promoted_rows =
        BTreeMap::from([(canonical_flock_key(&pk).expect("canon"), (pk, json!(true)))]);
    assert!(cache.apply_baseline_scan(FlockScanSnapshot {
        room_tx_id: TxId(10),
        rows: promoted_rows,
    }));
    assert_eq!(cache.cas_seed().expect("promoted").0, TxId(10));
}

struct MockRooms {
    meta_tx: TxId,
    meta: BTreeMap<String, FlockStateEntry>,
    ws: BTreeMap<String, FlockStateEntry>,
    meta_sub_id: Option<u64>,
}

impl MockRooms {
    fn put(map: &mut BTreeMap<String, FlockStateEntry>, parts: &[&str], v: Value) {
        let entry = Self::entry(parts, &v);
        map.insert(
            serde_json::to_string(&crate::rooms::flock_key(parts)).expect("k"),
            entry,
        );
    }

    fn entry(parts: &[&str], v: &Value) -> FlockStateEntry {
        FlockStateEntry {
            key: crate::rooms::flock_key(parts),
            value: crate::rooms::wire_value_from_json(v).expect("wire"),
            deleted: false,
        }
    }
}

struct MockMetaHarness {
    srv_state: Arc<Mutex<MockRooms>>,
    allow_next_load_baseline: Arc<AtomicBool>,
    fail_meta_scans: Arc<AtomicBool>,
    meta_scans: Arc<AtomicUsize>,
    push_tx: tokio::sync::mpsc::UnboundedSender<ServerMessage>,
    vclock: Arc<VirtualClock>,
    bus: Arc<ClientEventBus>,
    coord: Arc<WorkspaceCatalogCoordinator>,
    meta_rx: broadcast::Receiver<WorkspaceId>,
    srv_task: JoinHandle<()>,
}

impl MockMetaHarness {
    async fn start(ws_id: &str, init_fn: impl FnOnce(&mut MockRooms)) -> Self {
        use loro_repo_client::loro_repo_types::{RepoError, UpdateOrigin};
        use serde_json::json;

        let mut init = MockRooms {
            meta_tx: TxId(5),
            meta: BTreeMap::new(),
            ws: BTreeMap::new(),
            meta_sub_id: None,
        };
        init_fn(&mut init);
        let srv_state = Arc::new(Mutex::new(init));
        let allow_next_load_baseline = Arc::new(AtomicBool::new(false));
        let fail_meta_scans = Arc::new(AtomicBool::new(false));
        let meta_scans = Arc::new(AtomicUsize::new(0));
        let (push_tx, mut push_rx) = tokio::sync::mpsc::unbounded_channel::<ServerMessage>();
        let (client_io, server_io) = duplex(256 * 1024);
        let (st_srv, allow_srv, fail_srv, scans_srv) = (
            Arc::clone(&srv_state),
            Arc::clone(&allow_next_load_baseline),
            Arc::clone(&fail_meta_scans),
            Arc::clone(&meta_scans),
        );
        let apply_ops = |map: &mut BTreeMap<String, FlockStateEntry>, ops: &[FlockOp]| {
            for op in ops {
                match op {
                    FlockOp::Put { key, value } => {
                        map.insert(
                            serde_json::to_string(key).expect("k"),
                            FlockStateEntry {
                                key: key.clone(),
                                value: value.clone(),
                                deleted: false,
                            },
                        );
                    }
                    FlockOp::Delete { key } => {
                        map.remove(&serde_json::to_string(key).expect("k"));
                    }
                }
            }
        };
        let w = |v: &Value| crate::rooms::wire_value_from_json(v).expect("wire");
        let srv_task = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let mut next_sub = 1u64;
            let mut len_buf = [0u8; 4];
            loop {
                tokio::select! {
                    biased;
                    Some(extra) = push_rx.recv() => {
                        if let Ok(f) = encode_length_prefixed(&extra) { drop(writer.write_all(&f).await); }
                    }
                    read = reader.read_exact(&mut len_buf) => {
                        if read.is_err() { break; }
                        let mut payload = vec![0u8; u32::from_be_bytes(len_buf) as usize];
                        if reader.read_exact(&mut payload).await.is_err() { break; }
                        let Ok(env) = decode_json_body::<ClientEnvelope>(&payload) else { continue; };
                        let mut extras = Vec::new();
                        let msg = match env.request {
                            ClientRequest::FlockSubscribeChanges { room, .. } => {
                                let sub_id = next_sub;
                                next_sub += 1;
                                let mut st = st_srv.lock();
                                let head = if room == RoomKey::meta() {
                                    let is_initial = st.meta_sub_id.is_none();
                                    st.meta_sub_id = Some(sub_id);
                                    let from = st.meta_tx;
                                    if is_initial {
                                        st.meta_tx = TxId(from.0 + 1);
                                        extras.push(ServerMessage::FlockChanges {
                                            sub_id, from_room_tx_id: from, tx_id: st.meta_tx,
                                            room_tx_id: st.meta_tx, changes: w(&json!([])),
                                            gap: false, origin: UpdateOrigin::Local,
                                        });
                                    }
                                    from
                                } else { TxId(1) };
                                ServerMessage::Ok { req_id: env.req_id, data: RpcResult::Subscribed {
                                    sub_id, tx_id: head, room_tx_id: head, snapshot: w(&json!(null)),
                                }}
                            }
                            ClientRequest::EphemeralSubscribe { .. } => {
                                let sub_id = next_sub;
                                next_sub += 1;
                                ServerMessage::Ok { req_id: env.req_id, data: RpcResult::EphemeralSubscribed { sub_id, entries: Vec::new() } }
                            }
                            ClientRequest::EphemeralRead { .. } => ServerMessage::Ok {
                                req_id: env.req_id, data: RpcResult::EphemeralSnapshot { entries: Vec::new() },
                            },
                            ClientRequest::FlockScan { room, .. } => {
                                let st = st_srv.lock();
                                let (tx, map) = if room == RoomKey::meta() { (st.meta_tx, &st.meta) } else { (TxId(2), &st.ws) };
                                let entries = map.values().map(|e| FlockEntry { key: e.key.clone(), value: e.value.clone() }).collect();
                                ServerMessage::Ok { req_id: env.req_id, data: RpcResult::FlockEntries { tx_id: tx, room_tx_id: tx, entries } }
                            }
                            ClientRequest::FlockScanPage { room, query, .. } => {
                                let should_fail = room == RoomKey::meta()
                                    && !allow_srv.swap(false, Ordering::SeqCst)
                                    && fail_srv.load(Ordering::SeqCst);
                                if should_fail {
                                    ServerMessage::Err { req_id: env.req_id, error: RepoError::Storage("injected scan failure".into()) }
                                } else {
                                    let st = st_srv.lock();
                                    let (tx, entries) = if room == RoomKey::meta() {
                                        scans_srv.fetch_add(1, Ordering::SeqCst);
                                        let entries = st
                                            .meta
                                            .values()
                                            .filter(|entry| {
                                                query.prefix.as_ref().is_none_or(|p| {
                                                    entry.key.len() >= p.len()
                                                        && entry.key[..p.len()] == p[..]
                                                })
                                            })
                                            .cloned()
                                            .collect::<Vec<_>>();
                                        (st.meta_tx, entries)
                                    } else {
                                        (TxId(2), st.ws.values().cloned().collect::<Vec<_>>())
                                    };
                                    ServerMessage::Ok { req_id: env.req_id, data: RpcResult::FlockPage {
                                        tx_id: tx, room_tx_id: tx,
                                        page: FlockReadPage { examined_rows: entries.len(), examined_bytes: 0, entries, cursor: None, eof: true },
                                    }}
                                }
                            }
                            ClientRequest::FlockBatch { room, ops, precondition, .. } => {
                                let mut st = st_srv.lock();
                                if room == RoomKey::meta() {
                                    if let Some(WritePrecondition::Cas { expected_room_tx_id }) = precondition
                                        && expected_room_tx_id != st.meta_tx
                                    {
                                        ServerMessage::Err { req_id: env.req_id, error: RepoError::PreconditionFailed { expected: expected_room_tx_id, actual: st.meta_tx } }
                                    } else {
                                        apply_ops(&mut st.meta, &ops);
                                        st.meta_tx = TxId(st.meta_tx.0 + 1);
                                        ServerMessage::Ok { req_id: env.req_id, data: RpcResult::Ack { tx_id: st.meta_tx, room_tx_id: st.meta_tx, receiving_held: false } }
                                    }
                                } else {
                                    apply_ops(&mut st.ws, &ops);
                                    ServerMessage::Ok { req_id: env.req_id, data: RpcResult::Ack { tx_id: TxId(3), room_tx_id: TxId(3), receiving_held: false } }
                                }
                            }
                            _ => ServerMessage::Ok { req_id: env.req_id, data: RpcResult::Ack { tx_id: TxId(1), room_tx_id: TxId(1), receiving_held: false } },
                        };
                        for m in std::iter::once(msg).chain(extras) {
                            if let Ok(f) = encode_length_prefixed(&m) { drop(writer.write_all(&f).await); }
                        }
                    }
                }
            }
        });

        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let vclock = Arc::new(VirtualClock::new(2_000));
        let clock: Arc<dyn ClockPort> = Arc::clone(&vclock) as Arc<dyn ClockPort>;
        let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 64));
        let ws = WorkspaceId(ws_id.to_string());
        let ns = repo_client.namespace(
            &ws.0,
            NamespaceConfig {
                remote_id: None,
                ..NamespaceConfig::default()
            },
        );
        let (meta_notify_tx, mut meta_rx) = broadcast::channel(16);
        let coord = WorkspaceCatalogCoordinator::new(
            ws,
            ns,
            repo_client,
            clock,
            Arc::clone(&bus),
            Arc::new(Mutex::new(1)),
            meta_notify_tx,
        );
        coord.request_catalog(false).await.expect("initial catalog");
        coord.start(false);
        tokio::time::timeout(Duration::from_secs(5), async {
            while coord
                .data
                .lock()
                .meta
                .cas_seed()
                .is_none_or(|(tx, _)| tx < TxId(6))
            {
                drop(meta_rx.recv().await);
            }
        })
        .await
        .expect("meta_obs settle");

        Self {
            srv_state,
            allow_next_load_baseline,
            fail_meta_scans,
            meta_scans,
            push_tx,
            vclock,
            bus,
            coord,
            meta_rx,
            srv_task,
        }
    }

    async fn await_runtime_event(
        bus_rx: &mut broadcast::Receiver<crate::port::ClientEvent>,
        mut pred: impl FnMut(&str) -> bool,
        msg: &str,
    ) {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(ev) = bus_rx.recv().await
                    && let ClientEventKind::Runtime { event_json } = ev.kind
                    && pred(&event_json)
                {
                    break;
                }
            }
        })
        .await
        .expect(msg);
    }

    fn push_delta(
        &self,
        sub_id: u64,
        from: u64,
        to: u64,
        parts: &[&str],
        val: Value,
        origin: loro_repo_client::loro_repo_types::UpdateOrigin,
    ) {
        let changes = crate::rooms::wire_value_from_json(
            &serde_json::to_value(vec![MockRooms::entry(parts, &val)]).expect("json"),
        )
        .expect("wire");
        self.push_tx
            .send(ServerMessage::FlockChanges {
                sub_id,
                from_room_tx_id: TxId(from),
                tx_id: TxId(to),
                room_tx_id: TxId(to),
                changes,
                gap: false,
                origin,
            })
            .expect("push delta");
    }

    fn shutdown(self) {
        self.coord.abort_all();
        self.srv_task.abort();
    }
}

#[tokio::test]
async fn mutate_catalog_cas_verifies_retries_and_avoids_spurious_scans() {
    use crate::rooms::{flock_delete, flock_put, wire_value_from_json};
    use lody_mobile_projection::{doc_fields_from_meta, session_present};
    use loro_repo_client::loro_repo_types::UpdateOrigin;
    use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
    use serde_json::json;

    let w = |v: &Value| wire_value_from_json(v).expect("wire");
    let mut h = MockMetaHarness::start("ws-cas-unit", |st| {
        MockRooms::put(&mut st.meta, &["e", "session-s1"], json!(true));
        MockRooms::put(&mut st.meta, &["m", "session-s1", "title"], json!("Init"));
        MockRooms::put(
            &mut st.ws,
            &["pinSection", "sec-1"],
            json!({ "id": "sec-1", "name": "Old", "orderKey": "a0" }),
        );
    })
    .await;

    let mut event_rx = h.bus.subscribe();
    while h.meta_rx.try_recv().is_ok() {}
    h.meta_scans.store(0, Ordering::SeqCst);

    // (a) Warm-cache meta_only, ws_only, and meta+ws: 0 Meta scans, immediate delta, no meta_notify_tx.
    h.coord
        .mutate_meta_cas("metaOnly", |_| {
            Ok((
                vec![set_doc_meta_field(
                    "session-s1",
                    "title",
                    w(&json!("Warm Title")),
                )],
                (),
            ))
        })
        .await
        .expect("meta_only");
    h.coord
        .mutate_catalog_cas("wsOnly", |_| {
            Ok((
                CatalogMutationOps {
                    meta_ops: Vec::new(),
                    ws_ops: vec![
                        flock_put(
                            &["pinSection", "sec-2"],
                            &json!({ "id": "sec-2", "name": "Sec2", "orderKey": "a1" }),
                        )
                        .expect("put"),
                    ],
                },
                (),
            ))
        })
        .await
        .expect("ws_only");
    h.coord
        .mutate_catalog_cas("metaAndWs", |_| {
            Ok((
                CatalogMutationOps {
                    meta_ops: vec![set_doc_meta_field(
                        "session-s1",
                        "pinSectionId",
                        w(&json!("sec-2")),
                    )],
                    ws_ops: vec![flock_delete(&["pinSection", "sec-1"])],
                },
                (),
            ))
        })
        .await
        .expect("meta+ws");
    assert_eq!(h.meta_scans.load(Ordering::SeqCst), 0);
    assert!(
        h.meta_rx.try_recv().is_err(),
        "non-today edits must not notify meta_notify_tx"
    );
    let mut deltas = Vec::new();
    while let Ok(ev) = event_rx.try_recv() {
        if let ClientEventKind::Runtime { event_json } = ev.kind {
            deltas.push(event_json);
        }
    }
    assert!(
        deltas.iter().any(|j| j.contains("Warm Title"))
            && deltas.iter().any(|j| j.contains("Sec2"))
    );

    // (b) Lagging-cache NotFound triggers 1 verification scan.
    {
        let mut st = h.srv_state.lock();
        MockRooms::put(&mut st.meta, &["e", "session-s2"], json!(true));
        MockRooms::put(
            &mut st.meta,
            &["m", "session-s2", "title"],
            json!("Unseen S2"),
        );
        st.meta_tx = TxId(st.meta_tx.0 + 1);
    }
    h.coord
        .mutate_meta_cas("verify", |rows| {
            if !session_present(rows, "session-s2") {
                return Err(PortError::new(PortErrorKind::NotFound, "missing"));
            }
            Ok((
                vec![set_doc_meta_field(
                    "session-s2",
                    "title",
                    w(&json!("Verified S2")),
                )],
                (),
            ))
        })
        .await
        .expect("verify scan");
    assert_eq!(h.meta_scans.load(Ordering::SeqCst), 1);
    assert!(h.meta_rx.try_recv().is_ok());
    while h.meta_rx.try_recv().is_ok() {}
    h.meta_scans.store(0, Ordering::SeqCst);

    // (c) CAS PreconditionFailed -> 1 fallback scan, absorbs remote row, fires meta_notify_tx, deduplicates echo.
    let sub_id = {
        let mut st = h.srv_state.lock();
        MockRooms::put(&mut st.meta, &["e", "session-s3"], json!(true));
        MockRooms::put(
            &mut st.meta,
            &["m", "session-s3", "title"],
            json!("Remote S3"),
        );
        st.meta_tx = TxId(st.meta_tx.0 + 1);
        st.meta_sub_id.expect("sub id")
    };
    h.coord
        .mutate_meta_cas("retry", |_| {
            Ok((
                vec![set_doc_meta_field(
                    "session-s1",
                    "title",
                    w(&json!("After Retry")),
                )],
                (),
            ))
        })
        .await
        .expect("cas retry");
    assert_eq!(h.meta_scans.load(Ordering::SeqCst), 1);
    assert!(h.meta_rx.try_recv().is_ok());
    assert_eq!(
        h.coord.data.lock().meta.cas_seed().expect("seed").0,
        TxId(12)
    );

    h.push_delta(
        sub_id,
        6,
        12,
        &["m", "session-s1", "title"],
        json!("Echoed Clobber"),
        UpdateOrigin::Local,
    );
    h.push_delta(
        sub_id,
        12,
        13,
        &["m", "session-s4", "title"],
        json!("Sentinel S4"),
        UpdateOrigin::Remote,
    );
    tokio::time::timeout(Duration::from_secs(5), async {
        while h
            .coord
            .data
            .lock()
            .meta
            .cas_seed()
            .is_none_or(|(tx, _)| tx < TxId(13))
        {
            drop(h.meta_rx.recv().await);
        }
    })
    .await
    .expect("sentinel settle");
    let final_snap = h.coord.snapshot();
    assert_eq!(
        doc_fields_from_meta(&final_snap.meta_rows, "session-s1").get("title"),
        Some(&json!("After Retry"))
    );
    assert_eq!(
        doc_fields_from_meta(&final_snap.meta_rows, "session-s3").get("title"),
        Some(&json!("Remote S3"))
    );

    h.shutdown();
}

#[tokio::test]
async fn meta_obs_gap_and_snapshot_error_invalidate_cas_seed_so_mutations_rescan() {
    use crate::rooms::wire_value_from_json;
    use lody_mobile_projection::{doc_fields_from_meta, lifecycle_session_ids};
    use loro_repo_client::loro_repo_types::UpdateOrigin;
    use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
    use serde_json::json;

    let w = |v: &Value| wire_value_from_json(v).expect("wire");
    let mut h = MockMetaHarness::start("ws-gap-unit", |st| {
        MockRooms::put(&mut st.meta, &["e", "session-s1"], json!(true));
        MockRooms::put(&mut st.meta, &["m", "session-s1", "lastReadAt"], json!(100));
    })
    .await;

    let sub_id = {
        let mut st = h.srv_state.lock();
        MockRooms::put(&mut st.meta, &["m", "session-s1", "lastReadAt"], json!(300));
        MockRooms::put(&mut st.meta, &["e", "session-tab"], json!(true));
        MockRooms::put(&mut st.meta, &["m", "session-tab", "id"], json!("tab"));
        MockRooms::put(
            &mut st.meta,
            &["m", "session-tab", "parentSessionId"],
            json!("s1"),
        );
        st.meta_tx = TxId(10);
        st.meta_sub_id.expect("sub id")
    };
    let mut bus_rx = h.bus.subscribe();
    h.allow_next_load_baseline.store(true, Ordering::SeqCst);
    h.fail_meta_scans.store(true, Ordering::SeqCst);
    h.push_tx
        .send(ServerMessage::FlockChanges {
            sub_id,
            from_room_tx_id: TxId(7),
            tx_id: TxId(10),
            room_tx_id: TxId(10),
            changes: w(&json!([])),
            gap: true,
            origin: UpdateOrigin::Remote,
        })
        .expect("push gap");
    MockMetaHarness::await_runtime_event(
        &mut bus_rx,
        |j| j.contains("\"syncError\"") && j.contains("\"meta\""),
        "meta sync error emitted",
    )
    .await;
    assert!(
        h.coord.data.lock().meta.cas_seed().is_none(),
        "scan failure must keep cache unready for CAS"
    );
    assert!(!h.coord.snapshot().meta_rows.is_empty());

    let (resub_id, prev_tx) = {
        let mut st = h.srv_state.lock();
        let prev = st.meta_tx;
        st.meta_tx = TxId(prev.0 + 1);
        (st.meta_sub_id.expect("resub id"), prev)
    };
    h.push_delta(
        resub_id,
        prev_tx.0,
        prev_tx.0 + 1,
        &["m", "session-s1", "title"],
        json!("Browsing Update"),
        UpdateOrigin::Remote,
    );
    tokio::time::timeout(Duration::from_secs(5), async {
        while h.coord.data.lock().meta.tx_id() != Some(TxId(prev_tx.0 + 1)) {
            drop(h.meta_rx.recv().await);
        }
    })
    .await
    .expect("delta observed");
    assert!(
        h.coord.data.lock().meta.cas_seed().is_none(),
        "delta after failed scan must not promote CAS readiness"
    );

    h.fail_meta_scans.store(false, Ordering::SeqCst);
    h.meta_scans.store(0, Ordering::SeqCst);
    let regressed = h
        .coord
        .mutate_meta_cas("markReadNoRegress", |rows| {
            let cur = doc_fields_from_meta(rows, "session-s1")
                .get("lastReadAt")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            if cur >= 200 {
                Ok((Vec::new(), false))
            } else {
                Ok((
                    vec![set_doc_meta_field(
                        "session-s1",
                        "lastReadAt",
                        w(&json!(200)),
                    )],
                    true,
                ))
            }
        })
        .await
        .expect("mark read");
    assert!(
        !regressed,
        "rescan saw authoritative lastReadAt=300 and refused regression to 200"
    );
    assert!(h.meta_scans.load(Ordering::SeqCst) >= 1);
    assert!(
        h.coord.data.lock().meta.cas_seed().is_some(),
        "no-op CAS rescan must restore Meta baseline readiness"
    );

    let archived_ids = h
        .coord
        .mutate_meta_cas("archiveWithRescannedChild", |rows| {
            let ids = lifecycle_session_ids(rows, "s1");
            let ops = ids
                .iter()
                .map(|id| {
                    set_doc_meta_field(
                        crate::rooms::session_doc_id(&SessionId(id.clone())),
                        "isArchived",
                        w(&json!(true)),
                    )
                })
                .collect();
            Ok((ops, ids))
        })
        .await
        .expect("archive");
    assert_eq!(archived_ids, vec!["s1".to_string(), "tab".to_string()]);

    h.shutdown();
}

#[tokio::test]
async fn meta_obs_recovers_baseline_and_publishes_after_rescan_failure() {
    use crate::rooms::wire_value_from_json;
    use lody_mobile_projection::doc_fields_from_meta;
    use loro_repo_client::loro_repo_types::UpdateOrigin;
    use serde_json::json;

    let w = |v: &Value| wire_value_from_json(v).expect("wire");
    let mut h = MockMetaHarness::start("ws-auto-recover", |st| {
        MockRooms::put(&mut st.meta, &["e", "session-s1"], json!(true));
        MockRooms::put(&mut st.meta, &["m", "session-s1", "id"], json!("s1"));
        MockRooms::put(&mut st.meta, &["m", "session-s1", "title"], json!("Init"));
    })
    .await;
    let mut bus_rx = h.bus.subscribe();
    assert_eq!(
        doc_fields_from_meta(&h.coord.snapshot().meta_rows, "session-s1").get("title"),
        Some(&json!("Init"))
    );

    let sub_id = {
        let mut st = h.srv_state.lock();
        st.meta_tx = TxId(10);
        st.meta_sub_id.expect("sub id")
    };
    h.allow_next_load_baseline.store(true, Ordering::SeqCst);
    h.fail_meta_scans.store(true, Ordering::SeqCst);
    h.push_tx
        .send(ServerMessage::FlockChanges {
            sub_id,
            from_room_tx_id: TxId(7),
            tx_id: TxId(10),
            room_tx_id: TxId(10),
            changes: w(&json!([])),
            gap: true,
            origin: UpdateOrigin::Remote,
        })
        .expect("push gap");
    MockMetaHarness::await_runtime_event(
        &mut bus_rx,
        |j| j.contains("\"syncError\"") && j.contains("\"meta\""),
        "initial scan error emitted",
    )
    .await;
    assert!(h.coord.data.lock().meta.cas_seed().is_none());

    let (resub_id, prev_tx) = {
        let mut st = h.srv_state.lock();
        MockRooms::put(
            &mut st.meta,
            &["m", "session-s1", "title"],
            json!("Browsing Update"),
        );
        let prev = st.meta_tx;
        st.meta_tx = TxId(prev.0 + 1);
        (st.meta_sub_id.expect("resub id"), prev)
    };
    h.push_delta(
        resub_id,
        prev_tx.0,
        prev_tx.0 + 1,
        &["m", "session-s1", "title"],
        json!("Browsing Update"),
        UpdateOrigin::Remote,
    );
    tokio::time::timeout(Duration::from_secs(5), async {
        while h.coord.data.lock().meta.tx_id() != Some(TxId(prev_tx.0 + 1)) {
            drop(h.meta_rx.recv().await);
        }
    })
    .await
    .expect("browsing delta applied");
    assert_eq!(
        doc_fields_from_meta(&h.coord.snapshot().meta_rows, "session-s1").get("title"),
        Some(&json!("Browsing Update"))
    );
    assert!(h.coord.data.lock().meta.cas_seed().is_none());
    while let Ok(ev) = bus_rx.try_recv() {
        if let ClientEventKind::Runtime { event_json } = ev.kind {
            assert!(
                !event_json.contains("Browsing Update"),
                "Unready cache must not publish incremental updates before baseline recovery"
            );
        }
    }

    h.coord.recovery_wake.notify_one();
    MockMetaHarness::await_runtime_event(
        &mut bus_rx,
        |j| j.contains("\"syncError\"") && j.contains("\"meta\""),
        "first backoff retry failed as injected",
    )
    .await;
    assert!(h.coord.data.lock().meta.cas_seed().is_none());

    h.vclock.advance_ms(600);
    h.fail_meta_scans.store(false, Ordering::SeqCst);
    h.coord.recovery_wake.notify_one();
    tokio::time::timeout(Duration::from_secs(5), async {
        while h.coord.data.lock().meta.cas_seed().is_none() {
            drop(h.meta_rx.recv().await);
        }
    })
    .await
    .expect("background recovery restored Ready");

    MockMetaHarness::await_runtime_event(
        &mut bus_rx,
        |j| j.contains("\"catalogDelta\"") && j.contains("Browsing Update"),
        "recovered catalog automatically published remote title update",
    )
    .await;
    MockMetaHarness::await_runtime_event(
        &mut bus_rx,
        |j| j.contains("\"synced\""),
        "recovered catalog emitted synced",
    )
    .await;

    h.shutdown();
}

#[tokio::test]
async fn refresh_workspace_rows_local_updates_snapshot_after_remote_pulled() {
    use crate::rooms::wire_value_from_json;
    use serde_json::json;

    let (client_io, server_io) = duplex(256 * 1024);
    let seed_ws = Arc::new(AtomicBool::new(false));
    let sync_rooms_calls = Arc::new(AtomicUsize::new(0));
    let seed_ws_srv = Arc::clone(&seed_ws);
    let sync_rooms_srv = Arc::clone(&sync_rooms_calls);
    let ws = WorkspaceId("ws-refresh-local".to_string());
    let wf_room = RoomKey::flock(workspace_flock_id(&ws));
    let wf_room_srv = wf_room.clone();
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
                ClientRequest::SyncRooms { rooms, .. } => {
                    // The coordinator also syncs `:meta` in the background; count only this room.
                    if rooms.contains(&wf_room_srv) {
                        sync_rooms_srv.fetch_add(1, Ordering::SeqCst);
                    }
                    RpcResult::SyncReport {
                        tx_id: TxId(0),
                        pushed_frames: 0,
                        pulled_frames: 0,
                        blocked_rooms: 0,
                        receiving_held: false,
                    }
                }
                ClientRequest::FlockScan { .. } => RpcResult::FlockEntries {
                    tx_id: TxId(0),
                    room_tx_id: TxId(0),
                    entries: Vec::new(),
                },
                ClientRequest::FlockScanPage { room, .. } => {
                    let entries = if room == wf_room_srv && seed_ws_srv.load(Ordering::SeqCst) {
                        vec![FlockStateEntry {
                            key: crate::rooms::flock_key(&["mcpServer", "mcp-late"]),
                            value: wire_value_from_json(&json!({
                                "id": "mcp-late",
                                "name": "Late MCP",
                                "transport": "http",
                                "enabledByDefault": false,
                                "connection": {
                                    "transport": "http",
                                    "url": "https://late.invalid/mcp"
                                }
                            }))
                            .expect("wire"),
                            deleted: false,
                        }]
                    } else {
                        Vec::new()
                    };
                    RpcResult::FlockPage {
                        tx_id: TxId(0),
                        room_tx_id: TxId(1),
                        page: FlockReadPage {
                            entries,
                            cursor: None,
                            eof: true,
                            examined_rows: 1,
                            examined_bytes: 0,
                        },
                    }
                }
                ClientRequest::GetRemoteStatus { .. } => RpcResult::RemoteStatusSnapshot {
                    statuses: Vec::new(),
                },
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
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 16));
    let hub = CatalogSyncHub::new(Arc::clone(&repo_client), clock, bus);
    let ns = repo_client.namespace(
        &ws.0,
        NamespaceConfig {
            remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
            ..NamespaceConfig::default()
        },
    );
    let coord = hub.attach_workspace(&ws, ns, true);

    coord
        .request_catalog(true)
        .await
        .expect("initial catalog request");
    let initial = coord.ensure_snapshot(true).await.expect("initial snapshot");
    assert!(initial.workspace_rows.is_empty());
    assert!(coord.remote_pulled.load(Ordering::Acquire));
    // The background coordinator syncs this room too. Stop it, then drain anything already on
    // the wire with one in-order round trip, so the count below covers only the refresh under test.
    coord.abort_all();
    coord
        .refresh_workspace_rows_local()
        .await
        .expect("drain in-flight requests");
    let syncs_after_initial = sync_rooms_calls.load(Ordering::SeqCst);
    assert!(syncs_after_initial >= 1);

    seed_ws.store(true, Ordering::SeqCst);
    let (rows, synced) = coord
        .refresh_workspace_rows_local()
        .await
        .expect("refresh workspace rows local");
    assert!(synced);
    assert!(rows.iter().any(|r| {
        r.key == vec![json!("mcpServer"), json!("mcp-late")]
            && r.value.as_ref().is_some_and(|v| v["id"] == "mcp-late")
    }));
    let updated = coord.snapshot();
    assert!(updated.workspace_synced);
    assert!(
        updated
            .workspace_rows
            .iter()
            .any(|r| r.key == vec![json!("mcpServer"), json!("mcp-late")])
    );
    assert_eq!(sync_rooms_calls.load(Ordering::SeqCst), syncs_after_initial);

    hub.stop_all();
    srv_task.abort();
}

#[tokio::test]
async fn scan_flock_room_prefix_restarts_on_mid_scan_precondition_failed() {
    use crate::rooms::wire_value_from_json;
    use loro_repo_client::loro_repo_types::RepoError;
    use serde_json::json;

    let (client_io, mut server_io) = duplex(64 * 1024);
    let prefix: FlockKey = crate::rooms::flock_key(&["m", "session-s1"]);
    let expected_prefix = prefix.clone();
    let seen_calls = Arc::new(AtomicUsize::new(0));
    let seen_calls_srv = Arc::clone(&seen_calls);

    let srv_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        loop {
            let n = match server_io.read(&mut tmp).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            buf.extend_from_slice(&tmp[..n]);
            while buf.len() >= 4 {
                let len = u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
                if buf.len() < 4 + len {
                    break;
                }
                let frame = buf.drain(..4 + len).collect::<Vec<_>>();
                let env: ClientEnvelope = decode_json_body(&frame[4..]).expect("decode env");
                let msg = match env.request {
                    ClientRequest::FlockScanPage { query, cursor, .. } => {
                        assert_eq!(query.prefix, Some(expected_prefix.clone()));
                        let call = seen_calls_srv.fetch_add(1, Ordering::SeqCst);
                        match call {
                            0 => {
                                assert!(cursor.is_none());
                                ServerMessage::Ok {
                                    req_id: env.req_id,
                                    data: RpcResult::FlockPage {
                                        tx_id: TxId(23),
                                        room_tx_id: TxId(23),
                                        page: FlockReadPage {
                                            examined_rows: 1,
                                            examined_bytes: 0,
                                            entries: vec![FlockStateEntry {
                                                key: crate::rooms::flock_key(&[
                                                    "m",
                                                    "session-s1",
                                                    "stale",
                                                ]),
                                                value: wire_value_from_json(&json!(true))
                                                    .expect("wire"),
                                                deleted: false,
                                            }],
                                            cursor: Some(FlockPageCursor {
                                                after_b64: "YQ".into(),
                                                room_tx_id: TxId(23),
                                            }),
                                            eof: false,
                                        },
                                    },
                                }
                            }
                            1 => {
                                assert!(cursor.is_some());
                                ServerMessage::Err {
                                    req_id: env.req_id,
                                    error: RepoError::PreconditionFailed {
                                        expected: TxId(23),
                                        actual: TxId(97),
                                    },
                                }
                            }
                            _ => {
                                assert!(cursor.is_none(), "retry must restart from cursor=None");
                                ServerMessage::Ok {
                                    req_id: env.req_id,
                                    data: RpcResult::FlockPage {
                                        tx_id: TxId(97),
                                        room_tx_id: TxId(97),
                                        page: FlockReadPage {
                                            examined_rows: 1,
                                            examined_bytes: 0,
                                            entries: vec![FlockStateEntry {
                                                key: crate::rooms::flock_key(&[
                                                    "m",
                                                    "session-s1",
                                                    "title",
                                                ]),
                                                value: wire_value_from_json(&json!("fresh"))
                                                    .expect("wire"),
                                                deleted: false,
                                            }],
                                            cursor: None,
                                            eof: true,
                                        },
                                    },
                                }
                            }
                        }
                    }
                    _ => ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(97),
                            room_tx_id: TxId(97),
                            receiving_held: false,
                        },
                    },
                };
                let encoded = encode_length_prefixed(&msg).expect("encode");
                server_io.write_all(&encoded).await.expect("write");
            }
        }
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let snap = scan_flock_room_prefix(
        &repo_client,
        &WorkspaceId("ws-scale".into()),
        RoomKey::meta(),
        Some(prefix),
    )
    .await
    .expect("scan restarts cleanly after mid-scan PreconditionFailed");
    assert_eq!(snap.room_tx_id, TxId(97));
    assert_eq!(seen_calls.load(Ordering::SeqCst), 3);
    let rows = map_to_flock_rows(&snap.rows);
    assert_eq!(
        rows.len(),
        1,
        "stale rows from aborted scan must be cleared"
    );
    assert_eq!(rows[0].value, Some(json!("fresh")));

    srv_task.abort();
}

#[tokio::test]
async fn load_meta_docs_cas_retries_on_tx_mismatch_and_non_empty_uses_limit_one() {
    use crate::rooms::wire_value_from_json;
    use serde_json::json;

    let (client_io, mut server_io) = duplex(64 * 1024);
    let seen_calls = Arc::new(AtomicUsize::new(0));
    let seen_calls_srv = Arc::clone(&seen_calls);

    let srv_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        loop {
            let n = match server_io.read(&mut tmp).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            buf.extend_from_slice(&tmp[..n]);
            while buf.len() >= 4 {
                let len = u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
                if buf.len() < 4 + len {
                    break;
                }
                let frame = buf.drain(..4 + len).collect::<Vec<_>>();
                let env: ClientEnvelope = decode_json_body(&frame[4..]).expect("decode env");
                let msg = match env.request {
                    ClientRequest::FlockScanPage { query, budget, .. } => {
                        let call = seen_calls_srv.fetch_add(1, Ordering::SeqCst);
                        match call {
                            0 => {
                                // `["e", "machine-m1"]` at tx 10
                                assert_eq!(
                                    query.prefix,
                                    Some(crate::rooms::flock_key(&["e", "machine-m1"]))
                                );
                                ServerMessage::Ok {
                                    req_id: env.req_id,
                                    data: RpcResult::FlockPage {
                                        tx_id: TxId(10),
                                        room_tx_id: TxId(10),
                                        page: FlockReadPage {
                                            examined_rows: 1,
                                            examined_bytes: 0,
                                            entries: vec![FlockStateEntry {
                                                key: crate::rooms::flock_key(&["e", "machine-m1"]),
                                                value: wire_value_from_json(&json!(true)).unwrap(),
                                                deleted: false,
                                            }],
                                            cursor: None,
                                            eof: true,
                                        },
                                    },
                                }
                            }
                            1 => {
                                // `["m", "machine-m1"]` advanced to tx 11 -> forces CAS retry!
                                ServerMessage::Ok {
                                    req_id: env.req_id,
                                    data: RpcResult::FlockPage {
                                        tx_id: TxId(11),
                                        room_tx_id: TxId(11),
                                        page: FlockReadPage {
                                            examined_rows: 0,
                                            examined_bytes: 0,
                                            entries: vec![],
                                            cursor: None,
                                            eof: true,
                                        },
                                    },
                                }
                            }
                            2 => ServerMessage::Ok {
                                req_id: env.req_id,
                                data: RpcResult::FlockPage {
                                    tx_id: TxId(11),
                                    room_tx_id: TxId(11),
                                    page: FlockReadPage {
                                        examined_rows: 1,
                                        examined_bytes: 0,
                                        entries: vec![FlockStateEntry {
                                            key: crate::rooms::flock_key(&["e", "machine-m1"]),
                                            value: wire_value_from_json(&json!(true)).unwrap(),
                                            deleted: false,
                                        }],
                                        cursor: None,
                                        eof: true,
                                    },
                                },
                            },
                            3 => ServerMessage::Ok {
                                req_id: env.req_id,
                                data: RpcResult::FlockPage {
                                    tx_id: TxId(11),
                                    room_tx_id: TxId(11),
                                    page: FlockReadPage {
                                        examined_rows: 1,
                                        examined_bytes: 0,
                                        entries: vec![FlockStateEntry {
                                            key: crate::rooms::flock_key(&[
                                                "m",
                                                "machine-m1",
                                                "os",
                                            ]),
                                            value: wire_value_from_json(&json!("linux")).unwrap(),
                                            deleted: false,
                                        }],
                                        cursor: None,
                                        eof: true,
                                    },
                                },
                            },
                            _ => {
                                // `flock_room_non_empty` must use limit=1 and max_rows=1 without prefix.
                                assert_eq!(query.prefix, None);
                                assert_eq!(query.limit, Some(1));
                                assert_eq!(budget.max_rows, 1);
                                ServerMessage::Ok {
                                    req_id: env.req_id,
                                    data: RpcResult::FlockPage {
                                        tx_id: TxId(11),
                                        room_tx_id: TxId(11),
                                        page: FlockReadPage {
                                            examined_rows: 1,
                                            examined_bytes: 0,
                                            entries: vec![FlockStateEntry {
                                                key: crate::rooms::flock_key(&["e", "session-s1"]),
                                                value: wire_value_from_json(&json!(true)).unwrap(),
                                                deleted: false,
                                            }],
                                            cursor: None,
                                            eof: false,
                                        },
                                    },
                                }
                            }
                        }
                    }
                    _ => unreachable!("unexpected request"),
                };
                let encoded = encode_length_prefixed(&msg).expect("encode");
                server_io.write_all(&encoded).await.expect("write");
            }
        }
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let ws = WorkspaceId("ws-scale".into());
    let (tx, rows) = crate::rpc::load_meta_docs_cas_with_client(&repo_client, &ws, &["machine-m1"])
        .await
        .expect("retries on mismatched tx and succeeds");
    assert_eq!(tx, TxId(11));
    assert_eq!(rows.len(), 2);
    assert!(
        flock_room_non_empty(&repo_client, &ws, RoomKey::meta())
            .await
            .expect("non-empty check")
    );
    assert_eq!(seen_calls.load(Ordering::SeqCst), 5);
    srv_task.abort();
}

#[tokio::test]
async fn flock_room_non_empty_skips_leading_tombstones() {
    use crate::rooms::wire_value_from_json;
    use serde_json::json;

    let cursor_1 = FlockPageCursor {
        after_b64: "YQ==".into(),
        room_tx_id: TxId(1),
    };
    let cursor_srv = cursor_1.clone();
    let (client_io, mut server_io) = duplex(64 * 1024);
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_srv = Arc::clone(&calls);
    let srv_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        loop {
            let n = match server_io.read(&mut tmp).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            buf.extend_from_slice(&tmp[..n]);
            while buf.len() >= 4 {
                let len = u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
                if buf.len() < 4 + len {
                    break;
                }
                let frame = buf.drain(..4 + len).collect::<Vec<_>>();
                let env: ClientEnvelope = decode_json_body(&frame[4..]).expect("decode env");
                let msg = match env.request {
                    ClientRequest::FlockScanPage { query, cursor, .. } => {
                        let step = calls_srv.fetch_add(1, Ordering::SeqCst) + 1;
                        let page = match step {
                            // Room 1: leading tombstone, live entry on page 2 -> true.
                            1 => {
                                assert_eq!(query.limit, Some(1));
                                assert!(cursor.is_none());
                                FlockReadPage {
                                    examined_rows: 1,
                                    examined_bytes: 0,
                                    entries: vec![FlockStateEntry {
                                        key: crate::rooms::flock_key(&["e", "machine-deleted"]),
                                        value: wire_value_from_json(&json!(null)).unwrap(),
                                        deleted: true,
                                    }],
                                    cursor: Some(cursor_srv.clone()),
                                    eof: false,
                                }
                            }
                            2 => {
                                assert_eq!(cursor, Some(cursor_srv.clone()));
                                FlockReadPage {
                                    examined_rows: 1,
                                    examined_bytes: 0,
                                    entries: vec![FlockStateEntry {
                                        key: crate::rooms::flock_key(&["e", "session-s1"]),
                                        value: wire_value_from_json(&json!(true)).unwrap(),
                                        deleted: false,
                                    }],
                                    cursor: None,
                                    eof: true,
                                }
                            }
                            // Room 2: only tombstones -> false.
                            _ => FlockReadPage {
                                examined_rows: 1,
                                examined_bytes: 0,
                                entries: vec![FlockStateEntry {
                                    key: crate::rooms::flock_key(&["e", "machine-deleted"]),
                                    value: wire_value_from_json(&json!(null)).unwrap(),
                                    deleted: true,
                                }],
                                cursor: None,
                                eof: true,
                            },
                        };
                        ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::FlockPage {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                page,
                            },
                        }
                    }
                    _ => unreachable!("unexpected request"),
                };
                let encoded = encode_length_prefixed(&msg).expect("encode");
                server_io.write_all(&encoded).await.expect("write");
            }
        }
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let ws = WorkspaceId("ws-tombstone".into());
    assert!(
        flock_room_non_empty(&repo_client, &ws, RoomKey::meta())
            .await
            .expect("skips leading tombstone")
    );
    assert!(
        !flock_room_non_empty(&repo_client, &ws, RoomKey::meta())
            .await
            .expect("all tombstones returns false")
    );
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    srv_task.abort();
}

#[tokio::test]
async fn flock_room_non_empty_retries_on_mid_scan_precondition_failed() {
    use crate::rooms::wire_value_from_json;
    use loro_repo_client::loro_repo_types::RepoError;
    use serde_json::json;

    let cursor_1 = FlockPageCursor {
        after_b64: "YQ==".into(),
        room_tx_id: TxId(1),
    };
    let cursor_srv = cursor_1.clone();
    let (client_io, mut server_io) = duplex(64 * 1024);
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_srv = Arc::clone(&calls);
    let srv_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        loop {
            let n = match server_io.read(&mut tmp).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            buf.extend_from_slice(&tmp[..n]);
            while buf.len() >= 4 {
                let len = u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
                if buf.len() < 4 + len {
                    break;
                }
                let frame = buf.drain(..4 + len).collect::<Vec<_>>();
                let env: ClientEnvelope = decode_json_body(&frame[4..]).expect("decode env");
                let msg = match env.request {
                    ClientRequest::FlockScanPage { query, cursor, .. } => {
                        let step = calls_srv.fetch_add(1, Ordering::SeqCst) + 1;
                        match step {
                            // First attempt: page 1 returns a tombstone, page 2 hits PreconditionFailed.
                            1 => {
                                assert_eq!(query.limit, Some(1));
                                assert!(cursor.is_none());
                                ServerMessage::Ok {
                                    req_id: env.req_id,
                                    data: RpcResult::FlockPage {
                                        tx_id: TxId(1),
                                        room_tx_id: TxId(1),
                                        page: FlockReadPage {
                                            examined_rows: 1,
                                            examined_bytes: 0,
                                            entries: vec![FlockStateEntry {
                                                key: crate::rooms::flock_key(&[
                                                    "e",
                                                    "machine-deleted",
                                                ]),
                                                value: wire_value_from_json(&json!(null)).unwrap(),
                                                deleted: true,
                                            }],
                                            cursor: Some(cursor_srv.clone()),
                                            eof: false,
                                        },
                                    },
                                }
                            }
                            2 => {
                                assert_eq!(cursor, Some(cursor_srv.clone()));
                                ServerMessage::Err {
                                    req_id: env.req_id,
                                    error: RepoError::PreconditionFailed {
                                        expected: TxId(1),
                                        actual: TxId(2),
                                    },
                                }
                            }
                            // Retry restarts from cursor=None, limit=1, then finds live row on page 2.
                            3 => {
                                assert_eq!(query.limit, Some(1));
                                assert!(cursor.is_none());
                                ServerMessage::Ok {
                                    req_id: env.req_id,
                                    data: RpcResult::FlockPage {
                                        tx_id: TxId(2),
                                        room_tx_id: TxId(2),
                                        page: FlockReadPage {
                                            examined_rows: 1,
                                            examined_bytes: 0,
                                            entries: vec![FlockStateEntry {
                                                key: crate::rooms::flock_key(&[
                                                    "e",
                                                    "machine-deleted",
                                                ]),
                                                value: wire_value_from_json(&json!(null)).unwrap(),
                                                deleted: true,
                                            }],
                                            cursor: Some(FlockPageCursor {
                                                after_b64: "YQ==".into(),
                                                room_tx_id: TxId(2),
                                            }),
                                            eof: false,
                                        },
                                    },
                                }
                            }
                            4 => ServerMessage::Ok {
                                req_id: env.req_id,
                                data: RpcResult::FlockPage {
                                    tx_id: TxId(2),
                                    room_tx_id: TxId(2),
                                    page: FlockReadPage {
                                        examined_rows: 1,
                                        examined_bytes: 0,
                                        entries: vec![FlockStateEntry {
                                            key: crate::rooms::flock_key(&["e", "session-live"]),
                                            value: wire_value_from_json(&json!(true)).unwrap(),
                                            deleted: false,
                                        }],
                                        cursor: None,
                                        eof: true,
                                    },
                                },
                            },
                            // Second call: persistently returns PreconditionFailed until exhausted.
                            _ => ServerMessage::Err {
                                req_id: env.req_id,
                                error: RepoError::PreconditionFailed {
                                    expected: TxId(2),
                                    actual: TxId(3),
                                },
                            },
                        }
                    }
                    _ => unreachable!("unexpected request"),
                };
                let encoded = encode_length_prefixed(&msg).expect("encode");
                server_io.write_all(&encoded).await.expect("write");
            }
        }
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let ws = WorkspaceId("ws-tombstone-cas".into());
    assert!(
        flock_room_non_empty(&repo_client, &ws, RoomKey::meta())
            .await
            .expect("restarts after mid-scan PreconditionFailed")
    );
    assert_eq!(calls.load(Ordering::SeqCst), 4);

    let err = flock_room_non_empty(&repo_client, &ws, RoomKey::meta())
        .await
        .expect_err("bounded retry exhaustion returns error");
    assert!(
        err.disposition.is_retryable(),
        "exhausted retry must be retryable, got {err:?}"
    );
    assert_ne!(err.kind, PortErrorKind::Forbidden);
    assert_eq!(calls.load(Ordering::SeqCst), 4 + MAX_FLOCK_SCAN_RETRIES);
    srv_task.abort();
}

#[tokio::test]
async fn flush_session_after_mutation_never_clobbers_newer_delta_and_guards_intermediate_delta() {
    use crate::rooms::{flock_key, wire_value_from_json};
    use lody_mobile_projection::doc_fields_from_meta;
    use serde_json::json;

    let w = |v: &Value| wire_value_from_json(v).expect("wire");
    let h = MockMetaHarness::start("ws-flush-race", |st| {
        MockRooms::put(&mut st.meta, &["e", "session-s1"], json!(true));
        MockRooms::put(&mut st.meta, &["m", "session-s1", "title"], json!("Init"));
        MockRooms::put(&mut st.meta, &["e", "session-s2"], json!(true));
        MockRooms::put(
            &mut st.meta,
            &["m", "session-s2", "title"],
            json!("S2 Init"),
        );
    })
    .await;

    let initial_tx = h.coord.data.lock().meta.tx_id().expect("ready tx");
    // (a) Read returns tx = initial_tx + 1 ("Stale Read"), while a newer delta at initial_tx + 3
    // lands between the read and applying it ("Newer Delta", archived = true).
    let stale_tx = TxId(initial_tx.0 + 1);
    let newer_tx = TxId(initial_tx.0 + 3);
    {
        let mut st = h.srv_state.lock();
        st.meta_tx = stale_tx;
        MockRooms::put(
            &mut st.meta,
            &["m", "session-s1", "title"],
            json!("Stale Read"),
        );
    }
    let coord_for_hook = Arc::clone(&h.coord);
    h.coord
        .flush_session_after_mutation_inner(
            &SessionId("s1".into()),
            Some(Box::new(move || {
                coord_for_hook
                    .apply_meta_delta(FlockStateDelta {
                        tx_id: newer_tx,
                        room_tx_id: newer_tx,
                        entries: vec![
                            FlockStateEntry {
                                key: flock_key(&["m", "session-s1", "title"]),
                                value: w(&json!("Newer Delta")),
                                deleted: false,
                            },
                            FlockStateEntry {
                                key: flock_key(&["m", "session-s1", "archived"]),
                                value: w(&json!(true)),
                                deleted: false,
                            },
                        ],
                        origin: None,
                    })
                    .expect("apply newer delta");
            })),
        )
        .await
        .expect("flush succeeds");

    let snap = h.coord.snapshot();
    let fields = doc_fields_from_meta(&snap.meta_rows, "session-s1");
    assert_eq!(
        fields.get("title").and_then(Value::as_str),
        Some("Newer Delta"),
        "stale read must not overwrite newer delta title"
    );
    assert_eq!(
        fields.get("archived").and_then(Value::as_bool),
        Some(true),
        "stale read must not drop newer delta archived flag"
    );
    assert_eq!(h.coord.data.lock().meta.tx_id(), Some(newer_tx));

    // (b) Read returns read_tx > current baseline (newer_tx + 4) for session-s1,
    // then an intermediate delta (newer_tx + 2) arrives for both session-s1 and session-s2.
    // session-s1 must keep read_tx state; session-s2 must advance to the intermediate delta.
    let inter_tx = TxId(newer_tx.0 + 2);
    let ahead_tx = TxId(newer_tx.0 + 4);
    {
        let mut st = h.srv_state.lock();
        st.meta_tx = ahead_tx;
        MockRooms::put(
            &mut st.meta,
            &["m", "session-s1", "title"],
            json!("Ahead Tx"),
        );
    }
    h.coord
        .flush_session_after_mutation(&SessionId("s1".into()))
        .await
        .expect("ahead flush succeeds");
    assert_eq!(
        doc_fields_from_meta(&h.coord.snapshot().meta_rows, "session-s1")
            .get("title")
            .and_then(Value::as_str),
        Some("Ahead Tx")
    );
    // Baseline tx must NOT jump ahead to ahead_tx so sibling deltas are preserved.
    assert_eq!(h.coord.data.lock().meta.tx_id(), Some(newer_tx));

    assert!(
        h.coord
            .apply_meta_delta(FlockStateDelta {
                tx_id: inter_tx,
                room_tx_id: inter_tx,
                entries: vec![
                    FlockStateEntry {
                        key: flock_key(&["m", "session-s1", "title"]),
                        value: w(&json!("Intermediate S1")),
                        deleted: false,
                    },
                    FlockStateEntry {
                        key: flock_key(&["m", "session-s2", "title"]),
                        value: w(&json!("Intermediate S2")),
                        deleted: false,
                    },
                ],
                origin: None,
            })
            .expect("apply intermediate delta")
    );
    let snap2 = h.coord.snapshot();
    assert_eq!(
        doc_fields_from_meta(&snap2.meta_rows, "session-s1")
            .get("title")
            .and_then(Value::as_str),
        Some("Ahead Tx"),
        "intermediate delta must not revert newer patched session-s1"
    );
    assert_eq!(
        doc_fields_from_meta(&snap2.meta_rows, "session-s2")
            .get("title")
            .and_then(Value::as_str),
        Some("Intermediate S2"),
        "intermediate delta must still apply to sibling session-s2"
    );

    // (c) A subsequent delta strictly newer than ahead_tx applies to session-s1 normally.
    let final_tx = TxId(ahead_tx.0 + 1);
    assert!(
        h.coord
            .apply_meta_delta(FlockStateDelta {
                tx_id: final_tx,
                room_tx_id: final_tx,
                entries: vec![FlockStateEntry {
                    key: flock_key(&["m", "session-s1", "title"]),
                    value: w(&json!("Final Tx")),
                    deleted: false,
                }],
                origin: None,
            })
            .expect("apply final delta")
    );
    assert_eq!(
        doc_fields_from_meta(&h.coord.snapshot().meta_rows, "session-s1")
            .get("title")
            .and_then(Value::as_str),
        Some("Final Tx")
    );

    // (d) Unready baseline while start() observer is active skips full scan instead of blocking.
    h.coord.data.lock().meta.reset_baseline();
    assert!(!h.coord.data.lock().meta.is_ready());
    h.meta_scans.store(0, Ordering::SeqCst);
    h.coord
        .flush_session_after_mutation(&SessionId("s1".into()))
        .await
        .expect("unready flush while started returns Ok without full scan");
    assert_eq!(
        h.meta_scans.load(Ordering::SeqCst),
        0,
        "must not run full meta scan when start() observer is active"
    );

    h.shutdown();
}

#[tokio::test(start_paused = true)]
async fn item54_catalog_observers_retry_storage_protocol_errors_replace_dead_handles_and_stop_on_close_or_detach()
 {
    use loro_repo_client::loro_repo_types::{RemoteHealthState, RemoteStatus, RepoError, RoomKind};

    let (client_io, server_io) = duplex(256 * 1024);
    let meta_sub_calls = Arc::new(AtomicUsize::new(0));
    let ws_sub_calls = Arc::new(AtomicUsize::new(0));
    let machine_sub_calls = Arc::new(AtomicUsize::new(0));
    let status_sub_calls = Arc::new(AtomicUsize::new(0));
    let ephem_sub_calls = Arc::new(AtomicUsize::new(0));

    let meta_c = Arc::clone(&meta_sub_calls);
    let ws_c = Arc::clone(&ws_sub_calls);
    let machine_c = Arc::clone(&machine_sub_calls);
    let status_c = Arc::clone(&status_sub_calls);
    let ephem_c = Arc::clone(&ephem_sub_calls);

    let ws = WorkspaceId("ws-item54-cat".to_string());
    let ws_flock = workspace_flock_id(&ws);
    let machine_flock = machine_flock_id(&ws, &MachineId("m-item54".to_string()));
    let ws_flock_srv = ws_flock.clone();
    let machine_flock_srv = machine_flock.clone();

    let srv_task = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut next_sub_id = 10u64;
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
                ClientRequest::FlockSubscribeChanges { ref room, .. } => {
                    let count = if room.kind == RoomKind::Meta {
                        meta_c.fetch_add(1, Ordering::SeqCst)
                    } else if room.id == ws_flock_srv {
                        ws_c.fetch_add(1, Ordering::SeqCst)
                    } else if room.id == machine_flock_srv {
                        machine_c.fetch_add(1, Ordering::SeqCst)
                    } else {
                        0
                    };
                    match count {
                        0 => ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Storage("sqlite busy".into()),
                        },
                        1 => ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Protocol("transient frame error".into()),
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
                ClientRequest::SubscribeRemoteStatus { .. } => {
                    let count = status_c.fetch_add(1, Ordering::SeqCst);
                    match count {
                        0 => ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Storage("status storage busy".into()),
                        },
                        1 => ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Protocol("status protocol glitch".into()),
                        },
                        _ => {
                            let sub_id = next_sub_id;
                            next_sub_id += 1;
                            ServerMessage::Ok {
                                req_id: env.req_id,
                                data: RpcResult::RemoteStatusSubscribed {
                                    sub_id,
                                    statuses: vec![RemoteStatus {
                                        namespace: "ws-item54-cat".into(),
                                        remote_id: DEFAULT_REMOTE_ID.into(),
                                        health: RemoteHealthState::Current,
                                        paused: false,
                                        pending_outbox: 0,
                                        blocked_rooms: Vec::new(),
                                        last_error: None,
                                        unsealed_outbox: 0,
                                        sealed_outbox: 0,
                                        upload_failures: Vec::new(),
                                    }],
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
                            error: RepoError::Storage("ephemeral storage busy".into()),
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
                ClientRequest::FlockScan { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::FlockEntries {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        entries: Vec::new(),
                    },
                },
                ClientRequest::FlockScanPage { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::FlockPage {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        page: FlockReadPage {
                            entries: Vec::new(),
                            cursor: None,
                            eof: true,
                            examined_rows: 0,
                            examined_bytes: 0,
                        },
                    },
                },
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
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 16));
    let hub = CatalogSyncHub::new(Arc::clone(&repo_client), clock, bus);
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let coord = hub.attach_workspace(&ws, ns, true);

    // Seed a machine observer too.
    let mut tracked = BTreeSet::new();
    tracked.insert("m-item54".to_string());
    coord.reconcile_machine_observers_with(tracked.clone());

    // Advance paused virtual clock so capped-backoff retries run past the 2 injected failures.
    for _ in 0..40 {
        tokio::time::advance(Duration::from_millis(250)).await;
        tokio::task::yield_now().await;
    }

    assert!(
        meta_sub_calls.load(Ordering::SeqCst) >= 3,
        "meta observer must retry after Storage + Protocol errors, got {}",
        meta_sub_calls.load(Ordering::SeqCst)
    );
    assert!(
        ws_sub_calls.load(Ordering::SeqCst) >= 3,
        "workspace flock observer must retry after Storage + Protocol errors, got {}",
        ws_sub_calls.load(Ordering::SeqCst)
    );
    assert!(
        status_sub_calls.load(Ordering::SeqCst) >= 3,
        "catalog remote_status observer must loop and retry after Storage + Protocol errors, got {}",
        status_sub_calls.load(Ordering::SeqCst)
    );
    assert!(
        machine_sub_calls.load(Ordering::SeqCst) >= 3,
        "machine observer must retry after Storage + Protocol errors, got {}",
        machine_sub_calls.load(Ordering::SeqCst)
    );
    assert!(
        ephem_sub_calls.load(Ordering::SeqCst) >= 2,
        "ephemeral observer must retry after Storage error, got {}",
        ephem_sub_calls.load(Ordering::SeqCst)
    );

    // Stale finished handle in machine_tasks must NOT block recreation on reconcile.
    let dead = tokio::spawn(async {});
    tokio::task::yield_now().await;
    assert!(dead.is_finished());
    if let Some(prev) = coord
        .machine_tasks
        .lock()
        .insert("m-item54".to_string(), dead)
    {
        prev.abort();
    }
    let before_reconcile = machine_sub_calls.load(Ordering::SeqCst);
    coord.reconcile_machine_observers_with(tracked);
    for _ in 0..10 {
        tokio::time::advance(Duration::from_millis(50)).await;
        tokio::task::yield_now().await;
    }
    assert!(
        machine_sub_calls.load(Ordering::SeqCst) > before_reconcile,
        "reconcile_machine_observers_with must replace finished handle instead of skipping it"
    );

    // Reverse permission/detach check: detaching the workspace (member removed / account switch)
    // must immediately stop all observers and prevent any further resubscription attempts.
    hub.detach_workspace(&ws);
    for _ in 0..5 {
        tokio::task::yield_now().await;
    }
    let meta_after_detach = meta_sub_calls.load(Ordering::SeqCst);
    let status_after_detach = status_sub_calls.load(Ordering::SeqCst);
    let machine_after_detach = machine_sub_calls.load(Ordering::SeqCst);
    for _ in 0..20 {
        tokio::time::advance(Duration::from_secs(5)).await;
        tokio::task::yield_now().await;
    }
    assert_eq!(meta_sub_calls.load(Ordering::SeqCst), meta_after_detach);
    assert_eq!(status_sub_calls.load(Ordering::SeqCst), status_after_detach);
    assert_eq!(
        machine_sub_calls.load(Ordering::SeqCst),
        machine_after_detach
    );

    // Reverse Closed check: attaching again and closing RepoClient must immediately stop observers.
    let ns2 = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let _coord2 = hub.attach_workspace(&ws, ns2, true);
    tokio::task::yield_now().await;
    drop(repo_client.close().await);
    for _ in 0..5 {
        tokio::task::yield_now().await;
    }
    let status_after_close = status_sub_calls.load(Ordering::SeqCst);
    let meta_after_close = meta_sub_calls.load(Ordering::SeqCst);
    for _ in 0..20 {
        tokio::time::advance(Duration::from_secs(5)).await;
        tokio::task::yield_now().await;
    }
    assert_eq!(status_sub_calls.load(Ordering::SeqCst), status_after_close);
    assert_eq!(meta_sub_calls.load(Ordering::SeqCst), meta_after_close);

    hub.stop_all();
    srv_task.abort();
}
