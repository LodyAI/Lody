use lody_app::{
    AcpAuthenticateAction, AcpAuthenticateOutcome, AcpAuthenticateRequest,
    AcpAuthenticationProgress, AcpBinaryInstallOutcome, AcpBinaryProgress, AcpBinaryStatus,
    AppCommand, AppQuery, AppResponse, ApplicationService, BranchListPage,
    CodeCollabEncodedTextPayload, CodeCollabFileIndexSnapshot, CodeCollabListDirOk,
    CodeCollabOpenTextOk, CodeCollabRpcPort, CodeCollabRpcResult, CodeCollabSearchFilesOk,
    LocalProjectGitSummary, PortError, PortErrorKind, PortResult, SessionGoalDisposition,
    SessionGoalOutcome, SessionGoalRequest, SessionTitleGoalPort,
};
use lody_core::e2ee::rpc_secret::{
    RPC_SECRET_AGENT_CONFIG_MAX_SEALED_CHARS, RpcSecretEnvelopeV2, RpcSecretPublicKeyV2,
    RpcSecretRecipientV2, agent_config_exchange_context, e2ee_acp_interaction_input_context,
    e2ee_acp_interaction_response_context, encrypt_rpc_secret_v2_with_max_chars,
};
use lody_ports::{
    MachineDiskInfo, MachineId, MachineLifecycleCapability, MachineMonitorSampler,
    MachineMonitorSnapshot, MachineResourceInfo, MachineStatusSnapshot, ProfileId,
    ProjectLocalMemberProbe, SessionId, UserId, VerifiedPrincipal, WorkspaceId,
};
use lody_runtime::e2ee_gateway::{DaemonE2eeBusinessRpcExecutor, E2eeBusinessRpcExecutor};
use parking_lot::Mutex;
use serde_json::json;
use std::path::Path;
use std::sync::Arc;

#[derive(Default)]
struct RecordedCalls {
    code_collab: Option<(VerifiedPrincipal, String, String, String)>,
    cancel: Option<(VerifiedPrincipal, String, String, Option<String>)>,
    pi_config_id: Option<Option<String>>,
    goal: Option<SessionGoalRequest>,
    agent_config_ops: Vec<(WorkspaceId, serde_json::Value)>,
    installed_agent_types: Vec<String>,
    rate_limit_refreshes: Vec<(WorkspaceId, String)>,
    auth_submitted_inputs: Vec<(String, String)>,
    auth_waiter: Option<std::sync::mpsc::Sender<String>>,
}

struct RecordingTitleGoal {
    calls: Arc<Mutex<RecordedCalls>>,
}

impl SessionTitleGoalPort for RecordingTitleGoal {
    fn control_session_goal(&self, request: SessionGoalRequest) -> PortResult<SessionGoalOutcome> {
        let sid = request.session_id.0.clone();
        let action = request.action.clone();
        self.calls.lock().goal = Some(request);
        Ok(SessionGoalOutcome::with_disposition(
            sid,
            action,
            SessionGoalDisposition::Applied,
            None,
        ))
    }
}

struct FixedMonitor;

impl MachineMonitorSampler for FixedMonitor {
    fn sample(&self, _: &str) -> PortResult<MachineMonitorSnapshot> {
        Err(PortError::capability_unavailable("test monitor sample"))
    }

    fn sample_machine_status(
        &self,
        data_dir: Option<&Path>,
        include_disk: bool,
        launch_mode: &str,
    ) -> PortResult<MachineStatusSnapshot> {
        Ok(MachineStatusSnapshot {
            resources: Some(MachineResourceInfo {
                total_memory_gb: 16.0,
                used_memory_gb: 4.0,
                free_memory_gb: 12.0,
                total_cpus: 8,
                cpu_usage_percent: 12.5,
            }),
            disk: (include_disk && data_dir.is_some()).then_some(MachineDiskInfo {
                total_gb: 512.0,
                free_gb: 256.0,
                used_percent: 50.0,
            }),
            lifecycle: MachineLifecycleCapability {
                launch_mode: launch_mode.to_string(),
                can_remote_restart: true,
                can_remote_upgrade: true,
                reason: None,
            },
        })
    }
}

struct RecordingService {
    calls: Arc<Mutex<RecordedCalls>>,
}

impl ApplicationService for RecordingService {
    fn execute(&self, caller: &VerifiedPrincipal, command: AppCommand) -> PortResult<AppResponse> {
        match command {
            AppCommand::CancelSession {
                workspace_id,
                session_id,
                turn_id,
                ..
            } => {
                self.calls.lock().cancel = Some((
                    caller.clone(),
                    workspace_id.0,
                    session_id.0.clone(),
                    turn_id.map(|turn| turn.0),
                ));
                Ok(AppResponse::SessionCancelled {
                    session_id,
                    applied: true,
                })
            }
            _ => Err(PortError::new(
                PortErrorKind::InvalidInput,
                "unexpected test command",
            )),
        }
    }

    fn query(&self, _caller: &VerifiedPrincipal, query: AppQuery) -> PortResult<AppResponse> {
        match query {
            AppQuery::ProbeLocalProjectMember {
                local_project_id, ..
            } => {
                assert_eq!(local_project_id.0, "lp-42");
                Ok(AppResponse::ProjectLocalMemberProbe(
                    ProjectLocalMemberProbe {
                        is_git: true,
                        repo_full_name: Some("LodyAI/Lody".to_string()),
                        submodules: Vec::new(),
                    },
                ))
            }
            AppQuery::InspectProjectGitSummary {
                local_project_id, ..
            } => {
                if local_project_id.as_ref().map(|p| p.0.as_str()) == Some("proj-non-git") {
                    Ok(AppResponse::ProjectGitSummary(
                        LocalProjectGitSummary::non_git(),
                    ))
                } else {
                    Ok(AppResponse::ProjectGitSummary(LocalProjectGitSummary {
                        git: true,
                        current_branch: Some("feature-a".to_string()),
                        default_branch: Some("main".to_string()),
                        github_repo_full_name: None,
                        remote_repo: None,
                        unmatched_remote_host: None,
                    }))
                }
            }
            AppQuery::ListProjectBranches {
                local_project_id,
                branch_query,
                ..
            } => {
                if local_project_id.as_ref().map(|p| p.0.as_str()) == Some("proj-non-git") {
                    Ok(AppResponse::ProjectBranchesListed(BranchListPage {
                        git: false,
                        current_branch: None,
                        default_branch: None,
                        pinned_branches: Vec::new(),
                        branches: Vec::new(),
                        truncated: false,
                        next_cursor: None,
                        total_count: 0,
                    }))
                } else {
                    let all = vec![
                        "main".to_string(),
                        "feature-a".to_string(),
                        "feature-b".to_string(),
                        "release/1.0".to_string(),
                    ];
                    let filtered: Vec<String> = match branch_query.query.as_deref() {
                        Some(q) if !q.is_empty() => {
                            all.into_iter().filter(|b| b.contains(q)).collect()
                        }
                        _ => all,
                    };
                    let total = filtered.len();
                    let truncated = filtered.len() > branch_query.limit;
                    let page: Vec<String> = filtered.into_iter().take(branch_query.limit).collect();
                    Ok(AppResponse::ProjectBranchesListed(BranchListPage {
                        git: true,
                        current_branch: Some("feature-a".to_string()),
                        default_branch: Some("main".to_string()),
                        pinned_branches: vec!["feature-a".to_string(), "main".to_string()],
                        branches: page,
                        truncated,
                        next_cursor: None,
                        total_count: total,
                    }))
                }
            }
            _ => Err(PortError::capability_unavailable("test query")),
        }
    }

