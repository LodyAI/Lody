#[cfg(test)]
mod cases {
    use super::super::admission::dispatchable_history_inputs;
    use super::super::*;
    use base64::engine::general_purpose::STANDARD;
    use lody_ports::MachineId;

    #[test]
    fn drain_finds_legacy_and_prepared_turns_and_does_not_advance_empty_queues() {
        use lody_ports::RpcTurnState;

        let hub = LoroEngineHub::in_memory(MachineId("m_drain".into()));
        let ws = WorkspaceId("ws".into());
        let sid = "drain";
        let (room, doc) = load_session_doc(&hub, &ws, sid).unwrap();
        let before = doc.oplog_vv();
        let history = doc.get_list("history");
        let user = |id: &str| {
            let map = history.push_container(LoroMap::new()).unwrap();
            map.insert("id", id).unwrap();
            map.insert("role", "user").unwrap();
            map
        };
        user("handled").insert("read", true).unwrap();
        let assistant = history.push_container(LoroMap::new()).unwrap();
        assistant.insert("role", "assistant").unwrap();
        append_streaming_text_item(&assistant, "text", &"x".repeat(128 * 1024)).unwrap();
        commit_session_doc_delta(&hub, &ws, &room, &doc, &before).unwrap();
        let pending = || {
            read_pending_loro_session_turns(&hub, &ws, sid)
                .unwrap()
                .into_iter()
                .map(|turn| turn.turn_id)
                .collect::<Vec<_>>()
        };
        let promote = || {
            mutate_loro_session_doc(
                &hub,
                &ws,
                sid,
                false,
                &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                    new_turn_id: "next".into(),
                    timestamp: "2026-01-01T00:00:00Z".into(),
                    now_ms: None,
                    expected_user_turn_id: None,
                },
                None,
            )
            .unwrap()
        };
        let head = hub.doc_version(&ws, &room).unwrap();
        assert!(pending().is_empty());
        assert_eq!(promote(), None);
        assert_eq!(hub.doc_version(&ws, &room).unwrap(), head);

