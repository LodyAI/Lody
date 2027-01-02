use super::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn d04_session_actor_ignores_stale_turn_id_dedups_cancel_id_and_honors_pause_inbox() {
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let ws = WorkspaceId("ws_d04_actor".to_string());
    let sid = SessionId("s_d04_actor".to_string());
    let (runtime, inbox, _) = build_recording_runtime(
        Arc::clone(&acp_state),
        Arc::clone(&history),
        vec![],
        Duration::from_secs(60),
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };

    // Start turn_b and hold its PromptFinished so B is actively running.
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("turn_b".to_string()),
                local_project_id: None,
                base_branch: None,
                new_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "run B".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create session turn B");
    let handle = runtime.session_handle(&ws, &sid).expect("actor handle");
    wait_for_running_or_idle(&handle, true).await;
    let sink_b = wait_for_acp_sink(&acp_state).await;

    // 1. Stale turn_id ("turn_a") while turn_b is running must NOT interrupt B or pause inbox.
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: Some(TurnId("turn_a".to_string())),
                subagent_task_id: None,
                cancel_id: Some("cid-stale".to_string()),
                pause_inbox: true,
            },
        )
        .await
        .expect("stale cancel returns success");
    tokio::task::yield_now().await;
    assert!(
        !acp_state
            .actions
            .lock()
            .expect("actions")
            .iter()
            .any(|a| a == "cancel_turn"),
        "stale turnId must not interrupt running turn B"
    );
    assert!(
        !inbox.is_paused(&ws, &sid),
        "stale cancel must not pause inbox"
    );
    let phase = handle.inspect_phase().await.expect("inspect phase");
    assert!(
        matches!(phase, SessionPhase::Running(ref running) if running.invocation.turn_id == "turn_b")
    );

    // Finish B normally.
    sink_b.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_for_running_or_idle(&handle, false).await;

    // 2. Matching assistant-prefixed target turnId cancels B2 with pause_inbox = false.
    let prompt_wait_b2 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::SendChat {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("turn_b2".to_string()),
                prompt: "run B2".to_string(),
                mcp_server_ids: Vec::new(),
                custom_acp: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("start B2");
    tokio::time::timeout(Duration::from_secs(2), prompt_wait_b2)
        .await
        .expect("B2 prompt sent");
    wait_for_running_or_idle(&handle, true).await;

    let cancel_wait_1 = acp_state.cancel_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: Some(TurnId("assistant:turn_b2".to_string())),
                subagent_task_id: None,
                cancel_id: Some("cid-b2".to_string()),
                pause_inbox: false,
            },
        )
        .await
        .expect("cancel B2");
    tokio::time::timeout(Duration::from_secs(2), cancel_wait_1)
        .await
        .expect("B2 cancelled");
    wait_for_running_or_idle(&handle, false).await;
    assert!(
        !inbox.is_paused(&ws, &sid),
        "pause_inbox=false must keep inbox unpaused"
    );

    // 3. Start B3, replay duplicate cancel_id ("cid-b2") -> ignored; then omit turnId with pause_inbox=true -> cancels + pauses.
    let prompt_wait_b3 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::SendChat {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("turn_b3".to_string()),
                prompt: "run B3".to_string(),
                mcp_server_ids: Vec::new(),
                custom_acp: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("start B3");
    tokio::time::timeout(Duration::from_secs(2), prompt_wait_b3)
        .await
        .expect("B3 prompt sent");
    wait_for_running_or_idle(&handle, true).await;

    let cancel_count_before = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.as_str() == "cancel_turn")
        .count();
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: Some(TurnId("turn_b3".to_string())),
                subagent_task_id: None,
                cancel_id: Some("cid-b2".to_string()),
                pause_inbox: true,
            },
        )
        .await
        .expect("duplicate cancelId ignored");
    assert_eq!(
        acp_state
            .actions
            .lock()
            .expect("actions")
            .iter()
            .filter(|a| a.as_str() == "cancel_turn")
            .count(),
        cancel_count_before,
        "duplicate cancelId must not cancel active turn"
    );
    assert!(!inbox.is_paused(&ws, &sid));

    let cancel_wait_2 = acp_state.cancel_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: None,
                pause_inbox: true,
            },
        )
        .await
        .expect("untargeted cancel with pause_inbox=true");
    tokio::time::timeout(Duration::from_secs(2), cancel_wait_2)
        .await
        .expect("B3 cancelled");
    wait_for_running_or_idle(&handle, false).await;
    assert!(inbox.is_paused(&ws, &sid));

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn d04_session_actor_subagent_cancel_validates_parent_turn_without_pausing_parent() {
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let ws = WorkspaceId("ws_d04_sub".to_string());
    let sid = SessionId("s_d04_sub".to_string());
    let (runtime, inbox, _) = build_recording_runtime(
        Arc::clone(&acp_state),
        Arc::clone(&history),
        vec![],
        Duration::from_secs(60),
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };

    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("parent_b".to_string()),
                local_project_id: None,
                base_branch: None,
                new_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "parent run".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create session");
    let handle = runtime.session_handle(&ws, &sid).expect("actor handle");
    wait_for_running_or_idle(&handle, true).await;
    let sink = wait_for_acp_sink(&acp_state).await;

    // Wrong parent turnId must fail with Conflict without cancelling parent or pausing inbox.
    let mismatch_err = runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: Some(TurnId("parent_a".to_string())),
                subagent_task_id: Some("sub-1".to_string()),
                cancel_id: Some("cid-sub-bad".to_string()),
                pause_inbox: true,
            },
        )
        .await
        .expect_err("mismatched subagent parent turn must error");
    assert_eq!(mismatch_err.kind, PortErrorKind::Conflict);
    assert!(acp_state.subagent_cancels.lock().expect("sub").is_empty());
    assert!(!inbox.is_paused(&ws, &sid));

    // Matching assistant-prefixed parent turnId calls cancel_subagent without interrupting parent_b.
    let sub_wait = acp_state.subagent_cancel_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: Some(TurnId("assistant-parent_b".to_string())),
                subagent_task_id: Some("sub-1".to_string()),
                cancel_id: Some("cid-sub-ok".to_string()),
                pause_inbox: true,
            },
        )
        .await
        .expect("subagent cancel succeeds while parent runs");
    tokio::time::timeout(Duration::from_secs(2), sub_wait)
        .await
        .expect("cancel_subagent invoked");
    assert_eq!(
        acp_state.subagent_cancels.lock().expect("sub").as_slice(),
        &["sub-1".to_string()]
    );
    assert!(
        !acp_state
            .actions
            .lock()
            .expect("actions")
            .iter()
            .any(|a| a == "cancel_turn"),
        "subagent cancel must not cancel parent turn"
    );
    assert!(!inbox.is_paused(&ws, &sid));

    // Parent completes cleanly; subsequent subagent cancel on Idle session fails with Conflict.
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_for_running_or_idle(&handle, false).await;

    let idle_err = runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: None,
                subagent_task_id: Some("sub-2".to_string()),
                cancel_id: None,
                pause_inbox: true,
            },
        )
        .await
        .expect_err("subagent cancel while idle must fail");
    assert_eq!(idle_err.kind, PortErrorKind::Conflict);

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn d04_loro_runner_rpc_meta_and_doc_cancel_target_id_dedup_pause_inbox_and_subagent() {
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let ws = WorkspaceId("ws_d04_loro".to_string());
    let sid = SessionId("s_d04_loro".to_string());
    let (runtime_base, inbox, _) = build_recording_runtime(
        Arc::clone(&acp_state),
        Arc::clone(&history),
        vec![],
        Duration::from_secs(60),
    );
    let dp = Arc::new(StubDataPlane::default());
    dp.seed_agent_config(&ws.0, "m_rec", "builtin", "ok");
    dp.session_metas.lock().expect("metas").insert(
        (ws.0.clone(), sid.0.clone()),
        LoroMetaSessionInfo {
            session_id: sid.0.clone(),
            machine_id: "m_rec".to_string(),
            owner_user_id: Some("u_host".to_string()),
            agent_config_id: None,
            cli_type: "builtin".to_string(),
            agent_type: "ok".to_string(),
            project_kind: None,
            local_project_id: None,
            local_project_path: None,
            use_worktree: false,
            is_worktree: false,
            project_branch: None,
            project_new_branch: None,
            base_branch: None,
            branch_name: None,
            parent_session_id: None,
            repo_full_name: None,
            gitlab_base_url: None,
            gitlab_repo_path: None,
            acp_session_id: None,
            history_backend: Some("roost".to_string()),
            message_queue_updated_at: None,
            latest_user_msg_id: Some("turn_loro_b".to_string()),
            last_handled_user_msg_id: None,
            processing_user_msg_id: None,
            last_canceled_turn: None,
            is_archived: false,
            is_deleted: false,
        },
    );
    dp.insert_roost_user_turn(&ws.0, &sid.0, "turn_loro_b", "pending", "run loro B");
    let runtime = runtime_base.with_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };

    let prompt_wait_b = acp_state.prompt_notify.subscribe_next();
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(2), prompt_wait_b)
        .await
        .expect("turn_loro_b started");
    let _sink_b = wait_for_acp_sink(&acp_state).await;

    // 1. Doc cancelRequest + Meta lastCanceledTurn targeting stale `turn_loro_a` must NOT cancel B.
    dp.loro_controls.lock().expect("controls").insert(
        (ws.0.clone(), sid.0.clone()),
        LoroSessionControlSnapshot {
            cancel_request_id: Some("doc-stale".to_string()),
            cancel_turn_id: Some("turn_loro_a".to_string()),
            cancel_pause_inbox: Some(true),
            ..Default::default()
        },
    );
    if let Some(meta) = dp
        .session_metas
        .lock()
        .expect("metas")
        .get_mut(&(ws.0.clone(), sid.0.clone()))
    {
        meta.last_canceled_turn = Some("cancel-request:doc-stale".to_string());
    }
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{}", sid.0),
        },
    );
    tokio::task::yield_now().await;
    assert!(
        !acp_state
            .actions
            .lock()
            .expect("actions")
            .iter()
            .any(|a| a == "cancel_turn"),
        "stale doc/meta cancelRequest must not interrupt running Loro turn B"
    );
    assert!(!inbox.is_paused(&ws, &sid));

    // 2. Stale subagent parent turn fails without interrupting B; matching parent turn routes subagent cancel cleanly.
    let sub_err = runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: Some(TurnId("turn_loro_a".to_string())),
                subagent_task_id: Some("loro-sub-1".to_string()),
                cancel_id: None,
                pause_inbox: true,
            },
        )
        .await
        .expect_err("stale subagent parent turn must return Conflict");
    assert_eq!(sub_err.kind, PortErrorKind::Conflict);

    let sub_ok_wait = acp_state.subagent_cancel_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: Some(TurnId("assistant:turn_loro_b".to_string())),
                subagent_task_id: Some("loro-sub-1".to_string()),
                cancel_id: None,
                pause_inbox: true,
            },
        )
        .await
        .expect("matching subagent parent turn cancels child");
    tokio::time::timeout(Duration::from_secs(2), sub_ok_wait)
        .await
        .expect("subagent cancel dispatched");
    assert_eq!(
        acp_state.subagent_cancels.lock().expect("sub").as_slice(),
        &["loro-sub-1".to_string()]
    );
    assert!(!inbox.is_paused(&ws, &sid));

    // 3. Matching Doc cancelRequest with pauseInbox=false cancels B without pausing inbox.
    dp.loro_controls.lock().expect("controls").insert(
        (ws.0.clone(), sid.0.clone()),
        LoroSessionControlSnapshot {
            cancel_request_id: Some("doc-match-b".to_string()),
            cancel_turn_id: Some("assistant-turn_loro_b".to_string()),
            cancel_pause_inbox: Some(false),
            ..Default::default()
        },
    );
    if let Some(meta) = dp
        .session_metas
        .lock()
        .expect("metas")
        .get_mut(&(ws.0.clone(), sid.0.clone()))
    {
        meta.last_canceled_turn = Some("cancel-request:doc-match-b".to_string());
    }
    let cancel_b_wait = acp_state.cancel_notify.subscribe_next();
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{}", sid.0),
        },
    );
    tokio::time::timeout(Duration::from_secs(2), cancel_b_wait)
        .await
        .expect("matching doc cancelRequest interrupted turn B");
    dp.wait_for_session_idle_handled(&ws.0, &sid.0, "turn_loro_b")
        .await;
    assert!(!inbox.is_paused(&ws, &sid));

    // 4. Start turn C; duplicate RPC cancel_id ("doc-match-b", even without "cancel-request:" prefix) is deduplicated!
    let prompt_wait_c = acp_state.prompt_notify.subscribe_next();
    if let Some(meta) = dp
        .session_metas
        .lock()
        .expect("metas")
        .get_mut(&(ws.0.clone(), sid.0.clone()))
    {
        meta.latest_user_msg_id = Some("turn_loro_c".to_string());
    }
    dp.insert_roost_user_turn(&ws.0, &sid.0, "turn_loro_c", "pending", "run loro C");
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(2), prompt_wait_c)
        .await
        .expect("turn_loro_c started");

    let cancel_count_before = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.as_str() == "cancel_turn")
        .count();
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: Some(TurnId("turn_loro_c".to_string())),
                subagent_task_id: None,
                cancel_id: Some("doc-match-b".to_string()),
                pause_inbox: true,
            },
        )
        .await
        .expect("duplicate cancel_id across doc/RPC path returns success without acting");
    assert_eq!(
        acp_state
            .actions
            .lock()
            .expect("actions")
            .iter()
            .filter(|a| a.as_str() == "cancel_turn")
            .count(),
        cancel_count_before,
        "duplicate cancel marker shared between doc cancelRequest and RPC cancelId must not cancel C"
    );
    assert!(!inbox.is_paused(&ws, &sid));

    // Fresh RPC cancel with omitted turnId + pauseInbox=true interrupts C cleanly.
    let cancel_c_wait = acp_state.cancel_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: Some("rpc-c-final".to_string()),
                pause_inbox: true,
            },
        )
        .await
        .expect("fresh RPC cancel C");
    tokio::time::timeout(Duration::from_secs(2), cancel_c_wait)
        .await
        .expect("C interrupted");
    dp.wait_for_session_idle_handled(&ws.0, &sid.0, "turn_loro_c")
        .await;
    assert!(inbox.is_paused(&ws, &sid));

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_runner_switches_same_provider_agent_configs_and_enforces_encryption() {
    use lody_engine::LoroEngineHub;
    use lody_ports::DataPlanePushSink;

    #[derive(Clone)]
    struct LaunchRecord {
        acp_session_id: String,
        command: PathBuf,
        args: Vec<String>,
        env: BTreeMap<String, String>,
        resume_session_id: Option<String>,
        mcp_names: Vec<String>,
    }

    #[derive(Default)]
    struct SwitchAcpState {
        seq: AtomicUsize,
        fail_next_launch: std::sync::atomic::AtomicBool,
        launches: Mutex<Vec<LaunchRecord>>,
        prompts: Mutex<Vec<(String, String)>>,
        terminated: Mutex<Vec<String>>,
        sinks_by_id: Mutex<BTreeMap<String, Arc<dyn AcpEventSink>>>,
        prompt_notify: WatchSignal,
    }

    struct SwitchAcpSession {
        acp_session_id: String,
        state: Arc<SwitchAcpState>,
        sink: Arc<dyn AcpEventSink>,
    }

    impl AcpSessionPort for SwitchAcpSession {
        fn acp_session_id(&self) -> &str {
            &self.acp_session_id
        }
        fn send_prompt(&self, prompt: &str) -> PortResult<()> {
            self.state
                .prompts
                .lock()
                .expect("prompts")
                .push((self.acp_session_id.clone(), prompt.to_string()));
            self.state.prompt_notify.signal();
            Ok(())
        }
        fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
            Ok(SteerVerdict::Applied)
        }
        fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            self.sink.on_acp_event(AcpInboundEvent::PromptFinished {
                stop_reason: "cancelled".to_string(),
            });
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            self.state
                .terminated
                .lock()
                .expect("terminated")
                .push(self.acp_session_id.clone());
            Ok(())
        }
    }

    struct SwitchAcpLauncher {
        state: Arc<SwitchAcpState>,
    }

    impl AcpLauncherPort for SwitchAcpLauncher {
        fn max_concurrent_starts(&self) -> usize {
            4
        }
        fn launch_session(
            &self,
            spec: &AcpSpawnSpec,
            sink: Arc<dyn AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            if let Some(title_session) = maybe_launch_test_title_session(spec, &sink) {
                return Ok(title_session);
            }
            if self.state.fail_next_launch.swap(false, Ordering::SeqCst) {
                return Err(PortError::new(
                    lody_ports::PortErrorKind::Unavailable,
                    "injected target ACP launch failure",
                ));
            }
            let n = self.state.seq.fetch_add(1, Ordering::SeqCst) + 1;
            let acp_sid = format!("acp-live-{n}");
            self.state
                .launches
                .lock()
                .expect("launches")
                .push(LaunchRecord {
                    acp_session_id: acp_sid.clone(),
                    command: spec.command.clone(),
                    args: spec.args.clone(),
                    env: spec.env.clone(),
                    resume_session_id: spec.resume_session_id.clone(),
                    mcp_names: spec.mcp_mounts.iter().map(|m| m.name.clone()).collect(),
                });
            self.state
                .sinks_by_id
                .lock()
                .expect("sinks")
                .insert(acp_sid.clone(), Arc::clone(&sink));
            Ok(Box::new(SwitchAcpSession {
                acp_session_id: acp_sid,
                state: Arc::clone(&self.state),
                sink,
            }))
        }
    }

    struct ConfigPreservingArtifacts;
    impl ArtifactRegistryPort for ConfigPreservingArtifacts {
        fn source(&self) -> &ManagedArtifactSource {
            &ManagedArtifactSource::Disabled
        }
        fn resolve_acp_launch_spec(
            &self,
            cfg: &lody_ports::AgentConfigRecord,
            cwd: &Path,
            mcp_mounts: Vec<McpServerMount>,
        ) -> PortResult<AcpSpawnSpec> {
            let (command, args) = cfg.custom_acp.as_ref().map_or_else(
                || {
                    (
                        PathBuf::from(format!("/bin/{}", cfg.agent_type)),
                        Vec::new(),
                    )
                },
                |spec| (spec.command.clone(), spec.args.clone()),
            );
            Ok(AcpSpawnSpec {
                adapter_id: format!("{}:{}:{}", cfg.id, cfg.cli_type, cfg.agent_type),
                command,
                args,
                env: cfg.env.clone(),
                cwd: cwd.to_path_buf(),
                mcp_mounts,
                resume_session_id: None,
                session_config: None,
            })
        }
        fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
            Err(PortError::new(PortErrorKind::Unavailable, "stub"))
        }
    }

    struct SignalPushSink(Arc<WatchSignal>);
    impl DataPlanePushSink for SignalPushSink {
        fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {
            self.0.signal();
        }
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }

    fn flock_put_entries(
        hub: &LoroEngineHub,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        entries: &[(&[&str], Value)],
    ) {
        let mut flock =
            flock::Flock::create(flock::FormatConfig::v1(), "peer-test").expect("create flock");
        for (path, val) in entries {
            let key = path.iter().map(|s| json!(*s)).collect::<Vec<_>>();
            flock.put(key, val.clone(), None).expect("flock put");
        }
        let bundle = serde_json::to_value(flock.export_json(None, None, None)).expect("export");
        hub.import_room_delta(ws, room, DataPlaneDelta::FlockJson { bundle })
            .expect("import flock");
    }

    #[allow(clippy::too_many_arguments)]
    fn seed_session_meta(
        hub: &LoroEngineHub,
        ws: &WorkspaceId,
        sid: &str,
        mid: &str,
        agent_config_id: Option<&str>,
        cli_type: &str,
        agent_type: &str,
        acp_session_id: Option<&str>,
        latest_user_msg_id: Option<&str>,
    ) {
        let room_id = format!("session-{sid}");
        let mut rows: Vec<(&[&str], Value)> = Vec::new();
        let e_key = ["e", room_id.as_str()];
        let id_key = ["m", room_id.as_str(), "id"];
        let mid_key = ["m", room_id.as_str(), "machineId"];
        let uid_key = ["m", room_id.as_str(), "userId"];
        let cli_key = ["m", room_id.as_str(), "cliType"];
        let agent_key = ["m", room_id.as_str(), "agentType"];
        let arch_key = ["m", room_id.as_str(), "isArchived"];
        let hist_key = ["m", room_id.as_str(), "historyBackend"];
        let cfg_key = ["m", room_id.as_str(), "agentConfigId"];
        let acp_key = ["m", room_id.as_str(), "acpSessionId"];
        let latest_key = ["m", room_id.as_str(), "latestUserMsgId"];
        rows.push((&e_key, json!(true)));
        rows.push((&id_key, json!(sid)));
        rows.push((&mid_key, json!(mid)));
        rows.push((&uid_key, json!("u_host")));
        rows.push((&cli_key, json!(cli_type)));
        rows.push((&agent_key, json!(agent_type)));
        rows.push((&arch_key, json!(false)));
        rows.push((&hist_key, json!("roost")));
        if let Some(cid) = agent_config_id {
            rows.push((&cfg_key, json!(cid)));
        }
        if let Some(acp) = acp_session_id {
            rows.push((&acp_key, json!(acp)));
        }
        if let Some(tid) = latest_user_msg_id {
            rows.push((&latest_key, json!(tid)));
        }
        flock_put_entries(hub, ws, &DataPlaneRoom::Meta, &rows);
    }

    fn append_roost_user_turn(
        hub: &LoroEngineHub,
        ws: &WorkspaceId,
        sid: &str,
        turn_id: &str,
        prompt: &str,
        agent_config_id: Option<&str>,
        mcp_server_ids: &[&str],
    ) {
        let mut input_cfg = serde_json::Map::new();
        input_cfg.insert("prompt".to_string(), json!(prompt));
        if let Some(cid) = agent_config_id {
            input_cfg.insert("agentConfigId".to_string(), json!(cid));
        }
        if !mcp_server_ids.is_empty() {
            input_cfg.insert("mcpServerIds".to_string(), json!(mcp_server_ids));
        }
        hub.roost_upsert_raw_entry(
            ws,
            sid,
            &json!({
                "id": turn_id,
                "role": "user",
                "userId": "u_host",
                "status": "pending",
                "timestamp": "2026-01-01T00:00:00.000Z",
                "items": [{ "type": "text", "text": prompt }],
                "inputConfig": Value::Object(input_cfg),
            }),
        )
        .expect("upsert roost user turn");
    }

    async fn wait_for_turn_settled(
        hub: &LoroEngineHub,
        push_sig: &WatchSignal,
        ws: &WorkspaceId,
        sid: &str,
        turn_id: &str,
    ) {
        tokio::time::timeout(Duration::from_secs(3), async {
            let mut rx = push_sig.subscribe();
            loop {
                let meta_bundle = hub
                    .export_room_delta(ws, &DataPlaneRoom::Meta, None)
                    .expect("export meta");
                let idle_and_handled = match meta_bundle.payload {
                    Some(DataPlaneDelta::FlockJson { bundle }) => {
                        let room_id = format!("session-{sid}");
                        let entries = bundle.get("entries").and_then(Value::as_object);
                        let handled_key =
                            serde_json::to_string(&["m", &room_id, "lastHandledUserMsgId"])
                                .unwrap();
                        let status_key = serde_json::to_string(&["m", &room_id, "status"]).unwrap();
                        let handled = entries
                            .and_then(|e| e.get(&handled_key))
                            .and_then(|v| v.get("d"))
                            .and_then(Value::as_str);
                        let status = entries
                            .and_then(|e| e.get(&status_key))
                            .and_then(|v| v.get("d"))
                            .and_then(|s| s.get("type"))
                            .and_then(Value::as_str);
                        handled == Some(turn_id) && status == Some("idle")
                    }
                    _ => false,
                };
                if idle_and_handled {
                    return;
                }
                if rx.changed().await.is_err() {
                    return;
                }
            }
        })
        .await
        .expect("timed out waiting for turn to settle");
    }

    async fn complete_prompt_n(acp_state: &SwitchAcpState, prompt_index: usize, reply_text: &str) {
        tokio::time::timeout(Duration::from_secs(3), async {
            let mut rx = acp_state.prompt_notify.subscribe();
            loop {
                if acp_state.prompts.lock().expect("prompts").len() >= prompt_index {
                    break;
                }
                if rx.changed().await.is_err() {
                    break;
                }
            }
        })
        .await
        .expect("wait for prompt send");

        let acp_sid = acp_state.prompts.lock().expect("prompts")[prompt_index - 1]
            .0
            .clone();
        let sink = acp_state
            .sinks_by_id
            .lock()
            .expect("sinks")
            .get(&acp_sid)
            .cloned()
            .expect("sink for acp session");
        sink.on_acp_event(AcpInboundEvent::MessageChunk {
            text: reply_text.to_string(),
        });
        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    }

    fn assert_no_launch_secrets_in_shared_data(hub: &LoroEngineHub, ws: &WorkspaceId, sid: &str) {
        let meta_bundle = hub
            .export_room_delta(ws, &DataPlaneRoom::Meta, None)
            .expect("export meta");
        let room_id = format!("session-{sid}");
        if let Some(DataPlaneDelta::FlockJson { bundle }) = meta_bundle.payload {
            let entries = bundle.get("entries").and_then(Value::as_object).unwrap();
            let session_entries: String = entries
                .iter()
                .filter(|(k, _)| k.contains(&room_id))
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join("\n");
            for forbidden in [
                "API_TOKEN",
                "secret-a",
                "secret-b",
                "customAcp",
                "runtimeOverrides",
            ] {
                assert!(
                    !session_entries.contains(forbidden),
                    "shared session meta must not leak launch setting '{forbidden}': {session_entries}"
                );
            }
        }
        let doc_entries = hub.roost_read_raw_entries(ws, sid).unwrap_or_default();
        let doc_json = serde_json::to_string(&doc_entries).unwrap();
        for forbidden in [
            "API_TOKEN",
            "secret-a",
            "secret-b",
            "customAcp",
            "runtimeOverrides",
        ] {
            assert!(
                !doc_json.contains(forbidden),
                "shared session doc must not leak launch setting '{forbidden}': {doc_json}"
            );
        }
    }

    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_switch".to_string());
    let hub = LoroEngineHub::open_dir(temp.path().join("data"), mid.clone()).expect("open hub");
    let ws_plain = WorkspaceId("ws_switch_plain".to_string());
    let ws_enc = WorkspaceId("ws_switch_enc".to_string());

    let acp_state = Arc::new(SwitchAcpState::default());
    let push_sig = Arc::new(WatchSignal::default());
    let engine = Arc::new(ConfigurableEngine::new(vec![ws_enc.clone()]));
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            default_cwd: temp.path().to_path_buf(),
            engine,
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::new(RecordingInbox::default()),
            projects: Arc::new(FixedProjects),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(ConfigPreservingArtifacts),
            acp: Arc::new(SwitchAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            worktree: Arc::new(RecordingWorktree::default()),
            ..crate::support::noop_deps(mid.clone())
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>)
    .with_mcp_stdio_mount_builder(Arc::new(|_, _, _, _| {
        Some(McpServerMount {
            name: "lody".to_owned(),
            transport: McpServerTransport::Stdio {
                command: PathBuf::from("lody"),
                args: vec![],
                env: vec![],
            },
        })
    }));
    runtime.set_data_plane_push_sink(Arc::new(SignalPushSink(Arc::clone(&push_sig))));
    let enc_genesis = [0x42u8; 32];
    let enc_ledger_head = [0x33u8; 32];
    let enc_local_device_id = [0x11u8; 32];
    let enc_member_device_id = [0x12u8; 32];
    let enc_owner_mem = hex::encode([0x22u8; 16]);
    let enc_profile = loro_e2ee_core::ProtocolProfile::lody_v1();
    let enc_machine_key =
        loro_e2ee_core::pq_sig::derive_device_p384_key(&[0x55u8; 32], &enc_profile);
    let enc_member_key =
        loro_e2ee_core::pq_sig::derive_device_p384_key(&[0x56u8; 32], &enc_profile);
    let enc_trust = Arc::new(lody_runtime::InMemoryE2eeWorkspaceTrust::new());
    enc_trust.set_workspace_trust(lody_runtime::E2eeWorkspaceTrustState {
        workspace_id: ws_enc.clone(),
        genesis: enc_genesis,
        owner_membership_id: enc_owner_mem.clone(),
        generation: hex::encode([0x66u8; 32]),
        protocol_profile: enc_profile,
    });
    enc_trust.set_local_machine_device_id(ws_enc.clone(), enc_local_device_id);
    enc_trust.insert_ledger_head(ws_enc.clone(), 1, enc_ledger_head);
    enc_trust.upsert_device(
        ws_enc.clone(),
        lody_runtime::E2eeLedgerDeviceRecord {
            device_id: enc_local_device_id,
            membership_id: enc_owner_mem.clone(),
            user_id: UserId("u_host".to_string()),
            is_owner: true,
            is_recovery: false,
            revoked: false,
            signing_public_key: enc_machine_key.public_key().to_vec(),
        },
    );
    enc_trust.upsert_device(
        ws_enc.clone(),
        lody_runtime::E2eeLedgerDeviceRecord {
            device_id: enc_member_device_id,
            membership_id: enc_owner_mem,
            user_id: UserId("u_host".to_string()),
            is_owner: true,
            is_recovery: false,
            revoked: false,
            signing_public_key: enc_member_key.public_key().to_vec(),
        },
    );
    runtime
        .e2ee_gateway()
        .set_trust_port(Arc::clone(&enc_trust) as Arc<dyn lody_runtime::E2eeWorkspaceTrustPort>);
    let append_signed_roost_enc_turn = |sid: &str,
                                        turn_id: &str,
                                        prompt: &str,
                                        agent_config_id: Option<&str>,
                                        mcp_ids: &[&str]| {
        let mut input_cfg = serde_json::Map::new();
        input_cfg.insert("prompt".to_string(), json!(prompt));
        if let Some(cfg_id) = agent_config_id {
            input_cfg.insert("agentConfigId".to_string(), json!(cfg_id));
        }
        if !mcp_ids.is_empty() {
            input_cfg.insert("mcpServerIds".to_string(), json!(mcp_ids));
        }
        let cfg_val = Value::Object(input_cfg);
        use sha2::Digest as _;
        let canon = lody_core::turn_execution_content(&cfg_val, None, None).expect("canon");
        let digest: [u8; 32] = sha2::Sha256::digest(canon.as_bytes()).into();
        let sig = lody_core::ExecutionIntentSubject {
            kind: lody_core::IntentKind::MemberMessage,
            genesis: enc_genesis,
            workspace_id: ws_enc.0.clone(),
            target_machine_id: mid.0.clone(),
            scope: sid.to_string(),
            message_id: turn_id.to_string(),
            content_digest: digest,
            ledger_position: 1,
            ledger_head: enc_ledger_head,
        }
        .sign_with_p384_scalar(enc_member_key.private_scalar())
        .expect("sign enc roost turn");
        let intent = lody_core::ExecutionIntentV2::new(
            lody_core::IntentKind::MemberMessage,
            enc_member_device_id,
            1,
            enc_ledger_head,
            sig,
        )
        .encode_base64url()
        .expect("encode enc roost intent");
        hub.roost_upsert_raw_entry(
            &ws_enc,
            sid,
            &json!({
                "id": turn_id,
                "role": "user",
                "userId": "u_host",
                "status": "pending",
                "timestamp": "2026-01-01T00:00:00.000Z",
                "items": [{ "type": "text", "text": prompt }],
                "inputConfig": cfg_val,
                "e2eeIntent": intent,
            }),
        )
        .expect("upsert signed enc roost turn");
    };
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };

    for ws in [&ws_plain, &ws_enc] {
        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        };
        flock_put_entries(
            &hub,
            ws,
            &mf_room,
            &[
                (
                    &["agentConfig", "cfg-a"],
                    json!({
                        "id": "cfg-a",
                        "machineId": mid.0,
                        "name": "Codex A",
                        "cliType": "builtin",
                        "agentType": "codex",
                        "customAcp": { "command": "/opt/acp-a", "args": ["--profile-a"] },
                        "runtimeOverrides": { "flag": "a" },
                        "env": { "API_TOKEN": "secret-a" }
                    }),
                ),
                (
                    &["agentConfig", "cfg-b"],
                    json!({
                        "id": "cfg-b",
                        "machineId": mid.0,
                        "name": "Codex B",
                        "cliType": "builtin",
                        "agentType": "codex",
                        "customAcp": { "command": "/opt/acp-b", "args": ["--profile-b"] },
                        "runtimeOverrides": { "flag": "b" },
                        "env": { "API_TOKEN": "secret-b" }
                    }),
                ),
                (
                    &["agentConfig", "cfg-claude-1"],
                    json!({
                        "id": "cfg-claude-1",
                        "machineId": mid.0,
                        "name": "Claude Only",
                        "cliType": "builtin",
                        "agentType": "claude",
                        "env": { "API_TOKEN": "secret-claude" }
                    }),
                ),
            ],
        );
        let wf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:wf:workspace", ws.0),
        };
        flock_put_entries(
            &hub,
            ws,
            &wf_room,
            &[(
                &["mcpServer", "mcp-ext"],
                json!({
                    "id": "mcp-ext",
                    "name": "ext",
                    "transport": { "type": "http", "url": "https://ext.example.test/mcp" }
                }),
            )],
        );
    }

    // 1. Hot switch A -> B -> B default -> unavailable B -> B warm reuse still intact.
    let sid_hot = "s_hot_switch";
    seed_session_meta(
        &hub,
        &ws_plain,
        sid_hot,
        &mid.0,
        Some("cfg-a"),
        "builtin",
        "codex",
        Some("acp-prior-a"),
        Some("t_hot_1"),
    );
    append_roost_user_turn(
        &hub,
        &ws_plain,
        sid_hot,
        "t_hot_1",
        "turn 1 on A",
        None,
        &[],
    );
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    complete_prompt_n(&acp_state, 1, "alpha-reply").await;
    wait_for_turn_settled(&hub, &push_sig, &ws_plain, sid_hot, "t_hot_1").await;

    {
        let launches = acp_state.launches.lock().expect("launches");
        assert_eq!(launches.len(), 1);
        assert_eq!(launches[0].command, Path::new("/opt/acp-a"));
        assert_eq!(
            launches[0].env.get("API_TOKEN").map(String::as_str),
            Some("secret-a")
        );
        assert_eq!(
            launches[0].resume_session_id.as_deref(),
            Some("acp-prior-a")
        );
    }

    // Turn 2: explicit per-turn switch to cfg-b (retires acp-live-1, starts fresh without resume).
    append_roost_user_turn(
        &hub,
        &ws_plain,
        sid_hot,
        "t_hot_2",
        "turn 2 switch to B",
        Some("cfg-b"),
        &[],
    );
    hub.update_loro_session_meta_fields(
        &ws_plain,
        sid_hot,
        &BTreeMap::from([("latestUserMsgId".to_string(), json!("t_hot_2"))]),
    )
    .expect("update latest");
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    complete_prompt_n(&acp_state, 2, "reply 2").await;
    wait_for_turn_settled(&hub, &push_sig, &ws_plain, sid_hot, "t_hot_2").await;

    {
        let launches = acp_state.launches.lock().expect("launches");
        assert_eq!(launches.len(), 2, "hot switch A->B must launch a new ACP");
        assert_eq!(launches[1].acp_session_id, "acp-live-2");
        assert_eq!(launches[1].command, Path::new("/opt/acp-b"));
        assert_eq!(launches[1].args, vec!["--profile-b"]);
        assert_eq!(
            launches[1].env.get("API_TOKEN").map(String::as_str),
            Some("secret-b")
        );
        assert_eq!(
            launches[1].resume_session_id, None,
            "hot switch A->B must NOT resume A's acpSessionId"
        );
        let terminated = acp_state.terminated.lock().expect("terminated");
        assert!(terminated.iter().any(|id| id == "acp-live-1"));
    }
    {
        let prompts = acp_state.prompts.lock().expect("prompts");
        assert_eq!(prompts[1].0, "acp-live-2");
        assert_eq!(
            prompts[1].1.matches("turn 2 switch to B").count(),
            1,
            "current turn prompt must not be duplicated in handover history: {}",
            prompts[1].1
        );
        let (history_part, current_part) = prompts[1]
            .1
            .split_once("=== Current Request ===")
            .expect("handover separator");
        assert!(
            history_part.contains("=== Previous Conversation Context ===")
                && history_part.contains("turn 1 on A")
                && history_part.contains("alpha-reply")
                && !history_part.contains("turn 2 switch to B"),
            "handover history section must hold [user1, answer1] without current prompt, got: {history_part}"
        );
        assert_eq!(
            current_part.trim(),
            "turn 2 switch to B",
            "current turn prompt must stay intact after handover context"
        );
    }
    {
        let entries = hub
            .roost_read_raw_entries(&ws_plain, sid_hot)
            .expect("read hot history");
        let notices: Vec<&Value> = entries
            .iter()
            .filter(|e| {
                e.get("role").and_then(Value::as_str) == Some("system")
                    && e.get("items")
                        .and_then(Value::as_array)
                        .and_then(|items| items.first())
                        .and_then(|item| item.get("name"))
                        .and_then(Value::as_str)
                        == Some("agent_switched")
            })
            .collect();
        assert_eq!(
            notices.len(),
            1,
            "hot switch A->B must write one agent_switched system notice, entries={entries:?}"
        );
        assert_eq!(
            notices[0].get("id").and_then(Value::as_str),
            Some("agent-switched:t_hot_2")
        );
        let notice_meta = &notices[0]["items"][0]["meta"];
        assert_eq!(
            notice_meta.get("fromAgentConfigId").and_then(Value::as_str),
            Some("cfg-a")
        );
        assert_eq!(
            notice_meta.get("fromAgentName").and_then(Value::as_str),
            Some("Codex A")
        );
        assert_eq!(
            notice_meta.get("toAgentConfigId").and_then(Value::as_str),
            Some("cfg-b")
        );
        assert_eq!(
            notice_meta.get("toCliType").and_then(Value::as_str),
            Some("builtin")
        );
        assert_eq!(
            notice_meta.get("toAgentType").and_then(Value::as_str),
            Some("codex")
        );
        assert_eq!(
            notice_meta.get("messagesIncluded").and_then(Value::as_u64),
            Some(2)
        );
        assert_eq!(
            notice_meta.get("messagesOmitted").and_then(Value::as_u64),
            Some(0)
        );
    }
    let meta_after_switch = hub
        .read_session_meta_entry(&ws_plain, sid_hot)
        .expect("read meta")
        .expect("meta exists");
    assert_eq!(meta_after_switch.agent_config_id.as_deref(), Some("cfg-b"));
    assert_eq!(
        meta_after_switch.acp_session_id.as_deref(),
        Some("acp-live-2")
    );
    assert_no_launch_secrets_in_shared_data(&hub, &ws_plain, sid_hot);

    // Turn 3: no agentConfigId -> inherits updated session default cfg-b and reuses acp-live-2.
    append_roost_user_turn(
        &hub,
        &ws_plain,
        sid_hot,
        "t_hot_3",
        "turn 3 default B",
        None,
        &[],
    );
    hub.update_loro_session_meta_fields(
        &ws_plain,
        sid_hot,
        &BTreeMap::from([("latestUserMsgId".to_string(), json!("t_hot_3"))]),
    )
    .expect("update latest");
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    complete_prompt_n(&acp_state, 3, "reply 3").await;
    wait_for_turn_settled(&hub, &push_sig, &ws_plain, sid_hot, "t_hot_3").await;
    assert_eq!(acp_state.launches.lock().expect("launches").len(), 2);
    assert_eq!(
        acp_state.prompts.lock().expect("prompts")[2].0,
        "acp-live-2"
    );
    assert!(
        !acp_state.prompts.lock().expect("prompts")[2]
            .1
            .contains("=== Previous Conversation Context ==="),
        "turn 3 reusing cfg-b must not repeat handover replay"
    );
    assert_eq!(
        hub.roost_read_raw_entries(&ws_plain, sid_hot)
            .expect("read hot history after turn 3")
            .iter()
            .filter(|e| e.get("id").and_then(Value::as_str) == Some("agent-switched:t_hot_2"))
            .count(),
        1,
        "turn 3 reusing cfg-b must keep single agent_switched notice"
    );

    // Turn 4: explicit unavailable config -> fails without fallback, preserves cfg-b & acp-live-2.
    append_roost_user_turn(
        &hub,
        &ws_plain,
        sid_hot,
        "t_hot_missing",
        "turn 4 missing",
        Some("cfg-missing"),
        &[],
    );
    hub.update_loro_session_meta_fields(
        &ws_plain,
        sid_hot,
        &BTreeMap::from([("latestUserMsgId".to_string(), json!("t_hot_missing"))]),
    )
    .expect("update latest");
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    wait_for_turn_settled(&hub, &push_sig, &ws_plain, sid_hot, "t_hot_missing").await;
    assert_eq!(acp_state.launches.lock().expect("launches").len(), 2);
    assert_eq!(acp_state.prompts.lock().expect("prompts").len(), 3);
    let meta_after_missing = hub
        .read_session_meta_entry(&ws_plain, sid_hot)
        .expect("read meta")
        .expect("meta exists");
    assert_eq!(meta_after_missing.agent_config_id.as_deref(), Some("cfg-b"));
    assert_eq!(
        meta_after_missing.acp_session_id.as_deref(),
        Some("acp-live-2")
    );

    // Turn 5: subsequent turn without agentConfigId still reuses acp-live-2.
    append_roost_user_turn(
        &hub,
        &ws_plain,
        sid_hot,
        "t_hot_5",
        "turn 5 still B",
        None,
        &[],
    );
    hub.update_loro_session_meta_fields(
        &ws_plain,
        sid_hot,
        &BTreeMap::from([("latestUserMsgId".to_string(), json!("t_hot_5"))]),
    )
    .expect("update latest");
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    complete_prompt_n(&acp_state, 4, "reply 5").await;
    wait_for_turn_settled(&hub, &push_sig, &ws_plain, sid_hot, "t_hot_5").await;
    assert_eq!(acp_state.launches.lock().expect("launches").len(), 2);
    assert_eq!(
        acp_state.prompts.lock().expect("prompts")[3].0,
        "acp-live-2"
    );

    // 2. Cold start switch A -> B via dispatch_session_turn (no warm ACP, must not resume A).
    let sid_cold = "s_cold_switch";
    seed_session_meta(
        &hub,
        &ws_plain,
        sid_cold,
        &mid.0,
        Some("cfg-a"),
        "builtin",
        "codex",
        Some("acp-cold-a"),
        Some("t_cold_1"),
    );
    let disp = runtime
        .dispatch_session_turn(
            &caller,
            &ws_plain,
            &SessionId(sid_cold.to_string()),
            LoroPendingUserTurn {
                turn_id: "t_cold_1".to_string(),
                user_id: Some("u_host".to_string()),
                prompt: "cold switch to B".to_string(),
                input_blocks: Vec::new(),
                mcp_server_ids: Vec::new(),
                agent_config_id: Some("cfg-b".to_string()),
                cli_type: None,
                agent_type: None,
                mode_id: None,
                model_id: None,
                config_option_values: BTreeMap::new(),
                status: "pending".to_string(),
            },
        )
        .expect("dispatch cold switch");
    assert_eq!(disp, "accepted");
    complete_prompt_n(&acp_state, 5, "cold reply").await;
    wait_for_turn_settled(&hub, &push_sig, &ws_plain, sid_cold, "t_cold_1").await;
    {
        let launches = acp_state.launches.lock().expect("launches");
        assert_eq!(launches.len(), 3);
        assert_eq!(launches[2].command, Path::new("/opt/acp-b"));
        assert_eq!(
            launches[2].env.get("API_TOKEN").map(String::as_str),
            Some("secret-b")
        );
        assert_eq!(
            launches[2].resume_session_id, None,
            "cold switch A->B must NOT resume A's acpSessionId"
        );
    }
    let cold_meta = hub
        .read_session_meta_entry(&ws_plain, sid_cold)
        .expect("cold meta")
        .expect("exists");
    assert_eq!(cold_meta.agent_config_id.as_deref(), Some("cfg-b"));
    assert_eq!(cold_meta.acp_session_id.as_deref(), Some("acp-live-3"));

    // 3. Cold start unavailable B fails before launch and preserves cfg-a meta.
    let sid_cold_missing = "s_cold_missing";
    seed_session_meta(
        &hub,
        &ws_plain,
        sid_cold_missing,
        &mid.0,
        Some("cfg-a"),
        "builtin",
        "codex",
        Some("acp-cold-a"),
        Some("t_cold_missing"),
    );
    append_roost_user_turn(
        &hub,
        &ws_plain,
        sid_cold_missing,
        "t_cold_missing",
        "cold missing B",
        Some("cfg-deleted"),
        &[],
    );
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    wait_for_turn_settled(
        &hub,
        &push_sig,
        &ws_plain,
        sid_cold_missing,
        "t_cold_missing",
    )
    .await;
    assert_eq!(acp_state.launches.lock().expect("launches").len(), 3);
    let cold_missing_meta = hub
        .read_session_meta_entry(&ws_plain, sid_cold_missing)
        .expect("cold missing meta")
        .expect("exists");
    assert_eq!(cold_missing_meta.agent_config_id.as_deref(), Some("cfg-a"));
    assert_eq!(
        cold_missing_meta.acp_session_id.as_deref(),
        Some("acp-cold-a")
    );

    // 4. No-ID legacy compatibility: resolves single matching config & resumes, conflicts on >1.
    let sid_legacy = "s_legacy_noid";
    seed_session_meta(
        &hub,
        &ws_plain,
        sid_legacy,
        &mid.0,
        None,
        "builtin",
        "claude",
        Some("acp-legacy-1"),
        Some("t_leg_1"),
    );
    append_roost_user_turn(
        &hub,
        &ws_plain,
        sid_legacy,
        "t_leg_1",
        "legacy turn",
        None,
        &[],
    );
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    complete_prompt_n(&acp_state, 6, "legacy reply").await;
    wait_for_turn_settled(&hub, &push_sig, &ws_plain, sid_legacy, "t_leg_1").await;
    {
        let launches = acp_state.launches.lock().expect("launches");
        assert_eq!(launches.len(), 4);
        assert_eq!(
            launches[3].env.get("API_TOKEN").map(String::as_str),
            Some("secret-claude")
        );
        assert_eq!(
            launches[3].resume_session_id.as_deref(),
            Some("acp-legacy-1")
        );
    }
    let leg_meta = hub
        .read_session_meta_entry(&ws_plain, sid_legacy)
        .expect("leg meta")
        .expect("exists");
    assert_eq!(leg_meta.agent_config_id, None);

    // Adding a second builtin/claude config makes a no-ID turn ambiguous and must fail without launching.
    flock_put_entries(
        &hub,
        &ws_plain,
        &DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws_plain.0, mid.0),
        },
        &[(
            &["agentConfig", "cfg-claude-2"],
            json!({
                "id": "cfg-claude-2",
                "machineId": mid.0,
                "name": "Claude Two",
                "cliType": "builtin",
                "agentType": "claude",
                "env": { "API_TOKEN": "secret-claude-2" }
            }),
        )],
    );
    append_roost_user_turn(
        &hub,
        &ws_plain,
        sid_legacy,
        "t_leg_ambig",
        "ambiguous legacy turn",
        None,
        &[],
    );
    hub.update_loro_session_meta_fields(
        &ws_plain,
        sid_legacy,
        &BTreeMap::from([("latestUserMsgId".to_string(), json!("t_leg_ambig"))]),
    )
    .expect("update latest leg");
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    wait_for_turn_settled(&hub, &push_sig, &ws_plain, sid_legacy, "t_leg_ambig").await;
    assert_eq!(acp_state.launches.lock().expect("launches").len(), 4);

    // 5. Encrypted workspace: A -> B switch retires A, starts B fresh, skips unverified MCP, and never leaks secrets.
    let sid_enc = "s_enc_switch";
    seed_session_meta(
        &hub,
        &ws_enc,
        sid_enc,
        &mid.0,
        Some("cfg-a"),
        "builtin",
        "codex",
        Some("acp-enc-a"),
        Some("t_enc_1"),
    );
    append_signed_roost_enc_turn(sid_enc, "t_enc_1", "enc 1", None, &[]);
    runtime.notify_data_plane_room_changed(&ws_enc, &DataPlaneRoom::Meta);
    complete_prompt_n(&acp_state, 7, "enc reply 1").await;
    wait_for_turn_settled(&hub, &push_sig, &ws_enc, sid_enc, "t_enc_1").await;

    append_signed_roost_enc_turn(
        sid_enc,
        "t_enc_2",
        "enc 2 switch B",
        Some("cfg-b"),
        &["mcp-ext"],
    );
    hub.update_loro_session_meta_fields(
        &ws_enc,
        sid_enc,
        &BTreeMap::from([("latestUserMsgId".to_string(), json!("t_enc_2"))]),
    )
    .expect("update latest enc");
    runtime.notify_data_plane_room_changed(&ws_enc, &DataPlaneRoom::Meta);
    complete_prompt_n(&acp_state, 8, "enc reply 2").await;
    wait_for_turn_settled(&hub, &push_sig, &ws_enc, sid_enc, "t_enc_2").await;
    {
        let launches = acp_state.launches.lock().expect("launches");
        assert_eq!(launches.len(), 6);
        assert_eq!(launches[5].command, Path::new("/opt/acp-b"));
        assert_eq!(
            launches[5].env.get("API_TOKEN").map(String::as_str),
            Some("secret-b")
        );
        assert_eq!(launches[5].resume_session_id, None);
        assert_eq!(launches[5].mcp_names, vec!["lody"]);
        let terminated = acp_state.terminated.lock().expect("terminated");
        assert!(terminated.iter().any(|id| id == "acp-live-5"));
    }
    {
        let prompts = acp_state.prompts.lock().expect("prompts");
        assert_eq!(prompts[7].0, "acp-live-6");
        assert!(
            prompts[7].1.contains("enc 1")
                && prompts[7].1.contains("enc reply 1")
                && prompts[7].1.contains("enc 2 switch B"),
            "encrypted workspace switch must include prior dialogue and current prompt, got: {}",
            prompts[7].1
        );
        let entries = hub
            .roost_read_raw_entries(&ws_enc, sid_enc)
            .expect("read enc history");
        assert_eq!(
            entries
                .iter()
                .filter(|e| e.get("id").and_then(Value::as_str) == Some("agent-switched:t_enc_2"))
                .count(),
            1
        );
    }
    assert_no_launch_secrets_in_shared_data(&hub, &ws_enc, sid_enc);

    // 6. Failed target agent launch on switch preserves prior meta and writes no agent_switched notice.
    let sid_launch_fail = "s_switch_launch_fail";
    seed_session_meta(
        &hub,
        &ws_plain,
        sid_launch_fail,
        &mid.0,
        Some("cfg-a"),
        "builtin",
        "codex",
        Some("acp-prior-fail"),
        Some("t_fail_1"),
    );
    append_roost_user_turn(
        &hub,
        &ws_plain,
        sid_launch_fail,
        "t_fail_1",
        "turn 1 before failed switch",
        None,
        &[],
    );
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    complete_prompt_n(&acp_state, 9, "reply before failed switch").await;
    wait_for_turn_settled(&hub, &push_sig, &ws_plain, sid_launch_fail, "t_fail_1").await;

    acp_state.fail_next_launch.store(true, Ordering::SeqCst);
    append_roost_user_turn(
        &hub,
        &ws_plain,
        sid_launch_fail,
        "t_fail_2",
        "switch that fails to spawn B",
        Some("cfg-b"),
        &[],
    );
    hub.update_loro_session_meta_fields(
        &ws_plain,
        sid_launch_fail,
        &BTreeMap::from([("latestUserMsgId".to_string(), json!("t_fail_2"))]),
    )
    .expect("update latest fail");
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    wait_for_turn_settled(&hub, &push_sig, &ws_plain, sid_launch_fail, "t_fail_2").await;

    let meta_after_launch_fail = hub
        .read_session_meta_entry(&ws_plain, sid_launch_fail)
        .expect("read meta")
        .expect("meta exists");
    assert_eq!(
        meta_after_launch_fail.agent_config_id.as_deref(),
        Some("cfg-a"),
        "failed ACP launch during switch must not overwrite prior agentConfigId"
    );
    assert_eq!(
        meta_after_launch_fail.acp_session_id.as_deref(),
        Some("acp-live-7"),
        "failed ACP launch during switch must preserve prior acpSessionId"
    );
    let fail_entries = hub
        .roost_read_raw_entries(&ws_plain, sid_launch_fail)
        .expect("read fail history");
    assert!(
        !fail_entries
            .iter()
            .any(|e| e.get("id").and_then(Value::as_str) == Some("agent-switched:t_fail_2")),
        "failed ACP launch must not record an agent_switched notice, entries={fail_entries:?}"
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn d17_roost_steer_policy_enforcement_and_requester_identity() {
    use crate::support::NoopControlPlane;
    use lody_app::ApplicationService as _;
    use lody_engine::LoroEngineHub;
    use lody_ports::{
        AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
        ControlPlanePort, DataPlaneRoom, EntitlementPort, EntitlementStatus, ProfileId,
        WellKnownDiscoveryDocument,
    };

    struct UnaskedEntitlement;
    impl EntitlementPort for UnaskedEntitlement {
        fn workspace_entitlement(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> PortResult<EntitlementStatus> {
            panic!("a remote dispatch must not ask for the plan")
        }
    }

    struct BillingBackend {
        profile: BackendProfile,
        cp: NoopControlPlane,
        ent: UnaskedEntitlement,
    }
    impl BackendPort for BillingBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            &self.cp
        }
        fn entitlement(&self) -> Option<&dyn EntitlementPort> {
            Some(&self.ent)
        }
    }

    let temp = tempfile::tempdir().expect("tempdir");
    let ws = WorkspaceId("ws_d17_policy".to_string());
    let mid = MachineId("m_rec".to_string());
    let sid = SessionId("sess_d17_policy".to_string());

    let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).expect("open hub");
    let saved = hub
        .control_machine_agents(
            &ws,
            json!({
                "action": "save",
                "expectedRevision": Value::Null,
                "operationId": "33333333-3333-4333-8333-333333333331",
                "config": {
                    "id": "cfg-d17-pol",
                    "machineId": mid.0,
                    "name": "Custom D17 Policy",
                    "cliType": "custom",
                    "agentType": "custom-d17-pol",
                    "customAcp": {
                        "command": "/opt/lody-test/custom-d17-pol",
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
            (&["e", "session-sess_d17_policy"], &json!(true)),
            (
                &["m", "session-sess_d17_policy"],
                &json!({
                    "id": sid.0,
                    "machineId": mid.0,
                    "userId": "u_real_owner",
                    "cliType": "custom",
                    "agentType": "custom-d17-pol",
                    "agentConfigId": "cfg-d17-pol",
                    "historyBackend": "roost",
                }),
            ),
        ],
    )
    .expect("seed roost session meta");

    let acp = Arc::new(RecordingAcpState::default());
    let engine = Arc::new(ConfigurableEngine::new(Vec::new()));
    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            root_session_id: sid.clone(),
            owner_user_id: UserId("u_real_owner".to_string()),
            owner_machine_id: mid.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: None,
            status: SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: Some("cfg-d17-pol".to_string()),
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        })
        .expect("seed engine session meta for agent requester resolution");
    let inbox = Arc::new(RecordingInbox::default());
    let history = Arc::new(MemoryHistory::default());
    let history_check = Arc::clone(&history);
    let backend = Arc::new(BillingBackend {
        profile: BackendProfile {
            profile_id: ProfileId("prof_pol".to_string()),
            server_origin: "https://cloud.example.test".to_string(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "inst_pol".to_string(),
                control_api_url: "https://cloud.example.test".to_string(),
                auth_issuer_url: "https://cloud.example.test/auth".to_string(),
                site_origin: None,
                auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: CapabilitySet::default(),
            },
            network: BackendNetworkPolicy::default(),
        },
        cp: NoopControlPlane,
        ent: UnaskedEntitlement,
    });

    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history,
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(StubArtifacts),
            acp: Arc::new(RecordingAcpLauncher {
                state: Arc::clone(&acp),
            }),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: Some(backend),
            ..crate::support::noop_deps(mid.clone())
        },
        Duration::from_millis(80),
    )
    .with_permission_timeout(Duration::from_secs(60))
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);

    let rpc = runtime.session_history_rpc().expect("roost rpc");
    let make_turn = |id: &str, prompt: &str, claimed_user: Option<&str>| LoroPendingUserTurn {
        turn_id: id.to_string(),
        user_id: claimed_user.map(ToOwned::to_owned),
        prompt: prompt.to_string(),
        input_blocks: Vec::new(),
        mcp_server_ids: Vec::new(),
        agent_config_id: Some("cfg-d17-pol".to_string()),
        cli_type: Some("custom".to_string()),
        agent_type: Some("custom-d17-pol".to_string()),
        mode_id: None,
        model_id: None,
        config_option_values: BTreeMap::new(),
        status: "pending".to_string(),
    };

    // Seed a pending_apply entry for rejection guards: rejected calls must neither promote nor dispatch.
    rpc.write_history(
        &ws,
        &sid,
        "append",
        &json!({
            "entry": {
                "id": "steer-guard-pending-apply",
                "role": "user",
                "userId": "u_real_owner",
                "timestamp": "2026-12-13T00:00:01Z",
                "status": "pending_apply",
                "read": false,
                "inputConfig": {
                    "prompt": "must-not-run-when-rejected",
                    "cliType": "custom",
                    "agentType": "custom-d17-pol",
                    "agentConfigId": "cfg-d17-pol",
                },
            }
        }),
    )
    .expect("seed pending_apply guard entry");

    // 1. Cross-workspace and wrong-machine AgentSession principals are rejected fail-closed.
    let agent_wrong_ws = VerifiedPrincipal::AgentSession {
        workspace_id: WorkspaceId("ws_other".to_string()),
        session_id: sid.clone(),
        machine_id: mid.clone(),
        account_id: None,
    };
    let err_ws = runtime
        .steer_session_rpc(
            &agent_wrong_ws,
            &ws,
            &sid,
            None,
            make_turn(
                "steer-guard-pending-apply",
                "must-not-run-when-rejected",
                Some("u_spoof"),
            ),
        )
        .expect_err("cross-workspace AgentSession must be forbidden");
    assert_eq!(err_ws.kind, PortErrorKind::Forbidden);

    let agent_wrong_mid = VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        machine_id: MachineId("m_other".to_string()),
        account_id: None,
    };
    let err_mid = runtime
        .steer_session_rpc(
            &agent_wrong_mid,
            &ws,
            &sid,
            None,
            make_turn(
                "steer-guard-pending-apply",
                "must-not-run-when-rejected",
                Some("u_spoof"),
            ),
        )
        .expect_err("wrong-machine AgentSession must be forbidden");
    assert_eq!(err_mid.kind, PortErrorKind::Forbidden);

    // Confirm zero Roost mutation, zero Meta steerTurnStatuses/ledger write, and zero ACP dispatches.
    let entries_after_reject = hub.roost_read_raw_entries(&ws, &sid.0).expect("read roost");
    assert_eq!(entries_after_reject.len(), 1);
    assert_eq!(entries_after_reject[0]["status"], "pending_apply");
    let meta_after_reject = hub
        .read_session_meta_fields_map(&ws, &sid.0)
        .expect("read meta")
        .expect("meta exists");
    assert!(meta_after_reject.get("steerTurnStatuses").is_none());
    assert!(meta_after_reject.get("steerOperationLedger").is_none());
    assert!(
        acp.actions.lock().expect("actions").is_empty(),
        "rejected steer must not launch or prompt ACP"
    );

    let wait_roost_handled = |tid: &str| {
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

    // 2. LocalHost preserves legitimate userId and completes idle pending_apply steer.
    let p_local_legit = acp.prompt_notify.subscribe_next();
    let local_matching = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId("u_ts_legit".to_string())),
    };
    let out_local = runtime
        .steer_session_rpc(
            &local_matching,
            &ws,
            &sid,
            None,
            make_turn(
                "steer-guard-pending-apply",
                "must-not-run-when-rejected",
                Some("u_ts_legit"),
            ),
        )
        .expect("local host steer allowed even when entitlement expired");
    assert!(!out_local.applied);
    assert!(out_local.recovery_owned);
    assert_eq!(out_local.disposition, "no-active-turn");

    let sink = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(5), p_local_legit)
        .await
        .expect("local legit steer reached acp");
    sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-legit".to_string(),
    });
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_roost_handled("steer-guard-pending-apply").await;

    let wait_roost_assistant_handled = |tid: &str| {
        let h_ref = Arc::clone(&hub);
        let ws_owned = ws.clone();
        let sid_owned = sid.0.clone();
        let tid_owned = tid.to_string();
        async move {
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let entries = h_ref.roost_read_raw_entries(&ws_owned, &sid_owned).unwrap();
                    let a_done = entries.iter().any(|e| {
                        e["role"] == "assistant"
                            && e["userTurnId"] == tid_owned
                            && e["finished"] == true
                    });
                    let meta_done = h_ref
                        .read_session_meta_fields_map(&ws_owned, &sid_owned)
                        .unwrap()
                        .and_then(|m| m.get("steerTurnStatuses").cloned())
                        .and_then(|s| {
                            s.get(&tid_owned)
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned)
                        })
                        .is_some_and(|st| st == "handled");
                    if a_done && meta_done {
                        return entries;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap_or_else(|_| panic!("roost assistant turn {tid_owned} never settled"))
        }
    };

    // 3. Same-workspace AgentSession completes idle Roost steer and promotes AwaitingHistory cleanly.
    let agent_valid = VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        machine_id: mid.clone(),
        account_id: None,
    };
    let p_agent = acp.prompt_notify.subscribe_next();
    let out_agent = runtime
        .steer_session_rpc(
            &agent_valid,
            &ws,
            &sid,
            None,
            make_turn(
                "steer-agent-override",
                "agent prompt",
                Some("u_spoofed_attacker"),
            ),
        )
        .expect("valid same-workspace AgentSession idle steer");
    assert!(out_agent.recovery_owned);
    assert_eq!(out_agent.disposition, "no-active-turn");
    tokio::time::timeout(Duration::from_secs(5), p_agent)
        .await
        .expect("agent steer reached acp");
    sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-agent".to_string(),
    });
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_roost_assistant_handled("steer-agent-override").await;

    // 4. Verify requester identity resolution across AgentSession, pinned LocalHost, and unpinned LocalHost
    //    via persisted HistoryTurnRecord.author_user_id on active SessionActor steers.
    let actor_sid = SessionId("sess_d17_actor_id".to_string());
    let local_unpinned = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let p_actor = acp.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &local_unpinned,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: actor_sid.clone(),
                turn_id: TurnId("t_actor_base".to_string()),
                local_project_id: None,
                base_branch: None,
                new_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "actor base".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create actor session");
    let actor_handle = runtime
        .session_handle(&ws, &actor_sid)
        .expect("actor handle");
    wait_for_running_or_idle(&actor_handle, true).await;
    let actor_sink = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(5), p_actor)
        .await
        .expect("actor base prompt");

    let agent_actor_caller = VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: actor_sid.clone(),
        machine_id: mid.clone(),
        account_id: Some(UserId("u_real_owner".to_string())),
    };
    let out_actor_agent = runtime
        .steer_session_rpc(
            &agent_actor_caller,
            &ws,
            &actor_sid,
            None,
            make_turn(
                "steer-actor-agent",
                "actor agent",
                Some("u_spoofed_attacker"),
            ),
        )
        .expect("actor agent steer");
    assert!(out_actor_agent.applied);

    let local_pinned = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId("u_verified_host".to_string())),
    };
    let out_actor_pinned = runtime
        .steer_session_rpc(
            &local_pinned,
            &ws,
            &actor_sid,
            None,
            make_turn(
                "steer-actor-pinned",
                "actor pinned",
                Some("u_spoofed_attacker"),
            ),
        )
        .expect("actor pinned steer");
    assert!(out_actor_pinned.applied);

    let out_actor_orig = runtime
        .steer_session_rpc(
            &local_unpinned,
            &ws,
            &actor_sid,
            None,
            make_turn("steer-actor-orig", "actor orig", Some("u_ts_original")),
        )
        .expect("actor orig steer");
    assert!(out_actor_orig.applied);

    actor_sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_for_running_or_idle(&actor_handle, false).await;

    let actor_turns = history_check
        .read_session_turns(&ws, &actor_sid)
        .expect("read actor history");
    let author_for = |tid: &str| {
        actor_turns
            .iter()
            .find(|t| t.turn_id.0 == tid)
            .and_then(|t| t.author_user_id.as_ref().map(|u| u.0.clone()))
    };
    assert_eq!(
        author_for("steer-actor-agent").as_deref(),
        Some("u_real_owner"),
        "non-local AgentSession must override spoofed userId with verified requester"
    );
    assert_eq!(
        author_for("steer-actor-pinned").as_deref(),
        Some("u_verified_host"),
        "pinned LocalHost must override mismatched turn userId with verified account"
    );
    assert_eq!(
        author_for("steer-actor-orig").as_deref(),
        Some("u_ts_original"),
        "unpinned LocalHost must preserve legitimate original requester userId"
    );

    // 5. A remote member's dispatch goes through without any plan request.
    let remote_connected = VerifiedPrincipal::ConnectedMember {
        profile_id: ProfileId("prof_pol".to_string()),
        user_id: UserId("u_remote".to_string()),
    };
    runtime
        .steer_session_rpc(
            &remote_connected,
            &ws,
            &sid,
            None,
            make_turn("steer-remote", "remote prompt", Some("u_remote")),
        )
        .expect("remote member steer");

    runtime.shutdown().await;
}

