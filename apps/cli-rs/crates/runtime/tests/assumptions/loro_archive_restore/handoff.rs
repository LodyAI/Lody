use super::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_multi_machine_foreign_observe_only_and_handoff_preserves_state() {
    let dir_rust = tempfile::tempdir().expect("rust tempdir");
    let dir_ts = tempfile::tempdir().expect("ts tempdir");
    let mid_rust = MachineId("m_rust_a4".to_string());
    let mid_ts = MachineId("m_ts_a4".to_string());
    let ws = WorkspaceId("lw_a4_owner".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };

    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox = Arc::new(MemoryInbox::default());
    let (runtime_rust, hub_rust, _repo_rust, push_sink_rust) = build_real_loro_runtime(
        dir_rust.path(),
        &mid_rust,
        Arc::clone(&acp_state),
        Arc::clone(&history),
        inbox,
    );
    let hub_ts = lody_engine::LoroEngineHub::open_dir(dir_ts.path(), mid_ts.clone())
        .expect("open independent TS LoroEngineHub");

    let sid_foreign = SessionId("s_a4_foreign".to_string());
    let sid_probe = SessionId("s_a4_probe".to_string());
    seed_loro_session_with_agent(&hub_rust, &ws, &mid_rust, &sid_probe.0, false);
    seed_loro_session_with_agent(&hub_ts, &ws, &mid_ts, &sid_foreign.0, false);
    append_doc_pending_user_turn(&hub_ts, &ws, &sid_foreign.0, "t_ts_1", "ts initial prompt");

    let doc_room_foreign = DataPlaneRoom::Doc {
        doc_id: format!("session-{}", sid_foreign.0),
    };
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &DataPlaneRoom::Meta);
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &doc_room_foreign);
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    runtime_rust.notify_data_plane_room_changed(&ws, &doc_room_foreign);

    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid_foreign,
                make_loro_pending_turn("t_rust_steal", "rust must not accept foreign"),
            )
            .expect("foreign offer_rpc_turn"),
        "not-owned"
    );
    let steer_foreign = runtime_rust
        .steer_session_rpc(
            &caller,
            &ws,
            &sid_foreign,
            Some("t_ts_1"),
            make_loro_pending_turn("t_rust_steer_steal", "rust must not steer foreign"),
        )
        .expect("foreign steer_session_rpc");
    assert!(!steer_foreign.applied);
    assert!(!steer_foreign.recovery_owned);
    assert_eq!(steer_foreign.disposition, "no-active-turn");

    // Probe turn flushes runner work queues without sleep so we observe steady state.
    let probe_ctx = ProbeCtx {
        runtime: &runtime_rust,
        hub: &hub_rust,
        caller: &caller,
        ws: &ws,
        acp_state: &acp_state,
        push_sink: &push_sink_rust,
    };
    let probe_sink =
        run_probe_turn_inner(&probe_ctx, &sid_probe, "t_probe_1", "probe flush 1", None).await;

    let foreign_meta = hub_rust
        .read_session_meta_entry(&ws, &sid_foreign.0)
        .expect("read foreign meta")
        .expect("foreign meta present");
    assert_eq!(foreign_meta.machine_id, mid_ts.0);
    assert_eq!(foreign_meta.last_handled_user_msg_id, None);
    let foreign_history = hub_rust
        .read_loro_session_history_entries(&ws, &sid_foreign.0)
        .expect("read foreign history");
    assert_eq!(
        foreign_history[0].get("status").and_then(Value::as_str),
        Some("pending")
    );

    // 2. Explicit handoff to Rust executes pending `t_ts_1`.
    let prompt_ts1 = acp_state.prompt_notify.subscribe_next();
    set_loro_session_machine_and_status(
        &hub_ts,
        &ws,
        &sid_foreign.0,
        &mid_rust.0,
        json!({ "type": "idle" }),
        None,
    );
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &DataPlaneRoom::Meta);
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    let sink_ts1 = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_ts1)
        .await
        .expect("handed-off t_ts_1 launched on Rust");
    sink_ts1.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(&hub_rust, &ws, &sid_foreign.0, "t_ts_1", &push_sink_rust).await;

    // 3. Switch ownership back to TS mid-turn (reusing warm agent) + with an RPC queued turn: Rust must release locally without clobbering TS state or retaining queued turns.
    let prompt_rust_active = acp_state.prompt_notify.subscribe_next();
    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid_foreign,
                make_loro_pending_turn("t_rust_active", "rust active before switch away"),
            )
            .expect("dispatch active before handoff back"),
        "accepted"
    );
    tokio::time::timeout(Duration::from_secs(2), prompt_rust_active)
        .await
        .expect("t_rust_active sent prompt on warm agent");
    wait_until_live_state(
        &runtime_rust,
        &caller,
        &ws,
        &sid_foreign,
        "running",
        &push_sink_rust,
    )
    .await;
    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid_foreign,
                make_loro_pending_turn("t_rust_queued_stale", "queued before switch away"),
            )
            .expect("queue turn before switch away"),
        "accepted"
    );

    sync_room_delta_between_hubs(&hub_rust, &hub_ts, &ws, &DataPlaneRoom::Meta);
    set_loro_session_machine_and_status(
        &hub_ts,
        &ws,
        &sid_foreign.0,
        &mid_ts.0,
        json!({ "type": "running" }),
        Some("t_ts_owner_next"),
    );
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &DataPlaneRoom::Meta);
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    wait_until_live_state(
        &runtime_rust,
        &caller,
        &ws,
        &sid_foreign,
        "unknown",
        &push_sink_rust,
    )
    .await;
    run_probe_turn_inner(
        &probe_ctx,
        &sid_probe,
        "t_probe_2",
        "probe flush 2",
        Some(&probe_sink),
    )
    .await;

    let meta_after_switch_away = hub_rust
        .read_session_meta_entry(&ws, &sid_foreign.0)
        .expect("read meta after switch away")
        .expect("meta present");
    assert_eq!(meta_after_switch_away.machine_id, mid_ts.0);
    assert_eq!(
        meta_after_switch_away.processing_user_msg_id.as_deref(),
        Some("t_ts_owner_next"),
        "releasing foreign session must never overwrite new machine processingUserMsgId"
    );
    assert_eq!(
        meta_after_switch_away.last_handled_user_msg_id.as_deref(),
        Some("t_ts_1"),
        "releasing foreign session must not advance or clobber lastHandledUserMsgId"
    );

    // 4. Switching back to Rust must NOT execute stale pre-switch `t_rust_queued_stale`.
    set_loro_session_machine_and_status(
        &hub_rust,
        &ws,
        &sid_foreign.0,
        &mid_rust.0,
        json!({ "type": "idle" }),
        None,
    );
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    run_probe_turn_inner(
        &probe_ctx,
        &sid_probe,
        "t_probe_3",
        "probe flush 3",
        Some(&probe_sink),
    )
    .await;

    let prompts: Vec<String> = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.starts_with("send_prompt:"))
        .cloned()
        .collect();
    assert!(
        !prompts
            .iter()
            .any(|p| p.contains("queued before switch away")),
        "stale rpc_pending_turns must be evicted on foreign release: {prompts:?}"
    );
    assert!(
        prompts.iter().any(|p| p == "send_prompt:ts initial prompt"),
        "handed-off turn must execute once on Rust: {prompts:?}"
    );

    runtime_rust.shutdown().await;
}