        let before = doc.oplog_vv();
        user("legacy").insert("read", false).unwrap();
        user("seen").insert("status", "seen").unwrap();
        let prepared = user("prepared");
        prepared.insert("read", true).unwrap();
        prepared.insert("status", "prepared").unwrap();
        write_session_meta_entry(
            &hub,
            &ws,
            sid,
            true,
            &BTreeMap::from([("processingUserMsgId".into(), json!("prepared"))]),
        )
        .unwrap();
        let mq = doc.get_movable_list("mq");
        mq.push(json_to_loro_value(
            &json!({"task": "hold", "userTurnId": "draft", "paused": true}),
        ))
        .unwrap();
        mq.push(json_to_loro_value(
            &json!({"task": "go", "userTurnId": "queued"}),
        ))
        .unwrap();
        commit_session_doc_delta(&hub, &ws, &room, &doc, &before).unwrap();
        assert_eq!(pending(), ["legacy", "seen", "prepared"]);
        let state = |id| rpc_turn_state(&hub, &ws, sid, id).unwrap();
        assert_eq!(state("unrelated"), RpcTurnState::AwaitingHistory);
        assert_eq!(state("queued"), RpcTurnState::Queued);
        assert_eq!(promote().as_deref(), Some("queued"));
        assert_eq!(state("queued"), RpcTurnState::InHistory);
        assert_eq!(state("draft"), RpcTurnState::Queued);
        assert_eq!(pending(), ["legacy", "seen", "prepared", "queued"]);
        assert_eq!(promote(), None);
    }

    #[test]
    fn drain_recovers_activated_legacy_inputs_and_pending_steers_even_if_already_read() {
        let hub = LoroEngineHub::in_memory(MachineId("m_drain".into()));
        let ws = WorkspaceId("ws".into());
        for (sid, activation) in [
            ("latestUserMsgId", json!("task")),
            ("processingUserMsgId", json!("task")),
            ("steerTurnStatuses", json!({"task":"pending"})),
        ] {
            let (room, doc) = load_session_doc(&hub, &ws, sid).unwrap();
            let before = doc.oplog_vv();
            let user = doc
                .get_list("history")
                .push_container(LoroMap::new())
                .unwrap();
            user.insert("id", "task").unwrap();
            user.insert("role", "user").unwrap();
            user.insert("read", true).unwrap();
            if sid == "steerTurnStatuses" {
                user.insert("status", "pending_apply").unwrap();
            }
            commit_session_doc_delta(&hub, &ws, &room, &doc, &before).unwrap();
            let pending = || read_pending_loro_session_turns(&hub, &ws, sid).unwrap();
            assert!(pending().is_empty());
            write_session_meta_entry(
                &hub,
                &ws,
                sid,
                true,
                &BTreeMap::from([(sid.into(), activation)]),
            )
            .unwrap();
            assert!(
                matches!(pending().as_slice(), [turn] if turn.turn_id == "task"),
                "{sid}"
            );
            // A late activation and a stale copy cannot revive an input already offered to ACP.
            for status in ["processing", "delivery_unknown", "handled"] {
                update_loro_session_meta_fields(
                    &hub,
                    &ws,
                    sid,
                    &BTreeMap::from([("steerTurnStatuses".into(), json!({"task":status}))]),
                )
                .unwrap();
                assert!(pending().is_empty(), "{sid} {status}");
                assert_eq!(
                    rpc_turn_state(&hub, &ws, sid, "task").unwrap(),
                    lody_ports::RpcTurnState::Retired
                );
            }
        }
    }

    #[test]
    fn retrying_crash_recovery_sends_one_continuation_without_the_interrupted_text_or_files() {
        for is_roost in [false, true] {
            let hub = LoroEngineHub::in_memory(MachineId("m_continue".to_string()));
            let ws = WorkspaceId("ws_continue".to_string());
            let sid = "s_continue";
            let original = json!({
                "id":"old", "role":"user", "status":"stopped",
                "inputConfig":{
                    "agentConfigId":"agent-1","agentType":"custom-a", "cliType":"custom",
                    "mcpServerIds":["docs"],"modelId":"m","prompt":"original instruction",
                    "inputBlocks":[{"type":"text","text":"old command"},{"type":"local_attachment","fileName":"before.txt"}],
                    "_lodyDeliveryKind":"steer","issuePRMentions":[{"id":"issue-1"}]
                }
            });
            if is_roost {
                roost_append_raw_entry(&hub, &ws, sid, &original)
                    .expect("append previous user turn");
            } else {
                let (room, doc) = load_session_doc(&hub, &ws, sid).expect("open session");
                let before = doc.oplog_vv();
                let entry = doc
                    .get_list("history")
                    .push_container(LoroMap::new())
                    .expect("append");
                for (key, value) in original.as_object().expect("object") {
                    entry
                        .insert(key.as_str(), json_to_loro_value(value))
                        .expect("save previous user turn");
                }
                commit_session_doc_delta(&hub, &ws, &room, &doc, &before).expect("commit");
            }
            let op = LoroSessionDocMutation::AppendInterruptedContinuation {
                interrupted_turn_id: "old".to_string(),
                continuation_turn_id: "lody-continue-old".to_string(),
                user_id: Some("user-1".to_string()),
                text: "continue".to_string(),
                timestamp: "2026-01-01T00:00:00Z".to_string(),
            };
            for _ in 0..2 {
                mutate_loro_session_doc(&hub, &ws, sid, is_roost, &op, None).expect("recover");
            }
            let history = if is_roost {
                roost_read_raw_entries(&hub, &ws, sid)
            } else {
                read_loro_session_history_entries(&hub, &ws, sid)
            }
            .expect("read back");
            assert_eq!(history.len(), 2);
            assert_eq!(history[0]["inputConfig"], original["inputConfig"]);
            assert_eq!(history[1]["author"]["kind"], "system");
            let turns = dispatchable_history_inputs(&history, &json!({}), &ws.0);
            assert_eq!(turns.len(), 1);
            assert_eq!(
                turns[0].input_blocks,
                vec![json!({"type":"text","text":"continue"})]
            );
            assert_eq!(turns[0].prompt, "continue");
            assert_eq!(turns[0].mcp_server_ids, ["docs"]);
            assert_eq!(turns[0].model_id.as_deref(), Some("m"));
            let saved = &history[1]["inputConfig"];
            assert_eq!(saved["agentConfigId"], "agent-1");
            assert!(
                saved.get("issuePRMentions").is_none() && saved.get("_lodyDeliveryKind").is_none()
            );
        }
    }

    #[test]
    fn importing_or_syncing_history_cannot_submit_a_command_for_a_second_time() {
        let history = json!([
           {"role":"user","id":"draft","status":"prepared"},
           {"role":"user","id":"done","status":"pending"},
           {"role":"user","id":"done","status":"handled"},
           {"role":"user","id":"old","status":"pending"},
           {"role":"user","id":"late","status":"pending"},
           {"role":"user","id":"guide","status":"pending","inputConfig":{"_lodyDeliveryKind":"steer"}},
           {"role":"user","id":"builtin:a:old-session:turn:1","status":"pending"},
           {"role":"user","id":"send","status":"prepared"}
        ]);
        let mut meta = json!({
           "latestUserMsgId":"send", "missingHistoryUserMsgIds":{"late":true},
           "importFence":{"workspaceId":"here","turnIds":["old"]},
           "externalHistory":{"provider":{"cliType":"builtin","agentType":"a"},"sourceAcpSessionId":"old-session"}
        });
        let ids = |view: &Value, ws: &str| {
            dispatchable_history_inputs(history.as_array().expect("history"), view, ws)
                .into_iter()
                .map(|t| t.turn_id)
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(&meta, "here"), ["send"]);
        assert_eq!(ids(&meta, "other"), ["old", "send"]);
        meta["lastHandledUserMsgId"] = json!("send");
        assert!(ids(&meta, "here").is_empty());
        meta["processingUserMsgId"] = json!("draft");
        assert_eq!(ids(&meta, "here"), ["draft"]);
        meta["settledActivationUserMsgId"] = json!("draft");
        assert!(ids(&meta, "here").is_empty());
    }

    #[test]
    fn late_rpc_cannot_replay_a_retired_input_or_replace_a_stored_draft() {
        use lody_ports::RpcTurnState;
        let hub = LoroEngineHub::in_memory(MachineId("machine".to_string()));
        let ws = WorkspaceId("workspace".to_string());
        let sid = "s-rpc";
        let state = |id| rpc_turn_state(&hub, &ws, sid, id).expect("classify input");
        assert_eq!(state("timed-out"), RpcTurnState::AwaitingHistory);
        write_session_meta_entry(
            &hub,
            &ws,
            sid,
            true,
            &BTreeMap::from([
                ("historyBackend".into(), json!("roost")),
                ("lastMissingHistoryUserMsgId".into(), json!("legacy")),
                ("missingHistoryUserMsgIds".into(), json!({"timed-out":true})),
                (
                    "importFence".into(),
                    json!({"workspaceId":ws.0,"turnIds":["imported"]}),
                ),
            ]),
        )
        .expect("sync receipts after the offer");
        for (id, status) in [
            ("draft", "prepared"),
            ("done", "handled"),
            ("late", "pending_apply"),
        ] {
            roost_append_raw_entry(
                &hub,
                &ws,
                sid,
                &json!({
                    "id":id, "role":"user", "status":status,
                    "inputConfig":{"prompt":"stored text"}
                }),
            )
            .expect("sync stored row");
        }
        for id in ["timed-out", "legacy", "imported", "done"] {
            assert_eq!(state(id), RpcTurnState::Retired);
        }
        assert_eq!(state("draft"), RpcTurnState::InHistory);
        assert_eq!(state("fresh"), RpcTurnState::AwaitingHistory);
        assert!(
            read_pending_loro_session_turns(&hub, &ws, sid)
                .expect("read")
                .is_empty()
        );
        update_loro_session_meta_fields(
            &hub,
            &ws,
            sid,
            &BTreeMap::from([
                ("latestUserMsgId".into(), json!("draft")),
                ("steerTurnStatuses".into(), json!({"late":"pending"})),
            ]),
        )
        .expect("commit draft and refuse steer");
        let turns = read_pending_loro_session_turns(&hub, &ws, sid).expect("read");
        assert_eq!(
            turns.iter().map(|t| t.turn_id.as_str()).collect::<Vec<_>>(),
            ["draft", "late"]
        );
        assert_eq!(turns[0].prompt, "stored text");
    }

    #[test]
    fn a_completed_rpc_turn_cannot_replay_after_a_newer_turn_and_late_history() {
        use lody_ports::RpcTurnState;
        for is_roost in [false, true] {
            let hub = LoroEngineHub::in_memory(MachineId("machine".into()));
            let ws = WorkspaceId("workspace".into());
            let sid = "late-rpc";
            let backend = if is_roost { "roost" } else { "loro" };
            write_session_meta_entry(
                &hub,
                &ws,
                sid,
                true,
                &BTreeMap::from([("historyBackend".into(), json!(backend))]),
            )
            .expect("create session");
            let apply = |op| {
                mutate_loro_session_doc(&hub, &ws, sid, is_roost, &op, None).expect("store turn");
            };
            let state = || rpc_turn_state(&hub, &ws, sid, "x").expect("check RPC");
            assert_eq!(state(), RpcTurnState::AwaitingHistory);
            for id in ["x", "y"] {
                let assistant_id = format!("reply-{id}");
                apply(LoroSessionDocMutation::EnsureAssistantTurn {
                    assistant_id: assistant_id.clone(),
                    user_turn_id: id.into(),
                    timestamp: "2026-01-01T00:00:00Z".into(),
                    started_at: 10,
                    model_info: None,
                });
                apply(LoroSessionDocMutation::FinishAssistantTurn {
                    assistant_id,
                    ended_at: 20,
                    error_text: None,
                });
                // No user entry yet. The status write cannot attach to any row.
                apply(LoroSessionDocMutation::SetUserTurnStatus {
                    turn_id: id.into(),
                    status: "handled".into(),
                    mark_read: true,
                });
                update_loro_session_meta_fields(
                    &hub,
                    &ws,
                    sid,
                    &BTreeMap::from([("lastHandledUserMsgId".into(), json!(id))]),
                )
                .expect("advance receipt");
            }
            let before_sync = state();
            let late = json!({"id":"x","role":"user","status":"pending","inputConfig":{"prompt":"run once"}});
            if is_roost {
                roost_append_raw_entry(&hub, &ws, sid, &late).expect("sync user input");
            } else {
                let (room, doc) = load_session_doc(&hub, &ws, sid).expect("open session");
                let before = doc.oplog_vv();
                doc.get_list("history")
                    .push(json_to_loro_value(&late))
                    .expect("sync user input");
                commit_session_doc_delta(&hub, &ws, &room, &doc, &before).expect("commit");
            }
            let turns = read_pending_loro_session_turns(&hub, &ws, sid).expect("scan history");
            assert!(turns.is_empty(), "{backend} replayed a completed RPC");
            assert_eq!(state(), RpcTurnState::Retired);
            assert_eq!(before_sync, RpcTurnState::Retired);
        }
    }

    #[test]
    fn only_a_completed_assistant_retires_its_exact_input_and_not_a_continuation() {
        let history = [
            json!({"role":"assistant","id":"a","userTurnId":"old","finished":true}),
            json!({"role":"user","id":"old","status":"seen"}),
            json!({"role":"user","id":"other","status":"pending"}),
            json!({"role":"assistant","id":"b","userTurnId":"other","endedAt":0}),
            json!({"role":"assistant","id":"c","userTurnId":"live","finished":false}),
            json!({"role":"user","id":"live","status":"pending","finished":true}),
            json!({"role":"user","id":"lody-continue-old","status":"pending","finished":true}),
        ];
        let turns =
            dispatchable_history_inputs(&history, &json!({"processingUserMsgId":"live"}), "ws");
        assert_eq!(
            turns.iter().map(|t| t.turn_id.as_str()).collect::<Vec<_>>(),
            ["live", "lody-continue-old"]
        );
    }

    #[test]
    fn pending_turns_preserve_only_their_own_mcp_selection() {
        let turns = dispatchable_history_inputs(
            &[
                json!({ "role": "user", "id": "handled", "status": "handled", "inputConfig": {
                    "mcpServerIds": ["old"],
                }}),
                json!({ "role": "user", "id": "selected", "status": "pending", "inputConfig": {
                    "mcpServerIds": ["search", "docs"],
                }}),
                json!({ "role": "user", "id": "cleared", "status": "pending", "inputConfig": {
                    "mcpServerIds": [],
                }}),
            ],
            &json!({}),
            "ws",
        );
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].mcp_server_ids, ["search", "docs"]);
        assert!(turns[1].mcp_server_ids.is_empty());
    }

    #[test]
    fn live_command_successes_sync_once_without_output_but_diagnostics_survive() {
        let hub = LoroEngineHub::in_memory(MachineId("shell".into()));
        let ws = WorkspaceId("ws".into());
        for (roost, sid) in [(false, "legacy"), (true, "roost")] {
            let mutate = |op| {
                mutate_loro_session_doc(&hub, &ws, sid, roost, &op, None).unwrap();
            };
            mutate(LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "a1".into(),
                user_turn_id: "u1".into(),
                timestamp: "2026-01-01T00:00:00Z".into(),
                started_at: 1_000,
                model_info: None,
            });
            let cmd = "export TEST=1; git status";
            let tool = |id: &str, start: bool, code: i32| {
                LoroSessionDocMutation::UpsertAssistantToolCall {
                    assistant_id: "a1".into(),
                    tool_call_id: id.into(),
                    title: start.then(|| cmd.into()),
                    status: if start { "in_progress" } else { "completed" }.into(),
                    kind: start.then(|| "execute".into()),
                    raw_input: start.then(|| json!({"command":cmd,"cwd":"/example"})),
                    raw_output: (!start).then(|| {
                        json!({
                            "exit_code":code, "aggregated_output":format!("output-{id}")
                        })
                    }),
                    content: start.then(|| json!([{"type":"terminal","terminalId":id}])),
                    meta: None,
                    locations: vec![],
                    tool_name: start.then(|| "exec_command".into()),
                    permission_request: (id == "approved" && start)
                        .then(|| json!({"requestId":"req"})),
                    now_ms: if start { 1010 } else { 1020 },
                }
            };
            for (id, code) in [("ok", 0), ("approved", 0), ("error", 1), ("ok", 0)] {
                mutate(tool(id, true, code));
                mutate(tool(id, false, code));
            }
            // A provider's later description is not a duplicate of the shell command.
            mutate(tool("renamed", true, 0));
            mutate(tool("renamed", false, 0));
            let mut other = tool("renamed", false, 0);
            if let LoroSessionDocMutation::UpsertAssistantToolCall {
                title, raw_input, ..
            } = &mut other
            {
                *title = Some("Check working tree".into());
                *raw_input = Some(json!({"command":cmd}));
            }
            mutate(other);
            let entry = if roost {
                roost_read_stored_entries(&hub, &ws, sid)
                    .unwrap()
                    .remove(0)
                    .entry
            } else {
                let (_, doc) = load_session_doc(&hub, &ws, sid).unwrap();
                let ops = doc
                    .export_json_updates(&Default::default(), &doc.oplog_vv())
                    .unwrap();
                assert!(!serde_json::to_string(&ops).unwrap().contains("output-ok"));
                read_loro_session_history_entry(&hub, &ws, sid, "a1")
                    .unwrap()
                    .unwrap()
            };
            let items = entry["items"].as_array().unwrap();
            assert_eq!(items.len(), 4);
            assert_eq!(items[3]["title"], "Check working tree");
            assert_eq!(items[3]["rawInput"]["command"], cmd);
            assert_eq!(
                items[0],
                json!({
                    "type":"tool_call", "toolCallId":"ok","toolName":"exec_command","kind":"execute",
                    "status":"completed","title":"… git status","startedAtMs":1010,"endedAtMs":1020,
                })
            );
            assert_eq!(items[1]["permissionRequest"]["requestId"], "req");
            assert_eq!(
                items[1]["rawOutput"]["aggregated_output"],
                "output-approved"
            );
            assert_eq!(items[2]["rawInput"]["command"], cmd);
            assert_eq!(items[2]["rawOutput"]["aggregated_output"], "output-error");
        }
    }

    #[test]
    fn roost_pagination_reads_multiple_pages_and_upserts_via_edit_turn() {
        let hub = LoroEngineHub::in_memory(MachineId("m_roost_page".to_string()));
        let ws = WorkspaceId("ws_roost_page".to_string());
        let sid = "s_roost_page";
        // Cross 3 full pages of `ROOST_READ_PAGE_LIMIT` (256) to verify multi-page
        // header pagination, batch turn reads, and cross-page `RoostEditTurn` upsert
        // without seeding thousands of redundant turns.
        let total = roost::ROOST_READ_PAGE_LIMIT * 2 + 9;
        let target_idx = roost::ROOST_READ_PAGE_LIMIT * 2 + 4;
        let target_id = format!("turn-{target_idx:04}");

        let entries: Vec<Value> = (0..total)
            .map(|i| {
                json!({
                    "id": format!("turn-{i:04}"),
                    "role": "user",
                    "seq": i,
                })
            })
            .collect();
        roost::roost_seed_raw_entries_batch(&hub, &ws, sid, &entries)
            .expect("batch seed roost entries");

        let stored = roost_read_stored_entries(&hub, &ws, sid).expect("read all roost entries");
        assert_eq!(
            stored.len(),
            total,
            "roost_read_stored_entries must paginate across multiple pages without truncation"
        );
        let target_before = stored
            .iter()
            .find(|s| s.entry.get("id").and_then(Value::as_str) == Some(target_id.as_str()))
            .expect("entry on third page must be present");
        let original_turn_id = target_before.roost_turn_id.clone();
        let original_next_seq = roost_test_turn_next_seq(&hub, &ws, sid, &original_turn_id)
            .expect("read original next_seq");

        let updated = roost_upsert_raw_entry_with_seal(
            &hub,
            &ws,
            sid,
            &json!({
                "id": target_id,
                "role": "user",
                "seq": target_idx,
                "edited": true,
            }),
            false,
        )
        .expect("upsert entry on third page");

        assert_eq!(
            updated.roost_turn_id, original_turn_id,
            "upsert of entry on later page must take RoostEditTurn path, not create a duplicate turn"
        );
        let updated_next_seq = roost_test_turn_next_seq(&hub, &ws, sid, &updated.roost_turn_id)
            .expect("read updated next_seq");
        assert!(updated_next_seq > original_next_seq);

        let after = roost_read_stored_entries(&hub, &ws, sid).expect("re-read all entries");
        assert_eq!(after.len(), total, "upsert must not create duplicate entry");
        let matching: Vec<_> = after
            .iter()
            .filter(|s| s.entry.get("id").and_then(Value::as_str) == Some(target_id.as_str()))
            .collect();
        assert_eq!(matching.len(), 1);
        assert_eq!(matching[0].entry.get("edited"), Some(&json!(true)));
        assert_eq!(matching[0].roost_turn_id, original_turn_id);
    }

    #[test]
    fn roost_conditional_late_repair_updates_visible_status_and_rejects_sealed_and_stale_seq() {
        let hub = LoroEngineHub::in_memory(MachineId("m_roost_cas".to_string()));
        let ws = WorkspaceId("ws_roost_cas".to_string());
        let sid = "s_roost_cas";
        write_session_meta_entry(
            &hub,
            &ws,
            sid,
            true,
            &BTreeMap::from([
                ("id".to_string(), json!(sid)),
                ("machineId".to_string(), json!("m_roost_cas")),
                ("historyBackend".to_string(), json!("roost")),
                ("userId".to_string(), json!("u_roost")),
                ("cliType".to_string(), json!("custom")),
                ("agentType".to_string(), json!("ok")),
            ]),
        )
        .expect("seed roost meta");

        // 1. Unsealed pending turn repairs cleanly and updates visible status + read flag.
        roost_append_raw_entry(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "t_roost_open",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-01-01T00:00:01Z",
            }),
        )
        .expect("append open roost turn");
        let open_outcome = repair_user_turn_status_if_matches(
            &hub,
            &ws,
            sid,
            &lody_ports::LoroUserTurnStatusRepair {
                turn_id: "t_roost_open".to_string(),
                target_status: "handled".to_string(),
                mark_read: true,
                expected_machine_id: "m_roost_cas".to_string(),
                fallback_is_roost: true,
                expected_row_status: Some("pending".to_string()),
                exact_row_status: true,
                expected_turn_stamp: Some(json!("2026-01-01T00:00:01Z")),
                check_turn_stamp: true,
            },
        )
        .expect("repair unsealed roost turn");
        assert!(open_outcome.applied && open_outcome.is_roost);
        let stored_open = roost_read_stored_entries(&hub, &ws, sid)
            .expect("read open entries")
            .into_iter()
            .find(|s| s.entry.get("id").and_then(Value::as_str) == Some("t_roost_open"))
            .expect("open turn present");
        assert_eq!(stored_open.entry.get("status"), Some(&json!("handled")));
        assert_eq!(stored_open.entry.get("read"), Some(&json!(true)));

        // 2. Sealed pending turn must return `applied: false` and preserve original pending status.
        roost_append_raw_entry_with_seal(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "t_roost_sealed",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-01-01T00:00:02Z",
            }),
            true,
        )
        .expect("append sealed roost turn");
        let sealed_outcome = repair_user_turn_status_if_matches(
            &hub,
            &ws,
            sid,
            &lody_ports::LoroUserTurnStatusRepair {
                turn_id: "t_roost_sealed".to_string(),
                target_status: "handled".to_string(),
                mark_read: true,
                expected_machine_id: "m_roost_cas".to_string(),
                fallback_is_roost: true,
                expected_row_status: Some("pending".to_string()),
                exact_row_status: true,
                expected_turn_stamp: Some(json!("2026-01-01T00:00:02Z")),
                check_turn_stamp: true,
            },
        )
        .expect("sealed roost turn repair check");
        assert!(
            !sealed_outcome.applied && sealed_outcome.is_roost,
            "sealed Roost turn must not report applied=true"
        );
        let stored_sealed = roost_read_stored_entries(&hub, &ws, sid)
            .expect("read sealed entries")
            .into_iter()
            .find(|s| s.entry.get("id").and_then(Value::as_str) == Some("t_roost_sealed"))
            .expect("sealed turn present");
        assert!(
            roost_test_turn_sealed(&hub, &ws, sid, &stored_sealed.roost_turn_id)
                .expect("read sealed state")
        );
        assert_eq!(stored_sealed.entry.get("status"), Some(&json!("pending")));

        // 3. Stale `expected_next_seq` against the physical turn_id is rejected rather than
        // overwriting a subsequent edit, and conditional repair sees the new status.
        roost_append_raw_entry(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "t_roost_cas",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-01-01T00:00:03Z",
            }),
        )
        .expect("append cas roost turn");
        let initial_cas = roost_read_stored_entries(&hub, &ws, sid)
            .expect("read initial cas")
            .into_iter()
            .find(|s| s.entry.get("id").and_then(Value::as_str) == Some("t_roost_cas"))
            .expect("cas turn present");
        let initial_next_seq = roost_test_turn_next_seq(&hub, &ws, sid, &initial_cas.roost_turn_id)
            .expect("read initial cas next_seq");
        roost_upsert_raw_entry(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "t_roost_cas",
                "role": "user",
                "status": "canceled",
                "read": true,
                "timestamp": "2026-01-01T00:00:03Z",
            }),
        )
        .expect("concurrent cancel on roost turn");
        assert!(
            roost_test_edit_turn_at_seq(
                &hub,
                &ws,
                sid,
                "t_roost_cas",
                initial_next_seq,
                &json!({
                    "id": "t_roost_cas",
                    "role": "user",
                    "status": "handled",
                    "read": true,
                }),
            )
            .is_err(),
            "stale next_seq must be rejected by RoostEditTurn"
        );
        let cas_outcome = repair_user_turn_status_if_matches(
            &hub,
            &ws,
            sid,
            &lody_ports::LoroUserTurnStatusRepair {
                turn_id: "t_roost_cas".to_string(),
                target_status: "handled".to_string(),
                mark_read: true,
                expected_machine_id: "m_roost_cas".to_string(),
                fallback_is_roost: true,
                expected_row_status: Some("pending".to_string()),
                exact_row_status: true,
                expected_turn_stamp: Some(json!("2026-01-01T00:00:03Z")),
                check_turn_stamp: true,
            },
        )
        .expect("conditional repair after cancel");
        assert!(!cas_outcome.applied && cas_outcome.is_roost);
        let after_cas = roost_read_stored_entries(&hub, &ws, sid)
            .expect("read after cas")
            .into_iter()
            .find(|s| s.entry.get("id").and_then(Value::as_str) == Some("t_roost_cas"))
            .expect("cas turn present");
        assert_eq!(after_cas.entry.get("status"), Some(&json!("canceled")));
    }

    #[test]
    fn roost_conditional_late_repair_respects_foreign_owner_and_state_overlay() {
        let hub = LoroEngineHub::in_memory(MachineId("m_cross".to_string()));
        let ws = WorkspaceId("ws-cross-repair".to_string());
        // Canonical `{ws}:sh:{sid}`: protect foreign-authored primary turns & multi-segment overlays.
        let canon_sid = "sess-canon-guard";
        write_session_meta_entry(
            &hub,
            &ws,
            canon_sid,
            true,
            &BTreeMap::from([
                ("id".to_string(), json!(canon_sid)),
                ("machineId".to_string(), json!("m_cross")),
                ("historyBackend".to_string(), json!("roost")),
                ("userId".to_string(), json!("u_cross")),
                ("cliType".to_string(), json!("custom")),
                ("agentType".to_string(), json!("ok")),
            ]),
        )
        .expect("seed canonical meta");

        let foreign_owner_b64 = STANDARD.encode([0x42u8; 32]);
        roost_test_create_turn_with_owner(
            &hub,
            &ws,
            canon_sid,
            &foreign_owner_b64,
            &json!({
                "id": "t_foreign_open",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-01-01T00:00:03Z",
            }),
            false,
        )
        .expect("seed foreign unsealed turn");
        let foreign_outcome = repair_user_turn_status_if_matches(
            &hub,
            &ws,
            canon_sid,
            &lody_ports::LoroUserTurnStatusRepair {
                turn_id: "t_foreign_open".to_string(),
                target_status: "handled".to_string(),
                mark_read: true,
                expected_machine_id: "m_cross".to_string(),
                fallback_is_roost: true,
                expected_row_status: Some("pending".to_string()),
                exact_row_status: true,
                expected_turn_stamp: Some(json!("2026-01-01T00:00:03Z")),
                check_turn_stamp: true,
            },
        )
        .expect("foreign owner guard");
        assert!(!foreign_outcome.applied && foreign_outcome.is_roost);

        // Sealed local primary overlaid by a state segment stays untouched.
        roost_append_raw_entry_with_seal(
            &hub,
            &ws,
            canon_sid,
            &json!({
                "id": "t_overlay_cancel",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-01-01T00:00:04Z",
            }),
            true,
        )
        .expect("append sealed primary for overlay");
        roost_upsert_raw_entry_with_seal(
            &hub,
            &ws,
            canon_sid,
            &json!({
                "id": "t_overlay_cancel",
                "role": "user",
                "status": "canceled",
                "timestamp": "2026-01-01T00:00:04Z",
            }),
            false,
        )
        .expect("overlay canceled state segment");
        let overlay_outcome = repair_user_turn_status_if_matches(
            &hub,
            &ws,
            canon_sid,
            &lody_ports::LoroUserTurnStatusRepair {
                turn_id: "t_overlay_cancel".to_string(),
                target_status: "handled".to_string(),
                mark_read: true,
                expected_machine_id: "m_cross".to_string(),
                fallback_is_roost: true,
                expected_row_status: Some("pending".to_string()),
                exact_row_status: true,
                expected_turn_stamp: Some(json!("2026-01-01T00:00:04Z")),
                check_turn_stamp: true,
            },
        )
        .expect("state overlay guard");
        assert!(!overlay_outcome.applied && overlay_outcome.is_roost);

        let canon_entries = roost_read_raw_entries(&hub, &ws, canon_sid).expect("read canonical");
        assert_eq!(canon_entries[0]["status"], json!("pending"));
        assert_eq!(canon_entries[1]["status"], json!("canceled"));
    }

    #[test]
    fn roost_conditional_late_repair_rejects_concurrent_cancel_state_segment_at_cursor() {
        let hub = LoroEngineHub::in_memory(MachineId("m_cursor_race".to_string()));
        let ws = WorkspaceId("ws-cursor-race".to_string());
        let sid = "sess-cursor-race";
        write_session_meta_entry(
            &hub,
            &ws,
            sid,
            true,
            &BTreeMap::from([
                ("id".to_string(), json!(sid)),
                ("machineId".to_string(), json!("m_cursor_race")),
                ("historyBackend".to_string(), json!("roost")),
                ("userId".to_string(), json!("u_race")),
                ("cliType".to_string(), json!("custom")),
                ("agentType".to_string(), json!("ok")),
            ]),
        )
        .expect("seed race meta");

        let stored = roost_append_raw_entry_with_seal(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "t_race_cancel",
                "role": "user",
                "status": "pending",
                "read": false,
                "timestamp": "2026-01-01T00:00:05Z",
            }),
            false,
        )
        .expect("append unsealed race turn");
        let seq_before = roost_test_turn_next_seq(&hub, &ws, sid, &stored.roost_turn_id)
            .expect("read seq_before");
        let foreign_owner_b64 = STANDARD.encode([0x43u8; 32]);
        let request = lody_ports::LoroUserTurnStatusRepair {
            turn_id: "t_race_cancel".to_string(),
            target_status: "handled".to_string(),
            mark_read: true,
            expected_machine_id: "m_cursor_race".to_string(),
            fallback_is_roost: true,
            expected_row_status: Some("pending".to_string()),
            exact_row_status: true,
            expected_turn_stamp: Some(json!("2026-01-01T00:00:05Z")),
            check_turn_stamp: true,
        };

        // Inject a foreign writer's valid `lody-message-state` cancel segment right after
        // the initial projection read so `t_race_cancel`'s primary `next_seq` is unchanged
        // while the room event cursor advances.
        let outcome = roost_test_repair_with_after_read_hook(&hub, &ws, sid, &request, &mut || {
            roost_test_append_cancel_state_with_owner(
                &hub,
                &ws,
                sid,
                &foreign_owner_b64,
                "t_race_cancel",
                &json!({
                    "id": "t_race_cancel",
                    "role": "user",
                    "status": "canceled",
                    "read": true,
                    "timestamp": "2026-01-01T00:00:05Z",
                }),
            )?;
            Ok(())
        })
        .expect("cursor race must fail cleanly as unapplied");
        assert!(!outcome.applied && outcome.is_roost);

        let seq_after = roost_test_turn_next_seq(&hub, &ws, sid, &stored.roost_turn_id)
            .expect("read seq_after");
        assert_eq!(
            seq_after, seq_before,
            "stale event_cursor must reject write before mutating primary turn"
        );
        let visible = roost_read_raw_entries(&hub, &ws, sid).expect("read visible");
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0]["status"], json!("canceled"));
    }

    #[test]
    fn roost_conditional_late_repair_propagates_storage_errors_even_after_cursor_advance() {
        use loro_repo_types::{ProtectFailureKind, RepoError, RoostErrorKind};

        let hub = LoroEngineHub::in_memory(MachineId("m_err_prop".to_string()));
        let ws = WorkspaceId("ws-err-prop".to_string());
        let sid = "sess-err-prop";
        write_session_meta_entry(
            &hub,
            &ws,
            sid,
            true,
            &BTreeMap::from([
                ("id".to_string(), json!(sid)),
                ("machineId".to_string(), json!("m_err_prop")),
                ("historyBackend".to_string(), json!("roost")),
                ("userId".to_string(), json!("u_err")),
                ("cliType".to_string(), json!("custom")),
                ("agentType".to_string(), json!("ok")),
            ]),
        )
        .expect("seed meta");

        roost_append_raw_entry_with_seal(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "t_err_turn",
                "role": "user",
                "status": "pending",
                "read": false,
                "timestamp": "2026-01-01T00:00:06Z",
            }),
            false,
        )
        .expect("append turn");

        let foreign_owner_b64 = STANDARD.encode([0x44u8; 32]);
        let request = lody_ports::LoroUserTurnStatusRepair {
            turn_id: "t_err_turn".to_string(),
            target_status: "handled".to_string(),
            mark_read: true,
            expected_machine_id: "m_err_prop".to_string(),
            fallback_is_roost: true,
            expected_row_status: Some("pending".to_string()),
            exact_row_status: true,
            expected_turn_stamp: Some(json!("2026-01-01T00:00:06Z")),
            check_turn_stamp: true,
        };

        // Simulate post-write `commit_roost_head` Storage failure after room event_cursor changed:
        // must propagate `Internal` rather than converting into `applied: false` or `Unavailable`.
        let storage_err = roost_test_repair_with_conditional_write_override(
            &hub,
            &ws,
            sid,
            &request,
            &mut || {
                roost_test_append_cancel_state_with_owner(
                    &hub,
                    &ws,
                    sid,
                    &foreign_owner_b64,
                    "t_err_turn",
                    &json!({
                        "id": "t_err_turn",
                        "role": "user",
                        "status": "canceled",
                        "timestamp": "2026-01-01T00:00:06Z",
                    }),
                )?;
                Ok(())
            },
            &mut || Err(RepoError::Storage("commit_roost_head disk failure".into())),
        )
        .expect_err("storage error after cursor advance must propagate");
        assert_eq!(storage_err.kind, lody_ports::PortErrorKind::Internal);

        // Reset clean unsealed turn without cursor interference and check other error mappings.
        let sid2 = "sess-err-kinds";
        write_session_meta_entry(
            &hub,
            &ws,
            sid2,
            true,
            &BTreeMap::from([
                ("id".to_string(), json!(sid2)),
                ("machineId".to_string(), json!("m_err_prop")),
                ("historyBackend".to_string(), json!("roost")),
                ("userId".to_string(), json!("u_err")),
                ("cliType".to_string(), json!("custom")),
                ("agentType".to_string(), json!("ok")),
            ]),
        )
        .expect("seed meta 2");
        roost_append_raw_entry_with_seal(
            &hub,
            &ws,
            sid2,
            &json!({
                "id": "t_err_turn",
                "role": "user",
                "status": "pending",
                "read": false,
                "timestamp": "2026-01-01T00:00:06Z",
            }),
            false,
        )
        .expect("append turn 2");

        for repo_err in [
            RepoError::InvalidPatch("roost:stale: expected_next_seq mismatch".into()),
            RepoError::InvalidPatch("roost:conflict".into()),
            RepoError::InvalidPatch("roost:sealed: turn is already sealed".into()),
            RepoError::RoostError {
                kind: RoostErrorKind::Stale,
                message: "stale".into(),
            },
            RepoError::RoostError {
                kind: RoostErrorKind::Conflict,
                message: "conflict".into(),
            },
            RepoError::RoostError {
                kind: RoostErrorKind::Sealed,
                message: "sealed".into(),
            },
        ] {
            let res = roost_test_repair_with_conditional_write_override(
                &hub,
                &ws,
                sid2,
                &request,
                &mut || Ok(()),
                &mut || Err(repo_err.clone()),
            )
            .expect("explicit precondition mismatch returns applied: false");
            assert!(!res.applied && res.is_roost);
        }

        for (repo_err, expected_kind) in [
            (
                RepoError::InvalidPatch("invalid set value_json".into()),
                lody_ports::PortErrorKind::InvalidInput,
            ),
            (
                RepoError::ProtectionBlocked {
                    kind: ProtectFailureKind::UnknownKey,
                    message: "key missing".into(),
                },
                lody_ports::PortErrorKind::Forbidden,
            ),
            (
                RepoError::RoostError {
                    kind: RoostErrorKind::Unauthorized,
                    message: "unauthorized".into(),
                },
                lody_ports::PortErrorKind::Forbidden,
            ),
        ] {
            let err = roost_test_repair_with_conditional_write_override(
                &hub,
                &ws,
                sid2,
                &request,
                &mut || Ok(()),
                &mut || Err(repo_err.clone()),
            )
            .expect_err("non-precondition error must propagate");
            assert_eq!(err.kind, expected_kind);
        }
    }

    #[test]
    fn promote_pending_apply_user_turn_is_conditional_and_vetoed_by_progressed_copy() {
        let hub = LoroEngineHub::in_memory(MachineId("m_pa_cond".into()));
        let ws = WorkspaceId("ws-pa-cond".into());

        for (is_roost, sid) in [(false, "s-loro-pa"), (true, "s-roost-pa")] {
            mutate_loro_session_doc(
                &hub,
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::AppendUserTurn {
                    turn_id: "t-pa".to_string(),
                    user_id: "u1".to_string(),
                    author: None,
                    status: "pending_apply".to_string(),
                    text: "hello".to_string(),
                    items: None,
                    input_config: json!({ "prompt": "hello" }),
                    timestamp: "2026-12-13T00:00:00Z".to_string(),
                },
                None,
            )
            .expect("append pending_apply");

            let promoted = mutate_loro_session_doc(
                &hub,
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::PromotePendingApplyUserTurn {
                    turn_id: "t-pa".to_string(),
                },
                None,
            )
            .expect("conditional promote");
            assert_eq!(promoted.as_deref(), Some("promoted"));

            let second = mutate_loro_session_doc(
                &hub,
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::PromotePendingApplyUserTurn {
                    turn_id: "t-pa".to_string(),
                },
                None,
            )
            .expect("already pending must not rematch");
            assert_eq!(second, None);

            mutate_loro_session_doc(
                &hub,
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::SetUserTurnStatus {
                    turn_id: "t-pa".to_string(),
                    status: "handled".to_string(),
                    mark_read: true,
                },
                None,
            )
            .expect("mark handled");

            let after_handled = mutate_loro_session_doc(
                &hub,
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::PromotePendingApplyUserTurn {
                    turn_id: "t-pa".to_string(),
                },
                None,
            )
            .expect("handled must not regress");
            assert_eq!(after_handled, None);

            let entries = if is_roost {
                roost_read_raw_entries(&hub, &ws, sid).expect("read roost")
            } else {
                read_loro_session_history_entries(&hub, &ws, sid).expect("read loro")
            };
            assert_eq!(entries.len(), 1);
            assert_eq!(entries[0]["status"], "handled");
            assert_eq!(entries[0]["read"], true);
        }

        // Duplicate-copy veto in non-Roost Loro history: progressed earlier copy vetoes pending_apply canonical.
        let (room, doc) = load_session_doc(&hub, &ws, "s-loro-pa-dup").unwrap();
        let before = doc.oplog_vv();
        let history = doc.get_list("history");
        for status in ["processing", "pending_apply"] {
            let m = history.push_container(LoroMap::new()).unwrap();
            m.insert("id", "t-dup").unwrap();
            m.insert("role", "user").unwrap();
            m.insert("status", status).unwrap();
        }
        commit_session_doc_delta(&hub, &ws, &room, &doc, &before).unwrap();
        let vetoed = mutate_loro_session_doc(
            &hub,
            &ws,
            "s-loro-pa-dup",
            false,
            &LoroSessionDocMutation::PromotePendingApplyUserTurn {
                turn_id: "t-dup".to_string(),
            },
            None,
        )
        .expect("vetoed promote returns Ok");
        assert_eq!(vetoed, None);
    }

    #[test]
    fn set_user_turn_status_if_pending_apply_never_overwrites_other_status() {
        let hub = LoroEngineHub::in_memory(MachineId("m-1".to_string()));
        let ws = WorkspaceId("ws-pa-guard".to_string());
        for (sid, is_roost) in [("s-loro-guard", false), ("s-roost-guard", true)] {
            let apply = |m: &LoroSessionDocMutation| {
                mutate_loro_session_doc(&hub, &ws, sid, is_roost, m, None).unwrap()
            };
            let status = || {
                let entries = if is_roost {
                    roost_read_raw_entries(&hub, &ws, sid).unwrap()
                } else {
                    read_loro_session_history_entries(&hub, &ws, sid).unwrap()
                };
                let row = &entries[0];
                (
                    row["status"].as_str().unwrap().to_string(),
                    row["read"] == true,
                )
            };
            apply(&LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t-1".into(),
                user_id: "u-1".into(),
                author: None,
                status: "pending_apply".into(),
                text: "steer me".into(),
                items: None,
                input_config: json!({}),
                timestamp: "2026-12-23T00:00:00.000Z".into(),
            });
            let guard = LoroSessionDocMutation::SetUserTurnStatusIfPendingApply {
                turn_id: "t-1".into(),
                status: "processing".into(),
            };
            apply(&guard);
            assert_eq!(status(), ("processing".into(), true), "{sid}");
            apply(&LoroSessionDocMutation::SetUserTurnStatus {
                turn_id: "t-1".into(),
                status: "seen".into(),
                mark_read: true,
            });
            apply(&guard);
            assert_eq!(status(), ("seen".into(), true), "{sid}");
        }
    }

    #[test]
    fn map_v2_err_distinguishes_storage_conflict_auth_and_unsupported_errors() {
        use crate::hub::map_v2_err;
        use loro_repo_types::RoostErrorKind;

        assert_eq!(
            map_v2_err(RepoError::Storage("disk full".into())).kind,
            PortErrorKind::Internal
        );
        assert_eq!(
            map_v2_err(RepoError::Protocol("bad frame".into())).kind,
            PortErrorKind::Internal
        );
        assert_eq!(
            map_v2_err(RepoError::Unsupported("not enabled".into())).kind,
            PortErrorKind::CapabilityUnavailable
        );
        assert_eq!(
            map_v2_err(RepoError::RoostError {
                kind: RoostErrorKind::Stale,
                message: "stale".into(),
            })
            .kind,
            PortErrorKind::Conflict
        );
        assert_eq!(
            map_v2_err(RepoError::RoostError {
                kind: RoostErrorKind::Conflict,
                message: "conflict".into(),
            })
            .kind,
            PortErrorKind::Conflict
        );
        assert_eq!(
            map_v2_err(RepoError::RoostError {
                kind: RoostErrorKind::Sealed,
                message: "sealed".into(),
            })
            .kind,
            PortErrorKind::Conflict
        );
        assert_eq!(
            map_v2_err(RepoError::RoostError {
                kind: RoostErrorKind::Unauthorized,
                message: "denied".into(),
            })
            .kind,
            PortErrorKind::Forbidden
        );
        assert_eq!(
            map_v2_err(RepoError::RoostError {
                kind: RoostErrorKind::Invalid,
                message: "bad".into(),
            })
            .kind,
            PortErrorKind::InvalidInput
        );
        assert_eq!(
            map_v2_err(RepoError::RoostError {
                kind: RoostErrorKind::Pending,
                message: "pending".into(),
            })
            .kind,
            PortErrorKind::Unavailable
        );
        assert_eq!(
            map_v2_err(RepoError::CursorStale("cursor moved".into())).kind,
            PortErrorKind::Conflict
        );
    }

    #[test]
    fn roost_cas_retry_rereads_and_reapplies_delta_without_overwriting_concurrent_edit_or_seal() {
        let hub = LoroEngineHub::in_memory(MachineId("m_cas_retry".to_string()));
        let ws = WorkspaceId("ws-cas-retry".to_string());

        // 1. Concurrent in-place edit between read and write: CAS retry must re-read
        //    the concurrent text and re-apply our delta instead of overwriting.
        let sid_edit = "sess-cas-edit";
        roost_append_raw_entry_with_seal(
            &hub,
            &ws,
            sid_edit,
            &json!({
                "id": "a-1",
                "userTurnId": "u-1",
                "role": "assistant",
                "timestamp": "2026-12-14T00:00:00Z",
                "finished": false,
                "items": [{ "type": "text", "text": "hello" }],
                "fileDiff": [],
            }),
            false,
        )
        .expect("seed assistant turn");

        let mut hook_attempts = 0usize;
        let updated = roost_test_update_entry_with_after_read_hook(
            &hub,
            &ws,
            sid_edit,
            "a-1",
            |entry| {
                append_json_streaming_text(entry, "text", " world");
                true
            },
            &mut |attempt| {
                hook_attempts += 1;
                if attempt == 0 {
                    // Simulate another writer advancing next_seq before our CAS commit.
                    let _next = roost_test_edit_turn_at_seq(
                        &hub,
                        &ws,
                        sid_edit,
                        "a-1",
                        1,
                        &json!({
                            "id": "a-1",
                            "userTurnId": "u-1",
                            "role": "assistant",
                            "timestamp": "2026-12-14T00:00:00Z",
                            "finished": false,
                            "items": [{ "type": "text", "text": "hello [concurrent]" }],
                            "fileDiff": [],
                        }),
                    )?;
                }
                Ok(())
            },
        )
        .expect("CAS retry must succeed after re-reading concurrent edit");
        assert!(updated);
        assert_eq!(hook_attempts, 2, "must retry once after CAS conflict");
        let entries = roost_read_raw_entries(&hub, &ws, sid_edit).expect("read after edit retry");
        assert_eq!(
            entries[0]["items"][0]["text"], "hello [concurrent] world",
            "retry must preserve concurrent update and re-apply delta"
        );

        // 2. Concurrent primary seal between read and write: CAS retry must observe the
        //    sealed primary and fall back to a writer-scoped state segment without losing data.
        let sid_seal = "sess-cas-seal";
        roost_append_raw_entry_with_seal(
            &hub,
            &ws,
            sid_seal,
            &json!({
                "id": "a-2",
                "userTurnId": "u-2",
                "role": "assistant",
                "timestamp": "2026-12-14T00:00:01Z",
                "finished": false,
                "items": [{ "type": "text", "text": "part1" }],
                "fileDiff": [],
            }),
            false,
        )
        .expect("seed unsealed turn");

        let mut seal_attempts = 0usize;
        let updated_seal = roost_test_update_entry_with_after_read_hook(
            &hub,
            &ws,
            sid_seal,
            "a-2",
            |entry| {
                append_json_streaming_text(entry, "text", "+part2");
                true
            },
            &mut |attempt| {
                seal_attempts += 1;
                if attempt == 0 {
                    // Seal the primary directly via engine writer (bypassing session_doc_lock
                    // just like remote sync import).
                    let _next = roost_test_edit_turn_at_seq(
                        &hub,
                        &ws,
                        sid_seal,
                        "a-2",
                        1,
                        &json!({
                            "id": "a-2",
                            "userTurnId": "u-2",
                            "role": "assistant",
                            "timestamp": "2026-12-14T00:00:01Z",
                            "finished": false,
                            "items": [{ "type": "text", "text": "part1+sealed" }],
                            "fileDiff": [],
                        }),
                    )?;
                    let room = canonical_roost_room(&ws, sid_seal)?;
                    let stored = roost_read_stored_entries(&hub, &ws, sid_seal)?;
                    let turn_id_hex = stored[0].roost_turn_id.clone();
                    let next_seq = roost_test_turn_next_seq(&hub, &ws, sid_seal, &turn_id_hex)?;
                    let _res = hub.execute(loro_repo_engine::ClientRequest::RoostWriteBatch {
                        namespace: ws.0.clone(),
                        room,
                        owner_b64: hub.roost_owner_b64().to_string(),
                        writes: vec![loro_repo_types::RoostBatchWrite::Seal {
                            turn_id_hex,
                            expected_next_seq: next_seq,
                        }],
                        index_puts: Vec::new(),
                        expected_event_cursor: None,
                        expected_indexes: Vec::new(),
                        receipt_checks: Vec::new(),
                        commit_metadata: None,
                        derived_indexes: None,
                        exclusive: false,
                        writer: None,
                    })?;
                }
                Ok(())
            },
        )
        .expect("CAS retry must switch to state segment after concurrent seal");
        assert!(updated_seal);
        assert_eq!(seal_attempts, 2);
        let sealed_entries =
            roost_read_raw_entries(&hub, &ws, sid_seal).expect("read after seal retry");
        assert_eq!(sealed_entries[0]["items"][0]["text"], "part1+sealed+part2");

        // 3. Foreign-owner primary with concurrent foreign state update between read and write.
        let sid_foreign = "sess-cas-foreign";
        let foreign_owner_b64 = STANDARD.encode([0x55u8; 32]);
        roost_test_create_turn_with_owner(
            &hub,
            &ws,
            sid_foreign,
            &foreign_owner_b64,
            &json!({
                "id": "u-foreign",
                "role": "user",
                "status": "pending",
                "read": false,
                "timestamp": "2026-12-14T00:00:02Z",
            }),
            false,
        )
        .expect("seed foreign primary");

        let mut foreign_attempts = 0usize;
        let updated_foreign = roost_test_update_entry_with_after_read_hook(
            &hub,
            &ws,
            sid_foreign,
            "u-foreign",
            |entry| {
                if let Some(obj) = entry.as_object_mut() {
                    obj.insert("read".to_string(), json!(true));
                }
                true
            },
            &mut |attempt| {
                foreign_attempts += 1;
                if attempt == 0 {
                    let _state_tid = roost_test_append_cancel_state_with_owner(
                        &hub,
                        &ws,
                        sid_foreign,
                        &foreign_owner_b64,
                        "u-foreign",
                        &json!({
                            "id": "u-foreign",
                            "role": "user",
                            "status": "canceled",
                            "read": false,
                            "timestamp": "2026-12-14T00:00:02Z",
                        }),
                    )?;
                }
                Ok(())
            },
        )
        .expect("CAS retry must preserve concurrent foreign state update");
        assert!(updated_foreign);
        assert_eq!(foreign_attempts, 2);
        let foreign_entries =
            roost_read_raw_entries(&hub, &ws, sid_foreign).expect("read foreign after retry");
        assert_eq!(foreign_entries[0]["status"], "canceled");
        assert_eq!(foreign_entries[0]["read"], true);
    }

    #[test]
    fn roost_concurrent_session_writes_preserve_all_increments_without_lock_deadlock() {
        let hub = LoroEngineHub::in_memory(MachineId("m_roost_conc".to_string()));
        let ws = WorkspaceId("ws-roost-conc".to_string());
        let sid = "sess-roost-conc";
        write_session_meta_entry(
            &hub,
            &ws,
            sid,
            true,
            &BTreeMap::from([
                ("id".to_string(), json!(sid)),
                ("machineId".to_string(), json!("m_roost_conc")),
                ("historyBackend".to_string(), json!("roost")),
            ]),
        )
        .expect("init meta");
        mutate_loro_session_doc(
            &hub,
            &ws,
            sid,
            true,
            &LoroSessionDocMutation::AppendUserTurn {
                turn_id: "u-base".to_string(),
                user_id: "user-1".to_string(),
                author: None,
                status: "processing".to_string(),
                text: "start".to_string(),
                items: None,
                input_config: json!({ "prompt": "start" }),
                timestamp: "2026-12-14T00:00:00Z".to_string(),
            },
            None,
        )
        .expect("seed user turn");
        mutate_loro_session_doc(
            &hub,
            &ws,
            sid,
            true,
            &LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "a-base".to_string(),
                user_turn_id: "u-base".to_string(),
                timestamp: "2026-12-14T00:00:01Z".to_string(),
                started_at: 1_000,
                model_info: None,
            },
            None,
        )
        .expect("seed assistant turn");

        let text_writers = 4usize;
        let chunks_per_writer = 8usize;
        let tool_writers = 2usize;
        let tools_per_writer = 4usize;
        let total_threads = text_writers + tool_writers + 2;
        let barrier = std::sync::Barrier::new(total_threads);

        std::thread::scope(|s| {
            for writer_idx in 0..text_writers {
                let hub_ref = &hub;
                let ws_ref = &ws;
                let barrier_ref = &barrier;
                s.spawn(move || {
                    barrier_ref.wait();
                    for chunk_idx in 0..chunks_per_writer {
                        mutate_loro_session_doc(
                            hub_ref,
                            ws_ref,
                            sid,
                            true,
                            &LoroSessionDocMutation::AppendAssistantText {
                                assistant_id: "a-base".to_string(),
                                text: format!("|w{writer_idx}-c{chunk_idx}|"),
                            },
                            None,
                        )
                        .expect("concurrent append text must succeed");
                    }
                });
            }

            for writer_idx in 0..tool_writers {
                let hub_ref = &hub;
                let ws_ref = &ws;
                let barrier_ref = &barrier;
                s.spawn(move || {
                    barrier_ref.wait();
                    for tool_idx in 0..tools_per_writer {
                        mutate_loro_session_doc(
                            hub_ref,
                            ws_ref,
                            sid,
                            true,
                            &LoroSessionDocMutation::UpsertAssistantToolCall {
                                assistant_id: "a-base".to_string(),
                                tool_call_id: format!("tc-{writer_idx}-{tool_idx}"),
                                title: Some(format!("Tool {writer_idx}-{tool_idx}")),
                                status: "completed".to_string(),
                                kind: Some("read".to_string()),
                                raw_input: None,
                                raw_output: Some(json!({ "ok": true })),
                                content: None,
                                meta: None,
                                locations: Vec::new(),
                                tool_name: Some("Read".to_string()),
                                permission_request: None,
                                now_ms: 2_000 + tool_idx as u64,
                            },
                            None,
                        )
                        .expect("concurrent tool upsert must succeed");
                    }
                });
            }

            // Thread exercising queue.rs + write.rs lock boundaries (EnqueueMqMessage + PromoteFirstQueuedMessage).
            {
                let hub_ref = &hub;
                let ws_ref = &ws;
                let barrier_ref = &barrier;
                s.spawn(move || {
                    barrier_ref.wait();
                    mutate_loro_session_doc(
                        hub_ref,
                        ws_ref,
                        sid,
                        true,
                        &LoroSessionDocMutation::EnqueueMqMessage {
                            item: json!({
                                "userTurnId": "u-queued-conc",
                                "operationId": "queue:u-queued-conc",
                                "task": "queued under contention",
                                "userId": "user-1",
                            }),
                        },
                        None,
                    )
                    .expect("enqueue mq under contention");
                    let promoted = mutate_loro_session_doc(
                        hub_ref,
                        ws_ref,
                        sid,
                        true,
                        &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                            new_turn_id: "fallback-conc".to_string(),
                            timestamp: "2026-12-14T00:00:05Z".to_string(),
                            now_ms: Some(5_000),
                            expected_user_turn_id: None,
                        },
                        None,
                    )
                    .expect("promote queued message must not deadlock on session_doc_lock");
                    assert_eq!(promoted.as_deref(), Some("u-queued-conc"));
                });
            }

            // Thread exercising AppendUserTurn + direct roost_upsert_raw_entry concurrently.
            {
                let hub_ref = &hub;
                let ws_ref = &ws;
                let barrier_ref = &barrier;
                s.spawn(move || {
                    barrier_ref.wait();
                    let status = mutate_loro_session_doc(
                        hub_ref,
                        ws_ref,
                        sid,
                        true,
                        &LoroSessionDocMutation::AppendUserTurn {
                            turn_id: "u-direct-conc".to_string(),
                            user_id: "user-1".to_string(),
                            author: None,
                            status: "pending".to_string(),
                            text: "direct user turn".to_string(),
                            items: None,
                            input_config: json!({ "prompt": "direct user turn" }),
                            timestamp: "2026-12-14T00:00:06Z".to_string(),
                        },
                        None,
                    )
                    .expect("append user turn under contention");
                    assert_eq!(status.as_deref(), Some("pending"));
                    roost_upsert_raw_entry(
                        hub_ref,
                        ws_ref,
                        sid,
                        &json!({
                            "id": "notice-conc-1",
                            "role": "system",
                            "timestamp": "2026-12-14T00:00:07Z",
                            "items": [{ "type": "system_notice", "name": "info" }],
                        }),
                    )
                    .expect("direct roost_upsert_raw_entry under contention");
                });
            }
        });

        let entries = roost_read_raw_entries(&hub, &ws, sid).expect("read final roost entries");
        let assistant = entries
            .iter()
            .find(|e| e["id"] == "a-base")
            .expect("assistant entry present");
        let items = assistant["items"]
            .as_array()
            .expect("assistant items array");
        let combined_text: String = items
            .iter()
            .filter(|it| it["type"] == "text")
            .filter_map(|it| it["text"].as_str())
            .collect();
        for writer_idx in 0..text_writers {
            for chunk_idx in 0..chunks_per_writer {
                let marker = format!("|w{writer_idx}-c{chunk_idx}|");
                assert!(
                    combined_text.contains(&marker),
                    "missing concurrent text increment {marker} in {combined_text:?}"
                );
            }
        }
        for writer_idx in 0..tool_writers {
            for tool_idx in 0..tools_per_writer {
                let tcid = format!("tc-{writer_idx}-{tool_idx}");
                assert!(
                    items
                        .iter()
                        .any(|it| it["type"] == "tool_call" && it["toolCallId"] == tcid),
                    "missing concurrent tool call {tcid}"
                );
            }
        }
        assert!(
            entries.iter().any(|e| e["id"] == "u-queued-conc"),
            "promoted queued turn must be present in Roost history"
        );
        assert!(
            entries.iter().any(|e| e["id"] == "u-direct-conc"),
            "concurrently appended user turn must be present in Roost history"
        );
        assert!(
            entries.iter().any(|e| e["id"] == "notice-conc-1"),
            "direct roost_upsert_raw_entry notice must be present"
        );
    }

    #[test]
    fn finish_assistant_turn_error_preserves_pre_crash_streamed_text_item_separately() {
        for is_roost in [false, true] {
            let hub = LoroEngineHub::in_memory(MachineId("m-crash-text".to_string()));
            let ws = WorkspaceId("ws-crash-text".to_string());
            let sid = if is_roost {
                "s-crash-roost"
            } else {
                "s-crash-loro"
            };
            let backend = if is_roost { "roost" } else { "loro" };
            let fields = BTreeMap::from([
                ("machineId".to_string(), json!("m-crash-text")),
                ("historyBackend".to_string(), json!(backend)),
            ]);
            write_session_meta_entry(&hub, &ws, sid, true, &fields).expect("seed meta");

            mutate_loro_session_doc(
                &hub,
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::EnsureAssistantTurn {
                    assistant_id: "assistant-u-crash".to_string(),
                    user_turn_id: "u-crash".to_string(),
                    timestamp: "2026-12-14T00:00:00Z".to_string(),
                    started_at: 1000,
                    model_info: None,
                },
                None,
            )
            .expect("ensure assistant");
            mutate_loro_session_doc(
                &hub,
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::AppendAssistantText {
                    assistant_id: "assistant-u-crash".to_string(),
                    text: "Synthetic output before the agent crash.".to_string(),
                },
                None,
            )
            .expect("append pre-crash text");
            mutate_loro_session_doc(
                &hub,
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::FinishAssistantTurn {
                    assistant_id: "assistant-u-crash".to_string(),
                    ended_at: 2000,
                    error_text: Some(
                        "ACP process exited unexpectedly (code: Some(17))".to_string(),
                    ),
                },
                None,
            )
            .expect("finish assistant with crash error");

            let entries = if is_roost {
                roost_read_raw_entries(&hub, &ws, sid).expect("read roost")
            } else {
                read_loro_session_history_entries(&hub, &ws, sid).expect("read loro")
            };
            let assistant = entries
                .iter()
                .find(|e| e["id"] == "assistant-u-crash")
                .expect("assistant entry present");
            let items = assistant["items"].as_array().expect("items array");
            assert_eq!(
                items.len(),
                2,
                "backend={backend}: crash error must not merge into streamed text item: {items:?}"
            );
            assert_eq!(items[0]["type"], "text");
            assert_eq!(items[0]["text"], "Synthetic output before the agent crash.");
            assert_eq!(items[1]["type"], "text");
            assert_eq!(
                items[1]["text"],
                "ACP process exited unexpectedly (code: Some(17))"
            );
        }
    }

    #[test]
    fn append_user_turn_and_mq_promotion_preserve_image_attachment_items() {
        for is_roost in [false, true] {
            let hub = LoroEngineHub::in_memory(MachineId("m-att-items".to_string()));
            let ws = WorkspaceId("ws-att-items".to_string());
            let sid = if is_roost {
                "s-att-roost"
            } else {
                "s-att-loro"
            };
            let backend = if is_roost { "roost" } else { "loro" };
            let fields = BTreeMap::from([
                ("machineId".to_string(), json!("m-att-items")),
                ("historyBackend".to_string(), json!(backend)),
                ("isArchived".to_string(), json!(false)),
            ]);
            use lody_ports::DataPlaneSyncPort as _;
            hub.create_loro_session_meta(&ws, sid, &fields)
                .expect("create meta");

            let img_block = json!({
                "type": "image",
                "imageId": "img-remote-1",
                "mimeType": "image/png",
                "fileName": "chart.png",
                "sizeBytes": 128,
                "storageSessionId": sid,
                "transport": "r2",
            });
            mutate_loro_session_doc(
                &hub,
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::AppendUserTurn {
                    turn_id: "u-direct-img".to_string(),
                    user_id: "u1".to_string(),
                    author: None,
                    status: "pending".to_string(),
                    text: "inspect chart".to_string(),
                    items: Some(vec![
                        json!({ "type": "text", "text": "inspect chart" }),
                        img_block.clone(),
                    ]),
                    input_config: json!({
                        "prompt": "inspect chart",
                        "inputBlocks": [img_block.clone()],
                    }),
                    timestamp: "2026-12-15T00:00:00Z".to_string(),
                },
                None,
            )
            .expect("append direct turn with image");

            mutate_loro_session_doc(
                &hub,
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::EnqueueMqMessage {
                    item: json!({
                        "task": "queued with image",
                        "userTurnId": "u-queued-img",
                        "operationId": "op-queued-img",
                        "userId": "u1",
                        "acpSessionConfig": {
                            "prompt": "queued with image",
                            "inputBlocks": [img_block],
                        },
                        "paused": false,
                        "createdAt": 1_000,
                    }),
                },
                None,
            )
            .expect("enqueue mq message with image");

            let promoted = mutate_loro_session_doc(
                &hub,
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                    new_turn_id: "fallback".to_string(),
                    timestamp: "2026-12-15T00:00:01Z".to_string(),
                    now_ms: Some(2_000),
                    expected_user_turn_id: None,
                },
                None,
            )
            .expect("promote mq message");
            assert_eq!(promoted.as_deref(), Some("u-queued-img"));

            let entries = if is_roost {
                roost_read_raw_entries(&hub, &ws, sid).expect("read roost")
            } else {
                read_loro_session_history_entries(&hub, &ws, sid).expect("read loro")
            };

            for (turn_id, expected_text) in [
                ("u-direct-img", "inspect chart"),
                ("u-queued-img", "queued with image"),
            ] {
                let entry = entries
                    .iter()
                    .find(|e| e["id"] == turn_id)
                    .unwrap_or_else(|| panic!("backend={backend}: missing {turn_id}"));
                let items = entry["items"].as_array().expect("items array");
                assert_eq!(
                    items.len(),
                    2,
                    "backend={backend}, turn={turn_id}: expected [text, image], got {items:?}"
                );
                assert_eq!(items[0]["type"], "text");
                assert_eq!(items[0]["text"], expected_text);
                assert_eq!(items[1]["type"], "image");
                assert_eq!(items[1]["imageId"], "img-remote-1");
            }
        }
    }

    #[test]
    fn withdraw_mq_message_removes_queued_entry_and_refuses_promoted_or_processing() {
        for is_roost in [false, true] {
            let backend = if is_roost { "roost" } else { "loro" };
            let hub = LoroEngineHub::in_memory(MachineId(format!("m-withdraw-{backend}")));
            let ws = WorkspaceId("ws-withdraw".to_string());
            let sid = &format!("s-withdraw-{backend}");
            hub.ensure_room(
                &ws,
                &RoomKey::doc(format!("session-{sid}")),
                BTreeMap::from([
                    ("history".to_string(), DocRootContainerKind::List),
                    ("mq".to_string(), DocRootContainerKind::MovableList),
                    ("meta".to_string(), DocRootContainerKind::Map),
                ]),
            )
            .expect("ensure session doc");
            let fields = BTreeMap::from([
                (
                    "machineId".to_string(),
                    json!(format!("m-withdraw-{backend}")),
                ),
                ("historyBackend".to_string(), json!(backend)),
            ]);
            write_session_meta_entry(&hub, &ws, sid, true, &fields).expect("seed meta");

            let res1 = mutate_loro_session_doc(
                &hub,
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::EnqueueMqMessage {
                    item: json!({
                        "userTurnId": "u-auto-1",
                        "operationId": "rcpt-1",
                        "task": "automation resume 1",
                        "userId": "user-1",
                    }),
                },
                None,
            )
            .expect("enqueue 1");
            assert!(res1.is_some());

            let res2 = mutate_loro_session_doc(
                &hub,
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::EnqueueMqMessage {
                    item: json!({
                        "userTurnId": "u-auto-2",
                        "operationId": "rcpt-2",
                        "task": "automation resume 2",
                        "userId": "user-1",
                    }),
                },
                None,
            )
            .expect("enqueue 2");
            assert!(res2.is_some());

            // Withdraw unpromoted item 1 -> succeeds and leaves item 2 untouched.
            let w1 = mutate_loro_session_doc(
                &hub,
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::WithdrawMqMessage {
                    operation_id: "rcpt-1".to_string(),
                    turn_id: "u-auto-1".to_string(),
                },
                None,
            )
            .expect("withdraw unpromoted");
            assert_eq!(w1.as_deref(), Some("withdrawn"));

            // Withdrawing again is idempotent (None).
            let w1_again = mutate_loro_session_doc(
                &hub,
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::WithdrawMqMessage {
                    operation_id: "rcpt-1".to_string(),
                    turn_id: "u-auto-1".to_string(),
                },
                None,
            )
            .expect("withdraw second time");
            assert_eq!(w1_again, None);

            // Promote item 2; once promoted, WithdrawMqMessage must refuse (None).
            let promoted = mutate_loro_session_doc(
                &hub,
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                    new_turn_id: "fallback".to_string(),
                    timestamp: "2026-12-15T00:00:01Z".to_string(),
                    now_ms: Some(1_000),
                    expected_user_turn_id: None,
                },
                None,
            )
            .expect("promote item 2");
            assert_eq!(promoted.as_deref(), Some("u-auto-2"));

            let w2 = mutate_loro_session_doc(
                &hub,
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::WithdrawMqMessage {
                    operation_id: "rcpt-2".to_string(),
                    turn_id: "u-auto-2".to_string(),
                },
                None,
            )
            .expect("withdraw promoted");
            assert_eq!(
                w2, None,
                "backend={backend}: promoted item must never be withdrawn"
            );
        }
    }

    #[test]
    fn roost_empty_pending_cache_is_never_used_for_encrypted_workspaces() {
        let hub = LoroEngineHub::in_memory(MachineId("m-roost-enc".to_string()));
        let ws = WorkspaceId("ws-roost-enc".to_string());
        let sid = "s-roost-enc";
        write_session_meta_entry(
            &hub,
            &ws,
            sid,
            true,
            &BTreeMap::from([("historyBackend".to_string(), json!("roost"))]),
        )
        .expect("seed meta");
        roost_append_raw_entry(
            &hub,
            &ws,
            sid,
            &json!({ "id": "u-done", "role": "user", "status": "handled", "read": true }),
        )
        .expect("seed handled turn");
        read_pending_loro_session_turns(&hub, &ws, sid).expect("plain read");
        assert_eq!(hub.roost_empty_pending.len(), 1);

        // A verified turn may appear here without a new event or metadata change.
        hub.record_declarative_keyring_v0(
            &ws,
            [1; 32],
            [2; 32],
            Default::default(),
            Default::default(),
            Default::default(),
        );
        roost_test_take_projection_count();
        for _ in 0..2 {
            read_pending_loro_session_turns(&hub, &ws, sid).expect("encrypted read");
            assert_eq!(roost_test_take_projection_count(), 1);
        }
        assert_eq!(hub.roost_empty_pending.len(), 0);
    }

    #[test]
    fn roost_empty_pending_cache_skips_idle_and_invalidates_on_every_wake() {
        let dir = tempfile::tempdir().expect("tempdir");
        let ws = WorkspaceId("ws-roost-idle".to_string());
        let sid = "s-roost-idle";
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId("m-roost-idle".to_string()))
            .expect("hub");
        write_session_meta_entry(
            &hub,
            &ws,
            sid,
            true,
            &BTreeMap::from([
                ("historyBackend".to_string(), json!("roost")),
                ("latestUserMsgId".to_string(), json!("u-done")),
                ("lastHandledUserMsgId".to_string(), json!("u-done")),
            ]),
        )
        .expect("seed meta");
        roost_append_raw_entry(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "u-done",
                "role": "user",
                "status": "handled",
                "read": true,
                "inputConfig": {"prompt": "done"}
            }),
        )
        .expect("seed handled turn");

        // 1. First read populates the cache with a single full projection.
        roost_test_take_projection_count();
        assert!(
            read_pending_loro_session_turns(&hub, &ws, sid)
                .expect("initial read")
                .is_empty()
        );
        assert_eq!(roost_test_take_projection_count(), 1);
        assert_eq!(hub.roost_empty_pending.len(), 1);

        // 2. Repeated idle poll skips full room projection entirely.
        assert!(
            read_pending_loro_session_turns(&hub, &ws, sid)
                .expect("cached idle read")
                .is_empty()
        );
        assert_eq!(roost_test_take_projection_count(), 0);

        // 3. A user turn arriving BEFORE `:meta` advances Roost event_cursor -> immediate scan, no miss.
        roost_append_raw_entry(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "u-before-meta",
                "role": "user",
                "status": "pending",
                "inputConfig": {"prompt": "arrived before meta"}
            }),
        )
        .expect("write turn before meta");
        let pending = read_pending_loro_session_turns(&hub, &ws, sid).expect("scan new turn");
        assert_eq!(
            pending
                .iter()
                .map(|t| t.turn_id.as_str())
                .collect::<Vec<_>>(),
            vec!["u-before-meta"]
        );
        assert_eq!(roost_test_take_projection_count(), 0);
        assert_eq!(hub.roost_empty_pending.len(), 1);

        // 4. Completing that turn re-caches empty; repeating stays empty and never duplicates.
        roost_upsert_raw_entry(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "u-before-meta",
                "role": "user",
                "status": "handled",
                "read": true,
                "inputConfig": {"prompt": "arrived before meta"}
            }),
        )
        .expect("mark handled");
        assert!(
            read_pending_loro_session_turns(&hub, &ws, sid)
                .expect("re-scan after completion")
                .is_empty()
        );
        assert_eq!(roost_test_take_projection_count(), 0);
        assert!(
            read_pending_loro_session_turns(&hub, &ws, sid)
                .expect("idle after completion")
                .is_empty()
        );
        assert_eq!(roost_test_take_projection_count(), 0);

        // 5. Updating `:meta` invalidates the cached stamp even with unchanged Roost cursor.
        write_session_meta_entry(
            &hub,
            &ws,
            sid,
            true,
            &BTreeMap::from([
                ("historyBackend".to_string(), json!("roost")),
                ("latestUserMsgId".to_string(), json!("u-meta-wake")),
                ("lastHandledUserMsgId".to_string(), json!("u-done")),
            ]),
        )
        .expect("update meta");
        assert!(
            read_pending_loro_session_turns(&hub, &ws, sid)
                .expect("rescan after meta update")
                .is_empty()
        );
        assert_eq!(roost_test_take_projection_count(), 0);

        // 6. Updating control doc invalidates the cached stamp even with unchanged Roost cursor and meta.
        let (room, control) = load_session_doc(&hub, &ws, sid).expect("load control");
        let before_vv = control.oplog_vv();
        control
            .get_map("other")
            .insert("k", "v")
            .expect("edit control");
        commit_session_doc_delta(&hub, &ws, &room, &control, &before_vv).expect("commit control");
        assert!(
            read_pending_loro_session_turns(&hub, &ws, sid)
                .expect("rescan after control edit")
                .is_empty()
        );
        assert_eq!(roost_test_take_projection_count(), 0);

        // 7. Reopening the hub (process restart) starts with an empty cache and scans on first call.
        drop(hub);
        let reopened = LoroEngineHub::open_dir(dir.path(), MachineId("m-roost-idle".to_string()))
            .expect("reopen hub");
        assert_eq!(reopened.roost_empty_pending.len(), 0);
        assert!(
            read_pending_loro_session_turns(&reopened, &ws, sid)
                .expect("first scan after restart")
                .is_empty()
        );
        assert_eq!(roost_test_take_projection_count(), 1);
        assert!(
            read_pending_loro_session_turns(&reopened, &ws, sid)
                .expect("second idle scan after restart")
                .is_empty()
        );
        assert_eq!(roost_test_take_projection_count(), 0);

        // 8. Cache stays bounded at 512 entries.
        for i in 0..530 {
            let s = format!("s-cap-{i}");
            write_session_meta_entry(
                &reopened,
                &ws,
                &s,
                true,
                &BTreeMap::from([("historyBackend".to_string(), json!("roost"))]),
            )
            .expect("seed cap meta");
            roost_append_raw_entry(
                &reopened,
                &ws,
                &s,
                &json!({"id": "u0", "role": "user", "status": "handled", "read": true}),
            )
            .expect("seed cap turn");
            assert!(
                read_pending_loro_session_turns(&reopened, &ws, &s)
                    .expect("cap scan")
                    .is_empty()
            );
        }
        assert_eq!(reopened.roost_empty_pending.len(), 512);
    }

    #[test]
    fn roost_pending_scan_uses_incremental_delta_across_cursor_advances() {
        let hub = LoroEngineHub::in_memory(MachineId("m-roost-inc".to_string()));
        let ws = WorkspaceId("ws-roost-inc".to_string());
        let sid = "s-roost-inc";
        let set_meta = |latest: &str, handled: &str| {
            write_session_meta_entry(
                &hub,
                &ws,
                sid,
                true,
                &BTreeMap::from([
                    ("historyBackend".to_string(), json!("roost")),
                    ("latestUserMsgId".to_string(), json!(latest)),
                    ("lastHandledUserMsgId".to_string(), json!(handled)),
                ]),
            )
            .expect("write meta");
        };
        set_meta("u-seed-19", "u-seed-19");
        for i in 0..20 {
            roost_append_raw_entry_with_seal(
                &hub,
                &ws,
                sid,
                &json!({
                    "id": format!("u-seed-{i}"),
                    "role": "user",
                    "status": "handled",
                    "read": true,
                    "inputConfig": {"prompt": format!("seed {i}")}
                }),
                true,
            )
            .expect("seed user");
        }
        // Seed one read=true, status=None user turn to verify meta-only wake.
        roost_append_raw_entry_with_seal(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "u-read-no-status",
                "role": "user",
                "read": true,
                "inputConfig": {"prompt": "read no status"}
            }),
            true,
        )
        .expect("seed u-read-no-status");
        // Seed an assistant turn that already completed a late-arriving user turn.
        roost_append_raw_entry_with_seal(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "a-early",
                "role": "assistant",
                "userTurnId": "u-late-after-reply",
                "finished": true
            }),
            true,
        )
        .expect("seed early assistant");

        let pending_ids = || {
            read_pending_loro_session_turns(&hub, &ws, sid)
                .expect("read pending")
                .into_iter()
                .map(|t| t.turn_id)
                .collect::<Vec<_>>()
        };

        // Cold scan performs exactly 1 full projection and seeds incremental state.
        roost_test_take_projection_count();
        assert!(pending_ids().is_empty());
        assert_eq!(roost_test_take_projection_count(), 1);

        // 1. New pending user turn arrives before :meta -> returned with 0 full projections.
        roost_append_raw_entry_with_seal(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "u-new",
                "role": "user",
                "status": "pending",
                "inputConfig": {"prompt": "hello"}
            }),
            true,
        )
        .expect("append u-new");
        assert_eq!(pending_ids(), vec!["u-new"]);
        assert_eq!(
            roost_test_take_projection_count(),
            0,
            "new user turn must use incremental delta instead of full projection"
        );

        // 2. Streaming assistant reply (unfinished) keeps u-new pending with 0 full projections.
        roost_append_raw_entry_with_seal(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "a-new",
                "role": "assistant",
                "userTurnId": "u-new",
                "finished": false,
                "items": [{"type": "text", "text": "partial"}]
            }),
            true,
        )
        .expect("append streaming assistant");
        assert_eq!(pending_ids(), vec!["u-new"]);
        assert_eq!(
            roost_test_take_projection_count(),
            0,
            "streaming assistant append must not trigger full projection"
        );

        // 3. State segment marks assistant finished -> u-new retired with 0 full projections.
        roost_upsert_raw_entry(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "a-new",
                "role": "assistant",
                "userTurnId": "u-new",
                "finished": true,
                "items": [{"type": "text", "text": "done"}]
            }),
        )
        .expect("finish assistant via upsert");
        assert!(pending_ids().is_empty());
        assert_eq!(
            roost_test_take_projection_count(),
            0,
            "assistant finish state segment must not trigger full projection"
        );

        // 4. Late-arriving user turn already completed by a-early -> empty, 0 full projections.
        roost_append_raw_entry_with_seal(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "u-late-after-reply",
                "role": "user",
                "status": "pending",
                "inputConfig": {"prompt": "late"}
            }),
            true,
        )
        .expect("append late user turn");
        assert!(pending_ids().is_empty());
        assert_eq!(
            roost_test_take_projection_count(),
            0,
            "late user turn already completed must not trigger full projection"
        );

        // 5. :meta-only wake referencing an existing status=None, read=true user turn.
        set_meta("u-read-no-status", "u-seed-19");
        assert_eq!(pending_ids(), vec!["u-read-no-status"]);
        assert_eq!(
            roost_test_take_projection_count(),
            0,
            "meta-only wake must point-read target turn instead of full projection"
        );
    }
}

#[cfg(test)]
mod meta;