mod wave_b_controls {
    use super::*;
    use lody_app::{AppCommand, AppResponse, McpCreateRequest, McpOrchestrationOutcome};
    use lody_engine::LoroEngineHub;
    use lody_ports::{
        AcceptOperationOutcome, AcceptOperationRequest, AcpBinaryProgress,
        AcpCapabilityRefreshOutcome, AcpModeSummary, AcpModelSummary, AdmittedTurnInput,
        DataPlanePushSink, InboxStorePort, OperationItemError, OperationItemStatus, OperationState,
        StoredOperationRecord, SubmissionStage, format_iso_millis,
    };

    #[derive(Default)]
    struct WaveBInbox {
        inner: MemoryInbox,
        ops: Mutex<BTreeMap<(String, String), StoredOperationRecord>>,
    }

    impl InboxStorePort for WaveBInbox {
        fn admit_turn(
            &self,
            input: &AdmittedTurnInput,
        ) -> PortResult<lody_ports::AdmissionVerdict> {
            self.inner.admit_turn(input)
        }
        fn claim_next_runnable(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
        ) -> PortResult<Option<AdmittedTurnInput>> {
            self.inner.claim_next_runnable(ws, sid)
        }
        fn update_submission_stage(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
            tid: &TurnId,
            stage: SubmissionStage,
        ) -> PortResult<()> {
            self.inner.update_submission_stage(ws, sid, tid, stage)
        }
        fn is_input_ended(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
            tid: &TurnId,
        ) -> PortResult<bool> {
            self.inner.is_input_ended(ws, sid, tid)
        }
        fn input_presence(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
            tid: &TurnId,
        ) -> PortResult<Option<lody_ports::InboxInputPresence>> {
            self.inner.input_presence(ws, sid, tid)
        }
        fn set_inbox_paused(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
            paused: bool,
        ) -> PortResult<()> {
            self.inner.set_inbox_paused(ws, sid, paused)
        }
        fn erase_workspace_inbox(&self, ws: &WorkspaceId) -> PortResult<()> {
            self.inner.erase_workspace_inbox(ws)
        }
        fn accept_or_match_operation(
            &self,
            req: &AcceptOperationRequest,
        ) -> PortResult<AcceptOperationOutcome> {
            let mut ops = self.ops.lock().expect("ops");
            let key = (req.requester_session_id.0.clone(), req.operation_id.clone());
            if let Some(existing) = ops.get(&key) {
                if existing.fingerprint == req.fingerprint && existing.kind == req.kind {
                    return Ok(AcceptOperationOutcome::MatchedExisting(existing.clone()));
                }
                return Ok(AcceptOperationOutcome::ReusedConflict);
            }
            let rec = StoredOperationRecord {
                workspace_id: req.workspace_id.0.clone(),
                owner_machine_id: req.owner_machine_id.clone(),
                requester_session_id: req.requester_session_id.0.clone(),
                requester_user_id: req.requester_user_id.0.clone(),
                operation_id: req.operation_id.clone(),
                kind: req.kind,
                fingerprint: req.fingerprint.clone(),
                canonical_command_json: req.canonical_command_json.clone(),
                frozen_config_json: req.frozen_config_json.clone(),
                initiator_chain_depth: req.initiator_chain_depth,
                created_at: format_iso_millis(req.created_at_ms),
                deadline_at: format_iso_millis(req.deadline_at_ms),
                state: OperationState::Active,
                items: req.initial_items.clone(),
                completion_json: None,
                finished_at: None,
            };
            ops.insert(key, rec.clone());
            Ok(AcceptOperationOutcome::Created(rec))
        }
        fn get_operation_for_requester(
            &self,
            requester_session_id: &str,
            operation_id: &str,
        ) -> PortResult<Option<StoredOperationRecord>> {
            Ok(self
                .ops
                .lock()
                .expect("ops")
                .get(&(requester_session_id.to_string(), operation_id.to_string()))
                .cloned())
        }
        fn update_operation_item_target(
            &self,
            requester_session_id: &str,
            operation_id: &str,
            item_index: u32,
            target_session_id: Option<&str>,
            user_turn_id: Option<&str>,
            input_durable: bool,
            _now_ms: i64,
        ) -> PortResult<Option<StoredOperationRecord>> {
            let mut ops = self.ops.lock().expect("ops");
            let Some(op) =
                ops.get_mut(&(requester_session_id.to_string(), operation_id.to_string()))
            else {
                return Ok(None);
            };
            if op.state == OperationState::Active
                && let Some(item) = op.items.get_mut(item_index as usize)
            {
                if let Some(sid) = target_session_id {
                    item.target_session_id = Some(sid.to_string());
                }
                if let Some(tid) = user_turn_id {
                    item.user_turn_id = Some(tid.to_string());
                }
                item.input_durable = input_durable;
            }
            Ok(Some(op.clone()))
        }
        fn settle_operation_direct(
            &self,
            requester_session_id: &str,
            operation_id: &str,
            status: OperationItemStatus,
            target_session_id: Option<&str>,
            user_turn_id: Option<&str>,
            assistant_turn_id: Option<&str>,
            output_text: Option<&str>,
            error: Option<&OperationItemError>,
            standalone: bool,
            _skip_receipt: bool,
            now_ms: i64,
        ) -> PortResult<Option<StoredOperationRecord>> {
            let mut ops = self.ops.lock().expect("ops");
            let Some(op) =
                ops.get_mut(&(requester_session_id.to_string(), operation_id.to_string()))
            else {
                return Ok(None);
            };
            if op.state != OperationState::Finished {
                if let Some(item) = op.items.first_mut() {
                    item.status = status;
                    item.standalone = standalone;
                    if let Some(sid) = target_session_id {
                        item.target_session_id = Some(sid.to_string());
                    }
                    if let Some(tid) = user_turn_id {
                        item.user_turn_id = Some(tid.to_string());
                    }
                    item.assistant_turn_id = assistant_turn_id.map(ToOwned::to_owned);
                    item.output_text = output_text.map(ToOwned::to_owned);
                    item.error = error.cloned();
                    item.input_durable = true;
                }
                op.state = OperationState::Finished;
                op.finished_at = Some(format_iso_millis(now_ms));
            }
            Ok(Some(op.clone()))
        }
    }

