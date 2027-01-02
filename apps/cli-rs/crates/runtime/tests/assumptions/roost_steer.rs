use super::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn d17_roost_steer_boundaries_exited_acp_stale_turn_restart_and_loro_unchanged() {
    use lody_app::ApplicationService as _;
    use lody_engine::LoroEngineHub;
    use lody_ports::DataPlaneRoom;

    let temp = tempfile::tempdir().expect("tempdir");
    let ws = WorkspaceId("ws_d17_roost".to_string());
    let mid = MachineId("m_rec".to_string());
    let roost_sid = SessionId("sess_d17_roost".to_string());
    let loro_sid = SessionId("sess_d17_loro".to_string());

    let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).expect("open hub");
    let saved = hub
        .control_machine_agents(
            &ws,
            json!({
                "action": "save",
                "expectedRevision": Value::Null,
                "operationId": "22222222-2222-4222-8222-222222222221",
                "config": {
                    "id": "cfg-d17",
                    "machineId": mid.0,
                    "name": "Custom D17",
                    "cliType": "custom",
                    "agentType": "custom-d17",
                    "customAcp": {
                        "command": "/opt/lody-test/custom-d17",
                        "args": ["--stdio"],
                    },
                    "env": {},
                },
            }),
        )
        .expect("save agent cfg");
    assert_eq!(saved["ok"], true, "{saved}");

    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", "session-sess_d17_roost"], &json!(true)),
            (
                &["m", "session-sess_d17_roost"],
                &json!({
                    "id": roost_sid.0,
                    "machineId": mid.0,
                    "userId": "u_d17",
                    "cliType": "custom",
                    "agentType": "custom-d17",
                    "agentConfigId": "cfg-d17",
                    "historyBackend": "roost",
                }),
            ),
            (&["e", "session-sess_d17_loro"], &json!(true)),
            (
                &["m", "session-sess_d17_loro"],
                &json!({
                    "id": loro_sid.0,
                    "machineId": mid.0,
                    "userId": "u_d17",
                    "cliType": "custom",
                    "agentType": "custom-d17",
                    "agentConfigId": "cfg-d17",
                    "historyBackend": "loro",
                }),
            ),
        ],
    )
    .expect("seed roost and loro sessions");

    let acp = Arc::new(RecordingAcpState::default());
    let (runtime_base, _, _) = build_recording_runtime(
        Arc::clone(&acp),
        Arc::new(MemoryHistory::default()),
        vec![],
        Duration::from_secs(60),
    );
    let runtime = runtime_base.with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    let rpc = runtime.session_history_rpc().expect("roost rpc");
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("u_d17".to_string())),
    };

    let make_turn = |id: &str, prompt: &str| -> lody_ports::LoroPendingUserTurn {
        serde_json::from_value(json!({
            "turnId": id,
            "userId": "u_d17",
            "prompt": prompt,
            "agentConfigId": "cfg-d17",
            "cliType": "custom",
            "agentType": "custom-d17",
            "configOptionValues": {},
            "status": "pending",
        }))
        .expect("turn")
    };
    let read_roost = |h: &Arc<LoroEngineHub>| {
        h.roost_read_raw_entries(&ws, &roost_sid.0)
            .expect("read roost")
    };
    let wait_roost_handled = |h: &Arc<LoroEngineHub>, tid: &str| {
        let h_ref = Arc::clone(h);
        let ws_owned = ws.clone();
        let sid_owned = roost_sid.0.clone();
        let tid_owned = tid.to_string();
        async move {
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let entries = h_ref.roost_read_raw_entries(&ws_owned, &sid_owned).unwrap();
                    let u_done = entries.iter().any(|e| {
                        e["id"] == tid_owned && e["role"] == "user" && e["status"] == "handled"
                    });
                    let a_done = entries.iter().any(|e| {
                        e["role"] == "assistant"
                            && e["userTurnId"] == tid_owned
                            && e["finished"] == true
                    });
                    if u_done && a_done {
                        return entries;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap_or_else(|_| panic!("roost turn {tid_owned} never handled"))
        }
    };

    // 1. Run t1 -> finish -> emit ProcessExited while idle -> exited-ACP idle steer must launch fresh ACP.
    let p1 = acp.prompt_notify.subscribe_next();
    rpc.write_history(
        &ws,
        &roost_sid,
        "accept_input_and_dispatch",
        &json!({
            "entry": {
                "id": "t1",
                "role": "user",
                "userId": "u_d17",
                "timestamp": "2026-12-13T00:00:01Z",
                "status": "pending",
                "inputConfig": { "prompt": "prompt-t1", "cliType": "custom", "agentType": "custom-d17", "agentConfigId": "cfg-d17" },
            }
        }),
    )
    .expect("append t1");
    let sink1 = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(5), p1)
        .await
        .expect("t1 reached acp");
    sink1.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-t1".to_string(),
    });
    sink1.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_roost_handled(&hub, "t1").await;

    // ACP process exits cleanly while idle.
    sink1.on_acp_event(AcpInboundEvent::ProcessExited {
        exit_code: Some(0),
        prompt_was_in_flight: false,
    });
    tokio::task::yield_now().await;

    rpc.write_history(
        &ws,
        &roost_sid,
        "append",
        &json!({
            "entry": {
                "id": "steer-exited",
                "role": "user",
                "userId": "u_d17",
                "timestamp": "2026-12-13T00:00:02Z",
                "status": "pending_apply",
                "read": false,
                "inputConfig": { "prompt": "prompt-steer-exited", "cliType": "custom", "agentType": "custom-d17", "agentConfigId": "cfg-d17" },
            }
        }),
    )
    .expect("append pending_apply steer-exited");

    let p2 = acp.prompt_notify.subscribe_next();
    let res_exited = runtime
        .steer_session_rpc(
            &caller,
            &ws,
            &roost_sid,
            Some("assistant-t1"),
            make_turn("steer-exited", "prompt-steer-exited"),
        )
        .expect("steer after exited acp");
    assert!(!res_exited.applied);
    assert!(res_exited.recovery_owned);
    assert_eq!(res_exited.disposition, "no-active-turn");

    let sink2 = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(5), p2)
        .await
        .expect("steer-exited reached fresh ACP");
    assert_eq!(
        acp.launch_specs.lock().expect("specs").len(),
        2,
        "exited warm ACP must spawn a fresh ACP process"
    );
    sink2.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-steer-exited".to_string(),
    });
    sink2.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_roost_handled(&hub, "steer-exited").await;

    // 2. New active turn running (t3) when stale expectedTurnId=assistant-t1 steer arrives -> stale-turn + queued behind t3!
    let p3 = acp.prompt_notify.subscribe_next();
    rpc.write_history(
        &ws,
        &roost_sid,
        "accept_input_and_dispatch",
        &json!({
            "entry": {
                "id": "t3",
                "role": "user",
                "userId": "u_d17",
                "timestamp": "2026-12-13T00:00:03Z",
                "status": "pending",
                "inputConfig": { "prompt": "prompt-t3", "cliType": "custom", "agentType": "custom-d17", "agentConfigId": "cfg-d17" },
            }
        }),
    )
    .expect("dispatch t3");
    tokio::time::timeout(Duration::from_secs(5), p3)
        .await
        .expect("t3 reached acp");

    rpc.write_history(
        &ws,
        &roost_sid,
        "append",
        &json!({
            "entry": {
                "id": "steer-stale",
                "role": "user",
                "userId": "u_d17",
                "timestamp": "2026-12-13T00:00:04Z",
                "status": "pending_apply",
                "read": false,
                "inputConfig": { "prompt": "prompt-steer-stale", "cliType": "custom", "agentType": "custom-d17", "agentConfigId": "cfg-d17" },
            }
        }),
    )
    .expect("append pending_apply steer-stale");

    let res_stale = runtime
        .steer_session_rpc(
            &caller,
            &ws,
            &roost_sid,
            Some("assistant-t1"),
            make_turn("steer-stale", "prompt-steer-stale"),
        )
        .expect("stale steer");
    assert!(!res_stale.applied);
    assert!(res_stale.recovery_owned);
    assert_eq!(res_stale.disposition, "stale-turn");

    // Finish t3 -> steer-stale must run automatically once as follow-up turn.
    let p_stale_run = acp.prompt_notify.subscribe_next();
    sink2.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-t3".to_string(),
    });
    sink2.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    tokio::time::timeout(Duration::from_secs(5), p_stale_run)
        .await
        .expect("promoted stale steer ran after t3");
    sink2.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-steer-stale".to_string(),
    });
    sink2.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_roost_handled(&hub, "steer-stale").await;
    // 3. Ordinary non-Roost Loro session keeps recoveryOwned=false and does NOT promote pending_apply.
    hub.mutate_loro_session_doc(
        &ws,
        &loro_sid.0,
        false,
        &lody_ports::LoroSessionDocMutation::AppendInterruptedContinuation {
            interrupted_turn_id: "seed".to_string(),
            continuation_turn_id: "loro-idle-steer".to_string(),
            user_id: Some("u_d17".to_string()),
            text: "loro turn".to_string(),
            timestamp: "2026-12-13T00:00:05Z".to_string(),
        },
    )
    .expect("append loro entry");
    hub.mutate_loro_session_doc(
        &ws,
        &loro_sid.0,
        false,
        &lody_ports::LoroSessionDocMutation::SetUserTurnStatus {
            turn_id: "loro-idle-steer".to_string(),
            status: "pending_apply".to_string(),
            mark_read: false,
        },
    )
    .expect("mark loro entry pending_apply");
    let res_loro = runtime
        .steer_session_rpc(
            &caller,
            &ws,
            &loro_sid,
            Some("assistant-loro-0"),
            make_turn("loro-idle-steer", "loro turn"),
        )
        .expect("idle steer on ordinary loro");
    assert!(!res_loro.applied);
    assert!(
        !res_loro.recovery_owned,
        "ordinary Loro must keep recoveryOwned=false"
    );
    assert_eq!(res_loro.disposition, "no-active-turn");
    assert!(
        hub.read_pending_loro_session_turns(&ws, &loro_sid.0)
            .expect("read loro pending")
            .is_empty(),
        "ordinary Loro must leave pending_apply promotion to client"
    );

    // Verify Roost prompts ran exactly once each in order and all settled cleanly.
    let prompts: Vec<String> = acp
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter_map(|a| a.strip_prefix("send_prompt:").map(ToOwned::to_owned))
        .collect();
    assert_eq!(
        prompts,
        vec![
            "prompt-t1".to_string(),
            "prompt-steer-exited".to_string(),
            "prompt-t3".to_string(),
            "prompt-steer-stale".to_string(),
        ]
    );
    assert_eq!(read_roost(&hub).len(), 8);

    // 4. Restart recovery before promoted steer runs: pending survives restart via Meta steerTurnStatuses.
    runtime.shutdown().await;
    drop(rpc);
    drop(runtime);
    hub.suspend_storage().await.expect("suspend hub");
    drop(hub);

    let hub_pre_restart = reopen_hub(temp.path(), mid.clone()).await;
    hub_pre_restart
        .roost_upsert_raw_entry(
            &ws,
            &roost_sid.0,
            &json!({
                "id": "steer-restart-pending",
                "role": "user",
                "userId": "u_d17",
                "timestamp": "2026-12-13T00:00:06Z",
                "status": "pending",
                "read": false,
                "inputConfig": { "prompt": "prompt-restart-pending", "cliType": "custom", "agentType": "custom-d17", "agentConfigId": "cfg-d17" },
            }),
        )
        .expect("seed pending steer before restart");
    hub_pre_restart
        .update_loro_session_meta_fields(
            &ws,
            &roost_sid.0,
            &BTreeMap::from([(
                "steerTurnStatuses".to_string(),
                json!({ "steer-restart-pending": "pending" }),
            )]),
        )
        .expect("seed pending steerTurnStatuses");
    hub_pre_restart
        .suspend_storage()
        .await
        .expect("suspend pre-restart hub");
    drop(hub_pre_restart);

    let hub2 = reopen_hub(temp.path(), mid.clone()).await;
    let acp2 = Arc::new(RecordingAcpState::default());
    let (rt2_base, _, _) = build_recording_runtime(
        Arc::clone(&acp2),
        Arc::new(MemoryHistory::default()),
        vec![],
        Duration::from_secs(60),
    );
    let rt2 = rt2_base.with_data_plane(Arc::clone(&hub2) as Arc<dyn DataPlaneSyncPort>);
    let p_restart = acp2.prompt_notify.subscribe_next();
    rt2.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    let sink_r = wait_for_acp_sink(&acp2).await;
    tokio::time::timeout(Duration::from_secs(5), p_restart)
        .await
        .expect("pending steer recovered on daemon restart");
    sink_r.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-restart-pending".to_string(),
    });
    sink_r.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_roost_handled(&hub2, "steer-restart-pending").await;
    let meta_after = hub2
        .read_session_meta_fields_map(&ws, &roost_sid.0)
        .expect("meta fields")
        .expect("meta present");
    assert_eq!(
        meta_after["steerTurnStatuses"]["steer-restart-pending"],
        "handled"
    );
    rt2.shutdown().await;
    drop(rt2);
    hub2.suspend_storage().await.expect("suspend hub2");
    drop(hub2);

    // Boot rt3 and fire Meta scan: handled steer must NOT replay again.
    let hub3 = reopen_hub(temp.path(), mid).await;
    let acp3 = Arc::new(RecordingAcpState::default());
    let (rt3_base, _, _) = build_recording_runtime(
        Arc::clone(&acp3),
        Arc::new(MemoryHistory::default()),
        vec![],
        Duration::from_secs(60),
    );
    let rt3 = rt3_base.with_data_plane(Arc::clone(&hub3) as Arc<dyn DataPlaneSyncPort>);
    rt3.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    assert!(
        acp3.actions.lock().expect("actions").is_empty(),
        "handled steer must never replay on subsequent restart"
    );
    rt3.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn legacy_steer_replay_before_history_cannot_reach_the_agent_twice() {
    use lody_app::ApplicationService as _;

    for is_roost in [false, true] {
        let session = active_session(is_roost).await;
        let ActiveSession {
            dp,
            ws,
            sid,
            acp,
            runtime,
            sink,
            ..
        } = &session;
        let caller = VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId("local-host".into())),
        };
        let submit = {
            let (rt, ws, sid) = (runtime.clone(), ws.clone(), sid.clone());
            move |id: &str, config: serde_json::Value, target: &str| {
                rt.verified_session_control(
                    &caller,
                    &ws,
                    "session/steer",
                    json!({
                        "sessionId":sid.0,"expectedTurnId":target, "userTurnId":id,
                        "userId":"local-host","timestamp":"2026-12-01T00:00:00Z",
                        "inputConfig":config
                    }),
                )
                .unwrap()
            }
        };
        let target = "assistant-active";
        let fields = || {
            dp.read_session_meta_fields_map(ws, &sid.0)
                .unwrap()
                .unwrap()
        };
        let (release, gate) = std::sync::mpsc::channel();
        *acp.steer_gate.lock().unwrap() = Some(gate);
        let entered = acp.steer_entered.subscribe_next();
        let offer = |id: &str, text: &str, target: &str| submit(id, json!({"prompt":text}), target);
        let request = submit.clone();
        // iOS repeats a plain prompt as a text block. Desktop may omit that block.
        let first = tokio::task::spawn_blocking(move || {
            request(
                "queued",
                json!({
                    "prompt":"same","inputBlocks":[{"type":"text","text":"same"}]
                }),
                target,
            )
        });
        tokio::time::timeout(Duration::from_secs(5), entered)
            .await
            .unwrap();
        let during = fields();
        release.send(()).unwrap();
        let first = first.await.unwrap();
        assert_eq!(during["steerTurnStatuses"]["queued"], "delivery_unknown");
        assert_eq!(
            during["steerOperationLedger"]["steer:queued"]["delivery"],
            "unknown"
        );
        assert_eq!(first["applied"], true);
        let replay = offer("queued", "same", target);
        assert_eq!(replay["applied"], true);
        assert_eq!(
            offer("queue-resend:paused", "same", target)["applied"],
            true
        );
        assert_eq!(offer("queued", "same", target)["applied"], true);
        let received = || {
            acp.actions
                .lock()
                .unwrap()
                .iter()
                .filter_map(|a| a.strip_prefix("steer:").map(str::to_owned))
                .collect::<Vec<_>>()
        };
        assert_eq!(received(), ["same", "same"]);
        let applied = fields();
        assert_eq!(applied["steerTurnStatuses"]["queued"], "processing");
        assert_eq!(
            applied["steerOperationLedger"]["steer:queued"]["expectedTurnId"],
            target
        );
        for mismatch in [
            offer("queued", "edited", target),
            submit("queued", json!({"prompt":"same","modeId":"other"}), target),
            submit(
                "queued",
                json!({"prompt":"same","inputBlocks":[{"type":"text","text":"extra"}]}),
                target,
            ),
            offer("queued", "same", "assistant-other"),
        ] {
            assert_eq!(mismatch["disposition"], "delivery-unknown");
            assert_eq!(mismatch["applied"], false);
        }
        *acp.steer_result.lock().unwrap() = Some(SteerVerdict::Unknown);
        for _ in 0..2 {
            assert_eq!(
                offer("uncertain", "lost", target)["disposition"],
                "delivery-unknown"
            );
        }
        assert_eq!(offer("next", "independent", target)["applied"], true);
        assert_eq!(received(), ["same", "same", "lost", "independent"]);
        if !is_roost {
            *acp.steer_result.lock().unwrap() = Some(SteerVerdict::NotApplied);
            let refused = offer("declined", "try as follow-up", target);
            assert_eq!(refused["disposition"], "no-active-turn");
            assert_ne!(refused["recoveryOwned"], true);
            assert_eq!(offer("declined", "try as follow-up", target), refused);
            assert_eq!(
                offer("declined", "edited", target)["disposition"],
                "delivery-unknown"
            );
            assert_eq!(
                received(),
                ["same", "same", "lost", "independent", "try as follow-up"]
            );
            let after = fields();
            assert!(after["steerTurnStatuses"].get("declined").is_none());
            let declined = &after["steerOperationLedger"]["steer:declined"];
            assert_eq!(declined["delivery"], "not_applied");
            // Read-only recovery cannot show a queued follow-up until the caller activates it.
            assert_eq!(declined["cancellationPolicy"], "preserve");
        }
        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".into(),
        });
        runtime.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn steer_with_mounted_mcp_delivers_or_runs_once_and_never_cancels() {
    use lody_app::{ApplicationService as _, McpChatRequest};
    use lody_engine::LoroEngineHub;
    use lody_ports::DataPlaneRoom;

    let temp = tempfile::tempdir().expect("tempdir");
    let ws = WorkspaceId("ws_steer_mcp".to_string());
    let mid = MachineId("m_rec".to_string());
    let roost_sid = SessionId("sess_steer_mcp_roost".to_string());
    let loro_sid = SessionId("sess_steer_mcp_loro".to_string());
    let plain_sid = SessionId("sess_steer_no_mcp".to_string());
    let requester_sid = SessionId("sess_steer_mcp_requester".to_string());

    let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).expect("open hub");
    let saved = hub
        .control_machine_agents(
            &ws,
            json!({
                "action": "save",
                "expectedRevision": Value::Null,
                "operationId": "55555555-5555-4555-8555-555555555551",
                "config": {
                    "id": "cfg-mcp-steer",
                    "machineId": mid.0,
                    "name": "Custom MCP Steer",
                    "cliType": "custom",
                    "agentType": "custom-mcp-steer",
                    "customAcp": {
                        "command": "/opt/lody-test/custom-mcp-steer",
                        "args": ["--stdio"],
                    },
                    "env": {},
                },
            }),
        )
        .expect("save agent cfg");
    assert_eq!(saved["ok"], true, "{saved}");

    // Seed two real external MCP servers in workspace and machine flocks.
    let wf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", ws.0),
    };
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
    };
    for (name, cmd) in [
        ("mcp-1", "/opt/lody-test/mcp-one"),
        ("mcp-2", "/opt/lody-test/mcp-two"),
    ] {
        let record = json!({
            "id": name,
            "name": name,
            "transport": "stdio",
            "connection": {
                "transport": "stdio",
                "command": cmd,
                "args": ["--stdio"],
                "env": {},
            },
        });
        hub.flock_put_batch(&ws, &wf_room, &[(&["mcpServer", name], &record)])
            .expect("seed workspace mcpServer");
        hub.flock_put_batch(&ws, &mf_room, &[(&["mcpServer", name], &record)])
            .expect("seed machine mcpServer");
    }

    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", "session-sess_steer_mcp_roost"], &json!(true)),
            (
                &["m", "session-sess_steer_mcp_roost"],
                &json!({
                    "id": roost_sid.0,
                    "machineId": mid.0,
                    "userId": "u_mcp",
                    "cliType": "custom",
                    "agentType": "custom-mcp-steer",
                    "agentConfigId": "cfg-mcp-steer",
                    "historyBackend": "roost",
                }),
            ),
            (&["e", "session-sess_steer_mcp_loro"], &json!(true)),
            (
                &["m", "session-sess_steer_mcp_loro"],
                &json!({
                    "id": loro_sid.0,
                    "machineId": mid.0,
                    "userId": "u_mcp",
                    "cliType": "custom",
                    "agentType": "custom-mcp-steer",
                    "agentConfigId": "cfg-mcp-steer",
                    "historyBackend": "loro",
                }),
            ),
            (&["e", "session-sess_steer_no_mcp"], &json!(true)),
            (
                &["m", "session-sess_steer_no_mcp"],
                &json!({
                    "id": plain_sid.0,
                    "machineId": mid.0,
                    "userId": "u_mcp",
                    "cliType": "custom",
                    "agentType": "custom-mcp-steer",
                    "agentConfigId": "cfg-mcp-steer",
                    "historyBackend": "roost",
                }),
            ),
            (&["e", "session-sess_steer_mcp_requester"], &json!(true)),
            (
                &["m", "session-sess_steer_mcp_requester"],
                &json!({
                    "id": requester_sid.0,
                    "machineId": mid.0,
                    "userId": "u_mcp",
                    "cliType": "custom",
                    "agentType": "custom-mcp-steer",
                    "agentConfigId": "cfg-mcp-steer",
                    "historyBackend": "roost",
                }),
            ),
        ],
    )
    .expect("seed sessions");

    let acp = Arc::new(RecordingAcpState::default());
    let engine = Arc::new(ConfigurableEngine::new(vec![]));
    let sqlite_inbox = Arc::new(
        lody_sqlite::SqliteInboxStore::open(lody_sqlite::SqliteDataLayout::with_machine_id(
            temp.path(),
            &mid.0,
        ))
        .expect("sqlite inbox for mcp chat"),
    );
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history: Arc::new(MemoryHistory::default()),
            inbox: sqlite_inbox as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(StubArtifacts),
            acp: Arc::new(RecordingAcpLauncher {
                state: Arc::clone(&acp),
            }),
            worktree: Arc::new(RecordingWorktree::default()),
            ..crate::support::noop_deps(mid.clone())
        },
        Duration::from_millis(80),
    )
    .with_permission_timeout(Duration::from_secs(60))
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    let rpc = runtime.session_history_rpc().expect("roost rpc");
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("u_mcp".to_string())),
    };

    let make_turn = |id: &str, prompt: &str, mcps: &[&str]| -> lody_ports::LoroPendingUserTurn {
        serde_json::from_value(json!({
            "turnId": id,
            "userId": "u_mcp",
            "prompt": prompt,
            "agentConfigId": "cfg-mcp-steer",
            "cliType": "custom",
            "agentType": "custom-mcp-steer",
            "mcpServerIds": mcps,
            "configOptionValues": {},
            "status": "pending",
        }))
        .expect("turn")
    };
    let read_roost_entry = |sid: &SessionId, tid: &str| {
        hub.roost_read_raw_entries(&ws, &sid.0)
            .expect("read roost")
            .into_iter()
            .find(|e| e["id"] == tid && e["role"] == "user")
            .unwrap_or_else(|| panic!("roost user entry {tid} not found"))
    };
    let wait_roost_handled = |sid: &SessionId, tid: &str| {
        let h_ref = Arc::clone(&hub);
        let ws_owned = ws.clone();
        let sid_owned = sid.0.clone();
        let tid_owned = tid.to_string();
        async move {
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let entries = h_ref.roost_read_raw_entries(&ws_owned, &sid_owned).unwrap();
                    let u_done = entries.iter().any(|e| {
                        e["id"] == tid_owned && e["role"] == "user" && e["status"] == "handled"
                    });
                    if u_done {
                        return entries;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap_or_else(|_| panic!("roost turn {tid_owned} never handled"))
        }
    };

    // 1. Roost + real mounted MCP ("mcp-1"), agent accepts steer -> delivered live once, never canceled.
    let p1 = acp.prompt_notify.subscribe_next();
    rpc.write_history(
        &ws,
        &roost_sid,
        "accept_input_and_dispatch",
        &json!({
            "entry": {
                "id": "t-mcp-1",
                "role": "user",
                "userId": "u_mcp",
                "timestamp": "2026-12-14T00:00:01Z",
                "status": "pending",
                "inputConfig": {
                    "prompt": "prompt-t-mcp-1",
                    "cliType": "custom",
                    "agentType": "custom-mcp-steer",
                    "agentConfigId": "cfg-mcp-steer",
                    "mcpServerIds": ["mcp-1"],
                },
            }
        }),
    )
    .expect("dispatch t-mcp-1");
    let sink_roost = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(5), p1)
        .await
        .expect("t-mcp-1 reached acp");
    {
        let mounts = acp.mcp_mounts.lock().expect("mcp_mounts");
        assert_eq!(mounts.len(), 1);
        assert_eq!(
            mounts[0]
                .iter()
                .map(|m| m.name.as_str())
                .collect::<Vec<_>>(),
            vec!["mcp-1"],
            "session must have mcp-1 mounted for this test to exercise non-default digest"
        );
    }

    rpc.write_history(
        &ws,
        &roost_sid,
        "append",
        &json!({
            "entry": {
                "id": "steer-mcp-applied",
                "role": "user",
                "userId": "u_mcp",
                "timestamp": "2026-12-14T00:00:02Z",
                "status": "pending_apply",
                "read": false,
                "inputConfig": {
                    "prompt": "prompt-steer-mcp-applied",
                    "cliType": "custom",
                    "agentType": "custom-mcp-steer",
                    "agentConfigId": "cfg-mcp-steer",
                    "mcpServerIds": ["mcp-1"],
                },
            }
        }),
    )
    .expect("append steer-mcp-applied");

    let res_applied = runtime
        .steer_session_rpc(
            &caller,
            &ws,
            &roost_sid,
            Some("assistant-t-mcp-1"),
            make_turn("steer-mcp-applied", "prompt-steer-mcp-applied", &["mcp-1"]),
        )
        .expect("steer on mounted MCP session");

    sink_roost.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-after-mcp-steer".to_string(),
    });
    sink_roost.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_runtime_idle(&runtime).await;
    let entry_applied = read_roost_entry(&roost_sid, "steer-mcp-applied");
    let deliveries_applied = acp
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| {
            a.as_str() == "steer:prompt-steer-mcp-applied"
                || a.as_str() == "send_prompt:prompt-steer-mcp-applied"
        })
        .count();
    assert_eq!(
        entry_applied["status"], "handled",
        "steered turn on MCP session must settle as handled, never canceled (rpc={res_applied:?}, deliveries={deliveries_applied}): {entry_applied}"
    );
    assert_eq!(
        deliveries_applied, 1,
        "steer-mcp-applied must reach ACP exactly once (rpc={res_applied:?})"
    );
    assert!(
        res_applied.applied,
        "same-MCP steer must reach the running agent instead of being trapped: {res_applied:?}"
    );
    assert_eq!(res_applied.disposition, "applied");

    // 2. Roost + mounted MCP ("mcp-1"), agent declines steer -> runs as follow-up turn once, never canceled.
    let p2 = acp.prompt_notify.subscribe_next();
    rpc.write_history(
        &ws,
        &roost_sid,
        "accept_input_and_dispatch",
        &json!({
            "entry": {
                "id": "t-mcp-2",
                "role": "user",
                "userId": "u_mcp",
                "timestamp": "2026-12-14T00:00:03Z",
                "status": "pending",
                "inputConfig": {
                    "prompt": "prompt-t-mcp-2",
                    "cliType": "custom",
                    "agentType": "custom-mcp-steer",
                    "agentConfigId": "cfg-mcp-steer",
                    "mcpServerIds": ["mcp-1"],
                },
            }
        }),
    )
    .expect("dispatch t-mcp-2");
    tokio::time::timeout(Duration::from_secs(5), p2)
        .await
        .expect("t-mcp-2 reached acp");
    assert_eq!(
        acp.launch_specs.lock().expect("specs").len(),
        1,
        "warm MCP agent must stay compatible and be reused after applied steer"
    );

    *acp.steer_result.lock().unwrap() = Some(SteerVerdict::NotApplied);
    rpc.write_history(
        &ws,
        &roost_sid,
        "append",
        &json!({
            "entry": {
                "id": "steer-mcp-declined",
                "role": "user",
                "userId": "u_mcp",
                "timestamp": "2026-12-14T00:00:04Z",
                "status": "pending_apply",
                "read": false,
                "inputConfig": {
                    "prompt": "prompt-steer-mcp-declined",
                    "cliType": "custom",
                    "agentType": "custom-mcp-steer",
                    "agentConfigId": "cfg-mcp-steer",
                    "mcpServerIds": ["mcp-1"],
                },
            }
        }),
    )
    .expect("append steer-mcp-declined");
    let res_declined = runtime
        .steer_session_rpc(
            &caller,
            &ws,
            &roost_sid,
            Some("assistant-t-mcp-2"),
            make_turn(
                "steer-mcp-declined",
                "prompt-steer-mcp-declined",
                &["mcp-1"],
            ),
        )
        .expect("declined steer on mounted MCP session");
    assert!(!res_declined.applied);
    assert!(res_declined.recovery_owned);

    let p_followup = acp.prompt_notify.subscribe_next();
    sink_roost.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-t-mcp-2".to_string(),
    });
    sink_roost.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    tokio::time::timeout(Duration::from_secs(5), p_followup)
        .await
        .expect("declined steer must run as follow-up turn after t-mcp-2");
    sink_roost.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-steer-mcp-declined".to_string(),
    });
    sink_roost.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_roost_handled(&roost_sid, "steer-mcp-declined").await;
    wait_until_runtime_idle(&runtime).await;
    assert_eq!(
        acp.actions
            .lock()
            .expect("actions")
            .iter()
            .filter(|a| a.as_str() == "send_prompt:prompt-steer-mcp-declined")
            .count(),
        1,
        "declined steer must execute as a follow-up prompt exactly once"
    );

    // 3. Roost + mounted MCP ("mcp-1"), explicit MCP change to ["mcp-2"] via agent-to-agent
    // lody_session_chat(deliveryMode="steer") must skip live steer and run queued with mcp-2.
    let p3 = acp.prompt_notify.subscribe_next();
    rpc.write_history(
        &ws,
        &roost_sid,
        "accept_input_and_dispatch",
        &json!({
            "entry": {
                "id": "t-mcp-3",
                "role": "user",
                "userId": "u_mcp",
                "timestamp": "2026-12-14T00:00:05Z",
                "status": "pending",
                "inputConfig": {
                    "prompt": "prompt-t-mcp-3",
                    "cliType": "custom",
                    "agentType": "custom-mcp-steer",
                    "agentConfigId": "cfg-mcp-steer",
                    "mcpServerIds": ["mcp-1"],
                },
            }
        }),
    )
    .expect("dispatch t-mcp-3");
    tokio::time::timeout(Duration::from_secs(5), p3)
        .await
        .expect("t-mcp-3 reached acp");

    let p_req = acp.prompt_notify.subscribe_next();
    rpc.write_history(
        &ws,
        &requester_sid,
        "accept_input_and_dispatch",
        &json!({
            "entry": {
                "id": "req-turn-1",
                "role": "user",
                "userId": "u_mcp",
                "timestamp": "2026-12-14T00:00:05Z",
                "status": "pending",
                "inputConfig": {
                    "prompt": "prompt-requester-active",
                    "cliType": "custom",
                    "agentType": "custom-mcp-steer",
                    "agentConfigId": "cfg-mcp-steer",
                },
            }
        }),
    )
    .expect("dispatch req-turn-1");
    let sink_req = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(5), p_req)
        .await
        .expect("req-turn-1 reached acp");

    let agent_caller = VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: requester_sid.clone(),
        machine_id: mid.clone(),
        account_id: Some(UserId("u_mcp".to_string())),
    };
    let chat_same_mcp = runtime
        .execute_async(
            &agent_caller,
            AppCommand::McpSessionChat {
                req: McpChatRequest {
                    workspace_id: ws.clone(),
                    invoking_session_id: requester_sid.clone(),
                    session_id: roost_sid.0.clone(),
                    operation_id: Some("op-steer-same-mcp".to_string()),
                    prompt: "agent-steer-same-mcp".to_string(),
                    delivery_mode: Some("steer".to_string()),
                    steer_active_turn: None,
                    quotes: None,
                    mode_id: None,
                    model_id: None,
                    config_option_values: None,
                    mcp_server_ids: None,
                    deadline_seconds: None,
                    attachments: None,
                    items: None,
                    defaults: None,
                    wait: None,
                    source_turn_id: Some("req-turn-1".to_string()),
                },
            },
        )
        .await
        .expect("agent steer same mcp");
    let AppResponse::McpOrchestration(lody_app::McpOrchestrationOutcome::Json {
        payload: same_json,
    }) = chat_same_mcp
    else {
        panic!("expected json response for same-mcp chat, got {chat_same_mcp:?}");
    };
    assert_eq!(
        same_json["delivery"], "steered",
        "agent steer inheriting mounted MCP must deliver live: {same_json}"
    );

    let chat_changed_mcp = runtime
        .execute_async(
            &agent_caller,
            AppCommand::McpSessionChat {
                req: McpChatRequest {
                    workspace_id: ws.clone(),
                    invoking_session_id: requester_sid.clone(),
                    session_id: roost_sid.0.clone(),
                    operation_id: Some("op-steer-changed-mcp".to_string()),
                    prompt: "agent-steer-changed-mcp".to_string(),
                    delivery_mode: Some("steer".to_string()),
                    steer_active_turn: None,
                    quotes: None,
                    mode_id: None,
                    model_id: None,
                    config_option_values: None,
                    mcp_server_ids: Some(vec!["mcp-2".to_string()]),
                    deadline_seconds: None,
                    attachments: None,
                    items: None,
                    defaults: None,
                    wait: None,
                    source_turn_id: Some("req-turn-2".to_string()),
                },
            },
        )
        .await
        .expect("agent steer changed mcp");
    let AppResponse::McpOrchestration(lody_app::McpOrchestrationOutcome::Json {
        payload: changed_json,
    }) = chat_changed_mcp
    else {
        panic!("expected json response for changed-mcp chat, got {chat_changed_mcp:?}");
    };
    assert_eq!(
        changed_json["delivery"], "queued",
        "agent steer explicitly changing MCP must queue instead of steering old process: {changed_json}"
    );
    let changed_turn_id = changed_json["items"][0]["target"]["userTurnId"]
        .as_str()
        .expect("changed turn id")
        .to_string();
    assert!(
        !acp.actions
            .lock()
            .expect("actions")
            .iter()
            .any(|a| a.starts_with("steer:") && a.contains("agent-steer-changed-mcp")),
        "explicit MCP change must never steer into the active mcp-1 process"
    );

    let p_mcp2 = acp.prompt_notify.subscribe_next();
    sink_roost.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-t-mcp-3".to_string(),
    });
    sink_roost.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    let sink_mcp2 = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(5), p_mcp2)
        .await
        .expect("queued changed-mcp turn must launch fresh ACP");
    {
        let mounts = acp.mcp_mounts.lock().expect("mcp_mounts");
        assert_eq!(
            mounts
                .last()
                .expect("last mounts")
                .iter()
                .map(|m| m.name.as_str())
                .collect::<Vec<_>>(),
            vec!["mcp-2"],
            "queued changed-mcp turn must mount mcp-2 on fresh ACP"
        );
    }
    sink_mcp2.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-mcp-2".to_string(),
    });
    sink_mcp2.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_roost_handled(&roost_sid, &changed_turn_id).await;
    sink_req.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-requester".to_string(),
    });
    sink_req.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_roost_handled(&requester_sid, "req-turn-1").await;
    wait_until_runtime_idle(&runtime).await;

    // 4. Legacy Loro + real mounted MCP ("mcp-1") -> steer applies live and settles as handled.
    let p_loro = acp.prompt_notify.subscribe_next();
    hub.mutate_loro_session_doc(
        &ws,
        &loro_sid.0,
        false,
        &lody_ports::LoroSessionDocMutation::AppendUserTurn {
            turn_id: "loro-t1".to_string(),
            user_id: "u_mcp".to_string(),
            author: None,
            status: "pending".to_string(),
            text: "prompt-loro-t1".to_string(),
            items: Some(vec![json!({"type": "text", "text": "prompt-loro-t1"})]),
            input_config: json!({
                "prompt": "prompt-loro-t1",
                "cliType": "custom",
                "agentType": "custom-mcp-steer",
                "agentConfigId": "cfg-mcp-steer",
                "mcpServerIds": ["mcp-1"],
            }),
            timestamp: "2026-12-14T00:00:06Z".to_string(),
        },
    )
    .expect("append loro-t1");
    hub.update_loro_session_meta_fields(
        &ws,
        &loro_sid.0,
        &BTreeMap::from([("latestUserMsgId".to_string(), json!("loro-t1"))]),
    )
    .expect("set latestUserMsgId for loro-t1");
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    let sink_loro = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(5), p_loro)
        .await
        .expect("loro-t1 reached acp");

    hub.mutate_loro_session_doc(
        &ws,
        &loro_sid.0,
        false,
        &lody_ports::LoroSessionDocMutation::AppendUserTurn {
            turn_id: "loro-steer-mcp".to_string(),
            user_id: "u_mcp".to_string(),
            author: None,
            status: "pending_apply".to_string(),
            text: "prompt-loro-steer-mcp".to_string(),
            items: Some(vec![
                json!({"type": "text", "text": "prompt-loro-steer-mcp"}),
            ]),
            input_config: json!({
                "prompt": "prompt-loro-steer-mcp",
                "cliType": "custom",
                "agentType": "custom-mcp-steer",
                "agentConfigId": "cfg-mcp-steer",
                "mcpServerIds": ["mcp-1"],
            }),
            timestamp: "2026-12-14T00:00:07Z".to_string(),
        },
    )
    .expect("append loro-steer-mcp");
    let res_loro = runtime
        .steer_session_rpc(
            &caller,
            &ws,
            &loro_sid,
            Some("assistant-loro-t1"),
            make_turn("loro-steer-mcp", "prompt-loro-steer-mcp", &["mcp-1"]),
        )
        .expect("loro steer on mounted MCP");
    assert!(
        res_loro.applied,
        "Loro same-MCP steer must apply live: {res_loro:?}"
    );
    sink_loro.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-loro-mcp".to_string(),
    });
    sink_loro.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_runtime_idle(&runtime).await;
    let loro_entries = hub
        .read_loro_session_history_entries(&ws, &loro_sid.0)
        .expect("read loro entries");
    let loro_steer_entry = loro_entries
        .iter()
        .find(|e| e["id"] == "loro-steer-mcp")
        .expect("loro steer entry");
    assert_eq!(
        loro_steer_entry["status"], "handled",
        "Loro steer on MCP session must settle as handled, never canceled: {loro_steer_entry}"
    );

    // 5. Control: session without MCP keeps unchanged steer behavior.
    let p_plain = acp.prompt_notify.subscribe_next();
    rpc.write_history(
        &ws,
        &plain_sid,
        "accept_input_and_dispatch",
        &json!({
            "entry": {
                "id": "t-plain-1",
                "role": "user",
                "userId": "u_mcp",
                "timestamp": "2026-12-14T00:00:08Z",
                "status": "pending",
                "inputConfig": {
                    "prompt": "prompt-t-plain-1",
                    "cliType": "custom",
                    "agentType": "custom-mcp-steer",
                    "agentConfigId": "cfg-mcp-steer",
                },
            }
        }),
    )
    .expect("dispatch t-plain-1");
    let sink_plain = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(5), p_plain)
        .await
        .expect("t-plain-1 reached acp");
    assert!(
        acp.mcp_mounts
            .lock()
            .expect("mcp_mounts")
            .last()
            .expect("last mounts")
            .is_empty(),
        "control session must have no MCP mounted"
    );
    rpc.write_history(
        &ws,
        &plain_sid,
        "append",
        &json!({
            "entry": {
                "id": "steer-plain",
                "role": "user",
                "userId": "u_mcp",
                "timestamp": "2026-12-14T00:00:09Z",
                "status": "pending_apply",
                "read": false,
                "inputConfig": {
                    "prompt": "prompt-steer-plain",
                    "cliType": "custom",
                    "agentType": "custom-mcp-steer",
                    "agentConfigId": "cfg-mcp-steer",
                },
            }
        }),
    )
    .expect("append steer-plain");
    let res_plain = runtime
        .steer_session_rpc(
            &caller,
            &ws,
            &plain_sid,
            Some("assistant-t-plain-1"),
            make_turn("steer-plain", "prompt-steer-plain", &[]),
        )
        .expect("plain steer");
    assert!(res_plain.applied);
    sink_plain.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-plain".to_string(),
    });
    sink_plain.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_roost_handled(&plain_sid, "steer-plain").await;
    wait_until_runtime_idle(&runtime).await;

    runtime.shutdown().await;
}
