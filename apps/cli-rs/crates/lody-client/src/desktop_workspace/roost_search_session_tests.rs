#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod suite {
    use super::super::supplemental::*;
    use super::super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lody-roost-search-test-{name}-{}",
            crate::util::random_uuid_v4().expect("uuid")
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        dir
    }

    #[test]
    fn query_session_sync_returns_chronological_matches_and_indexing_state() {
        let dir = temp_dir("session-search");
        let ws = "ws-session-search";
        let state = workspace_state(&dir, ws);

        // Unindexed workspace returns Indexing rather than empty Ready ("No results").
        let before = session::query_session_sync(&state, &dir, ws, "s-1", "needle", 100, None)
            .expect("query before index");
        assert_eq!(before.state, RoostSessionSearchState::Indexing);
        assert!(before.matches.is_empty());

        let entries_s1 = vec![
            SearchableEntry {
                message_id: "m-early".to_owned(),
                source: "user",
                time_ms: 1_000,
                raw_text: "Early Needle 中文定位".to_owned(),
                folded_text: fold_for_search("Early Needle 中文定位"),
            },
            SearchableEntry {
                message_id: "m-mid".to_owned(),
                source: "assistant",
                time_ms: 2_000,
                raw_text: "Middle needle here".to_owned(),
                folded_text: fold_for_search("Middle needle here"),
            },
            SearchableEntry {
                message_id: "m-late".to_owned(),
                source: "user",
                time_ms: 3_000,
                raw_text: "Late NEEDLE plus 短词".to_owned(),
                folded_text: fold_for_search("Late NEEDLE plus 短词"),
            },
        ];
        sqlite_impl::replace_session_guarded(
            &state,
            &dir,
            ws,
            "s-1",
            3,
            3_000,
            4_000,
            &entries_s1,
            &[],
            0,
            1,
        )
        .expect("index s-1");

        let entries_s2 = vec![SearchableEntry {
            message_id: "m-other".to_owned(),
            source: "user",
            time_ms: 1_500,
            raw_text: "Other session needle".to_owned(),
            folded_text: fold_for_search("Other session needle"),
        }];
        sqlite_impl::replace_session_guarded(
            &state,
            &dir,
            ws,
            "s-2",
            1,
            1_500,
            4_000,
            &entries_s2,
            &[],
            0,
            1,
        )
        .expect("index s-2");

        // Unindexed sibling session still reports Indexing.
        let unindexed = session::query_session_sync(&state, &dir, ws, "s-3", "needle", 100, None)
            .expect("query unindexed session");
        assert_eq!(unindexed.state, RoostSessionSearchState::Indexing);

        // Matches are chronological (oldest -> newest) and strictly scoped to s-1.
        let res = session::query_session_sync(&state, &dir, ws, "s-1", "needle", 100, None)
            .expect("query s-1");
        assert_eq!(res.state, RoostSessionSearchState::Ready);
        assert!(!res.truncated);
        assert_eq!(
            res.matches
                .iter()
                .map(|h| h.message_id.as_str())
                .collect::<Vec<_>>(),
            vec!["m-early", "m-mid", "m-late"]
        );

        // Chinese 4-char (FTS5 trigram) and 2-char (instr) substring matches work.
        let cjk = session::query_session_sync(&state, &dir, ws, "s-1", "中文定位", 100, None)
            .expect("cjk query");
        assert_eq!(cjk.matches.len(), 1);
        assert_eq!(cjk.matches[0].message_id, "m-early");

        let short_cjk = session::query_session_sync(&state, &dir, ws, "s-1", "短词", 100, None)
            .expect("short cjk query");
        assert_eq!(short_cjk.matches.len(), 1);
        assert_eq!(short_cjk.matches[0].message_id, "m-late");

        // Truncation cap is enforced accurately.
        let capped = session::query_session_sync(&state, &dir, ws, "s-1", "needle", 2, None)
            .expect("capped query");
        assert!(capped.truncated);
        assert_eq!(
            capped
                .matches
                .iter()
                .map(|h| h.message_id.as_str())
                .collect::<Vec<_>>(),
            vec!["m-early", "m-mid"]
        );

        // Ensure SQLite drives the join from FTS5 rather than scanning roost_fts per row.
        let conn = rusqlite::Connection::open_with_flags(
            db_path(&dir, ws),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .expect("open ro");
        let (sql, bind_values) =
            session::build_session_query_sql(&["\"needle\"".to_owned()], &[], "s-1", 100);
        let plan: Vec<String> = conn
            .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
            .expect("prepare explain")
            .query_map(rusqlite::params_from_iter(bind_values), |row| row.get(3))
            .expect("query explain")
            .collect::<Result<Vec<_>, _>>()
            .expect("collect explain");
        assert!(
            plan.first().is_some_and(|step| step.contains("roost_fts")),
            "expected roost_fts as outer loop, got plan: {plan:?}"
        );
        assert!(
            plan.iter().all(|step| !step.contains("0:=M")),
            "unexpected per-row FTS5 virtual table lookup in plan: {plan:?}"
        );

        drop(std::fs::remove_dir_all(&dir));
    }

    #[test]
    fn query_session_sync_detects_stale_cursor_and_merges_supplemental_thought_and_bot_message() {
        let dir = temp_dir("session-stale-supp");
        let ws = "ws-plain-stale";
        let state = workspace_state(&dir, ws);
        let entries_s1 = vec![SearchableEntry {
            message_id: "m-1".to_owned(),
            source: "user",
            time_ms: 1_000,
            raw_text: "hello needle".to_owned(),
            folded_text: fold_for_search("hello needle"),
        }];
        sqlite_impl::replace_session_guarded(
            &state,
            &dir,
            ws,
            "s-1",
            3,
            1_000,
            2_000,
            &entries_s1,
            &[],
            0,
            1,
        )
        .expect("index s-1 at cursor 3");

        // Stale cursor (room at 7 > indexed 3): returns existing hits with Stale state.
        let stale = session::query_session_sync(&state, &dir, ws, "s-1", "needle", 100, Some(7))
            .expect("query stale");
        assert_eq!(stale.state, RoostSessionSearchState::Stale);
        assert_eq!(
            stale
                .matches
                .iter()
                .map(|h| h.message_id.as_str())
                .collect::<Vec<_>>(),
            vec!["m-1"]
        );

        // Spec C1 on-disk extraction still excludes thought & bot_message.
        let assistant_entry = json!({
            "id": "m-thought",
            "role": "assistant",
            "timestamp": "2026-12-01T00:02:00Z",
            "items": [
                { "type": "thought", "text": "hidden reasoning NEEDLE" },
                { "type": "bot_message", "body": "bot digest ANCHOR" }
            ]
        });
        assert!(extract_searchable_entries(&assistant_entry).is_empty());

        // Ephemeral supplemental cache extracts both thought and bot_message.
        let supp_entries = extract_supplemental_entries(&assistant_entry);
        assert_eq!(supp_entries.len(), 1);
        assert!(
            supp_entries[0]
                .folded_text
                .contains("hidden reasoning needle")
        );
        assert!(supp_entries[0].folded_text.contains("bot digest anchor"));

        // Without supplemental cache populated for cursor 3, state is Stale.
        let missing_supp =
            session::query_session_sync(&state, &dir, ws, "s-1", "needle", 100, Some(3))
                .expect("query missing supp");
        assert_eq!(missing_supp.state, RoostSessionSearchState::Stale);

        // With supplemental cache at cursor 3, state is Ready and merges hits chronologically.
        *state.supplemental_cache.lock() = Some(SessionSupplementalCache::from_entries(
            "s-1".to_owned(),
            3,
            supp_entries,
            &[],
            false,
        ));
        let merged = session::query_session_sync(&state, &dir, ws, "s-1", "needle", 100, Some(3))
            .expect("query merged");
        assert_eq!(merged.state, RoostSessionSearchState::Ready);
        assert_eq!(merged.indexed_cursor, Some(3));
        assert_eq!(merged.supplemental_cursor, Some(3));
        assert_eq!(
            merged
                .matches
                .iter()
                .map(|h| h.message_id.as_str())
                .collect::<Vec<_>>(),
            vec!["m-1", "m-thought"]
        );
        let bot_only = session::query_session_sync(&state, &dir, ws, "s-1", "anchor", 100, Some(3))
            .expect("query bot_message");
        assert_eq!(bot_only.state, RoostSessionSearchState::Ready);
        assert_eq!(
            bot_only
                .matches
                .iter()
                .map(|h| h.message_id.as_str())
                .collect::<Vec<_>>(),
            vec!["m-thought"]
        );

        // Global search (query_sync) stays strictly Spec C1 and never returns thought/bot_message.
        let allowed = HashSet::from(["s-1".to_owned()]);
        let (global_groups, _) = sqlite_impl::query_sync(
            &state,
            &dir,
            ws,
            &allowed,
            "anchor",
            RoostSearchOrder::Recent,
            2,
            160,
            2_000,
            None,
        )
        .expect("global query");
        assert!(global_groups.is_empty());

        // Dropping/stopping clears ephemeral supplemental cache.
        stop_workspace_worker(&dir, ws);
        assert!(state.supplemental_cache.lock().is_none());

        drop(std::fs::remove_dir_all(&dir));
    }

    #[tokio::test]
    async fn read_session_event_cursor_distinguishes_missing_room_from_read_error() {
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, RepoError, RpcResult, ServerMessage, decode_json_body,
            encode_length_prefixed,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _, duplex};

        let mode = Arc::new(Mutex::new("missing"));
        let srv_mode = Arc::clone(&mode);
        let (client_io, server_io) = duplex(64 * 1024);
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
                let wire = match env.request {
                    ClientRequest::RoostRead { room, .. } => match *srv_mode.lock() {
                        "missing" => ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::RoomNotFound(room),
                        },
                        _ => ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Storage("injected cursor read failure".to_owned()),
                        },
                    },
                    _ => ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Ack {
                            tx_id: loro_repo_client::loro_repo_types::TxId(1),
                            room_tx_id: loro_repo_client::loro_repo_types::TxId(1),
                            receiving_held: false,
                        },
                    },
                };
                if let Ok(frame) = encode_length_prefixed(&wire) {
                    drop(writer.write_all(&frame).await);
                }
            }
        });

        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let ws = WorkspaceId("ws-cursor-err".to_owned());

        // Missing room is explicitly Ok(None).
        assert_eq!(
            read_session_event_cursor(&repo_client, &ws, "s-missing")
                .await
                .expect("missing room returns Ok(None)"),
            None
        );

        // Storage/network read failure must NOT be swallowed as Ok(None).
        *mode.lock() = "error";
        assert!(
            read_session_event_cursor(&repo_client, &ws, "s-err")
                .await
                .is_err(),
            "cursor read failure must return Err"
        );

        // SQLite cursor read propagates real DB corruption/schema error instead of Ok(None).
        let dir = temp_dir("cursor-sync-err");
        let db_file = db_path(&dir, &ws.0);
        std::fs::create_dir_all(db_file.parent().expect("parent")).expect("mkdir");
        let conn = rusqlite::Connection::open(&db_file).expect("create db");
        conn.execute_batch("CREATE TABLE unrelated(x INTEGER);")
            .expect("bad schema");
        drop(conn);
        let state = workspace_state(&dir, &ws.0);
        assert!(
            session::read_session_event_cursor_sync(&state, &dir, &ws.0, "s-1").is_err(),
            "SQLite schema error must return Err instead of Ok(None)"
        );

        srv_task.abort();
        drop(std::fs::remove_dir_all(&dir));
    }

    #[tokio::test]
    async fn single_session_inflight_guard_clears_on_abort_and_supplemental_cache_fences_delete_and_epoch()
     {
        let dir = temp_dir("supp-fence");
        let ws = "ws-supp-fence";
        let state = workspace_state(&dir, ws);
        std::fs::create_dir_all(&dir).expect("mkdir");

        // 1. SingleSessionInflightGuard removes session id even when task is aborted.
        let sid = "s-abort".to_owned();
        assert!(state.single_session_inflight.lock().insert(sid.clone()));
        let guard = SingleSessionInflightGuard {
            state: Arc::clone(&state),
            session_id: sid.clone(),
        };
        let (started_tx, started_rx) = tokio::sync::oneshot::channel::<()>();
        let handle = tokio::spawn(async move {
            let _guard = guard;
            started_tx.send(()).expect("signal started");
            std::future::pending::<()>().await;
        });
        started_rx.await.expect("task started");
        handle.abort();
        assert!(handle.await.expect_err("task aborted").is_cancelled());
        assert!(
            !state.single_session_inflight.lock().contains(&sid),
            "aborting task must release single_session_inflight via Drop"
        );

        // 2. Late supplemental cache write after delete_roost_search_session must be rejected.
        let make_cache = |session_id: &str, cursor: u64, text: &str| {
            SessionSupplementalCache::from_entries(
                session_id.to_owned(),
                cursor,
                vec![SupplementalEntry {
                    message_id: "m-1".to_owned(),
                    time_ms: 1_000,
                    folded_text: fold_for_search(text),
                }],
                &[],
                false,
            )
        };
        let expected_epoch = state.current_epoch();
        let start_gen = state.capture_session_gen();
        delete_roost_search_session(&dir, ws, "s-del").expect("delete session");
        assert!(
            !state.store_supplemental_cache_guarded(
                &dir,
                ws,
                expected_epoch,
                start_gen,
                make_cache("s-del", 5, "should not resurrect"),
            ),
            "late cache write for deleted session must be rejected"
        );
        assert!(state.supplemental_cache.lock().is_none());

        // 3. Delta update for deleted session must also be rejected.
        assert!(
            !state.apply_supplemental_update_guarded(
                &dir,
                ws,
                "s-del",
                expected_epoch,
                start_gen,
                IncrementalSuppUpdate::Delta {
                    prev_cursor: 5,
                    new_cursor: 6,
                    remove_message_ids: Vec::new(),
                    remove_turn_ids: Vec::new(),
                    entries: vec![SupplementalEntry {
                        message_id: "m-2".to_owned(),
                        time_ms: 2_000,
                        folded_text: "ghost".to_owned(),
                    }],
                    links: Vec::new(),
                },
            ),
            "late delta for deleted session must be rejected"
        );

        // 4. Write with current epoch & generation succeeds; after stop_workspace_worker fails.
        let fresh_gen = state.capture_session_gen();
        assert!(state.store_supplemental_cache_guarded(
            &dir,
            ws,
            expected_epoch,
            fresh_gen,
            make_cache("s-live", 2, "live thought"),
        ));
        assert!(state.supplemental_cache.lock().is_some());

        stop_workspace_worker(&dir, ws);
        assert!(state.supplemental_cache.lock().is_none());
        assert!(
            !state.store_supplemental_cache_guarded(
                &dir,
                ws,
                expected_epoch,
                fresh_gen,
                make_cache("s-live", 3, "stale epoch thought"),
            ),
            "late cache write after epoch bump must be rejected"
        );
        assert!(state.supplemental_cache.lock().is_none());

        drop(std::fs::remove_dir_all(&dir));
    }

    #[tokio::test]
    async fn streaming_supplemental_cache_updates_incrementally_without_rereading_full_history() {
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, RpcResult, ServerMessage, TxId, decode_json_body,
            encode_length_prefixed,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _, duplex};

        struct StreamFake {
            turns: Vec<(String, Value)>,
            headers_calls: usize,
            turns_requested: usize,
        }

        let make_thought_turn = |tid: &str, mid: &str, thought: &str, ts: &str| {
            (
                tid.to_owned(),
                json!({
                    "id": mid,
                    "role": "assistant",
                    "timestamp": ts,
                    "items": [
                        { "type": "text", "text": "visible reply body" },
                        { "type": "thought", "text": thought }
                    ]
                }),
            )
        };

        let mut initial_turns = Vec::new();
        for idx in 0..150usize {
            let tid = format!("{:032x}", idx + 1);
            let mid = format!("m-{idx:04}");
            let thought = if idx == 0 {
                "early anchor thought"
            } else {
                "filler reasoning"
            };
            let ts = format!("2026-12-01T00:{:02}:{:02}Z", idx / 60, idx % 60);
            initial_turns.push(make_thought_turn(&tid, &mid, thought, &ts));
        }

        let fake = Arc::new(Mutex::new(StreamFake {
            turns: initial_turns,
            headers_calls: 0,
            turns_requested: 0,
        }));
        let srv_state = Arc::clone(&fake);
        let (client_io, server_io) = duplex(1024 * 1024);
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
                    ClientRequest::RoostRead { query, .. } => {
                        let mut st = srv_state.lock();
                        match query {
                            RoostQuery::Changes => Ok(RpcResult::DocSnapshot {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                value: serde_json::from_value(json!({
                                    "data": { "cursor": st.turns.len().to_string() }
                                }))
                                .expect("changes"),
                            }),
                            RoostQuery::Headers { before, limit, .. } => {
                                st.headers_calls += 1;
                                let mut ordered: Vec<&str> =
                                    st.turns.iter().rev().map(|(tid, _)| tid.as_str()).collect();
                                ordered.dedup();
                                let start = before
                                    .as_deref()
                                    .and_then(|b| ordered.iter().position(|tid| *tid == b))
                                    .map_or(0, |idx| idx + 1);
                                let page: Vec<Value> = ordered
                                    .iter()
                                    .skip(start)
                                    .take(limit)
                                    .map(|tid| json!({ "header": { "turn_id": tid } }))
                                    .collect();
                                let has_more = start + page.len() < ordered.len();
                                Ok(RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({
                                        "data": { "headers": page, "has_more": has_more }
                                    }))
                                    .expect("headers"),
                                })
                            }
                            RoostQuery::Events { after, limit } => {
                                let start = after.parse::<usize>().unwrap_or(0);
                                let slice: Vec<Value> = st
                                    .turns
                                    .iter()
                                    .enumerate()
                                    .skip(start)
                                    .take(limit)
                                    .map(|(idx, (tid, _))| {
                                        json!({
                                            "cursor": (idx + 1).to_string(),
                                            "change": { "kind": "changed", "turn_id": tid }
                                        })
                                    })
                                    .collect();
                                let next = start + slice.len();
                                let has_more = next < st.turns.len();
                                Ok(RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({
                                        "data": {
                                            "events": slice,
                                            "next_cursor": next.to_string(),
                                            "has_more": has_more
                                        }
                                    }))
                                    .expect("events"),
                                })
                            }
                            RoostQuery::Turns { turn_ids } => {
                                st.turns_requested += turn_ids.len();
                                let mut seen = HashSet::new();
                                let rows: Vec<Value> = st
                                    .turns
                                    .iter()
                                    .rev()
                                    .filter(|(tid, _)| {
                                        turn_ids.contains(tid) && seen.insert(tid.clone())
                                    })
                                    .map(|(tid, content)| {
                                        json!({
                                            "status": "found",
                                            "turn": {
                                                "turn_id": tid,
                                                "owner": "aa".repeat(16),
                                                "parents": [],
                                                "next_seq": 1,
                                                "sealed": false,
                                                "body_verified": false,
                                                "hash_verified": false,
                                                "content": content,
                                            }
                                        })
                                    })
                                    .collect();
                                Ok(RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({
                                        "data": { "turns": rows }
                                    }))
                                    .expect("turns"),
                                })
                            }
                            RoostQuery::IndexRead { keys } => {
                                let values_b64: Vec<Option<String>> =
                                    keys.iter().map(|_| None).collect();
                                Ok(RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({
                                        "data": { "values_b64": values_b64 }
                                    }))
                                    .expect("index_read"),
                                })
                            }
                            _ => Ok(RpcResult::Ack {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                receiving_held: false,
                            }),
                        }
                    }
                    _ => Ok(RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        receiving_held: false,
                    }),
                };
                let wire = match msg {
                    Ok(data) => ServerMessage::Ok {
                        req_id: env.req_id,
                        data,
                    },
                    Err(error) => ServerMessage::Err {
                        req_id: env.req_id,
                        error,
                    },
                };
                if let Ok(frame) = encode_length_prefixed(&wire) {
                    drop(writer.write_all(&frame).await);
                }
            }
        });

        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let dir = temp_dir("stream-supp-inc");
        let ws = WorkspaceId("ws-stream-inc".to_owned());
        let sid = "s-stream";
        let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
        let state = workspace_state(&dir, &ws.0);
        let epoch = state.current_epoch();
        let start_gen = state.capture_session_gen();

        // Initial sync populates SQLite and supplemental cache at cursor 150.
        let mut init_supp = None;
        assert!(matches!(
            sync_one_session_strict_with_supp(
                &state,
                &repo_client,
                &ns,
                &dir,
                &ws,
                sid,
                None,
                1_000,
                1_000,
                epoch,
                false,
                None,
                Some(&mut init_supp),
            )
            .await,
            SessionSyncOutcome::Updated
        ));
        assert!(state.apply_supplemental_update_guarded(
            &dir,
            &ws.0,
            sid,
            epoch,
            start_gen,
            init_supp.expect("initial supplemental cache"),
        ));

        // Reset counters before 25 streaming updates on the latest turn.
        {
            let mut st = fake.lock();
            st.headers_calls = 0;
            st.turns_requested = 0;
        }
        let streaming_tid = format!("{:032x}", 150usize);
        let mut known_cursor = 150u64;
        for step in 1..=25u64 {
            fake.lock().turns.push(make_thought_turn(
                &streaming_tid,
                "m-0149",
                &format!("stream token step{step:02}"),
                "2026-12-01T00:02:29Z",
            ));
            let mut delta = None;
            assert!(matches!(
                sync_one_session_strict_with_supp(
                    &state,
                    &repo_client,
                    &ns,
                    &dir,
                    &ws,
                    sid,
                    Some(known_cursor),
                    2_000 + step,
                    2_000 + step,
                    epoch,
                    false,
                    None,
                    Some(&mut delta),
                )
                .await,
                SessionSyncOutcome::Updated
            ));
            assert!(state.apply_supplemental_update_guarded(
                &dir,
                &ws.0,
                sid,
                epoch,
                start_gen,
                delta.expect("incremental supplemental delta"),
            ));
            known_cursor += 1;
        }

        let (headers_after, turns_after) = {
            let st = fake.lock();
            (st.headers_calls, st.turns_requested)
        };
        assert_eq!(
            headers_after, 0,
            "streaming updates must never re-scan headers"
        );
        assert!(
            turns_after <= 25,
            "expected O(updates) turn reads (<=25), got {turns_after}"
        );

        // Early thought stays intact; latest streamed thought matches; old token is gone.
        let early = session::query_session_sync(
            &state,
            &dir,
            &ws.0,
            sid,
            "early anchor",
            10,
            Some(known_cursor),
        )
        .expect("early query");
        assert_eq!(early.state, RoostSessionSearchState::Ready);
        assert_eq!(early.matches.len(), 1);
        assert_eq!(early.matches[0].message_id, "m-0000");

        let latest =
            session::query_session_sync(&state, &dir, &ws.0, sid, "step25", 10, Some(known_cursor))
                .expect("latest query");
        assert_eq!(latest.state, RoostSessionSearchState::Ready);
        assert_eq!(latest.matches.len(), 1);
        assert_eq!(latest.matches[0].message_id, "m-0149");

        let old_token =
            session::query_session_sync(&state, &dir, &ws.0, sid, "step01", 10, Some(known_cursor))
                .expect("old token query");
        assert_eq!(old_token.state, RoostSessionSearchState::Ready);
        assert!(old_token.matches.is_empty());

        srv_task.abort();
        drop(std::fs::remove_dir_all(&dir));
    }
}