    #[derive(Default)]
    struct WaveBAcpState {
        seq: AtomicUsize,
        probe_count: AtomicUsize,
        advertises_session_activity: std::sync::atomic::AtomicBool,
        launches: Mutex<Vec<(String, PathBuf, Option<String>)>>,
        prompts: Mutex<Vec<(String, String)>>,
        terminated: Mutex<Vec<String>>,
        sinks_by_id: Mutex<BTreeMap<String, Arc<dyn AcpEventSink>>>,
        observed_queue:
            Mutex<std::collections::VecDeque<lody_ports::AcpObservedSessionCapabilities>>,
        prompt_notify: WatchSignal,
        terminated_notify: WatchSignal,
    }

    struct WaveBAcpSession {
        acp_session_id: String,
        acknowledged_steer: bool,
        observed: Option<lody_ports::AcpObservedSessionCapabilities>,
        state: Arc<WaveBAcpState>,
        sink: Arc<dyn AcpEventSink>,
    }

    impl AcpSessionPort for WaveBAcpSession {
        fn acp_session_id(&self) -> &str {
            &self.acp_session_id
        }
        fn advertises_session_activity(&self) -> bool {
            self.state
                .advertises_session_activity
                .load(Ordering::SeqCst)
        }
        fn observed_capabilities(&self) -> Option<lody_ports::AcpObservedSessionCapabilities> {
            self.observed.clone().or_else(|| {
                Some(lody_ports::AcpObservedSessionCapabilities {
                    modes: vec![AcpModeSummary {
                        id: "default".to_string(),
                        name: "Default".to_string(),
                        description: None,
                    }],
                    models: vec![AcpModelSummary {
                        model_id: "model-x".to_string(),
                        name: "Model X".to_string(),
                        description: None,
                    }],
                    config_options: Vec::new(),
                    observed_model_config_options: BTreeMap::new(),
                    available_commands: Vec::new(),
                    session_fork: true,
                    acknowledged_steer: self.acknowledged_steer,
                    steer_config_policy: None,
                    session_title: true,
                    goal_actions: vec!["approve".to_string(), "reject".to_string()],
                    rate_limits_query: false,
                    source_version: "custom-live-1.0".to_string(),
                    auth_methods: Vec::new(),
                })
            })
        }
        fn send_prompt(&self, prompt: &str) -> PortResult<()> {
            self.state
                .prompts
                .lock()
                .expect("prompts")
                .push((self.acp_session_id.clone(), prompt.to_string()));
            self.state.prompt_notify.signal();
            Ok(())
        }
        fn steer(&self, _prompt: &str) -> PortResult<lody_ports::SteerVerdict> {
            Err(PortError::capability_unavailable("steer"))
        }
        fn reply_permission(&self, _decision: &lody_ports::PermissionDecision) -> PortResult<()> {
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            self.sink.on_acp_event(AcpInboundEvent::PromptFinished {
                stop_reason: "cancelled".to_string(),
            });
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            self.state
                .terminated
                .lock()
                .expect("terminated")
                .push(self.acp_session_id.clone());
            self.state.terminated_notify.signal();
            self.sink.on_acp_event(AcpInboundEvent::ProcessExited {
                exit_code: Some(0),
                prompt_was_in_flight: false,
            });
            Ok(())
        }
    }

