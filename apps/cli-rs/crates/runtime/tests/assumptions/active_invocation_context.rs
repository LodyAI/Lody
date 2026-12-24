use super::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn active_invocation_context_enforces_encrypted_principal_and_cancel_boundaries() {
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let enc_ws = WorkspaceId("ws_enc_inv".to_owned());
    let plain_ws = WorkspaceId("ws_plain_inv".to_owned());
    let genesis = [0x44u8; 32];
    let genesis_hex = hex::encode(genesis);

    let mid = MachineId("m_rec".to_string());
    let mut enc_engine = ConfigurableEngine::new(vec![enc_ws.clone()]);
    enc_engine
        .genesis_hashes
        .insert(enc_ws.clone(), genesis_hex.clone());
    let enc_engine = Arc::new(enc_engine);
    let inbox = Arc::new(RecordingInbox::default());
    let trust = Arc::new(lody_runtime::InMemoryE2eeWorkspaceTrust::new());
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: PathBuf::from("."),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::clone(&enc_engine) as Arc<dyn EnginePort>,
            history,
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(StubArtifacts),
            acp: Arc::new(RecordingAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(80),
    )
    .with_permission_timeout(Duration::from_secs(5))
    .with_e2ee_trust(Arc::clone(&trust) as Arc<dyn lody_runtime::E2eeWorkspaceTrustPort>);

    runtime
        .execute_async(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: Some(UserId("owner-u".to_string())),
            },
            AppCommand::AttachWorkspace {
                workspace_id: enc_ws.clone(),
                security_mode: Some(WorkspaceSecurityMode::Encrypted {
                    genesis_hash: genesis_hex,
                }),
            },
        )
        .await
        .expect("attach enc");
    runtime
        .execute_async(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: Some(UserId("owner-u".to_string())),
            },
            AppCommand::AttachWorkspace {
                workspace_id: plain_ws.clone(),
                security_mode: Some(WorkspaceSecurityMode::Plaintext),
            },
        )
        .await
        .expect("attach plain");

    let enc_sid = SessionId("s-enc-inv".to_string());
    let local_owner = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("owner-u".to_string())),
    };
    // The sink is published at launch, before the prompt is sent: wait for both.
    let enc_prompt = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &local_owner,
            AppCommand::CreateSession {
                workspace_id: enc_ws.clone(),
                session_id: enc_sid.clone(),
                turn_id: TurnId("t-enc-1".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "claude".to_string(),
                custom_acp: None,
                mcp_server_ids: Vec::new(),
                prompt: "hold".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create enc session");
    let enc_sink = wait_for_acp_sink(&acp_state).await;
    enc_prompt.await;

    // Without verified E2EE workspace trust anchor, encrypted workspace exposes no active invocation.
    assert_eq!(
        runtime
            .active_invocation_context(&local_owner, &enc_ws, &enc_sid)
            .expect("query without trust"),
        None
    );
    assert_eq!(
        runtime
            .resolve_session_tool_invocation_context(&local_owner, &enc_ws, &enc_sid)
            .expect_err("untrusted encrypted session/call-tool must fail")
            .kind,
        lody_ports::PortErrorKind::Forbidden
    );

    // Wire verified E2EE workspace trust anchor matching genesis_hash.
    trust.set_workspace_trust(lody_runtime::E2eeWorkspaceTrustState {
        workspace_id: enc_ws.clone(),
        genesis,
        owner_membership_id: "mem-owner".to_string(),
        generation: "gen-1".to_string(),
        protocol_profile: loro_e2ee_core::ProtocolProfile::lody_v1(),
    });

    // ConnectedMember / anonymous LocalHost still cannot read encrypted invocation context.
    let connected = VerifiedPrincipal::ConnectedMember {
        profile_id: lody_ports::ProfileId::local_default(),
        user_id: UserId("remote-member".to_string()),
    };
    assert_eq!(
        runtime
            .active_invocation_context(&connected, &enc_ws, &enc_sid)
            .expect("query connected"),
        None
    );
    let anon_local = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: None,
    };
    assert_eq!(
        runtime
            .active_invocation_context(&anon_local, &enc_ws, &enc_sid)
            .expect("query anon local"),
        None
    );

    // Verified EncryptedMember / trusted LocalHost can read active encrypted invocation context;
    // local session/call-tool admits trusted matching LocalHost and rejects remote EncryptedMember.
    let enc_member = VerifiedPrincipal::EncryptedMember {
        profile_id: lody_ports::ProfileId::local_default(),
        account_id: UserId("owner-u".to_string()),
        execution_user_id: UserId("owner-u".to_string()),
        device_pubkey_hex: "00".repeat(32),
    };
    let enc_ctx = runtime
        .active_invocation_context(&enc_member, &enc_ws, &enc_sid)
        .expect("query verified member")
        .expect("active encrypted invocation");
    assert_eq!(enc_ctx.source_turn_id, "t-enc-1");
    assert_eq!(enc_ctx.requester_user_id, "owner-u");
    assert_eq!(
        runtime
            .resolve_session_tool_invocation_context(&local_owner, &enc_ws, &enc_sid)
            .expect("trusted LocalHost matches encrypted owner")
            .requester_user_id,
        UserId("owner-u".to_string())
    );
    assert_eq!(
        runtime
            .resolve_session_tool_invocation_context(&enc_member, &enc_ws, &enc_sid)
            .expect_err("remote EncryptedMember must not invoke local session/call-tool")
            .kind,
        lody_ports::PortErrorKind::Forbidden
    );
    assert_eq!(
        runtime
            .resolve_session_tool_invocation_context(
                &local_owner,
                &WorkspaceId("*".to_string()),
                &enc_sid
            )
            .expect_err("wildcard workspaceId must be rejected")
            .kind,
        lody_ports::PortErrorKind::InvalidInput
    );

    // Canceling immediately clears active invocation context.
    runtime
        .execute_async(
            &local_owner,
            AppCommand::CancelSession {
                workspace_id: enc_ws.clone(),
                session_id: enc_sid.clone(),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: None,
                pause_inbox: false,
            },
        )
        .await
        .expect("cancel enc session");
    enc_sink.on_acp_event(AcpInboundEvent::ProcessExited {
        exit_code: Some(0),
        prompt_was_in_flight: false,
    });
    assert_eq!(
        runtime
            .active_invocation_context(&enc_member, &enc_ws, &enc_sid)
            .expect("query after cancel"),
        None
    );
    assert_eq!(
        runtime
            .resolve_session_tool_invocation_context(&local_owner, &enc_ws, &enc_sid)
            .expect_err("cancelled encrypted session/call-tool must fail")
            .kind,
        lody_ports::PortErrorKind::Forbidden
    );

    // Ordinary plaintext workspace keeps normal read behavior without E2EE trust.
    let plain_sid = SessionId("s-plain-inv".to_string());
    let plain_prompt = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &local_owner,
            AppCommand::CreateSession {
                workspace_id: plain_ws.clone(),
                session_id: plain_sid.clone(),
                turn_id: TurnId("t-plain-1".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "claude".to_string(),
                custom_acp: None,
                mcp_server_ids: vec!["docs".to_string()],
                prompt: "hold".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create plain session");
    let plain_sink = wait_for_acp_sink(&acp_state).await;
    plain_prompt.await;
    let plain_ctx = runtime
        .active_invocation_context(&local_owner, &plain_ws, &plain_sid)
        .expect("query plain")
        .expect("active plain invocation");
    assert_eq!(plain_ctx.source_turn_id, "t-plain-1");
    assert_eq!(plain_ctx.requester_user_id, "owner-u");
    assert_eq!(plain_ctx.input_config["mcpServerIds"], json!(["docs"]));

    plain_sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    plain_sink.on_acp_event(AcpInboundEvent::ProcessExited {
        exit_code: Some(0),
        prompt_was_in_flight: false,
    });
    // Wait deterministically for idle signal before verifying exited agent returns None.
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if runtime
                .active_invocation_context(&local_owner, &plain_ws, &plain_sid)
                .expect("query exited plain")
                .is_none()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("plain exited invocation did not clear");

    runtime.shutdown().await;
}
