use super::*;
use lody_ports::LoroSessionDocMutation;

fn authorized() -> RemoteTestControlPlane {
    RemoteTestControlPlane {
        auth_user: Some("user-1".to_string()),
        denied_machines: BTreeSet::new(),
        denied_projects: BTreeSet::new(),
        fail_kind: None,
    }
}

fn seed_busy(bridge: &BridgedRemoteSyncHandle, ws: &WorkspaceId, sid: &str, roost: bool) {
    let meta = BTreeMap::from([
        ("id".to_owned(), json!(sid)),
        ("machineId".to_owned(), json!("machine-remote")),
        ("userId".to_owned(), json!("user-1")),
        ("agentConfigId".to_owned(), json!("cfg-remote-1")),
        ("processingUserMsgId".to_owned(), json!("old")),
        ("latestUserMsgId".to_owned(), json!("old")),
        (
            "historyBackend".to_owned(),
            json!(if roost { "roost" } else { "loro" }),
        ),
    ]);
    bridge
        .remote_hub
        .create_loro_session_meta(ws, sid, &meta)
        .unwrap();
    bridge
        .remote_hub
        .mutate_loro_session_doc(
            ws,
            sid,
            roost,
            &LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "assistant:old".to_string(),
                user_turn_id: "old".to_string(),
                timestamp: format_iso_millis(1_760_000_000_000),
                started_at: 1_760_000_000_000,
                model_info: None,
            },
        )
        .unwrap();
    bridge.refresh_workspace_meta(&ws.0).unwrap();
}

async fn send(runtime: &DaemonRuntime, req: McpChatRequest) -> Value {
    extract_json_payload(
        runtime
            .execute_async(
                &caller_principal("user-1"),
                AppCommand::McpSessionChat { req },
            )
            .await
            .unwrap(),
    )
}