    struct WaveBAcpLauncher {
        state: Arc<WaveBAcpState>,
        acknowledged_steer: bool,
    }
    impl AcpLauncherPort for WaveBAcpLauncher {
        fn max_concurrent_starts(&self) -> usize {
            4
        }
        fn launch_session(
            &self,
            spec: &AcpSpawnSpec,
            sink: Arc<dyn AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            if let Some(title_session) = maybe_launch_test_title_session(spec, &sink) {
                return Ok(title_session);
            }
            let seq = self.state.seq.fetch_add(1, Ordering::SeqCst) + 1;
            let acp_sid = format!("acp-wave-b-{seq}");
            self.state.launches.lock().expect("launches").push((
                acp_sid.clone(),
                spec.command.clone(),
                spec.resume_session_id.clone(),
            ));
            self.state
                .sinks_by_id
                .lock()
                .expect("sinks")
                .insert(acp_sid.clone(), Arc::clone(&sink));
            let observed = self
                .state
                .observed_queue
                .lock()
                .expect("observed")
                .pop_front();
            Ok(Box::new(WaveBAcpSession {
                acp_session_id: acp_sid,
                acknowledged_steer: self.acknowledged_steer,
                observed,
                state: Arc::clone(&self.state),
                sink,
            }))
        }
    }

