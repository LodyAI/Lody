use super::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn hold_interaction_clears_deadline_and_strips_auto_resolve_meta() {
    use crate::kernel_action_exec::WarmLoroAgent;
    use crate::session_history_sink::{PendingPermMeta, PermissionOwner};
    use lody_ports::{PermissionDecision, SteerVerdict};

    struct ReplyPort;
    impl AcpSessionPort for ReplyPort {
        fn acp_session_id(&self) -> &str {
            "hold-s1"
        }
        fn set_config_option(&self, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
        fn send_prompt(&self, _: &str) -> PortResult<()> {
            Ok(())
        }
        fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
            Ok(SteerVerdict::NotApplied)
        }
        fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            Ok(())
        }
    }

    let mid = MachineId("m_hold".to_string());
    let dp = Arc::new(MetaCaptureDataPlane::default());
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        std::env::temp_dir().join("lody-hold-test-attachments"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        ..crate::test_support::noop_deps(mid)
    });
    let runner = LoroSessionRunner::new(
        deps,
        Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(100),
        Duration::from_secs(60),
        Duration::from_millis(100),
    );
    let ws = WorkspaceId("ws_hold".to_string());
    let sid = "s_hold";
    let (_ev_tx, ev_rx) = tokio::sync::mpsc::unbounded_channel();
    {
        let slot = runner.slot_for(&ws, sid);
        let mut guard = slot.lock();
        guard.warm = Some(WarmLoroAgent {
            instance_id: "w_hold".to_string(),
            fingerprint: "fp".to_string(),
            mcp_selection_digest: "mcp".to_string(),
            cwd: PathBuf::from("."),
            port: Arc::new(ReplyPort),
            active_generation: Arc::new(std::sync::atomic::AtomicU64::new(1)),
            events_rx: Arc::new(tokio::sync::Mutex::new(ev_rx)),
            exited: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            is_builtin_grok: false,
            reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
            github_credential_lease: None,
            _mcp_relay_leases: Vec::new(),
            credential_owner_user_id: None,
        });
    }
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::SubmitInput {
                    invocation: FrozenTurnInvocation {
                        turn_id: "t_hold_1".to_string(),
                        requester_user_id: "u_host".to_string(),
                        prompt_text: "ask".to_string(),
                        source: TurnSourceKind::Human,
                        adapter_id: "builtin:codex".to_string(),
                        mcp_selection_digest: "mcp".to_string(),
                        signed_intent_verified: true,
                        from_inbox: false,
                    },
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentPrepared {
                    generation: Generation(1),
                    agent: WarmAgentHandle {
                        agent_instance_id: "w_hold".to_string(),
                        adapter_id: "builtin:codex".to_string(),
                        mcp_selection_digest: "mcp".to_string(),
                        owner_user_id: "u_host".to_string(),
                        advertises_session_activity: false,
                        reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
                    },
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentRequestedPermission {
                    generation: Generation(1),
                    request_id: "req-hold".to_string(),
                    tool_call_id: "tc-hold".to_string(),
                    requested_at_ms: 1_000,
                    auto_resolve_at_ms: Some(1_200),
                },
            )
            .await,
    );
    {
        let slot = runner.slot_for(&ws, sid);
        slot.lock().pending_perm_meta.insert(
            "req-hold".to_string(),
            PendingPermMeta {
                interaction: crate::session_history_sink::PendingInteraction {
                    interaction_id: "int-hold".to_string(),
                    turn_id: "a_hold_1".to_string(),
                    created_at: 1_000,
                    tool_call: json!({
                        "type": "tool_call",
                        "toolCallId": "tc-hold",
                        "permissionRequest": {
                            "requestId": "req-hold",
                            "options": [{ "optionId": "answer", "kind": "allow_once" }],
                            "_meta": {
                                "lody": {
                                    "elicitation": {
                                        "version": 1,
                                        "autoResolveAtEpochSeconds": 1,
                                        "autoResolveAfterSeconds": 10,
                                        "questions": [{ "question": "Pick?" }]
                                    }
                                },
                                "codex": {
                                    "requestUserInput": {
                                        "version": 1,
                                        "autoResolveAt": 1200,
                                        "questions": [{ "question": "Pick?" }]
                                    }
                                }
                            }
                        }
                    }),
                },
                owner: PermissionOwner {
                    generation: Generation(1),
                    user_turn_id: "t_hold_1".to_string(),
                    assistant_id: "a_hold_1".to_string(),
                },
                tool_call_id: "tc-hold".to_string(),
                options: vec![json!({ "optionId": "answer", "kind": "allow_once" })],
                title: None,
                tool_kind: None,
            },
        );
    }

    let held = runner
        .session_interactions(
            &ws,
            sid,
            &lody_app::SessionInteractionCommand::Hold(json!({
                "interactionId": "int-hold",
                "turnId": "a_hold_1",
                "requestId": "req-hold"
            })),
        )
        .await
        .expect("hold interaction");
    assert_eq!(held["disposition"], "held");
    assert_eq!(
        runner
            .slot_for(&ws, sid)
            .lock()
            .state
            .earliest_permission_deadline_ms(),
        None
    );

    let listed = runner
        .session_interactions(&ws, sid, &lody_app::SessionInteractionCommand::List)
        .await
        .expect("list interactions");
    let meta = &listed["pending"][0]["toolCall"]["permissionRequest"]["_meta"];
    assert!(meta["lody"]["elicitation"]["autoResolveAtEpochSeconds"].is_null());
    assert!(meta["lody"]["elicitation"]["autoResolveAfterSeconds"].is_null());
    assert!(meta["codex"]["requestUserInput"]["autoResolveAt"].is_null());
    assert_eq!(
        meta["lody"]["elicitation"]["questions"][0]["question"],
        "Pick?"
    );

    // Advancing clock past original deadline must keep the held interaction open.
    drop(
        runner
            .handle_kernel_event(&ws, sid, KernelEvent::AdvanceClock { now_ms: 5_000 })
            .await,
    );
    let listed_after = runner
        .session_interactions(&ws, sid, &lody_app::SessionInteractionCommand::List)
        .await
        .expect("list after clock");
    assert_eq!(listed_after["pending"].as_array().map(Vec::len), Some(1));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn async_elicitation_survives_turn_end_accepts_respond_and_cancels_on_retire() {
    use crate::kernel_action_exec::{SessionSlot, WarmLoroAgent};
    use crate::session_history_sink::{PendingPermMeta, PermissionOwner};
    use lody_kernel::SessionPhase;
    use lody_ports::{PermissionDecision, SteerVerdict};

    struct ReplyPort {
        replies: Mutex<Vec<PermissionDecision>>,
    }
    impl AcpSessionPort for ReplyPort {
        fn acp_session_id(&self) -> &str {
            "async-s1"
        }
        fn set_config_option(&self, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
        fn send_prompt(&self, _: &str) -> PortResult<()> {
            Ok(())
        }
        fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
            Ok(SteerVerdict::NotApplied)
        }
        fn reply_permission(&self, d: &PermissionDecision) -> PortResult<()> {
            self.replies.lock().push(d.clone());
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            Ok(())
        }
    }

    let mid = MachineId("m_async".to_string());
    let dp = Arc::new(MetaCaptureDataPlane::default());
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        std::env::temp_dir().join("lody-async-test-attachments"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        ..crate::test_support::noop_deps(mid)
    });
    let runner = LoroSessionRunner::new(
        deps,
        Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(100),
        Duration::from_secs(60),
        Duration::from_millis(100),
    );
    let ws = WorkspaceId("ws_async".to_string());
    let sid = "s_async";
    let reply_port = Arc::new(ReplyPort {
        replies: Mutex::new(Vec::new()),
    });
    let (_ev_tx, ev_rx) = tokio::sync::mpsc::unbounded_channel();
    let slot = runner.slot_for(&ws, sid);
    {
        let mut guard = slot.lock();
        guard.warm = Some(WarmLoroAgent {
            instance_id: "w_async".to_string(),
            fingerprint: "fp".to_string(),
            mcp_selection_digest: "mcp".to_string(),
            cwd: PathBuf::from("."),
            port: Arc::clone(&reply_port) as Arc<dyn AcpSessionPort>,
            active_generation: Arc::new(std::sync::atomic::AtomicU64::new(1)),
            events_rx: Arc::new(tokio::sync::Mutex::new(ev_rx)),
            exited: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            is_builtin_grok: false,
            reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
            github_credential_lease: None,
            _mcp_relay_leases: Vec::new(),
            credential_owner_user_id: None,
        });
    }
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::SubmitInput {
                    invocation: FrozenTurnInvocation {
                        turn_id: "t_async_1".to_string(),
                        requester_user_id: "u_host".to_string(),
                        prompt_text: "ask async".to_string(),
                        source: TurnSourceKind::Human,
                        adapter_id: "builtin:codex".to_string(),
                        mcp_selection_digest: "mcp".to_string(),
                        signed_intent_verified: true,
                        from_inbox: false,
                    },
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentPrepared {
                    generation: Generation(1),
                    agent: WarmAgentHandle {
                        agent_instance_id: "w_async".to_string(),
                        adapter_id: "builtin:codex".to_string(),
                        mcp_selection_digest: "mcp".to_string(),
                        owner_user_id: "u_host".to_string(),
                        advertises_session_activity: false,
                        reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
                    },
                },
            )
            .await,
    );
    let sink = runner.history_sink_for(&ws, sid, false);
    for (req_id, int_id, created_at) in [
        ("req-async-1", "int-async-1", 1_000u64),
        ("req-async-2", "int-async-2", 2_000u64),
    ] {
        let mut async_sink = sink.clone();
        async_sink.writer = None;
        slot.lock().async_elicitations.insert(
            req_id.to_string(),
            crate::session_history_sink::AsyncElicitationMeta {
                agent_instance_id: "w_async".to_string(),
                perm: PendingPermMeta {
                    interaction: crate::session_history_sink::PendingInteraction {
                        interaction_id: int_id.to_string(),
                        turn_id: "a_async_1".to_string(),
                        created_at,
                        tool_call: json!({
                            "type": "tool_call",
                            "toolCallId": format!("tc-{req_id}"),
                            "permissionRequest": {
                                "requestId": req_id,
                                "options": [{ "optionId": "answer", "kind": "allow_once" }],
                                "_meta": { "codex": { "delivery": "async" } }
                            }
                        }),
                    },
                    owner: PermissionOwner {
                        generation: Generation(1),
                        user_turn_id: "t_async_1".to_string(),
                        assistant_id: "a_async_1".to_string(),
                    },
                    tool_call_id: format!("tc-{req_id}"),
                    options: vec![json!({ "optionId": "answer", "kind": "allow_once" })],
                    title: None,
                    tool_kind: None,
                },
                port: Arc::clone(&reply_port) as Arc<dyn AcpSessionPort>,
                sink: async_sink,
            },
        );
    }

    // Complete the turn normally -> phase becomes Idle, async elicitations stay live.
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentPromptFinished {
                    generation: Generation(1),
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::SettlingCompleted {
                    generation: Generation(1),
                },
            )
            .await,
    );
    assert!(matches!(slot.lock().state.phase, SessionPhase::Idle { .. }));
    assert!(slot.lock().has_live_async_elicitations());

    let listed = runner
        .session_interactions(&ws, sid, &lody_app::SessionInteractionCommand::List)
        .await
        .expect("list async");
    assert_eq!(listed["pending"].as_array().map(Vec::len), Some(2));

    let resp = runner
        .session_interactions(
            &ws,
            sid,
            &lody_app::SessionInteractionCommand::Respond(json!({
                "interactionId": "int-async-1",
                "turnId": "a_async_1",
                "requestId": "req-async-1",
                "responseId": "a7f7332c-ff55-4aed-af1a-bbbb55104131",
                "outcome": { "outcome": "selected", "optionId": "answer" }
            })),
        )
        .await
        .expect("respond async");
    assert_eq!(resp["disposition"], "accepted");
    assert!(reply_port.replies.lock().iter().any(|r| {
        r.request_id == "req-async-1"
            && r.selected_option_id.as_deref() == Some("answer")
            && !r.cancelled
    }));

    // Retiring the warm agent cancels any remaining async elicitations.
    SessionSlot::retire_warm_from_slot(&slot, None).await;
    assert!(
        reply_port
            .replies
            .lock()
            .iter()
            .any(|r| r.request_id == "req-async-2" && r.cancelled)
    );
    let listed_after = runner
        .session_interactions(&ws, sid, &lody_app::SessionInteractionCommand::List)
        .await
        .expect("list after retire");
    assert_eq!(listed_after["pending"].as_array().map(Vec::len), Some(0));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_pending_permissions_includes_async_elicitations_after_idle_and_hold_clears_deadline()
{
    use crate::kernel_action_exec::WarmLoroAgent;
    use crate::session_history_sink::{PendingPermMeta, PermissionOwner};
    use lody_kernel::SessionPhase;
    use lody_ports::PermissionDecision;

    struct LocalReplyPort {
        replies: Mutex<Vec<PermissionDecision>>,
    }
    impl AcpSessionPort for LocalReplyPort {
        fn acp_session_id(&self) -> &str {
            "acp-local-hold"
        }
        fn send_prompt(&self, _prompt: &str) -> PortResult<()> {
            Ok(())
        }
        fn steer(&self, _prompt: &str) -> PortResult<lody_ports::SteerVerdict> {
            Ok(lody_ports::SteerVerdict::NotApplied)
        }
        fn cancel_turn(&self) -> PortResult<()> {
            Ok(())
        }
        fn reply_permission(&self, decision: &PermissionDecision) -> PortResult<()> {
            self.replies.lock().push(decision.clone());
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            Ok(())
        }
    }

    let mid = MachineId("m_local_hold".to_string());
    let dp = Arc::new(MetaCaptureDataPlane::default());
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        std::env::temp_dir().join("lody-local-hold-async-test-attachments"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        ..crate::test_support::noop_deps(mid)
    });
    let runner = LoroSessionRunner::new(
        deps,
        Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(100),
        Duration::from_secs(60),
        Duration::from_millis(100),
    );
    let ws = WorkspaceId("local".to_string());
    let sid = "s_local_hold_async";
    let reply_port = Arc::new(LocalReplyPort {
        replies: Mutex::new(Vec::new()),
    });
    let (_ev_tx, ev_rx) = tokio::sync::mpsc::unbounded_channel();
    let slot = runner.slot_for(&ws, sid);
    {
        let mut guard = slot.lock();
        guard.is_roost = false;
        guard.warm = Some(WarmLoroAgent {
            instance_id: "w_local_async".to_string(),
            fingerprint: "fp".to_string(),
            mcp_selection_digest: "mcp".to_string(),
            cwd: PathBuf::from("."),
            port: Arc::clone(&reply_port) as Arc<dyn AcpSessionPort>,
            active_generation: Arc::new(std::sync::atomic::AtomicU64::new(1)),
            events_rx: Arc::new(tokio::sync::Mutex::new(ev_rx)),
            exited: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            is_builtin_grok: false,
            reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
            github_credential_lease: None,
            _mcp_relay_leases: Vec::new(),
            credential_owner_user_id: None,
        });
    }

    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::SubmitInput {
                    invocation: FrozenTurnInvocation {
                        turn_id: "t_local_1".to_string(),
                        requester_user_id: "u_host".to_string(),
                        prompt_text: "ask local".to_string(),
                        source: TurnSourceKind::Human,
                        adapter_id: "builtin:codex".to_string(),
                        mcp_selection_digest: "mcp".to_string(),
                        signed_intent_verified: true,
                        from_inbox: false,
                    },
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentPrepared {
                    generation: Generation(1),
                    agent: WarmAgentHandle {
                        agent_instance_id: "w_local_async".to_string(),
                        adapter_id: "builtin:codex".to_string(),
                        mcp_selection_digest: "mcp".to_string(),
                        owner_user_id: "u_host".to_string(),
                        advertises_session_activity: false,
                        reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
                    },
                },
            )
            .await,
    );

    // Register a turn-scoped permission with an auto-resolve deadline + _meta autoResolve.
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentRequestedPermission {
                    generation: Generation(1),
                    request_id: "req-sync-1".to_string(),
                    tool_call_id: "tc-sync-1".to_string(),
                    requested_at_ms: 1_760_000_000_000,
                    auto_resolve_at_ms: Some(1_760_000_060_000),
                },
            )
            .await,
    );
    let sync_owner = PermissionOwner {
        generation: Generation(1),
        user_turn_id: "t_local_1".to_string(),
        assistant_id: "a_local_1".to_string(),
    };
    let sink = runner.history_sink_for(&ws, sid, false);
    {
        let mut guard = slot.lock();
        guard.pending_perm_meta.insert(
            "req-sync-1".to_string(),
            PendingPermMeta {
                interaction: crate::session_history_sink::PendingInteraction {
                    interaction_id: "int-sync-secret".to_string(),
                    turn_id: "a_local_1".to_string(),
                    created_at: 1_000,
                    tool_call: json!({
                        "type": "tool_call",
                        "toolCallId": "tc-sync-1",
                        "title": "Ask sync",
                        "permissionRequest": {
                            "requestId": "req-sync-1",
                            "options": [{ "optionId": "answer", "name": "Submit", "kind": "allow_once" }],
                            "_meta": {
                                "lody": {
                                    "elicitation": {
                                        "autoResolveAtEpochSeconds": 1760000060,
                                        "autoResolveAfterSeconds": 60,
                                        "questions": [{ "id": "q1", "question": "Proceed?" }]
                                    }
                                }
                            }
                        }
                    }),
                },
                owner: sync_owner.clone(),
                tool_call_id: "tc-sync-1".to_string(),
                options: vec![
                    json!({ "optionId": "answer", "name": "Submit", "kind": "allow_once" }),
                ],
                title: Some("Ask sync".to_string()),
                tool_kind: Some("other".to_string()),
            },
        );
        for (req_id, int_id, created_at) in [
            ("req-async-1", "int-async-secret", 2_000u64),
            ("req-async-2", "int-async-secret-2", 3_000u64),
        ] {
            let mut async_sink = sink.clone();
            async_sink.writer = None;
            guard.async_elicitations.insert(
                req_id.to_string(),
                crate::session_history_sink::AsyncElicitationMeta {
                    agent_instance_id: "w_local_async".to_string(),
                    perm: PendingPermMeta {
                        interaction: crate::session_history_sink::PendingInteraction {
                            interaction_id: int_id.to_string(),
                            turn_id: "a_local_1".to_string(),
                            created_at,
                            tool_call: json!({
                                "type": "tool_call",
                                "toolCallId": format!("tc-{req_id}"),
                                "permissionRequest": {
                                    "requestId": req_id,
                                    "options": [{ "optionId": "answer", "name": "Submit", "kind": "allow_once" }],
                                    "_meta": {
                                        "codex": {
                                            "delivery": "async",
                                            "requestUserInput": {
                                                "autoResolveAtEpochSeconds": 1760000090,
                                                "questions": [{ "id": "q2", "question": "Async?" }]
                                            }
                                        }
                                    }
                                }
                            }),
                        },
                        owner: sync_owner.clone(),
                        tool_call_id: format!("tc-{req_id}"),
                        options: vec![
                            json!({ "optionId": "answer", "name": "Submit", "kind": "allow_once" }),
                        ],
                        title: None,
                        tool_kind: Some("other".to_string()),
                    },
                    port: Arc::clone(&reply_port) as Arc<dyn AcpSessionPort>,
                    sink: async_sink,
                },
            );
        }
    }

    // While running, pending_permissions must include BOTH turn-scoped and async items,
    // and must NEVER expose internal interactionId.
    let items_running = runner.pending_permissions(&ws, sid, 1_760_000_000_000, 32);
    assert_eq!(items_running.len(), 3, "running items: {items_running:?}");
    let serialized = serde_json::to_string(&items_running).unwrap();
    assert!(!serialized.contains("int-sync-secret"));
    assert!(!serialized.contains("int-async-secret"));

    // Hold turn-scoped permission with mismatched owner fails closed; matching owner clears deadline + autoResolve.
    let wrong_owner = PermissionOwner {
        generation: Generation(99),
        user_turn_id: "t_local_1".to_string(),
        assistant_id: "a_local_1".to_string(),
    };
    assert!(!runner.hold_local_permission(&ws, sid, (&wrong_owner, "tc-sync-1"), "req-sync-1"));
    assert!(runner.hold_local_permission(&ws, sid, (&sync_owner, "tc-sync-1"), "req-sync-1"));

    let items_after_hold = runner.pending_permissions(&ws, sid, 1_760_000_000_000, 32);
    let sync_item = items_after_hold
        .iter()
        .find(|i| i["requestId"] == "req-sync-1")
        .expect("sync item present after hold");
    assert_eq!(sync_item["deadlineMs"], Value::Null);
    assert!(
        sync_item
            .pointer("/toolCall/permissionRequest/_meta/lody/elicitation/autoResolveAtEpochSeconds")
            .is_none()
    );
    assert!(
        sync_item
            .pointer("/toolCall/permissionRequest/_meta/lody/elicitation/autoResolveAfterSeconds")
            .is_none()
    );

    // Finish the turn -> phase becomes Idle. Local pending_permissions must STILL return live async elicitations!
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentPromptFinished {
                    generation: Generation(1),
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::SettlingCompleted {
                    generation: Generation(1),
                },
            )
            .await,
    );
    assert!(matches!(slot.lock().state.phase, SessionPhase::Idle { .. }));

    let items_idle = runner.pending_permissions(&ws, sid, 1_760_000_000_000, 32);
    assert_eq!(items_idle.len(), 2, "idle async items: {items_idle:?}");
    assert_eq!(items_idle[0]["requestId"], "req-async-1");
    assert_eq!(items_idle[0]["contextComplete"], json!(true));
    assert_eq!(items_idle[1]["requestId"], "req-async-2");

    // Hold on the async elicitation in Idle strips its autoResolve metadata.
    assert!(runner.hold_local_permission(&ws, sid, (&sync_owner, "tc-req-async-1"), "req-async-1"));
    let items_idle_held = runner.pending_permissions(&ws, sid, 1_760_000_000_000, 32);
    assert!(
        items_idle_held[0]
            .pointer(
                "/toolCall/permissionRequest/_meta/codex/requestUserInput/autoResolveAtEpochSeconds"
            )
            .is_none()
    );

    // Forged optionId must be rejected on canonical reply_local_permission without removing the async item.
    let bogus_replied = runner
        .reply_local_permission(
            &ws,
            sid,
            (&sync_owner, "tc-req-async-1"),
            &PermissionDecision {
                request_id: "req-async-1".to_string(),
                cancelled: false,
                selected_option_id: Some("forged_option".to_string()),
                notes: None,
                meta: None,
            },
        )
        .await;
    assert!(
        !bogus_replied,
        "invalid optionId must be rejected for async elicitation"
    );
    assert_eq!(
        runner
            .pending_permissions(&ws, sid, 1_760_000_000_000, 32)
            .len(),
        2
    );

    // Valid local reply to req-async-1 while Idle succeeds, forwards to ACP, and removes it from the list.
    let replied = runner
        .reply_local_permission(
            &ws,
            sid,
            (&sync_owner, "tc-req-async-1"),
            &PermissionDecision {
                request_id: "req-async-1".to_string(),
                cancelled: false,
                selected_option_id: Some("answer".to_string()),
                notes: None,
                meta: None,
            },
        )
        .await;
    assert!(
        replied,
        "local reply to async elicitation in Idle must succeed"
    );
    assert!(reply_port.replies.lock().iter().any(|r| {
        r.request_id == "req-async-1"
            && r.selected_option_id.as_deref() == Some("answer")
            && !r.cancelled
    }));
    let after_reply = runner.pending_permissions(&ws, sid, 1_760_000_000_000, 32);
    assert_eq!(
        after_reply.len(),
        1,
        "answered async elicitation must disappear from list: {after_reply:?}"
    );
    assert_eq!(after_reply[0]["requestId"], "req-async-2");
    assert!(
        !runner
            .reply_local_permission(
                &ws,
                sid,
                (&sync_owner, "tc-req-async-1"),
                &PermissionDecision {
                    request_id: "req-async-1".to_string(),
                    cancelled: false,
                    selected_option_id: Some("answer".to_string()),
                    notes: None,
                    meta: None,
                },
            )
            .await,
        "repeat reply after removal must return false"
    );

    // Once the agent instance exits (exited flag), remaining async elicitations are no longer listed or actionable.
    if let Some(warm) = slot.lock().warm.as_ref() {
        warm.exited.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    assert!(
        runner
            .pending_permissions(&ws, sid, 1_760_000_000_000, 32)
            .is_empty(),
        "exited agent instance must not list async elicitations"
    );
    assert!(!runner.hold_local_permission(
        &ws,
        sid,
        (&sync_owner, "tc-req-async-2"),
        "req-async-2"
    ));
    assert!(
        !runner
            .reply_local_permission(
                &ws,
                sid,
                (&sync_owner, "tc-req-async-2"),
                &PermissionDecision {
                    request_id: "req-async-2".to_string(),
                    cancelled: false,
                    selected_option_id: Some("answer".to_string()),
                    notes: None,
                    meta: None,
                },
            )
            .await
    );

    // Retiring the warm agent cancels and removes req-async-2 permanently.
    if let Some(warm) = slot.lock().warm.as_ref() {
        warm.exited
            .store(false, std::sync::atomic::Ordering::SeqCst);
    }
    crate::kernel_action_exec::SessionSlot::retire_warm_from_slot(&slot, None).await;
    assert!(
        reply_port
            .replies
            .lock()
            .iter()
            .any(|r| r.request_id == "req-async-2" && r.cancelled)
    );
    assert!(
        runner
            .pending_permissions(&ws, sid, 1_760_000_000_000, 32)
            .is_empty(),
        "retired agent instance must not list async elicitations"
    );
}
