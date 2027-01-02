#[cfg(test)]
mod suite {
    use super::super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lody-roost-search-test-{name}-{}",
            crate::util::random_uuid_v4().expect("uuid")
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        dir
    }

    fn make_entry(id: &str, role: &str, ts: &str, items: Value) -> SearchableEntry {
        let entry = json!({ "id": id, "role": role, "timestamp": ts, "items": items });
        extract_searchable_entries(&entry)
            .into_iter()
            .next()
            .expect("entry extracted")
    }

    #[test]
    fn c1_extracts_only_user_assistant_and_plans_and_skips_tools_and_reasoning() {
        let assistant = json!({
            "id": "a1",
            "role": "assistant",
            "timestamp": "2026-12-01T00:01:00Z",
            "items": [
                { "type": "reasoning", "text": "secret reasoning token" },
                { "type": "tool_call", "title": "tool title", "rawInput": { "x": "tool input" }, "rawOutput": "tool output" },
                { "type": "text", "text": "visible reply beta" },
                { "type": "proposed_plan", "markdown": "ship gamma" }
            ]
        });
        let extracted = extract_searchable_entries(&assistant);
        assert_eq!(extracted.len(), 2);
        assert!(
            extracted
                .iter()
                .any(|e| e.source == "plan" && e.raw_text.contains("gamma"))
        );
        assert!(
            extracted
                .iter()
                .any(|e| e.source == "assistant" && e.raw_text.contains("beta"))
        );
        for e in &extracted {
            assert!(!e.raw_text.contains("secret reasoning"));
            assert!(!e.raw_text.contains("tool title"));
        }
    }

    #[test]
    fn matches_single_cjk_trad_simp_case_nfkc_and_identifiers_with_utf16_highlights() {
        let dir = temp_dir("matching");
        let ws = "ws-plain-1";
        let state = workspace_state(&dir, ws);
        let epoch = state.current_epoch();
        let allowed = HashSet::from(["s1".to_owned()]);
        let entries = vec![
            make_entry(
                "m1",
                "user",
                "2026-12-01T00:00:00Z",
                json!([{ "type": "text", "text": "🚀 请检查 whenVisible 和 room_expiry 的對話搜尋邏輯" }]),
            ),
            make_entry(
                "m2",
                "assistant",
                "2026-12-01T00:01:00Z",
                json!([{ "type": "text", "text": "ＷｉｄｅＡＳＣＩＩ identifier ok" }]),
            ),
        ];
        assert!(
            sqlite_impl::replace_session_guarded(
                &state,
                &dir,
                ws,
                "s1",
                10,
                1_764_547_260_000,
                1_764_547_260_000,
                &entries,
                &[],
                epoch,
                0,
            )
            .expect("upsert")
        );

        let (groups, _) = sqlite_impl::query_sync(
            &state,
            &dir,
            ws,
            &allowed,
            "搜",
            RoostSearchOrder::Recent,
            2,
            160,
            1_764_547_260_000,
            None,
        )
        .expect("single cjk");
        assert_eq!(groups.len(), 1);
        let snip = groups[0].hits[0].snippet.as_ref().expect("snippet");
        let [start, end] = snip.highlights[0];
        let u16_slice: Vec<u16> = snip
            .text
            .encode_utf16()
            .skip(start as usize)
            .take((end - start) as usize)
            .collect();
        assert_eq!(String::from_utf16(&u16_slice).expect("utf16"), "搜");

        let (trad, _) = sqlite_impl::query_sync(
            &state,
            &dir,
            ws,
            &allowed,
            "对话搜寻逻辑",
            RoostSearchOrder::Recent,
            2,
            160,
            1_764_547_260_000,
            None,
        )
        .expect("simp->trad");
        assert_eq!(trad.len(), 1);

        let (ident, _) = sqlite_impl::query_sync(
            &state,
            &dir,
            ws,
            &allowed,
            "visible",
            RoostSearchOrder::Recent,
            2,
            160,
            1_764_547_260_000,
            None,
        )
        .expect("partial ident");
        assert_eq!(ident.len(), 1);

        let (nfkc, _) = sqlite_impl::query_sync(
            &state,
            &dir,
            ws,
            &allowed,
            "wideascii",
            RoostSearchOrder::Recent,
            2,
            160,
            1_764_547_260_000,
            None,
        )
        .expect("nfkc");
        assert_eq!(nfkc.len(), 1);

        drop(std::fs::remove_dir_all(&dir));
    }

    #[tokio::test]
    async fn late_writes_cannot_resurrect_dropped_workspace_or_deleted_session() {
        let dir = temp_dir("no-resurrect");
        let ws = "ws-race";
        let state = workspace_state(&dir, ws);
        let stale_epoch = state.current_epoch();
        let start_gen = state.capture_session_gen();

        // Seed one session and verify it is searchable.
        let e1 = vec![make_entry(
            "m1",
            "user",
            "2026-12-01T00:00:00Z",
            json!([{ "type": "text", "text": "zombie token" }]),
        )];
        assert!(
            sqlite_impl::replace_session_guarded(
                &state,
                &dir,
                ws,
                "s1",
                1,
                1000,
                1000,
                &e1,
                &[],
                stale_epoch,
                start_gen
            )
            .expect("seed")
        );

        // Delete session s1; a late write captured with `start_gen` MUST be rejected.
        sqlite_impl::delete_session_guarded_sync(&state, &dir, ws, "s1").expect("delete s1");
        assert!(
            !sqlite_impl::replace_session_guarded(
                &state,
                &dir,
                ws,
                "s1",
                2,
                2000,
                2000,
                &e1,
                &[],
                stale_epoch,
                start_gen
            )
            .expect("late session write ignored")
        );
        let allowed = HashSet::from(["s1".to_owned()]);
        let (hits, _) = sqlite_impl::query_sync(
            &state,
            &dir,
            ws,
            &allowed,
            "zombie",
            RoostSearchOrder::Recent,
            2,
            160,
            2000,
            None,
        )
        .expect("query after delete");
        assert!(hits.is_empty());

        // Drop workspace; a late write captured with `stale_epoch` MUST NOT recreate the DB file.
        stop_and_drop_roost_search_workspace(&dir, ws).await;
        assert!(!db_path(&dir, ws).exists());
        assert!(
            !sqlite_impl::replace_session_guarded(
                &state,
                &dir,
                ws,
                "s2",
                3,
                3000,
                3000,
                &e1,
                &[],
                stale_epoch,
                state.capture_session_gen(),
            )
            .expect("late workspace write ignored")
        );
        assert!(!db_path(&dir, ws).exists());

        drop(std::fs::remove_dir_all(&dir));
    }

    #[test]
    fn incremental_patch_updates_and_removes_edited_or_recalled_turn_only() {
        let dir = temp_dir("incremental");
        let ws = "ws-inc";
        let state = workspace_state(&dir, ws);
        let epoch = state.current_epoch();
        let allowed = HashSet::from(["s1".to_owned()]);

        let m1 = make_entry(
            "m1",
            "user",
            "2026-12-01T00:00:00Z",
            json!([{ "type": "text", "text": "untouched alpha message" }]),
        );
        let m2 = make_entry(
            "m2",
            "assistant",
            "2026-12-01T00:01:00Z",
            json!([{ "type": "text", "text": "old beta phrase" }]),
        );
        let links = vec![
            TurnLinkRow {
                turn_id: "01".repeat(16),
                primary_id: "01".repeat(16),
                message_id: "m1".to_owned(),
                is_primary: true,
            },
            TurnLinkRow {
                turn_id: "02".repeat(16),
                primary_id: "02".repeat(16),
                message_id: "m2".to_owned(),
                is_primary: true,
            },
        ];
        sqlite_impl::replace_session_guarded(
            &state,
            &dir,
            ws,
            "s1",
            2,
            2000,
            2000,
            &[m1, m2],
            &links,
            epoch,
            0,
        )
        .expect("initial");

        // Edit m2 only; m1 must stay untouched and "old beta phrase" must disappear.
        let m2_new = make_entry(
            "m2",
            "assistant",
            "2026-12-01T00:02:00Z",
            json!([{ "type": "text", "text": "edited gamma phrase" }]),
        );
        sqlite_impl::patch_session_turns_guarded(
            &state,
            &dir,
            ws,
            "s1",
            3,
            3000,
            &["m2".to_owned()],
            &["02".repeat(16)],
            &["02".repeat(16)],
            &[m2_new],
            &[TurnLinkRow {
                turn_id: "02".repeat(16),
                primary_id: "02".repeat(16),
                message_id: "m2".to_owned(),
                is_primary: true,
            }],
            epoch,
            0,
        )
        .expect("patch edit");

        assert!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                ws,
                &allowed,
                "old beta",
                RoostSearchOrder::Recent,
                2,
                160,
                3000,
                None
            )
            .expect("old gone")
            .0
            .is_empty()
        );
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                ws,
                &allowed,
                "edited gamma",
                RoostSearchOrder::Recent,
                2,
                160,
                3000,
                None
            )
            .expect("new present")
            .0
            .len(),
            1
        );
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                ws,
                &allowed,
                "untouched alpha",
                RoostSearchOrder::Recent,
                2,
                160,
                3000,
                None
            )
            .expect("m1 untouched")
            .0
            .len(),
            1
        );

        // Recall/suppress m2 -> remove old text without adding anything back.
        sqlite_impl::patch_session_turns_guarded(
            &state,
            &dir,
            ws,
            "s1",
            4,
            4000,
            &["m2".to_owned()],
            &["02".repeat(16)],
            &["02".repeat(16)],
            &[],
            &[],
            epoch,
            0,
        )
        .expect("patch recall");
        assert!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                ws,
                &allowed,
                "edited gamma",
                RoostSearchOrder::Recent,
                2,
                160,
                4000,
                None
            )
            .expect("recalled gone")
            .0
            .is_empty()
        );
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                ws,
                &allowed,
                "untouched alpha",
                RoostSearchOrder::Recent,
                2,
                160,
                4000,
                None
            )
            .expect("m1 still there")
            .0
            .len(),
            1
        );

        drop(std::fs::remove_dir_all(&dir));
    }

    #[tokio::test]
    async fn real_repo_client_roost_room_incremental_recall_and_partial_failure() {
        use base64::Engine as _;
        use base64::engine::general_purpose::STANDARD;
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, RepoError, RpcResult, ServerMessage, TxId,
            decode_json_body, encode_length_prefixed,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _, duplex};

        struct FakeState {
            turns: Vec<(String, Value)>,
            suppressed_turn_ids: HashSet<String>,
            fail_turns: bool,
            fail_suppression: bool,
        }

        let make_turn = |tid: &str, msg_id: &str, role: &str, text: &str, ts: &str| {
            let content = json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": msg_id,
                    "segmentId": "primary"
                },
                "content": {
                    "id": msg_id,
                    "role": role,
                    "timestamp": ts,
                    "finished": true,
                    "items": [{ "type": "text", "text": text }]
                }
            });
            (tid.to_owned(), content)
        };

        let t1 = "00000000000000000000000000000001";
        let t2 = "00000000000000000000000000000002";
        let t3 = "00000000000000000000000000000003";
        let t4 = "00000000000000000000000000000004";

        let fake = Arc::new(Mutex::new(FakeState {
            turns: vec![
                make_turn(
                    t1,
                    "m1",
                    "user",
                    "initial alpha query",
                    "2026-12-01T00:00:00Z",
                ),
                make_turn(
                    t2,
                    "m2",
                    "assistant",
                    "recalled beta reply",
                    "2026-12-01T00:01:00Z",
                ),
            ],
            suppressed_turn_ids: HashSet::new(),
            fail_turns: false,
            fail_suppression: false,
        }));
        let srv_state = Arc::clone(&fake);
        let (client_io, server_io) = duplex(512 * 1024);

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
                        let st = srv_state.lock();
                        match query {
                            RoostQuery::Changes => Ok(RpcResult::DocSnapshot {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                value: serde_json::from_value(json!({
                                    "data": { "cursor": st.turns.len().to_string() }
                                }))
                                .expect("changes"),
                            }),
                            RoostQuery::Headers { limit, .. } => {
                                let headers: Vec<Value> = st
                                    .turns
                                    .iter()
                                    .rev()
                                    .take(limit)
                                    .map(|(tid, _)| json!({ "header": { "turn_id": tid } }))
                                    .collect();
                                Ok(RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({
                                        "data": { "headers": headers, "has_more": false }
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
                                if st.fail_turns {
                                    Err(RepoError::Storage("injected turn failure".to_owned()))
                                } else {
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
                            }
                            RoostQuery::IndexRead { keys } => {
                                if st.fail_suppression {
                                    Err(RepoError::Storage(
                                        "injected suppression failure".to_owned(),
                                    ))
                                } else {
                                    let values_b64: Vec<Option<String>> = keys
                                        .iter()
                                        .map(|k| {
                                            let raw_key =
                                                STANDARD.decode(&k.key_b64).unwrap_or_default();
                                            let key_str = String::from_utf8_lossy(&raw_key);
                                            if st
                                                .suppressed_turn_ids
                                                .iter()
                                                .any(|tid| key_str.contains(tid.as_str()))
                                            {
                                                Some(STANDARD.encode(b"true"))
                                            } else {
                                                None
                                            }
                                        })
                                        .collect();
                                    Ok(RpcResult::DocSnapshot {
                                        tx_id: TxId(1),
                                        room_tx_id: TxId(1),
                                        value: serde_json::from_value(json!({
                                            "data": { "values_b64": values_b64 }
                                        }))
                                        .expect("index_read"),
                                    })
                                }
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
        let dir = temp_dir("real-roost");
        let ws = WorkspaceId("ws-real".to_owned());
        let sid = "s-real";
        let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
        let state = workspace_state(&dir, &ws.0);
        let epoch = state.current_epoch();
        let allowed = HashSet::from([sid.to_owned()]);

        // 1. Initial full sync indexes t1 & t2 at cursor 2.
        assert!(matches!(
            sync_one_session_strict(
                &state,
                &repo_client,
                &ns,
                &dir,
                &ws,
                sid,
                None,
                1000,
                1000,
                epoch,
                false,
                None,
            )
            .await,
            SessionSyncOutcome::Updated
        ));
        let cursors = sqlite_impl::load_cursors_and_prune(&state, &dir, &ws.0, &allowed, epoch)
            .expect("cursors");
        assert_eq!(cursors.get(sid).copied(), Some(2));
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                &ws.0,
                &allowed,
                "recalled beta",
                RoostSearchOrder::Recent,
                2,
                160,
                1000,
                None
            )
            .expect("beta")
            .0
            .len(),
            1
        );

        // 2. Append t3 -> incremental update advances cursor to 3 without disturbing t1.
        fake.lock().turns.push(make_turn(
            t3,
            "m3",
            "user",
            "incremental delta gamma",
            "2026-12-01T00:02:00Z",
        ));
        assert!(matches!(
            sync_one_session_strict(
                &state,
                &repo_client,
                &ns,
                &dir,
                &ws,
                sid,
                Some(2),
                2000,
                2000,
                epoch,
                false,
                None,
            )
            .await,
            SessionSyncOutcome::Updated
        ));
        assert_eq!(
            sqlite_impl::load_cursors_and_prune(&state, &dir, &ws.0, &allowed, epoch)
                .expect("cursors")
                .get(sid)
                .copied(),
            Some(3)
        );
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                &ws.0,
                &allowed,
                "incremental delta",
                RoostSearchOrder::Recent,
                2,
                160,
                2000,
                None
            )
            .expect("gamma")
            .0
            .len(),
            1
        );

        // 3. Append t4 with injected turn fetch failure -> cursor MUST stay at 3!
        {
            let mut st = fake.lock();
            st.turns.push(make_turn(
                t4,
                "m4",
                "assistant",
                "recovered epsilon reply",
                "2026-12-01T00:03:00Z",
            ));
            st.fail_turns = true;
        }
        assert!(matches!(
            sync_one_session_strict(
                &state,
                &repo_client,
                &ns,
                &dir,
                &ws,
                sid,
                Some(3),
                3000,
                3000,
                epoch,
                false,
                None,
            )
            .await,
            SessionSyncOutcome::FailedRetry
        ));
        assert_eq!(
            sqlite_impl::load_cursors_and_prune(&state, &dir, &ws.0, &allowed, epoch)
                .expect("cursors")
                .get(sid)
                .copied(),
            Some(3),
            "turn fetch failure must not advance event_cursor"
        );

        // 4. Injected suppression lookup failure -> cursor MUST still stay at 3!
        {
            let mut st = fake.lock();
            st.fail_turns = false;
            st.fail_suppression = true;
        }
        assert!(matches!(
            sync_one_session_strict(
                &state,
                &repo_client,
                &ns,
                &dir,
                &ws,
                sid,
                Some(3),
                3000,
                3000,
                epoch,
                false,
                None,
            )
            .await,
            SessionSyncOutcome::FailedRetry
        ));
        assert_eq!(
            sqlite_impl::load_cursors_and_prune(&state, &dir, &ws.0, &allowed, epoch)
                .expect("cursors")
                .get(sid)
                .copied(),
            Some(3),
            "suppression lookup failure must not advance event_cursor"
        );

        // 5. Clear failures & verify t4 is indexed on retry.
        fake.lock().fail_suppression = false;
        assert!(matches!(
            sync_one_session_strict(
                &state,
                &repo_client,
                &ns,
                &dir,
                &ws,
                sid,
                Some(3),
                3000,
                3000,
                epoch,
                false,
                None,
            )
            .await,
            SessionSyncOutcome::Updated
        ));
        assert_eq!(
            sqlite_impl::load_cursors_and_prune(&state, &dir, &ws.0, &allowed, epoch)
                .expect("cursors")
                .get(sid)
                .copied(),
            Some(4)
        );
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                &ws.0,
                &allowed,
                "recovered epsilon",
                RoostSearchOrder::Recent,
                2,
                160,
                3000,
                None
            )
            .expect("epsilon")
            .0
            .len(),
            1
        );

        // 6. Suppress (recall) t2 and emit a change event for t2 -> old text must be deleted!
        {
            let mut st = fake.lock();
            st.suppressed_turn_ids.insert(t2.to_owned());
            let recalled_turn = st.turns[1].1.clone();
            st.turns.push((t2.to_owned(), recalled_turn));
        }
        assert!(matches!(
            sync_one_session_strict(
                &state,
                &repo_client,
                &ns,
                &dir,
                &ws,
                sid,
                Some(4),
                4000,
                4000,
                epoch,
                false,
                None,
            )
            .await,
            SessionSyncOutcome::Updated
        ));
        assert!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                &ws.0,
                &allowed,
                "recalled beta",
                RoostSearchOrder::Recent,
                2,
                160,
                4000,
                None
            )
            .expect("recalled gone")
            .0
            .is_empty(),
            "suppressed turn text must be removed on incremental update"
        );
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                &ws.0,
                &allowed,
                "initial alpha",
                RoostSearchOrder::Recent,
                2,
                160,
                4000,
                None
            )
            .expect("alpha intact")
            .0
            .len(),
            1
        );

        srv_task.abort();
        drop(std::fs::remove_dir_all(&dir));
    }

    async fn spawn_multi_session_fake_repo(
        state_map: Arc<Mutex<HashMap<String, FakeRoomSpec>>>,
    ) -> (
        Arc<loro_repo_client::RepoClient>,
        tokio::task::JoinHandle<()>,
    ) {
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, RepoError, RpcResult, ServerMessage, TxId,
            decode_json_body, encode_length_prefixed,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _, duplex};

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
                    ClientRequest::RoostRead { room, query, .. } => {
                        let mut rooms = state_map.lock();
                        let room_key = room.id.clone();
                        if let Some(spec) = rooms
                            .values_mut()
                            .find(|s| room_key.ends_with(&format!(":sh:{}", s.session_id)))
                        {
                            match query {
                                RoostQuery::Changes => Ok(RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({
                                        "data": { "cursor": spec.turns.len().to_string() }
                                    }))
                                    .expect("changes"),
                                }),
                                RoostQuery::Headers { limit, .. } => {
                                    let headers: Vec<Value> = spec
                                        .turns
                                        .iter()
                                        .rev()
                                        .take(limit)
                                        .map(|(tid, _)| json!({ "header": { "turn_id": tid } }))
                                        .collect();
                                    Ok(RpcResult::DocSnapshot {
                                        tx_id: TxId(1),
                                        room_tx_id: TxId(1),
                                        value: serde_json::from_value(json!({
                                            "data": { "headers": headers, "has_more": false }
                                        }))
                                        .expect("headers"),
                                    })
                                }
                                RoostQuery::Turns { turn_ids } => {
                                    spec.turns_read_count += 1;
                                    if spec.rpc_error {
                                        Err(RepoError::Storage(
                                            "injected rpc read error".to_owned(),
                                        ))
                                    } else {
                                        let rows: Vec<Value> = turn_ids
                                        .iter()
                                        .map(|tid| {
                                            if spec.missing_turn_ids.contains(tid) {
                                                json!({ "status": spec.missing_status, "turn_id": tid })
                                            } else if let Some((_, content)) = spec
                                                .turns
                                                .iter()
                                                .rev()
                                                .find(|(id, _)| id == tid)
                                            {
                                                json!({
                                                    "status": "found",
                                                    "turn": {
                                                        "turn_id": tid,
                                                        "owner": "aa".repeat(16),
                                                        "parents": [],
                                                        "next_seq": 1,
                                                        "sealed": true,
                                                        "body_verified": true,
                                                        "hash_verified": true,
                                                        "content": content,
                                                    }
                                                })
                                            } else {
                                                json!({ "status": "not_found", "turn_id": tid })
                                            }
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
                                }
                                RoostQuery::IndexRead { keys } => {
                                    let values_b64: Vec<Option<String>> =
                                        keys.iter().map(|_| None::<String>).collect();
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
                        } else {
                            Err(RepoError::RoomNotFound(room))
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
        let repo = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        (repo, srv_task)
    }

    struct FakeRoomSpec {
        session_id: String,
        turns: Vec<(String, Value)>,
        missing_turn_ids: HashSet<String>,
        missing_status: &'static str,
        rpc_error: bool,
        turns_read_count: u32,
    }

    fn make_message_turn(tid: &str, msg_id: &str, text: &str, ts: &str) -> (String, Value) {
        (
            tid.to_owned(),
            json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": msg_id,
                    "segmentId": "primary"
                },
                "content": {
                    "id": msg_id,
                    "role": "user",
                    "timestamp": ts,
                    "finished": true,
                    "items": [{ "type": "text", "text": text }]
                }
            }),
        )
    }

    async fn wait_worker_idle(state: &Arc<WorkspaceIndexState>, max_steps: usize) {
        for _ in 0..max_steps {
            let notified = state.pass_done.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let alive = state
                .worker
                .lock()
                .await
                .as_ref()
                .is_some_and(|w| !w.join.is_finished());
            if !alive {
                return;
            }
            if let Some(delay) = state.retry.lock().next_retry_delay() {
                tokio::time::advance(delay + std::time::Duration::from_millis(1)).await;
            }
            notified.await;
        }
    }

    #[tokio::test(start_paused = true)]
    async fn missing_local_turn_is_unsynced_bounded_worker_exits_and_recovers() {
        use loro_repo_client::NamespaceConfig;

        let t1 = "000000000000000000000000000000a1";
        let t2 = "000000000000000000000000000000a2";
        let rooms = Arc::new(Mutex::new(HashMap::from([
            (
                "s-ok".to_owned(),
                FakeRoomSpec {
                    session_id: "s-ok".to_owned(),
                    turns: vec![make_message_turn(
                        t1,
                        "m-ok",
                        "healthy searchable body",
                        "2026-12-01T00:00:00Z",
                    )],
                    missing_turn_ids: HashSet::new(),
                    missing_status: "not_found",
                    rpc_error: false,
                    turns_read_count: 0,
                },
            ),
            (
                "s-missing".to_owned(),
                FakeRoomSpec {
                    session_id: "s-missing".to_owned(),
                    turns: vec![make_message_turn(
                        t2,
                        "m-miss",
                        "hydrated recovered body",
                        "2026-12-01T00:01:00Z",
                    )],
                    missing_turn_ids: HashSet::from([t2.to_owned()]),
                    missing_status: "not_found",
                    rpc_error: false,
                    turns_read_count: 0,
                },
            ),
        ])));

        let (repo, srv) = spawn_multi_session_fake_repo(Arc::clone(&rooms)).await;
        let dir = temp_dir("missing-local");
        let ws = "ws-missing";
        let ns = repo.namespace(ws, NamespaceConfig::default());
        let allowed = HashSet::from(["s-ok".to_owned(), "s-missing".to_owned()]);
        let times = HashMap::from([("s-ok".to_owned(), 1000), ("s-missing".to_owned(), 2000)]);
        let state = workspace_state(&dir, ws);

        let _ = kick_background_sync_and_read_status(
            &repo, &ns, &dir, ws, &allowed, &times, 5000, false, None,
        )
        .await;
        wait_worker_idle(&state, 16).await;

        let alive_after = state
            .worker
            .lock()
            .await
            .as_ref()
            .is_some_and(|w| !w.join.is_finished());
        assert!(
            !alive_after,
            "worker must exit when only missing local turns remain"
        );

        let status = sqlite_impl::read_status_sync(&state, &dir, ws, &allowed).expect("status");
        assert!(!status.building, "status must not remain building");
        assert_eq!(
            status.pending_sessions, 0,
            "missing local turn must not count as pending"
        );
        assert_eq!(
            status.unsynced_sessions, 1,
            "missing local turn must count as unsynced"
        );
        assert_eq!(
            rooms.lock()["s-missing"].turns_read_count,
            1,
            "missing local turn must not loop-rescan in background"
        );
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                ws,
                &allowed,
                "healthy searchable",
                RoostSearchOrder::Recent,
                2,
                160,
                5000,
                None,
            )
            .expect("ok query")
            .0
            .len(),
            1,
            "other sessions must remain searchable"
        );

        // Once the missing turn arrives locally, a subsequent search/status kick indexes it.
        rooms
            .lock()
            .get_mut("s-missing")
            .unwrap()
            .missing_turn_ids
            .clear();
        drop(
            kick_background_sync_and_read_status(
                &repo, &ns, &dir, ws, &allowed, &times, 6000, false, None,
            )
            .await
            .expect("kick retry"),
        );
        wait_worker_idle(&state, 8).await;
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                ws,
                &allowed,
                "hydrated recovered",
                RoostSearchOrder::Recent,
                2,
                160,
                6000,
                None,
            )
            .expect("recovered query")
            .0
            .len(),
            1
        );

        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
    }

    #[tokio::test(start_paused = true)]
    async fn read_error_retries_only_failed_session_with_bounded_backoff_and_exits() {
        use loro_repo_client::NamespaceConfig;

        let t1 = "000000000000000000000000000000b1";
        let t2 = "000000000000000000000000000000b2";
        let rooms = Arc::new(Mutex::new(HashMap::from([
            (
                "s-ok".to_owned(),
                FakeRoomSpec {
                    session_id: "s-ok".to_owned(),
                    turns: vec![make_message_turn(
                        t1,
                        "m-ok",
                        "stable unaffected session",
                        "2026-12-01T00:00:00Z",
                    )],
                    missing_turn_ids: HashSet::new(),
                    missing_status: "not_found",
                    rpc_error: false,
                    turns_read_count: 0,
                },
            ),
            (
                "s-err".to_owned(),
                FakeRoomSpec {
                    session_id: "s-err".to_owned(),
                    turns: vec![make_message_turn(
                        t2,
                        "m-err",
                        "recovered error session",
                        "2026-12-01T00:01:00Z",
                    )],
                    missing_turn_ids: HashSet::new(),
                    missing_status: "not_found",
                    rpc_error: true,
                    turns_read_count: 0,
                },
            ),
        ])));

        let (repo, srv) = spawn_multi_session_fake_repo(Arc::clone(&rooms)).await;
        let dir = temp_dir("read-error-backoff");
        let ws = "ws-backoff";
        let ns = repo.namespace(ws, NamespaceConfig::default());
        let allowed = HashSet::from(["s-ok".to_owned(), "s-err".to_owned()]);
        let times = HashMap::from([("s-ok".to_owned(), 1000), ("s-err".to_owned(), 2000)]);
        let state = workspace_state(&dir, ws);

        let _ = kick_background_sync_and_read_status(
            &repo, &ns, &dir, ws, &allowed, &times, 5000, false, None,
        )
        .await;
        wait_worker_idle(&state, 40).await;

        let alive_after = state
            .worker
            .lock()
            .await
            .as_ref()
            .is_some_and(|w| !w.join.is_finished());
        assert!(!alive_after, "worker must exit after hitting retry cap");
        let ok_reads = rooms.lock()["s-ok"].turns_read_count;
        let err_reads = rooms.lock()["s-err"].turns_read_count;
        assert_eq!(
            ok_reads, 1,
            "healthy session must not be rescanned during retries"
        );
        assert!(
            err_reads >= 2 && err_reads <= 4,
            "failing session retries must be bounded (got {err_reads})"
        );

        let status = sqlite_impl::read_status_sync(&state, &dir, ws, &allowed).expect("status");
        assert!(!status.building);
        assert_eq!(status.pending_sessions, 0);
        assert_eq!(status.unsynced_sessions, 1);

        // Clear the error and kick again -> recovers cleanly.
        rooms.lock().get_mut("s-err").unwrap().rpc_error = false;
        drop(
            kick_background_sync_and_read_status(
                &repo, &ns, &dir, ws, &allowed, &times, 6000, false, None,
            )
            .await
            .expect("kick retry"),
        );
        wait_worker_idle(&state, 10).await;
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                ws,
                &allowed,
                "recovered error",
                RoostSearchOrder::Recent,
                2,
                160,
                6000,
                None,
            )
            .expect("recovered")
            .0
            .len(),
            1
        );

        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
    }

    #[tokio::test(start_paused = true)]
    async fn load_cursors_error_does_not_rebuild_all_sessions() {
        use loro_repo_client::NamespaceConfig;

        let t1 = "000000000000000000000000000000c1";
        let rooms = Arc::new(Mutex::new(HashMap::from([(
            "s-one".to_owned(),
            FakeRoomSpec {
                session_id: "s-one".to_owned(),
                turns: vec![make_message_turn(
                    t1,
                    "m-one",
                    "should not scan on cursor db failure",
                    "2026-12-01T00:00:00Z",
                )],
                missing_turn_ids: HashSet::new(),
                missing_status: "not_found",
                rpc_error: false,
                turns_read_count: 0,
            },
        )])));

        let (repo, srv) = spawn_multi_session_fake_repo(Arc::clone(&rooms)).await;
        let dir = temp_dir("cursor-load-fail");
        let ws = "ws-cursor-fail";
        // Place a directory where the SQLite DB file belongs so opening the DB fails deterministically.
        std::fs::create_dir_all(db_path(&dir, ws)).expect("block db path");
        let ns = repo.namespace(ws, NamespaceConfig::default());
        let allowed = HashSet::from(["s-one".to_owned()]);
        let times = HashMap::from([("s-one".to_owned(), 1000)]);
        let state = workspace_state(&dir, ws);

        let _ = kick_background_sync_and_read_status(
            &repo, &ns, &dir, ws, &allowed, &times, 5000, false, None,
        )
        .await;
        wait_worker_idle(&state, 40).await;

        assert_eq!(
            rooms.lock()["s-one"].turns_read_count,
            0,
            "load_cursors_and_prune failure must abort pass instead of rebuilding all sessions"
        );
        let alive_after = state
            .worker
            .lock()
            .await
            .as_ref()
            .is_some_and(|w| !w.join.is_finished());
        assert!(
            !alive_after,
            "worker must exit after bounded cursor-load retries"
        );

        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
    }

    #[tokio::test]
    async fn encrypted_workspace_indexes_verified_turns_and_rejects_unverified_or_legacy() {
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, RepoError, RpcResult, ServerMessage, TxId,
            decode_json_body, encode_length_prefixed,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _, duplex};

        let t_ok = "000000000000000000000000000000e1";
        let t_bad_body = "000000000000000000000000000000e2";
        let t_bad_hash = "000000000000000000000000000000e3";
        let t_legacy = "000000000000000000000000000000e4";

        let turns = vec![
            json!({
                "status": "found",
                "turn": {
                    "turn_id": t_ok,
                    "owner": "aa".repeat(16),
                    "parents": [],
                    "next_seq": 1,
                    "sealed": true,
                    "body_verified": true,
                    "hash_verified": true,
                    "content": {
                        "lodyHistory": {
                            "version": "1",
                            "kind": "message",
                            "businessId": "m-ok",
                            "segmentId": "primary"
                        },
                        "content": {
                            "id": "m-ok",
                            "role": "user",
                            "timestamp": "2026-12-01T00:00:00Z",
                            "finished": true,
                            "items": [{ "type": "text", "text": "verified encrypted needle" }]
                        }
                    }
                }
            }),
            json!({
                "status": "found",
                "turn": {
                    "turn_id": t_bad_body,
                    "owner": "aa".repeat(16),
                    "parents": [],
                    "next_seq": 1,
                    "sealed": true,
                    "body_verified": false,
                    "hash_verified": true,
                    "content": {
                        "lodyHistory": {
                            "version": "1",
                            "kind": "message",
                            "businessId": "m-bad-body",
                            "segmentId": "primary"
                        },
                        "content": {
                            "id": "m-bad-body",
                            "role": "assistant",
                            "timestamp": "2026-12-01T00:01:00Z",
                            "finished": true,
                            "items": [{ "type": "text", "text": "tampered body unverified" }]
                        }
                    }
                }
            }),
            json!({
                "status": "found",
                "turn": {
                    "turn_id": t_bad_hash,
                    "owner": "aa".repeat(16),
                    "parents": [],
                    "next_seq": 1,
                    "sealed": true,
                    "body_verified": true,
                    "hash_verified": false,
                    "content": {
                        "lodyHistory": {
                            "version": "1",
                            "kind": "message",
                            "businessId": "m-bad-hash",
                            "segmentId": "primary"
                        },
                        "content": {
                            "id": "m-bad-hash",
                            "role": "assistant",
                            "timestamp": "2026-12-01T00:02:00Z",
                            "finished": true,
                            "items": [{ "type": "text", "text": "forged hash unverified" }]
                        }
                    }
                }
            }),
            json!({
                "status": "found",
                "turn": {
                    "turn_id": t_legacy,
                    "owner": "aa".repeat(16),
                    "parents": [],
                    "next_seq": 1,
                    "sealed": true,
                    "body_verified": true,
                    "hash_verified": true,
                    "content": {
                        "id": "m-legacy",
                        "role": "user",
                        "timestamp": "2026-12-01T00:03:00Z",
                        "items": [{ "type": "text", "text": "legacy non-envelope disallowed" }]
                    }
                }
            }),
        ];

        let (client_io, server_io) = duplex(512 * 1024);
        let turns_for_srv = turns.clone();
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
                let msg: Result<RpcResult, RepoError> = match env.request {
                    ClientRequest::RoostRead { query, .. } => match query {
                        RoostQuery::Changes => Ok(RpcResult::DocSnapshot {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            value: serde_json::from_value(json!({
                                "data": { "cursor": turns_for_srv.len().to_string() }
                            }))
                            .expect("changes"),
                        }),
                        RoostQuery::Headers { limit, .. } => {
                            let headers: Vec<Value> = turns_for_srv
                                .iter()
                                .rev()
                                .take(limit)
                                .map(|item| {
                                    json!({ "header": { "turn_id": item["turn"]["turn_id"] } })
                                })
                                .collect();
                            Ok(RpcResult::DocSnapshot {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                value: serde_json::from_value(json!({
                                    "data": { "headers": headers, "has_more": false }
                                }))
                                .expect("headers"),
                            })
                        }
                        RoostQuery::Turns { turn_ids } => {
                            let rows: Vec<Value> = turns_for_srv
                                .iter()
                                .filter(|item| {
                                    item["turn"]["turn_id"]
                                        .as_str()
                                        .is_some_and(|id| turn_ids.iter().any(|q| q == id))
                                })
                                .cloned()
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
                                keys.iter().map(|_| None::<String>).collect();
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
                    },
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

        let repo = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let dir = temp_dir("enc-verify");
        let ws = WorkspaceId("ws-enc-verify".to_owned());
        let sid = "s-enc";
        let ns = repo.namespace(&ws.0, NamespaceConfig::default());
        let state = workspace_state(&dir, &ws.0);
        let epoch = state.current_epoch();
        let allowed = HashSet::from([sid.to_owned()]);

        assert!(matches!(
            sync_one_session_strict(
                &state,
                &repo,
                &ns,
                &dir,
                &ws,
                sid,
                None,
                1000,
                1000,
                epoch,
                true,
                Some("aa".repeat(16)),
            )
            .await,
            SessionSyncOutcome::Unsynced
        ));
        // Unverified sealed turns must leave `event_cursor` unadvanced at 0.
        let cursors = sqlite_impl::load_cursors_and_prune(&state, &dir, &ws.0, &allowed, epoch)
            .expect("cursors");
        assert_eq!(cursors.get(sid).copied(), Some(0));

        // Verified sealed turn IS indexed and searchable.
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                &ws.0,
                &allowed,
                "verified encrypted needle",
                RoostSearchOrder::Recent,
                2,
                160,
                2000,
                None,
            )
            .expect("verified query")
            .0
            .len(),
            1
        );

        // Unverified sealed turns and legacy non-envelope turns MUST NOT be indexed.
        for forbidden in [
            "tampered body unverified",
            "forged hash unverified",
            "legacy non-envelope disallowed",
        ] {
            assert!(
                sqlite_impl::query_sync(
                    &state,
                    &dir,
                    &ws.0,
                    &allowed,
                    forbidden,
                    RoostSearchOrder::Recent,
                    2,
                    160,
                    2000,
                    None,
                )
                .expect("forbidden query")
                .0
                .is_empty(),
                "unverified/disallowed turn must not be indexed: {forbidden}"
            );
        }

        // Revocation/sign-out drop removes DB, WAL, and SHM files.
        let db = db_path(&dir, &ws.0);
        assert!(db.exists());
        stop_and_drop_roost_search_workspace(&dir, &ws.0).await;
        assert!(!db.exists());
        assert!(!dir.join(format!("{}-wal", db.display())).exists());
        assert!(!dir.join(format!("{}-shm", db.display())).exists());

        srv_task.abort();
        drop(std::fs::remove_dir_all(&dir));
    }

    #[cfg(feature = "sqlite-store")]
    #[tokio::test]
    async fn encrypted_unverified_turn_preserves_rows_keeps_cursor_and_reindexes_when_verified() {
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, RepoError, RpcResult, ServerMessage, TxId,
            decode_json_body, encode_length_prefixed,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _, duplex};

        struct EncState {
            cursor: u64,
            turns: Vec<Value>,
            events: Vec<Value>,
        }
        let t1 = "000000000000000000000000000000f1";
        let t2 = "000000000000000000000000000000f2";
        let mk_sealed = |tid: &str, text: &str, ts: &str, body_ok: bool, hash_ok: bool| {
            let env = json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": format!("msg-{tid}"),
                    "segmentId": "primary"
                },
                "content": {
                    "id": format!("msg-{tid}"),
                    "role": "user",
                    "timestamp": ts,
                    "finished": true,
                    "items": [{ "type": "text", "text": text }]
                }
            });
            json!({
                "status": "found",
                "turn": {
                    "turn_id": tid,
                    "owner": "aa".repeat(16),
                    "parents": [],
                    "content": env,
                    "sealed": true,
                    "sealed_hash": "11".repeat(32),
                    "hash_verified": hash_ok,
                    "body_verified": body_ok,
                    "next_seq": 1
                }
            })
        };
        let shared = Arc::new(Mutex::new(EncState {
            cursor: 1,
            turns: vec![mk_sealed(
                t1,
                "first verified alpha",
                "2026-12-01T00:00:00Z",
                true,
                true,
            )],
            events: vec![json!({
                "cursor": "1",
                "change": { "kind": "changed", "turn_id": t1 }
            })],
        }));
        let srv_state = Arc::clone(&shared);
        let (client_io, server_io) = duplex(256 * 1024);
        let srv = tokio::spawn(async move {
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
                    ClientRequest::RoostRead { room, query, .. } => {
                        let st = srv_state.lock();
                        match query {
                            RoostQuery::Changes => Ok(RpcResult::DocSnapshot {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                value: serde_json::from_value(json!({
                                    "data": { "cursor": st.cursor.to_string() }
                                }))
                                .expect("changes"),
                            }),
                            RoostQuery::Events { after, .. } => {
                                let after_n = after.parse::<u64>().unwrap_or(0);
                                let filtered: Vec<Value> = st
                                    .events
                                    .iter()
                                    .filter(|e| {
                                        e["cursor"]
                                            .as_str()
                                            .and_then(|s| s.parse::<u64>().ok())
                                            .unwrap_or(0)
                                            > after_n
                                    })
                                    .cloned()
                                    .collect();
                                Ok(RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({
                                        "data": {
                                            "events": filtered,
                                            "next_cursor": st.cursor.to_string(),
                                            "has_more": false
                                        }
                                    }))
                                    .expect("events"),
                                })
                            }
                            RoostQuery::Headers { .. } => {
                                let headers: Vec<Value> = st
                                    .turns
                                    .iter()
                                    .map(|t| json!({ "turn_id": t["turn"]["turn_id"] }))
                                    .collect();
                                Ok(RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({
                                        "data": { "headers": headers, "has_more": false }
                                    }))
                                    .expect("headers"),
                                })
                            }
                            RoostQuery::Turns { turn_ids } => {
                                let want: HashSet<String> =
                                    turn_ids.iter().map(|s| s.to_ascii_lowercase()).collect();
                                let matched: Vec<Value> = st
                                    .turns
                                    .iter()
                                    .filter(|t| {
                                        t["turn"]["turn_id"]
                                            .as_str()
                                            .is_some_and(|id| want.contains(id))
                                    })
                                    .cloned()
                                    .collect();
                                Ok(RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({
                                        "data": { "turns": matched }
                                    }))
                                    .expect("turns"),
                                })
                            }
                            RoostQuery::IndexRead { keys } => {
                                let values_b64: Vec<Option<String>> =
                                    keys.iter().map(|_| None::<String>).collect();
                                Ok(RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({
                                        "data": { "values_b64": values_b64 }
                                    }))
                                    .expect("index_read"),
                                })
                            }
                            _ => Err(RepoError::RoomNotFound(room)),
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

        let repo = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let dir = temp_dir("enc-unverified-retry");
        let ws = WorkspaceId("ws-enc-retry".to_owned());
        let sid = "s-enc-retry";
        let ns = repo.namespace(&ws.0, NamespaceConfig::default());
        let state = workspace_state(&dir, &ws.0);
        let epoch = state.current_epoch();
        let allowed = HashSet::from([sid.to_owned()]);
        let times = HashMap::from([(sid.to_owned(), 1000)]);

        // 1. Initial verified turn t1 indexed at cursor 1.
        assert!(matches!(
            sync_one_session_strict(
                &state,
                &repo,
                &ns,
                &dir,
                &ws,
                sid,
                None,
                1000,
                1000,
                epoch,
                true,
                Some("aa".repeat(16)),
            )
            .await,
            SessionSyncOutcome::Updated
        ));

        // 2. t1 temporarily returns body_verified=false and t2 arrives hash_verified=false at cursor 3.
        {
            let mut st = shared.lock();
            st.cursor = 3;
            st.turns = vec![
                mk_sealed(
                    t1,
                    "first verified alpha",
                    "2026-12-01T00:00:00Z",
                    false,
                    true,
                ),
                mk_sealed(t2, "second later beta", "2026-12-01T00:01:00Z", true, false),
            ];
            st.events.push(json!({
                "cursor": "2",
                "change": { "kind": "changed", "turn_id": t1 }
            }));
            st.events.push(json!({
                "cursor": "3",
                "change": { "kind": "changed", "turn_id": t2 }
            }));
        }
        assert!(
            matches!(
                sync_one_session_strict(
                    &state,
                    &repo,
                    &ns,
                    &dir,
                    &ws,
                    sid,
                    Some(1),
                    2000,
                    2000,
                    epoch,
                    true,
                    Some("aa".repeat(16)),
                )
                .await,
                SessionSyncOutcome::Unsynced
            ),
            "unverified turns must report Unsynced and never advance cursor"
        );
        // Existing indexed t1 row MUST still be searchable.
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                &ws.0,
                &allowed,
                "first verified alpha",
                RoostSearchOrder::Recent,
                2,
                160,
                2000,
                None,
            )
            .expect("t1 preserved")
            .0
            .len(),
            1,
            "existing verified row must not be deleted when transiently unverified"
        );
        // Unverified t2 MUST NOT be indexed.
        assert!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                &ws.0,
                &allowed,
                "second later beta",
                RoostSearchOrder::Recent,
                2,
                160,
                2000,
                None,
            )
            .expect("t2 excluded")
            .0
            .is_empty()
        );
        // Cursor MUST stay at 1 (not advanced to 2).
        let cursors = sqlite_impl::load_cursors_and_prune(&state, &dir, &ws.0, &allowed, epoch)
            .expect("cursors");
        assert_eq!(cursors.get(sid).copied(), Some(1));

        // Background worker must exit cleanly without retrying forever (unsynced=1, pending=0).
        let _ = kick_background_sync_and_read_status(
            &repo,
            &ns,
            &dir,
            &ws.0,
            &allowed,
            &times,
            3000,
            true,
            Some("aa".repeat(16)),
        )
        .await;
        wait_worker_idle(&state, 10).await;
        let status = sqlite_impl::read_status_sync(&state, &dir, &ws.0, &allowed).expect("status");
        assert_eq!(status.unsynced_sessions, 1);
        assert_eq!(status.pending_sessions, 0);

        // 3. Turns become verified WITHOUT advancing stream cursor beyond 2.
        {
            let mut st = shared.lock();
            st.turns = vec![
                mk_sealed(
                    t1,
                    "first verified alpha",
                    "2026-12-01T00:00:00Z",
                    true,
                    true,
                ),
                mk_sealed(t2, "second later beta", "2026-12-01T00:01:00Z", true, true),
            ];
        }
        assert!(matches!(
            sync_one_session_strict(
                &state,
                &repo,
                &ns,
                &dir,
                &ws,
                sid,
                Some(1),
                4000,
                4000,
                epoch,
                true,
                Some("aa".repeat(16)),
            )
            .await,
            SessionSyncOutcome::Updated
        ));
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                &ws.0,
                &allowed,
                "second later beta",
                RoostSearchOrder::Recent,
                2,
                160,
                4000,
                None,
            )
            .expect("t2 indexed")
            .0
            .len(),
            1
        );
        let cursors_after =
            sqlite_impl::load_cursors_and_prune(&state, &dir, &ws.0, &allowed, epoch)
                .expect("cursors after");
        assert_eq!(cursors_after.get(sid).copied(), Some(3));

        // 4. Simulate lock mid-sync via stop_workspace_worker: DB and indexed rows survive,
        // and re-kicking after unlock indexes new verified turn t3.
        let t3 = "000000000000000000000000000000f3";
        {
            let mut st = shared.lock();
            st.cursor = 4;
            st.turns.push(mk_sealed(
                t3,
                "third after unlock gamma",
                "2026-12-01T00:02:00Z",
                true,
                true,
            ));
            st.events.push(json!({
                "cursor": "4",
                "change": { "kind": "changed", "turn_id": t3 }
            }));
        }
        stop_workspace_worker(&dir, &ws.0);
        assert!(
            db_path(&dir, &ws.0).exists(),
            "locking must not delete DB file"
        );
        let _ = kick_background_sync_and_read_status(
            &repo,
            &ns,
            &dir,
            &ws.0,
            &allowed,
            &times,
            5000,
            true,
            Some("aa".repeat(16)),
        )
        .await;
        wait_worker_idle(&state, 10).await;
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                &ws.0,
                &allowed,
                "third after unlock gamma",
                RoostSearchOrder::Recent,
                2,
                160,
                5000,
                None,
            )
            .expect("t3 indexed after unlock")
            .0
            .len(),
            1
        );

        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
    }

    #[cfg(feature = "sqlite-store")]
    #[tokio::test]
    async fn encrypted_unverified_turn_still_deletes_retracted_edited_and_suppressed_rows() {
        use base64::Engine as _;
        use base64::engine::general_purpose::STANDARD;
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, RepoError, RpcResult, ServerMessage, TxId,
            decode_json_body, encode_length_prefixed,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _, duplex};

        for mode in ["incremental", "full"] {
            struct EncState {
                cursor: u64,
                turns: Vec<Value>,
                events: Vec<Value>,
                suppressed: HashSet<String>,
            }
            let u_keep = "000000000000000000000000000000a1";
            let u_retract = "000000000000000000000000000000a2";
            let v_retract = "000000000000000000000000000000a3";
            let v_edit = "000000000000000000000000000000a4";
            let mk_sealed = |tid: &str, text: &str, ts: &str, body_ok: bool, hash_ok: bool| {
                let env = json!({
                    "lodyHistory": {
                        "version": "1",
                        "kind": "message",
                        "businessId": format!("msg-{tid}"),
                        "segmentId": "primary"
                    },
                    "content": {
                        "id": format!("msg-{tid}"),
                        "role": "user",
                        "timestamp": ts,
                        "finished": true,
                        "items": [{ "type": "text", "text": text }]
                    }
                });
                json!({
                    "status": "found",
                    "turn": {
                        "turn_id": tid,
                        "owner": "aa".repeat(16),
                        "parents": [],
                        "content": env,
                        "sealed": true,
                        "sealed_hash": "11".repeat(32),
                        "hash_verified": hash_ok,
                        "body_verified": body_ok,
                        "next_seq": 1
                    }
                })
            };
            let shared = Arc::new(Mutex::new(EncState {
                cursor: 1,
                turns: vec![
                    mk_sealed(
                        u_keep,
                        "keep unverified alpha",
                        "2026-12-01T00:00:00Z",
                        true,
                        true,
                    ),
                    mk_sealed(
                        u_retract,
                        "retract unverified beta",
                        "2026-12-01T00:01:00Z",
                        true,
                        true,
                    ),
                    mk_sealed(
                        v_retract,
                        "retract verified gamma",
                        "2026-12-01T00:02:00Z",
                        true,
                        true,
                    ),
                    mk_sealed(
                        v_edit,
                        "old edited delta",
                        "2026-12-01T00:03:00Z",
                        true,
                        true,
                    ),
                ],
                events: Vec::new(),
                suppressed: HashSet::new(),
            }));
            let srv_state = Arc::clone(&shared);
            let (client_io, server_io) = duplex(256 * 1024);
            let srv = tokio::spawn(async move {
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
                        ClientRequest::RoostRead { room, query, .. } => {
                            let st = srv_state.lock();
                            match query {
                                RoostQuery::Changes => Ok(RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({
                                        "data": { "cursor": st.cursor.to_string() }
                                    }))
                                    .expect("changes"),
                                }),
                                RoostQuery::Events { after, .. } => {
                                    let after_n = after.parse::<u64>().unwrap_or(0);
                                    let filtered: Vec<Value> = st
                                        .events
                                        .iter()
                                        .filter(|e| {
                                            e["cursor"]
                                                .as_str()
                                                .and_then(|s| s.parse::<u64>().ok())
                                                .unwrap_or(0)
                                                > after_n
                                        })
                                        .cloned()
                                        .collect();
                                    Ok(RpcResult::DocSnapshot {
                                        tx_id: TxId(1),
                                        room_tx_id: TxId(1),
                                        value: serde_json::from_value(json!({
                                            "data": {
                                                "events": filtered,
                                                "next_cursor": st.cursor.to_string(),
                                                "has_more": false
                                            }
                                        }))
                                        .expect("events"),
                                    })
                                }
                                RoostQuery::Headers { .. } => {
                                    let headers: Vec<Value> = st
                                        .turns
                                        .iter()
                                        .map(|t| json!({ "turn_id": t["turn"]["turn_id"] }))
                                        .collect();
                                    Ok(RpcResult::DocSnapshot {
                                        tx_id: TxId(1),
                                        room_tx_id: TxId(1),
                                        value: serde_json::from_value(json!({
                                            "data": { "headers": headers, "has_more": false }
                                        }))
                                        .expect("headers"),
                                    })
                                }
                                RoostQuery::Turns { turn_ids } => {
                                    let want: HashSet<String> =
                                        turn_ids.iter().map(|s| s.to_ascii_lowercase()).collect();
                                    let matched: Vec<Value> = st
                                        .turns
                                        .iter()
                                        .filter(|t| {
                                            t["turn"]["turn_id"]
                                                .as_str()
                                                .is_some_and(|id| want.contains(id))
                                        })
                                        .cloned()
                                        .collect();
                                    Ok(RpcResult::DocSnapshot {
                                        tx_id: TxId(1),
                                        room_tx_id: TxId(1),
                                        value: serde_json::from_value(json!({
                                            "data": { "turns": matched }
                                        }))
                                        .expect("turns"),
                                    })
                                }
                                RoostQuery::IndexRead { keys } => {
                                    let values_b64: Vec<Option<String>> = keys
                                        .iter()
                                        .map(|k| {
                                            let raw_key =
                                                STANDARD.decode(&k.key_b64).unwrap_or_default();
                                            let key_str = String::from_utf8_lossy(&raw_key);
                                            if st
                                                .suppressed
                                                .iter()
                                                .any(|tid| key_str.ends_with(tid))
                                            {
                                                Some(STANDARD.encode(b"1"))
                                            } else {
                                                None
                                            }
                                        })
                                        .collect();
                                    Ok(RpcResult::DocSnapshot {
                                        tx_id: TxId(1),
                                        room_tx_id: TxId(1),
                                        value: serde_json::from_value(json!({
                                            "data": { "values_b64": values_b64 }
                                        }))
                                        .expect("index_read"),
                                    })
                                }
                                _ => Err(RepoError::RoomNotFound(room)),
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

            let repo = RepoClient::new(
                Box::new(FramedStreamTransport::new(client_io)),
                ClientOptions::default(),
            );
            let dir = temp_dir(&format!("enc-partial-rm-{mode}"));
            let ws = WorkspaceId(format!("ws-enc-rm-{mode}"));
            let sid = "s-enc-rm";
            let ns = repo.namespace(&ws.0, NamespaceConfig::default());
            let state = workspace_state(&dir, &ws.0);
            let epoch = state.current_epoch();
            let allowed = HashSet::from([sid.to_owned()]);

            // Initial sync indexes all 4 verified turns.
            assert!(matches!(
                sync_one_session_strict(
                    &state,
                    &repo,
                    &ns,
                    &dir,
                    &ws,
                    sid,
                    None,
                    1000,
                    1000,
                    epoch,
                    true,
                    Some("aa".repeat(16)),
                )
                .await,
                SessionSyncOutcome::Updated
            ));

            // Now in the same batch:
            // - u_keep becomes transiently unverified (NOT suppressed) -> MUST remain indexed.
            // - u_retract becomes unverified AND suppressed -> MUST be deleted.
            // - v_retract stays verified AND becomes suppressed -> MUST be deleted.
            // - v_edit stays verified AND changes text -> old text MUST be deleted, new text searchable.
            {
                let mut st = shared.lock();
                st.cursor = 5;
                st.turns = vec![
                    mk_sealed(
                        u_keep,
                        "keep unverified alpha",
                        "2026-12-01T00:00:00Z",
                        false,
                        true,
                    ),
                    mk_sealed(
                        u_retract,
                        "retract unverified beta",
                        "2026-12-01T00:01:00Z",
                        true,
                        false,
                    ),
                    mk_sealed(
                        v_retract,
                        "retract verified gamma",
                        "2026-12-01T00:02:00Z",
                        true,
                        true,
                    ),
                    mk_sealed(
                        v_edit,
                        "new edited epsilon",
                        "2026-12-01T00:03:00Z",
                        true,
                        true,
                    ),
                ];
                st.suppressed.insert(u_retract.to_owned());
                st.suppressed.insert(v_retract.to_owned());
                st.events = vec![
                    json!({ "cursor": "2", "change": { "kind": "changed", "turn_id": u_keep } }),
                    json!({ "cursor": "3", "change": { "kind": "changed", "turn_id": u_retract } }),
                    json!({ "cursor": "4", "change": { "kind": "changed", "turn_id": v_retract } }),
                    json!({ "cursor": "5", "change": { "kind": "changed", "turn_id": v_edit } }),
                ];
            }
            let prev_cursor = if mode == "incremental" {
                Some(1)
            } else {
                Some(999)
            };
            assert!(matches!(
                sync_one_session_strict(
                    &state,
                    &repo,
                    &ns,
                    &dir,
                    &ws,
                    sid,
                    prev_cursor,
                    2000,
                    2000,
                    epoch,
                    true,
                    Some("aa".repeat(16)),
                )
                .await,
                SessionSyncOutcome::Unsynced
            ));

            let count_hits = |q: &str| {
                sqlite_impl::query_sync(
                    &state,
                    &dir,
                    &ws.0,
                    &allowed,
                    q,
                    RoostSearchOrder::Recent,
                    2,
                    160,
                    3000,
                    None,
                )
                .expect("query")
                .0
                .len()
            };
            assert_eq!(
                count_hits("keep unverified alpha"),
                1,
                "{mode}: u_keep must be preserved"
            );
            assert_eq!(
                count_hits("retract unverified beta"),
                0,
                "{mode}: suppressed u_retract must be deleted"
            );
            assert_eq!(
                count_hits("retract verified gamma"),
                0,
                "{mode}: suppressed v_retract must be deleted"
            );
            assert_eq!(
                count_hits("old edited delta"),
                0,
                "{mode}: old v_edit text must be deleted"
            );
            assert_eq!(
                count_hits("new edited epsilon"),
                1,
                "{mode}: new v_edit text must be indexed"
            );

            srv.abort();
            drop(std::fs::remove_dir_all(&dir));
        }
    }

    #[tokio::test]
    async fn stale_cancelled_worker_exit_never_clears_replacement_worker_handle() {
        let dir = temp_dir("stale-exit");
        let ws = "ws-stale-exit";
        let state = workspace_state(&dir, ws);

        // Simulate old worker A having been cancelled and its handle replaced by new worker B.
        let old_cancel = CancellationToken::new();
        old_cancel.cancel();

        let new_cancel = CancellationToken::new();
        let new_join = tokio::spawn(std::future::pending::<()>());
        *state.worker.lock().await = Some(WorkerHandle {
            id: 2,
            cancel: new_cancel.clone(),
            join: new_join,
        });
        state.progress.lock().building = true;

        assert!(
            try_exit_worker(&state, &dir, ws, 1, &old_cancel).await,
            "stale cancelled worker must return true to exit"
        );
        {
            let guard = state.worker.lock().await;
            assert!(
                guard.as_ref().is_some_and(|w| w.id == 2),
                "stale cancelled worker must NOT clear the replacement worker handle"
            );
            assert!(
                state.progress.lock().building,
                "stale cancelled worker must NOT clear replacement worker building flag"
            );
        }

        // Current cancelled worker still must not clear its own slot.
        new_cancel.cancel();
        assert!(try_exit_worker(&state, &dir, ws, 2, &new_cancel).await);
        {
            let guard = state.worker.lock().await;
            assert!(
                guard.is_some(),
                "cancelled worker must not clear stored handle"
            );
        }

        // Uncancelled owner with no pending snapshot clears its slot normally.
        let owner_cancel = CancellationToken::new();
        let owner_join = tokio::spawn(std::future::pending::<()>());
        let old_handle = state.worker.lock().await.replace(WorkerHandle {
            id: 3,
            cancel: owner_cancel.clone(),
            join: owner_join,
        });
        if let Some(h) = old_handle {
            h.join.abort();
        }
        assert!(try_exit_worker(&state, &dir, ws, 3, &owner_cancel).await);
        assert!(state.worker.lock().await.is_none());
        assert!(!state.progress.lock().building);

        drop(std::fs::remove_dir_all(&dir));
    }

    #[test]
    #[ignore = "run explicitly in release mode for 2k+10k scale benchmark"]
    fn benchmark_roost_search_scale_2k_plus_10k() {
        let dir = temp_dir("scale-bench");
        let ws = "ws-scale";
        let state = workspace_state(&dir, ws);
        let epoch = state.current_epoch();
        let small_sessions = 2_000usize;
        let big_turns = 10_000usize;
        let now = 1_764_600_000_000u64;

        let build_start = std::time::Instant::now();
        let mut allowed = HashSet::with_capacity(small_sessions + 1);

        // 2,000 regular sessions (10 turns each = 20,000 turns).
        for s in 0..small_sessions {
            let sid = format!("sess-{s:04}");
            allowed.insert(sid.clone());
            let mut entries = Vec::with_capacity(10);
            for t in 0..10 {
                let role = if t % 2 == 0 { "user" } else { "assistant" };
                let text = format!(
                    "Session {s} turn {t}: discussing architecture convergence and whenVisible room_expiry 对话搜索索引性能测试."
                );
                entries.push(make_entry(
                    &format!("m-{s}-{t}"),
                    role,
                    "2026-12-01T12:00:00Z",
                    json!([{ "type": "text", "text": text }]),
                ));
            }
            sqlite_impl::replace_session_guarded(
                &state,
                &dir,
                ws,
                &sid,
                10,
                now - (s as u64) * 1_000,
                now,
                &entries,
                &[],
                epoch,
                0,
            )
            .expect("small upsert");
        }

        // One giant 10,000-message session.
        let big_sid = "sess-giant-10k".to_owned();
        allowed.insert(big_sid.clone());
        let mut big_entries = Vec::with_capacity(big_turns);
        for t in 0..big_turns {
            let role = if t % 2 == 0 { "user" } else { "assistant" };
            let text = format!(
                "Giant turn {t}: needle-{t} checking whenVisible room_expiry and 对话搜索 performance under load."
            );
            big_entries.push(make_entry(
                &format!("big-{t}"),
                role,
                "2026-12-01T12:00:00Z",
                json!([{ "type": "text", "text": text }]),
            ));
        }
        let big_start = std::time::Instant::now();
        sqlite_impl::replace_session_guarded(
            &state,
            &dir,
            ws,
            &big_sid,
            big_turns as u64,
            now,
            now,
            &big_entries,
            &[],
            epoch,
            0,
        )
        .expect("giant upsert");
        let big_build_ms = big_start.elapsed().as_millis();
        let total_build_ms = build_start.elapsed().as_millis();

        let first_q = std::time::Instant::now();
        let (groups, _) = sqlite_impl::query_sync(
            &state,
            &dir,
            ws,
            &allowed,
            "needle-9999",
            RoostSearchOrder::Recent,
            2,
            160,
            now,
            None,
        )
        .expect("exact needle query");
        let first_query_ms = first_q.elapsed().as_millis();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].session_id, "sess-giant-10k");

        let broad_q = std::time::Instant::now();
        let (broad_groups, _) = sqlite_impl::query_sync(
            &state,
            &dir,
            ws,
            &allowed,
            "对话搜索",
            RoostSearchOrder::Relevant,
            2,
            160,
            now,
            None,
        )
        .expect("broad query");
        let broad_query_ms = broad_q.elapsed().as_millis();
        assert_eq!(broad_groups.len(), small_sessions + 1);

        // Incremental single-turn append on the 10k session (simulates streaming/sending while indexed).
        let inc_start = std::time::Instant::now();
        let new_turn = make_entry(
            "big-10000",
            "user",
            "2026-12-01T12:05:00Z",
            json!([{ "type": "text", "text": "live-append-token after 10k turns" }]),
        );
        sqlite_impl::patch_session_turns_guarded(
            &state,
            &dir,
            ws,
            &big_sid,
            (big_turns + 1) as u64,
            now + 1000,
            &[],
            &[],
            &[],
            &[new_turn],
            &[],
            epoch,
            0,
        )
        .expect("incremental append");
        let inc_append_ms = inc_start.elapsed().as_millis();

        let path = db_path(&dir, ws);
        let db_bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let wal_bytes = {
            let mut p = path.as_os_str().to_os_string();
            p.push("-wal");
            std::fs::metadata(Path::new(&p))
                .map(|m| m.len())
                .unwrap_or(0)
        };
        eprintln!(
            "ROOST_SCALE_BENCH sessions={} total_turns={} total_build_ms={total_build_ms} giant_10k_build_ms={big_build_ms} exact_query_ms={first_query_ms} broad_2k_query_ms={broad_query_ms} inc_append_10k_ms={inc_append_ms} db_bytes={db_bytes} wal_bytes={wal_bytes}",
            small_sessions + 1,
            small_sessions * 10 + big_turns
        );
        drop(std::fs::remove_dir_all(&dir));
    }

    #[cfg(feature = "sqlite-store")]
    #[tokio::test]
    async fn missing_local_roost_room_never_creates_room_on_sync() {
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, RepoError, RpcResult, ServerMessage, TxId,
            decode_json_body, encode_length_prefixed,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _, duplex};

        let created_rooms = Arc::new(Mutex::new(Vec::<String>::new()));
        let created_srv = Arc::clone(&created_rooms);
        let (client_io, server_io) = duplex(64 * 1024);
        let srv = tokio::spawn(async move {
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
                    ClientRequest::CreateRoom { room, .. } => {
                        created_srv.lock().push(room.id);
                        Ok(RpcResult::Ack {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            receiving_held: false,
                        })
                    }
                    ClientRequest::RoostRead { room, .. } => Err(RepoError::RoomNotFound(room)),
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

        let repo = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let dir = temp_dir("no-phantom-create");
        let ws = "ws-no-phantom";
        let ns = repo.namespace(ws, NamespaceConfig::default());
        let allowed = HashSet::from(["s-unopened-1".to_owned(), "s-unopened-2".to_owned()]);
        let times = HashMap::from([
            ("s-unopened-1".to_owned(), 1000),
            ("s-unopened-2".to_owned(), 2000),
        ]);
        let state = workspace_state(&dir, ws);

        let _ = kick_background_sync_and_read_status(
            &repo, &ns, &dir, ws, &allowed, &times, 5000, false, None,
        )
        .await
        .expect("kick");
        wait_worker_idle(&state, 10).await;

        assert!(
            created_rooms.lock().is_empty(),
            "roost search sync must never send CreateRoom for unopened sessions, got {:?}",
            *created_rooms.lock()
        );
        let status = sqlite_impl::read_status_sync(&state, &dir, ws, &allowed).expect("status");
        assert_eq!(status.unsynced_sessions, 2);
        assert_eq!(status.pending_sessions, 0);

        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
    }

    #[test]
    fn query_session_sync_returns_chronological_matches_and_indexing_state() {
        let dir = temp_dir("session-search");
        let ws = "ws-session-search";
        let state = workspace_state(&dir, ws);

        // Unindexed workspace returns Indexing rather than empty Ready ("No results").
        let before = sqlite_impl::query_session_sync(&state, &dir, ws, "s-1", "needle", 100)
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
        let unindexed =
            sqlite_impl::query_session_sync(&state, &dir, ws, "s-3", "needle", 100, None)
                .expect("query unindexed session");
        assert_eq!(unindexed.state, RoostSessionSearchState::Indexing);

        // Matches are chronological (oldest -> newest) and strictly scoped to s-1.
        let res = sqlite_impl::query_session_sync(&state, &dir, ws, "s-1", "needle", 100, None)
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
        let cjk = sqlite_impl::query_session_sync(&state, &dir, ws, "s-1", "中文定位", 100, None)
            .expect("cjk query");
        assert_eq!(cjk.matches.len(), 1);
        assert_eq!(cjk.matches[0].message_id, "m-early");

        let short_cjk = sqlite_impl::query_session_sync(&state, &dir, ws, "s-1", "短词", 100, None)
            .expect("short cjk query");
        assert_eq!(short_cjk.matches.len(), 1);
        assert_eq!(short_cjk.matches[0].message_id, "m-late");

        // Truncation cap is enforced accurately.
        let capped = sqlite_impl::query_session_sync(&state, &dir, ws, "s-1", "needle", 2, None)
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
            sqlite_impl::build_session_query_sql(&["\"needle\"".to_owned()], &[], "s-1", 100);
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
        let stale =
            sqlite_impl::query_session_sync(&state, &dir, ws, "s-1", "needle", 100, Some(7))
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
            sqlite_impl::query_session_sync(&state, &dir, ws, "s-1", "needle", 100, Some(3))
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
        let merged =
            sqlite_impl::query_session_sync(&state, &dir, ws, "s-1", "needle", 100, Some(3))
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
        let bot_only =
            sqlite_impl::query_session_sync(&state, &dir, ws, "s-1", "anchor", 100, Some(3))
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
            sqlite_impl::read_session_event_cursor_sync(&state, &dir, &ws.0, "s-1").is_err(),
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
            let _ = started_tx.send(());
            std::future::pending::<()>().await;
        });
        let _ = started_rx.await;
        handle.abort();
        let _ = handle.await;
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
                            RoostQuery::Headers { limit, .. } => {
                                st.headers_calls += 1;
                                let headers: Vec<Value> = st
                                    .turns
                                    .iter()
                                    .rev()
                                    .take(limit)
                                    .map(|(tid, _)| json!({ "header": { "turn_id": tid } }))
                                    .collect();
                                Ok(RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({
                                        "data": { "headers": headers, "has_more": false }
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
        let early = sqlite_impl::query_session_sync(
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

        let latest = sqlite_impl::query_session_sync(
            &state,
            &dir,
            &ws.0,
            sid,
            "step25",
            10,
            Some(known_cursor),
        )
        .expect("latest query");
        assert_eq!(latest.state, RoostSessionSearchState::Ready);
        assert_eq!(latest.matches.len(), 1);
        assert_eq!(latest.matches[0].message_id, "m-0149");

        let old_token = sqlite_impl::query_session_sync(
            &state,
            &dir,
            &ws.0,
            sid,
            "step01",
            10,
            Some(known_cursor),
        )
        .expect("old token query");
        assert_eq!(old_token.state, RoostSessionSearchState::Ready);
        assert!(old_token.matches.is_empty());

        srv_task.abort();
        drop(std::fs::remove_dir_all(&dir));
    }
}