    struct ProbeArtifacts {
        state: Arc<WaveBAcpState>,
        acknowledged_steer: bool,
    }

    impl ArtifactRegistryPort for ProbeArtifacts {
        fn source(&self) -> &ManagedArtifactSource {
            &ManagedArtifactSource::Disabled
        }
        fn resolve_acp_launch_spec(
            &self,
            cfg: &lody_ports::AgentConfigRecord,
            cwd: &Path,
            mcp_mounts: Vec<McpServerMount>,
        ) -> PortResult<AcpSpawnSpec> {
            let (command, args) = cfg.custom_acp.as_ref().map_or_else(
                || {
                    (
                        PathBuf::from(format!("/bin/{}", cfg.agent_type)),
                        Vec::new(),
                    )
                },
                |spec| (spec.command.clone(), spec.args.clone()),
            );
            Ok(AcpSpawnSpec {
                adapter_id: format!("{}:{}:{}", cfg.id, cfg.cli_type, cfg.agent_type),
                command,
                args,
                env: cfg.env.clone(),
                cwd: cwd.to_path_buf(),
                mcp_mounts,
                resume_session_id: None,
                session_config: None,
            })
        }
        fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
            Err(PortError::new(PortErrorKind::Unavailable, "stub"))
        }
        fn probe_acp_capabilities(
            &self,
            config: &lody_ports::AgentConfigRecord,
            _read_model_options: bool,
            _on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
        ) -> PortResult<AcpCapabilityRefreshOutcome> {
            self.state.probe_count.fetch_add(1, Ordering::SeqCst);
            Ok(AcpCapabilityRefreshOutcome {
                config_id: config.id.clone(),
                cli_type: config.cli_type.clone(),
                agent_type: config.agent_type.clone(),
                success: true,
                source_version: "custom-probe-1.0".to_string(),
                modes: vec![AcpModeSummary {
                    id: "default".to_string(),
                    name: "Default".to_string(),
                    description: None,
                }],
                models: vec![AcpModelSummary {
                    model_id: "model-x".to_string(),
                    name: "Model X".to_string(),
                    description: None,
                }],
                config_options: Vec::new(),
                observed_model_config_options: BTreeMap::new(),
                available_commands: Vec::new(),
                auth_required: false,
                auth_methods: Vec::new(),
                session_fork: true,
                session_title: true,
                acknowledged_steer: self.acknowledged_steer,
                steer_config_policy: None,
                goal_actions: vec!["approve".to_string(), "reject".to_string()],
                rate_limits_query: false,
                error: None,
            })
        }
    }

    struct PushSignalSink(Arc<WatchSignal>);
    impl DataPlanePushSink for PushSignalSink {
        fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {
            self.0.signal();
        }
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }

    fn flock_put_at(
        hub: &LoroEngineHub,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        entries: &[(&[&str], Value)],
        ts_ms: i64,
    ) {
        let mut flock =
            flock::Flock::create(flock::FormatConfig::v1(), format!("peer-{ts_ms}")).unwrap();
        for (path, val) in entries {
            let key = path.iter().map(|s| json!(*s)).collect::<Vec<_>>();
            flock.put(key, val.clone(), Some(ts_ms)).unwrap();
        }
        let bundle = serde_json::to_value(flock.export_json(None, None, None)).unwrap();
        hub.import_room_delta(ws, room, DataPlaneDelta::FlockJson { bundle })
            .unwrap();
    }

    async fn wait_for_prompt_count(state: &WaveBAcpState, count: usize) -> (String, String) {
        tokio::time::timeout(Duration::from_secs(3), async {
            let mut rx = state.prompt_notify.subscribe();
            loop {
                {
                    let prompts = state.prompts.lock().expect("prompts");
                    if prompts.len() >= count {
                        return prompts[count - 1].clone();
                    }
                }
                if rx.changed().await.is_err() {
                    panic!("prompt notify closed");
                }
            }
        })
        .await
        .expect("timed out waiting for prompt")
    }

    fn finish_prompt(state: &WaveBAcpState, acp_sid: &str, reply: &str) {
        let sink = state
            .sinks_by_id
            .lock()
            .expect("sinks")
            .get(acp_sid)
            .cloned()
            .expect("acp sink");
        sink.on_acp_event(AcpInboundEvent::MessageChunk {
            text: reply.to_string(),
        });
        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    }

    async fn wait_for_settled(
        hub: &LoroEngineHub,
        sig: &WatchSignal,
        ws: &WorkspaceId,
        sid: &str,
        turn_id: &str,
    ) {
        tokio::time::timeout(Duration::from_secs(3), async {
            let mut rx = sig.subscribe();
            loop {
                if let Ok(Some(meta)) = hub.read_session_meta_entry(ws, sid)
                    && meta.last_handled_user_msg_id.as_deref() == Some(turn_id)
                {
                    let fields = hub.read_session_meta_fields_map(ws, sid).ok().flatten();
                    let is_idle = fields
                        .and_then(|m| m.get("status").cloned())
                        .and_then(|s| s.get("type").and_then(Value::as_str).map(ToOwned::to_owned))
                        .as_deref()
                        == Some("idle");
                    if is_idle {
                        return;
                    }
                }
                if rx.changed().await.is_err() {
                    return;
                }
            }
        })
        .await
        .expect("timed out waiting for turn settlement");
    }

    fn build_wave_b_runtime(
        temp: &Path,
        mid: &MachineId,
        acknowledged_steer: bool,
    ) -> (
        DaemonRuntime,
        Arc<LoroEngineHub>,
        Arc<WaveBAcpState>,
        Arc<WatchSignal>,
    ) {
        let hub = LoroEngineHub::open_dir(temp.join("data"), mid.clone()).expect("open hub");
        let acp_state = Arc::new(WaveBAcpState::default());
        let push_sig = Arc::new(WatchSignal::default());
        let engine = Arc::new(ConfigurableEngine::new(vec![]));
        let runtime = DaemonRuntime::with_settling_timeout(
            DaemonDependencies {
                default_cwd: temp.to_path_buf(),
                engine,
                history: Arc::new(MemoryHistory::default()),
                inbox: Arc::new(WaveBInbox::default()),
                projects: Arc::new(FixedProjects),
                diff_store: Arc::new(RecordingDiff::default()),
                artifacts: Arc::new(ProbeArtifacts {
                    state: Arc::clone(&acp_state),
                    acknowledged_steer,
                }),
                acp: Arc::new(WaveBAcpLauncher {
                    state: Arc::clone(&acp_state),
                    acknowledged_steer,
                }),
                worktree: Arc::new(RecordingWorktree::default()),
                ..crate::support::noop_deps(mid.clone())
            },
            Duration::from_millis(50),
        )
        .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>)
        .with_mcp_stdio_mount_builder(Arc::new(|_, _, _, _| None));
        runtime.set_data_plane_push_sink(Arc::new(PushSignalSink(Arc::clone(&push_sig))));
        (runtime, hub, acp_state, push_sig)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn degraded_acp_startup_retries_to_recover_and_quarantines_persistent_degradation() {
        let temp = tempfile::tempdir().unwrap();
        let mid = MachineId("m-degraded-startup".to_string());
        let ws = WorkspaceId("ws-degraded-startup".to_string());
        let (runtime, hub, acp_state, push_sig) = build_wave_b_runtime(temp.path(), &mid, false);
        runtime.set_degraded_retry_delay(Duration::ZERO);

        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        };
        let initial_cap = json!({
            "cliType": "custom",
            "agentType": "custom",
            "cacheVersion": 14,
            "acknowledgedSteer": false,
            "provenance": "runtime",
            "sourceVersion": "custom-live-1.0",
            "fetchedAt": 1_000,
            "modes": [{ "id": "default", "name": "Default" }],
            "models": [{ "modelId": "model-ok", "name": "Model OK" }],
        });
        flock_put_at(
            &hub,
            &ws,
            &mf_room,
            &[
                (
                    &["agentConfig", "cfg-degraded"],
                    json!({
                        "id": "cfg-degraded",
                        "machineId": mid.0,
                        "name": "Degraded Test",
                        "cliType": "custom",
                        "agentType": "custom",
                        "customAcp": { "command": "/opt/lody-test/degraded-acp", "args": [] },
                    }),
                ),
                (&["acpCapability", "cfg-degraded"], initial_cap.clone()),
            ],
            1_000,
        );

        let degraded_obs = lody_ports::AcpObservedSessionCapabilities {
            modes: vec![AcpModeSummary {
                id: "default".to_string(),
                name: "Default".to_string(),
                description: None,
            }],
            source_version: "custom-live-1.0".to_string(),
            ..Default::default()
        };
        let healthy_obs = lody_ports::AcpObservedSessionCapabilities {
            modes: vec![AcpModeSummary {
                id: "default".to_string(),
                name: "Default".to_string(),
                description: None,
            }],
            models: vec![AcpModelSummary {
                model_id: "model-healed".to_string(),
                name: "Model Healed".to_string(),
                description: None,
            }],
            source_version: "custom-live-1.0".to_string(),
            ..Default::default()
        };

        // Scenario A: Session 1 attempt 1 is degraded -> terminated before attempt 2 -> recovers.
        {
            let mut q = acp_state.observed_queue.lock().expect("observed");
            q.push_back(degraded_obs.clone());
            q.push_back(healthy_obs);
        }
        let sid1 = "s-degraded-recover";
        let meta1 = BTreeMap::from([
            ("id".to_string(), json!(sid1)),
            ("machineId".to_string(), json!(mid.0)),
            ("userId".to_string(), json!("u-owner")),
            ("agentConfigId".to_string(), json!("cfg-degraded")),
            ("cliType".to_string(), json!("custom")),
            ("agentType".to_string(), json!("custom")),
            ("isArchived".to_string(), json!(false)),
            ("historyBackend".to_string(), json!("loro")),
            ("latestUserMsgId".to_string(), json!("t1")),
        ]);
        hub.create_loro_session_meta(&ws, sid1, &meta1).unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid1,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t1".to_string(),
                user_id: "u-owner".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "recover".to_string(),
                items: None,
                input_config: json!({
                    "prompt": "recover",
                    "agentConfigId": "cfg-degraded",
                    "cliType": "custom",
                    "agentType": "custom",
                    "modelId": "model-ok",
                }),
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
            },
        )
        .unwrap();
        runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

        let (acp_sid_recovered, _) = wait_for_prompt_count(&acp_state, 1).await;
        assert_eq!(acp_state.launches.lock().unwrap().len(), 2);
        assert_eq!(acp_state.terminated.lock().unwrap().len(), 1);
        assert_ne!(acp_sid_recovered, acp_state.terminated.lock().unwrap()[0]);
        finish_prompt(&acp_state, &acp_sid_recovered, "recovered");
        wait_for_settled(&hub, &push_sig, &ws, sid1, "t1").await;

        // Scenario B: Session 2 stays degraded across both attempts -> completes turn, keeps
        // Flock capability row untouched, retires warm agent after Turn 1, and Turn 2 launches fresh.
        {
            let mut q = acp_state.observed_queue.lock().expect("observed");
            q.push_back(degraded_obs.clone());
            q.push_back(degraded_obs.clone());
            q.push_back(degraded_obs.clone());
        }
        let sid2 = "s-degraded-quarantine";
        let mut meta2 = meta1.clone();
        meta2.insert("id".to_string(), json!(sid2));
        meta2.insert("latestUserMsgId".to_string(), json!("t2"));
        hub.create_loro_session_meta(&ws, sid2, &meta2).unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid2,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t2".to_string(),
                user_id: "u-owner".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "turn 2".to_string(),
                items: None,
                input_config: json!({
                    "prompt": "turn 2",
                    "agentConfigId": "cfg-degraded",
                    "cliType": "custom",
                    "agentType": "custom",
                    "modelId": "model-ok",
                }),
                timestamp: "2026-01-01T00:00:01.000Z".to_string(),
            },
        )
        .unwrap();
        runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

        let (acp_sid_q1, _) = wait_for_prompt_count(&acp_state, 2).await;
        finish_prompt(&acp_state, &acp_sid_q1, "degraded-ok");
        wait_for_settled(&hub, &push_sig, &ws, sid2, "t2").await;

        let kept = hub
            .flock_get_value(&ws, &mf_room, &["acpCapability", "cfg-degraded"])
            .unwrap()
            .expect("capability row kept");
        assert_eq!(kept["models"], initial_cap["models"]);

        // Wait until the quarantined warm agent is retired by SettlingCompleted -> RetireAgent.
        let mut terminated_rx = acp_state.terminated_notify.subscribe();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if acp_state.terminated.lock().unwrap().contains(&acp_sid_q1) {
                    return;
                }
                if terminated_rx.changed().await.is_err() {
                    panic!("terminated signal dropped");
                }
            }
        })
        .await
        .expect("quarantined warm agent must be retired after turn");

        let launches_before_t3 = acp_state.launches.lock().unwrap().len();
        hub.mutate_loro_session_doc(
            &ws,
            sid2,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t3".to_string(),
                user_id: "u-owner".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "turn 3".to_string(),
                items: None,
                input_config: json!({
                    "prompt": "turn 3",
                    "agentConfigId": "cfg-degraded",
                    "cliType": "custom",
                    "agentType": "custom",
                    "modelId": "model-ok",
                }),
                timestamp: "2026-01-01T00:00:02.000Z".to_string(),
            },
        )
        .unwrap();
        let mut meta2_t3 = meta2.clone();
        meta2_t3.insert("latestUserMsgId".to_string(), json!("t3"));
        hub.create_loro_session_meta(&ws, sid2, &meta2_t3).unwrap();
        runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

        let (acp_sid_t3, _) = wait_for_prompt_count(&acp_state, 3).await;
        assert_ne!(
            acp_sid_t3, acp_sid_q1,
            "next turn must not reuse quarantined agent"
        );
        assert!(acp_state.launches.lock().unwrap().len() > launches_before_t3);
        finish_prompt(&acp_state, &acp_sid_t3, "fresh-ok");
        wait_for_settled(&hub, &push_sig, &ws, sid2, "t3").await;

        // Scenario C: Degraded startup with active native background work stays alive through
        // `Running` -> `Background` (emitting late chunks) and retires once `Idle` arrives.
        acp_state
            .advertises_session_activity
            .store(true, Ordering::SeqCst);
        {
            let mut q = acp_state.observed_queue.lock().expect("observed");
            q.push_back(degraded_obs.clone());
            q.push_back(degraded_obs);
        }
        let sid3 = "s-degraded-native-work";
        let mut meta3 = meta1.clone();
        meta3.insert("id".to_string(), json!(sid3));
        meta3.insert("latestUserMsgId".to_string(), json!("t4"));
        hub.create_loro_session_meta(&ws, sid3, &meta3).unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid3,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t4".to_string(),
                user_id: "u-owner".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "start background work".to_string(),
                items: None,
                input_config: json!({
                    "prompt": "start background work",
                    "agentConfigId": "cfg-degraded",
                    "cliType": "custom",
                    "agentType": "custom",
                    "modelId": "model-ok",
                }),
                timestamp: "2026-01-01T00:00:03.000Z".to_string(),
            },
        )
        .unwrap();
        runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

        let (acp_sid_bg, _) = wait_for_prompt_count(&acp_state, 4).await;
        let bg_sink = acp_state
            .sinks_by_id
            .lock()
            .expect("sinks")
            .get(&acp_sid_bg)
            .cloned()
            .expect("bg sink");
        bg_sink.on_acp_event(AcpInboundEvent::SessionActivity {
            activity: lody_ports::AcpNativeActivity::Running,
        });
        bg_sink.on_acp_event(AcpInboundEvent::MessageChunk {
            text: "subagent started".to_string(),
        });
        bg_sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });

        // Wait until turn t4 is marked handled while native activity is Running.
        tokio::time::timeout(Duration::from_secs(3), async {
            let mut rx = push_sig.subscribe();
            loop {
                if let Ok(Some(meta)) = hub.read_session_meta_entry(&ws, sid3)
                    && meta.last_handled_user_msg_id.as_deref() == Some("t4")
                {
                    return;
                }
                if rx.changed().await.is_err() {
                    panic!("push_sig dropped");
                }
            }
        })
        .await
        .expect("turn t4 handled while native work running");

        let wait_history_contains = |needle: &str| {
            let hub = &hub;
            let push_sig = &push_sig;
            let ws = &ws;
            let needle = needle.to_string();
            async move {
                tokio::time::timeout(Duration::from_secs(3), async {
                    let mut rx = push_sig.subscribe();
                    loop {
                        let entries = hub
                            .read_loro_session_history_entries(ws, sid3)
                            .unwrap_or_default();
                        if entries
                            .iter()
                            .any(|entry| entry.to_string().contains(&needle))
                        {
                            return;
                        }
                        if rx.changed().await.is_err() {
                            panic!("push_sig dropped while waiting for {needle}");
                        }
                    }
                })
                .await
                .unwrap_or_else(|_| panic!("timed out waiting for history containing {needle}"));
            }
        };

        // Late chunk during Running proves ensure_turn_settled_on_exit kept the agent alive.
        bg_sink.on_acp_event(AcpInboundEvent::MessageChunk {
            text: " late-running".to_string(),
        });
        wait_history_contains("late-running").await;
        assert!(
            !acp_state.terminated.lock().unwrap().contains(&acp_sid_bg),
            "degraded agent must not be terminated while native work is Running"
        );

        // Transition Running -> Background: agent must remain alive.
        bg_sink.on_acp_event(AcpInboundEvent::SessionActivity {
            activity: lody_ports::AcpNativeActivity::Background,
        });
        bg_sink.on_acp_event(AcpInboundEvent::MessageChunk {
            text: " late-bg".to_string(),
        });
        wait_history_contains("late-bg").await;
        assert!(
            !acp_state.terminated.lock().unwrap().contains(&acp_sid_bg),
            "degraded agent must not be terminated while native work is Background"
        );

        // Transition Background -> Idle: idle pump retires agent cleanly without deadlocking.
        bg_sink.on_acp_event(AcpInboundEvent::SessionActivity {
            activity: lody_ports::AcpNativeActivity::Idle,
        });
        let mut terminated_rx = acp_state.terminated_notify.subscribe();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if acp_state.terminated.lock().unwrap().contains(&acp_sid_bg) {
                    return;
                }
                if terminated_rx.changed().await.is_err() {
                    panic!("terminated signal dropped");
                }
            }
        })
        .await
        .expect("degraded agent must retire once native work reports Idle");
        wait_for_settled(&hub, &push_sig, &ws, sid3, "t4").await;
        let _ = runtime.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn live_acp_capabilities_writeback_on_session_start_populates_acknowledged_steer_false() {
        let temp = tempfile::tempdir().unwrap();
        let mid = MachineId("m-live-caps".to_string());
        let ws = WorkspaceId("ws-live-caps".to_string());
        let (runtime, hub, acp_state, push_sig) = build_wave_b_runtime(temp.path(), &mid, false);

        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        };
        flock_put_at(
            &hub,
            &ws,
            &mf_room,
            &[(
                &["agentConfig", "cfg-queue-unprobed"],
                json!({
                    "id": "cfg-queue-unprobed",
                    "machineId": mid.0,
                    "name": "Queue Unprobed Custom",
                    "cliType": "custom",
                    "agentType": "custom",
                    "customAcp": { "command": "/opt/lody-test/queue-acp", "args": [] },
                }),
            )],
            1_000,
        );
        assert_eq!(
            hub.flock_get_value(&ws, &mf_room, &["acpCapability", "cfg-queue-unprobed"])
                .unwrap(),
            None
        );

        let sid = "s-live-caps-1";
        let meta_fields = BTreeMap::from([
            ("id".to_string(), json!(sid)),
            ("machineId".to_string(), json!(mid.0)),
            ("userId".to_string(), json!("u-owner")),
            ("agentConfigId".to_string(), json!("cfg-queue-unprobed")),
            ("cliType".to_string(), json!("custom")),
            ("agentType".to_string(), json!("custom")),
            ("isArchived".to_string(), json!(false)),
            ("historyBackend".to_string(), json!("loro")),
            ("latestUserMsgId".to_string(), json!("t1")),
        ]);
        hub.create_loro_session_meta(&ws, sid, &meta_fields)
            .unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t1".to_string(),
                user_id: "u-owner".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "hold first turn".to_string(),
                items: None,
                input_config: json!({
                    "prompt": "hold first turn",
                    "agentConfigId": "cfg-queue-unprobed",
                    "cliType": "custom",
                    "agentType": "custom",
                }),
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
            },
        )
        .unwrap();
        runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

        let (acp_sid_1, _) = wait_for_prompt_count(&acp_state, 1).await;
        // While Turn 1 is still active, Machine Flock must already contain live acpCapabilities
        // with explicit `acknowledgedSteer: false` so queue interrupt_and_queue unlocks.
        let cached = hub
            .flock_get_value(&ws, &mf_room, &["acpCapability", "cfg-queue-unprobed"])
            .unwrap()
            .expect("live acpCapabilities must be written back on session startup");
        assert_eq!(cached["acknowledgedSteer"], json!(false));
        assert_eq!(cached["cacheVersion"], json!(14));
        assert_eq!(cached["provenance"], json!("runtime"));
        assert_eq!(cached["sessionFork"], json!(true));
        assert_eq!(cached["sessionForkWorktree"], json!(true));
        assert_eq!(cached["sessionTitle"], json!(true));
        assert_eq!(cached["goalActions"], json!(["approve", "reject"]));
        assert_eq!(cached["modes"][0]["id"], json!("default"));
        assert_eq!(cached["models"][0]["modelId"], json!("model-x"));
        let first_fetched_at = cached["fetchedAt"].as_u64().expect("fetchedAt > 0");
        assert!(first_fetched_at > 0);
        assert_eq!(
            acp_state.probe_count.load(Ordering::SeqCst),
            0,
            "session startup must populate live capabilities from the opened session without spawning a duplicate probe process"
        );

        finish_prompt(&acp_state, &acp_sid_1, "done 1");
        wait_for_settled(&hub, &push_sig, &ws, sid, "t1").await;

        // Turn 2 on a fresh session reusing the same agent config must reuse the fresh v14 cache.
        let sid2 = "s-live-caps-2";
        let mut meta2 = meta_fields.clone();
        meta2.insert("id".to_string(), json!(sid2));
        meta2.insert("latestUserMsgId".to_string(), json!("t2"));
        hub.create_loro_session_meta(&ws, sid2, &meta2).unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid2,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t2".to_string(),
                user_id: "u-owner".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "second session".to_string(),
                items: None,
                input_config: json!({
                    "prompt": "second session",
                    "agentConfigId": "cfg-queue-unprobed",
                    "cliType": "custom",
                    "agentType": "custom",
                }),
                timestamp: "2026-01-01T00:00:01.000Z".to_string(),
            },
        )
        .unwrap();
        runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
        let (acp_sid_2, _) = wait_for_prompt_count(&acp_state, 2).await;
        assert_eq!(
            acp_state.probe_count.load(Ordering::SeqCst),
            0,
            "subsequent starts must never spawn a duplicate probe process"
        );
        let cached_after = hub
            .flock_get_value(&ws, &mf_room, &["acpCapability", "cfg-queue-unprobed"])
            .unwrap()
            .expect("v14 capability entry remains intact");
        assert_eq!(
            cached_after["fetchedAt"].as_u64(),
            Some(first_fetched_at),
            "fresh v14 acpCapability cache must not be overwritten on subsequent starts"
        );
        finish_prompt(&acp_state, &acp_sid_2, "done 2");
        wait_for_settled(&hub, &push_sig, &ws, sid2, "t2").await;
        runtime.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn role_and_custom_prompt_freeze_across_edits_and_support_mcp_agent_role_id() {
        let temp = tempfile::tempdir().unwrap();
        let mid = MachineId("m-role-custom".to_string());
        let ws = WorkspaceId("ws-role-custom".to_string());
        let (runtime, hub, acp_state, push_sig) = build_wave_b_runtime(temp.path(), &mid, true);
        let caller = VerifiedPrincipal::LocalHost {
            caller_pid: Some(1),
            account_id: Some(UserId("u-owner".to_string())),
        };

        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        };
        let wf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:wf:workspace", ws.0),
        };
        flock_put_at(
            &hub,
            &ws,
            &mf_room,
            &[
                (
                    &["agentConfig", "cfg-custom-a"],
                    json!({
                        "id": "cfg-custom-a",
                        "machineId": mid.0,
                        "name": "Custom Provider A",
                        "cliType": "custom",
                        "agentType": "custom",
                        "prompt": "Provider A system v1",
                        "customAcp": { "command": "/opt/lody-test/custom-a", "args": [] },
                    }),
                ),
                (
                    &["agentConfig", "cfg-custom-b"],
                    json!({
                        "id": "cfg-custom-b",
                        "machineId": mid.0,
                        "name": "Custom Provider B",
                        "cliType": "custom",
                        "agentType": "custom",
                        "prompt": "Alternate provider B prompt",
                        "customAcp": { "command": "/opt/lody-test/custom-b", "args": [] },
                    }),
                ),
            ],
            1_000,
        );
        flock_put_at(
            &hub,
            &ws,
            &wf_room,
            &[
                (
                    &["machine", &mid.0],
                    json!({ "id": mid.0, "name": "Local Mac", "ownerUserId": "u-owner" }),
                ),
                (
                    &["machine", "m-other"],
                    json!({ "id": "m-other", "name": "Remote Box", "ownerUserId": "u-owner" }),
                ),
                (
                    &["agentRole", "role-reviewer"],
                    json!({
                        "id": "role-reviewer",
                        "name": "Reviewer",
                        "emoji": "🔍",
                        "visibility": "workspace",
                        "ownerUserId": "u-owner",
                        "machineId": mid.0,
                        "agentConfigId": "cfg-custom-a",
                        "runConfig": { "modeId": "review", "modelId": "role-model-v1" },
                        "promptPrefix": "Initial frozen role instruction",
                        "revision": 1,
                    }),
                ),
                (
                    &["agentRole", "role-multi"],
                    json!({
                        "id": "role-multi",
                        "name": "Multi Target",
                        "visibility": "workspace",
                        "ownerUserId": "u-owner",
                        "machineId": mid.0,
                        "agentConfigId": "cfg-custom-a",
                        "runConfig": {},
                        "additionalTargets": [{
                            "machineId": "m-other",
                            "agentConfigId": "cfg-custom-other",
                            "runConfig": {},
                        }],
                        "revision": 1,
                    }),
                ),
            ],
            1_000,
        );

        // 1. Direct Loro session with inputBlocks + composed Role+customPrompt in inputConfig.prompt.
        let sid_role = "s-role-frozen";
        hub.create_loro_session_meta(
            &ws,
            sid_role,
            &BTreeMap::from([
                ("id".to_string(), json!(sid_role)),
                ("machineId".to_string(), json!(mid.0)),
                ("userId".to_string(), json!("u-owner")),
                ("agentConfigId".to_string(), json!("cfg-custom-a")),
                ("cliType".to_string(), json!("custom")),
                ("agentType".to_string(), json!("custom")),
                ("agentRoleId".to_string(), json!("role-reviewer")),
                ("agentRoleRevision".to_string(), json!(1)),
                (
                    "agentRoleSnapshot".to_string(),
                    json!({ "id": "role-reviewer", "revision": 1, "name": "Reviewer", "emoji": "🔍" }),
                ),
                ("isArchived".to_string(), json!(false)),
                ("historyBackend".to_string(), json!("loro")),
                ("latestUserMsgId".to_string(), json!("t-role-1")),
            ]),
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid_role,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t-role-1".to_string(),
                user_id: "u-owner".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "Audit diff carefully".to_string(),
                items: None,
                input_config: json!({
                    "prompt": "Provider A system v1\n\nInitial frozen role instruction\n\nAudit diff carefully",
                    "inputBlocks": [{ "type": "text", "text": "Audit diff carefully" }],
                    "agentConfigId": "cfg-custom-a",
                    "cliType": "custom",
                    "agentType": "custom",
                    "agentRoleId": "role-reviewer",
                    "agentRoleRevision": 1,
                    "agentRoleSnapshot": { "id": "role-reviewer", "revision": 1, "name": "Reviewer", "emoji": "🔍" },
                }),
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
            },
        )
        .unwrap();
        runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

        let (acp_sid_role, sent_role_prompt) = wait_for_prompt_count(&acp_state, 1).await;
        assert_eq!(
            sent_role_prompt,
            "Provider A system v1\n\nInitial frozen role instruction\n\nAudit diff carefully"
        );
        let inv_before = runtime
            .active_invocation_context(&caller, &ws, &SessionId(sid_role.to_string()))
            .unwrap()
            .expect("active invocation during role turn");
        assert_eq!(
            inv_before.input_config["agentRoleId"],
            json!("role-reviewer")
        );
        assert_eq!(inv_before.input_config["agentRoleRevision"], json!(1));
        assert_eq!(
            inv_before.input_config["agentRoleSnapshot"]["name"],
            json!("Reviewer")
        );
        assert_eq!(
            inv_before.input_config["prompt"],
            json!(
                "Provider A system v1\n\nInitial frozen role instruction\n\nAudit diff carefully"
            )
        );

        // Mutate both the Role promptPrefix and customProvider prompt while active session runs.
        flock_put_at(
            &hub,
            &ws,
            &wf_room,
            &[(
                &["agentRole", "role-reviewer"],
                json!({
                    "id": "role-reviewer",
                    "name": "Reviewer",
                    "emoji": "🔍",
                    "visibility": "workspace",
                    "ownerUserId": "u-owner",
                    "machineId": mid.0,
                    "agentConfigId": "cfg-custom-a",
                    "runConfig": { "modeId": "review", "modelId": "role-model-v1" },
                    "promptPrefix": "EDITED role instruction",
                    "revision": 2,
                }),
            )],
            2_000,
        );
        flock_put_at(
            &hub,
            &ws,
            &mf_room,
            &[(
                &["agentConfig", "cfg-custom-a"],
                json!({
                    "id": "cfg-custom-a",
                    "machineId": mid.0,
                    "name": "Custom Provider A",
                    "cliType": "custom",
                    "agentType": "custom",
                    "prompt": "Provider A system EDITED v2",
                    "customAcp": { "command": "/opt/lody-test/custom-a", "args": [] },
                }),
            )],
            2_000,
        );

        let inv_after_edit = runtime
            .active_invocation_context(&caller, &ws, &SessionId(sid_role.to_string()))
            .unwrap()
            .expect("frozen invocation remains intact across role edit");
        assert_eq!(inv_after_edit.input_config["agentRoleRevision"], json!(1));
        assert_eq!(
            inv_after_edit.input_config["prompt"],
            json!(
                "Provider A system v1\n\nInitial frozen role instruction\n\nAudit diff carefully"
            )
        );

        // Keep the caller active through all creates. An idle parent can be reclaimed.
        // 2. MCP lody_session_create: multi-machine Role requires agentRoleMachineId.
        let multi_err = runtime
            .execute_async(
                &caller,
                AppCommand::McpSessionCreate {
                    req: McpCreateRequest {
                        workspace_id: ws.clone(),
                        invoking_session_id: SessionId(sid_role.to_string()),
                        operation_id: Some("op-role-multi".to_string()),
                        prompt: Some("Need machine disambiguation".to_string()),
                        resume: None,
                        standalone: None,
                        parent_conversation_id: None,
                        use_current_session_as_parent: None,
                        work_context: None,
                        agent_config_id: None,
                        agent_role_id: Some("role-multi".to_string()),
                        agent_role_machine_id: None,
                        title: None,
                        machine_id: None,
                        delivery_mode: None,
                        mode_id: None,
                        model_id: None,
                        config_option_values: None,
                        mcp_server_ids: None,
                        deadline_seconds: None,
                        attachments: None,
                        items: None,
                        defaults: None,
                        wait: None,
                        session_id: None,
                        adapter_id: None,
                        source_turn_id: None,
                    },
                },
            )
            .await
            .unwrap();
        match multi_err {
            AppResponse::McpOrchestration(McpOrchestrationOutcome::Error { error }) => {
                assert_eq!(error.code, "AGENT_ROLE_MACHINE_REQUIRED");
            }
            other => panic!("expected AGENT_ROLE_MACHINE_REQUIRED, got {other:?}"),
        }

        // 3. MCP lody_session_create with agentRoleId strips manual overrides, freezes v2 role,
        //    and composes edited customPrompt + rolePromptPrefix + authored prompt.
        let role_create_resp = runtime
            .execute_async(
                &caller,
                AppCommand::McpSessionCreate {
                    req: McpCreateRequest {
                        workspace_id: ws.clone(),
                        invoking_session_id: SessionId(sid_role.to_string()),
                        operation_id: Some("op-role-create-1".to_string()),
                        prompt: Some("Check PR".to_string()),
                        resume: None,
                        standalone: None,
                        parent_conversation_id: None,
                        use_current_session_as_parent: None,
                        work_context: None,
                        agent_config_id: Some("cfg-custom-b".to_string()),
                        agent_role_id: Some("role-reviewer".to_string()),
                        agent_role_machine_id: None,
                        title: None,
                        machine_id: Some("m-other".to_string()),
                        delivery_mode: None,
                        mode_id: Some("manual-mode".to_string()),
                        model_id: Some("manual-model".to_string()),
                        config_option_values: None,
                        mcp_server_ids: None,
                        deadline_seconds: None,
                        attachments: None,
                        items: None,
                        defaults: None,
                        wait: None,
                        session_id: None,
                        adapter_id: None,
                        source_turn_id: None,
                    },
                },
            )
            .await
            .unwrap();
        let role_child_sid = match role_create_resp {
            AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload }) => {
                payload["items"][0]["target"]["sessionId"]
                    .as_str()
                    .or_else(|| {
                        payload["completion"]["value"]["items"][0]["target"]["sessionId"].as_str()
                    })
                    .unwrap_or_else(|| panic!("expected child sessionId in {payload}"))
                    .to_string()
            }
            other => panic!("expected created role session json, got {other:?}"),
        };
        let (acp_sid_role_child, sent_child_prompt) = wait_for_prompt_count(&acp_state, 2).await;
        assert_eq!(
            sent_child_prompt,
            "[Lody] This message was sent by another agent, not by a human.\nSource Session: s-role-frozen, Agent\n\nProvider A system EDITED v2\n\nEDITED role instruction\n\nCheck PR"
        );
        let child_meta = hub
            .read_session_meta_fields_map(&ws, &role_child_sid)
            .unwrap()
            .expect("child meta fields");
        assert_eq!(
            child_meta.get("agentConfigId"),
            Some(&json!("cfg-custom-a"))
        );
        assert_eq!(child_meta.get("agentRoleId"), Some(&json!("role-reviewer")));
        assert_eq!(child_meta.get("agentRoleRevision"), Some(&json!(2)));
        assert_eq!(child_meta.get("modeId"), Some(&json!("review")));
        assert_eq!(child_meta.get("modelId"), Some(&json!("role-model-v1")));
        finish_prompt(&acp_state, &acp_sid_role_child, "child done");
        wait_for_settled(
            &hub,
            &push_sig,
            &ws,
            &role_child_sid,
            child_meta["latestUserMsgId"].as_str().unwrap(),
        )
        .await;

        // 4. Separate sessions on cfg-custom-b keep alternateCustomPrompt isolated.
        let b_resp = runtime
            .execute_async(
                &caller,
                AppCommand::McpSessionCreate {
                    req: McpCreateRequest {
                        workspace_id: ws.clone(),
                        invoking_session_id: SessionId(sid_role.to_string()),
                        operation_id: Some("op-provider-b-1".to_string()),
                        prompt: Some("Task B".to_string()),
                        resume: None,
                        standalone: Some(true),
                        parent_conversation_id: None,
                        use_current_session_as_parent: None,
                        work_context: Some(json!({ "kind": "chat" })),
                        agent_config_id: Some("cfg-custom-b".to_string()),
                        agent_role_id: None,
                        agent_role_machine_id: None,
                        title: None,
                        machine_id: None,
                        delivery_mode: None,
                        mode_id: None,
                        model_id: None,
                        config_option_values: None,
                        mcp_server_ids: None,
                        deadline_seconds: None,
                        attachments: None,
                        items: None,
                        defaults: None,
                        wait: None,
                        session_id: None,
                        adapter_id: None,
                        source_turn_id: None,
                    },
                },
            )
            .await
            .unwrap();
        let b_sid = match b_resp {
            AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload }) => {
                payload["items"][0]["target"]["sessionId"]
                    .as_str()
                    .or_else(|| {
                        payload["completion"]["value"]["items"][0]["target"]["sessionId"].as_str()
                    })
                    .unwrap_or_else(|| panic!("expected provider B sessionId in {payload}"))
                    .to_string()
            }
            other => panic!("expected provider B session json, got {other:?}"),
        };
        let (acp_sid_b, sent_b_prompt) = wait_for_prompt_count(&acp_state, 3).await;
        assert_eq!(
            sent_b_prompt,
            "[Lody] This message was sent by another agent, not by a human.\nSource Session: s-role-frozen, Agent\n\nAlternate provider B prompt\n\nTask B"
        );
        finish_prompt(&acp_state, &acp_sid_b, "b done");
        let b_meta = hub
            .read_session_meta_fields_map(&ws, &b_sid)
            .unwrap()
            .unwrap();
        wait_for_settled(
            &hub,
            &push_sig,
            &ws,
            &b_sid,
            b_meta["latestUserMsgId"].as_str().unwrap(),
        )
        .await;

        finish_prompt(&acp_state, &acp_sid_role, "role turn done");
        wait_for_settled(&hub, &push_sig, &ws, sid_role, "t-role-1").await;
        runtime.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn mid_session_custom_provider_switch_reclaims_old_acp_and_injects_handover() {
        let temp = tempfile::tempdir().unwrap();
        let mid = MachineId("m-custom-switch".to_string());
        let ws = WorkspaceId("ws-custom-switch".to_string());
        let (runtime, hub, acp_state, push_sig) = build_wave_b_runtime(temp.path(), &mid, true);

        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        };
        flock_put_at(
            &hub,
            &ws,
            &mf_room,
            &[
                (
                    &["agentConfig", "cfg-custom-1"],
                    json!({
                        "id": "cfg-custom-1",
                        "machineId": mid.0,
                        "name": "Custom One",
                        "cliType": "custom",
                        "agentType": "custom",
                        "customAcp": { "command": "/opt/lody-test/acp-one", "args": [] },
                    }),
                ),
                (
                    &["agentConfig", "cfg-custom-2"],
                    json!({
                        "id": "cfg-custom-2",
                        "machineId": mid.0,
                        "name": "Custom Two",
                        "cliType": "custom",
                        "agentType": "custom",
                        "customAcp": { "command": "/opt/lody-test/acp-two", "args": [] },
                    }),
                ),
            ],
            1_000,
        );

        let sid = "s-custom-switch";
        hub.create_loro_session_meta(
            &ws,
            sid,
            &BTreeMap::from([
                ("id".to_string(), json!(sid)),
                ("machineId".to_string(), json!(mid.0)),
                ("userId".to_string(), json!("u-owner")),
                ("agentConfigId".to_string(), json!("cfg-custom-1")),
                ("cliType".to_string(), json!("custom")),
                ("agentType".to_string(), json!("custom")),
                ("isArchived".to_string(), json!(false)),
                ("historyBackend".to_string(), json!("loro")),
                ("latestUserMsgId".to_string(), json!("t1")),
            ]),
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t1".to_string(),
                user_id: "u-owner".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "Remember token ALPHA".to_string(),
                items: None,
                input_config: json!({
                    "prompt": "Remember token ALPHA",
                    "agentConfigId": "cfg-custom-1",
                    "cliType": "custom",
                    "agentType": "custom",
                }),
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
            },
        )
        .unwrap();
        runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

        let (acp_sid_1, _) = wait_for_prompt_count(&acp_state, 1).await;
        finish_prompt(&acp_state, &acp_sid_1, "Noted ALPHA.");
        wait_for_settled(&hub, &push_sig, &ws, sid, "t1").await;

        // Mid-session switch to cfg-custom-2.
        hub.mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t2".to_string(),
                user_id: "u-owner".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "What token did I share?".to_string(),
                items: None,
                input_config: json!({
                    "prompt": "What token did I share?",
                    "agentConfigId": "cfg-custom-2",
                    "cliType": "custom",
                    "agentType": "custom",
                }),
                timestamp: "2026-01-01T00:00:01.000Z".to_string(),
            },
        )
        .unwrap();
        hub.update_loro_session_meta_fields(
            &ws,
            sid,
            &BTreeMap::from([("latestUserMsgId".to_string(), json!("t2"))]),
        )
        .unwrap();
        runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

        let (acp_sid_2, switched_prompt) = wait_for_prompt_count(&acp_state, 2).await;
        assert_ne!(acp_sid_2, acp_sid_1);
        assert_eq!(
            acp_state.terminated.lock().unwrap().as_slice(),
            std::slice::from_ref(&acp_sid_1),
            "old custom ACP process must be terminated on mid-session switch"
        );
        {
            let launches = acp_state.launches.lock().unwrap();
            assert_eq!(launches.len(), 2);
            assert_eq!(launches[1].1, Path::new("/opt/lody-test/acp-two"));
            assert_eq!(
                launches[1].2, None,
                "switch must not resume prior ACP session"
            );
        }
        assert!(
            switched_prompt.contains("=== Previous Conversation Context ===")
                && switched_prompt.contains("Remember token ALPHA")
                && switched_prompt.contains("Noted ALPHA.")
                && switched_prompt.contains("What token did I share?"),
            "switched turn must prepend sanitized handover replay, got: {switched_prompt}"
        );
        finish_prompt(&acp_state, &acp_sid_2, "ALPHA");
        wait_for_settled(&hub, &push_sig, &ws, sid, "t2").await;

        let meta_after = hub.read_session_meta_entry(&ws, sid).unwrap().unwrap();
        assert_eq!(meta_after.agent_config_id.as_deref(), Some("cfg-custom-2"));
        let entries = hub.read_loro_session_history_entries(&ws, sid).unwrap();
        assert!(
            entries.iter().any(|e| {
                e.get("id").and_then(Value::as_str) == Some("agent-switched:t2")
                    && e.pointer("/items/0/name").and_then(Value::as_str) == Some("agent_switched")
            }),
            "agent switch must commit agent_switched notice, entries={entries:?}"
        );
        runtime.shutdown().await;
    }
}