    fn list_machine_pi_extensions(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        config_id: Option<&str>,
    ) -> PortResult<serde_json::Value> {
        self.calls.lock().pi_config_id = Some(config_id.map(ToOwned::to_owned));
        Ok(json!({
            "success": true,
            "discovery": {
                "version": 1,
                "agentDir": "/tmp/pi",
                "extensions": [],
                "warnings": []
            }
        }))
    }

    fn verified_session_control(
        &self,
        caller: &VerifiedPrincipal,
        _ws: &WorkspaceId,
        method: &str,
        params: serde_json::Value,
    ) -> PortResult<serde_json::Value> {
        Ok(json!([caller == &encrypted_principal(), method, params]))
    }

    fn refresh_provider_rate_limits(
        &self,
        _caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        config_id: &str,
    ) -> PortResult<bool> {
        self.calls
            .lock()
            .rate_limit_refreshes
            .push((workspace_id.clone(), config_id.to_string()));
        Ok(true)
    }

    fn authenticate_acp(
        &self,
        _caller: &VerifiedPrincipal,
        request: &AcpAuthenticateRequest,
        on_progress: &(dyn Fn(AcpAuthenticationProgress) + Send + Sync),
    ) -> PortResult<AcpAuthenticateOutcome> {
        match &request.action {
            AcpAuthenticateAction::Start { .. } => {
                let (tx, rx) = std::sync::mpsc::channel();
                self.calls.lock().auth_waiter = Some(tx);
                for idx in 0..40 {
                    on_progress(AcpAuthenticationProgress {
                        request_id: request.request_id.clone(),
                        agent_type: "custom".to_string(),
                        status: "output".to_string(),
                        stream: Some("stdout".to_string()),
                        authorization_url: None,
                        user_code: None,
                        accepts_authorization_code: None,
                        auth_methods: None,
                        interaction_id: None,
                        message: None,
                        form: None,
                        expires_in_seconds: None,
                        runtime_name: None,
                        runtime_phase: None,
                        runtime_percent: None,
                        output: Some(format!("line-{idx}\n")),
                        error: None,
                    });
                }
                on_progress(AcpAuthenticationProgress {
                    request_id: request.request_id.clone(),
                    agent_type: "custom".to_string(),
                    status: "authorization".to_string(),
                    stream: None,
                    authorization_url: Some("https://auth.example.test/authorize".to_string()),
                    user_code: Some("ABCD-1234".to_string()),
                    accepts_authorization_code: None,
                    auth_methods: None,
                    interaction_id: None,
                    message: None,
                    form: None,
                    expires_in_seconds: Some(300),
                    runtime_name: None,
                    runtime_phase: None,
                    runtime_percent: None,
                    output: None,
                    error: None,
                });
                on_progress(AcpAuthenticationProgress {
                    request_id: request.request_id.clone(),
                    agent_type: "custom".to_string(),
                    status: "input-required".to_string(),
                    stream: None,
                    authorization_url: None,
                    user_code: None,
                    accepts_authorization_code: None,
                    auth_methods: None,
                    interaction_id: Some("prompt-1".to_string()),
                    message: Some("Enter token".to_string()),
                    form: None,
                    expires_in_seconds: None,
                    runtime_name: None,
                    runtime_phase: None,
                    runtime_percent: None,
                    output: None,
                    error: None,
                });
                let got = rx
                    .recv_timeout(std::time::Duration::from_secs(5))
                    .map_err(|_| PortError::new(PortErrorKind::Timeout, "auth input timeout"))?;
                let ok = got == "secret-token-xyz";
                Ok(AcpAuthenticateOutcome {
                    request_id: request.request_id.clone(),
                    agent_type: "custom".to_string(),
                    success: ok,
                    disposition: if ok { "authenticated" } else { "error" }.to_string(),
                    capabilities_refreshed: Some(ok),
                    auth_required: Some(!ok),
                    auth_methods: None,
                    error: if ok {
                        None
                    } else {
                        Some("bad token".to_string())
                    },
                })
            }
            AcpAuthenticateAction::SubmitInput {
                interaction_id,
                authentication_input,
                ..
            } => {
                let mut g = self.calls.lock();
                g.auth_submitted_inputs
                    .push((interaction_id.clone(), authentication_input.clone()));
                if let Some(tx) = g.auth_waiter.take() {
                    let _sent = tx.send(authentication_input.clone());
                }
                Ok(AcpAuthenticateOutcome {
                    request_id: request.request_id.clone(),
                    agent_type: "custom".to_string(),
                    success: true,
                    disposition: "input-accepted".to_string(),
                    capabilities_refreshed: None,
                    auth_required: None,
                    auth_methods: None,
                    error: None,
                })
            }
            AcpAuthenticateAction::Cancel { .. } => {
                let _ = self.calls.lock().auth_waiter.take();
                Ok(AcpAuthenticateOutcome {
                    request_id: request.request_id.clone(),
                    agent_type: "custom".to_string(),
                    success: true,
                    disposition: "cancelled".to_string(),
                    capabilities_refreshed: None,
                    auth_required: None,
                    auth_methods: None,
                    error: None,
                })
            }
            AcpAuthenticateAction::SubmitCode { .. } => Err(PortError::new(
                PortErrorKind::InvalidInput,
                "unexpected submit-code in test",
            )),
        }
    }

    fn machine_monitor_sampler(&self) -> Option<Arc<dyn MachineMonitorSampler>> {
        Some(Arc::new(FixedMonitor))
    }

    fn session_title_goal(&self) -> Option<Arc<dyn SessionTitleGoalPort>> {
        Some(Arc::new(RecordingTitleGoal {
            calls: Arc::clone(&self.calls),
        }))
    }

    fn acp_binary_status(
        &self,
        _caller: &VerifiedPrincipal,
        agent_type: &str,
    ) -> PortResult<AcpBinaryStatus> {
        Ok(AcpBinaryStatus {
            agent_type: agent_type.to_string(),
            status: "ready".to_string(),
            command: Some("/usr/local/bin/claude-acp".to_string()),
            install_path: Some("/usr/local/bin/claude-acp".to_string()),
            platform_arch: Some("darwin-arm64".to_string()),
            version: Some("1.2.3".to_string()),
            runtime_update: Some(lody_ports::AcpRuntimeUpdate {
                target_version: "1.3.0".to_string(),
                phase: "available".to_string(),
                percent: None,
            }),
            current: Some("1.2.3".to_string()),
            required: Some("1.2.3".to_string()),
            error: None,
        })
    }

