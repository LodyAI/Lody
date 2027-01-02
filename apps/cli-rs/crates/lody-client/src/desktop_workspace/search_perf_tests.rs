#[cfg(test)]
mod suite {
    use super::super::super::access::{
        SessionAccess, scan_all_meta_sessions_and_machines_for_bench,
    };
    use super::super::super::roost_search_index::{
        self, RoostSearchOrder, SearchableEntry, fold_for_search,
    };
    use super::super::*;
    use crate::desktop_workspace::test_support::{TestAccess, TestHarness};
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, FlockPageCursor, FlockReadBudget, FlockReadPage,
        FlockReadSelector, FlockStateEntry, RoomKey, RpcResult, ServerMessage, TxId, WireValue,
        decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _, duplex};

    fn make_meta_entries(session_count: usize, roost_count: usize) -> Vec<FlockStateEntry> {
        let mut entries = Vec::with_capacity(session_count * 4 + 2);
        let to_wire = |v: Value| -> WireValue { serde_json::from_value(v).expect("wire") };
        entries.push(FlockStateEntry {
            key: vec![to_wire(json!("e")), to_wire(json!("machine-m1"))],
            value: to_wire(json!(true)),
            deleted: false,
        });
        entries.push(FlockStateEntry {
            key: vec![
                to_wire(json!("m")),
                to_wire(json!("machine-m1")),
                to_wire(json!("ownerUserId")),
            ],
            value: to_wire(json!("user-1")),
            deleted: false,
        });
        for idx in 0..session_count {
            let sid = format!("session-s-{idx:05}");
            let is_roost = idx < roost_count;
            entries.push(FlockStateEntry {
                key: vec![to_wire(json!("e")), to_wire(json!(sid))],
                value: to_wire(json!(true)),
                deleted: false,
            });
            let mut meta = json!({
                "title": format!("Session {idx:05}"),
                "machineId": "m1",
                "userId": "user-1",
                "updatedAt": 1_760_000_000_000u64 + idx as u64,
            });
            if is_roost && let Some(obj) = meta.as_object_mut() {
                obj.insert("historyBackend".to_owned(), json!("roost"));
            }
            entries.push(FlockStateEntry {
                key: vec![to_wire(json!("m")), to_wire(json!(sid))],
                value: to_wire(meta),
                deleted: false,
            });
        }
        entries
    }

    async fn spawn_meta_bench_server(
        rows: Arc<Vec<FlockStateEntry>>,
        room_tx: Arc<std::sync::atomic::AtomicU64>,
        scan_pages: Arc<std::sync::atomic::AtomicUsize>,
    ) -> (Arc<RepoClient>, tokio::task::JoinHandle<()>) {
        let (client_io, server_io) = duplex(1024 * 1024);
        let task = tokio::spawn(async move {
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
                let tx = TxId(room_tx.load(std::sync::atomic::Ordering::Acquire));
                let data = match env.request {
                    ClientRequest::FlockScanPage { budget, cursor, .. } => {
                        scan_pages.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                        let start = cursor
                            .and_then(|c| c.after_b64.parse::<usize>().ok())
                            .unwrap_or(0);
                        let take = budget.max_rows.clamp(1, 1000);
                        let end = (start + take).min(rows.len());
                        let eof = end >= rows.len();
                        let next_cursor = (!eof).then(|| FlockPageCursor {
                            room_tx_id: tx,
                            after_b64: end.to_string(),
                        });
                        RpcResult::FlockPage {
                            tx_id: tx,
                            room_tx_id: tx,
                            page: FlockReadPage {
                                entries: rows[start..end].to_vec(),
                                cursor: next_cursor,
                                eof,
                                examined_rows: end - start,
                                examined_bytes: 0,
                            },
                        }
                    }
                    ClientRequest::FlockReadMany { selectors, .. } => RpcResult::FlockReadMany {
                        tx_id: tx,
                        room_tx_id: tx,
                        results: vec![Vec::new(); selectors.len()],
                        read_set: tx.0.to_string(),
                    },
                    _ => RpcResult::Ack {
                        tx_id: tx,
                        room_tx_id: tx,
                        receiving_held: false,
                    },
                };
                let wire = ServerMessage::Ok {
                    req_id: env.req_id,
                    data,
                };
                if let Ok(frame) = encode_length_prefixed(&wire) {
                    drop(writer.write_all(&frame).await);
                }
            }
        });
        let client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        (client, task)
    }

    #[tokio::test]
    #[ignore = "manual global search 7k per-phase benchmark"]
    #[expect(
        clippy::disallowed_methods,
        reason = "manual benchmark measures per-phase wall-clock latency"
    )]
    async fn bench_global_search_7k_phases() {
        let total_sessions = 7_000usize;
        let indexed_sessions = 280usize;
        let ws = WorkspaceId("ws-bench-7k".to_owned());
        let rows = Arc::new(make_meta_entries(total_sessions, total_sessions));
        let room_tx = Arc::new(std::sync::atomic::AtomicU64::new(1));
        let scan_pages = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (repo, srv) = spawn_meta_bench_server(rows, room_tx, Arc::clone(&scan_pages)).await;

        let t0 = std::time::Instant::now();
        let scan = scan_all_meta_sessions_and_machines_for_bench(&repo, &ws)
            .await
            .expect("scan 7k meta");
        let meta_scan_ms = t0.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(scan.len(), total_sessions);

        let t_probe = std::time::Instant::now();
        let probe_res = repo
            .raw_call(ClientRequest::FlockReadMany {
                namespace: ws.0.clone(),
                room: RoomKey::meta(),
                selectors: vec![FlockReadSelector::Key {
                    key: vec![serde_json::from_value(json!("__tx_probe__")).expect("wire")],
                }],
                budget: FlockReadBudget {
                    max_rows: 1,
                    max_bytes: 1024,
                },
            })
            .await
            .expect("probe");
        let meta_probe_ms = t_probe.elapsed().as_secs_f64() * 1000.0;
        assert!(matches!(probe_res, RpcResult::FlockReadMany { .. }));

        // Seed 280 Roost sessions (10 messages each = 2,800 rows) in real SQLite FTS5.
        let dir = std::env::temp_dir().join(format!(
            "lody-global-search-bench-{}",
            crate::util::random_uuid_v4().expect("uuid")
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let mut allowed = HashSet::with_capacity(total_sessions);
        for s in 0..total_sessions {
            allowed.insert(format!("s-{s:05}"));
        }
        let now_ms = 1_760_000_010_000u64;
        for s in 0..indexed_sessions {
            let sid = format!("s-{s:05}");
            let mut entries = Vec::with_capacity(10);
            for m in 0..10usize {
                let text =
                    format!("Session {s:05} msg {m}: searching globalneedle architecture term");
                entries.push(SearchableEntry {
                    message_id: format!("m-{s:05}-{m}"),
                    source: if m % 2 == 0 { "user" } else { "assistant" },
                    time_ms: now_ms - (s as u64) * 1_000 + (m as u64),
                    raw_text: text.clone(),
                    folded_text: fold_for_search(&text),
                });
            }
            roost_search_index::seed_session_for_bench(
                &dir,
                &ws.0,
                &sid,
                10,
                now_ms - (s as u64) * 1_000,
                now_ms,
                &entries,
            )
            .expect("seed bench session");
        }

        // Measure Roost FTS5 query (steady-state, 5 runs).
        let mut roost_query_runs_ms = Vec::with_capacity(5);
        let mut last_groups = Vec::new();
        for _ in 0..5 {
            let t1 = std::time::Instant::now();
            let (groups, cancelled) = roost_search_index::query_roost_search(
                &dir,
                &ws.0,
                &allowed,
                "globalneedle",
                RoostSearchOrder::Recent,
                2,
                160,
                now_ms,
                None,
            )
            .await
            .expect("query roost 7k");
            roost_query_runs_ms.push(t1.elapsed().as_secs_f64() * 1000.0);
            assert!(!cancelled);
            assert_eq!(groups.len(), indexed_sessions);
            last_groups = groups;
        }
        let groups = last_groups;
        let roost_query_ms =
            roost_query_runs_ms.iter().sum::<f64>() / roost_query_runs_ms.len() as f64;

        // Measure legacy room list format + sort (7,000 sessions, 5 runs) vs cached Arc clone.
        let mut legacy_runs_ms = Vec::with_capacity(5);
        let mut legacy_rooms_cached = Vec::new();
        for _ in 0..5 {
            let t2 = std::time::Instant::now();
            let mut legacy_rooms: Vec<String> = allowed
                .iter()
                .map(|sid| format!("{SESSION_DOC_PREFIX}{sid}"))
                .collect();
            legacy_rooms.sort();
            legacy_rooms_cached = legacy_rooms;
            legacy_runs_ms.push(t2.elapsed().as_secs_f64() * 1000.0);
        }
        assert_eq!(legacy_rooms_cached.len(), total_sessions);
        let legacy_rooms_ms = legacy_runs_ms.iter().sum::<f64>() / legacy_runs_ms.len() as f64;
        let legacy_arc = Arc::new(legacy_rooms_cached);
        let t2c = std::time::Instant::now();
        for _ in 0..5 {
            let cloned = (*legacy_arc).clone();
            assert_eq!(cloned.len(), total_sessions);
        }
        let legacy_rooms_cached_clone_ms = (t2c.elapsed().as_secs_f64() * 1000.0) / 5.0;

        // Verify searchable-sessions cache hit skips FlockScanPage completely.
        let cache_mode = super::super::super::search_cache::SearchModeKey::LocalOnly;
        let cache_ep = super::super::super::search_cache::current_epoch(&dir, &ws.0);
        let split_for_cache = super::super::super::access::SplitSearchSessions {
            legacy: allowed.clone(),
            roost: allowed.clone(),
            roost_times: HashMap::new(),
        };
        assert!(super::super::super::search_cache::store_if_current(
            &dir,
            &ws.0,
            super::super::super::search_cache::CacheStamp {
                expected_epoch: cache_ep,
                mode_key: cache_mode.clone(),
                access_gen: 1,
                meta_room_tx_id: 1,
                now_ms,
            },
            super::super::super::search_cache::build_cached_sessions(split_for_cache),
        ));
        let pages_before_hit = scan_pages.load(std::sync::atomic::Ordering::Acquire);
        let t_hit = std::time::Instant::now();
        let probe_tx = match repo
            .raw_call(ClientRequest::FlockReadMany {
                namespace: ws.0.clone(),
                room: RoomKey::meta(),
                selectors: vec![FlockReadSelector::Key {
                    key: vec![serde_json::from_value(json!("__tx_probe__")).expect("wire")],
                }],
                budget: FlockReadBudget {
                    max_rows: 1,
                    max_bytes: 1024,
                },
            })
            .await
            .expect("probe hit")
        {
            RpcResult::FlockReadMany { room_tx_id, .. } => room_tx_id.0,
            other => panic!("unexpected {other:?}"),
        };
        let cached_hit = super::super::super::search_cache::lookup(
            &dir,
            &ws.0,
            &cache_mode,
            1,
            probe_tx,
            now_ms + 10,
        );
        let cached_discovery_ms = t_hit.elapsed().as_secs_f64() * 1000.0;
        assert!(cached_hit.is_some());
        assert_eq!(
            scan_pages.load(std::sync::atomic::Ordering::Acquire),
            pages_before_hit,
            "cache hit must not trigger FlockScanPage"
        );

        // Measure 100 sequential vs 16-way concurrent authorize_session calls.
        let harness = TestHarness::new().await;
        let access = Arc::new(TestAccess::allowing("user-1", allowed.clone(), true));
        let window = harness.window_with_access(Arc::clone(&access));
        let t3 = std::time::Instant::now();
        for g in groups.iter().take(100) {
            let doc_id = format!("{SESSION_DOC_PREFIX}{}", g.session_id);
            window
                .authorize_session(
                    &WorkspaceId(harness.ws_id().to_owned()),
                    &doc_id,
                    SessionAccess::Read,
                )
                .await
                .expect("auth");
        }
        let auth_seq_100_ms = t3.elapsed().as_secs_f64() * 1000.0;

        let candidates: Vec<WireGroup> = groups
            .iter()
            .take(100)
            .cloned()
            .map(project_roost_group)
            .collect();
        let t4 = std::time::Instant::now();
        let verified = filter_authorized_groups(
            &window,
            &WorkspaceId(harness.ws_id().to_owned()),
            candidates,
        )
        .await;
        let auth_conc16_100_ms = t4.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(verified.len(), 100);

        eprintln!(
            "[GLOBAL_SEARCH_7K_AFTER] meta_scan_ms={meta_scan_ms:.2} scan_pages={} meta_probe_ms={meta_probe_ms:.3} cached_discovery_ms={cached_discovery_ms:.3} roost_query_avg_ms={roost_query_ms:.2} roost_runs={roost_query_runs_ms:?} legacy_rooms_rebuild_ms={legacy_rooms_ms:.2} legacy_rooms_cached_clone_ms={legacy_rooms_cached_clone_ms:.2} auth_seq_100_ms={auth_seq_100_ms:.2} auth_conc16_100_ms={auth_conc16_100_ms:.2}",
            scan_pages.load(std::sync::atomic::Ordering::Acquire)
        );

        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
    }
}
