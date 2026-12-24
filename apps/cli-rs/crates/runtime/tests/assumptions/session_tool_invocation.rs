use super::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resolve_session_tool_invocation_context_enforces_account_parity_across_modes() {
    use lody_app::{ApplicationService, PortErrorKind, SessionToolAccountBinding};
    use lody_ports::{
        BackendNetworkPolicy, BackendPort, BackendProfile, ControlPlanePort, MachineAccessCheck,
        MachineAccessDecision, ProfileId, StreamsSyncToken, WellKnownDiscoveryDocument,
    };
    use parking_lot::Mutex;
    use std::sync::atomic::AtomicBool;

    struct ToggleAuthControlPlane {
        authenticated: Arc<AtomicBool>,
        login_user: Arc<Mutex<Option<String>>>,
    }

    impl ControlPlanePort for ToggleAuthControlPlane {
        fn verify_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }

        fn register_machine(
            &self,
            _workspace_id: &WorkspaceId,
            _machine_id: &MachineId,
        ) -> PortResult<()> {
            Ok(())
        }

        fn mint_streams_sync_token(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("streams"))
        }

        fn verify_session_history_read(
            &self,
            _workspace_id: &WorkspaceId,
            _machine_id: &MachineId,
            _session_id: &SessionId,
            _request_token: &str,
        ) -> PortResult<bool> {
            Ok(true)
        }

        fn has_authenticated_session(&self) -> Option<bool> {
            Some(self.authenticated.load(Ordering::SeqCst))
        }

        fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
            if !self.authenticated.load(Ordering::SeqCst) {
                return Ok(None);
            }
            Ok(self.login_user.lock().clone().map(UserId))
        }
    }

    struct StubBackend {
        profile: BackendProfile,
        cp: Arc<ToggleAuthControlPlane>,
    }

    impl BackendPort for StubBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }

        fn control_plane(&self) -> &dyn ControlPlanePort {
            self.cp.as_ref()
        }
    }

    let build_with_backend =
        |machine_id: &str, acp_state: Arc<LiveAcpState>, backend: Option<Arc<dyn BackendPort>>| {
            let mid = MachineId(machine_id.to_string());
            let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
            let hub = LoroEngineHub::in_memory(mid.clone());
            let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
            let runtime = DaemonRuntime::with_settling_timeout(
                DaemonDependencies {
                    machine_id: mid.clone(),
                    identity: Arc::new(StaticMachineIdentity(mid)),
                    default_cwd: PathBuf::from("."),
                    shell_command: ("/bin/sh".to_string(), vec![]),
                    agent_env_builder: Arc::new(|_| BTreeMap::new()),
                    terminal_env_builder: Arc::new(|_| BTreeMap::new()),
                    storage_lease_mode: StorageLeaseMode::OnlineHost,
                    storage_lease: None,
                    engine,
                    history: Arc::new(MemoryHistory::default()),
                    inbox: Arc::new(MemoryInbox::default()),
                    projects: Arc::new(LocalNoopProjects),
                    schedule_repo: Arc::new(UnavailableScheduleRepo),
                    schedule_ledger: Arc::new(UnavailableScheduleLedger),
                    automation_store: Arc::new(UnavailableAutomationStore),
                    automation_sandbox: Arc::new(UnavailableAutomationSandbox),
                    pr_poller_store: Arc::new(UnavailablePrPollerStore),
                    github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
                    diff_store: Arc::new(RecordingDiff::default()),
                    artifacts: Arc::new(LocalTestArtifacts(ManagedArtifactSource::Disabled)),
                    acp: Arc::new(LiveTestAcpLauncher { state: acp_state }),
                    pty: Arc::new(lody_ports::UnavailablePtyPort),
                    worktree: Arc::new(RecordingWorktree::default()),
                    backend,
                    clock: Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>,
                    ids: Arc::new(SequentialIdGenerator::default()),
                },
                Duration::from_millis(50),
            )
            .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
            (runtime, hub)
        };

    // 1. Connected composition checks both authenticated login presence and caller parity.
    let acp_conn = Arc::new(LiveAcpState::default());
    let authenticated = Arc::new(AtomicBool::new(true));
    let login_user = Arc::new(Mutex::new(Some("u-owner".to_string())));
    let backend: Arc<dyn BackendPort> = Arc::new(StubBackend {
        profile: BackendProfile {
            profile_id: ProfileId("connected-test".to_string()),
            server_origin: "https://api.example.test".to_string(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "test".to_string(),
                control_api_url: "https://api.example.test/api".to_string(),
                auth_issuer_url: "https://api.example.test".to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: lody_ports::CapabilitySet::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        },
        cp: Arc::new(ToggleAuthControlPlane {
            authenticated: Arc::clone(&authenticated),
            login_user: Arc::clone(&login_user),
        }),
    });
    let (conn_rt, _hub_conn) = build_with_backend("m-conn", Arc::clone(&acp_conn), Some(backend));
    let conn_ws = WorkspaceId("ws-conn".to_string());
    let conn_sid = SessionId("s-conn".to_string());
    let conn_tid = TurnId("t-conn".to_string());
    let owner = UserId("u-owner".to_string());
    let conn_prompt = acp_conn.prompt_notify.subscribe_next();
    conn_rt
        .execute_async(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: Some(owner.clone()),
            },
            AppCommand::CreateSession {
                workspace_id: conn_ws.clone(),
                session_id: conn_sid.clone(),
                turn_id: conn_tid,
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "claude".to_string(),
                custom_acp: None,
                mcp_server_ids: Vec::new(),
                prompt: "connected turn".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create connected session");
    conn_prompt.await;

    let localhost_owner = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(owner.clone()),
    };
    let agent_owner = VerifiedPrincipal::AgentSession {
        workspace_id: conn_ws.clone(),
        session_id: conn_sid.clone(),
        machine_id: MachineId("m-conn".to_string()),
        account_id: Some(owner.clone()),
    };
    assert_eq!(
        conn_rt
            .resolve_session_tool_invocation_context(&localhost_owner, &conn_ws, &conn_sid)
            .expect("connected LocalHost matching account must succeed")
            .requester_user_id,
        owner
    );
    assert_eq!(
        conn_rt
            .resolve_session_tool_invocation_context(&agent_owner, &conn_ws, &conn_sid)
            .expect("connected AgentSession matching account must succeed")
            .requester_user_id,
        owner
    );

    // Mismatched caller fails closed on both LocalHost and AgentSession.
    let mismatch_err = conn_rt
        .resolve_session_tool_invocation_context(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: Some(UserId("u-other".to_string())),
            },
            &conn_ws,
            &conn_sid,
        )
        .expect_err("connected LocalHost mismatch must fail");
    assert_eq!(mismatch_err.kind, PortErrorKind::Forbidden);
    let agent_mismatch_err = conn_rt
        .resolve_session_tool_invocation_context(
            &VerifiedPrincipal::AgentSession {
                workspace_id: conn_ws.clone(),
                session_id: conn_sid.clone(),
                machine_id: MachineId("m-conn".to_string()),
                account_id: Some(UserId("u-other".to_string())),
            },
            &conn_ws,
            &conn_sid,
        )
        .expect_err("connected AgentSession mismatch must fail");
    assert_eq!(agent_mismatch_err.kind, PortErrorKind::Forbidden);

    // Missing, blank, or local placeholder accounts must fail closed in connected mode.
    for bad_principal in [
        VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: None,
        },
        VerifiedPrincipal::AgentSession {
            workspace_id: conn_ws.clone(),
            session_id: conn_sid.clone(),
            machine_id: MachineId("m-conn".to_string()),
            account_id: None,
        },
        VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId("local-host".to_string())),
        },
        VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId("local:abc".to_string())),
        },
    ] {
        let err = conn_rt
            .resolve_session_tool_invocation_context(&bad_principal, &conn_ws, &conn_sid)
            .expect_err("unestablished/placeholder account must fail");
        assert_eq!(err.kind, PortErrorKind::Unauthorized);
    }

    // Remote principal stays rejected.
    let remote_err = conn_rt
        .resolve_session_tool_invocation_context(
            &VerifiedPrincipal::ConnectedMember {
                profile_id: ProfileId("connected-test".to_string()),
                user_id: owner.clone(),
            },
            &conn_ws,
            &conn_sid,
        )
        .expect_err("remote principal must remain forbidden");
    assert_eq!(remote_err.kind, PortErrorKind::Forbidden);

    // Unauthenticated connected backend rejects even matching owner account.
    authenticated.store(false, Ordering::SeqCst);
    assert_eq!(
        conn_rt
            .resolve_session_tool_account_binding(&conn_ws)
            .expect("unauthenticated binding"),
        SessionToolAccountBinding::Unauthenticated
    );
    let unauth_err = conn_rt
        .resolve_session_tool_invocation_context(&localhost_owner, &conn_ws, &conn_sid)
        .expect_err("unauthenticated backend must reject LocalHost");
    assert_eq!(unauth_err.kind, PortErrorKind::Unauthorized);
    let unauth_agent_err = conn_rt
        .resolve_session_tool_invocation_context(&agent_owner, &conn_ws, &conn_sid)
        .expect_err("unauthenticated backend must reject AgentSession");
    assert_eq!(unauth_agent_err.kind, PortErrorKind::Unauthorized);

    // Account switch A -> B: current login B replaces old owner A on connected host.
    authenticated.store(true, Ordering::SeqCst);
    let switched_uid = UserId("u-switched".to_string());
    *login_user.lock() = Some(switched_uid.0.clone());
    assert_eq!(
        conn_rt
            .resolve_session_tool_account_binding(&conn_ws)
            .expect("switched binding"),
        SessionToolAccountBinding::Authenticated(switched_uid.clone())
    );
    let switched_sid = SessionId("s-switched".to_string());
    let switched_prompt = acp_conn.prompt_notify.subscribe_next();
    conn_rt
        .execute_async(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: Some(switched_uid.clone()),
            },
            AppCommand::CreateSession {
                workspace_id: conn_ws.clone(),
                session_id: switched_sid.clone(),
                turn_id: TurnId("t-switched".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "claude".to_string(),
                custom_acp: None,
                mcp_server_ids: Vec::new(),
                prompt: "switched turn".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create switched session");
    switched_prompt.await;
    // Stale account A caller or turn under account A must fail under login B.
    let stale_caller_err = conn_rt
        .resolve_session_tool_invocation_context(&localhost_owner, &conn_ws, &switched_sid)
        .expect_err("stale owner caller A must fail under login B");
    assert_eq!(stale_caller_err.kind, PortErrorKind::Forbidden);
    let old_turn_err = conn_rt
        .resolve_session_tool_invocation_context(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: Some(switched_uid.clone()),
            },
            &conn_ws,
            &conn_sid,
        )
        .expect_err("login B must not invoke account A active turn");
    assert_eq!(old_turn_err.kind, PortErrorKind::Forbidden);
    assert_eq!(
        conn_rt
            .resolve_session_tool_invocation_context(
                &VerifiedPrincipal::LocalHost {
                    caller_pid: None,
                    account_id: Some(switched_uid.clone()),
                },
                &conn_ws,
                &switched_sid,
            )
            .expect("login B LocalHost on login B turn must succeed")
            .requester_user_id,
        switched_uid
    );
    assert_eq!(
        conn_rt
            .resolve_session_tool_invocation_context(
                &VerifiedPrincipal::AgentSession {
                    workspace_id: conn_ws.clone(),
                    session_id: switched_sid.clone(),
                    machine_id: MachineId("m-conn".to_string()),
                    account_id: Some(switched_uid.clone()),
                },
                &conn_ws,
                &switched_sid,
            )
            .expect("login B AgentSession on login B turn must succeed")
            .requester_user_id,
        switched_uid
    );

    // 2. Local-only composition rejects missing account and active-turn mismatch.
    let acp_local = Arc::new(LiveAcpState::default());
    let (local_rt, _hub_local) = build_with_backend("m-local", Arc::clone(&acp_local), None);
    let local_ws = WorkspaceId("local".to_string());
    let local_sid = SessionId("s-local".to_string());
    let local_owner = UserId("local:owner-1".to_string());
    let local_prompt = acp_local.prompt_notify.subscribe_next();
    local_rt
        .execute_async(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: Some(local_owner.clone()),
            },
            AppCommand::CreateSession {
                workspace_id: local_ws.clone(),
                session_id: local_sid.clone(),
                turn_id: TurnId("t-local".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "claude".to_string(),
                custom_acp: None,
                mcp_server_ids: Vec::new(),
                prompt: "local turn".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create local session");
    local_prompt.await;

    assert_eq!(
        local_rt
            .resolve_session_tool_invocation_context(
                &VerifiedPrincipal::AgentSession {
                    workspace_id: local_ws.clone(),
                    session_id: local_sid.clone(),
                    machine_id: MachineId("m-local".to_string()),
                    account_id: Some(local_owner.clone()),
                },
                &local_ws,
                &local_sid,
            )
            .expect("local AgentSession matching account must succeed")
            .requester_user_id,
        local_owner
    );
    let local_missing = local_rt
        .resolve_session_tool_invocation_context(
            &VerifiedPrincipal::AgentSession {
                workspace_id: local_ws.clone(),
                session_id: local_sid.clone(),
                machine_id: MachineId("m-local".to_string()),
                account_id: None,
            },
            &local_ws,
            &local_sid,
        )
        .expect_err("local AgentSession without account must fail");
    assert_eq!(local_missing.kind, PortErrorKind::Unauthorized);
    let local_mismatch = local_rt
        .resolve_session_tool_invocation_context(
            &VerifiedPrincipal::AgentSession {
                workspace_id: local_ws.clone(),
                session_id: local_sid.clone(),
                machine_id: MachineId("m-local".to_string()),
                account_id: Some(UserId("local-host".to_string())),
            },
            &local_ws,
            &local_sid,
        )
        .expect_err("local AgentSession account mismatch must fail");
    assert_eq!(local_mismatch.kind, PortErrorKind::Forbidden);
}