    fn install_acp_binary(
        &self,
        _caller: &VerifiedPrincipal,
        agent_type: &str,
        _on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<AcpBinaryInstallOutcome> {
        self.calls
            .lock()
            .installed_agent_types
            .push(agent_type.to_string());
        Ok(AcpBinaryInstallOutcome {
            agent_type: agent_type.to_string(),
            success: true,
            command: Some("/usr/local/bin/claude-acp".to_string()),
            install_path: Some("/usr/local/bin/claude-acp".to_string()),
            version: Some("1.2.3".to_string()),
            error: None,
        })
    }

    fn control_machine_agent_config(
        &self,
        _caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        params: serde_json::Value,
    ) -> PortResult<serde_json::Value> {
        self.calls
            .lock()
            .agent_config_ops
            .push((workspace_id.clone(), params));
        Ok(json!({ "ok": true, "revision": 1, "configs": [] }))
    }
}

struct RecordingCodeCollab {
    calls: Arc<Mutex<RecordedCalls>>,
}

impl CodeCollabRpcPort for RecordingCodeCollab {
    fn get_file_index(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _owner_session_id_hint: Option<&str>,
        _root_id: Option<&str>,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabFileIndexSnapshot>> {
        Err(PortError::capability_unavailable("unused test method"))
    }

    fn list_dir(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _owner_session_id_hint: Option<&str>,
        _root_id: Option<&str>,
        _path: &str,
        _limit: Option<usize>,
        _cursor: Option<&str>,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabListDirOk>> {
        Err(PortError::capability_unavailable("unused test method"))
    }

    fn search_files(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _owner_session_id_hint: Option<&str>,
        _root_id: Option<&str>,
        _query: &str,
        _limit: Option<usize>,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabSearchFilesOk>> {
        Err(PortError::capability_unavailable("unused test method"))
    }

    fn open_text(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        _owner_session_id_hint: Option<&str>,
        _root_id: Option<&str>,
        path: &str,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabOpenTextOk>> {
        self.calls.lock().code_collab = Some((
            caller.clone(),
            workspace_id.0.clone(),
            session_id.0.clone(),
            path.to_string(),
        ));
        Ok(Ok(CodeCollabOpenTextOk {
            status: "ok".to_string(),
            path: path.to_string(),
            digest: format!("sha256:{}", "a".repeat(64)),
            text: CodeCollabEncodedTextPayload::Plain {
                text: "verified project file".to_string(),
                raw_bytes: 21,
            },
            format: None,
            readonly: Some(true),
        }))
    }
}

fn encrypted_principal() -> VerifiedPrincipal {
    VerifiedPrincipal::EncryptedMember {
        profile_id: ProfileId::local_default(),
        account_id: UserId("ledger-account".to_string()),
        execution_user_id: UserId("ledger-execution-user".to_string()),
        device_pubkey_hex: "ab".repeat(32),
    }
}

#[tokio::test]
async fn wired_executor_dispatches_code_collab_machine_status_and_session_cancel() {
    let calls = Arc::new(Mutex::new(RecordedCalls::default()));
    let service = Arc::new(RecordingService {
        calls: Arc::clone(&calls),
    });
    let rpc = Arc::new(RecordingCodeCollab {
        calls: Arc::clone(&calls),
    });
    let executor = DaemonE2eeBusinessRpcExecutor::new(
        service,
        Some(rpc),
        MachineId("machine-auth".to_string()),
        Some(Path::new("/tmp/lody-test-data").to_path_buf()),
    );
    let principal = encrypted_principal();
    let workspace = WorkspaceId("workspace-auth".to_string());

    let file = executor
        .execute(
            &principal,
            &workspace,
            "code-collab/open-text",
            &json!({
                "sessionId": "session-1",
                "rootId": "main",
                "path": "src/lib.rs"
            }),
        )
        .await
        .expect("Code Collab dispatch");
    assert_eq!(file["ok"], true);
    assert_eq!(file["result"]["text"]["text"], "verified project file");
    let (code_caller, code_workspace, code_session, code_path) = calls
        .lock()
        .code_collab
        .clone()
        .expect("Code Collab port called");
    assert_eq!(code_workspace, workspace.0);
    assert_eq!(code_session, "session-1");
    assert_eq!(code_path, "src/lib.rs");
    assert!(matches!(
        code_caller,
        VerifiedPrincipal::AgentSession {
            workspace_id,
            session_id,
            machine_id,
            account_id: Some(UserId(user_id)),
        } if workspace_id == workspace
            && session_id.0 == "session-1"
            && machine_id.0 == "machine-auth"
            && user_id == "ledger-execution-user"
    ));

    let status = executor
        .execute(
            &principal,
            &workspace,
            "machine/status",
            &json!({ "includeDisk": true }),
        )
        .await
        .expect("machine status dispatch");
    assert_eq!(status["type"], "machine/status_response");
    assert_eq!(status["machineId"], "machine-auth");
    assert_eq!(status["resources"]["totalMemoryGB"], 16.0);
    assert_eq!(status["disk"]["totalGB"], 512.0);
    assert_eq!(status["lifecycle"]["launchMode"], "daemon");

    let cancel = executor
        .execute(
            &principal,
            &workspace,
            "session/cancel",
            &json!({ "sessionId": "session-1", "turnId": "turn-2" }),
        )
        .await
        .expect("session cancel dispatch");
    assert_eq!(cancel["type"], "session/cancel_response");
    assert_eq!(cancel["success"], true);
    let (cancel_caller, cancel_workspace, cancel_session, cancel_turn) = calls
        .lock()
        .cancel
        .clone()
        .expect("ApplicationService cancellation called");
    assert_eq!(cancel_caller, principal);
    assert_eq!(cancel_workspace, workspace.0);
    assert_eq!(cancel_session, "session-1");
    assert_eq!(cancel_turn.as_deref(), Some("turn-2"));

    for method in ["session/terminate", "session/edit-and-resend"] {
        let params = json!({ "sessionId": "session-1" });
        let reply = executor
            .execute(&principal, &workspace, method, &params)
            .await
            .expect("session control dispatch");
        assert_eq!(reply, json!([true, method, params]));
    }

    let probe = executor
        .execute(
            &principal,
            &workspace,
            "project/probe-local-member",
            &json!({ "localProjectId": "lp-42" }),
        )
        .await
        .expect("probe local member dispatch");
    assert_eq!(probe["type"], "project/probe-local-member");
    assert_eq!(probe["isGit"], true);
    assert_eq!(probe["repoFullName"], "LodyAI/Lody");

    // Non-owner (`execute` defaults to Member access) must be denied for machine/pi-extensions.
    let denied_pi = executor
        .execute(
            &principal,
            &workspace,
            "machine/pi-extensions",
            &json!({ "configId": "cfg-pi" }),
        )
        .await
        .expect_err("non-owner machine/pi-extensions must be denied");
    assert_eq!(denied_pi.kind, PortErrorKind::Forbidden);
}

#[tokio::test]
async fn wired_executor_dispatches_a2_encrypted_methods_with_parity_and_sealed_agent_config() {
    let calls = Arc::new(Mutex::new(RecordedCalls::default()));
    let service = Arc::new(RecordingService {
        calls: Arc::clone(&calls),
    });
    let executor = DaemonE2eeBusinessRpcExecutor::new(
        service,
        None,
        MachineId("machine-auth".to_string()),
        Some(Path::new("/tmp/lody-test-data").to_path_buf()),
    );
    let principal = encrypted_principal();
    let workspace = WorkspaceId("workspace-auth".to_string());

    // 1. local-project/git-state returns all branches and explicit githubRepoFullName: null.
    let git_state = executor
        .execute(
            &principal,
            &workspace,
            "local-project/git-state",
            &json!({
                "localProjectId": "proj-1",
                "requestedByUserId": "ledger-account"
            }),
        )
        .await
        .expect("local-project/git-state dispatch");
    assert_eq!(git_state["type"], "local-project/git-state_response");
    assert_eq!(git_state["success"], true);
    assert_eq!(git_state["state"]["git"], true);
    assert!(
        git_state["state"]
            .as_object()
            .expect("state object")
            .contains_key("githubRepoFullName"),
        "githubRepoFullName must be explicitly serialized even when null"
    );
    assert_eq!(
        git_state["state"]["githubRepoFullName"],
        serde_json::Value::Null
    );
    assert_eq!(
        git_state["state"]["branches"],
        json!(["main", "feature-a", "feature-b", "release/1.0"])
    );

    // 2. local-project/list-branches
    let branches = executor
        .execute(
            &principal,
            &workspace,
            "local-project/list-branches",
            &json!({
                "localProjectId": "proj-1",
                "requestedByUserId": "ledger-account",
                "query": "feature",
                "limit": 10
            }),
        )
        .await
        .expect("local-project/list-branches dispatch");
    assert_eq!(branches["type"], "local-project/list-branches_response");
    assert_eq!(branches["success"], true);
    assert_eq!(
        branches["result"]["branches"],
        json!(["feature-a", "feature-b"])
    );

    // 3. session/goal
    let goal = executor
        .execute(
            &principal,
            &workspace,
            "session/goal",
            &json!({
                "sessionId": "session-1",
                "action": "set",
                "objective": "Ship A2",
                "userId": "ledger-account"
            }),
        )
        .await
        .expect("session/goal dispatch");
    assert_eq!(goal["type"], "session/goal_response");
    assert_eq!(goal["accepted"], true);
    assert_eq!(goal["disposition"], "applied");
    let recorded_goal = calls.lock().goal.clone().expect("goal recorded");
    assert_eq!(recorded_goal.objective.as_deref(), Some("Ship A2"));

    // Spoofed userId on session/goal must be rejected.
    let spoofed_goal = executor
        .execute(
            &principal,
            &workspace,
            "session/goal",
            &json!({
                "sessionId": "session-1",
                "action": "clear",
                "userId": "other-user"
            }),
        )
        .await
        .expect_err("spoofed userId must fail");
    assert_eq!(spoofed_goal.kind, PortErrorKind::Forbidden);

    // 4. machine/acp-binary-status (runtimeUpdate omitted unless requested)
    let bin_status = executor
        .execute(
            &principal,
            &workspace,
            "machine/acp-binary-status",
            &json!({ "agentType": "claude" }),
        )
        .await
        .expect("machine/acp-binary-status dispatch");
    assert_eq!(bin_status["type"], "machine/acp-binary-status_response");
    assert_eq!(bin_status["success"], true);
    assert_eq!(bin_status["status"], "ready");
    assert!(bin_status.get("runtimeUpdate").is_none());

    let bin_status_with_update = executor
        .execute(
            &principal,
            &workspace,
            "machine/acp-binary-status",
            &json!({ "agentType": "claude", "includeRuntimeUpdate": true }),
        )
        .await
        .expect("machine/acp-binary-status with includeRuntimeUpdate");
    assert_eq!(
        bin_status_with_update["runtimeUpdate"],
        json!({ "targetVersion": "1.3.0", "phase": "available" })
    );

    // 5. machine/acp-binary-install
    let bin_install = executor
        .execute(
            &principal,
            &workspace,
            "machine/acp-binary-install",
            &json!({ "agentType": "claude" }),
        )
        .await
        .expect("machine/acp-binary-install dispatch");
    assert_eq!(bin_install["type"], "machine/acp-binary-install_response");
    assert_eq!(bin_install["success"], true);
    assert_eq!(calls.lock().installed_agent_types, vec!["claude"]);

    // 6. machine/agent-config sealed prepare + execute round-trip
    let exchange_id = "11111111-1111-4111-8111-111111111111";
    let prepared = executor
        .execute(
            &principal,
            &workspace,
            "machine/agent-config",
            &json!({ "action": "prepare", "exchangeId": exchange_id }),
        )
        .await
        .expect("agent-config prepare");
    assert_eq!(prepared["type"], "machine/agent-config");
    assert_eq!(prepared["action"], "prepare");
    assert_eq!(prepared["exchangeId"], exchange_id);
    let op_key: RpcSecretPublicKeyV2 =
        serde_json::from_value(prepared["operationKey"].clone()).expect("operationKey v2");

    let requester_device = "ab".repeat(32);
    let op_ctx = agent_config_exchange_context(
        "operation",
        &workspace.0,
        "machine-auth",
        &requester_device,
        exchange_id,
    )
    .expect("op ctx");
    let op_env = encrypt_rpc_secret_v2_with_max_chars(
        &op_key,
        &json!({ "action": "list" }).to_string(),
        &op_ctx,
        RPC_SECRET_AGENT_CONFIG_MAX_SEALED_CHARS,
    )
    .expect("seal operation");
    let resp_recipient = RpcSecretRecipientV2::generate().expect("client recipient");
    let executed = executor
        .execute(
            &principal,
            &workspace,
            "machine/agent-config",
            &json!({
                "action": "execute",
                "exchangeId": exchange_id,
                "operationEnvelope": op_env,
                "responseKey": resp_recipient.public_key(),
            }),
        )
        .await
        .expect("agent-config execute");
    assert_eq!(executed["type"], "machine/agent-config");
    assert_eq!(executed["action"], "execute");
    assert_eq!(executed["exchangeId"], exchange_id);
    let outcome_env: RpcSecretEnvelopeV2 =
        serde_json::from_value(executed["outcomeEnvelope"].clone()).expect("outcomeEnvelope");
    let out_ctx = agent_config_exchange_context(
        "outcome",
        &workspace.0,
        "machine-auth",
        &requester_device,
        exchange_id,
    )
    .expect("out ctx");
    let outcome_raw = resp_recipient
        .decrypt_with_max_chars(
            &outcome_env,
            &out_ctx,
            RPC_SECRET_AGENT_CONFIG_MAX_SEALED_CHARS,
        )
        .expect("decrypt outcome");
    let outcome: serde_json::Value = serde_json::from_str(&outcome_raw).expect("outcome json");
    assert_eq!(outcome["ok"], true);
    assert_eq!(calls.lock().agent_config_ops.len(), 1);

    // Unencrypted agent-config operation must be refused on E2EE route.
    let plain_err = executor
        .execute(
            &principal,
            &workspace,
            "machine/agent-config",
            &json!({ "action": "list" }),
        )
        .await
        .expect_err("unencrypted agent-config op must be rejected");
    assert_eq!(plain_err.kind, PortErrorKind::InvalidInput);
}

#[tokio::test]
async fn encrypted_acp_interaction_and_rate_limits_refresh_dispatch() {
    use lody_agent::UnavailableSorbetControl;
    use lody_app::RemoteE2eeRpcEnvelope;
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::{ClockPort, DataPlaneSyncPort, EnginePort, VirtualClock};
    use lody_runtime::e2ee_gateway::{
        InMemoryRealtimeJournalStore, JournaledRpc, RealtimeJournal, RealtimeJournalRequest,
        RealtimeRequestKey,
    };
    use lody_runtime::{
        DaemonStoreMirrorSink, E2eeLedgerDeviceRecord, E2eeRemoteRpcGateway,
        E2eeWorkspaceTrustPort, E2eeWorkspaceTrustState, InMemoryE2eeWorkspaceTrust,
    };
    use loro_e2ee_core::ProtocolProfile;
    use parking_lot::RwLock;

    let calls = Arc::new(Mutex::new(RecordedCalls::default()));
    let service: Arc<dyn ApplicationService> = Arc::new(RecordingService {
        calls: Arc::clone(&calls),
    });
    let machine_id = MachineId("machine-e".to_string());
    let executor = Arc::new(DaemonE2eeBusinessRpcExecutor::new(
        service,
        None,
        machine_id.clone(),
        None,
    ));
    let workspace = WorkspaceId("ws-e".to_string());
    let owner_device_id = [0xAAu8; 32];
    let other_owner_device_id = [0xBBu8; 32];
    let requester_device = hex::encode(owner_device_id);
    let principal = VerifiedPrincipal::EncryptedMember {
        profile_id: ProfileId("profile-e".to_string()),
        account_id: UserId("user-owner".to_string()),
        execution_user_id: UserId("user-owner".to_string()),
        device_pubkey_hex: requester_device.clone(),
    };

    // 1. machine/provider-rate-limits-refresh must be dispatched (not CapabilityUnavailable).
    let rl = executor
        .execute(
            &principal,
            &workspace,
            "machine/provider-rate-limits-refresh",
            &json!({ "configId": "cfg-1" }),
        )
        .await
        .expect("rate limits refresh must be handled on E2EE route");
    assert_eq!(rl["type"], "machine/provider-rate-limits-refresh_response");
    assert_eq!(rl["machineId"], "machine-e");
    assert_eq!(rl["configId"], "cfg-1");
    assert_eq!(rl["success"], true);
    assert_eq!(
        calls.lock().rate_limit_refreshes,
        vec![(workspace.clone(), "cfg-1".to_string())]
    );

    // 2. Non-admitted execute() must refuse machine/acp-interaction (no fabricated request_id).
    let client_recipient = RpcSecretRecipientV2::generate().expect("client response key");
    let non_admitted_err = executor
        .execute(
            &principal,
            &workspace,
            "machine/acp-interaction",
            &json!({
                "action": "start",
                "kind": "authenticate",
                "configId": "cfg-1",
                "responseKey": client_recipient.public_key(),
            }),
        )
        .await
        .expect_err("non-admitted execute must refuse machine/acp-interaction");
    assert_eq!(non_admitted_err.kind, PortErrorKind::Forbidden);
    assert_eq!(non_admitted_err.message, "e2ee_acp_invalid_context");

    // 3. Wire through the real E2eeRemoteRpcGateway for admitted calls with real request IDs.
    let genesis = [0xE1u8; 32];
    let machine_device_id = [0xE2u8; 32];
    let owner_mem = hex::encode([0xE3u8; 16]);
    let hub = LoroEngineHub::in_memory(machine_id.clone());
    hub.configure_workspace_e2ee(&workspace, genesis, [0x09u8; 32], &[])
        .expect("configure e2ee");
    let engine: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
    trust.set_workspace_trust(E2eeWorkspaceTrustState {
        workspace_id: workspace.clone(),
        genesis,
        owner_membership_id: owner_mem.clone(),
        generation: hex::encode([0xE4u8; 32]),
        protocol_profile: ProtocolProfile::lody_v1(),
    });
    trust.set_local_machine_device_id(workspace.clone(), machine_device_id);
    for dev_id in [owner_device_id, other_owner_device_id] {
        trust.upsert_device(
            workspace.clone(),
            E2eeLedgerDeviceRecord {
                device_id: dev_id,
                membership_id: owner_mem.clone(),
                user_id: UserId("user-owner".to_string()),
                is_owner: true,
                is_recovery: false,
                revoked: false,
                signing_public_key: vec![0x04; 97],
            },
        );
    }
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let data_plane = Arc::new(RwLock::new(Some(hub as Arc<dyn DataPlaneSyncPort>)));
    let mirror = Arc::new(DaemonStoreMirrorSink::new(
        machine_id.clone(),
        Arc::clone(&clock),
        Arc::new(RwLock::new(Default::default())),
        Arc::clone(&data_plane),
        Arc::new(RwLock::new(None)),
    ));
    let gateway = E2eeRemoteRpcGateway::new(
        machine_id.clone(),
        clock,
        engine,
        data_plane,
        Arc::clone(&trust) as Arc<dyn E2eeWorkspaceTrustPort>,
        Arc::new(UnavailableSorbetControl),
        mirror,
    );
    gateway.set_business_rpc_executor(Arc::clone(&executor) as Arc<dyn E2eeBusinessRpcExecutor>);

    let journal = RealtimeJournal::new(Arc::new(InMemoryRealtimeJournalStore::default()));
    let next_req = std::sync::atomic::AtomicU64::new(1);
    let call_acp = |params: serde_json::Value, device_id: [u8; 32]| {
        let gw = &gateway;
        let journal = &journal;
        let ws = workspace.clone();
        let mid = machine_id.clone();
        let seq = next_req.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let req_id = format!("{seq:032x}");
        async move {
            let env = RemoteE2eeRpcEnvelope {
                workspace_id: ws.clone(),
                machine_id: mid.clone(),
                request_id: req_id.clone(),
                method: "machine/acp-interaction".to_string(),
                params,
                requester_device_id_hex: hex::encode(device_id),
                e2ee_intent: None,
            };
            let request = RealtimeJournalRequest {
                key: RealtimeRequestKey {
                    genesis,
                    workspace_id: ws,
                    target_machine_id: mid.0,
                    request_id: req_id.clone(),
                },
                requester_device_id: device_id,
                expires_at_ms: 1_760_000_900_000,
                encrypted_frame: seq.to_be_bytes().to_vec(),
            };
            let reply = gw
                .authorize_and_execute_idempotent_async(
                    JournaledRpc::Feature(env),
                    journal,
                    request,
                    1_760_000_000_000,
                    Some(1_760_000_000_000),
                    |auth, req| async move {
                        let resp = gw.execute_authorized_async(&auth, req).await?;
                        Ok(serde_json::to_vec(&resp).expect("serialize reply"))
                    },
                )
                .await?;
            let resp: serde_json::Value =
                serde_json::from_slice(&reply).expect("deserialize reply");
            Ok::<(String, serde_json::Value), PortError>((req_id, resp))
        }
    };

    // Start + wrong-device rejection + cancel.
    let (_start_rid, started) = call_acp(
        json!({
            "action": "start",
            "kind": "authenticate",
            "configId": "cfg-1",
            "responseKey": client_recipient.public_key(),
        }),
        owner_device_id,
    )
    .await
    .expect("machine/acp-interaction start");
    assert_eq!(started["type"], "machine/acp-interaction");
    assert_eq!(started["state"], "running");
    assert!(started["inputPublicKey"].is_object());
    let interaction_id = started["interactionRequestId"]
        .as_str()
        .expect("interactionRequestId")
        .to_string();

    let wrong_dev = call_acp(
        json!({ "action": "poll", "interactionRequestId": interaction_id }),
        other_owner_device_id,
    )
    .await
    .expect_err("other device must not access interaction");
    assert_eq!(wrong_dev.kind, PortErrorKind::NotFound);

    let (_cancel_rid, cancelled) = call_acp(
        json!({
            "action": "cancel",
            "interactionRequestId": interaction_id,
        }),
        owner_device_id,
    )
    .await
    .expect("machine/acp-interaction cancel");
    assert_eq!(cancelled["state"], "cancelled");

    // 4. Full roundtrip with >32 output lines coalesced before authorizationUrl & input-required!
    let client_recipient2 = RpcSecretRecipientV2::generate().expect("client response key 2");
    let (_start2_rid, started2) = call_acp(
        json!({
            "action": "start",
            "kind": "authenticate",
            "configId": "cfg-1",
            "methodId": "oauth-interactive",
            "responseKey": client_recipient2.public_key(),
        }),
        owner_device_id,
    )
    .await
    .expect("start roundtrip");
    let id2 = started2["interactionRequestId"]
        .as_str()
        .expect("id2")
        .to_string();
    let input_pk: RpcSecretPublicKeyV2 =
        serde_json::from_value(started2["inputPublicKey"].clone()).expect("inputPublicKey");

    let (_act_rid, _activated) = call_acp(
        json!({ "action": "activate", "interactionRequestId": id2 }),
        owner_device_id,
    )
    .await
    .expect("activate");

    // Poll through coalesced stdout output -> authorizationUrl -> input-required!
    let mut progress_ack = 0u64;
    let mut seen_auth_url = false;
    let mut seen_input_req = false;
    for _ in 0..80 {
        let mut poll_params = json!({ "action": "poll", "interactionRequestId": id2 });
        if progress_ack > 0 {
            poll_params["progressAck"] = json!(progress_ack);
        }
        let (poll_rid, polled) = call_acp(poll_params, owner_device_id)
            .await
            .expect("poll progress");
        if let Some(env_val) = polled.get("responseEnvelope") {
            let env: RpcSecretEnvelopeV2 =
                serde_json::from_value(env_val.clone()).expect("responseEnvelope");
            let ctx = e2ee_acp_interaction_response_context(
                &workspace.0,
                "machine-e",
                &requester_device,
                &id2,
                &poll_rid,
            )
            .expect("response ctx");
            let plain = client_recipient2
                .decrypt(&env, &ctx)
                .expect("decrypt progress");
            let parsed: serde_json::Value = serde_json::from_str(&plain).expect("progress json");
            let cursor = parsed["progressCursor"].as_u64().expect("cursor");
            progress_ack = cursor;
            match parsed["progress"]["status"].as_str() {
                Some("authorization") => {
                    assert_eq!(
                        parsed["progress"]["authorizationUrl"],
                        "https://auth.example.test/authorize"
                    );
                    seen_auth_url = true;
                }
                Some("input-required") => {
                    seen_input_req = true;
                    break;
                }
                _ => {}
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(
        seen_auth_url,
        "authorizationUrl must survive >32 preceding output lines"
    );
    assert!(seen_input_req, "expected encrypted input-required progress");

    // Seal user input under e2eeAcpInteractionInputContext and submit.
    let input_ctx = e2ee_acp_interaction_input_context(
        &workspace.0,
        "machine-e",
        &requester_device,
        &id2,
        "prompt-1",
    )
    .expect("input ctx");
    let input_env = encrypt_rpc_secret_v2_with_max_chars(
        &input_pk,
        &json!({
            "action": "submit-input",
            "authenticationInput": "secret-token-xyz",
        })
        .to_string(),
        &input_ctx,
        128 * 1024,
    )
    .expect("seal input");
    let (_sub_rid, _submitted) = call_acp(
        json!({
            "action": "submit",
            "interactionRequestId": id2,
            "interactionId": "prompt-1",
            "inputEnvelope": input_env,
        }),
        owner_device_id,
    )
    .await
    .expect("submit sealed input");

    // Poll with progressAck until completed and decrypt final authenticated result.
    let mut completed_outcome = None;
    for _ in 0..80 {
        let (poll_rid, polled) = call_acp(
            json!({
                "action": "poll",
                "interactionRequestId": id2,
                "progressAck": progress_ack,
            }),
            owner_device_id,
        )
        .await
        .expect("poll completion");
        if polled["state"] == "completed" {
            let env: RpcSecretEnvelopeV2 =
                serde_json::from_value(polled["responseEnvelope"].clone()).expect("final env");
            let ctx = e2ee_acp_interaction_response_context(
                &workspace.0,
                "machine-e",
                &requester_device,
                &id2,
                &poll_rid,
            )
            .expect("final ctx");
            let plain = client_recipient2
                .decrypt(&env, &ctx)
                .expect("decrypt final");
            completed_outcome = Some(serde_json::from_str::<serde_json::Value>(&plain).unwrap());
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let final_val = completed_outcome.expect("completed encrypted outcome");
    assert_eq!(final_val["result"]["kind"], "authenticate");
    assert_eq!(final_val["result"]["response"]["success"], true);
    assert_eq!(
        final_val["result"]["response"]["disposition"],
        "authenticated"
    );
    assert_eq!(
        calls.lock().auth_submitted_inputs,
        vec![("prompt-1".to_string(), "secret-token-xyz".to_string())]
    );
}

#[tokio::test]
async fn fork_conflict_rpcs_return_empty_list_owner_code_and_not_found() {
    use lody_agent::UnavailableSorbetControl;
    use lody_app::RemoteE2eeRpcEnvelope;
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::{ClockPort, DataPlaneSyncPort, EnginePort, VirtualClock};
    use lody_runtime::{
        DaemonStoreMirrorSink, E2eeLedgerDeviceRecord, E2eeRemoteRpcGateway,
        E2eeWorkspaceTrustPort, E2eeWorkspaceTrustState, InMemoryE2eeWorkspaceTrust,
    };
    use loro_e2ee_core::ProtocolProfile;
    use parking_lot::RwLock;

    let machine_id = MachineId("machine-fork".to_string());
    let ws = WorkspaceId("workspace-fork".to_string());
    let plaintext_ws = WorkspaceId("workspace-plain".to_string());
    let genesis = [0xA1u8; 32];
    let machine_device_id = [0xB1u8; 32];
    let owner_mem = hex::encode([0xC1u8; 16]);
    let member_mem = hex::encode([0xC2u8; 16]);
    let owner_device_id = [0x21u8; 32];
    let member_device_id = [0x22u8; 32];

    let hub = LoroEngineHub::in_memory(machine_id.clone());
    hub.configure_workspace_e2ee(&ws, genesis, [0x09u8; 32], &[])
        .expect("configure encrypted workspace");
    let engine: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));

    let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
    trust.set_workspace_trust(E2eeWorkspaceTrustState {
        workspace_id: ws.clone(),
        genesis,
        owner_membership_id: owner_mem.clone(),
        generation: hex::encode([0xD1u8; 32]),
        protocol_profile: ProtocolProfile::lody_v1(),
    });
    trust.set_local_machine_device_id(ws.clone(), machine_device_id);
    for (device_id, membership_id, user_id, is_owner) in [
        (owner_device_id, &owner_mem, "u-owner", true),
        (member_device_id, &member_mem, "u-member", false),
    ] {
        trust.upsert_device(
            ws.clone(),
            E2eeLedgerDeviceRecord {
                device_id,
                membership_id: membership_id.clone(),
                user_id: UserId(user_id.to_string()),
                is_owner,
                is_recovery: false,
                revoked: false,
                signing_public_key: vec![0x04; 97],
            },
        );
    }

    let calls = Arc::new(Mutex::new(RecordedCalls::default()));
    let service = Arc::new(RecordingService { calls });
    let executor = Arc::new(DaemonE2eeBusinessRpcExecutor::new(
        service,
        None,
        machine_id.clone(),
        None,
    ));

    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let data_plane = Arc::new(RwLock::new(Some(hub as Arc<dyn DataPlaneSyncPort>)));
    let mirror = Arc::new(DaemonStoreMirrorSink::new(
        machine_id.clone(),
        Arc::clone(&clock),
        Arc::new(RwLock::new(Default::default())),
        Arc::clone(&data_plane),
        Arc::new(RwLock::new(None)),
    ));
    let gateway = E2eeRemoteRpcGateway::new(
        machine_id.clone(),
        clock,
        engine,
        data_plane,
        Arc::clone(&trust) as Arc<dyn E2eeWorkspaceTrustPort>,
        Arc::new(UnavailableSorbetControl),
        mirror,
    );
    gateway.set_business_rpc_executor(Arc::clone(&executor) as Arc<dyn E2eeBusinessRpcExecutor>);

    let call = |workspace_id: &WorkspaceId,
                req_num: u8,
                method: &str,
                params: serde_json::Value,
                device_id: [u8; 32]| {
        let gw = &gateway;
        let env = RemoteE2eeRpcEnvelope {
            workspace_id: workspace_id.clone(),
            machine_id: machine_id.clone(),
            request_id: format!("{req_num:032x}"),
            method: method.to_string(),
            params,
            requester_device_id_hex: hex::encode(device_id),
            e2ee_intent: None,
        };
        async move {
            let auth = gw.authorize_feature_request_async(&env).await?;
            gw.execute_authorized_async(&auth, env).await
        }
    };

    // Owner receives empty list with the real targetMachineDeviceId.
    let empty = call(
        &ws,
        1,
        "machine/list-fork-conflicts",
        json!({}),
        owner_device_id,
    )
    .await
    .expect("empty list succeeds for owner");
    assert_eq!(
        empty,
        json!({
            "type": "machine/list-fork-conflicts",
            "workspaceId": ws.0,
            "genesis": hex::encode(genesis),
            "targetMachineDeviceId": hex::encode(machine_device_id),
            "conflicts": [],
        })
    );

    // Shared member receives e2ee_machine_not_owned on ownerOnly list-fork-conflicts.
    let member_list_err = call(
        &ws,
        2,
        "machine/list-fork-conflicts",
        json!({}),
        member_device_id,
    )
    .await
    .expect_err("shared member must be rejected");
    assert_eq!(member_list_err.kind, PortErrorKind::Forbidden);
    assert_eq!(member_list_err.message, "e2ee_machine_not_owned");

    // Plaintext workspace is refused on both methods.
    for (req_num, method, params) in [
        (3u8, "machine/list-fork-conflicts", json!({})),
        (
            4u8,
            "machine/resolve-fork-claim",
            json!({ "envelopeHex": "00" }),
        ),
    ] {
        let err = call(&plaintext_ws, req_num, method, params, owner_device_id)
            .await
            .expect_err("plaintext workspace must refuse fork-conflict RPC");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
    }

    // Resolve returns not-found without decoding/verifying the envelope, and keeps permission checks.
    let unshared_err = call(
        &ws,
        5,
        "machine/resolve-fork-claim",
        json!({ "envelopeHex": "deadbeef" }),
        member_device_id,
    )
    .await
    .expect_err("unshared member must be denied by MachineSharingV4");
    assert_eq!(unshared_err.kind, PortErrorKind::Forbidden);

    let resolved = call(
        &ws,
        6,
        "machine/resolve-fork-claim",
        json!({ "envelopeHex": "deadbeef" }),
        owner_device_id,
    )
    .await
    .expect("resolve returns not-found");
    assert_eq!(
        resolved,
        json!({
            "type": "machine/resolve-fork-claim",
            "outcome": "not-found",
            "pendingOwnerConflicts": 0,
            "resumed": false,
        })
    );

    // Malformed envelopeHex is still rejected.
    let bad_hex = call(
        &ws,
        7,
        "machine/resolve-fork-claim",
        json!({ "envelopeHex": "ABCD" }),
        owner_device_id,
    )
    .await
    .expect_err("uppercase hex must be rejected");
    assert_eq!(bad_hex.kind, PortErrorKind::InvalidInput);
    assert_eq!(bad_hex.message, "invalid-format");
}

#[tokio::test]
async fn encrypted_machine_agent_config_sealed_rpc_lists_approves_and_revokes_execution_approvals()
{
    use lody_agent::UnavailableSorbetControl;
    use lody_app::RemoteE2eeRpcEnvelope;
    use lody_core::execution_approval::{
        WorktreeScriptPhase, script_approval_item, stdio_approval_item,
    };
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::{ClockPort, DataPlaneSyncPort, EnginePort, VirtualClock};
    use lody_runtime::{
        DaemonStoreMirrorSink, E2eeLedgerDeviceRecord, E2eeRemoteRpcGateway,
        E2eeWorkspaceTrustPort, E2eeWorkspaceTrustState, InMemoryE2eeWorkspaceTrust,
    };
    use loro_e2ee_core::ProtocolProfile;
    use parking_lot::RwLock;
    use std::collections::BTreeMap;

    struct HubAgentConfigService {
        hub: Arc<LoroEngineHub>,
        clock: Arc<dyn ClockPort>,
    }

    impl ApplicationService for HubAgentConfigService {
        fn execute(&self, _: &VerifiedPrincipal, _: AppCommand) -> PortResult<AppResponse> {
            unreachable!()
        }
        fn query(&self, _: &VerifiedPrincipal, _: AppQuery) -> PortResult<AppResponse> {
            unreachable!()
        }
        fn control_machine_agent_config(
            &self,
            _: &VerifiedPrincipal,
            workspace_id: &WorkspaceId,
            mut operation: serde_json::Value,
        ) -> PortResult<serde_json::Value> {
            operation["_now"] = json!(self.clock.now_epoch_ms().as_u64());
            self.hub.control_machine_agents(workspace_id, operation)
        }
    }

    let temp = tempfile::tempdir().expect("tempdir");
    let machine_id = MachineId("machine-approval-rpc".to_string());
    let ws = WorkspaceId("workspace-approval-rpc".to_string());
    let genesis = [0x91u8; 32];
    let machine_device_id = [0x92u8; 32];
    let owner_mem = hex::encode([0x93u8; 16]);
    let member_mem = hex::encode([0x94u8; 16]);
    let owner_device_id = [0x31u8; 32];
    let member_device_id = [0x32u8; 32];

    let hub = LoroEngineHub::open_dir(temp.path(), machine_id.clone()).expect("open hub");
    hub.configure_workspace_e2ee(&ws, genesis, [0x95u8; 32], &[])
        .expect("configure encrypted workspace");
    let engine: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));

    let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
    trust.set_workspace_trust(E2eeWorkspaceTrustState {
        workspace_id: ws.clone(),
        genesis,
        owner_membership_id: owner_mem.clone(),
        generation: hex::encode([0x96u8; 32]),
        protocol_profile: ProtocolProfile::lody_v1(),
    });
    trust.set_local_machine_device_id(ws.clone(), machine_device_id);
    for (device_id, membership_id, user_id, is_owner) in [
        (owner_device_id, &owner_mem, "u-owner", true),
        (member_device_id, &member_mem, "u-member", false),
    ] {
        trust.upsert_device(
            ws.clone(),
            E2eeLedgerDeviceRecord {
                device_id,
                membership_id: membership_id.clone(),
                user_id: UserId(user_id.to_string()),
                is_owner,
                is_recovery: false,
                revoked: false,
                signing_public_key: vec![0x04; 97],
            },
        );
    }

    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let service = Arc::new(HubAgentConfigService {
        hub: Arc::clone(&hub),
        clock: Arc::clone(&clock),
    });
    let executor = Arc::new(DaemonE2eeBusinessRpcExecutor::new(
        service,
        None,
        machine_id.clone(),
        None,
    ));
    let data_plane = Arc::new(RwLock::new(Some(
        Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>
    )));
    let mirror = Arc::new(DaemonStoreMirrorSink::new(
        machine_id.clone(),
        Arc::clone(&clock),
        Arc::new(RwLock::new(Default::default())),
        Arc::clone(&data_plane),
        Arc::new(RwLock::new(None)),
    ));
    let gateway = E2eeRemoteRpcGateway::new(
        machine_id.clone(),
        clock,
        engine,
        data_plane,
        Arc::clone(&trust) as Arc<dyn E2eeWorkspaceTrustPort>,
        Arc::new(UnavailableSorbetControl),
        mirror,
    );
    gateway.set_business_rpc_executor(Arc::clone(&executor) as Arc<dyn E2eeBusinessRpcExecutor>);

    // Record an awaiting stdio MCP server and an awaiting worktree setup script.
    let stdio_item = stdio_approval_item(
        "srv-1",
        "npx",
        &["-y".into(), "mcp-pkg".into()],
        &BTreeMap::from([("TOKEN".into(), "secret".into())]),
        &["PATH".into()],
    );
    let script_item = script_approval_item(
        WorktreeScriptPhase::Setup,
        "acme/repo",
        &BTreeMap::from([("bash".into(), "pnpm install".into())]),
        Some(60_000),
    );
    assert!(
        !hub.check_shared_execution_approved(&ws, serde_json::to_value(&stdio_item).unwrap())
            .expect("stdio check")
    );
    assert!(
        !hub.check_shared_execution_approved(&ws, serde_json::to_value(&script_item).unwrap())
            .expect("script check")
    );

    let owner_principal = VerifiedPrincipal::EncryptedMember {
        profile_id: ProfileId("official".to_string()),
        account_id: UserId("u-owner".to_string()),
        execution_user_id: UserId("u-owner".to_string()),
        device_pubkey_hex: hex::encode(owner_device_id),
    };

    // Shared non-owner member cannot query or approve via the E2EE gateway.
    let member_prep_env = RemoteE2eeRpcEnvelope {
        workspace_id: ws.clone(),
        machine_id: machine_id.clone(),
        request_id: format!("{:032x}", 10u8),
        method: "machine/agent-config".to_string(),
        params: json!({
            "action": "prepare",
            "exchangeId": "10000000-0000-4000-8000-000000000001",
        }),
        requester_device_id_hex: hex::encode(member_device_id),
        e2ee_intent: None,
    };
    let member_err = gateway
        .authorize_and_execute_async(member_prep_env)
        .await
        .expect_err("non-owner must be rejected");
    assert_eq!(member_err.kind, PortErrorKind::Unauthorized);

    let sealed_call = |exchange_id: &str, op: serde_json::Value| {
        let ex = Arc::clone(&executor);
        let principal = owner_principal.clone();
        let ws_id = ws.clone();
        let mid = machine_id.clone();
        let ex_id = exchange_id.to_owned();
        let requester_hex = hex::encode(owner_device_id);
        async move {
            let prep = ex
                .execute(
                    &principal,
                    &ws_id,
                    "machine/agent-config",
                    &json!({ "action": "prepare", "exchangeId": ex_id }),
                )
                .await?;
            let op_key: RpcSecretPublicKeyV2 =
                serde_json::from_value(prep["operationKey"].clone()).expect("op key");
            let op_ctx = agent_config_exchange_context(
                "operation",
                &ws_id.0,
                &mid.0,
                &requester_hex,
                &ex_id,
            )
            .expect("op ctx");
            let op_env = encrypt_rpc_secret_v2_with_max_chars(
                &op_key,
                &op.to_string(),
                &op_ctx,
                RPC_SECRET_AGENT_CONFIG_MAX_SEALED_CHARS,
            )
            .expect("seal op");
            let resp_recipient = RpcSecretRecipientV2::generate().expect("resp recipient");
            let exec = ex
                .execute(
                    &principal,
                    &ws_id,
                    "machine/agent-config",
                    &json!({
                        "action": "execute",
                        "exchangeId": ex_id,
                        "operationEnvelope": op_env,
                        "responseKey": resp_recipient.public_key(),
                    }),
                )
                .await?;
            let out_env: RpcSecretEnvelopeV2 =
                serde_json::from_value(exec["outcomeEnvelope"].clone()).expect("out env");
            let out_ctx =
                agent_config_exchange_context("outcome", &ws_id.0, &mid.0, &requester_hex, &ex_id)
                    .expect("out ctx");
            let raw = resp_recipient
                .decrypt_with_max_chars(
                    &out_env,
                    &out_ctx,
                    RPC_SECRET_AGENT_CONFIG_MAX_SEALED_CHARS,
                )
                .expect("decrypt outcome");
            Ok::<serde_json::Value, lody_ports::PortError>(
                serde_json::from_str(&raw).expect("outcome json"),
            )
        }
    };

    // Owner lists awaiting approvals over sealed RPC.
    let listed = sealed_call(
        "10000000-0000-4000-8000-000000000002",
        json!({ "action": "approvals" }),
    )
    .await
    .expect("owner approvals list");
    assert_eq!(listed["ok"], true);
    assert_eq!(listed["approvals"]["awaiting"].as_array().unwrap().len(), 2);

    // Owner approves the stdio server over sealed RPC.
    let approved = sealed_call(
        "10000000-0000-4000-8000-000000000003",
        json!({
            "action": "approve",
            "operationId": "20000000-0000-4000-8000-000000000001",
            "hash": stdio_item.hash,
        }),
    )
    .await
    .expect("owner approve");
    assert_eq!(approved["ok"], true);
    assert!(
        hub.check_shared_execution_approved(&ws, serde_json::to_value(&stdio_item).unwrap())
            .expect("approved stdio check")
    );
    assert!(
        !hub.check_shared_execution_approved(&ws, serde_json::to_value(&script_item).unwrap())
            .expect("unapproved script stays blocked")
    );

    // Owner revokes approval -> blocked again.
    let revoked = sealed_call(
        "10000000-0000-4000-8000-000000000004",
        json!({
            "action": "revoke",
            "operationId": "20000000-0000-4000-8000-000000000002",
            "hash": stdio_item.hash,
        }),
    )
    .await
    .expect("owner revoke");
    assert_eq!(revoked["ok"], true);
    assert!(
        !hub.check_shared_execution_approved(&ws, serde_json::to_value(&stdio_item).unwrap())
            .expect("revoked stdio check")
    );
}