/// `session/dispatch-turn` can beat the client's own write of the message. A reply written
/// before the message arrives is concurrent with it and can sort first on every device.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_turn_offered_before_its_message_arrives_replies_after_it() {
    let fx = super::session_fork::Fixture::new();
    let (offered, other) = ("sess-offered", "sess-other");
    for sid in [offered, other] {
        fx.seed_session_meta(sid, "loro", Vec::new());
    }
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: None,
    };
    let turn = serde_json::from_value(json!({
        "turnId": "u1", "prompt": "u1", "configOptionValues": {}, "status": "pending",
    }))
    .expect("turn");
    let disposition = fx
        .runtime
        .dispatch_session_turn(&caller, &fx.ws, &SessionId(offered.to_string()), turn)
        .expect("offer");
    assert_eq!(disposition, "accepted");
    // A whole turn of another Session runs meanwhile: long enough for the offered one.
    fx.sync_user_message(other, "u-other");
    fx.wait_roost_turn_handled(other, "u-other").await;
    let history = || {
        fx.hub
            .read_loro_session_history_entries(&fx.ws, offered)
            .expect("history")
    };
    assert!(history().is_empty(), "written too early: {:?}", history());

    fx.sync_user_message(offered, "u1");
    fx.wait_roost_turn_handled(offered, "u1").await;
    let roles: Vec<_> = history()
        .iter()
        .map(|entry| entry["role"].as_str().unwrap_or_default().to_string())
        .collect();
    assert_eq!(roles, ["user", "assistant"]);
}

