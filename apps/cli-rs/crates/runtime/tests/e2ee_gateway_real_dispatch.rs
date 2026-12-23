use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, CodeCollabEncodedTextPayload,
    CodeCollabFileIndexSnapshot, CodeCollabListDirOk, CodeCollabOpenTextOk, CodeCollabRpcPort,
    CodeCollabRpcResult, CodeCollabSearchFilesOk, PortError, PortErrorKind, PortResult,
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
}

struct FixedMonitor;

impl MachineMonitorSampler for FixedMonitor {
    fn sample(&self) -> PortResult<MachineMonitorSnapshot> {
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

    fn machine_monitor_sampler(&self) -> Option<Arc<dyn MachineMonitorSampler>> {
        Some(Arc::new(FixedMonitor))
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