fn interrupt_request(sid: &str) -> McpChatRequest {
    let mut req = make_chat_req("op-force-remote", sid, "continue here");
    req.delivery_mode = Some("interrupt".to_owned());
    req
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn interrupt_admits_before_cancel_preserves_queue_and_never_retargets() {
    let ws = WorkspaceId("ws-remote-1".to_owned());
    let sid = "remote-busy";
    let (runtime, _, remote, bridge, _, _) = setup_remote_env(authorized(), true, false).await;
    seed_busy(&bridge, &ws, sid, false);
    remote
        .mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &LoroSessionDocMutation::EnqueueMqMessage {
                item: json!({"task":"keep me","userTurnId":"previous","paused":false}),
            },
        )
        .unwrap();
    let result = send(&runtime, interrupt_request(sid)).await;
    assert_eq!(result["delivery"], "interrupt_requested", "{result}");
    assert_eq!(bridge.dispatched_sessions.lock().unwrap().len(), 2);
    let ctrl = remote.read_loro_session_control(&ws, sid).unwrap();
    assert_eq!(ctrl.cancel_turn_id.as_deref(), Some("assistant:old"));
    assert_eq!(ctrl.cancel_pause_inbox, Some(false));
    let meta = remote.read_session_meta_entry(&ws, sid).unwrap().unwrap();
    assert_eq!(
        meta.last_canceled_turn,
        Some(format!(
            "cancel-request:{}",
            ctrl.cancel_request_id.as_ref().unwrap()
        ))
    );
    assert_eq!(meta.latest_user_msg_id.as_deref(), Some("old"));
    let queue = remote.read_loro_session_mq_entries(&ws, sid).unwrap();
    assert_eq!(ctrl.queued_count, 2);
    assert_eq!(queue[0]["userTurnId"], "previous");
    assert_eq!(
        queue[1]["userTurnId"],
        result["items"][0]["target"]["userTurnId"]
    );
    assert_eq!(queue[1]["task"], "continue here");
    remote
        .mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "assistant:new".to_owned(),
                user_turn_id: "new".to_owned(),
                timestamp: format_iso_millis(1_760_000_010_000),
                started_at: 1_760_000_010_000,
                model_info: None,
            },
        )
        .unwrap();
    send(&runtime, interrupt_request(sid)).await;
    assert_eq!(remote.read_loro_session_control(&ws, sid).unwrap(), ctrl);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn interrupt_when_input_push_fails_never_arms_cancel() {
    let ws = WorkspaceId("ws-remote-1".to_owned());
    let sid = "remote-unconfirmed";
    let (runtime, caller, remote, bridge, _, _) = setup_remote_env(authorized(), true, false).await;
    seed_busy(&bridge, &ws, sid, false);
    *bridge.fail_meta_push_remaining.lock().unwrap() = 100;
    let result = send(&runtime, interrupt_request(sid)).await;
    assert_eq!(result["delivery"], "queued");
    assert_eq!(result["items"][0]["inputDurable"], false);
    for hub in [caller, remote] {
        let ctrl = hub.read_loro_session_control(&ws, sid).unwrap();
        assert_eq!(ctrl.queued_count, 1);
        assert!(ctrl.cancel_request_id.is_none());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn interrupt_legacy_machine_queues_without_a_stop_marker() {
    let ws = WorkspaceId("ws-remote-1".to_owned());
    let sid = "remote-legacy";
    let (runtime, _, remote, bridge, _, _) = setup_remote_env(authorized(), true, false).await;
    remote
        .flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[(
                &["m", "machine-machine-remote", "protocolCapabilities"],
                &json!({"sessionHistory":5}),
            )],
        )
        .unwrap();
    seed_busy(&bridge, &ws, sid, false);
    let result = send(&runtime, interrupt_request(sid)).await;
    assert_eq!(result["delivery"], "queued");
    let ctrl = remote.read_loro_session_control(&ws, sid).unwrap();
    assert_eq!(ctrl.queued_count, 1);
    assert!(ctrl.cancel_request_id.is_none());
    assert!(
        remote
            .read_session_meta_entry(&ws, sid)
            .unwrap()
            .unwrap()
            .last_canceled_turn
            .is_none()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn interrupt_batch_respects_overrides_across_roost_and_loro() {
    let ws = WorkspaceId("ws-remote-1".to_owned());
    let (runtime, _, remote, bridge, _, _) = setup_remote_env(authorized(), true, false).await;
    seed_busy(&bridge, &ws, "busy-roost", true);
    seed_busy(&bridge, &ws, "busy-loro", false);
    let mut req = make_chat_req("batch-force", "", "");
    req.defaults = Some(json!({"deliveryMode":"interrupt"}));
    req.items = Some(json!([
        {"sessionId":"busy-roost","prompt":"interrupt"},
        {"sessionId":"busy-loro","prompt":"wait","deliveryMode":"queue"},
        {"sessionId":"busy-roost","prompt":"second"}
    ]));
    let result = send(&runtime, req).await;
    assert_eq!(
        result["deliveries"][0]["delivery"], "interrupt_requested",
        "{result}"
    );
    assert_eq!(result["deliveries"][0]["index"], 0);
    let ctrl = remote.read_loro_session_control(&ws, "busy-roost").unwrap();
    assert_eq!(ctrl.cancel_turn_id.as_deref(), Some("assistant:old"));
    assert_eq!(ctrl.cancel_pause_inbox, Some(false));
    assert_eq!(ctrl.queued_count, 2);
    assert_eq!(
        result["deliveries"][1],
        json!({"index":2,"delivery":"queued"})
    );
    let queue = remote
        .read_loro_session_mq_entries(&ws, "busy-roost")
        .unwrap();
    assert_eq!(
        queue[0]["userTurnId"],
        result["items"][0]["target"]["userTurnId"]
    );
    assert_eq!(
        queue[1]["userTurnId"],
        result["items"][2]["target"]["userTurnId"]
    );
    assert!(
        remote
            .read_loro_session_control(&ws, "busy-loro")
            .unwrap()
            .cancel_request_id
            .is_none()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn interrupt_starts_followup_even_if_remote_agent_never_confirms_end() {
    let ws = WorkspaceId("ws-remote-1".to_owned());
    let sid = "remote-unresponsive";
    let (caller, _, remote, bridge, _, _) = setup_remote_env(authorized(), true, false).await;
    let (receiver, prompts) = build_remote_runtime_with_signal(
        &remote,
        &Arc::new(InMemoryOperationInbox::default()),
        &Arc::new(AtomicUsize::new(0)),
        Some(Arc::new(RemoteTestBackend::new(authorized()))),
        Arc::new(VirtualClock::new(1_770_000_000_000)),
    );
    let mut events = prompts.subscribe();
    remote
        .create_loro_session_meta(
            &ws,
            sid,
            &BTreeMap::from([
                ("id".to_owned(), json!(sid)),
                ("machineId".to_owned(), json!("machine-remote")),
                ("userId".to_owned(), json!("user-1")),
                ("cliType".to_owned(), json!("custom")),
                ("agentType".to_owned(), json!("custom")),
                ("agentConfigId".to_owned(), json!("cfg-remote-1")),
                ("historyBackend".to_owned(), json!("loro")),
                ("latestUserMsgId".to_owned(), json!("old")),
            ]),
        )
        .unwrap();
    remote
        .mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &LoroSessionDocMutation::AppendUserTurn {
                turn_id: "old".into(),
                user_id: "user-1".into(),
                author: None,
                status: "pending".into(),
                text: "first".into(),
                items: None,
                input_config: json!({"prompt":"first"}),
                timestamp: format_iso_millis(1_769_999_999_000),
            },
        )
        .unwrap();
    receiver.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    wait_watch_until(
        &mut events,
        || *prompts.borrow() >= 1,
        Duration::from_secs(3),
        "first prompt",
    )
    .await;
    bridge.refresh_workspace_meta(&ws.0).unwrap();
    let response = send(&caller, interrupt_request(sid)).await;
    assert_eq!(response["delivery"], "interrupt_requested", "{response}");
    receiver.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    wait_watch_until(
        &mut events,
        || *prompts.borrow() >= 2,
        Duration::from_secs(3),
        "queued prompt after cancel timeout",
    )
    .await;
    let meta = remote.read_session_meta_entry(&ws, sid).unwrap().unwrap();
    assert_eq!(
        meta.processing_user_msg_id.as_deref(),
        response["items"][0]["target"]["userTurnId"].as_str()
    );
    assert_eq!(
        remote
            .read_loro_session_control(&ws, sid)
            .unwrap()
            .queued_count,
        0
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn interrupt_requires_cancel_permission_in_addition_to_chat_access() {
    let ws = WorkspaceId("ws-remote-1".to_owned());
    let sid = "remote-chat-only";
    let (runtime, permissions, _, remote, bridge, _, _, _) =
        setup_dynamic_remote_env(authorized()).await;
    seed_busy(&bridge, &ws, sid, false);
    permissions
        .deny_machine_access
        .store(true, Ordering::SeqCst);
    let result = send(&runtime, interrupt_request(sid)).await;
    assert_eq!(result["delivery"], "queued");
    let control = remote.read_loro_session_control(&ws, sid).unwrap();
    assert_eq!(control.queued_count, 1);
    assert!(control.cancel_request_id.is_none());
}