/// Non-Roost clients write turns to `mq` and send `session/dispatch-turn`. With the default
/// 60s offered-message wait active, the daemon must promote `mq` immediately instead of
/// blocking on `history` before promotion can run (BUG-017).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_mq_backed_non_roost_offer_promotes_without_waiting_60s() {
    let fx = super::session_fork::Fixture::new();
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: None,
    };
    let enqueue_mq = |sid: &str, turn_id: &str| {
        fx.hub
            .mutate_loro_session_doc(
                &fx.ws,
                sid,
                false,
                &lody_ports::LoroSessionDocMutation::EnqueueMqMessage {
                    item: json!({
                        "userTurnId": turn_id,
                        "operationId": format!("queue:{turn_id}"),
                        "task": turn_id,
                        "timestamp": "2026-01-01T00:00:00.000Z",
                        "userId": "user-local",
                        "acpSessionConfig": { "prompt": turn_id },
                    }),
                },
            )
            .expect("enqueue mq message");
    };
    let make_turn = |turn_id: &str| {
        serde_json::from_value(json!({
            "turnId": turn_id, "prompt": turn_id, "configOptionValues": {}, "status": "pending",
        }))
        .expect("turn")
    };

    // Case A: `mq` is already present when `session/dispatch-turn` arrives.
    let mq_first = "sess-mq-first";
    fx.seed_session_meta(mq_first, "loro", Vec::new());
    enqueue_mq(mq_first, "u-mq-first");
    let disposition = fx
        .runtime
        .dispatch_session_turn(
            &caller,
            &fx.ws,
            &SessionId(mq_first.to_string()),
            make_turn("u-mq-first"),
        )
        .expect("offer mq-first");
    assert_eq!(disposition, "accepted");
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        fx.wait_roost_turn_handled(mq_first, "u-mq-first"),
    )
    .await
    .expect("mq-first turn must promote and finish without waiting 60s");
    let history_a = fx
        .hub
        .read_loro_session_history_entries(&fx.ws, mq_first)
        .expect("history_a");
    let roles_a: Vec<_> = history_a
        .iter()
        .map(|entry| entry["role"].as_str().unwrap_or_default().to_string())
        .collect();
    assert_eq!(roles_a, ["user", "assistant"]);
    assert_eq!(history_a[0]["id"], json!("u-mq-first"));
    assert!(
        fx.hub
            .read_loro_session_mq_entries(&fx.ws, mq_first)
            .expect("mq_a")
            .is_empty()
    );

    // Case B: `session/dispatch-turn` arrives before `mq` syncs.
    let (rpc_first, other) = ("sess-rpc-first", "sess-mq-other");
    for sid in [rpc_first, other] {
        fx.seed_session_meta(sid, "loro", Vec::new());
    }
    let disposition = fx
        .runtime
        .dispatch_session_turn(
            &caller,
            &fx.ws,
            &SessionId(rpc_first.to_string()),
            make_turn("u-rpc-first"),
        )
        .expect("offer rpc-first");
    assert_eq!(disposition, "accepted");
    // A whole turn on another session runs meanwhile: still no early reply before `mq` arrives.
    fx.sync_user_message(other, "u-other");
    fx.wait_roost_turn_handled(other, "u-other").await;
    let early_history = fx
        .hub
        .read_loro_session_history_entries(&fx.ws, rpc_first)
        .expect("early history");
    assert!(
        early_history.is_empty(),
        "written too early: {early_history:?}"
    );

    enqueue_mq(rpc_first, "u-rpc-first");
    fx.notify_doc(rpc_first);
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        fx.wait_roost_turn_handled(rpc_first, "u-rpc-first"),
    )
    .await
    .expect("rpc-first turn must promote on mq sync without waiting 60s");
    let history_b = fx
        .hub
        .read_loro_session_history_entries(&fx.ws, rpc_first)
        .expect("history_b");
    let roles_b: Vec<_> = history_b
        .iter()
        .map(|entry| entry["role"].as_str().unwrap_or_default().to_string())
        .collect();
    assert_eq!(roles_b, ["user", "assistant"]);
    assert_eq!(history_b[0]["id"], json!("u-rpc-first"));
    assert!(
        fx.hub
            .read_loro_session_mq_entries(&fx.ws, rpc_first)
            .expect("mq_b")
            .is_empty()
    );

    fx.runtime.shutdown().await;
}

