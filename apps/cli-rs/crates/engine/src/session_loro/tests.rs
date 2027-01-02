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
        assert!(lody_ports::DataPlaneSyncPort::has_session_mq_rows(&hub, &ws, sid).unwrap());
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
    fn meta_session_info_parses_local_worktree_branch_and_routing_fields() {
        let mut fields = serde_json::Map::new();
        fields.insert("machineId".into(), json!("m1"));
        fields.insert("userId".into(), json!("user-1"));
        fields.insert(
            "project".into(),
            json!({
                "kind": "local",
                "localProjectId": "local-project-abc123",
                "path": "/tmp/proj",
                "useWorktree": true,
                "branch": "main",
            }),
        );
        fields.insert("isWorktree".into(), json!(true));
        fields.insert("baseBranch".into(), json!("main"));
        fields.insert("branchName".into(), json!("session/s-wt-1"));
        fields.insert("parentSessionId".into(), json!("s-parent"));
        fields.insert("repoFullName".into(), json!("LodyAI/Lody"));
        fields.insert("deleted".into(), json!(true));

        let parsed = parse_meta_session_info("s-wt-1", &fields);
        assert_eq!(parsed.project_kind.as_deref(), Some("local"));
        assert_eq!(
            parsed.local_project_id.as_deref(),
            Some("local-project-abc123")
        );
        assert_eq!(parsed.local_project_path.as_deref(), Some("/tmp/proj"));
        assert!(parsed.use_worktree);
        assert!(parsed.is_worktree);
        assert_eq!(parsed.project_branch.as_deref(), Some("main"));
        assert_eq!(parsed.base_branch.as_deref(), Some("main"));
        assert_eq!(parsed.branch_name.as_deref(), Some("session/s-wt-1"));
        assert_eq!(parsed.parent_session_id.as_deref(), Some("s-parent"));
        assert_eq!(parsed.repo_full_name.as_deref(), Some("LodyAI/Lody"));
        assert!(parsed.is_deleted);

        let mut legacy = serde_json::Map::new();
        legacy.insert(
            "project".into(),
            json!({
                "type": "local",
                "id": "legacy-pid",
                "rootPath": " /tmp/legacy ",
            }),
        );
        let parsed_legacy = parse_meta_session_info("s-leg-1", &legacy);
        assert_eq!(parsed_legacy.project_kind.as_deref(), Some("local"));
        assert_eq!(
            parsed_legacy.local_project_id.as_deref(),
            Some("legacy-pid")
        );
        assert_eq!(
            parsed_legacy.local_project_path.as_deref(),
            Some("/tmp/legacy")
        );
        assert!(!parsed_legacy.use_worktree);
        assert!(!parsed_legacy.is_worktree);
        assert!(!parsed_legacy.is_deleted);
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
    fn update_session_meta_preserves_explicit_null_for_tristate_fields_and_deletes_cleared_fields()
    {
        let hub = LoroEngineHub::in_memory(MachineId("m-tristate".into()));
        let ws = WorkspaceId("ws-tristate".into());
        let sid = "sess-standalone-null";

        write_session_meta_entry(
            &hub,
            &ws,
            sid,
            true,
            &BTreeMap::from([
                ("id".into(), json!(sid)),
                ("openedBySessionId".into(), json!("sess-opener")),
                ("parentConversationId".into(), Value::Null),
                ("unreadMessageAt".into(), Value::Null),
                ("processingUserMsgId".into(), json!("turn-1")),
            ]),
        )
        .expect("create session meta");

        let initial = read_session_meta_fields(&hub, &ws, sid)
            .expect("read initial meta")
            .expect("session meta present");
        assert_eq!(
            initial.get("parentConversationId"),
            Some(&Value::Null),
            "parentConversationId=null must persist verbatim instead of being absent"
        );
        assert_eq!(
            initial.get("unreadMessageAt"),
            Some(&Value::Null),
            "unreadMessageAt=null must persist verbatim instead of being absent"
        );
        assert_eq!(initial.get("processingUserMsgId"), Some(&json!("turn-1")));

        // Clearing a non-tristate field with Value::Null still deletes the key, while
        // detaching parentConversationId with Value::Null persists explicit null.
        update_loro_session_meta_fields(
            &hub,
            &ws,
            sid,
            &BTreeMap::from([
                ("parentConversationId".into(), json!("sess-other")),
                ("processingUserMsgId".into(), Value::Null),
            ]),
        )
        .expect("reparent and clear processingUserMsgId");
        let reparented = read_session_meta_fields(&hub, &ws, sid)
            .expect("read reparented meta")
            .expect("session meta present");
        assert_eq!(
            reparented.get("parentConversationId"),
            Some(&json!("sess-other"))
        );
        assert!(!reparented.contains_key("processingUserMsgId"));

        update_loro_session_meta_fields(
            &hub,
            &ws,
            sid,
            &BTreeMap::from([("parentConversationId".into(), Value::Null)]),
        )
        .expect("detach parentConversationId to null");
        let detached = read_session_meta_fields(&hub, &ws, sid)
            .expect("read detached meta")
            .expect("session meta present");
        assert_eq!(
            detached.get("parentConversationId"),
            Some(&Value::Null),
            "detaching parentConversationId must persist explicit null rather than deleting the key"
        );
    }

    #[test]
    fn lifecycle_cache_matches_full_scan_across_delete_restore_and_owner_changes() {
        use lody_ports::{DataPlaneRoom, DataPlaneSyncPort};
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let _guard = rt.enter();
        let hub = LoroEngineHub::in_memory(MachineId("m1".into()));
        let ws = WorkspaceId("lifecycle".into());
        let room = RoomKey::meta();
        let check = || {
            let projected = meta_scan::scan_machine_session_lifecycle(&hub, &ws, "m1").unwrap();
            let full = meta_scan::scan_machine_session_lifecycle_with_after_e_hook(
                &hub,
                &ws,
                "m1",
                |_| {},
            )
            .unwrap();
            assert_eq!(projected, full);
            assert_eq!(
                meta_scan::list_machine_sessions_needing_dispatch(&hub, &ws, "m1").unwrap(),
                full.active
            );
            projected
        };
        for id in ["session-a", "session-ab", "session-b"] {
            hub.flock_put(&ws, &room, &["e", id], &json!(true)).unwrap();
            hub.flock_put(&ws, &room, &["m", id, "machineId"], &json!("m1"))
                .unwrap();
        }
        hub.export_room_delta(&ws, &DataPlaneRoom::Meta, None)
            .unwrap();
        assert_eq!(check().active.len(), 3);
        let children = || meta_scan::list_diff_children(&hub, &ws, "m1", "parent").unwrap();
        for id in ["session-a", "session-ab", "session-b"] {
            hub.flock_put(
                &ws,
                &room,
                &["m", id, "parentSessionId"],
                &json!(" parent "),
            )
            .unwrap();
        }
        hub.flock_put(
            &ws,
            &room,
            &["m", "session-ab", "pullRequests"],
            &json!([{"url":"https://github.com/sample/project/pull/12","status":"open"}]),
        )
        .unwrap();
        assert_eq!(children().len(), 3);
        // Child sessions are listed too, so they inherit PR receipts; only `ab` owns a link.
        let pr_sessions = || -> Vec<(String, usize)> {
            meta_scan::list_machine_pr_poll_sessions(&hub, &ws, "m1")
                .unwrap()
                .into_iter()
                .map(|row| (row.session_id.0, row.linked_pull_requests.len()))
                .collect()
        };
        assert_eq!(
            pr_sessions(),
            [("a".into(), 0), ("ab".into(), 1), ("b".into(), 0)]
        );
        hub.flock_delete(&ws, &room, &["e", "session-a"]).unwrap();
        assert_eq!(children().len(), 2);
        assert_eq!(check().tombstoned[0].session_id, "a");
        hub.flock_put(&ws, &room, &["e", "session-a"], &json!(true))
            .unwrap();
        hub.flock_put(&ws, &room, &["m", "session-b", "machineId"], &json!("m2"))
            .unwrap();
        hub.flock_put(&ws, &room, &["m", "session-ab", "isArchived"], &json!(true))
            .unwrap();
        let changed = check();
        assert_eq!(changed.active.len(), 2);
        assert!(changed.tombstoned.is_empty());
        assert_eq!(children().len(), 2);
        assert_eq!(pr_sessions(), [("a".into(), 0)]);
        hub.flock_put(&ws, &room, &["m", "session-a", "deletedAt"], &json!(10000))
            .unwrap();
        assert_eq!(children().len(), 1);
        assert_eq!(children()[0].0, "ab");
        assert!(changed.active[1].is_archived);
        assert_eq!(
            meta_scan::list_machine_sessions_needing_dispatch(&hub, &ws, "m2").unwrap()[0]
                .session_id,
            "b"
        );
        check();
    }

    #[test]
    fn meta_scan_handles_deletes_tombstones_and_worktree_fallbacks() {
        use std::collections::BTreeMap;
        let hub = LoroEngineHub::in_memory(MachineId("m1".into()));
        let ws = WorkspaceId("ws-meta-del".into());

        let to_btree = |val: Value| -> BTreeMap<String, Value> {
            val.as_object()
                .unwrap()
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        };

        // Soft-deleted session while `e` is still true (falls back to flat project* fields when tombstoned).
        write_session_meta_entry(
            &hub,
            &ws,
            "del-soft",
            true,
            &to_btree(json!({
                "machineId": "m1",
                "userId": "u1",
                "deleted": true,
                "projectKind": "local",
                "localProjectId": "proj-1",
                "localProjectPath": "/tmp/repo-soft",
                "useWorktree": true,
                "branchName": "lody/soft-wt",
            })),
        )
        .unwrap();

        // Hard tombstoned session: `e["session-del-tomb"] = false`, owned by m1 with nested project/worktree.
        write_session_meta_entry(
            &hub,
            &ws,
            "del-tomb",
            true,
            &to_btree(json!({
                "machineId": "m1",
                "userId": "u1",
                "project": {
                    "kind": "local",
                    "localProjectId": "proj-2",
                    "path": "/tmp/repo-tomb",
                    "useWorktree": true,
                    "repoFullName": "org/repo-tomb"
                },
                "isWorktree": true,
                "branchName": "lody/tomb-wt",
            })),
        )
        .unwrap();
        let meta_room = RoomKey::meta();
        hub.flock_put(
            &ws,
            &meta_room,
            &["e", "session-del-tomb"],
            &Value::Bool(false),
        )
        .unwrap();

        // Tombstoned session owned by m2 must NOT be returned for m1.
        write_session_meta_entry(
            &hub,
            &ws,
            "del-other",
            true,
            &to_btree(json!({
                "machineId": "m2",
                "useWorktree": true,
            })),
        )
        .unwrap();
        hub.flock_put(
            &ws,
            &meta_room,
            &["e", "session-del-other"],
            &Value::Bool(false),
        )
        .unwrap();

        let scan_before_hard_delete =
            meta_scan::scan_machine_session_lifecycle(&hub, &ws, "m1").unwrap();
        assert_eq!(scan_before_hard_delete.active.len(), 1);
        assert_eq!(scan_before_hard_delete.active[0].session_id, "del-soft");
        assert!(scan_before_hard_delete.active[0].is_deleted);
        assert_eq!(
            scan_before_hard_delete.active[0].branch_name.as_deref(),
            Some("lody/soft-wt")
        );
        assert_eq!(scan_before_hard_delete.tombstoned.len(), 1);
        assert_eq!(scan_before_hard_delete.tombstoned[0].session_id, "del-tomb");
        assert!(scan_before_hard_delete.tombstoned[0].is_deleted);
        assert!(scan_before_hard_delete.tombstoned[0].use_worktree);
        assert!(scan_before_hard_delete.tombstoned[0].is_worktree);
        assert_eq!(
            scan_before_hard_delete.tombstoned[0]
                .repo_full_name
                .as_deref(),
            Some("org/repo-tomb")
        );

        // With 0 active `e` entries, tombstoned sessions still reconcile (with flat fallbacks).
        hub.flock_delete(&ws, &meta_room, &["e", "session-del-soft"])
            .unwrap();
        let scan_no_active_e = meta_scan::scan_machine_session_lifecycle(&hub, &ws, "m1").unwrap();
        assert!(scan_no_active_e.active.is_empty());
        let tomb_ids: Vec<&str> = scan_no_active_e
            .tombstoned
            .iter()
            .map(|s| s.session_id.as_str())
            .collect();
        assert_eq!(tomb_ids, vec!["del-soft", "del-tomb"]);
        let soft = &scan_no_active_e.tombstoned[0];
        assert!(soft.use_worktree);
        assert_eq!(soft.project_kind.as_deref(), Some("local"));
        assert_eq!(soft.local_project_id.as_deref(), Some("proj-1"));
        assert_eq!(soft.local_project_path.as_deref(), Some("/tmp/repo-soft"));
        assert!(
            meta_scan::list_active_session_meta_fields_paged(&hub, &ws)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn meta_scan_and_control_cover_machine_switch_archive_cancel_and_queue() {
        use std::collections::BTreeMap;
        let hub = LoroEngineHub::in_memory(MachineId("m1".into()));
        let ws = WorkspaceId("ws-meta-state".into());
        let sid_switch = "switch-1";
        let meta_room = RoomKey::meta();

        let to_btree = |val: Value| -> BTreeMap<String, Value> {
            val.as_object()
                .unwrap()
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        };

        // Legacy len-2 map owns m1 initially, then len-3 field moves ownership to m2.
        hub.flock_put(
            &ws,
            &meta_room,
            &["e", "session-switch-1"],
            &Value::Bool(true),
        )
        .unwrap();
        hub.flock_put(
            &ws,
            &meta_room,
            &["m", "session-switch-1"],
            &json!({
                "machineId": "m1",
                "userId": "user-switch",
                "status": "archived",
                "isArchived": false,
                "messageQueueUpdatedAt": 1700000000.0,
                "lastCanceledTurn": "t-cancel-1",
            }),
        )
        .unwrap();
        hub.flock_put(
            &ws,
            &meta_room,
            &["m", "session-switch-1", "machineId"],
            &json!("m2"),
        )
        .unwrap();

        assert!(
            meta_scan::list_machine_sessions_needing_dispatch(&hub, &ws, "m1")
                .unwrap()
                .is_empty(),
            "len-3 machineId=m2 must override legacy len-2 m1"
        );
        let m2_active = meta_scan::list_machine_sessions_needing_dispatch(&hub, &ws, "m2").unwrap();
        assert_eq!(m2_active.len(), 1);
        let info = &m2_active[0];
        assert!(
            !info.is_archived,
            "explicit isArchived=false overrides status=archived"
        );
        assert_eq!(info.message_queue_updated_at, Some(1_700_000_000));
        assert_eq!(info.last_canceled_turn.as_deref(), Some("t-cancel-1"));

        // Archived via status="archived" when isArchived is omitted -> snapshot status is Archived
        // and PR poller excludes it; explicit isArchived=true sets LoroMetaSessionInfo::is_archived.
        write_session_meta_entry(
            &hub,
            &ws,
            "arch-status",
            true,
            &to_btree(json!({
                "machineId": "m1",
                "status": { "type": "archived" },
                "pullRequests": [{ "url": "https://github.com/org/repo/pull/99", "status": "open" }],
            })),
        )
        .unwrap();
        write_session_meta_entry(
            &hub,
            &ws,
            "arch-flag",
            true,
            &to_btree(json!({
                "machineId": "m1",
                "isArchived": true,
            })),
        )
        .unwrap();
        let m1_active = meta_scan::list_machine_sessions_needing_dispatch(&hub, &ws, "m1").unwrap();
        assert_eq!(m1_active.len(), 2);
        assert!(
            !m1_active
                .iter()
                .find(|s| s.session_id == "arch-status")
                .unwrap()
                .is_archived
        );
        assert!(
            m1_active
                .iter()
                .find(|s| s.session_id == "arch-flag")
                .unwrap()
                .is_archived
        );
        assert!(
            meta_scan::list_machine_pr_poll_sessions(&hub, &ws, "m1")
                .unwrap()
                .is_empty(),
            "status=archived excludes session from PR poller"
        );
        let snaps = meta_scan::list_session_meta_snapshots_paged(&hub, &ws).unwrap();
        assert_eq!(snaps.len(), 3);
        let arch_status_snap = snaps
            .iter()
            .find(|s| s.session_id.0 == "arch-status")
            .unwrap();
        assert_eq!(
            arch_status_snap.status,
            lody_ports::SessionRunStatus::Archived
        );
        let switch_snap = snaps.iter().find(|s| s.session_id.0 == sid_switch).unwrap();
        assert_ne!(switch_snap.status, lody_ports::SessionRunStatus::Archived);

        // read_loro_session_control & has_ready_mq_entry must NOT materialize missing session doc room.
        use lody_ports::DataPlaneSyncPort as _;
        let sid_missing = "never-materialized";
        let missing_room = RoomKey::doc(format!("session-{sid_missing}"));
        assert!(hub.doc_version(&ws, &missing_room).is_err());
        let ctrl_missing = read_loro_session_control(&hub, &ws, sid_missing).unwrap();
        assert_eq!(ctrl_missing.cancel_request_id, None);
        assert_eq!(ctrl_missing.cancel_turn_id, None);
        assert!(!ctrl_missing.has_queued_drafts);
        assert!(!has_ready_mq_entry(&hub, &ws, sid_missing).unwrap());
        assert!(!hub.has_session_mq_rows(&ws, sid_missing).unwrap());
        assert!(
            hub.doc_version(&ws, &missing_room).is_err(),
            "reading control/mq of missing session must not create the room"
        );

        // With cancelRequest + ready mq entry in session doc, control reader sees both without loading full history.
        let (switch_room, doc) = load_session_doc(&hub, &ws, sid_switch).unwrap();
        let before = doc.oplog_vv();
        let cancel_map = doc.get_map("cancelRequest");
        cancel_map.insert("id", "req-cancel-1").unwrap();
        cancel_map.insert("turnId", "t-cancel-live").unwrap();
        cancel_map.insert("pauseInbox", false).unwrap();
        commit_session_doc_delta(&hub, &ws, &switch_room, &doc, &before).unwrap();
        mutate_loro_session_doc(
            &hub,
            &ws,
            sid_switch,
            false,
            &LoroSessionDocMutation::EnqueueMqMessage {
                item: json!({
                    "userTurnId": "u-q1",
                    "operationId": "op-q1",
                    "task": "queued work",
                }),
            },
            None,
        )
        .unwrap();
        let ctrl_live = read_loro_session_control(&hub, &ws, sid_switch).unwrap();
        assert_eq!(ctrl_live.cancel_request_id.as_deref(), Some("req-cancel-1"));
        assert_eq!(ctrl_live.cancel_turn_id.as_deref(), Some("t-cancel-live"));
        assert!(ctrl_live.has_queued_drafts);
        assert_eq!(ctrl_live.queued_count, 1);
        assert!(has_ready_mq_entry(&hub, &ws, sid_switch).unwrap());
    }

    #[test]
    fn meta_scan_legacy_format_e_only_non_session_keys_and_pr_poll_projection() {
        use std::collections::BTreeMap;
        let hub = LoroEngineHub::in_memory(MachineId("m1".into()));
        let ws = WorkspaceId("ws-meta-legacy".into());
        let meta_room = RoomKey::meta();

        let to_btree = |val: Value| -> BTreeMap<String, Value> {
            val.as_object()
                .unwrap()
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        };

        // Non-session rooms and giant unprojected fields must be ignored.
        hub.flock_put(&ws, &meta_room, &["e", "agent-001"], &Value::Bool(true))
            .unwrap();
        hub.flock_put(
            &ws,
            &meta_room,
            &["m", "agent-001", "machineId"],
            &json!("m1"),
        )
        .unwrap();
        hub.flock_put(
            &ws,
            &meta_room,
            &["e", "session-e-only"],
            &Value::Bool(true),
        )
        .unwrap();

        // Session with PR links, lifecycle override, unlinked tombstones, and large unprojected fields.
        write_session_meta_entry(
            &hub,
            &ws,
            "pr-active",
            true,
            &to_btree(json!({
                "machineId": "m1",
                "userId": "u-pr",
                "diffStats": { "big": "x".repeat(32 * 1024) },
                "summary": "y".repeat(16 * 1024),
                "pullRequests": [
                    { "url": "https://github.com/org/repo/pull/10", "status": "open" },
                    { "url": "https://github.com/org/repo/pull/11", "status": "open" }
                ],
                "prLink:https://github.com/org/repo/pull/10": { "k": "u", "o": "u", "t": 100.0 },
                "prLink:https://github.com/org/repo/pull/11": { "k": "l", "o": "s", "t": 101.0 },
                "prLifecycle:webhook:https://github.com/org/repo/pull/11": { "s": "merged", "u": 200 },
            })),
        )
        .unwrap();

        // Archived session owned by m1 with a PR must NOT appear in PR poll projection.
        write_session_meta_entry(
            &hub,
            &ws,
            "pr-archived",
            true,
            &to_btree(json!({
                "machineId": "m1",
                "isArchived": true,
                "linkedPullRequests": [{ "url": "https://github.com/org/repo/pull/12", "status": "open" }],
            })),
        )
        .unwrap();

        let active_maps = meta_scan::list_active_session_meta_fields_paged(&hub, &ws).unwrap();
        let active_ids: Vec<&str> = active_maps.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(active_ids, vec!["e-only", "pr-active", "pr-archived"]);

        let pr_sessions = meta_scan::list_machine_pr_poll_sessions(&hub, &ws, "m1").unwrap();
        assert_eq!(pr_sessions.len(), 1);
        let pr = &pr_sessions[0];
        assert_eq!(pr.session_id.0, "pr-active");
        assert_eq!(pr.owner_user_id.0, "u-pr");
        assert!(
            pr.unlinked_pr_keys
                .contains("https://github.com/org/repo/pull/10")
        );
        assert!(
            pr.pr_link_raw_keys
                .contains(&"https://github.com/org/repo/pull/11".to_string())
        );
        assert_eq!(
            pr.linked_pull_requests.len(),
            1,
            "unlinked PR #10 must be filtered"
        );
        let pr11 = pr
            .linked_pull_requests
            .iter()
            .find(|link| link.url == "https://github.com/org/repo/pull/11")
            .expect("pr 11 resolved");
        assert_eq!(pr11.status, "merged");
    }

    #[test]
    fn meta_scan_multipage_concurrent_writer_retries_without_dropping_sessions() {
        use std::collections::BTreeMap;
        use std::sync::Arc;
        let hub = Arc::new(LoroEngineHub::in_memory(MachineId("m1".into())));
        let ws = WorkspaceId("ws-meta-conc".into());

        // Seed 650 sessions (exceeds DEFAULT_FLOCK_PAGE_BUDGET of 512 rows).
        for idx in 0..650 {
            let sid = format!("bulk-{idx:04}");
            let mut fields = BTreeMap::new();
            fields.insert(
                "machineId".into(),
                json!(if idx % 2 == 0 { "m1" } else { "m2" }),
            );
            fields.insert("userId".into(), json!("u-bulk"));
            fields.insert("messageQueueUpdatedAt".into(), json!(1000 + idx as i64));
            write_session_meta_entry(&hub, &ws, &sid, true, &fields).unwrap();
        }

        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let writer_hub = Arc::clone(&hub);
        let writer_ws = ws.clone();
        let writer_stop = Arc::clone(&stop);
        let writer = std::thread::spawn(move || {
            let mut n = 0usize;
            while !writer_stop.load(std::sync::atomic::Ordering::Relaxed) && n < 40 {
                let mut fields = BTreeMap::new();
                fields.insert("machineId".into(), json!("m1"));
                fields.insert("userId".into(), json!("u-hot"));
                fields.insert("messageQueueUpdatedAt".into(), json!(9000 + n as i64));
                write_session_meta_entry(&writer_hub, &writer_ws, "bulk-hot", true, &fields)
                    .expect("concurrent writer update");
                n += 1;
                std::thread::yield_now();
            }
        });

        let mut ok_count = 0usize;
        for _ in 0..6 {
            match meta_scan::scan_machine_session_lifecycle(&hub, &ws, "m1") {
                Ok(scan) => {
                    ok_count += 1;
                    let owned_count = scan
                        .active
                        .iter()
                        .filter(|s| s.session_id.starts_with("bulk-") && s.session_id != "bulk-hot")
                        .count();
                    assert_eq!(
                        owned_count, 325,
                        "concurrent writes must never drop sessions"
                    );
                }
                Err(err) => {
                    assert_eq!(
                        err.kind,
                        lody_ports::PortErrorKind::Unavailable,
                        "retry-exhausted scan must fail closed as Unavailable, never return partial data"
                    );
                }
            }
        }
        assert!(ok_count >= 1, "expected at least one clean concurrent scan");

        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        writer.join().expect("writer thread");
    }

    #[test]
    fn meta_scan_concurrent_create_between_e_and_m_retries_and_never_tombstones_or_falls_back_to_torn_snapshot()
     {
        use std::collections::BTreeMap;
        let hub = LoroEngineHub::in_memory(MachineId("m1".into()));
        let ws = WorkspaceId("ws-meta-em-race".into());

        let mut baseline_fields = BTreeMap::new();
        baseline_fields.insert("machineId".into(), json!("m1"));
        baseline_fields.insert("userId".into(), json!("u1"));
        write_session_meta_entry(&hub, &ws, "s-base", true, &baseline_fields).unwrap();

        // Case A: Concurrent session create/restore committed right after `e` scan on attempt 0
        // (m_tx != e_tx). Attempt 1 must re-scan `e` and `m`, placing `s-restored` in `active`
        // and NEVER in `tombstoned`.
        let mut injected = false;
        let recovered = meta_scan::scan_machine_session_lifecycle_with_after_e_hook(
            &hub,
            &ws,
            "m1",
            |attempt| {
                if attempt == 0 && !injected {
                    injected = true;
                    let mut restored = BTreeMap::new();
                    restored.insert("machineId".into(), json!("m1"));
                    restored.insert("userId".into(), json!("u1"));
                    restored.insert(
                        "project".into(),
                        json!({
                            "kind": "local",
                            "localProjectId": "proj-live",
                            "path": "/tmp/live-repo",
                            "useWorktree": true,
                        }),
                    );
                    write_session_meta_entry(&hub, &ws, "s-restored", true, &restored)
                        .expect("inject restored session between e and m");
                }
            },
        )
        .expect("retry after transient e/m mismatch succeeds");
        assert!(injected);
        let active_ids: Vec<&str> = recovered
            .active
            .iter()
            .map(|s| s.session_id.as_str())
            .collect();
        assert_eq!(active_ids, vec!["s-base", "s-restored"]);
        assert!(
            recovered.tombstoned.is_empty(),
            "restored session created between e and m must never appear in tombstoned"
        );

        // Case B: Persistent commit between `e` and `m` on EVERY attempt must fail closed with
        // `Err(Unavailable)` rather than returning a torn final-attempt snapshot.
        let err = meta_scan::scan_machine_session_lifecycle_with_after_e_hook(
            &hub,
            &ws,
            "m1",
            |attempt| {
                let mut f = BTreeMap::new();
                f.insert("machineId".into(), json!("m1"));
                f.insert("userId".into(), json!("u1"));
                f.insert("messageQueueUpdatedAt".into(), json!(5000 + attempt as i64));
                write_session_meta_entry(&hub, &ws, &format!("s-storm-{attempt}"), true, &f)
                    .expect("inject commit on every attempt between e and m");
            },
        )
        .expect_err("persistent e/m mismatch must return Err(Unavailable), not torn snapshot");
        assert_eq!(err.kind, lody_ports::PortErrorKind::Unavailable);
    }

    #[test]
    fn hub_paged_scan_exhausting_page_conflicts_returns_unavailable_without_full_flock_scan() {
        use std::collections::BTreeMap;
        let hub = LoroEngineHub::in_memory(MachineId("m1".into()));
        let ws = WorkspaceId("ws-page-conflict".into());
        let meta_room = RoomKey::meta();

        for idx in 0..40 {
            let mut f = BTreeMap::new();
            f.insert("machineId".into(), json!("m1"));
            f.insert("userId".into(), json!("u1"));
            write_session_meta_entry(&hub, &ws, &format!("pg-{idx:02}"), true, &f).unwrap();
        }

        let mut seen = Vec::new();
        let mut mutation_seq = 0usize;
        let err = hub
            .flock_scan_range_raw_paged_with_budget(
                &ws,
                &meta_room,
                crate::hub::session_meta_range_query("m"),
                loro_repo_types::FlockReadBudget {
                    max_rows: 16,
                    max_bytes: 64 * 1024,
                },
                3,
                &mut seen,
                |rows| rows.clear(),
                |rows, entry| {
                    rows.push(entry.key);
                    Ok(())
                },
                || {
                    mutation_seq += 1;
                    hub.flock_put(
                        &ws,
                        &meta_room,
                        &["m", "session-pg-00", "messageQueueUpdatedAt"],
                        &json!(mutation_seq),
                    )
                    .expect("mutate between pages");
                },
            )
            .expect_err("exhausted page retries must fail closed without unbounded FlockScan");
        assert_eq!(err.kind, lody_ports::PortErrorKind::Unavailable);
        assert!(
            seen.is_empty(),
            "failed scan must reset partial buffer so no torn entries leak"
        );
    }

    #[test]
    fn parse_meta_session_info_extracts_gitlab_remote_without_setting_github_repo_full_name() {
        let fields: serde_json::Map<String, Value> = [
            ("machineId".to_string(), json!("m1")),
            ("repoFullName".to_string(), json!("group/sub/app")),
            (
                "project".to_string(),
                json!({
                    "kind": "gitlab",
                    "repoFullName": "group/sub/app",
                    "remoteRepo": {
                        "baseUrl": " https://gitlab.example.com:8443/ ",
                        "repoPath": " group/sub/app "
                    }
                }),
            ),
        ]
        .into_iter()
        .collect();
        let info = parse_meta_session_info("s-gl-1", &fields);
        assert_eq!(info.project_kind.as_deref(), Some("gitlab"));
        assert_eq!(info.repo_full_name, None);
        assert_eq!(
            info.gitlab_base_url.as_deref(),
            Some("https://gitlab.example.com:8443/")
        );
        assert_eq!(info.gitlab_repo_path.as_deref(), Some("group/sub/app"));
    }
}
