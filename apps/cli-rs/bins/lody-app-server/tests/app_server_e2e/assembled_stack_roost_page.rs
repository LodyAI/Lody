#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn next_roost_page_cold_and_hot_stay_bounded_without_full_scan() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use lody_app_server::{AppServerAssemblyConfig, build_assembled_server_state};
    use lody_client::ClientCommand;
    use lody_engine::LoroEngineHub;
    use lody_env::HostEnv;
    use lody_ports::{ClockPort, IdGeneratorPort, MachineIdentityPort, SessionId};
    use lody_sqlite::{LocalMachineIdentityStore, MachineIdentityConfig};
    use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, KeyringSecretEnvelope, RoostBatchWrite, RoostQuery,
        ServerMessage,
    };
    use loro_repo_client::{
        ClientError, ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient,
        RepoTransport, RoostWriteBatchOpts,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::duplex;

    struct RecordingTransport {
        inner: FramedStreamTransport<tokio::io::DuplexStream>,
        reads: Arc<parking_lot::Mutex<Vec<RoostQuery>>>,
        writes: Arc<AtomicUsize>,
        meta_key_b64: String,
        meta_writes: Arc<parking_lot::Mutex<Vec<Value>>>,
        index_stats: Arc<parking_lot::Mutex<(usize, usize)>>,
    }

    #[async_trait::async_trait]
    impl RepoTransport for RecordingTransport {
        async fn send_request(&self, env: &ClientEnvelope) -> Result<(), ClientError> {
            match &env.request {
                ClientRequest::RoostRead { query, .. } => self.reads.lock().push(query.clone()),
                ClientRequest::RoostWriteBatch { .. } => {
                    self.writes.fetch_add(1, Ordering::SeqCst);
                }
                ClientRequest::RoostCompareAndWriteIndex { changes, .. } => {
                    self.writes.fetch_add(1, Ordering::SeqCst);
                    let deletes = changes.iter().filter(|c| c.value_b64.is_none()).count();
                    let mut stats = self.index_stats.lock();
                    stats.0 += deletes;
                    stats.1 += changes.len();
                    drop(stats);
                    let mut meta_writes = self.meta_writes.lock();
                    for ch in changes {
                        if ch.table == "lody_mc_meta_v1"
                            && ch.key_b64 == self.meta_key_b64
                            && let Some(raw) = ch.value_b64.as_deref()
                            && let Ok(bytes) = STANDARD.decode(raw)
                            && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
                        {
                            meta_writes.push(val);
                        }
                    }
                }
                _ => {}
            }
            self.inner.send_request(env).await
        }

        async fn recv(&self) -> Result<Option<ServerMessage>, ClientError> {
            self.inner.recv().await
        }

        async fn send_keyring_secret(
            &self,
            env: &KeyringSecretEnvelope,
            secret: &[u8],
        ) -> Result<(), ClientError> {
            self.inner.send_keyring_secret(env, secret).await
        }

        async fn close(&self) -> Result<(), ClientError> {
            self.inner.close().await
        }
    }

    const TOTAL_TURNS: usize = 4096;
    const PAGE_LIMIT: usize = 24;
    const MAX_CANDIDATES: usize = 48;

    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("d");
    let locks_dir = dir.path().join("locks");
    fs::create_dir_all(&data_dir).expect("mkdir data");
    fs::create_dir_all(&locks_dir).expect("mkdir locks");

    let data_s = data_dir.to_string_lossy().into_owned();
    let locks_s = locks_dir.to_string_lossy().into_owned();
    let home_s = dir.path().to_string_lossy().into_owned();
    let host_env = HostEnv::from_lookup(|key| match key {
        lody_env::keys::LODY_DATA_DIR => Some(data_s.clone()),
        lody_env::keys::LODY_LOCKS_DIR => Some(locks_s.clone()),
        lody_env::keys::HOME => Some(home_s.clone()),
        lody_env::keys::USER => Some("tester".to_string()),
        lody_env::keys::LODY_PLATFORM => Some("local".to_string()),
        lody_env::keys::LODY_MCP_HTTP_DISABLED => Some("1".to_string()),
        _ => None,
    })
    .expect("host env");

    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_767_225_600_000));
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
    let machine_id = LocalMachineIdentityStore::new(MachineIdentityConfig {
        data_dir: data_dir.clone(),
        is_default_data_dir: false,
        namespace: host_env.platform.namespace().to_string(),
        user_identity: host_env.user_identity.clone(),
        state_anchor_dir: host_env.state_anchor_dir.clone(),
        platform: HostEnv::os_platform_tag(),
    })
    .with_clock(Arc::clone(&clock))
    .get_or_create_machine_id()
    .expect("machine id");

    let ws = WorkspaceId("lw_next_roost_bounded".to_string());
    let sid = SessionId("sess-next-bounded".to_string());
    let hub = LoroEngineHub::open_dir(&data_dir, machine_id.clone()).expect("open hub");

    // Seed thousands of normal alternating user/assistant turns via bypass in-process client.
    let seeder = hub.engine().connect_in_process(ClientOptions::default());
    let ns = seeder.namespace(&ws.0, NamespaceConfig::default());
    let doc_id = format!("session-{}", sid.0);
    ns.meta()
        .batch(
            vec![
                set_doc_meta_field(
                    doc_id.clone(),
                    "historyBackend",
                    serde_json::from_value(json!("roost")).expect("wire roost"),
                ),
                set_doc_meta_field(
                    doc_id.clone(),
                    "machineId",
                    serde_json::from_value(json!(machine_id.0)).expect("wire mid"),
                ),
                set_doc_meta_field(
                    doc_id,
                    "userId",
                    serde_json::from_value(json!("local:owner")).expect("wire uid"),
                ),
            ],
            None,
        )
        .await
        .expect("seed session meta");

    let roost = ns.roost(format!("{}:sh:{}", ws.0, sid.0));
    let owner_b64 = STANDARD.encode([0x11u8; 32]);
    for chunk_start in (0..TOTAL_TURNS).step_by(20) {
        let chunk_end = (chunk_start + 20).min(TOTAL_TURNS);
        let mut writes = Vec::with_capacity((chunk_end - chunk_start) * 2);
        for i in chunk_start..chunk_end {
            let biz = format!("msg-{i:04}");
            let is_user = i % 2 == 0;
            let mut content = json!({
                "id": biz,
                "role": if is_user { "user" } else { "assistant" },
                "status": "handled",
                "timestamp": format!("2026-01-01T{:02}:{:02}:00.000Z", (i / 60) % 24, i % 60),
                "items": [{ "type": "text", "text": format!("turn-{i:04}") }],
            });
            if !is_user {
                content["userTurnId"] = json!(format!("msg-{:04}", i - 1));
            }
            let key_b64 = STANDARD
                .encode(serde_json::to_vec(&json!(["message", biz, "primary"])).expect("key json"));
            let envelope = json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": biz,
                    "segmentId": "primary",
                },
                "content": content,
            });
            writes.push(RoostBatchWrite::CreateOnce {
                key_b64: key_b64.clone(),
                parents: Vec::new(),
                content_json: serde_json::to_string(&envelope).expect("envelope json"),
            });
            writes.push(RoostBatchWrite::SealOnce {
                key_b64,
                expected_next_seq: 1,
            });
        }
        roost
            .write_batch(
                writes,
                RoostWriteBatchOpts {
                    owner_b64: owner_b64.clone(),
                    ..RoostWriteBatchOpts::default()
                },
            )
            .await
            .expect("batch-seed roost turns");
    }

    let reads = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let writes = Arc::new(AtomicUsize::new(0));
    let meta_writes = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let index_stats = Arc::new(parking_lot::Mutex::new((0usize, 0usize)));
    let (client_io, server_io) = duplex(256 * 1024);
    let engine_for_stream = Arc::clone(hub.engine());
    let stream_task = tokio::spawn(async move { engine_for_stream.serve_stream(server_io).await });
    let repo_client = RepoClient::new(
        Box::new(RecordingTransport {
            inner: FramedStreamTransport::new(client_io),
            reads: Arc::clone(&reads),
            writes: Arc::clone(&writes),
            meta_key_b64: STANDARD.encode(b"state"),
            meta_writes: Arc::clone(&meta_writes),
            index_stats: Arc::clone(&index_stats),
        }),
        ClientOptions::default(),
    );

    let mut cfg = AppServerAssemblyConfig::new(
        data_dir,
        "host-next-roost-bounded".to_string(),
        None,
        clock,
        ids,
    );
    cfg.initial_agent_subsystem_enabled = false;
    cfg.desktop_host_managed = true;
    cfg.daemon_config.desktop_host_managed = true;
    cfg.daemon_config.use_storage_lease = false;
    cfg.daemon_config.enable_local_ipc = false;
    cfg.daemon_config.host_env = Some(host_env);
    cfg.daemon_config.in_memory_hub = Some(Arc::clone(&hub));
    cfg.repo_client = Some(repo_client);

    let state = build_assembled_server_state(cfg)
        .await
        .expect("assembled server state");
    state
        .ports
        .host_control
        .start_daemon(
            DaemonStartParams {
                workspace_id: Some(ws.clone()),
                read_only_offline: false,
                ..Default::default()
            },
            1,
        )
        .await
        .expect("start_daemon");
    state
        .ports
        .client_port
        .execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(ws.clone()),
            payload: json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin plaintext security mode");
    let window = Arc::clone(&state.ports.client_port)
        .open_desktop_window(Arc::new(|_| {}))
        .expect("desktop window");

    window
        .execute("available", json!({"workspaceId":ws.0}))
        .await
        .expect("attach");
    // Count work across the whole request. A loop that reads the entire stream in
    // small batches must fail too. open_roost always probes a single header first
    // to detect a halted or unavailable room, even when the index is ready.
    let measured = |reverse: bool| {
        let mut headers = 0;
        let mut candidates = 0;
        let mut keys = 0;
        let mut index_headers = 0;
        let mut bodies = 0;
        for query in reads.lock().drain(..) {
            match query {
                RoostQuery::Headers { limit, .. } => headers += limit,
                RoostQuery::IndexScan {
                    table,
                    reverse: direction,
                    limit,
                    ..
                } => {
                    assert_eq!(table, "lody_mc_turn_v1");
                    assert_eq!(direction, reverse);
                    candidates += limit;
                }
                RoostQuery::IndexRead { keys: requested } => {
                    for key in requested {
                        if key.table == "lody_mc_meta_v1" {
                            index_headers += 1;
                        } else {
                            keys += 1;
                        }
                    }
                }
                RoostQuery::Turns { turn_ids } => bodies += turn_ids.len(),
                RoostQuery::Changes => {}
                other => panic!("unexpected query during bounded seek: {other:?}"),
            }
        }
        assert_eq!(writes.load(Ordering::SeqCst), 0);
        // advance_next_index point-reads the derived index header once,
        // independently of the per-turn lookups (e.g. suppression).
        assert_eq!(index_headers, 1);
        (headers, candidates, keys, bodies)
    };
    let verify_cost = |indexed: bool, reverse: bool| {
        let (headers, candidates, keys, bodies) = measured(reverse);
        if indexed {
            assert!(headers <= 1, "unexpected raw scan of {headers} headers");
            assert!(
                (1..=MAX_CANDIDATES).contains(&candidates),
                "indexed candidates: {candidates}"
            );
        } else {
            assert!(
                (PAGE_LIMIT..=MAX_CANDIDATES + 1).contains(&headers),
                "raw headers: {headers}"
            );
            assert_eq!(candidates, 0);
        }
        assert!(keys <= MAX_CANDIDATES * 8, "index point reads: {keys}");
        assert!(
            (PAGE_LIMIT..=MAX_CANDIDATES).contains(&bodies),
            "fetched bodies: {bodies}"
        );
    };

    reads.lock().clear();
    writes.store(0, Ordering::SeqCst);
    let cold = window
        .next_roost_page(&ws, &sid, true, None, PAGE_LIMIT)
        .await
        .expect("cold tail");
    assert!(cold.partial && cold.more);
    assert!(cold.scanned <= MAX_CANDIDATES);
    assert_eq!(cold.entries.len(), PAGE_LIMIT);
    for (i, row) in cold.entries.iter().enumerate() {
        assert_eq!(
            row.entry.as_ref().expect("verified entry")["id"],
            format!("msg-{:04}", TOTAL_TURNS - 1 - i)
        );
    }
    verify_cost(false, true);

    meta_writes.lock().clear();
    *index_stats.lock() = (0, 0);
    window
        .next_roost_repair(&ws, &sid)
        .await
        .expect("repair derived index");
    let init_meta = meta_writes.lock().pop().expect("initial index meta write");
    let initial_cursor = init_meta["event_cursor"].as_u64().expect("initial cursor");
    let initial_generation = init_meta["generation"].as_u64().expect("initial gen");
    assert_eq!(init_meta["rebuilding"].as_bool(), Some(false));
    assert!(initial_cursor > 0 && initial_generation != 0);
    reads.lock().clear();
    writes.store(0, Ordering::SeqCst);
    let hot = window
        .next_roost_page(&ws, &sid, true, None, PAGE_LIMIT)
        .await
        .expect("indexed tail");
    assert!(!hot.partial && hot.more && hot.revision == initial_cursor);
    assert_eq!(hot.entries, cold.entries);
    verify_cost(true, true);

    let older = window
        .next_roost_page(&ws, &sid, true, hot.continuation.as_deref(), PAGE_LIMIT)
        .await
        .expect("before");
    assert_eq!(older.entries.len(), PAGE_LIMIT);
    let anchor = older.entries.first().expect("newest on older page");
    assert_eq!(
        anchor.entry.as_ref().expect("verified entry")["id"],
        format!("msg-{:04}", TOTAL_TURNS - PAGE_LIMIT - 1)
    );
    verify_cost(true, true);

    let mut newer = window
        .next_roost_page(&ws, &sid, false, Some(&anchor.key), PAGE_LIMIT)
        .await
        .expect("after");
    newer.entries.reverse();
    assert_eq!(newer.entries, cold.entries);
    assert!(!newer.more);
    verify_cost(true, false);

    // Incremental tail catch-up: after a valid hot index exists, small appends (<= 64 events)
    // must auto-catch-up inside next_roost_page without explicit next_roost_repair or resets.
    let owner_hex = "11".repeat(32);
    let inc_biz = "msg-inc-0001";
    let sealed = |biz: &str, seg: &str, content: Value| {
        let key_b64 = STANDARD
            .encode(serde_json::to_vec(&json!(["message", biz, seg])).expect("message key"));
        let env = json!({
            "lodyHistory": { "version": "1", "kind": "message", "businessId": biz, "segmentId": seg },
            "content": content,
        });
        [
            RoostBatchWrite::CreateOnce {
                key_b64: key_b64.clone(),
                parents: Vec::new(),
                content_json: serde_json::to_string(&env).expect("message envelope"),
            },
            RoostBatchWrite::SealOnce {
                key_b64,
                expected_next_seq: 1,
            },
        ]
    };
    let append_batch = async |batch: Vec<RoostBatchWrite>| {
        let out = roost
            .write_batch(
                batch,
                RoostWriteBatchOpts {
                    owner_b64: owner_b64.clone(),
                    ..RoostWriteBatchOpts::default()
                },
            )
            .await
            .expect("seed incremental turns");
        let mut keys: Vec<_> = out
            .updates
            .iter()
            .map(|u| u.turn_id_hex.to_ascii_lowercase())
            .collect();
        keys.sort_unstable();
        keys.dedup();
        keys
    };
    let append_sealed = async |biz: &str, seg: &str, content: Value| {
        append_batch(sealed(biz, seg, content).into())
            .await
            .pop()
            .expect("created turn")
    };
    let read_inc_tail = async |prev_cursor: u64, turn_id: &str, text: &str| {
        reads.lock().clear();
        writes.store(0, Ordering::SeqCst);
        meta_writes.lock().clear();
        *index_stats.lock() = (0, 0);
        let page = window
            .next_roost_page(&ws, &sid, true, None, PAGE_LIMIT)
            .await
            .expect("auto catch-up tail");
        let (mut headers, mut candidates, mut keys, mut bodies) = (0, 0, 0, 0);
        let mut events_after = Vec::new();
        for query in reads.lock().drain(..) {
            match query {
                RoostQuery::Headers { limit, .. } => headers += limit,
                RoostQuery::IndexScan {
                    table,
                    reverse,
                    limit,
                    ..
                } => {
                    assert_eq!((table.as_str(), reverse), ("lody_mc_turn_v1", true));
                    candidates += limit;
                }
                RoostQuery::IndexRead { keys: req } => {
                    keys += req.iter().filter(|k| k.table != "lody_mc_meta_v1").count();
                }
                RoostQuery::Events { after, .. } => {
                    events_after.push(after.parse::<u64>().expect("numeric event cursor"));
                }
                RoostQuery::Turns { turn_ids } => bodies += turn_ids.len(),
                RoostQuery::Changes => {}
                other => panic!("unexpected query during incremental tail: {other:?}"),
            }
        }
        let (deletes, keys_written) = std::mem::take(&mut *index_stats.lock());
        let written_meta: Vec<Value> = meta_writes.lock().drain(..).collect();
        assert_eq!(
            writes.swap(0, Ordering::SeqCst),
            1,
            "expected one incremental CAS write"
        );
        assert!(
            deletes == 0 && keys_written <= 8,
            "reset or bloat: {deletes}/{keys_written}"
        );
        assert!(headers <= 1 && (1..=MAX_CANDIDATES).contains(&candidates));
        assert!(keys <= MAX_CANDIDATES * 8 && (PAGE_LIMIT..=MAX_CANDIDATES + 2).contains(&bodies));
        assert_eq!(events_after.first().copied(), Some(prev_cursor));
        assert!(events_after.iter().all(|c| *c >= prev_cursor));
        assert!(!written_meta.is_empty());
        let mut next_cursor = prev_cursor;
        for m in &written_meta {
            assert_eq!(m["rebuilding"].as_bool(), Some(false));
            assert_eq!(m["generation"].as_u64(), Some(initial_generation));
            let c = m["event_cursor"].as_u64().expect("meta event_cursor");
            assert!(c > prev_cursor, "index cursor reset or stalled: {c}");
            next_cursor = c;
        }
        assert!(!page.partial && page.more && page.revision == next_cursor);
        assert_eq!(page.entries.len(), PAGE_LIMIT);
        let first = page.entries.first().expect("incremental head row");
        assert_eq!(first.key, turn_id);
        assert_eq!(
            first.entry.as_ref().expect("verified entry")["items"][0]["text"],
            text
        );
        (next_cursor, page)
    };

    let inc_tid = append_sealed(
        inc_biz,
        "primary",
        json!({
            "id": inc_biz, "role": "user", "status": "handled",
            "timestamp": "2026-01-01T23:59:00.000Z",
            "items": [{ "type": "text", "text": "inc-base" }],
        }),
    )
    .await;
    let (after_primary, _) = read_inc_tail(initial_cursor, &inc_tid, "inc-base").await;

    let inc_seg = format!("state:{inc_tid}:{owner_hex}:0000");
    let _ = append_sealed(
        inc_biz,
        &inc_seg,
        json!({
            "format": "lody-message-state", "version": 1, "primaryTurnId": inc_tid,
            "patches": [{
                "kind": "set", "path": [{ "key": "items" }, { "index": 0 }, { "key": "text" }],
                "contentJson": serde_json::to_string("inc-state-0").expect("state json"),
            }],
        }),
    )
    .await;
    let (_, inc_edited_tail) = read_inc_tail(after_primary, &inc_tid, "inc-state-0").await;

    let stable = window
        .next_roost_page(&ws, &sid, true, None, PAGE_LIMIT)
        .await
        .expect("stable repeat tail");
    assert!(!stable.partial && stable.more && stable.entries == inc_edited_tail.entries);
    verify_cost(true, true);

    // Heavy state fan-out: one new primary followed by 530 independent valid `state:*`
    // snapshots for that primary. Under a ready hot index, one tail read must still
    // locate the newest message, apply the latest valid state, and fetch <= 512 bodies.
    const HEAVY_STATE_COUNT: usize = 530;
    let heavy_biz = format!("msg-{TOTAL_TURNS:04}");
    let heavy_key_b64 = STANDARD
        .encode(serde_json::to_vec(&json!(["message", heavy_biz, "primary"])).expect("key json"));
    let heavy_envelope = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": heavy_biz,
            "segmentId": "primary",
        },
        "content": {
            "id": heavy_biz,
            "role": "assistant",
            "status": "handled",
            "userTurnId": format!("msg-{:04}", TOTAL_TURNS - 2),
            "timestamp": "2026-01-02T00:00:00.000Z",
            "items": [{ "type": "text", "text": "heavy-base" }],
        },
    });
    let heavy_created = roost
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: heavy_key_b64.clone(),
                    parents: Vec::new(),
                    content_json: serde_json::to_string(&heavy_envelope)
                        .expect("heavy envelope json"),
                },
                RoostBatchWrite::SealOnce {
                    key_b64: heavy_key_b64,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                owner_b64: owner_b64.clone(),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("seed heavy primary turn");
    let heavy_primary_turn_id = heavy_created
        .updates
        .first()
        .expect("heavy primary update")
        .turn_id_hex
        .to_ascii_lowercase();
    let append_states = async |start: usize, end: usize| {
        for chunk_start in (start..end).step_by(20) {
            let chunk_end = (chunk_start + 20).min(end);
            let mut writes = Vec::with_capacity((chunk_end - chunk_start) * 2);
            for s in chunk_start..chunk_end {
                let segment_id = format!("state:{heavy_primary_turn_id}:{owner_hex}:{s:04}");
                let key_b64 = STANDARD.encode(
                    serde_json::to_vec(&json!(["message", heavy_biz, segment_id]))
                        .expect("state key json"),
                );
                let envelope = json!({
                    "lodyHistory": {
                        "version": "1",
                        "kind": "message",
                        "businessId": heavy_biz,
                        "segmentId": segment_id,
                    },
                    "content": {
                        "format": "lody-message-state",
                        "version": 1,
                        // Later edits deliberately disagree with their physical link.
                        "primaryTurnId": if s < HEAVY_STATE_COUNT {
                            heavy_primary_turn_id.as_str()
                        } else {
                            "00000000000000000000000000000000"
                        },
                        "patches": [{
                            "kind": "set",
                            "path": [{ "key": "items" }, { "index": 0 }, { "key": "text" }],
                            "contentJson": serde_json::to_string(&format!("heavy-state-{s:04}"))
                                .expect("state text json"),
                        }],
                    },
                });
                writes.push(RoostBatchWrite::CreateOnce {
                    key_b64: key_b64.clone(),
                    parents: Vec::new(),
                    content_json: serde_json::to_string(&envelope).expect("state envelope json"),
                });
                writes.push(RoostBatchWrite::SealOnce {
                    key_b64,
                    expected_next_seq: 1,
                });
            }
            roost
                .write_batch(
                    writes,
                    RoostWriteBatchOpts {
                        owner_b64: owner_b64.clone(),
                        ..RoostWriteBatchOpts::default()
                    },
                )
                .await
                .expect("batch-seed heavy state turns");
        }
    };
    append_states(0, HEAVY_STATE_COUNT).await;

    // Every record in the first cold budget is an edit to an older entry.
    // On an existing lagging index, `advance_next_index_tail_step` may spend at
    // most one 64-event page and one atomic CAS write before falling back to a
    // bounded cold continuation rather than replaying all events or claiming EOF.
    reads.lock().clear();
    writes.store(0, Ordering::SeqCst);
    let dense = window
        .next_roost_page(&ws, &sid, true, None, PAGE_LIMIT)
        .await
        .expect("cold tail of state-only range");
    assert!(dense.partial && dense.more && dense.entries.is_empty());
    assert!(dense.scanned <= 512);
    let (mut headers, mut candidates, mut keys, mut bodies, mut event_pages) = (0, 0, 0, 0, 0);
    for query in reads.lock().drain(..) {
        match query {
            RoostQuery::Headers { limit, .. } => headers += limit,
            RoostQuery::IndexScan { limit, .. } => candidates += limit,
            RoostQuery::IndexRead { keys: requested } => {
                keys += requested
                    .iter()
                    .filter(|k| k.table != "lody_mc_meta_v1")
                    .count();
            }
            RoostQuery::Turns { turn_ids } => bodies += turn_ids.len(),
            RoostQuery::Events { limit, .. } => {
                assert!(limit <= 64, "lagging tail step exceeded 64 events: {limit}");
                event_pages += 1;
            }
            RoostQuery::Changes => {}
            other => panic!("unexpected query during lagging dense tail seek: {other:?}"),
        }
    }
    let tail_step_writes = writes.swap(0, Ordering::SeqCst);
    assert!(
        event_pages <= 1 && tail_step_writes <= 1,
        "lagging tail step must stay bounded to 1 page/write: events={event_pages}, writes={tail_step_writes}"
    );
    assert!(
        headers <= 513 && candidates == 0 && keys <= 512 + 128 && bodies <= 512 + 64,
        "dense cold page (512 cold + <=64 tail-step events): headers={headers}, candidates={candidates}, keys={keys}, bodies={bodies}"
    );
    let cursor = dense.continuation.expect("must be able to resume");
    let resumed = window
        .next_roost_page(&ws, &sid, true, Some(&cursor), PAGE_LIMIT)
        .await
        .expect("explicit seek past state-only range");
    let newest = resumed.entries.first().expect("recover the edited primary");
    assert_eq!(newest.key, heavy_primary_turn_id);
    assert_eq!(
        newest.entry.as_ref().expect("verified entry")["items"][0]["text"],
        format!("heavy-state-{:04}", HEAVY_STATE_COUNT - 1)
    );

    reads.lock().clear();
    writes.store(0, Ordering::SeqCst);
    let heavy_tail = window
        .next_roost_page(&ws, &sid, true, None, PAGE_LIMIT)
        .await
        .expect("heavy hot tail");
    assert!(heavy_tail.partial && heavy_tail.more);
    assert_eq!(heavy_tail.entries.len(), 1);
    let (headers, candidates, keys, bodies) = measured(true);
    assert!(headers <= 1 && candidates <= 1024 && keys <= 1024);
    assert_eq!(bodies, 2, "only the primary and its newest state");
    let latest = heavy_tail
        .entries
        .first()
        .expect("heavy hot tail must include the latest message");
    assert_eq!(
        latest.entry.as_ref().expect("verified entry")["id"],
        heavy_biz
    );
    assert_eq!(latest.key, heavy_primary_turn_id);
    assert_eq!(
        latest.entry.as_ref().expect("verified entry")["items"][0]["text"],
        format!("heavy-state-{:04}", HEAVY_STATE_COUNT - 1)
    );

    // With one damaged edit the latest *valid* state is still inside
    // the budget. With hundreds more, show a gap and allow paging past it.
    let read_hot = async || {
        window.next_roost_repair(&ws, &sid).await.expect("repair");
        reads.lock().clear();
        writes.store(0, Ordering::SeqCst);
        window
            .next_roost_page(&ws, &sid, true, None, PAGE_LIMIT)
            .await
            .expect("hot tail")
    };
    append_states(HEAVY_STATE_COUNT, HEAVY_STATE_COUNT + 1).await;
    let fallback = read_hot().await;
    assert_eq!(fallback.entries.first(), Some(latest));
    assert!(measured(true).3 <= 512);
    append_states(HEAVY_STATE_COUNT + 1, HEAVY_STATE_COUNT + 512).await;
    let edits = read_hot().await;
    assert!(edits.partial && edits.more && edits.entries.is_empty());
    let (headers, candidates, keys, bodies) = measured(true);
    assert!(headers <= 1 && candidates <= 1024 && keys <= 1024 && bodies == 0);
    let gap = window
        .next_roost_page(
            &ws,
            &sid,
            true,
            Some(&edits.continuation.expect("past edits")),
            PAGE_LIMIT,
        )
        .await
        .expect("isolated unavailable row");
    assert!(gap.partial && gap.more);
    let unavailable = gap.entries.first().expect("keep position");
    assert_eq!(unavailable.key, heavy_primary_turn_id);
    assert!(unavailable.entry.is_none());
    assert!(measured(true).3 <= 512);
    let healthy = window
        .next_roost_page(
            &ws,
            &sid,
            true,
            Some(&gap.continuation.expect("past unavailable row")),
            PAGE_LIMIT,
        )
        .await
        .expect("older healthy page");
    assert_eq!(healthy.entries, inc_edited_tail.entries);
    verify_cost(true, true);

    // A duplicate that fits the budget has one authoritative winner.
    let assistant = |biz: &str, text: &str| {
        json!({
            "id": biz, "role": "assistant", "status":"handled",
            "timestamp": "2026-01-03T00:00:00.000Z",
            "items": [{"type":"text", "text":text}],
        })
    };
    let append_primary = async |biz: &str, seg: &str, text: &str| {
        append_sealed(biz, seg, assistant(biz, text)).await
    };
    let dup_biz = "msg-dup-same-page";
    let dup_old_tid = append_primary(dup_biz, "primary:0", "dup-old").await;
    let dup_new_tid = append_primary(dup_biz, "primary:1", "dup-new").await;
    let dup_page = read_hot().await;
    assert!(dup_page.more);
    assert_eq!(
        dup_page.entries.first().map(|e| e.key.as_str()),
        Some(dup_new_tid.as_str())
    );
    assert_eq!(
        dup_page
            .entries
            .first()
            .expect("winner")
            .entry
            .as_ref()
            .expect("winning dup")["items"][0]["text"],
        "dup-new"
    );
    assert!(dup_page.entries.iter().all(|e| e.key != dup_old_tid));
    assert!(measured(true).3 == 1, "read only the winning primary");

    // A single logical message can have hundreds of validated physical
    // candidates. Plaintext needs only the newest non-hidden body.
    const CONFLICT_COUNT: usize = 300;
    let conflict_biz = "msg-conflict-300";
    for start in (0..CONFLICT_COUNT - 1).step_by(20) {
        let batch = (start..(start + 20).min(CONFLICT_COUNT - 1))
            .flat_map(|n| {
                sealed(
                    conflict_biz,
                    &format!("primary:{n:04}"),
                    assistant(conflict_biz, "conflict"),
                )
            })
            .collect();
        let _keys = append_batch(batch).await;
    }
    let conflict_latest_tid = append_primary(
        conflict_biz,
        &format!("primary:{:04}", CONFLICT_COUNT - 1),
        "conflict-last",
    )
    .await;
    let unique_tid = append_primary("msg-conflict-healthy", "primary", "healthy-unique").await;

    let conflict_page = read_hot().await;
    assert!(conflict_page.partial && conflict_page.more);
    let (_, _, _, conflict_bodies) = measured(true);
    assert!(
        conflict_bodies == 3,
        "expected one body per visible message, read {conflict_bodies} bodies"
    );
    let unique_row = conflict_page
        .entries
        .iter()
        .find(|e| e.key == unique_tid)
        .expect("healthy unique row must stay visible");
    assert_eq!(
        unique_row.entry.as_ref().expect("healthy entry")["items"][0]["text"],
        "healthy-unique"
    );
    let conflict_row = conflict_page
        .entries
        .iter()
        .find(|e| e.key == conflict_latest_tid)
        .expect("newest conflict row");
    assert_eq!(
        conflict_row.entry.as_ref().expect("plaintext winner")["items"][0]["text"],
        "conflict-last"
    );
    let past_conflict = window
        .next_roost_page(&ws, &sid, true, Some(&conflict_latest_tid), PAGE_LIMIT)
        .await
        .expect("page older past conflict");
    assert_eq!(past_conflict.entries, dup_page.entries);
    assert_eq!(measured(true).3, 1);

    // Unconfirmed uploads are locally suppressed even when that key is
    // newer than all the visible candidates. Check both scan directions.
    let hide = |id: &str| loro_repo_client::loro_repo_types::RoostIndexEntry {
        table: "lody_mc_supp_v1".to_string(),
        key_b64: STANDARD.encode(format!("supp:{id}")),
        value_b64: Some(STANDARD.encode(json!({"physical_turn_id":id}).to_string())),
    };
    assert!(
        roost
            .compare_and_write_index(Vec::new(), vec![hide(&conflict_latest_tid)], Vec::new())
            .await
            .expect("suppress latest")
    );
    let visible = read_hot().await;
    assert_eq!(measured(true).3, 3);
    let winner = visible
        .entries
        .iter()
        .find(|e| e.entry.as_ref().is_some_and(|v| v["id"] == conflict_biz))
        .expect("previous unsuppressed winner");
    assert_ne!(winner.key, conflict_latest_tid);
    assert_eq!(
        winner.entry.as_ref().expect("older candidate")["items"][0]["text"],
        "conflict"
    );
    let forward = window
        .next_roost_page(&ws, &sid, false, Some(&dup_new_tid), PAGE_LIMIT)
        .await
        .expect("forward through suppressed duplicate");
    assert_eq!(forward.entries, vec![winner.clone(), unique_row.clone()]);
    assert_eq!(measured(false).3, 2);

    // A valid header can outlive a damaged secondary row. The first
    // screen must stay bounded and read-only; only explicit navigation
    // may rebuild. The suppression of the latest conflict must survive.
    let damaged = loro_repo_client::loro_repo_types::RoostIndexEntry {
        table: "lody_mc_turn_v1".to_string(),
        key_b64: STANDARD.encode(&unique_tid),
        value_b64: Some(STANDARD.encode(b"{")),
    };
    assert!(
        roost
            .compare_and_write_index(Vec::new(), vec![damaged], Vec::new())
            .await
            .expect("damage one index row")
    );
    meta_writes.lock().clear();
    let partial = window
        .next_roost_page(&ws, &sid, true, None, PAGE_LIMIT)
        .await
        .expect("bounded cold fallback");
    assert!(partial.partial);
    assert_eq!(partial.entries.first().expect("neighbor"), unique_row);
    assert_eq!(writes.load(Ordering::SeqCst), 0);
    assert!(
        reads
            .lock()
            .iter()
            .all(|query| !matches!(query, RoostQuery::Events { .. }))
    );
    // A damaged index spans several bounded catch-up requests. Only retry
    // this explicit page while the persisted event cursor advances.
    let mut previous_cursor = 0;
    let mut repaired = None;
    for attempt in 0..8 {
        let result = window
            .next_roost_page(&ws, &sid, false, Some(&dup_new_tid), PAGE_LIMIT)
            .await;
        if let Err(err) = &result {
            assert_eq!(err.kind, lody_ports::PortErrorKind::Unavailable, "{err:?}");
            assert_eq!(err.message, "next_roost_catching_up");
        }
        let cursor = meta_writes
            .lock()
            .last()
            .and_then(|m| m["event_cursor"].as_u64())
            .expect("repair must persist progress");
        assert!(
            cursor > previous_cursor,
            "repair stalled at {cursor} on attempt {attempt}"
        );
        previous_cursor = cursor;
        if let Ok(page) = result {
            repaired = Some(page);
            break;
        }
    }
    let repaired = repaired.expect("recover on explicit page within the client retry budget");
    assert_eq!(repaired, forward);
    assert_eq!(
        meta_writes
            .lock()
            .iter()
            .filter(|m| m["rebuilding"] == true)
            .count(),
        1
    );
    assert_eq!(read_hot().await, visible);
    assert_eq!(measured(true).3, 3);

    // One unresolved group cannot authorize stale text or hide the first
    // healthy message beyond it. Cross the hidden interval using cursors.
    let flood = "many-hidden";
    let before_hidden = append_primary(flood, "primary", "must not guess").await;
    for start in (0..1_100).step_by(20) {
        let batch = (start..start + 20)
            .flat_map(|n| {
                sealed(
                    flood,
                    &format!("primary:{n:04}"),
                    assistant(flood, "hidden"),
                )
            })
            .collect();
        let hidden = append_batch(batch).await;
        assert_eq!(hidden.len(), 20);
        let records = hidden.iter().map(|id| hide(id)).collect();
        assert!(
            roost
                .compare_and_write_index(Vec::new(), records, Vec::new())
                .await
                .expect("suppress batch")
        );
    }
    let after_hidden = append_primary("neighbor", "primary", "still visible").await;
    window
        .next_roost_repair(&ws, &sid)
        .await
        .expect("repair hidden");
    reads.lock().clear();
    writes.store(0, Ordering::SeqCst);
    let uncertain = window
        .next_roost_page(&ws, &sid, false, Some(&unique_tid), PAGE_LIMIT)
        .await
        .expect("unconfirmed candidate");
    assert!(uncertain.partial && uncertain.more);
    assert_eq!(uncertain.entries.len(), 1);
    let barrier = uncertain.entries.first().expect("unavailable position");
    assert_eq!(barrier.key, before_hidden);
    assert!(barrier.entry.is_none());
    let (_, _, keys, bodies) = measured(false);
    assert_eq!(bodies, 0);
    assert!(keys <= 1_024 + 2 * PAGE_LIMIT + 2);
    let mut cursor = uncertain.continuation;
    for _ in 0..3 {
        let next = window
            .next_roost_page(&ws, &sid, false, cursor.as_deref(), PAGE_LIMIT)
            .await
            .expect("cross hidden range");
        let (_, scanned, keys, bodies) = measured(false);
        assert!(scanned <= 1_024 && keys <= 2_060 && bodies <= 1);
        if !next.more {
            assert_eq!(next.entries.len(), 1);
            let row = next.entries.first().expect("last visible");
            assert_eq!(row.key, after_hidden);
            assert_eq!(
                row.entry.as_ref().expect("neighbor")["items"][0]["text"],
                "still visible"
            );
            cursor = None;
            break;
        }
        assert!(next.entries.is_empty());
        assert!(next.continuation.is_some() && next.continuation != cursor);
        cursor = next.continuation;
    }
    assert!(cursor.is_none());

    // Unindexed large conversation: tail read stays cold/read-only, and an immediate
    // non-tail page must catch up > 512 events without any manual next_roost_repair.
    const AUTO_TURNS: usize = 300; // 600 sealed events (> NEXT_CATCH_UP_MAX_EVENTS = 512).
    let sid_auto = SessionId("sess-next-auto-catchup".to_string());
    let doc_auto = format!("session-{}", sid_auto.0);
    ns.meta()
        .batch(
            vec![
                set_doc_meta_field(
                    doc_auto.clone(),
                    "historyBackend",
                    serde_json::from_value(json!("roost")).expect("wire roost"),
                ),
                set_doc_meta_field(
                    doc_auto.clone(),
                    "machineId",
                    serde_json::from_value(json!(machine_id.0)).expect("wire mid"),
                ),
                set_doc_meta_field(
                    doc_auto,
                    "userId",
                    serde_json::from_value(json!("local:owner")).expect("wire uid"),
                ),
            ],
            None,
        )
        .await
        .expect("seed auto-catchup session meta");
    let roost_auto = ns.roost(format!("{}:sh:{}", ws.0, sid_auto.0));
    for start in (0..AUTO_TURNS).step_by(20) {
        let end = (start + 20).min(AUTO_TURNS);
        let batch = (start..end)
            .flat_map(|i| {
                let biz = format!("auto-{i:04}");
                let is_user = i % 2 == 0;
                let mut content = json!({
                    "id": biz,
                    "role": if is_user { "user" } else { "assistant" },
                    "status": "handled",
                    "timestamp": format!("2026-01-04T{:02}:{:02}:00.000Z", (i / 60) % 24, i % 60),
                    "items": [{ "type": "text", "text": format!("auto-turn-{i:04}") }],
                });
                if !is_user {
                    content["userTurnId"] = json!(format!("auto-{:04}", i - 1));
                }
                sealed(&biz, "primary", content)
            })
            .collect();
        roost_auto
            .write_batch(
                batch,
                RoostWriteBatchOpts {
                    owner_b64: owner_b64.clone(),
                    ..RoostWriteBatchOpts::default()
                },
            )
            .await
            .expect("seed auto-catchup turns");
    }

    reads.lock().clear();
    writes.store(0, Ordering::SeqCst);
    let auto_cold = window
        .next_roost_page(&ws, &sid_auto, true, None, PAGE_LIMIT)
        .await
        .expect("auto-catchup cold tail");
    assert!(auto_cold.partial && auto_cold.more);
    assert!(auto_cold.scanned <= MAX_CANDIDATES);
    assert_eq!(auto_cold.entries.len(), PAGE_LIMIT);
    for (i, row) in auto_cold.entries.iter().enumerate() {
        assert_eq!(
            row.entry.as_ref().expect("verified entry")["id"],
            format!("auto-{:04}", AUTO_TURNS - 1 - i)
        );
    }
    verify_cost(false, true);

    reads.lock().clear();
    writes.store(0, Ordering::SeqCst);
    meta_writes.lock().clear();
    *index_stats.lock() = (0, 0);
    let auto_older = window
        .next_roost_page(
            &ws,
            &sid_auto,
            true,
            auto_cold.continuation.as_deref(),
            PAGE_LIMIT,
        )
        .await
        .expect("immediate non-tail page without manual repair");
    let auto_events_after: Vec<u64> = reads
        .lock()
        .drain(..)
        .filter_map(|query| match query {
            RoostQuery::Events { after, .. } => {
                Some(after.parse::<u64>().expect("numeric event cursor"))
            }
            _ => None,
        })
        .collect();
    let auto_meta: Vec<Value> = meta_writes.lock().drain(..).collect();
    assert!(!auto_events_after.is_empty(), "expected event catch-up");
    assert!(writes.swap(0, Ordering::SeqCst) >= 1 && !auto_meta.is_empty());
    assert_eq!(index_stats.lock().0, 0, "unexpected index delete/reset");
    let mut auto_cursor = 0u64;
    let mut auto_gen = 0u64;
    for m in &auto_meta {
        assert_eq!(m["rebuilding"].as_bool(), Some(false));
        let generation = m["generation"].as_u64().expect("meta generation");
        let cur = m["event_cursor"].as_u64().expect("meta event_cursor");
        assert!(
            generation != 0 && cur > auto_cursor,
            "stalled or reset: {m}"
        );
        if auto_gen == 0 {
            auto_gen = generation;
        } else {
            assert_eq!(generation, auto_gen);
        }
        auto_cursor = cur;
    }
    assert!(!auto_older.partial && auto_older.more && auto_older.revision == auto_cursor);
    assert_eq!(auto_older.entries.len(), PAGE_LIMIT);
    for (i, row) in auto_older.entries.iter().enumerate() {
        assert_eq!(
            row.entry.as_ref().expect("verified entry")["id"],
            format!("auto-{:04}", AUTO_TURNS - PAGE_LIMIT - 1 - i)
        );
    }
    let auto_anchor = auto_older.entries.first().expect("older head");
    assert_ne!(
        auto_anchor.key,
        auto_cold.entries.last().expect("cold tail last").key
    );

    let mut auto_newer = window
        .next_roost_page(&ws, &sid_auto, false, Some(&auto_anchor.key), PAGE_LIMIT)
        .await
        .expect("auto-catchup forward page");
    auto_newer.entries.reverse();
    assert_eq!(auto_newer.entries, auto_cold.entries);
    assert!(!auto_newer.more && !auto_newer.partial);
    verify_cost(true, false);

    let auto_past_head = window
        .next_roost_page(
            &ws,
            &sid_auto,
            false,
            auto_cold.entries.first().map(|e| e.key.as_str()),
            PAGE_LIMIT,
        )
        .await
        .expect("auto-catchup EOF past head");
    assert!(auto_past_head.entries.is_empty() && !auto_past_head.more && !auto_past_head.partial);
    let (headers, candidates, _, bodies) = measured(false);
    assert!(headers <= 1 && (1..=MAX_CANDIDATES).contains(&candidates) && bodies == 0);

    let auto_hot = window
        .next_roost_page(&ws, &sid_auto, true, None, PAGE_LIMIT)
        .await
        .expect("auto-catchup hot tail");
    assert!(
        !auto_hot.partial
            && auto_hot.more
            && auto_hot.revision == auto_cursor
            && auto_hot.entries == auto_cold.entries
    );
    verify_cost(true, true);

    drop(window);
    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
    drop(state);
    stream_task.abort();
    drop(hub);
}