/// When a running turn is stopped with `pause_inbox: true`, `skip_auto_promote` is set for
/// the drain iteration that follows. An offered turn B whose `userTurnId` matches the first
/// unpaused `mq` item (skipping earlier paused drafts) must still promote and run promptly.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_mq_backed_offer_runs_after_stop_when_first_unpaused_mq_matches() {
    let fx = super::session_fork::Fixture::new();
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: None,
    };
    let sid = "sess-stop-match";
    fx.seed_session_meta(sid, "loro", Vec::new());

    fx.acp.hold_prompts.store(true, Ordering::SeqCst);
    fx.sync_user_message(sid, "u-t1");
    fx.wait_until("T is running", || {
        fx.acp
            .prompts
            .lock()
            .expect("prompts")
            .iter()
            .any(|(_, p)| p == "u-t1")
            && fx
                .runtime
                .session_live_status(&caller, &fx.ws, &SessionId(sid.to_string()), false)
                .is_ok_and(|s| s.state == "running")
    })
    .await;
    fx.acp.hold_prompts.store(false, Ordering::SeqCst);

    let enqueue = |turn_id: &str, paused: bool| {
        fx.hub
            .mutate_loro_session_doc(
                &fx.ws,
                sid,
                false,
                &lody_ports::LoroSessionDocMutation::EnqueueMqMessage {
                    item: json!({
                        "userTurnId": turn_id,
                        "operationId": format!("queue:{turn_id}"),
                        "task": turn_id,
                        "timestamp": "2026-01-01T00:00:00.000Z",
                        "userId": "user-local",
                        "paused": paused,
                        "acpSessionConfig": { "prompt": turn_id },
                    }),
                },
            )
            .expect("enqueue mq message");
    };
    enqueue("u-p1", true);
    enqueue("u-b1", false);

    let turn_b = serde_json::from_value(json!({
        "turnId": "u-b1", "prompt": "u-b1", "configOptionValues": {}, "status": "pending",
    }))
    .expect("turn");
    let disposition = fx
        .runtime
        .dispatch_session_turn(&caller, &fx.ws, &SessionId(sid.to_string()), turn_b)
        .expect("offer u-b1");
    assert_eq!(disposition, "accepted");

    let cancel = fx
        .runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: fx.ws.clone(),
                session_id: SessionId(sid.to_string()),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: Some("stop-match-1".to_string()),
                pause_inbox: true,
            },
        )
        .await
        .expect("stop T");
    assert_eq!(
        cancel,
        AppResponse::SessionCancelled {
            session_id: SessionId(sid.to_string()),
            applied: true,
        }
    );

    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        fx.wait_roost_turn_handled(sid, "u-b1"),
    )
    .await
    .expect("matching mq offer B must run promptly after stop");

    let history = fx
        .hub
        .read_loro_session_history_entries(&fx.ws, sid)
        .expect("history");
    let user_b_pos = history
        .iter()
        .position(|entry| entry["role"] == "user" && entry["id"] == "u-b1")
        .expect("user u-b1 in history");
    let assistant_b_pos = history
        .iter()
        .position(|entry| entry["role"] == "assistant" && entry["userTurnId"] == "u-b1")
        .expect("assistant for u-b1 in history");
    assert!(
        user_b_pos < assistant_b_pos,
        "user u-b1 must precede assistant u-b1: {history:?}"
    );
    let tail: Vec<_> = history[history.len() - 2..]
        .iter()
        .map(|entry| {
            (
                entry["role"].as_str().unwrap_or_default().to_string(),
                entry["id"].as_str().unwrap_or_default().to_string(),
            )
        })
        .collect();
    assert_eq!(
        tail,
        vec![
            ("user".to_string(), "u-b1".to_string()),
            ("assistant".to_string(), "assistant-u-b1".to_string()),
        ]
    );

    let mq_entries = fx
        .hub
        .read_loro_session_mq_entries(&fx.ws, sid)
        .expect("mq");
    assert!(
        !mq_entries.iter().any(|e| e["userTurnId"] == "u-b1"),
        "u-b1 must be removed from mq: {mq_entries:?}"
    );
    assert!(
        mq_entries
            .iter()
            .any(|e| e["userTurnId"] == "u-p1" && e["paused"] == true),
        "paused draft u-p1 must remain paused in mq: {mq_entries:?}"
    );
    {
        let prompts = fx.acp.prompts.lock().expect("prompts");
        assert!(
            prompts.iter().any(|(_, p)| p == "u-b1"),
            "prompt u-b1 must be sent: {prompts:?}"
        );
        assert!(
            !prompts.iter().any(|(_, p)| p == "u-p1"),
            "paused draft u-p1 must not be prompted: {prompts:?}"
        );
    }

    fx.runtime.shutdown().await;
}

/// When a running turn is stopped with `pause_inbox: true` and an unrelated unpaused draft A
/// sits ahead of offered turn B in `mq`, A must stay held in `mq` while B's offer waits.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unrelated_unpaused_mq_draft_stays_held_after_stop_while_later_offer_waits() {
    let fx = super::session_fork::Fixture::new();
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: None,
    };
    let (sid, other) = ("sess-stop-nomatch", "sess-stop-other");
    for s in [sid, other] {
        fx.seed_session_meta(s, "loro", Vec::new());
    }

    fx.acp.hold_prompts.store(true, Ordering::SeqCst);
    fx.sync_user_message(sid, "u-t2");
    fx.wait_until("T is running", || {
        fx.acp
            .prompts
            .lock()
            .expect("prompts")
            .iter()
            .any(|(_, p)| p == "u-t2")
            && fx
                .runtime
                .session_live_status(&caller, &fx.ws, &SessionId(sid.to_string()), false)
                .is_ok_and(|s| s.state == "running")
    })
    .await;
    fx.acp.hold_prompts.store(false, Ordering::SeqCst);

    let enqueue = |turn_id: &str| {
        fx.hub
            .mutate_loro_session_doc(
                &fx.ws,
                sid,
                false,
                &lody_ports::LoroSessionDocMutation::EnqueueMqMessage {
                    item: json!({
                        "userTurnId": turn_id,
                        "operationId": format!("queue:{turn_id}"),
                        "task": turn_id,
                        "timestamp": "2026-01-01T00:00:00.000Z",
                        "userId": "user-local",
                        "paused": false,
                        "acpSessionConfig": { "prompt": turn_id },
                    }),
                },
            )
            .expect("enqueue mq message");
    };
    enqueue("u-a2");
    enqueue("u-b2");

    let turn_b = serde_json::from_value(json!({
        "turnId": "u-b2", "prompt": "u-b2", "configOptionValues": {}, "status": "pending",
    }))
    .expect("turn");
    let disposition = fx
        .runtime
        .dispatch_session_turn(&caller, &fx.ws, &SessionId(sid.to_string()), turn_b)
        .expect("offer u-b2");
    assert_eq!(disposition, "accepted");

    let cancel = fx
        .runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: fx.ws.clone(),
                session_id: SessionId(sid.to_string()),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: Some("stop-nomatch-1".to_string()),
                pause_inbox: true,
            },
        )
        .await
        .expect("stop T");
    assert_eq!(
        cancel,
        AppResponse::SessionCancelled {
            session_id: SessionId(sid.to_string()),
            applied: true,
        }
    );

    fx.notify_doc(sid);
    fx.sync_user_message(other, "u-other-nomatch");
    fx.wait_roost_turn_handled(other, "u-other-nomatch").await;

    let mq_entries = fx
        .hub
        .read_loro_session_mq_entries(&fx.ws, sid)
        .expect("mq");
    assert!(
        mq_entries.iter().any(|e| e["userTurnId"] == "u-a2"),
        "unrelated draft u-a2 must stay in mq: {mq_entries:?}"
    );
    let history = fx
        .hub
        .read_loro_session_history_entries(&fx.ws, sid)
        .expect("history");
    assert!(
        !history.iter().any(|e| e["id"] == "u-a2"),
        "unrelated draft u-a2 must be absent from history: {history:?}"
    );
    {
        let prompts = fx.acp.prompts.lock().expect("prompts");
        assert!(
            !prompts.iter().any(|(_, p)| p == "u-a2"),
            "no prompt must be sent for unrelated draft u-a2: {prompts:?}"
        );
    }

    tokio::time::timeout(std::time::Duration::from_secs(5), fx.runtime.shutdown())
        .await
        .expect("shutdown while offer waits");
}