struct ForeignAssistantStream<'a> {
    sid: &'a str,
    assistant_id: &'a str,
    user_turn_id: &'a str,
    chunks: usize,
}

fn stream_foreign_assistant_chunks(
    hub_ts: &lody_engine::LoroEngineHub,
    hub_rust: &lody_engine::LoroEngineHub,
    runtime_rust: &DaemonRuntime,
    ws: &WorkspaceId,
    stream: ForeignAssistantStream<'_>,
) {
    let doc_room = DataPlaneRoom::Doc {
        doc_id: format!("session-{}", stream.sid),
    };
    hub_ts
        .mutate_loro_session_doc(
            ws,
            stream.sid,
            false,
            &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: stream.assistant_id.to_string(),
                user_turn_id: stream.user_turn_id.to_string(),
                timestamp: "2026-12-12T10:01:00.000Z".to_string(),
                started_at: 1000,
                model_info: None,
            },
        )
        .expect("seed foreign assistant turn");
    for i in 0..stream.chunks {
        hub_ts
            .mutate_loro_session_doc(
                ws,
                stream.sid,
                false,
                &lody_ports::LoroSessionDocMutation::AppendAssistantText {
                    assistant_id: stream.assistant_id.to_string(),
                    text: format!("chunk {i} "),
                },
            )
            .expect("append foreign chunk");
        sync_room_delta_between_hubs(hub_ts, hub_rust, ws, &doc_room);
        runtime_rust.notify_data_plane_room_changed(ws, &doc_room);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_foreign_observer_doc_updates_emit_zero_presence_and_handoff_clears_once() {
    let dir_rust = tempfile::tempdir().expect("rust tempdir");
    let dir_ts = tempfile::tempdir().expect("ts tempdir");
    let mid_rust = MachineId("m_rust_pres".to_string());
    let mid_ts = MachineId("m_ts_pres".to_string());
    let ws = WorkspaceId("lw_pres_obs".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };

    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox = Arc::new(MemoryInbox::default());
    let (runtime_rust, hub_rust, _repo_rust, push_sink_rust) = build_real_loro_runtime(
        dir_rust.path(),
        &mid_rust,
        Arc::clone(&acp_state),
        Arc::clone(&history),
        inbox,
    );
    let hub_ts = lody_engine::LoroEngineHub::open_dir(dir_ts.path(), mid_ts.clone())
        .expect("open TS LoroEngineHub");

    let sid_probe = SessionId("s_pres_probe".to_string());
    let sid_obs = SessionId("s_pres_foreign_obs".to_string());
    let sid_pre_meta = SessionId("s_pres_pre_meta".to_string());
    let sid_handoff = SessionId("s_pres_handoff".to_string());
    seed_loro_session_with_agent(&hub_rust, &ws, &mid_rust, &sid_probe.0, false);
    seed_loro_session_with_agent(&hub_rust, &ws, &mid_rust, &sid_handoff.0, false);
    seed_loro_session_with_agent(&hub_ts, &ws, &mid_ts, &sid_obs.0, false);
    append_doc_pending_user_turn(&hub_ts, &ws, &sid_obs.0, "t_obs_1", "foreign observed turn");

    // 1. Pure observer receives N incremental Doc updates + Meta refreshes -> 0 presence writes.
    let doc_obs = DataPlaneRoom::Doc {
        doc_id: format!("session-{}", sid_obs.0),
    };
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &DataPlaneRoom::Meta);
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &doc_obs);
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    runtime_rust.notify_data_plane_room_changed(&ws, &doc_obs);

    stream_foreign_assistant_chunks(
        &hub_ts,
        &hub_rust,
        &runtime_rust,
        &ws,
        ForeignAssistantStream {
            sid: &sid_obs.0,
            assistant_id: "a_obs_1",
            user_turn_id: "t_obs_1",
            chunks: 5,
        },
    );
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    // 2. Temporarily unknown meta (`Ok(None)` before Meta lands) preserves stashed RPC turn without presence write.
    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid_pre_meta,
                make_loro_pending_turn("t_pre_meta_1", "pre meta rpc turn"),
            )
            .expect("accept pre-meta rpc turn"),
        "accepted"
    );
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    let probe_ctx = ProbeCtx {
        runtime: &runtime_rust,
        hub: &hub_rust,
        caller: &caller,
        ws: &ws,
        acp_state: &acp_state,
        push_sink: &push_sink_rust,
    };
    let probe_sink = run_probe_turn_inner(
        &probe_ctx,
        &sid_probe,
        "t_pres_probe_1",
        "probe flush obs",
        None,
    )
    .await;

    {
        let pres = push_sink_rust.last_presences.lock().expect("presences");
        assert_eq!(pres.iter().filter(|(sid, _)| sid == &sid_obs.0).count(), 0);
        assert_eq!(
            pres.iter()
                .filter(|(sid, _)| sid == &sid_pre_meta.0)
                .count(),
            0
        );
    }

    // Once Meta lands for `sid_pre_meta`, the preserved RPC turn dispatches and finishes cleanly.
    seed_loro_session_with_agent(&hub_rust, &ws, &mid_rust, &sid_pre_meta.0, false);
    let prompt_pre_meta = acp_state.prompt_notify.subscribe_next();
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    let sink_pre_meta = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_pre_meta)
        .await
        .expect("pre-meta rpc turn dispatched once Meta landed");
    sink_pre_meta.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(
        &hub_rust,
        &ws,
        &sid_pre_meta.0,
        "t_pre_meta_1",
        &push_sink_rust,
    )
    .await;

    // 3. Prior owner holding an execution slot clears presence ONCE on definitive handoff, then 0 on later Doc updates.
    let _handoff_sink = run_probe_turn_inner(
        &probe_ctx,
        &sid_handoff,
        "t_h1",
        "owned turn before handoff",
        None,
    )
    .await;
    wait_until_live_state(
        &runtime_rust,
        &caller,
        &ws,
        &sid_handoff,
        "idle",
        &push_sink_rust,
    )
    .await;

    push_sink_rust
        .last_presences
        .lock()
        .expect("presences")
        .clear();
    sync_room_delta_between_hubs(&hub_rust, &hub_ts, &ws, &DataPlaneRoom::Meta);
    set_loro_session_machine_and_status(
        &hub_ts,
        &ws,
        &sid_handoff.0,
        &mid_ts.0,
        json!({ "type": "idle" }),
        None,
    );
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &DataPlaneRoom::Meta);
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    wait_until_live_state(
        &runtime_rust,
        &caller,
        &ws,
        &sid_handoff,
        "unknown",
        &push_sink_rust,
    )
    .await;

    let doc_handoff = DataPlaneRoom::Doc {
        doc_id: format!("session-{}", sid_handoff.0),
    };
    sync_room_delta_between_hubs(&hub_rust, &hub_ts, &ws, &doc_handoff);
    stream_foreign_assistant_chunks(
        &hub_ts,
        &hub_rust,
        &runtime_rust,
        &ws,
        ForeignAssistantStream {
            sid: &sid_handoff.0,
            assistant_id: "a_ts_2",
            user_turn_id: "t_ts_2",
            chunks: 4,
        },
    );
    run_probe_turn_inner(
        &probe_ctx,
        &sid_probe,
        "t_pres_probe_2",
        "probe flush handoff",
        Some(&probe_sink),
    )
    .await;

    let handoff_presences: Vec<Option<Value>> = push_sink_rust
        .last_presences
        .lock()
        .expect("presences")
        .iter()
        .filter(|(sid, _)| sid == &sid_handoff.0)
        .map(|(_, st)| st.clone())
        .collect();
    assert_eq!(handoff_presences, vec![None]);

    runtime_rust.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_cold_mid_launch_handoff_aborts_spawn_preserves_ts_and_discards_stale_queue() {
    let dir_rust = tempfile::tempdir().expect("rust tempdir");
    let dir_ts = tempfile::tempdir().expect("ts tempdir");
    let mid_rust = MachineId("m_rust_cold_handoff".to_string());
    let mid_ts = MachineId("m_ts_cold_handoff".to_string());
    let ws = WorkspaceId("lw_cold_handoff".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };

    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox = Arc::new(MemoryInbox::default());
    let (runtime_rust, hub_rust, _repo_rust, push_sink_rust) = build_real_loro_runtime(
        dir_rust.path(),
        &mid_rust,
        Arc::clone(&acp_state),
        Arc::clone(&history),
        inbox,
    );
    let hub_ts = lody_engine::LoroEngineHub::open_dir(dir_ts.path(), mid_ts.clone())
        .expect("open TS LoroEngineHub");

    let sid = SessionId("s_cold_mid_launch".to_string());
    seed_loro_session_with_agent(&hub_rust, &ws, &mid_rust, &sid.0, false);

    // 1. Start a genuine cold launch and hold it inside `RecordingAcpLauncher::launch_session`.
    let (gate_tx, gate_rx) = std::sync::mpsc::channel();
    *acp_state.launch_gate.lock().expect("gate lock") = Some(gate_rx);
    let launch_entered = acp_state.launch_entered.subscribe_next();
    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_cold_1", "cold mid-launch prompt"),
            )
            .expect("dispatch cold turn"),
        "accepted"
    );
    tokio::time::timeout(Duration::from_secs(2), launch_entered)
        .await
        .expect("cold launch entered launch gate");
    assert_eq!(
        acp_state.launch_cwds.lock().expect("launch_cwds").len(),
        1,
        "cold launch must be observed before handoff"
    );
    assert!(
        acp_state.actions.lock().expect("actions").is_empty(),
        "send_prompt must not run while launch_gate holds startup"
    );

    // 2. Queue another RPC turn during blocked cold launch, then hand ownership back to TS.
    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_cold_queued_stale", "queued rpc during cold launch"),
            )
            .expect("queue rpc turn during cold launch"),
        "accepted"
    );
    sync_room_delta_between_hubs(&hub_rust, &hub_ts, &ws, &DataPlaneRoom::Meta);
    set_loro_session_machine_and_status(
        &hub_ts,
        &ws,
        &sid.0,
        &mid_ts.0,
        json!({ "type": "running" }),
        Some("t_ts_active_next"),
    );
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &DataPlaneRoom::Meta);
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    wait_until_live_state(
        &runtime_rust,
        &caller,
        &ws,
        &sid,
        "unknown",
        &push_sink_rust,
    )
    .await;

    // 3. Unblock startup only after Rust completed foreign handoff release; stale launch must terminate without running.
    let sink_registered = acp_state.sink_notify.subscribe_next();
    let stale_terminated = acp_state.terminate_notify.subscribe_next();
    gate_tx.send(()).expect("release launch gate");
    tokio::time::timeout(Duration::from_secs(2), sink_registered)
        .await
        .expect("blocked launch_session returned after gate release");
    assert!(
        acp_state.sinks.lock().expect("sinks").pop_front().is_some(),
        "drain stale launch sink"
    );
    tokio::time::timeout(Duration::from_secs(2), stale_terminated)
        .await
        .expect("superseded cold spawn must be terminated on release");

    let doc_room = DataPlaneRoom::Doc {
        doc_id: format!("session-{}", sid.0),
    };
    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_foreign_rejected", "foreign offer rejected"),
            )
            .expect("foreign offer while TS owns"),
        "not-owned"
    );
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    runtime_rust.notify_data_plane_room_changed(&ws, &doc_room);

    let meta_under_ts = hub_rust
        .read_session_meta_entry(&ws, &sid.0)
        .expect("read meta while TS owns")
        .expect("meta present");
    assert_eq!(meta_under_ts.machine_id, mid_ts.0);
    assert_eq!(
        meta_under_ts.processing_user_msg_id.as_deref(),
        Some("t_ts_active_next"),
        "aborted cold launch release must not overwrite TS processingUserMsgId"
    );
    assert_eq!(
        meta_under_ts.last_handled_user_msg_id, None,
        "aborted cold launch release must not advance lastHandledUserMsgId"
    );

    // 4. Switch ownership back to Rust + deliver repeated notifications and a valid new turn.
    set_loro_session_machine_and_status(
        &hub_rust,
        &ws,
        &sid.0,
        &mid_rust.0,
        json!({ "type": "idle" }),
        None,
    );
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    runtime_rust.notify_data_plane_room_changed(&ws, &doc_room);

    let prompt_after = acp_state.prompt_notify.subscribe_next();
    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_after_return", "valid turn after mid-launch handoff"),
            )
            .expect("dispatch valid turn after return"),
        "accepted"
    );
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    let sink_after = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_after)
        .await
        .expect("valid turn prompt sent after ownership return");
    sink_after.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(&hub_rust, &ws, &sid.0, "t_after_return", &push_sink_rust).await;

    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_after_return", "valid turn after mid-launch handoff"),
            )
            .expect("re-offer settled turn returns already-terminal"),
        "already-terminal"
    );
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    runtime_rust.notify_data_plane_room_changed(&ws, &doc_room);

    let probe_ctx = ProbeCtx {
        runtime: &runtime_rust,
        hub: &hub_rust,
        caller: &caller,
        ws: &ws,
        acp_state: &acp_state,
        push_sink: &push_sink_rust,
    };
    run_probe_turn_inner(
        &probe_ctx,
        &sid,
        "t_after_confirm",
        "confirm no duplicate after notifications",
        Some(&sink_after),
    )
    .await;

    let actions = acp_state.actions.lock().expect("actions").clone();
    let prompts: Vec<String> = actions
        .iter()
        .filter(|a| a.starts_with("send_prompt:"))
        .cloned()
        .collect();
    assert_eq!(
        prompts,
        vec![
            "send_prompt:valid turn after mid-launch handoff",
            "send_prompt:confirm no duplicate after notifications",
        ],
        "stale t_cold_1 and t_cold_queued_stale must never execute, and valid turns run once: {prompts:?}"
    );
    assert_eq!(
        actions.iter().filter(|a| a.as_str() == "terminate").count(),
        1,
        "stale unblocked cold launch must be terminated once: {actions:?}"
    );
    assert_eq!(
        acp_state.launch_cwds.lock().expect("launch_cwds").len(),
        2,
        "only aborted cold launch + fresh return launch should call launch_session"
    );

    runtime_rust.shutdown().await;
}
