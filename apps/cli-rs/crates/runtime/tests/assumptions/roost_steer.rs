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
async fn earlier_pending_history_turn_blocks_later_steer_from_jumping_ahead() {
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
        let steer = |id: &str, config: serde_json::Value| {
            runtime
                .verified_session_control(
                    &caller,
                    ws,
                    "session/steer",
                    json!({
                        "sessionId": sid.0,
                        "expectedTurnId": "assistant-active",
                        "userTurnId": id,
                        "userId": "local-host",
                        "timestamp": "2026-12-01T00:00:00Z",
                        "inputConfig": config,
                    }),
                )
                .unwrap()
        };

        if is_roost {
            let rpc = runtime.session_history_rpc().expect("roost rpc");
            for (id, cfg) in [
                (
                    "mismatched-earlier",
                    json!({"prompt": "needs new mode", "mcpServerIds": ["mcp-extra"]}),
                ),
                ("later-compatible", json!({"prompt": "follow-up"})),
            ] {
                rpc.write_history(
                    ws,
                    sid,
                    "append",
                    &json!({
                        "entry": {
                            "id": id, "role": "user", "userId": "local-host",
                            "timestamp": "2026-12-01T00:00:01Z", "status": "pending_apply",
                            "read": false, "inputConfig": cfg,
                        }
                    }),
                )
                .unwrap();
            }
            let first = steer(
                "mismatched-earlier",
                json!({"prompt": "needs new mode", "mcpServerIds": ["mcp-extra"]}),
            );
            assert_eq!(first["disposition"], "unsupported");
            assert_eq!(first["recoveryOwned"], true);
        } else {
            dp.mutate_loro_session_doc(
                ws,
                &sid.0,
                false,
                &lody_ports::LoroSessionDocMutation::AppendInterruptedContinuation {
                    interrupted_turn_id: "active".into(),
                    continuation_turn_id: "mismatched-earlier".into(),
                    user_id: Some("local-host".into()),
                    text: "needs new mode".into(),
                    timestamp: "2026-12-01T00:00:01Z".into(),
                },
            )
            .unwrap();
        }

        let second = steer("later-compatible", json!({"prompt": "follow-up"}));
        assert_eq!(second["applied"], false);
        assert_eq!(second["disposition"], "unsupported");
        assert!(
            acp.actions
                .lock()
                .unwrap()
                .iter()
                .all(|a| !a.starts_with("steer:"))
        );

        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".into(),
        });
        runtime.shutdown().await;
    }
}
